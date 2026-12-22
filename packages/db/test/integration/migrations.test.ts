import { is } from "drizzle-orm";
import { PgTable, getTableConfig } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it } from "vitest";
import { MigrationError, migrate, readMigrations, type MigrationFile } from "../../src/migrate.js";
import * as schema from "../../src/schema/index.js";
import { createEmptyDatabase, createTestDatabase, type TestDatabase } from "../support/helpers.js";

const cleanup: TestDatabase[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((database) => database.destroy()));
});

async function empty(): Promise<TestDatabase> {
  const database = await createEmptyDatabase();
  cleanup.push(database);
  return database;
}

async function migrated(): Promise<TestDatabase> {
  const database = await createTestDatabase();
  cleanup.push(database);
  return database;
}

describe("migrator", () => {
  it("applies every migration to an empty database", async () => {
    const database = await empty();
    const files = await readMigrations();
    const applied: string[] = [];

    const report = await migrate(database.pool, files, (name) => applied.push(name));

    expect(report.applied).toEqual(files.map((file) => file.name));
    expect(report.alreadyApplied).toEqual([]);
    expect(applied).toEqual(report.applied);
    const { rows } = await database.pool.query<{ name: string }>(
      "SELECT name FROM _migrations ORDER BY name",
    );
    expect(rows.map((row) => row.name)).toEqual(report.applied);
  });

  it("rolls forward cleanly: a second run is a no-op", async () => {
    const database = await empty();
    const files = await readMigrations();
    await migrate(database.pool, files);

    const second = await migrate(database.pool, files);

    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toEqual(files.map((file) => file.name));
  });

  it("applies only the new file when a migration is added", async () => {
    const database = await empty();
    const files = await readMigrations();
    await migrate(database.pool, files);

    const next: MigrationFile = {
      name: "9999_add_probe_notes.sql",
      sql: "ALTER TABLE monitors ADD COLUMN notes text;",
      checksum: "test-checksum",
    };
    const report = await migrate(database.pool, [...files, next]);

    expect(report.applied).toEqual(["9999_add_probe_notes.sql"]);
    const { rows } = await database.pool.query(
      "SELECT 1 FROM information_schema.columns WHERE table_name = 'monitors' AND column_name = 'notes'",
    );
    expect(rows).toHaveLength(1);
  });

  it("refuses to run when an applied migration was edited", async () => {
    const database = await empty();
    const files = await readMigrations();
    await migrate(database.pool, files);

    const edited = files.map((file, index) =>
      index === 0 ? { ...file, checksum: "0".repeat(64) } : file,
    );

    await expect(migrate(database.pool, edited)).rejects.toThrow(MigrationError);
    await expect(migrate(database.pool, edited)).rejects.toThrow(/edited after it was applied/);
  });

  it("refuses to run when the database is ahead of the code", async () => {
    const database = await empty();
    await migrate(database.pool, await readMigrations());

    await expect(migrate(database.pool, [])).rejects.toThrow(/missing on disk/);
  });

  it("rolls back a failing migration completely", async () => {
    const database = await empty();
    const files = await readMigrations();
    await migrate(database.pool, files);

    const broken: MigrationFile = {
      name: "9999_broken.sql",
      sql: "CREATE TABLE half_done (id int); SELECT 1 / 0;",
      checksum: "broken",
    };

    await expect(migrate(database.pool, [...files, broken])).rejects.toThrow(
      /9999_broken\.sql" failed and was rolled back: division by zero/,
    );
    const table = await database.pool.query("SELECT to_regclass('half_done') AS oid");
    expect(table.rows[0]).toEqual({ oid: null });
    const recorded = await database.pool.query("SELECT 1 FROM _migrations WHERE name = $1", [
      "9999_broken.sql",
    ]);
    expect(recorded.rows).toHaveLength(0);
  });

  it("serialises concurrent runners so each migration applies exactly once", async () => {
    const database = await empty();
    const files = await readMigrations();

    const reports = await Promise.all([
      migrate(database.pool, files),
      migrate(database.pool, files),
      migrate(database.pool, files),
    ]);

    const totalApplied = reports.reduce((sum, report) => sum + report.applied.length, 0);
    expect(totalApplied).toBe(files.length);
  });
});

describe("migrated schema", () => {
  it("matches the Drizzle schema exactly: same tables, columns, types and nullability", async () => {
    const database = await migrated();

    const drizzleColumns = new Set<string>();
    for (const value of Object.values(schema)) {
      if (!is(value, PgTable)) continue;
      const config = getTableConfig(value);
      for (const column of config.columns) {
        const type = column.getSQLType().replace(/^bigserial$/, "bigint");
        drizzleColumns.add(
          `${config.name}.${column.name}: ${type}${column.notNull ? "" : " NULL"}`,
        );
      }
    }

    const { rows } = await database.pool.query<{ entry: string }>(`
      SELECT c.relname || '.' || a.attname || ': ' || format_type(a.atttypid, a.atttypmod)
             || CASE WHEN a.attnotnull THEN '' ELSE ' NULL' END AS entry
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p')
        AND NOT c.relispartition
        AND c.relname <> '_migrations'
        AND a.attnum > 0
        AND NOT a.attisdropped
    `);
    const databaseColumns = new Set(rows.map((row) => row.entry));

    expect([...databaseColumns].filter((c) => !drizzleColumns.has(c)).sort()).toEqual([]);
    expect([...drizzleColumns].filter((c) => !databaseColumns.has(c)).sort()).toEqual([]);
  });

  it("defines every Postgres enum with exactly the values and order in @sentinel/core", async () => {
    const database = await migrated();
    const expected = new Map<string, readonly string[]>();
    for (const value of Object.values(schema)) {
      if (typeof value === "function" && "enumName" in value && "enumValues" in value) {
        expected.set(value.enumName, value.enumValues);
      }
    }

    const { rows } = await database.pool.query<{ name: string; labels: string[] }>(`
      SELECT t.typname AS name, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
      FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      GROUP BY t.typname
    `);
    const actual = new Map(rows.map((row) => [row.name, row.labels]));

    expect(expected.size).toBe(11);
    expect(Object.fromEntries(actual)).toEqual(Object.fromEntries(expected));
  });

  it("creates every index named in §7.2, including the partial predicates", async () => {
    const database = await migrated();
    const { rows } = await database.pool.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'",
    );
    const indexes = new Map(rows.map((row) => [row.indexname, row.indexdef]));

    expect(indexes.get("monitors_due_idx")).toMatch(
      /ON public\.monitors USING btree \(next_run_at\) WHERE \(\(enabled = true\) AND \(paused_until IS NULL\)\)/,
    );
    expect(indexes.get("check_results_monitor_time_idx")).toMatch(
      /\(monitor_id, scheduled_for DESC\)/,
    );
    expect(indexes.get("incidents_open_idx")).toMatch(
      /\(monitor_id, started_at DESC\) WHERE \(status = 'open'::incident_status\)/,
    );
    expect(indexes.get("sessions_token_hash_key")).toMatch(/UNIQUE INDEX .* \(token_hash\)/);
    expect(indexes.get("notification_deliveries_incident_idx")).toMatch(/\(incident_id\)/);
    expect(indexes.get("check_results_run_key")).toMatch(
      /UNIQUE INDEX .* \(monitor_id, scheduled_for, region\)/,
    );
  });

  it("partitions check_results by range on scheduled_for with daily partitions around today", async () => {
    const database = await migrated();

    const strategy = await database.pool.query<{ strategy: string; key: string }>(`
      SELECT p.partstrat AS strategy, pg_get_partkeydef(p.partrelid) AS key
      FROM pg_partitioned_table p
      WHERE p.partrelid = 'check_results'::regclass
    `);
    expect(strategy.rows[0]).toEqual({ strategy: "r", key: "RANGE (scheduled_for)" });

    const { rows } = await database.pool.query<{ name: string }>(`
      SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = 'check_results'::regclass
    `);
    const names = new Set(rows.map((row) => row.name));
    const day = (offset: number) =>
      `check_results_p${new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "")}`;
    for (const offset of [0, 1, 7]) {
      expect(names.has(day(offset)), day(offset)).toBe(true);
    }
  });
});
