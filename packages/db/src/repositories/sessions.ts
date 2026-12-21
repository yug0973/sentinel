/**
 * Opaque server-side sessions (§7.1, §8.1). The cookie carries a random
 * token; the database stores only its keyed hash, so a leaked sessions table
 * cannot be replayed. Revocation is a DELETE.
 */
import { and, desc, eq, gt, ne, sql } from "drizzle-orm";
import type { Executor } from "../client.js";
import { sessions, users } from "../schema/index.js";
import type { User } from "./users.js";

export type Session = typeof sessions.$inferSelect;

export interface NewSession {
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly userAgent: string | null;
  readonly ip: string | null;
}

export async function createSession(db: Executor, input: NewSession): Promise<Session> {
  const [row] = await db.insert(sessions).values(input).returning();
  if (row === undefined) throw new Error("session insert returned no row");
  return row;
}

export interface ActiveSession {
  readonly session: Session;
  readonly user: User;
}

/** The unexpired session for a token hash, with its user. */
export async function findActiveSession(
  db: Executor,
  tokenHash: string,
  now: Date = new Date(),
): Promise<ActiveSession | null> {
  const [row] = await db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, now)))
    .limit(1);
  return row ?? null;
}

/**
 * Rolling expiry (§8.1): use pushes expiry out again. Writes at most once per
 * `minIntervalMs` per session so a polling dashboard does not turn every read
 * into a write. Returns the new expiry, or null when no write was due.
 */
export async function touchSession(
  db: Executor,
  id: string,
  expiresAt: Date,
  minIntervalMs: number,
  now: Date = new Date(),
): Promise<Date | null> {
  const [row] = await db
    .update(sessions)
    .set({ expiresAt, lastUsedAt: now })
    .where(
      and(
        eq(sessions.id, id),
        sql`${sessions.lastUsedAt} <= ${now}::timestamptz - make_interval(secs => ${minIntervalMs / 1000})`,
      ),
    )
    .returning({ expiresAt: sessions.expiresAt });
  return row?.expiresAt ?? null;
}

export async function deleteSession(db: Executor, id: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.id, id));
}

/** A user's unexpired sessions, most recently used first: the devices signed in. */
export async function listSessionsForUser(
  db: Executor,
  userId: string,
  now: Date = new Date(),
): Promise<Session[]> {
  return db
    .select()
    .from(sessions)
    .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, now)))
    .orderBy(desc(sessions.lastUsedAt), desc(sessions.id));
}

/** Signs out one device of a user. False when no such session is theirs. */
export async function deleteSessionForUser(
  db: Executor,
  userId: string,
  id: string,
): Promise<boolean> {
  const rows = await db
    .delete(sessions)
    .where(and(eq(sessions.id, id), eq(sessions.userId, userId)))
    .returning({ id: sessions.id });
  return rows.length === 1;
}

/** Signs out every other device, e.g. after a password change. */
export async function deleteOtherSessions(
  db: Executor,
  userId: string,
  keepSessionId: string,
): Promise<number> {
  const rows = await db
    .delete(sessions)
    .where(and(eq(sessions.userId, userId), ne(sessions.id, keepSessionId)))
    .returning({ id: sessions.id });
  return rows.length;
}

/** Housekeeping: expired sessions are never valid, so they can go. */
export async function deleteExpiredSessions(db: Executor, now: Date = new Date()): Promise<number> {
  const rows = await db
    .delete(sessions)
    .where(sql`${sessions.expiresAt} <= ${now}::timestamptz`)
    .returning({ id: sessions.id });
  return rows.length;
}
