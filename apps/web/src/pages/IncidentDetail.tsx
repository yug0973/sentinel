/**
 * /incidents/:id (§9.1): the timeline, the public updates composer, and
 * acknowledge and resolve. Acknowledging shows at once and stops escalation
 * reminders; the server's answer confirms or rolls it back.
 */
import type { IncidentDetail } from "@sentinel/contract";
import { useId, useState, type SubmitEvent } from "react";
import { Link, useParams } from "react-router";
import { ApiError, errorMessage } from "../api/client.js";
import {
  useAcknowledge,
  useChannels,
  useIncident,
  usePostIncidentUpdate,
  useResolveIncident,
} from "../api/hooks.js";
import { useUser } from "../components/AppShell.js";
import { EmptyState, LoadError, Loading, PageHeader, useToast } from "../components/Feedback.js";
import { StatusBadge, StatusGlyph, type Tone } from "../components/Status.js";
import { useNow } from "../lib/now.js";
import { formatDateTime, formatDuration, formatTime } from "../lib/format.js";

const UPDATE_STATUS_LABEL = {
  investigating: "Investigating",
  identified: "Identified",
  monitoring: "Monitoring",
  resolved: "Resolved",
} as const;

const DELIVERY_STATUS_LABEL = {
  pending: "Pending",
  delivered: "Delivered",
  failed: "Failed",
  cancelled: "Cancelled",
} as const;

interface TimelineEvent {
  readonly at: Date;
  readonly tone: Tone;
  readonly title: string;
  readonly body?: string;
}

/** Every event in order: opened, updates, acknowledged, resolved. */
export function timelineOf(detail: IncidentDetail): TimelineEvent[] {
  const { incident } = detail;
  const events: TimelineEvent[] = [
    {
      at: incident.startedAt,
      tone: incident.severity === "down" ? "down" : "degraded",
      title: incident.severity === "down" ? "Outage detected" : "Slowdown detected",
      ...(incident.causeMessage === null ? {} : { body: incident.causeMessage }),
    },
    ...detail.updates.map((update): TimelineEvent => ({
      at: update.createdAt,
      tone: update.status === "resolved" ? "up" : "nodata",
      title: `Update: ${UPDATE_STATUS_LABEL[update.status]}`,
      body: update.message,
    })),
  ];
  if (incident.acknowledgedAt !== null) {
    events.push({
      at: incident.acknowledgedAt,
      tone: "paused",
      title: "Acknowledged; reminders stopped",
    });
  }
  // Recovery posts its own public "resolved" update; show the bare event only without one.
  if (
    incident.resolvedAt !== null &&
    !detail.updates.some((update) => update.status === "resolved")
  ) {
    events.push({ at: incident.resolvedAt, tone: "up", title: "Recovered" });
  }
  return events.sort((a, b) => a.at.getTime() - b.at.getTime());
}

function UpdateComposer({ incidentId }: { incidentId: string }) {
  const post = usePostIncidentUpdate(incidentId);
  const toast = useToast();
  const [status, setStatus] = useState<"investigating" | "identified" | "monitoring">(
    "investigating",
  );
  const [message, setMessage] = useState("");
  const ids = { status: useId(), message: useId() };
  const messageError =
    post.error instanceof ApiError ? post.error.fieldError("message") : undefined;

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    if (message.trim() === "") return;
    post.mutate(
      { status, message: message.trim() },
      {
        onSuccess: () => {
          setMessage("");
          toast.info("Update posted. It shows on status pages that include this monitor.");
        },
      },
    );
  };

  return (
    <form onSubmit={submit} className="panel flex flex-col gap-3 p-4">
      <h2 className="font-semibold">Post an update</h2>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.status} className="text-sm font-medium">
          Stage
        </label>
        <select
          id={ids.status}
          className="input sm:w-56"
          value={status}
          onChange={(event) => {
            setStatus(event.target.value as typeof status);
          }}
        >
          <option value="investigating">Investigating</option>
          <option value="identified">Identified</option>
          <option value="monitoring">Monitoring</option>
        </select>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.message} className="text-sm font-medium">
          Message
        </label>
        <textarea
          id={ids.message}
          className="input min-h-24"
          value={message}
          aria-invalid={messageError !== undefined}
          aria-describedby={`${ids.message}-hint`}
          maxLength={5000}
          onChange={(event) => {
            setMessage(event.target.value);
          }}
        />
        <p id={`${ids.message}-hint`} className="text-sm text-muted">
          Public: visitors to your status pages read this.
        </p>
      </div>
      {post.error !== null && (
        <p role="alert" className="text-sm text-down">
          {messageError ?? errorMessage(post.error)}
        </p>
      )}
      <button
        type="submit"
        className="btn btn-primary self-start"
        disabled={post.isPending || message.trim() === ""}
      >
        {post.isPending ? "Posting…" : "Post update"}
      </button>
    </form>
  );
}

function ResolveForm({ incidentId }: { incidentId: string }) {
  const resolve = useResolveIncident(incidentId);
  const toast = useToast();
  const [note, setNote] = useState("");
  const id = useId();
  return (
    <form
      className="panel flex flex-col gap-3 p-4"
      onSubmit={(event) => {
        event.preventDefault();
        resolve.mutate(note, {
          onSuccess: () => {
            toast.info("Incident resolved.");
          },
        });
      }}
    >
      <h2 className="font-semibold">Resolve by hand</h2>
      <p className="text-sm text-muted">
        Incidents close on their own when checks recover. Resolve one yourself only if it was a
        false alarm.
      </p>
      <label htmlFor={id} className="text-sm font-medium">
        Closing note (optional)
      </label>
      <textarea
        id={id}
        className="input min-h-16"
        value={note}
        maxLength={5000}
        onChange={(event) => {
          setNote(event.target.value);
        }}
      />
      {resolve.error !== null && (
        <p role="alert" className="text-sm text-down">
          {errorMessage(resolve.error)}
        </p>
      )}
      <button type="submit" className="btn self-start" disabled={resolve.isPending}>
        {resolve.isPending ? "Resolving…" : "Resolve incident"}
      </button>
    </form>
  );
}

export function IncidentDetailPage() {
  const { id = "" } = useParams();
  const user = useUser();
  const toast = useToast();
  const incident = useIncident(id);
  const acknowledge = useAcknowledge(id);
  const channels = useChannels();
  const now = useNow();

  if (incident.isPending) return <Loading what="the incident" />;
  if (incident.isError) {
    if (incident.error instanceof ApiError && incident.error.status === 404) {
      return (
        <EmptyState
          title="This incident doesn't exist"
          action={
            <Link to="/incidents" className="btn">
              All incidents
            </Link>
          }
        >
          The link may belong to another account, or its monitor was deleted.
        </EmptyState>
      );
    }
    return <LoadError error={incident.error} onRetry={() => void incident.refetch()} />;
  }

  const detail = incident.data;
  const { incident: current, monitor } = detail;
  const open = current.status === "open";
  const durationSeconds = current.durationSeconds ?? (now - current.startedAt.getTime()) / 1000;
  const channelNames = new Map(channels.data?.map((channel) => [channel.id, channel.name]));

  return (
    <>
      <PageHeader
        title={`${monitor.name} ${current.severity === "down" ? "outage" : "slowdown"}`}
        description={
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <StatusBadge
              tone={open ? (current.severity === "down" ? "down" : "degraded") : "up"}
              label={
                open
                  ? current.acknowledgedAt === null
                    ? "Open"
                    : "Open, acknowledged"
                  : "Resolved"
              }
            />
            <span>
              {open ? "Ongoing for" : "Lasted"} {formatDuration(durationSeconds)}
            </span>
            <Link to={`/monitors/${monitor.id}`} className="text-accent hover:underline">
              View monitor
            </Link>
          </span>
        }
        actions={
          open && current.acknowledgedAt === null ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={acknowledge.isPending}
              onClick={() => {
                acknowledge.mutate(undefined, {
                  onSuccess: () => {
                    toast.info("Acknowledged. Escalation reminders stopped.");
                  },
                  onError: toast.error,
                });
              }}
            >
              Acknowledge
            </button>
          ) : undefined
        }
      />

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <section aria-labelledby="timeline">
          <h2 id="timeline" className="mb-3 text-lg font-semibold">
            Timeline
          </h2>
          <ol className="relative flex flex-col gap-5 border-l border-line pl-6">
            {timelineOf(detail).map((event) => (
              <li key={`${event.title}-${event.at.getTime()}`} className="relative">
                <span className="absolute top-1.5 -left-[1.95rem] bg-ground p-0.5">
                  <StatusGlyph tone={event.tone} />
                </span>
                <p className="font-medium">{event.title}</p>
                <p className="text-sm text-muted">
                  <time dateTime={event.at.toISOString()}>
                    {formatDateTime(event.at, user.timezone)}
                  </time>
                </p>
                {event.body !== undefined && (
                  <p className="mt-1 whitespace-pre-wrap">{event.body}</p>
                )}
              </li>
            ))}
          </ol>

          <h2 className="mt-10 mb-3 text-lg font-semibold">Notifications sent</h2>
          {detail.deliveries.length === 0 ? (
            <p className="text-muted">
              None. Link a channel to this monitor to be notified about its incidents.
            </p>
          ) : (
            <div className="panel overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-muted">
                  <tr className="border-b border-line">
                    <th scope="col" className="px-4 py-2 font-medium">
                      Channel
                    </th>
                    <th scope="col" className="px-4 py-2 font-medium">
                      Event
                    </th>
                    <th scope="col" className="px-4 py-2 font-medium">
                      Result
                    </th>
                    <th scope="col" className="px-4 py-2 font-medium">
                      When
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {detail.deliveries.map((delivery) => (
                    <tr key={delivery.id} className="border-b border-line last:border-0">
                      <td className="px-4 py-2">
                        {channelNames.get(delivery.channelId) ?? "Deleted channel"}
                      </td>
                      <td className="px-4 py-2">
                        {delivery.eventType === "escalated"
                          ? `Reminder ${String(delivery.sequence)}`
                          : delivery.eventType.replace("_", " ")}
                      </td>
                      <td className="px-4 py-2">
                        <span className="inline-flex items-center gap-1.5">
                          <StatusGlyph
                            tone={
                              delivery.status === "delivered"
                                ? "up"
                                : delivery.status === "failed"
                                  ? "down"
                                  : delivery.status === "pending"
                                    ? "nodata"
                                    : "paused"
                            }
                          />
                          {delivery.status === "failed" && delivery.lastError !== null
                            ? `Failed: ${delivery.lastError}`
                            : DELIVERY_STATUS_LABEL[delivery.status]}
                        </span>
                      </td>
                      <td className="num px-4 py-2 whitespace-nowrap">
                        {formatTime(delivery.deliveredAt ?? delivery.deliverAfter, user.timezone)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {open && (
          <aside className="flex flex-col gap-4">
            <UpdateComposer incidentId={current.id} />
            <ResolveForm incidentId={current.id} />
          </aside>
        )}
      </div>
    </>
  );
}
