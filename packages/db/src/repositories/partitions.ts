import { sql } from "drizzle-orm";
import type { Executor } from "../client.js";

/** How far ahead maintenance keeps daily partitions, so inserts never hit a missing range. */
export const PARTITION_LOOKAHEAD_DAYS = 7;

/** Raw check results are kept for 7 days; older history lives in rollups (§7.3). */
export const RAW_RETENTION_DAYS = 7;

const DAY_MS = 86_400_000;

/** The UTC calendar day of an instant, as YYYY-MM-DD. */
export function utcDay(instant: Date): string {
  return instant.toISOString().slice(0, 10);
}

export interface CheckResultPartition {
  readonly name: string;
  /** UTC day covered, YYYY-MM-DD. */
  readonly day: string;
}

/** Creates any missing daily partitions for [start, start + days). Returns those created. */
export async function ensureCheckResultPartitions(
  db: Executor,
  start: Date,
  days: number,
): Promise<string[]> {
  const result = await db.execute<{ name: string }>(
    sql`SELECT ensure_check_results_partitions(${utcDay(start)}::date, ${days}::integer) AS name`,
  );
  return result.rows.map((row) => row.name);
}

/** Detaches and drops partitions for days strictly before `before`. Returns those dropped. */
export async function dropCheckResultPartitionsBefore(
  db: Executor,
  before: Date,
): Promise<string[]> {
  const result = await db.execute<{ name: string }>(
    sql`SELECT drop_check_results_partitions_before(${utcDay(before)}::date) AS name`,
  );
  return result.rows.map((row) => row.name);
}

export async function listCheckResultPartitions(db: Executor): Promise<CheckResultPartition[]> {
  const result = await db.execute<{ name: string }>(sql`
    SELECT child.relname AS name
    FROM pg_inherits
    JOIN pg_class parent ON parent.oid = pg_inherits.inhparent
    JOIN pg_class child  ON child.oid  = pg_inherits.inhrelid
    WHERE parent.relname = 'check_results'
    ORDER BY child.relname
  `);
  return result.rows.map(({ name }) => {
    const digits = name.slice("check_results_p".length);
    return { name, day: `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}` };
  });
}

export interface MaintenanceReport {
  readonly created: readonly string[];
  readonly dropped: readonly string[];
}

/**
 * The periodic job: keep today through PARTITION_LOOKAHEAD_DAYS ahead in
 * place and drop raw partitions past retention. Idempotent and safe to run
 * from any number of processes concurrently (the SQL functions serialise on
 * an advisory lock).
 */
export async function maintainCheckResultPartitions(
  db: Executor,
  now: Date = new Date(),
): Promise<MaintenanceReport> {
  const created = await ensureCheckResultPartitions(db, now, PARTITION_LOOKAHEAD_DAYS + 1);
  const dropped = await dropCheckResultPartitionsBefore(
    db,
    new Date(now.getTime() - RAW_RETENTION_DAYS * DAY_MS),
  );
  return { created, dropped };
}
