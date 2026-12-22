/**
 * What a public status page shows (§10), read without an account.
 *
 * Uptime and latency come only from the rollup tables, never from
 * check_results (§7.3): the 90-day bar is 90 daily rows per monitor (the
 * days the daily rollup has not reached yet summed from hourly rows), so the
 * page costs the same for a monitor one week or three years old. Current
 * status comes from the monitor row itself, which the state machine keeps.
 * Only published pages are found; drafts are invisible to the public.
 */
import type { IncidentSeverity, IncidentUpdateStatus, MonitorStatus } from "@sentinel/core";
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Executor } from "../client.js";
import {
  checkResultsDaily,
  checkResultsHourly,
  incidentUpdates,
  incidents,
  maintenanceWindows,
  monitors,
  statusPageMonitors,
  statusPages,
} from "../schema/index.js";
import type { StatusPage } from "./status-pages.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface PublicMonitor {
  readonly monitorId: string;
  readonly displayName: string;
  readonly groupName: string | null;
  readonly status: MonitorStatus;
  /** Disabled, or paused until a time still ahead: not being checked. */
  readonly paused: boolean;
  readonly flapping: boolean;
  readonly inMaintenance: boolean;
}

export interface PublicDay {
  /** 00:00 UTC of the day. */
  readonly day: Date;
  readonly total: number;
  readonly successCount: number;
  readonly degradedCount: number;
  readonly failureCount: number;
}

export interface PublicIncidentUpdate {
  readonly id: string;
  readonly status: IncidentUpdateStatus;
  readonly message: string;
  readonly createdAt: Date;
}

export interface PublicIncident {
  readonly id: string;
  readonly monitorId: string;
  readonly severity: IncidentSeverity;
  readonly startedAt: Date;
  readonly resolvedAt: Date | null;
  readonly durationSeconds: number | null;
  /** Newest first. */
  readonly updates: PublicIncidentUpdate[];
}

/** Host names compare case-insensitively and without a port. */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
}

export async function findPublishedBySlug(db: Executor, slug: string): Promise<StatusPage | null> {
  const [page] = await db
    .select()
    .from(statusPages)
    .where(and(eq(statusPages.slug, slug), eq(statusPages.published, true)))
    .limit(1);
  return page ?? null;
}

/** The published page whose custom domain is this request's Host, if any. */
export async function findPublishedByDomain(
  db: Executor,
  host: string,
): Promise<StatusPage | null> {
  const domain = normalizeHost(host);
  if (domain === "") return null;
  const [page] = await db
    .select()
    .from(statusPages)
    .where(
      and(sql`lower(${statusPages.customDomain}) = ${domain}`, eq(statusPages.published, true)),
    )
    .limit(1);
  return page ?? null;
}

/** The page's monitors in display order, with what decides each one's public status. */
export async function pageMonitors(
  db: Executor,
  pageId: string,
  now: Date,
): Promise<PublicMonitor[]> {
  const rows = await db
    .select({
      monitorId: statusPageMonitors.monitorId,
      displayName: statusPageMonitors.displayName,
      groupName: statusPageMonitors.groupName,
      status: monitors.currentStatus,
      enabled: monitors.enabled,
      pausedUntil: monitors.pausedUntil,
      flappingUntil: monitors.flappingUntil,
      inMaintenance: sql<boolean>`exists (
        select 1 from ${maintenanceWindows}
        where ${maintenanceWindows.monitorId} = ${monitors.id}
          and ${maintenanceWindows.startsAt} <= ${now}
          and ${maintenanceWindows.endsAt} > ${now}
      )`.mapWith(Boolean),
    })
    .from(statusPageMonitors)
    .innerJoin(monitors, eq(monitors.id, statusPageMonitors.monitorId))
    .where(eq(statusPageMonitors.statusPageId, pageId))
    .orderBy(asc(statusPageMonitors.sortOrder), asc(statusPageMonitors.displayName));

  return rows.map(({ enabled, pausedUntil, flappingUntil, ...row }) => ({
    ...row,
    paused:
      !enabled ||
      row.status === "PAUSED" ||
      (pausedUntil !== null && pausedUntil.getTime() > now.getTime()),
    flapping: flappingUntil !== null && flappingUntil.getTime() > now.getTime(),
  }));
}

/**
 * The last `days` UTC days for each monitor, oldest first and ending today,
 * regions summed. A day comes from the daily rollup once it has one; until
 * then (today, and yesterday before the 00:15 run) it is summed from the
 * hourly rollup, which covers every hour completed so far. Both rollups count
 * the same raw checks, so a day reads the same before and after. Days with
 * neither are zeros.
 */
export async function dailyHistory(
  db: Executor,
  monitorIds: readonly string[],
  days: number,
  now: Date,
): Promise<Map<string, PublicDay[]>> {
  const today = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
  const from = new Date(today - (days - 1) * DAY_MS);
  const history = new Map<string, PublicDay[]>();
  for (const id of monitorIds) {
    history.set(
      id,
      Array.from({ length: days }, (_, index) => ({
        day: new Date(from.getTime() + index * DAY_MS),
        total: 0,
        successCount: 0,
        degradedCount: 0,
        failureCount: 0,
      })),
    );
  }
  if (monitorIds.length === 0) return history;

  const rows = await db
    .select({
      monitorId: checkResultsDaily.monitorId,
      bucket: checkResultsDaily.bucket,
      total: sql<number>`sum(${checkResultsDaily.total})`.mapWith(Number),
      successCount: sql<number>`sum(${checkResultsDaily.successCount})`.mapWith(Number),
      degradedCount: sql<number>`sum(${checkResultsDaily.degradedCount})`.mapWith(Number),
      failureCount: sql<number>`sum(${checkResultsDaily.failureCount})`.mapWith(Number),
    })
    .from(checkResultsDaily)
    .where(
      and(
        inArray(checkResultsDaily.monitorId, [...monitorIds]),
        gte(checkResultsDaily.bucket, from),
        lt(checkResultsDaily.bucket, new Date(today + DAY_MS)),
      ),
    )
    .groupBy(checkResultsDaily.monitorId, checkResultsDaily.bucket);

  const ids = sql.join(
    monitorIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const pending = await db.execute<{
    monitorId: string;
    dayMs: number;
    total: number;
    successCount: number;
    degradedCount: number;
    failureCount: number;
  }>(sql`
    SELECT h.monitor_id AS "monitorId",
           (extract(epoch FROM date_trunc('day', h.bucket, 'UTC')) * 1000)::float8 AS "dayMs",
           sum(h.total)::int AS "total",
           sum(h.success_count)::int AS "successCount",
           sum(h.degraded_count)::int AS "degradedCount",
           sum(h.failure_count)::int AS "failureCount"
    FROM check_results_hourly h
    WHERE h.monitor_id IN (${ids})
      AND h.bucket >= ${from}::timestamptz
      AND h.bucket < ${new Date(today + DAY_MS)}::timestamptz
      AND NOT EXISTS (
        SELECT 1 FROM check_results_daily d
        WHERE d.monitor_id = h.monitor_id AND d.bucket = date_trunc('day', h.bucket, 'UTC')
      )
    GROUP BY 1, 2
  `);

  const place = (monitorId: string, bucket: Date, counts: Omit<PublicDay, "day">): void => {
    const index = Math.round((bucket.getTime() - from.getTime()) / DAY_MS);
    const series = history.get(monitorId);
    if (series?.[index] !== undefined) series[index] = { day: series[index].day, ...counts };
  };
  for (const { monitorId, bucket, ...counts } of rows) place(monitorId, bucket, counts);
  for (const { monitorId, dayMs, ...counts } of pending.rows) {
    place(monitorId, new Date(dayMs), counts);
  }
  return history;
}

/**
 * Typical response time over the last 24 hours, from the hourly rollup:
 * the check-count-weighted mean of each bucket's median. Null without data.
 */
export async function recentLatency(
  db: Executor,
  monitorIds: readonly string[],
  now: Date,
): Promise<Map<string, number | null>> {
  const latency = new Map<string, number | null>(monitorIds.map((id) => [id, null]));
  if (monitorIds.length === 0) return latency;
  const thisHour = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  const rows = await db
    .select({
      monitorId: checkResultsHourly.monitorId,
      p50Ms: sql<number | null>`
        sum(${checkResultsHourly.p50Ms} * ${checkResultsHourly.total})
          / nullif(sum(${checkResultsHourly.total}) filter (where ${checkResultsHourly.p50Ms} is not null), 0)
      `.mapWith((value: unknown) => (value === null ? null : Number(value))),
    })
    .from(checkResultsHourly)
    .where(
      and(
        inArray(checkResultsHourly.monitorId, [...monitorIds]),
        gte(checkResultsHourly.bucket, new Date(thisHour - 23 * HOUR_MS)),
        lte(checkResultsHourly.bucket, new Date(thisHour)),
      ),
    )
    .groupBy(checkResultsHourly.monitorId);
  for (const row of rows) latency.set(row.monitorId, row.p50Ms);
  return latency;
}

/**
 * Open incidents, then those resolved since `resolvedSince`, newest first,
 * each with its public updates newest first.
 */
export async function pageIncidents(
  db: Executor,
  monitorIds: readonly string[],
  resolvedSince: Date,
  limit = 50,
): Promise<PublicIncident[]> {
  if (monitorIds.length === 0) return [];
  const found = await db
    .select({
      id: incidents.id,
      monitorId: incidents.monitorId,
      severity: incidents.severity,
      startedAt: incidents.startedAt,
      resolvedAt: incidents.resolvedAt,
      durationSeconds: incidents.durationSeconds,
    })
    .from(incidents)
    .where(
      and(
        inArray(incidents.monitorId, [...monitorIds]),
        or(isNull(incidents.resolvedAt), gt(incidents.resolvedAt, resolvedSince)),
      ),
    )
    .orderBy(sql`${incidents.resolvedAt} is not null`, desc(incidents.startedAt))
    .limit(limit);
  if (found.length === 0) return [];

  const updates = await db
    .select({
      id: incidentUpdates.id,
      incidentId: incidentUpdates.incidentId,
      status: incidentUpdates.status,
      message: incidentUpdates.message,
      createdAt: incidentUpdates.createdAt,
    })
    .from(incidentUpdates)
    .where(
      inArray(
        incidentUpdates.incidentId,
        found.map((incident) => incident.id),
      ),
    )
    .orderBy(desc(incidentUpdates.createdAt), desc(incidentUpdates.id));

  const byIncident = new Map<string, PublicIncidentUpdate[]>();
  for (const { incidentId, ...update } of updates) {
    const list = byIncident.get(incidentId) ?? [];
    list.push(update);
    byIncident.set(incidentId, list);
  }
  return found.map((incident) => ({ ...incident, updates: byIncident.get(incident.id) ?? [] }));
}

/**
 * Marks a page's custom domain verified the first time a request reaches us
 * through it: that request is proof its DNS points here. Later calls change nothing.
 */
export async function markCustomDomainVerified(
  db: Executor,
  pageId: string,
  at: Date,
): Promise<void> {
  await db
    .update(statusPages)
    .set({ customDomainVerifiedAt: at })
    .where(and(eq(statusPages.id, pageId), isNull(statusPages.customDomainVerifiedAt)));
}
