/**
 * /incidents (§9.1): open, resolved or all incidents, newest first, loaded a
 * page at a time. The filter lives in the URL, so it survives a reload.
 */
import type { Incident } from "@sentinel/contract";
import { Link, useSearchParams } from "react-router";
import { useIncidents, useOverview } from "../api/hooks.js";
import { useUser } from "../components/AppShell.js";
import { EmptyState, LoadError, Loading, PageHeader } from "../components/Feedback.js";
import { StatusGlyph } from "../components/Status.js";
import { useNow } from "../lib/now.js";
import { formatDuration, formatTime } from "../lib/format.js";

const FILTERS = [
  { value: "open", label: "Open" },
  { value: "resolved", label: "Resolved" },
  { value: "all", label: "All" },
] as const;
type Filter = (typeof FILTERS)[number]["value"];

function parseFilter(value: string | null): Filter {
  return FILTERS.find((filter) => filter.value === value)?.value ?? "open";
}

export function incidentTitle(incident: Incident, monitorName: string): string {
  const what = incident.severity === "down" ? "outage" : "slowdown";
  return `${monitorName} ${what}`;
}

export function IncidentsPage() {
  const user = useUser();
  const now = useNow();
  const [params, setParams] = useSearchParams();
  const filter = parseFilter(params.get("status"));
  const incidents = useIncidents(filter);
  const overview = useOverview();
  const names = new Map(
    overview.data?.monitors.map((entry) => [entry.monitor.id, entry.monitor.name]),
  );
  const items = incidents.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <>
      <PageHeader
        title="Incidents"
        description="Opened when a monitor fails past its threshold; closed when it recovers."
      />
      <div role="group" aria-label="Show incidents" className="mb-4 flex gap-1">
        {FILTERS.map((option) => (
          <button
            key={option.value}
            type="button"
            aria-pressed={option.value === filter}
            className={`btn py-1 text-sm ${option.value === filter ? "border-accent bg-raised" : ""}`}
            onClick={() => {
              setParams(option.value === "open" ? {} : { status: option.value }, { replace: true });
            }}
          >
            {option.label}
          </button>
        ))}
      </div>

      {incidents.isPending ? (
        <Loading what="incidents" />
      ) : incidents.isError ? (
        <LoadError error={incidents.error} onRetry={() => void incidents.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState
          title={filter === "open" ? "No open incidents" : "No incidents yet"}
          action={
            filter === "open" ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setParams({ status: "resolved" }, { replace: true });
                }}
              >
                Show resolved incidents
              </button>
            ) : undefined
          }
        >
          {filter === "open"
            ? "Every monitor is passing its checks. Past incidents stay under Resolved."
            : "Incidents appear here when a monitor fails its checks enough times in a row."}
        </EmptyState>
      ) : (
        <>
          <ul className="panel divide-y divide-line">
            {items.map((incident) => {
              const open = incident.status === "open";
              const durationSeconds =
                incident.durationSeconds ?? (now - incident.startedAt.getTime()) / 1000;
              return (
                <li
                  key={incident.id}
                  className="grid gap-x-6 gap-y-1 px-4 py-3 sm:grid-cols-[1fr_auto]"
                >
                  <div className="flex min-w-0 items-start gap-3">
                    <span className="mt-1.5">
                      <StatusGlyph
                        tone={open ? (incident.severity === "down" ? "down" : "degraded") : "up"}
                      />
                    </span>
                    <div className="min-w-0">
                      <Link
                        to={`/incidents/${incident.id}`}
                        className="font-semibold hover:underline"
                      >
                        {incidentTitle(incident, names.get(incident.monitorId) ?? "Monitor")}
                      </Link>
                      {incident.causeMessage !== null && (
                        <p className="truncate text-sm text-muted">{incident.causeMessage}</p>
                      )}
                    </div>
                  </div>
                  <p className="num text-sm text-muted sm:text-right">
                    {open ? "Open" : "Resolved"}
                    {open && incident.acknowledgedAt !== null && ", acknowledged"}
                    <br />
                    {formatTime(incident.startedAt, user.timezone)},{" "}
                    {formatDuration(durationSeconds)}
                  </p>
                </li>
              );
            })}
          </ul>
          {incidents.hasNextPage && (
            <button
              type="button"
              className="btn mt-4"
              disabled={incidents.isFetchingNextPage}
              onClick={() => void incidents.fetchNextPage()}
            >
              {incidents.isFetchingNextPage ? "Loading…" : "Show older incidents"}
            </button>
          )}
        </>
      )}
    </>
  );
}
