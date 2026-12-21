/**
 * Publishes incident events the API wrote (a manual resolution) to the
 * notifications stream after their transaction commits, as the worker does.
 * The outbox row is the guarantee: if this publish fails, the dispatcher's
 * relay sends the event later, so a request never fails on Redis after its
 * change is already committed.
 */
import { incidents, type IncidentEvent } from "@sentinel/db";
import { toNotificationEvent } from "@sentinel/queue";
import type { FastifyBaseLogger } from "fastify";
import type { AppDeps } from "./context.js";

export async function publishEvents(
  deps: AppDeps,
  events: readonly IncidentEvent[],
  logger: FastifyBaseLogger,
): Promise<void> {
  if (events.length === 0) return;
  try {
    await deps.notifications.addMany(events.map(toNotificationEvent));
  } catch (error) {
    logger.warn(
      { err: error, eventIds: events.map((event) => event.id) },
      "event publish failed; left for the outbox relay",
    );
    return;
  }
  try {
    await incidents.markEventsPublished(
      deps.database.db,
      events.map((event) => event.id),
      deps.now(),
    );
  } catch (error) {
    // Already on the stream; the relay may resend it, and the notifier dedups.
    logger.warn({ err: error }, "events published but not marked; the relay may resend them");
  }
}
