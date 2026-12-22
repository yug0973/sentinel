/**
 * What a public status page says (§10), decided apart from how it looks.
 *
 * `buildView` is pure: the database reads go in, a plain description of the
 * page comes out. The renderer, the RSS feed and the ETag all work from this
 * one value, so they can never disagree about the state of a service.
 *
 * Times are truncated to the minute. The page shows nothing finer, and it
 * keeps the view, and so the ETag, stable between requests in one minute.
 */
import { uptimeRatio } from "@sentinel/core";
import type { Executor, StatusPage } from "@sentinel/db";
import { publicStatus } from "@sentinel/db";
import type { PublicDay, PublicIncident, PublicMonitor } from "@sentinel/db";

export const HISTORY_DAYS = 90;
export const RESOLVED_WINDOW_DAYS = 30;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** A service as a visitor sees it. Maintenance outranks the probe's verdict: planned work is not an outage. */
export type PublicState = "operational" | "degraded" | "outage" | "maintenance" | "paused";
export type OverallState = "operational" | "degraded" | "outage";
/** A day on the bar: no failed or slow checks, some, at least 1% failed, or not checked. */
export type DayTone = "up" | "partial" | "down" | "none";

export interface DayView {
  readonly day: Date;
  readonly tone: DayTone;
  readonly uptime: number | null;
  readonly total: number;
  readonly failureCount: number;
  readonly degradedCount: number;
}

export interface MonitorView {
  readonly id: string;
  readonly name: string;
  readonly state: PublicState;
  readonly flapping: boolean;
  /** Over the whole bar. */
  readonly uptime: number | null;
  /** Typical response time over the last 24 hours; null when hidden or unknown. */
  readonly latencyMs: number | null;
  readonly days: readonly DayView[];
}

export interface MonitorGroup {
  /** Null for monitors shown without a group heading. */
  readonly name: string | null;
  readonly monitors: readonly MonitorView[];
}

export interface IncidentView {
  readonly id: string;
  readonly monitorId: string;
  readonly monitorName: string;
  readonly severity: PublicIncident["severity"];
  readonly startedAt: Date;
  readonly resolvedAt: Date | null;
  /** Final for a resolved incident, so far for an open one. */
  readonly durationSeconds: number;
  readonly updates: PublicIncident["updates"];
}

export interface StatusView {
  readonly pageId: string;
  readonly title: string;
  readonly description: string;
  readonly accentColor: string | null;
  readonly logoUrl: string | null;
  readonly showUptime: boolean;
  readonly showLatency: boolean;
  readonly overall: OverallState;
  readonly groups: readonly MonitorGroup[];
  /** Newest first. */
  readonly active: readonly IncidentView[];
  /** Resolved in the last 30 days, newest first. */
  readonly resolved: readonly IncidentView[];
  /** The minute this view describes. */
  readonly asOf: Date;
}

export interface StatusData {
  readonly page: StatusPage;
  readonly monitors: readonly PublicMonitor[];
  readonly history: ReadonlyMap<string, readonly PublicDay[]>;
  readonly latency: ReadonlyMap<string, number | null>;
  readonly incidents: readonly PublicIncident[];
}

export function truncateToMinute(at: Date): Date {
  return new Date(Math.floor(at.getTime() / MINUTE_MS) * MINUTE_MS);
}

export function publicStateOf(monitor: PublicMonitor): PublicState {
  if (monitor.inMaintenance) return "maintenance";
  if (monitor.paused) return "paused";
  if (monitor.status === "DOWN") return "outage";
  if (monitor.status === "DEGRADED") return "degraded";
  return "operational";
}

export function overallStateOf(states: readonly PublicState[]): OverallState {
  if (states.includes("outage")) return "outage";
  if (states.includes("degraded")) return "degraded";
  return "operational";
}

export function dayToneOf(day: PublicDay): DayTone {
  const uptime = uptimeRatio([day]);
  if (uptime === null) return "none";
  if (uptime < 0.99) return "down";
  if (day.failureCount > 0 || day.degradedCount > 0) return "partial";
  return "up";
}

/** Groups in order of first appearance; consecutive monitors without a group share one section. */
export function groupMonitors(
  monitors: readonly (MonitorView & { readonly group: string | null })[],
): MonitorGroup[] {
  const groups: { name: string | null; monitors: MonitorView[] }[] = [];
  const named = new Map<string, MonitorView[]>();
  for (const { group, ...monitor } of monitors) {
    if (group === null) {
      const last = groups.at(-1);
      if (last?.name === null) last.monitors.push(monitor);
      else groups.push({ name: null, monitors: [monitor] });
      continue;
    }
    const existing = named.get(group);
    if (existing !== undefined) {
      existing.push(monitor);
    } else {
      const list = [monitor];
      named.set(group, list);
      groups.push({ name: group, monitors: list });
    }
  }
  return groups;
}

export function buildView(data: StatusData, now: Date): StatusView {
  const asOf = truncateToMinute(now);
  const { page } = data;

  const monitors = data.monitors.map((monitor) => {
    const history = data.history.get(monitor.monitorId) ?? [];
    const days = history.map((day) => ({
      day: day.day,
      tone: dayToneOf(day),
      uptime: uptimeRatio([day]),
      total: day.total,
      failureCount: day.failureCount,
      degradedCount: day.degradedCount,
    }));
    return {
      id: monitor.monitorId,
      name: monitor.displayName,
      group: monitor.groupName,
      state: publicStateOf(monitor),
      flapping: monitor.flapping,
      uptime: uptimeRatio(history),
      latencyMs: page.showLatency ? (data.latency.get(monitor.monitorId) ?? null) : null,
      days,
    };
  });

  const names = new Map(data.monitors.map((monitor) => [monitor.monitorId, monitor.displayName]));
  const incidents = data.incidents.map((incident): IncidentView => ({
    id: incident.id,
    monitorId: incident.monitorId,
    monitorName: names.get(incident.monitorId) ?? "",
    severity: incident.severity,
    startedAt: incident.startedAt,
    resolvedAt: incident.resolvedAt,
    durationSeconds:
      incident.durationSeconds ??
      Math.max(
        0,
        Math.floor(((incident.resolvedAt ?? asOf).getTime() - incident.startedAt.getTime()) / 1000),
      ),
    updates: incident.updates,
  }));

  return {
    pageId: page.id,
    title: page.title,
    description: page.description,
    accentColor: page.theme.accentColor ?? null,
    logoUrl: page.theme.logoUrl ?? null,
    showUptime: page.showUptimePercentage,
    showLatency: page.showLatency,
    overall: overallStateOf(monitors.map((monitor) => monitor.state)),
    groups: groupMonitors(monitors),
    active: incidents.filter((incident) => incident.resolvedAt === null),
    resolved: incidents.filter((incident) => incident.resolvedAt !== null),
    asOf,
  };
}

/** Every read the page needs: rollups, monitor rows, incidents. Never check_results. */
export async function loadStatusData(
  db: Executor,
  page: StatusPage,
  now: Date,
): Promise<StatusData> {
  const monitors = await publicStatus.pageMonitors(db, page.id, now);
  const ids = monitors.map((monitor) => monitor.monitorId);
  const [history, latency, incidents] = await Promise.all([
    publicStatus.dailyHistory(db, ids, HISTORY_DAYS, now),
    page.showLatency
      ? publicStatus.recentLatency(db, ids, now)
      : Promise.resolve(new Map<string, number | null>()),
    publicStatus.pageIncidents(db, ids, new Date(now.getTime() - RESOLVED_WINDOW_DAYS * DAY_MS)),
  ]);
  return { page, monitors, history, latency, incidents };
}
