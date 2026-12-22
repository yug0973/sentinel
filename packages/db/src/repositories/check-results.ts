import {
  err,
  evaluate,
  isSlow,
  ok,
  type CheckObservation,
  type CheckOutcome,
  type MonitorState,
  type MonitorThresholds,
  type Result,
  type Transition,
} from "@sentinel/core";
import { and, desc, eq, gt, lt, lte, sql } from "drizzle-orm";
import type { Db, Executor } from "../client.js";
import { checkResults, maintenanceWindows, monitors } from "../schema/index.js";
import { isForeignKeyViolation } from "./errors.js";
import * as incidents from "./incidents.js";
import type { Incident, IncidentEvent } from "./incidents.js";
import type { Monitor } from "./monitors.js";

export type CheckResult = typeof checkResults.$inferSelect;
export type NewCheckResult = Omit<typeof checkResults.$inferInsert, "id">;

export interface InsertOutcome {
  /** False when this (monitor, scheduled_for, region) was already recorded. */
  readonly inserted: boolean;
}

/**
 * Idempotent write (§3.5): a redelivered or duplicated probe job carries the
 * same (monitor_id, scheduled_for, region) and writes nothing.
 * At-least-once delivery plus this write equals effectively-once processing.
 */
export async function insertCheckResult(
  db: Executor,
  result: NewCheckResult,
): Promise<InsertOutcome> {
  const rows = await db
    .insert(checkResults)
    .values(result)
    .onConflictDoNothing({
      target: [checkResults.monitorId, checkResults.scheduledFor, checkResults.region],
    })
    .returning({ id: checkResults.id });
  return { inserted: rows.length === 1 };
}

export interface RecordResultError {
  /** The monitor was deleted after the run was dispatched. */
  readonly kind: "monitor_not_found";
}

export interface RecordedCheck {
  /** False when this (monitor, scheduled_for, region) was already recorded. */
  readonly inserted: boolean;
  /** The stored outcome: a success slower than degraded_latency_ms is "degraded". */
  readonly outcome: CheckOutcome;
  /** False for duplicates and for late results older than the last evaluated run. */
  readonly evaluated: boolean;
  readonly transition: Transition | null;
  /** The incident the state machine opened, escalated or resolved, if any. */
  readonly incident: Incident | null;
  /** Outbox rows written by this transaction, to publish after commit. */
  readonly events: IncidentEvent[];
}

function thresholdsOf(monitor: Monitor): MonitorThresholds {
  return {
    failureThreshold: monitor.failureThreshold,
    recoveryThreshold: monitor.recoveryThreshold,
    degradedLatencyMs: monitor.degradedLatencyMs,
  };
}

function stateOf(monitor: Monitor): MonitorState {
  return {
    status: monitor.currentStatus,
    consecutiveFailures: monitor.consecutiveFailures,
    consecutiveSuccesses: monitor.consecutiveSuccesses,
    consecutiveSlow: monitor.consecutiveSlow,
    consecutiveHealthy: monitor.consecutiveHealthy,
    flappingUntil: monitor.flappingUntil,
    recentFlips: monitor.recentFlips,
  };
}

function observationOf(result: NewCheckResult, inMaintenance: boolean): CheckObservation {
  return result.outcome === "failure"
    ? {
        kind: "failure",
        errorClass: result.errorClass ?? "unknown",
        message: result.errorMessage ?? "check failed",
        at: result.executedAt,
        inMaintenance,
      }
    : {
        kind: "success",
        latencyMs: result.latencyMs ?? null,
        at: result.executedAt,
        inMaintenance,
      };
}

async function inMaintenanceWindow(db: Executor, monitorId: string, at: Date): Promise<boolean> {
  const [row] = await db
    .select({ id: maintenanceWindows.id })
    .from(maintenanceWindows)
    .where(
      and(
        eq(maintenanceWindows.monitorId, monitorId),
        lte(maintenanceWindows.startsAt, at),
        gt(maintenanceWindows.endsAt, at),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * The worker's write for one probe run, in one transaction (§5.2):
 *
 *   lock the monitor row (serialises results for one monitor across workers
 *   and regions) → idempotent result insert → state machine → monitor
 *   counters and status → incident open/escalate/resolve → outbox events.
 *
 * A duplicate delivery inserts nothing and changes nothing. A result for a
 * run older than the last one evaluated is stored but not evaluated, so a late
 * redelivery cannot move the state machine backwards.
 *
 * The caller publishes `events` after commit, then acknowledges the message.
 */
export async function recordCheckResult(
  db: Db,
  result: NewCheckResult,
): Promise<Result<RecordedCheck, RecordResultError>> {
  try {
    return await db.transaction(async (tx) => {
      const [monitor] = await tx
        .select()
        .from(monitors)
        .where(eq(monitors.id, result.monitorId))
        .for("update");
      if (monitor === undefined) return err({ kind: "monitor_not_found" } as const);

      const thresholds = thresholdsOf(monitor);
      const outcome: CheckOutcome =
        result.outcome === "success" && isSlow(result.latencyMs ?? null, thresholds)
          ? "degraded"
          : result.outcome;
      const { inserted } = await insertCheckResult(tx, { ...result, outcome });
      const skipped = {
        inserted,
        outcome,
        evaluated: false,
        transition: null,
        incident: null,
        events: [],
      };
      if (!inserted) return ok(skipped);

      const lastCheckedAt = sql`greatest(${monitors.lastCheckedAt}, ${result.executedAt}::timestamptz)`;
      if (monitor.lastEvaluatedFor !== null && result.scheduledFor < monitor.lastEvaluatedFor) {
        await tx.update(monitors).set({ lastCheckedAt }).where(eq(monitors.id, monitor.id));
        return ok(skipped);
      }

      const inMaintenance = await inMaintenanceWindow(tx, monitor.id, result.executedAt);
      const evaluation = evaluate(
        stateOf(monitor),
        thresholds,
        observationOf(result, inMaintenance),
      );
      const next = evaluation.state;
      await tx
        .update(monitors)
        .set({
          lastCheckedAt,
          lastEvaluatedFor: result.scheduledFor,
          currentStatus: next.status,
          consecutiveFailures: next.consecutiveFailures,
          consecutiveSuccesses: next.consecutiveSuccesses,
          consecutiveSlow: next.consecutiveSlow,
          consecutiveHealthy: next.consecutiveHealthy,
          flappingUntil: next.flappingUntil,
          recentFlips: [...next.recentFlips],
        })
        .where(eq(monitors.id, monitor.id));

      const incident =
        evaluation.incident === null
          ? null
          : await incidents.applyIncidentEffect(
              tx,
              monitor.id,
              evaluation.incident,
              result.executedAt,
            );
      const events =
        incident === null
          ? []
          : await incidents.recordEvents(tx, incident, evaluation.notifications, result.executedAt);
      return ok({
        inserted,
        outcome,
        evaluated: true,
        transition: evaluation.transition,
        incident,
        events,
      });
    });
  } catch (error) {
    if (isForeignKeyViolation(error)) return err({ kind: "monitor_not_found" });
    throw error;
  }
}

export interface RecentResultsQuery {
  /** Maximum rows, 1–1000. */
  readonly limit: number;
  /** Keyset cursor: only results scheduled strictly before this instant. */
  readonly before?: Date;
}

/** Newest first. Keyset pagination on scheduled_for, served by check_results_monitor_time_idx. */
export async function listRecentCheckResults(
  db: Executor,
  monitorId: string,
  query: RecentResultsQuery,
): Promise<CheckResult[]> {
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 1000) {
    throw new RangeError(`limit must be an integer in [1, 1000], got ${query.limit}`);
  }
  const conditions = [eq(checkResults.monitorId, monitorId)];
  if (query.before !== undefined) {
    conditions.push(lt(checkResults.scheduledFor, query.before));
  }
  return db
    .select()
    .from(checkResults)
    .where(and(...conditions))
    .orderBy(desc(checkResults.scheduledFor), desc(checkResults.region))
    .limit(query.limit);
}
