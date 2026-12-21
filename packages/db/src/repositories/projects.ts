import { err, ok, type Result } from "@sentinel/core";
import { and, asc, eq } from "drizzle-orm";
import type { Executor } from "../client.js";
import { projects } from "../schema/index.js";
import { isUniqueViolation } from "./errors.js";

export type Project = typeof projects.$inferSelect;

export interface NewProject {
  readonly userId: string;
  readonly name: string;
  readonly slug: string;
}

export interface ProjectPatch {
  readonly name?: string;
  readonly slug?: string;
}

export interface CreateProjectError {
  readonly kind: "slug_taken";
}
export type UpdateProjectError = { readonly kind: "not_found" } | { readonly kind: "slug_taken" };

const SLUG_CONSTRAINT = "projects_user_slug_key";

export async function createProject(
  db: Executor,
  input: NewProject,
): Promise<Result<Project, CreateProjectError>> {
  const [row] = await db
    .insert(projects)
    .values({ userId: input.userId, name: input.name, slug: input.slug })
    .onConflictDoNothing({ target: [projects.userId, projects.slug] })
    .returning();
  return row === undefined ? err({ kind: "slug_taken" }) : ok(row);
}

export async function listProjectsForUser(db: Executor, userId: string): Promise<Project[]> {
  return db
    .select()
    .from(projects)
    .where(eq(projects.userId, userId))
    .orderBy(asc(projects.createdAt), asc(projects.id));
}

/** Scoped by owner: another user's project is indistinguishable from a missing one. */
export async function findProjectForUser(
  db: Executor,
  userId: string,
  projectId: string,
): Promise<Project | null> {
  const [row] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .limit(1);
  return row ?? null;
}

export async function findProjectBySlug(
  db: Executor,
  userId: string,
  slug: string,
): Promise<Project | null> {
  const [row] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.userId, userId), eq(projects.slug, slug)))
    .limit(1);
  return row ?? null;
}

export async function updateProject(
  db: Executor,
  userId: string,
  projectId: string,
  patch: ProjectPatch,
): Promise<Result<Project, UpdateProjectError>> {
  const set = {
    ...(patch.name !== undefined && { name: patch.name }),
    ...(patch.slug !== undefined && { slug: patch.slug }),
  };
  if (Object.keys(set).length === 0) {
    const current = await findProjectForUser(db, userId, projectId);
    return current === null ? err({ kind: "not_found" }) : ok(current);
  }
  try {
    const [row] = await db
      .update(projects)
      .set(set)
      .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
      .returning();
    return row === undefined ? err({ kind: "not_found" }) : ok(row);
  } catch (error) {
    if (isUniqueViolation(error, SLUG_CONSTRAINT)) return err({ kind: "slug_taken" });
    throw error;
  }
}

/** Cascades to monitors, results, incidents and status pages. Returns false if not found. */
export async function deleteProject(
  db: Executor,
  userId: string,
  projectId: string,
): Promise<boolean> {
  const rows = await db
    .delete(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .returning({ id: projects.id });
  return rows.length === 1;
}
