/**
 * Handles one probe job: build the definition, run the probe, record the
 * result idempotently, and only then let the loop XACK (§3.7).
 *
 * Fates:
 *   result committed (new or duplicate) → ack
 *   monitor deleted since dispatch      → ack, nothing to record
 *   invalid monitor definition          → a failure result is recorded (so the
 *                                         owner sees it), then ack
 *   worker shutting down mid-probe      → throw: the job stays pending and
 *                                         another worker's reaper retries it
 *   database unavailable                → throw: same
 */
import { checkResults, type Db, type NewCheckResult } from "@sentinel/db";
import { withContext, type Logger, type SentinelMetrics } from "@sentinel/observability";
import { executeProbe, type ProbeEnvironment, type ProbeOutcome } from "@sentinel/probe";
import type { HandlerResult, MessageHandler, ProbeJob } from "@sentinel/queue";
import { toProbeDefinition } from "./definition.js";

/** check_results.error_message is for humans; bound it. */
const MAX_ERROR_MESSAGE_LENGTH = 1_000;

export interface ProbeHandlerOptions {
  readonly db: Db;
  readonly environment: ProbeEnvironment;
  readonly metrics: SentinelMetrics;
  readonly logger: Logger;
  /** Aborted on shutdown; in-flight probes stop and their jobs stay pending. */
  readonly signal: AbortSignal;
}

export class WorkerShuttingDownError extends Error {
  override readonly name = "WorkerShuttingDownError";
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
  const { db, environment, metrics, signal } = options;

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
    if (!recorded.value.inserted) {
      logger.debug("duplicate delivery; result already recorded");
    } else if (outcome.kind === "failure") {
      logger.debug({ errorClass, message: outcome.message }, "probe failed");
    }
    return "ack";
  };
}
