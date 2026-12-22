/**
 * Handles one message from the `notifications` stream: turns the incident
 * event into one delivery row per interested channel, then acknowledges.
 *
 * Planning is idempotent on (incident, channel, event type, sequence), so a
 * duplicated or redelivered message plans nothing and sends nothing. Rows
 * planned here are claimed and started at once when the pool has room;
 * otherwise, or if this process dies before sending, the sweeper finds them
 * due and sends them. The message is acked only after the rows are committed,
 * so an event is never lost between Redis and Postgres.
 */
import { channels, deliveries, incidents, type Db } from "@sentinel/db";
import type { Logger } from "@sentinel/observability";
import type { HandlerResult, MessageHandler, NotificationEvent } from "@sentinel/queue";
import type { DeliveryProcessor } from "./delivery.js";
import type { TaskPool } from "./task-pool.js";

export interface EventHandlerOptions {
  readonly db: Db;
  readonly pool: TaskPool;
  readonly process: DeliveryProcessor;
  readonly logger: Logger;
  readonly leaseMs: number;
}

export function createEventHandler(
  options: EventHandlerOptions,
): MessageHandler<NotificationEvent> {
  const { db, pool, logger } = options;
  return async ({ id, payload: event }): Promise<HandlerResult> => {
    const incident = await incidents.findIncidentById(db, event.incidentId);
    if (incident === null) {
      logger.info({ messageId: id, incidentId: event.incidentId }, "incident gone; event dropped");
      return "ack";
    }
    const targets = (await channels.listChannelTargets(db, incident.monitorId)).filter((target) =>
      channels.wantsSeverity(target.minSeverity, incident.severity),
    );
    const planned = await deliveries.planDeliveries(
      db,
      targets.map((target) => ({
        incidentId: incident.id,
        channelId: target.channel.id,
        eventType: event.eventType,
        sequence: 0,
      })),
    );
    if (planned.length === 0) return "ack";

    const claimed = await deliveries.claimDueDeliveries(db, {
      leaseMs: options.leaseMs,
      limit: Math.min(planned.length, pool.available),
      ids: planned.map((delivery) => delivery.id),
    });
    for (const delivery of claimed) {
      // Room was checked above; a row that does not fit waits for its lease and the sweeper.
      pool.tryRun(() => options.process(delivery.id));
    }
    logger.info(
      {
        messageId: id,
        incidentId: incident.id,
        eventType: event.eventType,
        planned: planned.length,
      },
      "notification deliveries planned",
    );
    return "ack";
  };
}
