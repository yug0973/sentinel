/**
 * Periodic jobs shared by every dispatcher (§7.3). A task is one row in
 * scheduled_tasks; whoever claims it with FOR UPDATE SKIP LOCKED runs it and
 * the others skip it, the same primitive the scheduler rests on.
 *
 * The work runs inside the claiming transaction, so its writes and the new
 * watermark commit together: a run either happens completely or not at all,
 * and a crash mid-run leaves the task due for the next dispatcher.
 */
import { eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../client.js";
import { scheduledTasks } from "../schema/index.js";

export type ScheduledTask = typeof scheduledTasks.$inferSelect;

/**
 * The innermost cause's message. The query builder wraps database errors as
 * "Failed query: <sql> params: <values>"; the parameters do not belong in a
 * stored column, and the driver's message is the useful part.
 */
export function rootMessage(error: unknown): string {
  let current = error;
  while (current instanceof Error && current.cause instanceof Error) current = current.cause;
  return current instanceof Error ? current.message : String(current);
}

/** After a failed run, try again this much later rather than on every tick. */
export const TASK_RETRY_DELAY_MS = 5 * 60_000;

export interface TaskWork<T> {
  /** Where the next run resumes. */
  readonly watermark: Date | null;
  /** When the task is next due. */
  readonly nextRunAt: Date;
  readonly report: T;
}

export type TaskOutcome<T> =
  | { readonly kind: "ran"; readonly report: T }
  /** Not due yet, or another process holds it. */
  | { readonly kind: "skipped" }
  | { readonly kind: "failed"; readonly error: unknown };

export async function findScheduledTask(db: Db | Tx, name: string): Promise<ScheduledTask | null> {
  const [task] = await db.select().from(scheduledTasks).where(eq(scheduledTasks.name, name));
  return task ?? null;
}

/**
 * Runs the task if it is due and nobody else is running it. A failure rolls
 * the work back, records the error and pushes the task TASK_RETRY_DELAY_MS
 * out; it is reported, not thrown, so one broken task cannot stop the caller.
 */
export async function runScheduledTask<T>(
  db: Db,
  name: string,
  now: Date,
  work: (tx: Tx, task: ScheduledTask) => Promise<TaskWork<T>>,
): Promise<TaskOutcome<T>> {
  // An object, so the flag set inside the transaction callback is visible to the catch below.
  const run = { claimed: false };
  try {
    return await db.transaction(async (tx): Promise<TaskOutcome<T>> => {
      const [task] = await tx
        .select()
        .from(scheduledTasks)
        .where(sql`${scheduledTasks.name} = ${name} AND ${scheduledTasks.nextRunAt} <= ${now}`)
        .for("update", { skipLocked: true });
      if (task === undefined) return { kind: "skipped" };
      run.claimed = true;

      const done = await work(tx, task);
      await tx
        .update(scheduledTasks)
        .set({
          watermark: done.watermark,
          nextRunAt: done.nextRunAt,
          lastStartedAt: now,
          lastCompletedAt: sql`clock_timestamp()`,
          lastError: null,
        })
        .where(eq(scheduledTasks.name, name));
      return { kind: "ran", report: done.report };
    });
  } catch (error) {
    // Only the process that held the claim reschedules; anyone else would
    // overwrite the schedule of the run that does hold it.
    if (run.claimed) {
      try {
        await db
          .update(scheduledTasks)
          .set({
            lastStartedAt: now,
            lastError: rootMessage(error),
            nextRunAt: new Date(now.getTime() + TASK_RETRY_DELAY_MS),
          })
          // Still due: nobody has run it successfully since this run rolled back.
          .where(sql`${scheduledTasks.name} = ${name} AND ${scheduledTasks.nextRunAt} <= ${now}`);
      } catch {
        // The database is unreachable; the task stays due and the caller sees the original error.
      }
    }
    return { kind: "failed", error };
  }
}
