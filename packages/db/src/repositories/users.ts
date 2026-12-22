import { err, ok, type Result } from "@sentinel/core";
import { eq } from "drizzle-orm";
import type { Executor } from "../client.js";
import { users } from "../schema/index.js";

export type User = typeof users.$inferSelect;

export interface NewUser {
  readonly email: string;
  readonly passwordHash: string;
  readonly timezone?: string;
}

export interface CreateUserError {
  readonly kind: "email_taken";
}

/** Emails are citext: uniqueness and lookup are case-insensitive. */
export async function createUser(
  db: Executor,
  input: NewUser,
): Promise<Result<User, CreateUserError>> {
  const [row] = await db
    .insert(users)
    .values({
      email: input.email,
      passwordHash: input.passwordHash,
      ...(input.timezone !== undefined && { timezone: input.timezone }),
    })
    .onConflictDoNothing({ target: users.email })
    .returning();
  return row === undefined ? err({ kind: "email_taken" }) : ok(row);
}

export async function findUserById(db: Executor, id: string): Promise<User | null> {
  const [row] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return row ?? null;
}

export async function findUserByEmail(db: Executor, email: string): Promise<User | null> {
  const [row] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  return row ?? null;
}

export async function updatePasswordHash(
  db: Executor,
  id: string,
  passwordHash: string,
): Promise<boolean> {
  const rows = await db
    .update(users)
    .set({ passwordHash })
    .where(eq(users.id, id))
    .returning({ id: users.id });
  return rows.length === 1;
}

export async function updateTimezone(
  db: Executor,
  id: string,
  timezone: string,
): Promise<User | null> {
  const [row] = await db.update(users).set({ timezone }).where(eq(users.id, id)).returning();
  return row ?? null;
}
