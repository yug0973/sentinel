/**
 * Forward-only SQL migrator.
 *
 * Deliberately small instead of delegating to drizzle-kit: the initial schema
 * needs declarative partitioning and plpgsql that drizzle-kit cannot generate,
 * and owning the runner lets it enforce the spec's rule that a merged
 * migration is never edited — every applied file's checksum is recorded and
 * verified on each run.
 *
 * Guarantees:
 *  - Files apply in lexical order, each in its own transaction.
 *  - Concurrent runners (two release machines) serialise on an advisory lock.
 *  - An applied file whose contents changed aborts the run before anything
 *    else is applied.
 *  - A file in the database that is missing on disk aborts the run (the code
 *    is older than the schema).
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type pg from "pg";

export const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
export const MIGRATION_NAME_PATTERN = /^(\d{4})_[a-z0-9]+(?:_[a-z0-9]+)*\.sql$/;
const LOCK_KEY = "sentinel.migrations";

export interface MigrationFile {
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
}

export interface MigrationReport {
  readonly applied: readonly string[];
  readonly alreadyApplied: readonly string[];
}

export class MigrationError extends Error {
  override readonly name = "MigrationError";
}

/** Line endings are normalised so a CRLF checkout does not look like an edit. */
export function checksum(sql: string): string {
  return createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
}

/** Validates and orders migration file names. Pure, for unit testing. */
export function orderMigrationNames(names: readonly string[]): string[] {
  const sqlFiles = names.filter((name) => name.endsWith(".sql"));
  const seen = new Map<string, string>();

  for (const name of sqlFiles) {
    const match = MIGRATION_NAME_PATTERN.exec(name);
    if (match?.[1] === undefined) {
      throw new MigrationError(
        `Invalid migration file name "${name}": expected NNNN_snake_case_description.sql`,
      );
    }
    const previous = seen.get(match[1]);
    if (previous !== undefined) {
      throw new MigrationError(
        `Duplicate migration number ${match[1]}: "${previous}" and "${name}"`,
      );
    }
    seen.set(match[1], name);
  }
  return [...sqlFiles].sort();
}

export async function readMigrations(dir: URL = MIGRATIONS_DIR): Promise<MigrationFile[]> {
  const names = orderMigrationNames(await readdir(dir));
  return Promise.all(
    names.map(async (name) => {
      const sql = await readFile(new URL(name, dir), "utf8");
      return { name, sql, checksum: checksum(sql) };
    }),
  );
}

interface AppliedRow {
  name: string;
  checksum: string;
}

/**
 * Applies every pending migration. Throws MigrationError on any integrity
 * violation: a failed migration is an unrecoverable release failure.
 */
export async function migrate(
  pool: pg.Pool,
  files: readonly MigrationFile[],
  onApplied: (name: string) => void = () => undefined,
): Promise<MigrationReport> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [LOCK_KEY]);
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS _migrations (
          name       text PRIMARY KEY,
          checksum   text NOT NULL,
          applied_at timestamptz NOT NULL DEFAULT now()
        )
      `);

      const { rows } = await client.query<AppliedRow>(
        "SELECT name, checksum FROM _migrations ORDER BY name",
      );
      const applied = new Map(rows.map((row) => [row.name, row.checksum]));
      const onDisk = new Map(files.map((file) => [file.name, file]));

      for (const [name, recorded] of applied) {
        const file = onDisk.get(name);
        if (file === undefined) {
          throw new MigrationError(
            `Migration "${name}" is recorded in the database but missing on disk. ` +
              "The running code is older than the database schema.",
          );
        }
        if (file.checksum !== recorded) {
          throw new MigrationError(
            `Migration "${name}" was edited after it was applied ` +
              `(recorded ${recorded.slice(0, 12)}, on disk ${file.checksum.slice(0, 12)}). ` +
              "Migrations are forward-only: revert the edit and write a new migration.",
          );
        }
      }

      const newlyApplied: string[] = [];
      for (const file of files) {
        if (applied.has(file.name)) continue;
        await client.query("BEGIN");
        try {
          await client.query(file.sql);
          await client.query("INSERT INTO _migrations (name, checksum) VALUES ($1, $2)", [
            file.name,
            file.checksum,
          ]);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          const reason = error instanceof Error ? error.message : String(error);
          throw new MigrationError(
            `Migration "${file.name}" failed and was rolled back: ${reason}`,
          );
        }
        newlyApplied.push(file.name);
        onApplied(file.name);
      }

      return {
        applied: newlyApplied,
        alreadyApplied: files.filter((file) => applied.has(file.name)).map((file) => file.name),
      };
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}
