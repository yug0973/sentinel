import { err, ok, type Result } from "@sentinel/core";
import { and, desc, eq, lt, sql } from "drizzle-orm";
import type { Db, Executor } from "../client.js";
import { checkResults, monitors } from "../schema/index.js";
import { isForeignKeyViolation } from "./errors.js";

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

/**
 * The worker's write for one probe run, in one transaction: the idempotent
 * result insert and, only when it inserted, the monitor's last_checked_at.
 * A duplicate delivery therefore changes nothing at all. (Phase 4 adds the
 * counters and state machine to this same transaction.)
 *
 * The caller acknowledges the queue message only after this resolves.
 */
export async function recordCheckResult(
  db: Db,
  result: NewCheckResult,
): Promise<Result<InsertOutcome, RecordResultError>> {
  try {
    const outcome = await db.transaction(async (tx) => {
      const inserted = await insertCheckResult(tx, result);
      if (inserted.inserted) {
        await tx
          .update(monitors)
          .set({
            lastCheckedAt: sql`greatest(${monitors.lastCheckedAt}, ${result.executedAt}::timestamptz)`,
          })
          .where(eq(monitors.id, result.monitorId));
      }
      return inserted;
    });
    return ok(outcome);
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
