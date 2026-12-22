/**
 * Alert text (§6.3). Every alert states the monitor, what changed, the
 * concrete reason, the time in the operator's timezone, the duration when
 * resolving, and a deep link. The first line alone must be enough at 3 a.m.
 */
import type { ErrorClass, IncidentSeverity, NotificationEventType } from "@sentinel/core";

export interface MessageInput {
  readonly eventType: NotificationEventType;
  /** 0 for state changes; n for the n-th escalation reminder. */
  readonly sequence: number;
  readonly maxEscalations: number;
  readonly incident: {
    readonly id: string;
    readonly severity: IncidentSeverity;
    readonly startedAt: Date;
    readonly resolvedAt: Date | null;
    readonly durationSeconds: number | null;
    readonly causeErrorClass: ErrorClass | null;
    readonly causeMessage: string | null;
  };
  readonly monitor: { readonly id: string; readonly name: string; readonly target: string };
  /** IANA timezone of the channel owner. */
  readonly timezone: string;
  readonly publicBaseUrl: string;
  /** When the message is composed; reminders state the outage's age from it. */
  readonly now: Date;
}

export interface Message {
  /** One line that says it all. */
  readonly summary: string;
  /** Email subject: the summary without the reason. */
  readonly subject: string;
  /** Summary, details and link, one per line. */
  readonly text: string;
  readonly link: string;
}

/** "45s", "12m 4s", "1h 30m", "2d 3h". */
export function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.round(totalSeconds));
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const rest = seconds % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0) return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
  return `${rest}s`;
}

/** "21 Dec 2026, 15:32 GMT+5:30" in the given zone. */
export function formatTimestamp(at: Date, timezone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).format(at);
}

function reason(input: MessageInput): string {
  const { causeMessage, causeErrorClass } = input.incident;
  if (causeMessage === null) return "no details recorded";
  return causeErrorClass === null ? causeMessage : `${causeMessage} (${causeErrorClass})`;
}

function headline(input: MessageInput): { subject: string; withReason: boolean } {
  const { name } = input.monitor;
  const state = input.incident.severity === "down" ? "DOWN" : "DEGRADED";
  switch (input.eventType) {
    case "opened":
      return { subject: `${state}: ${name}`, withReason: true };
    case "escalated": {
      if (input.sequence === 0) {
        return { subject: `DOWN: ${name} (was degraded)`, withReason: true };
      }
      const age = formatDuration((input.now.getTime() - input.incident.startedAt.getTime()) / 1000);
      return {
        subject: `STILL ${state}: ${name} for ${age} (reminder ${input.sequence} of ${input.maxEscalations})`,
        withReason: true,
      };
    }
    case "resolved": {
      const duration =
        input.incident.durationSeconds === null
          ? ""
          : ` after ${formatDuration(input.incident.durationSeconds)}`;
      return { subject: `RECOVERED: ${name} is back up${duration}`, withReason: false };
    }
    case "flapping_detected":
      return {
        subject: `FLAPPING: ${name} keeps switching between up and down; alerts paused for 1 hour`,
        withReason: false,
      };
  }
}

export function composeMessage(input: MessageInput): Message {
  const { subject, withReason } = headline(input);
  const summary = withReason ? `${subject} — ${reason(input)}` : subject;
  const link = `${input.publicBaseUrl}/monitors/${input.monitor.id}/incidents/${input.incident.id}`;
  const lines = [summary, `Started: ${formatTimestamp(input.incident.startedAt, input.timezone)}`];
  if (input.incident.resolvedAt !== null) {
    lines.push(`Resolved: ${formatTimestamp(input.incident.resolvedAt, input.timezone)}`);
  }
  lines.push(`Target: ${input.monitor.target}`, link);
  return { summary, subject, text: lines.join("\n"), link };
}
