/**
 * The overview (§9.1 "/"): the verdict in one line, open incidents pinned
 * under it, then every monitor, grouped by project and worst first, with its
 * status, last 24 hours, uptime, p95 and last check. Refreshes every 15 seconds.
 */
import type { Monitor, Overview, OverviewMonitor } from "@sentinel/contract";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { useAcknowledge, useOverview } from "../api/hooks.js";
import { useUser, type FocusSearchState } from "../components/AppShell.js";
import { EmptyState, LoadError, Loading, PageHeader, useToast } from "../components/Feedback.js";
import { MonitorStatusBadge, StatusGlyph, monitorTone, type Tone } from "../components/Status.js";
import { UptimeStrip } from "../components/UptimeStrip.js";
import { useNow } from "../lib/now.js";
import {
  formatAgo,
  formatDuration,
  formatMs,
  formatTarget,
  formatTime,
  formatUptime,
} from "../lib/format.js";

const COLUMNS = "lg:grid-cols-[minmax(0,1.4fr)_minmax(9rem,1fr)_repeat(3,5.5rem)]";

function PinnedIncident({
  entry,
  timeZone,
}: {
  entry: Overview["openIncidents"][number];
  timeZone: string;
}) {
  const acknowledge = useAcknowledge(entry.incident.id);
  const toast = useToast();
  const now = useNow();
  const { incident, monitor } = entry;
  const ageSeconds = (now - incident.startedAt.getTime()) / 1000;
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
      <StatusGlyph tone={incident.severity === "down" ? "down" : "degraded"} size={16} />
      <div className="min-w-0 flex-1">
        <Link to={`/incidents/${incident.id}`} className="font-semibold hover:underline">
          {monitor.name} is {incident.severity === "down" ? "down" : "degraded"}
        </Link>
        <p className="text-sm text-muted">
          Since {formatTime(incident.startedAt, timeZone)} ({formatDuration(ageSeconds)})
        </p>
        {incident.causeMessage !== null && (
          <p className="text-sm text-muted">{incident.causeMessage}</p>
        )}
      </div>
      {incident.acknowledgedAt === null ? (
        <button
          type="button"
          className="btn"
          disabled={acknowledge.isPending}
          onClick={() => {
            acknowledge.mutate(undefined, { onError: toast.error });
          }}
        >
          Acknowledge
        </button>
      ) : (
        <span className="text-sm text-muted">Acknowledged</span>
      )}
    </li>
  );
}

const WORST_FIRST: readonly Tone[] = ["down", "degraded", "nodata", "up", "paused"];

/** Trouble first, then by name, so what needs attention never hides below the fold. */
export function byUrgency(a: OverviewMonitor, b: OverviewMonitor): number {
  const rank = (entry: OverviewMonitor) => WORST_FIRST.indexOf(monitorTone(entry.monitor).tone);
  return rank(a) - rank(b) || a.monitor.name.localeCompare(b.monitor.name);
}

/** The state of everything in one sentence, for the top of the page. */
export function verdict(monitors: readonly Pick<Monitor, "status" | "lastCheckedAt">[]): {
  tone: Tone;
  text: string;
} {
  const count = (tone: Tone) => monitors.filter((m) => monitorTone(m).tone === tone).length;
  const plural = (n: number) => `${String(n)} ${n === 1 ? "monitor" : "monitors"}`;
  const [down, degraded, waiting, up, paused] = WORST_FIRST.map(count) as [
    number,
    number,
    number,
    number,
    number,
  ];
  if (down > 0) {
    const slow = degraded > 0 ? `, ${String(degraded)} degraded` : "";
    return { tone: "down", text: `${String(down)} of ${plural(monitors.length)} down${slow}` };
  }
  if (degraded > 0) {
    return { tone: "degraded", text: `${String(degraded)} of ${plural(monitors.length)} degraded` };
  }
  if (up === 0 && waiting === 0) return { tone: "paused", text: "Every monitor is paused" };
  if (up === 0) return { tone: "nodata", text: "Waiting for the first checks" };
  const rest = [
    waiting > 0 ? `${String(waiting)} waiting for a first check` : null,
    paused > 0 ? `${String(paused)} paused` : null,
  ].filter((part) => part !== null);
  if (rest.length > 0) return { tone: "up", text: `${plural(up)} up, ${rest.join(", ")}` };
  return { tone: "up", text: up === 1 ? "Your monitor is up" : `All ${plural(up)} are up` };
}

/** One line per monitor from `lg`; stacked below it, where the sidebar leaves too little width. */
function MonitorRow({ entry, timeZone }: { entry: OverviewMonitor; timeZone: string }) {
  const { monitor, lastCheck } = entry;
  const buckets = entry.hours.map((hour) => ({ ...hour, start: hour.hour }));
  return (
    <li
      className={`relative grid grid-cols-3 items-center gap-x-6 gap-y-2.5 px-4 py-3.5 transition-colors duration-150 hover:bg-raised/50 ${COLUMNS}`}
    >
      <div className="col-span-3 min-w-0 lg:col-span-1">
        {/* The link covers the whole row; the strip sits above it to keep its tooltips. */}
        <Link
          to={`/monitors/${monitor.id}`}
          className="row-link font-semibold break-words after:absolute after:inset-0"
        >
          {monitor.name}
        </Link>
        <div className="flex min-w-0 items-center gap-3 text-sm">
          <MonitorStatusBadge monitor={monitor} />
          <span className="truncate text-muted" title={monitor.target}>
            {formatTarget(monitor.target)}
          </span>
        </div>
      </div>
      <div className="pointer-events-none relative z-10 col-span-3 lg:pointer-events-auto lg:col-span-1">
        <UptimeStrip
          buckets={buckets}
          unit="hours"
          labelFor={(bucket) => formatTime(bucket.start, timeZone)}
        />
      </div>
      <p className="num text-sm">
        <span className="block text-muted lg:sr-only">Uptime 24 h </span>
        {formatUptime(entry.uptime24h)}
      </p>
      <p className="num text-sm">
        <span className="block text-muted lg:sr-only">p95 latency </span>
        {formatMs(entry.p95Ms24h)}
      </p>
      <p className="num text-sm lg:text-muted">
        <span className="block text-muted lg:sr-only">Checked </span>
        {lastCheck === null ? (
          "Not yet"
        ) : (
          <time
            dateTime={lastCheck.executedAt.toISOString()}
            title={formatTime(lastCheck.executedAt, timeZone)}
          >
            {formatAgo(lastCheck.executedAt)}
          </time>
        )}
      </p>
    </li>
  );
}

export function matchesSearch(entry: OverviewMonitor, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  return [entry.monitor.name, entry.monitor.target, entry.project.name].some((value) =>
    value.toLowerCase().includes(needle),
  );
}

export function OverviewPage() {
  const user = useUser();
  const overview = useOverview();
  const location = useLocation();
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const focusRequest = (location.state as FocusSearchState | null)?.focusSearch;

  useEffect(() => {
    if (focusRequest !== undefined) search.current?.focus();
  }, [focusRequest, overview.isSuccess]);

  const groups = useMemo(() => {
    const byProject = new Map<string, { name: string; monitors: OverviewMonitor[] }>();
    for (const entry of overview.data?.monitors ?? []) {
      if (!matchesSearch(entry, query)) continue;
      const group = byProject.get(entry.project.id) ?? { name: entry.project.name, monitors: [] };
      group.monitors.push(entry);
      byProject.set(entry.project.id, group);
    }
    for (const group of byProject.values()) group.monitors.sort(byUrgency);
    return [...byProject.entries()];
  }, [overview.data, query]);

  const newMonitor = (
    <Link to="/monitors/new" className="btn btn-primary">
      New monitor
    </Link>
  );

  if (overview.isPending) return <Loading what="your monitors" />;
  if (overview.isError) {
    return <LoadError error={overview.error} onRetry={() => void overview.refetch()} />;
  }

  const { monitors, openIncidents } = overview.data;
  const { tone, text } = verdict(monitors.map((entry) => entry.monitor));
  const summary =
    monitors.length === 0 ? undefined : (
      <span className="flex items-center gap-2 text-lg text-ink">
        <StatusGlyph tone={tone} size={14} />
        {text}
      </span>
    );

  return (
    <>
      <PageHeader title="Overview" description={summary} actions={newMonitor} />

      {openIncidents.length > 0 && (
        <section aria-labelledby="open-incidents" className="mb-8">
          <h2 id="open-incidents" className="mb-2 font-semibold">
            Open incidents
          </h2>
          <ul className="panel divide-y divide-line border-down">
            {openIncidents.map((entry) => (
              <PinnedIncident key={entry.incident.id} entry={entry} timeZone={user.timezone} />
            ))}
          </ul>
        </section>
      )}

      {monitors.length === 0 ? (
        <EmptyState title="Nothing is being watched yet" action={newMonitor}>
          Add a monitor for a URL, port or certificate. Sentinel checks it on your schedule, opens
          an incident when it fails, and closes it when it recovers.
        </EmptyState>
      ) : (
        <>
          <div className="mb-4 max-w-sm">
            <label htmlFor="monitor-search" className="sr-only">
              Search monitors
            </label>
            <input
              id="monitor-search"
              ref={search}
              type="search"
              className="input"
              placeholder="Search by name, URL or project"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
              }}
            />
          </div>
          {groups.length === 0 && (
            <p className="text-muted">No monitor matches “{query}”. Try part of its name or URL.</p>
          )}
          {groups.map(([projectId, group]) => (
            <section key={projectId} aria-labelledby={`project-${projectId}`} className="mb-8">
              <h2 id={`project-${projectId}`} className="mb-2 font-semibold">
                {group.name}
              </h2>
              <div className="panel overflow-hidden">
                <div
                  aria-hidden="true"
                  className={`hidden gap-x-6 border-b border-line px-4 py-2 text-sm text-muted lg:grid ${COLUMNS}`}
                >
                  <span>Monitor</span>
                  <span>Last 24 hours</span>
                  <span>Uptime 24 h</span>
                  <span>p95 latency</span>
                  <span>Checked</span>
                </div>
                <ul className="divide-y divide-line">
                  {group.monitors.map((entry) => (
                    <MonitorRow key={entry.monitor.id} entry={entry} timeZone={user.timezone} />
                  ))}
                </ul>
              </div>
            </section>
          ))}
        </>
      )}
    </>
  );
}
