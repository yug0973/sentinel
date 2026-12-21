/**
 * Maintenance windows (§5.5): while one is active, a monitor's status is
 * frozen and no incident opens or notifies.
 */
import { and, asc, eq, getTableColumns, gt } from "drizzle-orm";
import type { Executor } from "../client.js";
import { maintenanceWindows, monitors, projects } from "../schema/index.js";

export type MaintenanceWindow = typeof maintenanceWindows.$inferSelect;

export interface NewMaintenanceWindow {
  readonly monitorId: string;
  readonly title: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
}

export async function createMaintenanceWindow(
  db: Executor,
  input: NewMaintenanceWindow,
): Promise<MaintenanceWindow> {
  const [row] = await db.insert(maintenanceWindows).values(input).returning();
  if (row === undefined) throw new Error("maintenance window insert returned no row");
  return row;
}

export interface MaintenanceQuery {
  readonly monitorId?: string;
  /** Only windows that have not ended by this instant. */
  readonly endingAfter?: Date;
}

/** A user's windows across their monitors, soonest first. */
export async function listMaintenanceWindowsForUser(
  db: Executor,
  userId: string,
  query: MaintenanceQuery = {},
): Promise<MaintenanceWindow[]> {
  const conditions = [eq(projects.userId, userId)];
  if (query.monitorId !== undefined) {
    conditions.push(eq(maintenanceWindows.monitorId, query.monitorId));
  }
  if (query.endingAfter !== undefined) {
    conditions.push(gt(maintenanceWindows.endsAt, query.endingAfter));
  }
  return db
    .select(getTableColumns(maintenanceWindows))
    .from(maintenanceWindows)
    .innerJoin(monitors, eq(monitors.id, maintenanceWindows.monitorId))
    .innerJoin(projects, eq(projects.id, monitors.projectId))
    .where(and(...conditions))
    .orderBy(asc(maintenanceWindows.startsAt), asc(maintenanceWindows.id));
}

/** Ownership-scoped delete: another user's window reads as missing. */
export async function deleteMaintenanceWindowForUser(
  db: Executor,
  userId: string,
  id: string,
): Promise<boolean> {
  const [owned] = await db
    .select({ id: maintenanceWindows.id })
    .from(maintenanceWindows)
    .innerJoin(monitors, eq(monitors.id, maintenanceWindows.monitorId))
    .innerJoin(projects, eq(projects.id, monitors.projectId))
    .where(and(eq(maintenanceWindows.id, id), eq(projects.userId, userId)))
    .limit(1);
  if (owned === undefined) return false;
  const rows = await db
    .delete(maintenanceWindows)
    .where(eq(maintenanceWindows.id, id))
    .returning({ id: maintenanceWindows.id });
  return rows.length === 1;
}
