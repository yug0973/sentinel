/**
 * /monitors/:id (§9.1): latency percentiles over a chosen range, 90 days of
 * uptime bars, recent checks, incident history and the edit form. Pause and
 * resume update the page before the server answers; deleting asks for the
 * monitor's name.
 */
import { LATENCY_RANGES, type LatencyRange, type MonitorDetail } from "@sentinel/contract";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ApiError } from "../api/client.js";
import {
  useChannels,
  useCheckNow,
  useDailyBars,
  useDeleteMonitor,
  useLatency,
  useMonitor,
  useMonitorIncidents,
  usePauseMonitor,
  useRecentResults,
  useUpdateMonitor,
} from "../api/hooks.js";
import { useUser } from "../components/AppShell.js";
import { ConfirmDelete } from "../components/Dialog.js";
import { EmptyState, LoadError, Loading, PageHeader, useToast } from "../components/Feedback.js";
import { LatencyChart } from "../components/LatencyChart.js";
import {
  MonitorForm,
  channelsPayload,
  formFromMonitor,
  settingsPayload,
} from "../components/MonitorForm.js";
import { MonitorStatusBadge, OutcomeBadge, StatusGlyph } from "../components/Status.js";
import { UptimeStrip } from "../components/UptimeStrip.js";
import {
  formatDateTime,
  formatDay,
  formatDuration,
  formatMs,
  formatTime,
  formatUptime,
} from "../lib/format.js";

const RANGE_LABEL: Record<LatencyRange, string> = {
  "1h": "1 hour",
  "24h": "24 hours",
  "7d": "7 days",
  "30d": "30 days",
  "90d": "90 days",
};

const PAUSE_OPTIONS = [
  { label: "1 hour", ms: 3_600_000 },
  { label: "24 hours", ms: 86_400_000 },
  { label: "7 days", ms: 7 * 86_400_000 },
  { label: "30 days", ms: 30 * 86_400_000 },
] as const;

function Section({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="mb-10">
      <h2 id={id} className="mb-3 text-lg font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

function LatencySection({ monitorId, timeZone }: { monitorId: string; timeZone: string }) {
  const [range, setRange] = useState<LatencyRange>("24h");
  const latency = useLatency(monitorId, range);
  return (
    <Section id="latency" title="Latency">
      <div role="group" aria-label="Chart range" className="mb-3 flex flex-wrap gap-1">
        {LATENCY_RANGES.map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={option === range}
            className={`btn py-1 text-sm ${option === range ? "border-accent bg-raised" : ""}`}
            onClick={() => {
              setRange(option);
            }}
          >
            {RANGE_LABEL[option]}
          </button>
        ))}
      </div>
      <div className="panel p-4">
        {latency.isPending ? (
          <Loading what="latency" />
        ) : latency.isError ? (
          <LoadError error={latency.error} onRetry={() => void latency.refetch()} />
        ) : (
          <LatencyChart series={latency.data} timeZone={timeZone} />
        )}
      </div>
    </Section>
  );
}

function DailySection({ monitorId }: { monitorId: string }) {
  const daily = useDailyBars(monitorId);
  if (daily.isPending) return <Loading what="uptime" />;
  if (daily.isError) return <LoadError error={daily.error} onRetry={() => void daily.refetch()} />;
  const buckets = daily.data.bars.map((bar) => ({ ...bar, start: bar.day }));
  const total = buckets.reduce((sum, bar) => sum + bar.total, 0);
  const available = buckets.reduce((sum, bar) => sum + bar.successCount + bar.degradedCount, 0);
  const withData = daily.data.bars.filter((bar) => bar.total > 0);
  return (
    <Section id="uptime" title="Uptime, last 90 days">
      <div className="panel p-4">
        {total === 0 ? (
          <p className="mb-3 text-muted">
            No checks recorded yet. Each day fills in as checks run.
          </p>
        ) : (
          <p className="num mb-3 text-2xl font-semibold">
            {formatUptime(available / total)}
            <span className="ml-2 text-sm font-normal text-muted">over {String(total)} checks</span>
          </p>
        )}
        <UptimeStrip
          buckets={buckets}
          unit="days"
          height="h-9"
          labelFor={(bucket) => formatDay(bucket.start)}
        />
        <div className="mt-1 flex justify-between text-sm text-muted" aria-hidden="true">
          <span>90 days ago</span>
          <span>Today</span>
        </div>
        {withData.length > 0 && (
          <details className="mt-3">
            <summary className="cursor-pointer text-sm text-accent">Show uptime as a table</summary>
            <div className="mt-2 max-h-72 overflow-auto">
              <table className="num w-full text-left text-sm">
                <caption className="sr-only">Checks per day (UTC)</caption>
                <thead className="text-muted">
                  <tr>
                    <th scope="col" className="py-1 pr-4 font-medium">
                      Day (UTC)
                    </th>
                    <th scope="col" className="py-1 pr-4 font-medium">
                      Checks
                    </th>
                    <th scope="col" className="py-1 pr-4 font-medium">
                      Slow
                    </th>
                    <th scope="col" className="py-1 pr-4 font-medium">
                      Failed
                    </th>
                    <th scope="col" className="py-1 font-medium">
                      Uptime
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {[...withData].reverse().map((bar) => (
                    <tr key={bar.day.getTime()} className="border-t border-line">
                      <td className="py-1 pr-4">{formatDay(bar.day)}</td>
                      <td className="py-1 pr-4">{bar.total}</td>
                      <td className="py-1 pr-4">{bar.degradedCount}</td>
                      <td className="py-1 pr-4">{bar.failureCount}</td>
                      <td className="py-1">
                        {formatUptime((bar.successCount + bar.degradedCount) / bar.total)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}
      </div>
    </Section>
  );
}

function ResultsSection({ monitorId, timeZone }: { monitorId: string; timeZone: string }) {
  const results = useRecentResults(monitorId);
  return (
    <Section id="results" title="Recent checks">
      {results.isPending ? (
        <Loading what="checks" />
      ) : results.isError ? (
        <LoadError error={results.error} onRetry={() => void results.refetch()} />
      ) : results.data.length === 0 ? (
        <p className="text-muted">
          No checks yet. The first one runs within one interval of saving.
        </p>
      ) : (
        <div className="panel overflow-x-auto">
          <table className="num w-full text-left text-sm">
            <thead className="text-muted">
              <tr className="border-b border-line">
                <th scope="col" className="px-4 py-2 font-medium">
                  Time
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  Result
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  Status
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  Latency
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  Detail
                </th>
              </tr>
            </thead>
            <tbody>
              {results.data.map((result) => (
                <tr
                  key={`${result.scheduledFor.toISOString()}-${result.region}`}
                  className="border-b border-line last:border-0"
                >
                  <td className="px-4 py-2 whitespace-nowrap">
                    <time
                      dateTime={result.executedAt.toISOString()}
                      title={formatDateTime(result.executedAt, timeZone)}
                    >
                      {formatTime(result.executedAt, timeZone)}
                    </time>
                  </td>
                  <td className="px-4 py-2">
                    <OutcomeBadge outcome={result.outcome} />
                  </td>
                  <td className="px-4 py-2">{result.statusCode ?? "–"}</td>
                  <td className="px-4 py-2">{formatMs(result.latencyMs)}</td>
                  <td
                    className="max-w-md truncate px-4 py-2 text-muted"
                    title={result.errorMessage ?? undefined}
                  >
                    {result.errorMessage ?? ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

function IncidentsSection({ monitorId, timeZone }: { monitorId: string; timeZone: string }) {
  const incidents = useMonitorIncidents(monitorId);
  return (
    <Section id="incidents" title="Incident history">
      {incidents.isPending ? (
        <Loading what="incidents" />
      ) : incidents.isError ? (
        <LoadError error={incidents.error} onRetry={() => void incidents.refetch()} />
      ) : incidents.data.length === 0 ? (
        <p className="text-muted">
          No incidents. When checks fail past the threshold, one opens here.
        </p>
      ) : (
        <ul className="panel divide-y divide-line">
          {incidents.data.map((incident) => (
            <li key={incident.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
              <StatusGlyph
                tone={
                  incident.status === "resolved"
                    ? "up"
                    : incident.severity === "down"
                      ? "down"
                      : "degraded"
                }
              />
              <Link to={`/incidents/${incident.id}`} className="font-medium hover:underline">
                {incident.status === "resolved" ? "Resolved" : "Open"}{" "}
                {incident.severity === "down" ? "outage" : "slowdown"}
              </Link>
              <span className="text-sm text-muted">
                {formatTime(incident.startedAt, timeZone)}
                {incident.durationSeconds !== null &&
                  `, lasted ${formatDuration(incident.durationSeconds)}`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function PauseControl({ monitor }: { monitor: MonitorDetail }) {
  const pause = usePauseMonitor(monitor.id);
  const toast = useToast();
  const [choice, setChoice] = useState<number>(PAUSE_OPTIONS[0].ms);
  if (monitor.status === "PAUSED") {
    return (
      <button
        type="button"
        className="btn"
        disabled={pause.isPending}
        onClick={() => {
          pause.mutate(null, {
            onSuccess: () => {
              toast.info(`Checks for “${monitor.name}” resumed.`);
            },
            onError: toast.error,
          });
        }}
      >
        Resume checks
      </button>
    );
  }
  return (
    <div className="flex">
      <label htmlFor="pause-for" className="sr-only">
        Pause for
      </label>
      <select
        id="pause-for"
        className="input w-auto rounded-r-none border-r-0 py-1"
        value={choice}
        onChange={(event) => {
          setChoice(Number(event.target.value));
        }}
      >
        {PAUSE_OPTIONS.map((option) => (
          <option key={option.ms} value={option.ms}>
            {option.label}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="btn rounded-l-none"
        disabled={pause.isPending}
        onClick={() => {
          pause.mutate(new Date(Date.now() + choice), {
            onSuccess: () => {
              toast.info(`Checks for “${monitor.name}” paused.`);
            },
            onError: toast.error,
          });
        }}
      >
        Pause
      </button>
    </div>
  );
}

export function MonitorDetailPage() {
  const { id = "" } = useParams();
  const user = useUser();
  const navigate = useNavigate();
  const toast = useToast();
  const monitor = useMonitor(id);
  const channels = useChannels();
  const update = useUpdateMonitor(id);
  const remove = useDeleteMonitor(id);
  const checkNow = useCheckNow(id);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);

  if (monitor.isPending) return <Loading what="the monitor" />;
  if (monitor.isError) {
    if (monitor.error instanceof ApiError && monitor.error.status === 404) {
      return (
        <EmptyState
          title="This monitor doesn't exist"
          action={
            <Link to="/" className="btn">
              Back to the overview
            </Link>
          }
        >
          It may have been deleted, or the link belongs to another account.
        </EmptyState>
      );
    }
    return <LoadError error={monitor.error} onRetry={() => void monitor.refetch()} />;
  }
  const data = monitor.data;
  const paused = data.status === "PAUSED";

  return (
    <>
      <PageHeader
        title={data.name}
        description={
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <MonitorStatusBadge monitor={data} />
            <span className="break-all">{data.target}</span>
            {paused && data.pausedUntil !== null && (
              <span>Paused until {formatTime(data.pausedUntil, user.timezone)}</span>
            )}
          </span>
        }
        actions={
          <>
            <button
              type="button"
              className="btn"
              disabled={checkNow.isPending || paused || !data.enabled}
              onClick={() => {
                checkNow.mutate(undefined, {
                  onSuccess: () => {
                    toast.info("Check queued. The result appears in a few seconds.");
                  },
                  onError: toast.error,
                });
              }}
            >
              Check now
            </button>
            <PauseControl monitor={data} />
            <button
              type="button"
              className="btn"
              aria-expanded={editing}
              aria-controls="edit-monitor"
              onClick={() => {
                setEditing((current) => !current);
              }}
            >
              {editing ? "Close editor" : "Edit"}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => {
                setDeleting(true);
              }}
            >
              Delete
            </button>
          </>
        }
      />

      {editing && (
        <section id="edit-monitor" aria-labelledby="edit-title" className="panel mb-10 p-5">
          <h2 id="edit-title" className="mb-4 text-lg font-semibold">
            Edit monitor
          </h2>
          {channels.isPending ? (
            <Loading what="channels" />
          ) : channels.isError ? (
            <LoadError error={channels.error} onRetry={() => void channels.refetch()} />
          ) : (
            <MonitorForm
              initial={formFromMonitor(data)}
              channels={channels.data}
              submitLabel="Save changes"
              pendingLabel="Saving…"
              submitting={update.isPending}
              submitError={update.error}
              onSubmit={(form) => {
                update.mutate(
                  { ...settingsPayload(form), channels: channelsPayload(form) },
                  {
                    onSuccess: () => {
                      toast.info("Changes saved.");
                      setEditing(false);
                    },
                  },
                );
              }}
              onCancel={() => {
                setEditing(false);
              }}
            />
          )}
        </section>
      )}

      <LatencySection monitorId={id} timeZone={user.timezone} />
      <DailySection monitorId={id} />
      <ResultsSection monitorId={id} timeZone={user.timezone} />
      <IncidentsSection monitorId={id} timeZone={user.timezone} />

      <ConfirmDelete
        open={deleting}
        onClose={() => {
          setDeleting(false);
        }}
        what="monitor"
        name={data.name}
        consequence="Its checks, history and incidents are deleted, and it disappears from status pages."
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => {
          remove.mutate(undefined, {
            onSuccess: () => {
              toast.info(`Monitor “${data.name}” deleted.`);
              void navigate("/");
            },
          });
        }}
      />
    </>
  );
}
