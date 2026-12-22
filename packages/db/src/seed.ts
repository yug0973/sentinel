import { randomBytes } from "node:crypto";
import { hash } from "@node-rs/argon2";
import { unwrap } from "@sentinel/core";
import type { Db } from "./client.js";
import { createMonitor, listMonitorsForProject, type NewMonitor } from "./repositories/monitors.js";
import { createProject, findProjectBySlug } from "./repositories/projects.js";
import { createUser, findUserByEmail } from "./repositories/users.js";

export const SEED_EMAIL = "demo@sentinel.local";
export const SEED_PROJECT_SLUG = "demo";

/**
 * Argon2id with the spec's parameters (§8.1). Argon2id is @node-rs/argon2's
 * default algorithm (its enum is an ambient const enum, unreadable under
 * isolated modules); the seed test asserts the $argon2id$ prefix.
 */
export function hashPassword(password: string): Promise<string> {
  return hash(password, {
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
  });
}

/** Three monitors against stable public targets, one per common probe shape. */
export const SEED_MONITORS: readonly Omit<NewMonitor, "projectId">[] = [
  {
    name: "Example — homepage",
    type: "http",
    target: "https://example.com/",
    intervalSeconds: 60,
    expectedStatusCodes: [200],
  },
  {
    name: "Example — keyword",
    type: "keyword",
    target: "https://example.com/",
    intervalSeconds: 300,
    keyword: "Example Domain",
    keywordMatch: "contains",
  },
  {
    name: "Example — TLS certificate",
    type: "ssl",
    target: "example.com:443",
    intervalSeconds: 3600,
    sslWarnDays: 14,
  },
];

export interface SeedReport {
  readonly userId: string;
  readonly projectId: string;
  /** Set only when the user was created by this run; never persisted or logged. */
  readonly generatedPassword: string | null;
  readonly monitorsCreated: number;
}

/**
 * Idempotent: re-running finds the existing user and project and creates
 * only the monitors that are missing (matched by name).
 */
export async function seed(db: Db, now: Date = new Date()): Promise<SeedReport> {
  return db.transaction(async (tx) => {
    let generatedPassword: string | null = null;
    let user = await findUserByEmail(tx, SEED_EMAIL);
    if (user === null) {
      generatedPassword = randomBytes(18).toString("base64url");
      user = unwrap(
        await createUser(tx, {
          email: SEED_EMAIL,
          passwordHash: await hashPassword(generatedPassword),
        }),
      );
    }

    let project = await findProjectBySlug(tx, user.id, SEED_PROJECT_SLUG);
    project ??= unwrap(
      await createProject(tx, { userId: user.id, name: "Demo", slug: SEED_PROJECT_SLUG }),
    );

    const existing = new Set((await listMonitorsForProject(tx, project.id)).map((m) => m.name));
    let monitorsCreated = 0;
    for (const monitor of SEED_MONITORS) {
      if (existing.has(monitor.name)) continue;
      await createMonitor(tx, { ...monitor, projectId: project.id }, now);
      monitorsCreated += 1;
    }

    return { userId: user.id, projectId: project.id, generatedPassword, monitorsCreated };
  });
}
