/**
 * Processes one claimed delivery row to a terminal state (§6.2).
 *
 *   load ─▶ reminder still wanted? ──no──▶ cancelled
 *     │
 *     ▼
 *   inside quiet hours and not critical? ──yes──▶ deliver_after = window end (held)
 *     │
 *     ▼
 *   dedup key  notif:{incident}:{event}:{channel}[:{sequence}]
 *     SET NX "sending" ── taken, value "sent" ──▶ delivered (reconciled, nothing sent)
 *     │                └─ taken, "sending" ───▶ leave it to its holder
 *     ▼
 *   open config ──fails──▶ failed + DLQ
 *     │
 *     ▼
 *   attempt ×5, backoff min(2^n·1s, 60s)·random() between ──▶ delivered | failed + DLQ
 *
 * The caller owns the row through its lease (deliver_after pushed forward on
 * claim), which outlasts the whole retry window. The Redis key is the second
 * guard: across leases, notifier restarts and duplicate rows, a delivery that
 * reached the channel is never sent again for 24 hours.
 */
import { setTimeout as sleep } from "node:timers/promises";
import {
  MAX_NOTIFICATION_ATTEMPTS,
  quietHoursEnd,
  retryDelayMs,
  type SecretBox,
} from "@sentinel/core";
import { channels, deliveries, type Db, type DeliveryContext } from "@sentinel/db";
import { withContext, type Logger, type SentinelMetrics } from "@sentinel/observability";
import { deadLetterCommand, NOTIFICATIONS } from "@sentinel/queue";
import type { Redis } from "ioredis";
import { composeMessage } from "./format.js";
import type { IncidentNotification, Sender } from "./senders.js";

/** §6.2: the dedup key lives a day once the notification went out. */
export const DEDUP_SENT_TTL_SECONDS = 86_400;
/** While an attempt loop runs; matches the lease so a crashed holder's key lapses with it. */
export const DEDUP_SENDING_TTL_SECONDS = 300;
export const DEFAULT_LEASE_MS = DEDUP_SENDING_TTL_SECONDS * 1000;

export type DeliveryOutcome =
  | "delivered"
  | "duplicate"
  | "failed"
  | "held"
  | "cancelled"
  | "in_flight_elsewhere"
  | "released"
  | "gone";

export interface DeliveryProcessorOptions {
  readonly db: Db;
  readonly redis: Redis;
  readonly box: SecretBox;
  readonly sender: Sender;
  readonly metrics: SentinelMetrics;
  readonly logger: Logger;
  /** Dashboard origin for deep links. */
  readonly publicBaseUrl: string;
  /** Aborted on shutdown: in-flight deliveries stop and are released for another notifier. */
  readonly signal: AbortSignal;
  /** Overridable for tests; production uses `notifications-dlq`. */
  readonly deadLetterStream?: string;
  /** Overridable for tests: scales backoff (§6.2 uses Math.random). */
  readonly random?: () => number;
  readonly now?: () => Date;
}

export function dedupKey(context: {
  readonly incidentId: string;
  readonly eventType: string;
  readonly channelId: string;
  readonly sequence: number;
}): string {
  const base = `notif:${context.incidentId}:${context.eventType}:${context.channelId}`;
  return context.sequence === 0 ? base : `${base}:${String(context.sequence)}`;
}

/** Outages bypass quiet hours unless the channel asks to hold them too (§6.2). */
function isCritical(context: DeliveryContext): boolean {
  const { eventType } = context.delivery;
  return (
    context.incident.severity === "down" && (eventType === "opened" || eventType === "escalated")
  );
}

export type DeliveryProcessor = (deliveryId: string) => Promise<DeliveryOutcome>;

export function createDeliveryProcessor(options: DeliveryProcessorOptions): DeliveryProcessor {
  const { db, redis, metrics } = options;
  const now = options.now ?? (() => new Date());
  const deadLetterStream = options.deadLetterStream ?? NOTIFICATIONS.deadLetterStream;

  function count(context: DeliveryContext, status: string): void {
    metrics.notificationTotal.inc({ channel_type: context.channel.type, status });
  }

  async function fail(
    context: DeliveryContext,
    key: string,
    error: string,
    attempts: number,
    logger: Logger,
  ): Promise<DeliveryOutcome> {
    const { delivery } = context;
    await deliveries.markFailed(db, delivery.id, error);
    await redis.call(
      ...(deadLetterCommand(deadLetterStream, {
        originalId: `delivery:${delivery.id}`,
        stream: NOTIFICATIONS.stream,
        payload: JSON.stringify({
          deliveryId: delivery.id,
          incidentId: delivery.incidentId,
          channelId: delivery.channelId,
          eventType: delivery.eventType,
          sequence: delivery.sequence,
        }),
        reason: error,
        deliveries: attempts,
        failedAt: now().toISOString(),
      }) as [string, ...string[]]),
    );
    await redis.del(key);
    count(context, "failed");
    logger.error({ attempts, error }, "notification failed; moved to dead-letter stream");
    return "failed";
  }

  return async function processDelivery(deliveryId) {
    const context = await deliveries.findDeliveryContext(db, deliveryId);
    if (context?.delivery.status !== "pending") return "gone";
    const { delivery, incident, monitor, channel } = context;
    const logger = withContext(options.logger, {
      incidentId: incident.id,
      monitorId: monitor.id,
      channelId: channel.id,
    }).child({
      deliveryId: delivery.id,
      channelType: channel.type,
      eventType: delivery.eventType,
      sequence: delivery.sequence,
    });

    // A reminder is only worth sending while the incident still needs a human.
    if (delivery.sequence > 0 && (incident.status !== "open" || incident.acknowledgedAt !== null)) {
      await deliveries.cancelDelivery(
        db,
        delivery.id,
        incident.status === "open" ? "incident acknowledged" : "incident resolved",
      );
      count(context, "skipped");
      return "cancelled";
    }

    const quiet = channels.quietHoursOf(channel);
    if (quiet !== null && !(isCritical(context) && !quiet.holdCritical)) {
      const end = quietHoursEnd(quiet, now());
      if (end !== null) {
        await deliveries.rescheduleDelivery(db, delivery.id, end);
        count(context, "held");
        logger.info({ until: end.toISOString() }, "notification held for quiet hours");
        return "held";
      }
    }

    const key = dedupKey(delivery);
    const claimed = await redis.set(key, "sending", "EX", DEDUP_SENDING_TTL_SECONDS, "NX");
    if (claimed === null) {
      if ((await redis.get(key)) === "sent") {
        await deliveries.markDelivered(db, delivery.id, now(), false);
        count(context, "skipped");
        logger.info("notification already sent; duplicate suppressed");
        return "duplicate";
      }
      return "in_flight_elsewhere";
    }

    const config = channels.openChannelConfig(options.box, channel);
    if (!config.ok) return fail(context, key, config.error, delivery.attempts, logger);

    const notification: IncidentNotification = {
      deliveryId: delivery.id,
      eventType: delivery.eventType,
      sequence: delivery.sequence,
      incident,
      monitor: { id: monitor.id, name: monitor.name, target: monitor.target },
      message: composeMessage({
        eventType: delivery.eventType,
        sequence: delivery.sequence,
        maxEscalations: channel.maxEscalations,
        incident,
        monitor,
        timezone: context.ownerTimezone,
        publicBaseUrl: options.publicBaseUrl,
        now: now(),
      }),
    };

    let attempts = delivery.attempts;
    let lastError = "no attempt made";
    while (attempts < MAX_NOTIFICATION_ATTEMPTS) {
      if (options.signal.aborted) break;
      const result = await options.sender.send(notification, config.value, options.signal);
      if (result.ok) {
        await deliveries.markDelivered(db, delivery.id, now(), true);
        await redis.set(key, "sent", "EX", DEDUP_SENT_TTL_SECONDS);
        count(context, "delivered");
        logger.info({ attempt: attempts + 1 }, "notification delivered");
        return "delivered";
      }
      lastError = result.error;
      attempts = (await deliveries.recordFailedAttempt(db, delivery.id, lastError)).attempts;
      if (attempts >= MAX_NOTIFICATION_ATTEMPTS) break;
      const delayMs = retryDelayMs(attempts, options.random);
      count(context, "retried");
      logger.warn(
        { attempt: attempts, error: lastError, retryInMs: delayMs },
        "notification attempt failed",
      );
      try {
        await sleep(delayMs, undefined, { signal: options.signal });
      } catch {
        break;
      }
    }

    if (attempts >= MAX_NOTIFICATION_ATTEMPTS)
      return fail(context, key, lastError, attempts, logger);

    // Shutting down mid-retry: hand the row back so another notifier resumes it.
    await deliveries.rescheduleDelivery(db, delivery.id, now());
    await redis.del(key);
    logger.info({ attempts }, "notification released on shutdown");
    return "released";
  };
}
