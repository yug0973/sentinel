/**
 * The dashboard's aggregate reads (§9.1): the overview, latency percentiles
 * and daily uptime bars.
 *
 * Sources follow retention (§7.3). Raw results are kept 7 days, so the
 * overview and ranges up to 7 days aggregate them directly, with exact
 * percentiles, inside one index range per monitor. Longer ranges read the
 * rollups. Daily bars read daily rollups and fill the days not yet rolled
 * up — always today, since the daily rollup runs after midnight — from raw.
 * All buckets are UTC.
 */
import type { CheckOutcome, ErrorClass } from "@sentinel/core";
import { asc, eq, sql } from "drizzle-orm";
import type { Executor } from "../client.js";
import { monitors, projects } from "../schema/index.js";
import type { RollupResolution } from "./results.js";
import type { Monitor } from "./monitors.js";
import { RAW_RETENTION_DAYS } from "./partitions.js";
import { inMaintenance } from "./rollups.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface OutcomeCounts {
  readonly total: number;
  readonly successCount: number;
  readonly degradedCount: number;
  readonly failureCount: number;
}

export interface LatencyBucket extends OutcomeCounts {
  readonly bucket: Date;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly p99Ms: number | null;
}

/** What node-postgres hands back for a row; the intersections name its columns. */
type Row = Record<string, unknown>;

/**
 * Raw statements return timestamps as Postgres-formatted text, so these
 * queries select instants as epoch milliseconds and convert here.
 */
const epochMs = (column: ReturnType<typeof sql>) =>
  sql`(extract(epoch FROM ${column}) * 1000)::float8`;

type LatencyRow = Row & Omit<LatencyBucket, "bucket"> & { bucketMs: number };

function toLatencyBucket({ bucketMs, ...rest }: LatencyRow): LatencyBucket {
  return { bucket: new Date(bucketMs), ...rest };
}

const NO_CHECKS: OutcomeCounts = { total: 0, successCount: 0, degradedCount: 0, failureCount: 0 };

function utcHour(at: Date): Date {
  return new Date(Math.floor(at.getTime() / HOUR_MS) * HOUR_MS);
}

function utcDay(at: Date): Date {
  return new Date(Math.floor(at.getTime() / DAY_MS) * DAY_MS);
}

function assertRange(from: Date, to: Date): void {
  if (!(from.getTime() < to.getTime())) {
    throw new RangeError(`empty range: ${from.toISOString()} .. ${to.toISOString()}`);
  }
}

// ─── Latency series ──────────────────────────────────────────────────────────

/**
 * Raw results in [from, to), bucketed every `bucketSeconds` from `from`,
 * oldest first. Percentiles are exact; buckets without checks are absent.
 */
export async function rawLatencySeries(
  db: Executor,
  monitorId: string,
  range: { readonly from: Date; readonly to: Date; readonly bucketSeconds: number },
): Promise<LatencyBucket[]> {
  assertRange(range.from, range.to);
  if (!Number.isInteger(range.bucketSeconds) || range.bucketSeconds < 1) {
    throw new RangeError(`bucketSeconds must be a positive integer, got ${range.bucketSeconds}`);
  }
  const bucket = sql`date_bin(make_interval(secs => ${range.bucketSeconds}), scheduled_for, ${range.from}::timestamptz)`;
  const result = await db.execute<LatencyRow>(sql`
    SELECT ${epochMs(bucket)} AS "bucketMs",
           count(*)::int AS "total",
           count(*) FILTER (WHERE outcome = 'success')::int AS "successCount",
           count(*) FILTER (WHERE outcome = 'degraded')::int AS "degradedCount",
           count(*) FILTER (WHERE outcome = 'failure')::int AS "failureCount",
           percentile_cont(0.50) WITHIN GROUP (ORDER BY latency_ms) AS "p50Ms",
           percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS "p95Ms",
           percentile_cont(0.99) WITHIN GROUP (ORDER BY latency_ms) AS "p99Ms"
    FROM check_results
    WHERE monitor_id = ${monitorId}
      AND scheduled_for >= ${range.from}::timestamptz
      AND scheduled_for < ${range.to}::timestamptz
    GROUP BY 1
    ORDER BY 1
  `);
  return result.rows.map(toLatencyBucket);
}

/**
 * Rollup buckets in [from, to), oldest first, regions merged: counts add up
 * and percentiles are averaged weighted by check count (exact with one
 * region, as in v1).
 */
export async function rollupLatencySeries(
  db: Executor,
  monitorId: string,
  resolution: RollupResolution,
  from: Date,
  to: Date,
): Promise<LatencyBucket[]> {
  assertRange(from, to);
  const table = resolution === "hourly" ? sql`check_results_hourly` : sql`check_results_daily`;
  const result = await db.execute<LatencyRow>(sql`
    SELECT ${epochMs(sql`bucket`)} AS "bucketMs",
           sum(total)::int AS "total",
           sum(success_count)::int AS "successCount",
           sum(degraded_count)::int AS "degradedCount",
           sum(failure_count)::int AS "failureCount",
           sum(p50_ms * total) / nullif(sum(total) FILTER (WHERE p50_ms IS NOT NULL), 0) AS "p50Ms",
           sum(p95_ms * total) / nullif(sum(total) FILTER (WHERE p95_ms IS NOT NULL), 0) AS "p95Ms",
           sum(p99_ms * total) / nullif(sum(total) FILTER (WHERE p99_ms IS NOT NULL), 0) AS "p99Ms"
    FROM ${table}
    WHERE monitor_id = ${monitorId}
      AND bucket >= ${from}::timestamptz
      AND bucket < ${to}::timestamptz
    GROUP BY bucket
    ORDER BY bucket
  `);
  return result.rows.map(toLatencyBucket);
}

// ─── Daily bars ──────────────────────────────────────────────────────────────

export interface DailyBar extends OutcomeCounts {
  readonly day: Date;
}

/**
 * One bar per UTC day for the last `days` days, today last, zero-filled.
 * Days with a daily rollup read it; later days, which the rollup has not
 * reached yet, are aggregated from raw results within raw retention.
 */
export async function dailyBars(
  db: Executor,
  monitorId: string,
  days: number,
  now: Date,
): Promise<DailyBar[]> {
  if (!Number.isInteger(days) || days < 1 || days > 400) {
    throw new RangeError(`days must be an integer in [1, 400], got ${days}`);
  }
  const today = utcDay(now);
  const first = new Date(today.getTime() - (days - 1) * DAY_MS);
  const end = new Date(today.getTime() + DAY_MS);

  const result = await db.execute<Row & OutcomeCounts & { dayMs: number }>(sql`
    WITH rolled AS (
      SELECT bucket AS day,
             sum(total)::int AS total,
             sum(success_count)::int AS success_count,
             sum(degraded_count)::int AS degraded_count,
             sum(failure_count)::int AS failure_count
      FROM check_results_daily
      WHERE monitor_id = ${monitorId} AND bucket >= ${first}::timestamptz AND bucket < ${end}::timestamptz
      GROUP BY bucket
    ),
    raw_from AS (
      SELECT GREATEST(
               ${first}::timestamptz,
               ${today}::timestamptz - make_interval(days => ${RAW_RETENTION_DAYS - 1}),
               COALESCE((SELECT max(day) + interval '1 day' FROM rolled), '-infinity'::timestamptz)
             ) AS at
    ),
    raw AS (
      SELECT date_trunc('day', scheduled_for, 'UTC') AS day,
             count(*)::int AS total,
             count(*) FILTER (WHERE outcome = 'success')::int AS success_count,
             count(*) FILTER (WHERE outcome = 'degraded')::int AS degraded_count,
             count(*) FILTER (WHERE outcome = 'failure')::int AS failure_count
      FROM check_results r
      WHERE monitor_id = ${monitorId}
        AND scheduled_for >= (SELECT at FROM raw_from)
        AND scheduled_for < ${end}::timestamptz
        AND NOT ${inMaintenance(sql`r`)}
      GROUP BY 1
    ),
    merged AS (
      SELECT * FROM rolled
      UNION ALL
      SELECT * FROM raw
    )
    SELECT ${epochMs(sql`d.day`)} AS "dayMs",
           COALESCE(m.total, 0)::int AS "total",
           COALESCE(m.success_count, 0)::int AS "successCount",
           COALESCE(m.degraded_count, 0)::int AS "degradedCount",
           COALESCE(m.failure_count, 0)::int AS "failureCount"
    FROM generate_series(${first}::timestamptz, ${today}::timestamptz, interval '1 day') AS d(day)
    LEFT JOIN merged m ON m.day = d.day
    ORDER BY d.day
  `);
  return result.rows.map(({ dayMs, ...counts }) => ({ day: new Date(dayMs), ...counts }));
}

// ─── Overview ────────────────────────────────────────────────────────────────

export interface LastCheck {
  readonly executedAt: Date;
  readonly outcome: CheckOutcome;
  readonly statusCode: number | null;
  readonly latencyMs: number | null;
  readonly errorClass: ErrorClass | null;
}

export interface HourBucket extends OutcomeCounts {
  readonly hour: Date;
  readonly p95Ms: number | null;
}

export interface OverviewEntry {
  readonly monitor: Monitor;
  readonly project: { readonly id: string; readonly name: string };
  readonly lastCheck: LastCheck | null;
  /** The last 24 UTC hours, oldest first, the current hour last, zero-filled. */
  readonly hours: HourBucket[];
  /** (success + degraded) / total over those hours; null without checks. */
  readonly uptime24h: number | null;
  readonly p95Ms24h: number | null;
}

/**
 * Every monitor of a user, by project then name, with its latest check and
 * the last 24 hours of raw results: three queries whatever the monitor count.
 */
export async function overviewForUser(
  db: Executor,
  userId: string,
  now: Date,
): Promise<OverviewEntry[]> {
  const rows = await db
    .select({ monitor: monitors, project: { id: projects.id, name: projects.name } })
    .from(monitors)
    .innerJoin(projects, eq(projects.id, monitors.projectId))
    .where(eq(projects.userId, userId))
    .orderBy(asc(projects.name), asc(monitors.name), asc(monitors.id));
  if (rows.length === 0) return [];

  const ids = rows.map((row) => row.monitor.id);
  const idList = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const currentHour = utcHour(now);
  const firstHour = new Date(currentHour.getTime() - 23 * HOUR_MS);
  const end = new Date(currentHour.getTime() + HOUR_MS);

  const [latest, hourly] = await Promise.all([
    db.execute<
      Row & Omit<LastCheck, "executedAt"> & { monitorId: string; executedAtMs: number }
    >(sql`
      SELECT m.id AS "monitorId", ${epochMs(sql`r.executed_at`)} AS "executedAtMs", r.outcome,
             r.status_code AS "statusCode", r.latency_ms AS "latencyMs", r.error_class AS "errorClass"
      FROM unnest(ARRAY[${idList}]) AS m(id)
      CROSS JOIN LATERAL (
        SELECT executed_at, outcome, status_code, latency_ms, error_class
        FROM check_results
        WHERE monitor_id = m.id
        ORDER BY scheduled_for DESC
        LIMIT 1
      ) r
    `),
    // Hour rows carry counts and their own p95; the one row per monitor with a null hour carries its 24h p95.
    db.execute<
      Row & OutcomeCounts & { monitorId: string; hourMs: number | null; p95Ms: number | null }
    >(sql`
      SELECT monitor_id AS "monitorId",
             ${epochMs(sql`date_trunc('hour', scheduled_for, 'UTC')`)} AS "hourMs",
             count(*)::int AS "total",
             count(*) FILTER (WHERE outcome = 'success')::int AS "successCount",
             count(*) FILTER (WHERE outcome = 'degraded')::int AS "degradedCount",
             count(*) FILTER (WHERE outcome = 'failure')::int AS "failureCount",
             percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS "p95Ms"
      FROM check_results r
      WHERE monitor_id IN (${idList})
        AND scheduled_for >= ${firstHour}::timestamptz
        AND scheduled_for < ${end}::timestamptz
        AND NOT ${inMaintenance(sql`r`)}
      GROUP BY 1, 2
      UNION ALL
      SELECT monitor_id, NULL, 0, 0, 0, 0,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms)
      FROM check_results
      WHERE monitor_id IN (${idList})
        AND scheduled_for >= ${firstHour}::timestamptz
        AND scheduled_for < ${end}::timestamptz
      GROUP BY monitor_id
    `),
  ]);

  const lastByMonitor = new Map<string, LastCheck>();
  for (const { monitorId, executedAtMs, ...check } of latest.rows) {
    lastByMonitor.set(monitorId, { executedAt: new Date(executedAtMs), ...check });
  }

  const countsByMonitor = new Map<string, Map<number, Omit<HourBucket, "hour">>>();
  const p95ByMonitor = new Map<string, number | null>();
  for (const row of hourly.rows) {
    if (row.hourMs === null) {
      p95ByMonitor.set(row.monitorId, row.p95Ms);
      continue;
    }
    const byHour =
      countsByMonitor.get(row.monitorId) ?? new Map<number, Omit<HourBucket, "hour">>();
    byHour.set(row.hourMs, {
      total: row.total,
      successCount: row.successCount,
      degradedCount: row.degradedCount,
      failureCount: row.failureCount,
      p95Ms: row.p95Ms,
    });
    countsByMonitor.set(row.monitorId, byHour);
  }

  return rows.map(({ monitor, project }) => {
    const byHour = countsByMonitor.get(monitor.id);
    const hours: HourBucket[] = Array.from({ length: 24 }, (_, index) => {
      const hour = new Date(firstHour.getTime() + index * HOUR_MS);
      return { hour, ...(byHour?.get(hour.getTime()) ?? { ...NO_CHECKS, p95Ms: null }) };
    });
    const totals = hours.reduce(
      (sum, bucket) => ({
        total: sum.total + bucket.total,
        available: sum.available + bucket.successCount + bucket.degradedCount,
      }),
      { total: 0, available: 0 },
    );
    return {
      monitor,
      project,
      lastCheck: lastByMonitor.get(monitor.id) ?? null,
      hours,
      uptime24h: totals.total === 0 ? null : totals.available / totals.total,
      p95Ms24h: p95ByMonitor.get(monitor.id) ?? null,
    };
  });
}
