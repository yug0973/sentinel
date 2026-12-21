/**
 * Status pages (§10) and the monitors each one shows. A page belongs to a
 * project and may only show that project's monitors. Slugs and custom
 * domains are unique across all users, because they are public addresses.
 */
import { err, ok, type Result } from "@sentinel/core";
import { and, asc, eq, getTableColumns, inArray } from "drizzle-orm";
import type { Executor } from "../client.js";
import { monitors, projects, statusPageMonitors, statusPages } from "../schema/index.js";
import { isUniqueViolation } from "./errors.js";

export type StatusPage = typeof statusPages.$inferSelect;
export type StatusPageMonitor = typeof statusPageMonitors.$inferSelect;
export type StatusPageTheme = StatusPage["theme"];

export interface StatusPageWithMonitors {
  readonly page: StatusPage;
  readonly monitors: StatusPageMonitor[];
}

export interface StatusPageMonitorInput {
  readonly monitorId: string;
  readonly displayName: string;
  readonly sortOrder: number;
  readonly groupName: string | null;
}

export interface StatusPageSettings {
  readonly slug: string;
  readonly title: string;
  readonly description?: string;
  readonly customDomain?: string | null;
  readonly published?: boolean;
  readonly showUptimePercentage?: boolean;
  readonly showLatency?: boolean;
  readonly theme?: StatusPageTheme;
}

export type StatusPageError =
  | { readonly kind: "slug_taken" }
  | { readonly kind: "custom_domain_taken" }
  | { readonly kind: "unknown_monitor"; readonly monitorId: string };

/** Maps a unique violation on slug or custom domain to a domain error; rethrows anything else. */
function conflictOf(error: unknown): StatusPageError {
  if (isUniqueViolation(error, "status_pages_slug_key")) return { kind: "slug_taken" };
  if (isUniqueViolation(error, "status_pages_custom_domain_key")) {
    return { kind: "custom_domain_taken" };
  }
  throw error;
}

async function listPageMonitors(db: Executor, pageIds: readonly string[]) {
  if (pageIds.length === 0) return [];
  return db
    .select()
    .from(statusPageMonitors)
    .where(inArray(statusPageMonitors.statusPageId, [...pageIds]))
    .orderBy(asc(statusPageMonitors.sortOrder), asc(statusPageMonitors.displayName));
}

/** Replaces a page's monitors; each must belong to the page's project. */
async function replaceMonitors(
  db: Executor,
  page: StatusPage,
  entries: readonly StatusPageMonitorInput[],
): Promise<Result<StatusPageMonitor[], StatusPageError>> {
  const ids = [...new Set(entries.map((entry) => entry.monitorId))];
  if (ids.length > 0) {
    const found = await db
      .select({ id: monitors.id })
      .from(monitors)
      .where(and(eq(monitors.projectId, page.projectId), inArray(monitors.id, ids)));
    const owned = new Set(found.map((row) => row.id));
    const missing = ids.find((id) => !owned.has(id));
    if (missing !== undefined) return err({ kind: "unknown_monitor", monitorId: missing });
  }
  await db.delete(statusPageMonitors).where(eq(statusPageMonitors.statusPageId, page.id));
  if (entries.length === 0) return ok([]);
  const rows = await db
    .insert(statusPageMonitors)
    .values(entries.map((entry) => ({ ...entry, statusPageId: page.id })))
    .onConflictDoNothing()
    .returning();
  return ok(
    rows.sort((a, b) => a.sortOrder - b.sortOrder || a.displayName.localeCompare(b.displayName)),
  );
}

/** Creates a page with its monitors. Run it in a transaction. */
export async function createStatusPage(
  db: Executor,
  projectId: string,
  settings: StatusPageSettings,
  entries: readonly StatusPageMonitorInput[],
): Promise<Result<StatusPageWithMonitors, StatusPageError>> {
  let page: StatusPage | undefined;
  try {
    [page] = await db
      .insert(statusPages)
      .values({ ...settings, projectId })
      .returning();
  } catch (error) {
    return err(conflictOf(error));
  }
  if (page === undefined) throw new Error("status page insert returned no row");
  const shown = await replaceMonitors(db, page, entries);
  return shown.ok ? ok({ page, monitors: shown.value }) : shown;
}

/** A user's pages across their projects, by title. */
export async function listStatusPagesForUser(
  db: Executor,
  userId: string,
): Promise<StatusPageWithMonitors[]> {
  const pages = await db
    .select(getTableColumns(statusPages))
    .from(statusPages)
    .innerJoin(projects, eq(projects.id, statusPages.projectId))
    .where(eq(projects.userId, userId))
    .orderBy(asc(statusPages.title), asc(statusPages.id));
  const shown = await listPageMonitors(
    db,
    pages.map((page) => page.id),
  );
  return pages.map((page) => ({
    page,
    monitors: shown.filter((entry) => entry.statusPageId === page.id),
  }));
}

/** Ownership-scoped lookup: another user's page reads as missing. */
export async function findStatusPageForUser(
  db: Executor,
  userId: string,
  id: string,
): Promise<StatusPageWithMonitors | null> {
  const [page] = await db
    .select(getTableColumns(statusPages))
    .from(statusPages)
    .innerJoin(projects, eq(projects.id, statusPages.projectId))
    .where(and(eq(statusPages.id, id), eq(projects.userId, userId)))
    .limit(1);
  if (page === undefined) return null;
  return { page, monitors: await listPageMonitors(db, [page.id]) };
}

/**
 * Applies a settings patch and, when given, replaces the monitor list.
 * Changing the custom domain clears its verification. Run it in a transaction.
 */
export async function updateStatusPage(
  db: Executor,
  current: StatusPage,
  patch: Partial<StatusPageSettings>,
  entries?: readonly StatusPageMonitorInput[],
): Promise<Result<StatusPageWithMonitors, StatusPageError>> {
  const domainChanged =
    patch.customDomain !== undefined && patch.customDomain !== current.customDomain;
  const set = {
    ...Object.fromEntries(
      (Object.entries(patch) as [string, unknown][]).filter(([, value]) => value !== undefined),
    ),
    ...(domainChanged ? { customDomainVerifiedAt: null } : {}),
  };
  let page = current;
  if (Object.keys(set).length > 0) {
    try {
      const [row] = await db
        .update(statusPages)
        .set(set)
        .where(eq(statusPages.id, current.id))
        .returning();
      if (row === undefined) throw new Error(`status page ${current.id} vanished during update`);
      page = row;
    } catch (error) {
      return err(conflictOf(error));
    }
  }
  if (entries === undefined) return ok({ page, monitors: await listPageMonitors(db, [page.id]) });
  const shown = await replaceMonitors(db, page, entries);
  return shown.ok ? ok({ page, monitors: shown.value }) : shown;
}

export async function deleteStatusPage(db: Executor, id: string): Promise<boolean> {
  const rows = await db
    .delete(statusPages)
    .where(eq(statusPages.id, id))
    .returning({ id: statusPages.id });
  return rows.length === 1;
}
