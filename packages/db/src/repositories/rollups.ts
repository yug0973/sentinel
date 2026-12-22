/**
 * Rollups and retention (§7.3).
 *
 * Two scheduled tasks, safe with any number of dispatchers:
 *
 *  - rollup-hourly, at :10 past each hour, aggregates every complete hour
 *    since its watermark from check_results into check_results_hourly.
 *  - rollup-daily, at 00:15 UTC, aggregates every complete day since its
 *    watermark into check_results_daily, then drops raw partitions older than
 *    7 days, and hourly rows older than 90 days.
 *
 * Both aggregate raw rows, so every percentile is exact (percentile_cont over
 * the checks themselves). The spec builds daily from hourly, but percentiles
 * do not compose: an average of hourly p95s is not the day's p95. Raw rows
 * outlive the daily run by days, so the daily rollup reads them instead.
 *
 * Raw partitions are dropped only after a daily rollup succeeds, so a failing
 * rollup delays retention rather than losing history.
 *
 * Results scheduled inside a maintenance window are left out (§5.5): planned
 * downtime is not an outage, and it should not skew latency either.
 *
 * A period is re-rolled by upsert, so a retried or repeated run is harmless.
 * The grace before an hour or day is rolled lets late results land first: a
 * check redelivered after its worker died arrives after its slot.
 */
import { sql, type SQL } from "drizzle-orm";
import type { Db, Executor, Tx } from "../client.js";
import { dropCheckResultPartitionsBefore, RAW_RETENTION_DAYS } from "./partitions.js";
import { runScheduledTask, type ScheduledTask, type TaskOutcome } from "./scheduled-tasks.js";

export const HOURLY_ROLLUP_TASK = "rollup-hourly";
export const DAILY_ROLLUP_TASK = "rollup-daily";

/** Hourly rows older than this are deleted; daily rows are kept indefinitely. */
export const HOURLY_RETENTION_DAYS = 90;
/** An hour is rolled up this long after it ends, and the hourly task runs then: at :10. */
export const HOURLY_GRACE_MS = 10 * 60_000;
/** A day is rolled up this long after it ends, and the daily task runs then: at 00:15 UTC. */
export const DAILY_GRACE_MS = 15 * 60_000;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

type Unit = "hour" | "day";

function floorTo(at: Date, unitMs: number): Date {
  return new Date(Math.floor(at.getTime() / unitMs) * unitMs);
}

/**
 * True for a result scheduled inside one of its monitor's maintenance
 * windows. Uptime anywhere (rollups, the dashboard's raw reads) leaves these
 * out, so a figure means the same whichever table it came from.
 */
export function inMaintenance(result: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM maintenance_windows w
    WHERE w.monitor_id = ${result}.monitor_id
      AND ${result}.scheduled_for >= w.starts_at
      AND ${result}.scheduled_for < w.ends_at
  )`;
}

/**
 * Aggregates raw results scheduled in [from, to) into the hourly or daily
 * table, one row per monitor, bucket and region. Returns the rows written.
 */
async function rollUp(db: Executor, unit: Unit, from: Date, to: Date): Promise<number> {
  const table = unit === "hour" ? sql`check_results_hourly` : sql`check_results_daily`;
  // A literal, not a parameter: GROUP BY must see the same expression as SELECT.
  const bucket = sql`date_trunc(${sql.raw(unit === "hour" ? "'hour'" : "'day'")}, r.scheduled_for, 'UTC')`;
  const result = await db.execute(sql`
    INSERT INTO ${table}
      (monitor_id, bucket, region, total, success_count, degraded_count, failure_count,
       p50_ms, p95_ms, p99_ms, min_ms, max_ms)
    SELECT r.monitor_id, ${bucket}, r.region,
           count(*),
           count(*) FILTER (WHERE r.outcome = 'success'),
           count(*) FILTER (WHERE r.outcome = 'degraded'),
           count(*) FILTER (WHERE r.outcome = 'failure'),
           percentile_cont(0.50) WITHIN GROUP (ORDER BY r.latency_ms),
           percentile_cont(0.95) WITHIN GROUP (ORDER BY r.latency_ms),
           percentile_cont(0.99) WITHIN GROUP (ORDER BY r.latency_ms),
           min(r.latency_ms),
           max(r.latency_ms)
    FROM check_results r
    WHERE r.scheduled_for >= ${from}::timestamptz
      AND r.scheduled_for < ${to}::timestamptz
      AND NOT ${inMaintenance(sql`r`)}
    GROUP BY r.monitor_id, ${bucket}, r.region
    ON CONFLICT (monitor_id, bucket, region) DO UPDATE SET
      total = EXCLUDED.total,
      success_count = EXCLUDED.success_count,
      degraded_count = EXCLUDED.degraded_count,
      failure_count = EXCLUDED.failure_count,
      p50_ms = EXCLUDED.p50_ms,
      p95_ms = EXCLUDED.p95_ms,
      p99_ms = EXCLUDED.p99_ms,
      min_ms = EXCLUDED.min_ms,
      max_ms = EXCLUDED.max_ms
  `);
  return result.rowCount ?? 0;
}

/**
 * Rolls up every whole unit in [from, to), one statement per unit so each
 * stays small however long the catch-up. Both bounds must sit on unit edges.
 */
async function rollUpRange(db: Executor, unit: Unit, from: Date, to: Date): Promise<RollupReport> {
  const unitMs = unit === "hour" ? HOUR_MS : DAY_MS;
  if (from.getTime() % unitMs !== 0 || to.getTime() % unitMs !== 0) {
    throw new RangeError(`rollup range must sit on ${unit} edges`);
  }
  let periods = 0;
  let rows = 0;
  for (let at = from.getTime(); at < to.getTime(); at += unitMs) {
    rows += await rollUp(db, unit, new Date(at), new Date(at + unitMs));
    periods += 1;
  }
  return { from, to, periods, rows };
}

export interface RollupReport {
  readonly from: Date;
  readonly to: Date;
  /** Hours or days rolled up. */
  readonly periods: number;
  /** Rollup rows written. */
  readonly rows: number;
}

/** Aggregates the whole hours in [from, to) into check_results_hourly. */
export function rollUpHours(db: Executor, from: Date, to: Date): Promise<RollupReport> {
  return rollUpRange(db, "hour", from, to);
}

/** Aggregates the whole UTC days in [from, to) into check_results_daily. */
export function rollUpDays(db: Executor, from: Date, to: Date): Promise<RollupReport> {
  return rollUpRange(db, "day", from, to);
}

/** Deletes hourly rows for buckets before `before`. Returns how many. */
export async function deleteHourlyBefore(db: Executor, before: Date): Promise<number> {
  const result = await db.execute(
    sql`DELETE FROM check_results_hourly WHERE bucket < ${before}::timestamptz`,
  );
  return result.rowCount ?? 0;
}

/**
 * Where a task with no watermark starts: as far back as raw results are
 * kept, so a first run (or one after a long outage) rolls up all that is left.
 */
function earliestRaw(now: Date, unitMs: number): Date {
  return floorTo(new Date(now.getTime() - RAW_RETENTION_DAYS * DAY_MS), unitMs);
}

/** The watermark, or the oldest retained raw data if that is later (raw before it is gone). */
function resumeFrom(task: ScheduledTask, now: Date, unitMs: number): Date {
  const earliest = earliestRaw(now, unitMs);
  if (task.watermark === null) return earliest;
  return task.watermark.getTime() < earliest.getTime() ? earliest : task.watermark;
}

async function rollUpDue(
  tx: Tx,
  task: ScheduledTask,
  unit: Unit,
  now: Date,
): Promise<{ readonly report: RollupReport; readonly watermark: Date }> {
  const unitMs = unit === "hour" ? HOUR_MS : DAY_MS;
  const grace = unit === "hour" ? HOURLY_GRACE_MS : DAILY_GRACE_MS;
  const from = resumeFrom(task, now, unitMs);
  const to = floorTo(new Date(now.getTime() - grace), unitMs);
  if (to.getTime() <= from.getTime()) {
    return { report: { from, to: from, periods: 0, rows: 0 }, watermark: from };
  }
  return { report: await rollUpRange(tx, unit, from, to), watermark: to };
}

/** The next :10 past the hour after `now`. */
export function nextHourlyRun(now: Date): Date {
  const candidate = new Date(floorTo(now, HOUR_MS).getTime() + HOURLY_GRACE_MS);
  return candidate.getTime() > now.getTime() ? candidate : new Date(candidate.getTime() + HOUR_MS);
}

/** The next 00:15 UTC after `now`. */
export function nextDailyRun(now: Date): Date {
  const candidate = new Date(floorTo(now, DAY_MS).getTime() + DAILY_GRACE_MS);
  return candidate.getTime() > now.getTime() ? candidate : new Date(candidate.getTime() + DAY_MS);
}

export function runHourlyRollup(db: Db, now: Date): Promise<TaskOutcome<RollupReport>> {
  return runScheduledTask(db, HOURLY_ROLLUP_TASK, now, async (tx, task) => {
    const { report, watermark } = await rollUpDue(tx, task, "hour", now);
    return { report, watermark, nextRunAt: nextHourlyRun(now) };
  });
}

export interface DailyRollupReport extends RollupReport {
  /** Raw partitions dropped after the rollup. */
  readonly droppedPartitions: readonly string[];
  /** Hourly rows deleted for age. */
  readonly deletedHourlyRows: number;
}

/**
 * The daily task. Retention runs after the rollup has committed, in its own
 * short statements: dropping a partition locks check_results, so it is not
 * held while the day is aggregated. Only a run that succeeded drops anything.
 */
export async function runDailyRollup(db: Db, now: Date): Promise<TaskOutcome<DailyRollupReport>> {
  const outcome = await runScheduledTask(db, DAILY_ROLLUP_TASK, now, async (tx, task) => {
    const { report, watermark } = await rollUpDue(tx, task, "day", now);
    return { report, watermark, nextRunAt: nextDailyRun(now) };
  });
  if (outcome.kind !== "ran") return outcome;

  const dropBefore = floorTo(new Date(now.getTime() - RAW_RETENTION_DAYS * DAY_MS), DAY_MS);
  try {
    const droppedPartitions = await dropCheckResultPartitionsBefore(db, dropBefore);
    const deletedHourlyRows = await deleteHourlyBefore(
      db,
      new Date(floorTo(now, HOUR_MS).getTime() - HOURLY_RETENTION_DAYS * DAY_MS),
    );
    return { kind: "ran", report: { ...outcome.report, droppedPartitions, deletedHourlyRows } };
  } catch (error) {
    // The rollup itself committed; retention tries again tomorrow.
    return { kind: "failed", error };
  }
}
