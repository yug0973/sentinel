/**
 * Message contracts carried on the streams. Producer and consumer both parse
 * through these schemas: a message is validated before XADD and again after
 * XREADGROUP, since Redis is a trust boundary.
 */
import {
  HTTP_METHODS,
  KEYWORD_MATCHES,
  MONITOR_TYPES,
  NOTIFICATION_EVENT_TYPES,
} from "@sentinel/core";
import { z } from "zod";

/**
 * §3.5: deterministic, so a redelivered or duplicated job carries the
 * identical key. Combined with UNIQUE (monitor_id, scheduled_for, region) on
 * check_results, a duplicate costs one wasted request and writes nothing.
 */
export function runIdFor(monitorId: string, scheduledFor: Date): string {
  return `${monitorId}:${scheduledFor.getTime()}`;
}

/** The monitor settings a probe needs, as they were when the run was claimed. */
export const probeJobMonitorSchema = z
  .object({
    type: z.enum(MONITOR_TYPES),
    target: z.string().min(1).max(2048),
    method: z.enum(HTTP_METHODS),
    headers: z.record(z.string(), z.string()),
    body: z.string().nullable(),
    expectedStatusCodes: z.array(z.int()).min(1),
    keyword: z.string().nullable(),
    keywordMatch: z.enum(KEYWORD_MATCHES).nullable(),
    timeoutMs: z.int().positive(),
    followRedirects: z.boolean(),
    verifyTls: z.boolean(),
    sslWarnDays: z.int().nonnegative(),
  })
  .strict();

export const probeJobSchema = z
  .object({
    runId: z.string().regex(/^[0-9a-f-]{36}:\d+$/),
    monitorId: z.uuid(),
    /** The run's logical time (§3.3): stable however late it executes. */
    scheduledFor: z.iso.datetime({ offset: true }),
    region: z.string().min(1).max(64),
    dispatchedAt: z.iso.datetime({ offset: true }),
    monitor: probeJobMonitorSchema,
  })
  .strict()
  .refine((job) => job.runId === runIdFor(job.monitorId, new Date(job.scheduledFor)), {
    error: "runId does not match monitorId and scheduledFor",
    path: ["runId"],
  });

export type ProbeJobMonitor = z.infer<typeof probeJobMonitorSchema>;
export type ProbeJob = z.infer<typeof probeJobSchema>;

/**
 * One incident notification event (§6), published from the incident_events
 * outbox after the state change commits. eventId is the outbox row id, so a
 * relayed or redelivered event is recognisably the same event; the notifier
 * deduplicates per (incident, event type, channel) on top of that.
 */
export const notificationEventSchema = z.strictObject({
  eventId: z
    .string()
    .regex(/^[1-9][0-9]*$/, { error: "eventId must be a positive integer string" }),
  incidentId: z.uuid(),
  monitorId: z.uuid(),
  eventType: z.enum(NOTIFICATION_EVENT_TYPES),
  occurredAt: z.iso.datetime({ offset: true }),
});

export type NotificationEvent = z.infer<typeof notificationEventSchema>;

/**
 * A request to send a test message through one channel (POST
 * /channels/:id/test). It travels on the notifications stream because only
 * the notifier may decrypt a channel config (§11.2); the outcome is written
 * back to the channel row.
 */
export const channelTestSchema = z.strictObject({
  kind: z.literal("channel_test"),
  channelId: z.uuid(),
  requestedAt: z.iso.datetime({ offset: true }),
});

export type ChannelTestRequest = z.infer<typeof channelTestSchema>;

/** Everything the notifier consumes from the notifications stream. */
export const notifierMessageSchema = z.union([notificationEventSchema, channelTestSchema]);

export type NotifierMessage = z.infer<typeof notifierMessageSchema>;

export function isChannelTest(message: NotifierMessage): message is ChannelTestRequest {
  return "kind" in message;
}

/** The outbox row fields a notification event is built from. */
export interface OutboxEvent {
  readonly id: number;
  readonly incidentId: string;
  readonly monitorId: string;
  readonly eventType: NotificationEvent["eventType"];
  readonly occurredAt: Date;
}

export function toNotificationEvent(event: OutboxEvent): NotificationEvent {
  return {
    eventId: String(event.id),
    incidentId: event.incidentId,
    monitorId: event.monitorId,
    eventType: event.eventType,
    occurredAt: event.occurredAt.toISOString(),
  };
}
