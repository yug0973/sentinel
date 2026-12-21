/**
 * Reading a monitor's history for the dashboard (§8.2): raw results for the
 * recent past, hourly and daily rollups beyond it, and uptime. Uptime reads
 * only rollups (§7.3), so it costs the same however much history exists.
 */
import { and, asc, desc, eq, gte, lt, sql, type SQL } from "drizzle-orm";
import type { Executor } from "../client.js";
import { checkResults, checkResultsDaily, checkResultsHourly } from "../schema/index.js";
import type { CheckResult } from "./check-results.js";

export type RollupRow = typeof checkResultsHourly.$inferSelect;
export type RollupResolution = "hourly" | "daily";

export interface RawResultsQuery {
  /** Inclusive. */
  readonly from: Date;
  /** Exclusive. */
  readonly to: Date;
  /** 1–1000. */
  readonly limit: number;
  /** Keyset cursor: only results strictly older than this (scheduled_for, region). */
  readonly before?: { readonly scheduledFor: Date; readonly region: string };
}

/** Raw results in [from, to), newest first. */
export async function listRawResults(
  db: Executor,
  monitorId: string,
  query: RawResultsQuery,
): Promise<CheckResult[]> {
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 1000) {
    throw new RangeError(`limit must be an integer in [1, 1000], got ${query.limit}`);
  }
  const conditions: SQL[] = [
    eq(checkResults.monitorId, monitorId),
    gte(checkResults.scheduledFor, query.from),
    lt(checkResults.scheduledFor, query.to),
  ];
  if (query.before !== undefined) {
    conditions.push(
      sql`(${checkResults.scheduledFor}, ${checkResults.region}) < (${query.before.scheduledFor}::timestamptz, ${query.before.region})`,
    );
  }
  return db
    .select()
    .from(checkResults)
    .where(and(...conditions))
    .orderBy(desc(checkResults.scheduledFor), desc(checkResults.region))
    .limit(query.limit);
}

/** Rollup buckets in [from, to), oldest first, one row per bucket and region. */
export async function listRollups(
  db: Executor,
  monitorId: string,
  resolution: RollupResolution,
  from: Date,
  to: Date,
): Promise<RollupRow[]> {
  const table = resolution === "hourly" ? checkResultsHourly : checkResultsDaily;
  return db
    .select()
    .from(table)
    .where(and(eq(table.monitorId, monitorId), gte(table.bucket, from), lt(table.bucket, to)))
    .orderBy(asc(table.bucket), asc(table.region));
}

export interface UptimeSummary {
  readonly days: number;
  readonly total: number;
  readonly successCount: number;
  readonly degradedCount: number;
  readonly failureCount: number;
  /** Share of checks that found the target available (success or degraded), 0–1; null with no data. */
  readonly uptime: number | null;
}

/** Uptime over the last `days` daily buckets, today's included. */
export async function uptimeSummary(
  db: Executor,
  monitorId: string,
  days: number,
  now: Date = new Date(),
): Promise<UptimeSummary> {
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw new RangeError(`days must be an integer in [1, 365], got ${days}`);
  }
  const [row] = await db
    .select({
      total: sql<number>`coalesce(sum(${checkResultsDaily.total}), 0)::int`,
      successCount: sql<number>`coalesce(sum(${checkResultsDaily.successCount}), 0)::int`,
      degradedCount: sql<number>`coalesce(sum(${checkResultsDaily.degradedCount}), 0)::int`,
      failureCount: sql<number>`coalesce(sum(${checkResultsDaily.failureCount}), 0)::int`,
    })
    .from(checkResultsDaily)
    .where(
      and(
        eq(checkResultsDaily.monitorId, monitorId),
        gte(
          checkResultsDaily.bucket,
          sql`date_trunc('day', ${now}::timestamptz, 'UTC') - make_interval(days => ${days - 1})`,
        ),
      ),
    );
  const totals = row ?? { total: 0, successCount: 0, degradedCount: 0, failureCount: 0 };
  return {
    days,
    ...totals,
    uptime: totals.total === 0 ? null : (totals.successCount + totals.degradedCount) / totals.total,
  };
}
