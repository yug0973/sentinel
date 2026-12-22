import { randomUUID } from "node:crypto";
import { and, asc, eq, getTableColumns } from "drizzle-orm";
import type { Executor } from "../client.js";
import { firstRunAt, jitterOffsetMs } from "../scheduling.js";
import { monitors, projects } from "../schema/index.js";

export type Monitor = typeof monitors.$inferSelect;
type MonitorInsert = typeof monitors.$inferInsert;

/** Operator-controlled configuration. Scheduling and state columns are owned by the system. */
export type MonitorSettings = Pick<
  MonitorInsert,
  | "name"
  | "type"
  | "target"
  | "method"
  | "headers"
  | "body"
  | "expectedStatusCodes"
  | "keyword"
  | "keywordMatch"
  | "intervalSeconds"
  | "timeoutMs"
  | "degradedLatencyMs"
  | "failureThreshold"
  | "recoveryThreshold"
  | "sslWarnDays"
  | "followRedirects"
  | "verifyTls"
  | "regions"
  | "enabled"
>;

export type NewMonitor = MonitorSettings & { readonly projectId: string };
export type MonitorPatch = Partial<MonitorSettings>;

function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as Partial<T>;
}

/**
 * Creates a monitor with its stable jitter offset and first `next_run_at`
 * (§3.4). The id is generated here because the jitter is derived from it.
 */
export async function createMonitor(
  db: Executor,
  input: NewMonitor,
  now: Date = new Date(),
): Promise<Monitor> {
  const id = randomUUID();
  const jitter = jitterOffsetMs(id, input.intervalSeconds);
  const [row] = await db
    .insert(monitors)
    .values({
      ...definedOnly(input),
      id,
      projectId: input.projectId,
      name: input.name,
      type: input.type,
      target: input.target,
      intervalSeconds: input.intervalSeconds,
      jitterOffsetMs: jitter,
      nextRunAt: firstRunAt(jitter, input.intervalSeconds, now),
    })
    .returning();
  if (row === undefined) {
    throw new Error("INSERT ... RETURNING produced no row");
  }
  return row;
}

export async function findMonitorById(db: Executor, id: string): Promise<Monitor | null> {
  const [row] = await db.select().from(monitors).where(eq(monitors.id, id)).limit(1);
  return row ?? null;
}

/** Ownership-scoped lookup through the project: another user's monitor reads as missing. */
export async function findMonitorForUser(
  db: Executor,
  userId: string,
  monitorId: string,
): Promise<Monitor | null> {
  const [row] = await db
    .select(getTableColumns(monitors))
    .from(monitors)
    .innerJoin(projects, eq(projects.id, monitors.projectId))
    .where(and(eq(monitors.id, monitorId), eq(projects.userId, userId)))
    .limit(1);
  return row ?? null;
}

export async function listMonitorsForProject(db: Executor, projectId: string): Promise<Monitor[]> {
  return db
    .select()
    .from(monitors)
    .where(eq(monitors.projectId, projectId))
    .orderBy(asc(monitors.name), asc(monitors.id));
}

/**
 * Applies a settings patch. Changing the interval re-derives the jitter and
 * reschedules from `now`, because the old phase is meaningless at a new period.
 */
export async function updateMonitor(
  db: Executor,
  id: string,
  patch: MonitorPatch,
  now: Date = new Date(),
): Promise<Monitor | null> {
  const set: Partial<MonitorInsert> = definedOnly(patch);
  if (patch.intervalSeconds !== undefined) {
    const jitter = jitterOffsetMs(id, patch.intervalSeconds);
    set.jitterOffsetMs = jitter;
    set.nextRunAt = firstRunAt(jitter, patch.intervalSeconds, now);
  }
  if (Object.keys(set).length === 0) {
    return findMonitorById(db, id);
  }
  const [row] = await db.update(monitors).set(set).where(eq(monitors.id, id)).returning();
  return row ?? null;
}

/** Pausing suppresses dispatch and notifications and opens no incident (§5.2). */
export async function pauseMonitor(db: Executor, id: string, until: Date): Promise<Monitor | null> {
  const [row] = await db
    .update(monitors)
    .set({ pausedUntil: until, currentStatus: "PAUSED" })
    .where(eq(monitors.id, id))
    .returning();
  return row ?? null;
}

/**
 * Resumes from a clean slate: status UP, counters zeroed, and the next run
 * placed at the monitor's own jitter phase after `now`, so resuming many
 * monitors at once does not create a burst.
 */
export async function resumeMonitor(
  db: Executor,
  id: string,
  now: Date = new Date(),
): Promise<Monitor | null> {
  const current = await findMonitorById(db, id);
  if (current === null) return null;
  const [row] = await db
    .update(monitors)
    .set({
      pausedUntil: null,
      currentStatus: "UP",
      consecutiveFailures: 0,
      consecutiveSuccesses: 0,
      consecutiveSlow: 0,
      consecutiveHealthy: 0,
      nextRunAt: firstRunAt(current.jitterOffsetMs, current.intervalSeconds, now),
    })
    .where(eq(monitors.id, id))
    .returning();
  return row ?? null;
}

/** Cascades to results, incidents, channels links and maintenance windows. */
export async function deleteMonitor(db: Executor, id: string): Promise<boolean> {
  const rows = await db.delete(monitors).where(eq(monitors.id, id)).returning({ id: monitors.id });
  return rows.length === 1;
}
