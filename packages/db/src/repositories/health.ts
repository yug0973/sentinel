/**
 * Whether the probe pipeline is still producing results, for the external
 * outer check (§11.3). /ready proves each process can reach Postgres and
 * Redis; this proves dispatcher and workers are actually running checks.
 */
import { sql } from "drizzle-orm";
import type { Executor } from "../client.js";

export interface PipelineActivity {
  /** Monitors that are enabled and not paused. */
  readonly activeMonitors: number;
  /** The shortest interval among them, in seconds; null with none. */
  readonly shortestIntervalSeconds: number | null;
  /** When the most recent check finished, within the last day; null with none. */
  readonly lastResultAt: Date | null;
}

export async function pipelineActivity(db: Executor, now: Date): Promise<PipelineActivity> {
  const result = await db.execute<{
    activeMonitors: number;
    shortestIntervalSeconds: number | null;
    lastResultMs: number | null;
  }>(sql`
    WITH active AS (
      SELECT interval_seconds FROM monitors
      WHERE enabled
        AND current_status <> 'PAUSED'
        AND (paused_until IS NULL OR paused_until <= ${now}::timestamptz)
    )
    SELECT (SELECT count(*)::int FROM active) AS "activeMonitors",
           (SELECT min(interval_seconds) FROM active) AS "shortestIntervalSeconds",
           (SELECT (extract(epoch FROM max(executed_at)) * 1000)::float8
            FROM check_results
            WHERE scheduled_for >= ${now}::timestamptz - interval '1 day') AS "lastResultMs"
  `);
  const row = result.rows[0];
  const lastResultMs = row?.lastResultMs ?? null;
  return {
    activeMonitors: row?.activeMonitors ?? 0,
    shortestIntervalSeconds: row?.shortestIntervalSeconds ?? null,
    lastResultAt: lastResultMs === null ? null : new Date(lastResultMs),
  };
}
