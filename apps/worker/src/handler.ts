/**
 * Handles one probe job: build the definition, run the probe, record the
 * result idempotently, and only then let the loop XACK (§3.7).
 *
 * Fates:
 *   result committed (new or duplicate) → publish the incident events the
 *                                         state machine wrote, then ack
 *   monitor deleted since dispatch      → ack, nothing to record
 *   invalid monitor definition          → a failure result is recorded (so the
 *                                         owner sees it), then ack
 *   worker shutting down mid-probe      → throw: the job stays pending and
 *                                         another worker's reaper retries it
 *   database unavailable                → throw: same
 *
 * The state machine runs inside recordCheckResult's transaction. Its outbox
 * events are published here, after commit. If publishing fails the job is
 * still acknowledged: the events stay unpublished in the outbox and the
 * dispatcher's relay sends them, which is cheaper than re-running the probe.
 */
import {
  checkResults,
  incidents,
  type Db,
  type IncidentEvent,
  type NewCheckResult,
} from "@sentinel/db";
import { withContext, type Logger, type SentinelMetrics } from "@sentinel/observability";
import { executeProbe, type ProbeEnvironment, type ProbeOutcome } from "@sentinel/probe";
import {
  toNotificationEvent,
  type HandlerResult,
  type MessageHandler,
  type NotificationEvent,
  type ProbeJob,
  type StreamProducer,
} from "@sentinel/queue";
import { toProbeDefinition } from "./definition.js";

/** check_results.error_message is for humans; bound it. */
const MAX_ERROR_MESSAGE_LENGTH = 1_000;

export interface ProbeHandlerOptions {
  readonly db: Db;
  readonly environment: ProbeEnvironment;
  readonly metrics: SentinelMetrics;
  readonly logger: Logger;
  /** The notifications stream producer for outbox events. */
  readonly notifications: StreamProducer<NotificationEvent>;
  /** Aborted on shutdown; in-flight probes stop and their jobs stay pending. */
  readonly signal: AbortSignal;
}

export class WorkerShuttingDownError extends Error {
  override readonly name = "WorkerShuttingDownError";
}

/**
 * Publishes outbox events and marks them sent. Returns false if publishing
 * failed; the events then stay in the outbox for the relay.
 */
export async function publishEvents(
  db: Db,
  notifications: StreamProducer<NotificationEvent>,
  events: readonly IncidentEvent[],
  logger: Logger,
): Promise<boolean> {
  if (events.length === 0) return true;
  try {
    await notifications.addMany(events.map(toNotificationEvent));
  } catch (error) {
    logger.warn(
      { err: error, eventIds: events.map((event) => event.id) },
      "event publish failed; left for the outbox relay",
    );
    return false;
  }
  try {
    await incidents.markEventsPublished(
      db,
      events.map((event) => event.id),
    );
  } catch (error) {
    // Already on the stream; the relay may resend, and the notifier dedups.
    logger.warn({ err: error }, "events published but not marked; the relay may resend them");
  }
  return true;
}

export function resultRow(job: ProbeJob, executedAt: Date, outcome: ProbeOutcome): NewCheckResult {
  const common = {
    monitorId: job.monitorId,
    scheduledFor: new Date(job.scheduledFor),
    executedAt,
    region: job.region,
    statusCode: outcome.statusCode,
    latencyMs: outcome.timings.totalMs ?? null,
    dnsMs: outcome.timings.dnsMs ?? null,
    connectMs: outcome.timings.connectMs ?? null,
    tlsMs: outcome.timings.tlsMs ?? null,
    ttfbMs: outcome.timings.ttfbMs ?? null,
    tlsExpiresAt: outcome.tlsExpiresAt,
  };
  if (outcome.kind === "success") {
    // Phase 4's state machine decides DEGRADED from latency; the probe reports success.
    return { ...common, outcome: "success", bodyHash: outcome.bodyHash };
  }
  return {
    ...common,
    outcome: "failure",
    errorClass: outcome.errorClass,
    errorMessage: outcome.message.slice(0, MAX_ERROR_MESSAGE_LENGTH),
  };
}

export function createProbeHandler(options: ProbeHandlerOptions): MessageHandler<ProbeJob> {
  const { db, environment, metrics, notifications, signal } = options;

  return async ({ payload: job }): Promise<HandlerResult> => {
    const logger = withContext(options.logger, { runId: job.runId, monitorId: job.monitorId });
    const executedAt = new Date();

    const definition = toProbeDefinition(job.monitor);
    const outcome: ProbeOutcome = definition.ok
      ? await executeProbe(definition.value, signal, environment)
      : {
          kind: "failure",
          errorClass: "unknown",
          message: `invalid monitor definition: ${definition.error}`,
          timings: {},
          statusCode: null,
          tlsExpiresAt: null,
        };

    if (signal.aborted) {
      // The outcome describes our shutdown, not the target: never record it.
      throw new WorkerShuttingDownError("worker stopped mid-probe; job left for redelivery");
    }

    const recorded = await checkResults.recordCheckResult(db, resultRow(job, executedAt, outcome));
    if (!recorded.ok) {
      logger.info("monitor deleted after dispatch; dropping its job");
      return "ack";
    }

    const errorClass = outcome.kind === "failure" ? outcome.errorClass : "none";
    metrics.probeTotal.inc({ outcome: outcome.kind, error_class: errorClass });
    if (outcome.timings.totalMs !== undefined) {
      metrics.probeDuration.observe(
        { type: job.monitor.type, outcome: outcome.kind },
        outcome.timings.totalMs / 1000,
      );
    }
    const { inserted, transition, incident, events } = recorded.value;
    if (!inserted) {
      logger.debug("duplicate delivery; result already recorded");
    } else if (outcome.kind === "failure") {
      logger.debug({ errorClass, message: outcome.message }, "probe failed");
    }
    if (transition !== null) {
      metrics.stateTransitions.inc({ from: transition.from, to: transition.to });
      logger.info(
        { from: transition.from, to: transition.to, incidentId: incident?.id ?? null },
        "monitor status changed",
      );
    }
    await publishEvents(db, notifications, events, logger);
    return "ack";
  };
}
