import { randomUUID } from "node:crypto";
import pg from "pg";
import { inject } from "vitest";
import { unwrap } from "@sentinel/core";
import { createDatabase, type Database } from "../../src/client.js";
import { createMonitor, type Monitor, type NewMonitor } from "../../src/repositories/monitors.js";
import { createProject, type Project } from "../../src/repositories/projects.js";
import { createUser, type User } from "../../src/repositories/users.js";
import { TEMPLATE_DATABASE, withDatabase } from "./postgres-setup.js";

/** Postgres: "source database is being accessed by other users" during concurrent clones. */
const OBJECT_IN_USE = "55006";

export interface TestDatabase extends Database {
  readonly name: string;
  readonly url: string;
  /** Closes the pool and drops the database. */
  destroy(): Promise<void>;
}

async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: inject("pgAdminUrl") });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function provision(template: string | null): Promise<TestDatabase> {
  const name = `t_${randomUUID().replaceAll("-", "")}`;
  await admin(async (client) => {
    for (let attempt = 0; ; attempt++) {
      try {
        await client.query(
          template === null
            ? `CREATE DATABASE ${name}`
            : `CREATE DATABASE ${name} TEMPLATE ${template}`,
        );
        return;
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code !== OBJECT_IN_USE || attempt >= 20) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 100));
      }
    }
  });

  const url = withDatabase(inject("pgAdminUrl"), name);
  const database = createDatabase({ url, maxConnections: 10, applicationName: "sentinel-test" });
  return {
    ...database,
    name,
    url,
    async destroy() {
      await database.close();
      await admin((client) => client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    },
  };
}

/** A fresh, fully migrated database cloned from the template. */
export function createTestDatabase(): Promise<TestDatabase> {
  return provision(TEMPLATE_DATABASE);
}

/** A fresh database with nothing in it, for exercising the migrator itself. */
export function createEmptyDatabase(): Promise<TestDatabase> {
  return provision(null);
}

export interface Fixture {
  readonly user: User;
  readonly project: Project;
}

export async function createFixture(database: Database, email?: string): Promise<Fixture> {
  const user = unwrap(
    await createUser(database.db, {
      email: email ?? `user-${randomUUID()}@example.com`,
      passwordHash: "$argon2id$test",
    }),
  );
  const project = unwrap(
    await createProject(database.db, { userId: user.id, name: "Test", slug: "test" }),
  );
  return { user, project };
}

export function httpMonitor(projectId: string, overrides: Partial<NewMonitor> = {}): NewMonitor {
  return {
    projectId,
    name: "Homepage",
    type: "http",
    target: "https://example.com/",
    intervalSeconds: 60,
    ...overrides,
  };
}

export function createHttpMonitor(
  database: Database,
  projectId: string,
  overrides: Partial<NewMonitor> = {},
  now?: Date,
): Promise<Monitor> {
  return createMonitor(database.db, httpMonitor(projectId, overrides), now);
}
