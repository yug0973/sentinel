/**
 * Starts one Postgres 16 container for the whole integration run and builds a
 * migrated template database. Each test file clones the template (fast, and
 * fully isolated) instead of re-running migrations.
 */
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { migrate, readMigrations } from "../../src/migrate.js";

export const TEMPLATE_DATABASE = "sentinel_template";

declare module "vitest" {
  export interface ProvidedContext {
    /** Superuser connection URI to the container's maintenance database. */
    pgAdminUrl: string;
  }
}

export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const container = await new PostgreSqlContainer("postgres:16-alpine")
    .withDatabase("postgres")
    .withUsername("sentinel")
    .withPassword("sentinel")
    .start();

  const adminUrl = container.getConnectionUri();

  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${TEMPLATE_DATABASE}`);
  await admin.end();

  const pool = new pg.Pool({ connectionString: withDatabase(adminUrl, TEMPLATE_DATABASE), max: 1 });
  try {
    await migrate(pool, await readMigrations());
  } finally {
    // A template must have no open connections to be cloned.
    await pool.end();
  }

  project.provide("pgAdminUrl", adminUrl);

  return async () => {
    await container.stop();
  };
}
