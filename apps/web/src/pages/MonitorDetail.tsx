/**
 * /monitors/:id (§9.1): the monitor's vital facts, latency percentiles over a
 * chosen range, 90 days of uptime bars, incident history, recent checks and
 * the edit form. Pause and
 * resume update the page before the server answers; deleting asks for the
 * monitor's name.
 */
import { LATENCY_RANGES, type LatencyRange, type MonitorDetail } from "@sentinel/contract";
import { useEffect, useState } from "react";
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
  useMonitorOverview,
  usePauseMonitor,
  useRecentResults,
  useUpdateMonitor,
} from "../api/hooks.js";
import { useUser } from "../components/AppShell.js";
import { ConfirmDelete } from "../components/Dialog.js";
import { EmptyState, LoadError, Loading, PageHeader, useToast } from "../components/Feedback.js";
import { Icon } from "../components/Icons.js";
import { LatencyChart } from "../components/LatencyChart.js";
import {
  MonitorForm,
  channelsPayload,
  formFromMonitor,
  settingsPayload,
} from "../components/MonitorForm.js";
import { MonitorStatusBadge, OutcomeBadge, StatusGlyph } from "../components/Status.js";
import { UptimeStrip } from "../components/UptimeStrip.js";
import { useNow } from "../lib/now.js";
import {
  formatAgo,
  formatDateTime,
  formatDay,
  formatDuration,
  formatInterval,
  formatMs,
  formatTarget,
  formatTime,
  formatUptime,
} from "../lib/format.js";

const RANGE_LABEL: Record<LatencyRange, string> = {
  "1h": "Last hour",
  "24h": "Last 24 hours",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
};

const PAUSE_OPTIONS = [
  { label: "1 hour", ms: 3_600_000 },
  { label: "24 hours", ms: 86_400_000 },
  { label: "7 days", ms: 7 * 86_400_000 },
  { label: "30 days", ms: 30 * 86_400_000 },
] as const;

/** Recent checks shown before "Show all". */
const RESULTS_AT_FIRST = 8;

/** A monitor younger than this opens on the last hour: a day's chart would be mostly empty. */
const YOUNG_MS = 3 * 3_600_000;

function Section({
  id,
  title,
  actions,
  children,
}: {
  id: string;
  title: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="mb-10">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 id={id} className="text-lg font-semibold">
          {title}
        </h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** What an operator asks first: is it fine, how fast, how often, and who gets told. */
function Facts({ monitor }: { monitor: MonitorDetail }) {
  const overview = useMonitorOverview(monitor.id);
  const channels = useChannels();
  const now = useNow();
  const entry = overview.data;
  const names = monitor.channels.flatMap(
    (link) => channels.data?.find((channel) => channel.id === link.channelId)?.name ?? [],
  );
  const facts = [
    {
      label: "Last check",
      value:
        monitor.lastCheckedAt === null
          ? "Not yet"
          : formatAgo(monitor.lastCheckedAt, new Date(now)),
    },
    { label: "Uptime 24 h", value: formatUptime(entry?.uptime24h ?? null) },
    { label: "p95 latency 24 h", value: formatMs(entry?.p95Ms24h ?? null) },
    { label: "Checked every", value: formatInterval(monitor.intervalSeconds) },
  ];
  return (
    <dl className="panel mb-10 grid grid-cols-2 gap-x-6 gap-y-6 p-6 lg:grid-cols-5">
      {facts.map((fact) => (
        <div key={fact.label}>
          <dt className="text-sm text-muted">{fact.label}</dt>
          <dd className="num mt-1 text-xl leading-tight font-semibold tracking-[-0.02em]">
            {fact.value}
          </dd>
        </div>
      ))}
      <div className="col-span-2 min-w-0 lg:col-span-1">
        <dt className="text-sm text-muted">Alerts go to</dt>
        <dd className="mt-1 text-xl leading-tight font-semibold tracking-[-0.02em] break-words">
          {monitor.channels.length === 0 ? (
            <span className="inline-flex items-center gap-1.5">
              <StatusGlyph tone="degraded" />
              No one
            </span>
          ) : channels.isPending ? (
            "…"
          ) : names.length === 0 ? (
            `${String(monitor.channels.length)} ${monitor.channels.length === 1 ? "channel" : "channels"}`
          ) : (
            names.join(", ")
          )}
        </dd>
      </div>
    </dl>
  );
}

function LatencySection({ monitor, timeZone }: { monitor: MonitorDetail; timeZone: string }) {
  const [range, setRange] = useState<LatencyRange>(() =>
    Date.now() - monitor.createdAt.getTime() < YOUNG_MS ? "1h" : "24h",
  );
  const latency = useLatency(monitor.id, range);
  return (
    <Section
      id="latency"
      title="Latency"
      actions={
        <div role="group" aria-label="Chart range" className="segmented">
          {LATENCY_RANGES.map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={option === range}
              title={RANGE_LABEL[option]}
              onClick={() => {
                setRange(option);
              }}
            >
              {option}
            </button>
          ))}
        </div>
      }
    >
      <div className="panel p-5 sm:p-6">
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
      <div className="panel p-5 sm:p-6">
        {total === 0 ? (
          <p className="mb-3 text-muted">
            No checks recorded yet. Each day fills in as checks run.
          </p>
        ) : (
          <p className="num mb-4 text-4xl font-semibold tracking-[-0.03em]">
            {formatUptime(available / total)}
            <span className="ml-2 text-base font-normal tracking-normal text-muted">
              over {total.toLocaleString("en-GB")} checks
            </span>
          </p>
        )}
        <UptimeStrip
          buckets={buckets}
          unit="days"
          height="h-12"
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
  const [all, setAll] = useState(false);
  const shown = all ? results.data : results.data?.slice(0, RESULTS_AT_FIRST);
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
              {shown?.map((result) => (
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
          {!all && results.data.length > RESULTS_AT_FIRST && (
            <button
              type="button"
              className="w-full cursor-pointer border-t border-line px-4 py-2.5 text-left text-sm text-accent hover:bg-raised"
              onClick={() => {
                setAll(true);
              }}
            >
              Show the last {results.data.length} checks
            </button>
          )}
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
      <button
        type="button"
        className="btn rounded-r-none"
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
        Pause for
      </button>
      <label htmlFor="pause-for" className="sr-only">
        Pause length
      </label>
      <select
        id="pause-for"
        className="input w-auto rounded-l-none border-l-0 bg-surface py-1"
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
  const name = monitor.data?.name;

  useEffect(() => {
    if (name !== undefined) document.title = `${name} – Sentinel`;
  }, [name]);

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
      <Link
        to="/"
        className="mb-2 -ml-1 inline-flex items-center gap-1 text-sm text-muted hover:text-ink"
      >
        <Icon name="back" size={16} />
        All monitors
      </Link>
      <PageHeader
        title={data.name}
        description={
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <MonitorStatusBadge monitor={data} />
            {data.type === "http" || data.type === "keyword" ? (
              <a
                href={data.target}
                target="_blank"
                rel="noreferrer"
                className="break-all underline underline-offset-2 hover:text-ink"
              >
                {formatTarget(data.target)}
              </a>
            ) : (
              <span className="break-all">{data.target}</span>
            )}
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

      <Facts monitor={data} />
      <LatencySection key={id} monitor={data} timeZone={user.timezone} />
      <DailySection monitorId={id} />
      <IncidentsSection monitorId={id} timeZone={user.timezone} />
      <ResultsSection monitorId={id} timeZone={user.timezone} />

      <button
        type="button"
        className="btn btn-danger"
        onClick={() => {
          setDeleting(true);
        }}
      >
        Delete monitor…
      </button>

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
