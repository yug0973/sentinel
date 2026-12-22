/**
 * The overview (§9.1 "/"): open incidents pinned at the top, then every
 * monitor, grouped by project, with its status, last 24 hours, uptime, p95
 * and last check. Refreshes every 15 seconds.
 */
import type { Overview, OverviewMonitor } from "@sentinel/contract";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { useAcknowledge, useOverview } from "../api/hooks.js";
import { useUser, type FocusSearchState } from "../components/AppShell.js";
import { EmptyState, LoadError, Loading, PageHeader, useToast } from "../components/Feedback.js";
import { MonitorStatusBadge, StatusGlyph } from "../components/Status.js";
import { UptimeStrip } from "../components/UptimeStrip.js";
import { useNow } from "../lib/now.js";
import { formatAgo, formatDuration, formatMs, formatTime, formatUptime } from "../lib/format.js";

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
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 border-l-4 border-l-down bg-surface px-4 py-3">
      <StatusGlyph tone={incident.severity === "down" ? "down" : "degraded"} />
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

/** One line per monitor from `lg`; stacked below it, where the sidebar leaves too little width. */
function MonitorRow({ entry, timeZone }: { entry: OverviewMonitor; timeZone: string }) {
  const { monitor, lastCheck } = entry;
  const buckets = entry.hours.map((hour) => ({ ...hour, start: hour.hour }));
  return (
    <li className="grid grid-cols-1 items-center gap-x-6 gap-y-2 px-4 py-3 lg:grid-cols-[minmax(0,1.4fr)_minmax(9rem,1fr)_repeat(3,5.5rem)]">
      <div className="min-w-0">
        <Link to={`/monitors/${monitor.id}`} className="font-semibold hover:underline">
          {monitor.name}
        </Link>
        <div className="flex min-w-0 items-center gap-3 text-sm">
          <MonitorStatusBadge monitor={monitor} />
          <span className="truncate text-muted" title={monitor.target}>
            {monitor.target}
          </span>
        </div>
      </div>
      <UptimeStrip
        buckets={buckets}
        unit="hours"
        labelFor={(bucket) => formatTime(bucket.start, timeZone)}
      />
      <p className="num text-sm">
        <span className="lg:sr-only">Uptime 24 h: </span>
        {formatUptime(entry.uptime24h)}
      </p>
      <p className="num text-sm">
        <span className="lg:sr-only">p95 latency: </span>
        {formatMs(entry.p95Ms24h)}
      </p>
      <p className="num text-sm text-muted">
        <span className="lg:sr-only">Last checked: </span>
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
  const down = monitors.filter((entry) => entry.monitor.status === "DOWN").length;
  const summary =
    monitors.length === 0
      ? undefined
      : openIncidents.length === 0
        ? monitors.length === 1
          ? "Your monitor has no open incidents."
          : `None of your ${String(monitors.length)} monitors has an open incident.`
        : `${String(openIncidents.length)} open ${openIncidents.length === 1 ? "incident" : "incidents"}${down > 0 ? `, ${String(down)} ${down === 1 ? "monitor" : "monitors"} down` : ""}.`;

  return (
    <>
      <PageHeader title="Overview" description={summary} actions={newMonitor} />

      {openIncidents.length > 0 && (
        <section aria-labelledby="open-incidents" className="mb-8">
          <h2 id="open-incidents" className="mb-2 font-semibold">
            Open incidents
          </h2>
          <ul className="panel divide-y divide-line overflow-hidden">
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
              placeholder="Search by name, URL or project  ( / )"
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
                  className="hidden grid-cols-[minmax(0,1.4fr)_minmax(9rem,1fr)_repeat(3,5.5rem)] gap-x-6 border-b border-line px-4 py-2 text-sm text-muted lg:grid"
                >
                  <span>Monitor</span>
                  <span>Last 24 hours</span>
                  <span>Uptime</span>
                  <span>p95</span>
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
