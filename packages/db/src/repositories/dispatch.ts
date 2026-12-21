/**
 * The scheduler's database half (§3.3). Raw SQL on purpose: the locking and
 * clamping logic is the design, and it should read as SQL in review.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { HTTP_METHODS, KEYWORD_MATCHES, MONITOR_TYPES } from "@sentinel/core";
import type { Executor } from "../client.js";

/** §3.3: a monitor more than this many intervals behind abandons its backlog. */
export const CATCH_UP_CLAMP_INTERVALS = 3;

const timestamp = z.union([z.date(), z.string()]).transform((value) => new Date(value));

/** One claimed run, as returned by the claim statement. Parsed: the row shape is a boundary too. */
const claimedRunSchema = z.object({
  id: z.uuid(),
  interval_seconds: z.number().int(),
  scheduled_for: timestamp,
  due_at: timestamp,
  claimed_at: timestamp,
  type: z.enum(MONITOR_TYPES),
  target: z.string(),
  method: z.enum(HTTP_METHODS),
  headers: z.record(z.string(), z.string()),
  body: z.string().nullable(),
  expected_status_codes: z.array(z.number().int()),
  keyword: z.string().nullable(),
  keyword_match: z.enum(KEYWORD_MATCHES).nullable(),
  timeout_ms: z.number().int(),
  follow_redirects: z.boolean(),
  verify_tls: z.boolean(),
  ssl_warn_days: z.number().int(),
  regions: z.array(z.string()),
});

const claimedRunTransform = claimedRunSchema.transform((row) => ({
  monitorId: row.id,
  intervalSeconds: row.interval_seconds,
  /** The run's logical time (§3.3); now() when the catch-up clamp fired. */
  scheduledFor: row.scheduled_for,
  /** When the run was originally due; claimedAt − dueAt is the dispatch lag. */
  dueAt: row.due_at,
  /** The database's clock at claim time; avoids app/database clock skew in lag. */
  claimedAt: row.claimed_at,
  clamped: row.scheduled_for.getTime() !== row.due_at.getTime(),
  regions: row.regions,
  monitor: {
    type: row.type,
    target: row.target,
    method: row.method,
    headers: row.headers,
    body: row.body,
    expectedStatusCodes: row.expected_status_codes,
    keyword: row.keyword,
    keywordMatch: row.keyword_match,
    timeoutMs: row.timeout_ms,
    followRedirects: row.follow_redirects,
    verifyTls: row.verify_tls,
    sslWarnDays: row.ssl_warn_days,
  },
}));

export type ClaimedRun = z.output<typeof claimedRunTransform>;

/**
 * Atomically claims up to `batchSize` due monitors and advances each one's
 * next_run_at (§3.3):
 *
 *  - FOR UPDATE SKIP LOCKED: concurrent dispatchers take disjoint rows; this
 *    is the entire mutual-exclusion mechanism.
 *  - next_run_at advances from the scheduled time, not now(): no drift.
 *  - Catch-up clamp: more than 3 intervals behind → resume from now() and
 *    dispatch a single run, not the stale backlog.
 *
 * Must run in the same transaction as the enqueue, so a failed enqueue rolls
 * the claim back and the run is retried on the next tick.
 */
export async function claimDueRuns(db: Executor, batchSize: number): Promise<ClaimedRun[]> {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError(`batchSize must be a positive integer, got ${batchSize}`);
  }
  const result = await db.execute(sql`
    WITH due AS (
      SELECT id, next_run_at AS due_at
      FROM monitors
      WHERE enabled = true
        AND paused_until IS NULL
        AND next_run_at <= now()
      ORDER BY next_run_at
      FOR UPDATE SKIP LOCKED
      LIMIT ${batchSize}
    )
    UPDATE monitors m
    SET
      next_run_at = CASE
        WHEN due.due_at < now() - make_interval(secs => m.interval_seconds * ${CATCH_UP_CLAMP_INTERVALS})
          THEN date_trunc('milliseconds', now()) + make_interval(secs => m.interval_seconds)
        ELSE due.due_at + make_interval(secs => m.interval_seconds)
      END,
      last_dispatched_at = now()
    FROM due
    WHERE m.id = due.id
    RETURNING
      m.id,
      m.interval_seconds,
      CASE
        WHEN due.due_at < now() - make_interval(secs => m.interval_seconds * ${CATCH_UP_CLAMP_INTERVALS})
          THEN date_trunc('milliseconds', now())
        ELSE due.due_at
      END AS scheduled_for,
      due.due_at,
      now() AS claimed_at,
      m.type, m.target, m.method, m.headers, m.body,
      m.expected_status_codes, m.keyword, m.keyword_match,
      m.timeout_ms, m.follow_redirects, m.verify_tls, m.ssl_warn_days, m.regions
  `);
  return result.rows.map((row) => claimedRunTransform.parse(row));
}

/**
 * Ends pauses whose time has come: status UP, counters zeroed, and the next
 * run placed at the monitor's own jitter phase after now(), so many pauses
 * ending together do not burst. Returns the resumed monitor ids.
 */
export async function resumeExpiredPauses(db: Executor): Promise<string[]> {
  const result = await db.execute(sql`
    WITH expired AS (
      SELECT id
      FROM monitors
      WHERE paused_until IS NOT NULL AND paused_until <= now()
      FOR UPDATE SKIP LOCKED
    ),
    phase AS (
      SELECT
        m.id,
        floor(extract(epoch FROM now()) * 1000 / (m.interval_seconds * 1000))
          * (m.interval_seconds * 1000) + m.jitter_offset_ms AS candidate_ms,
        m.interval_seconds * 1000 AS interval_ms
      FROM monitors m JOIN expired USING (id)
    )
    UPDATE monitors m
    SET
      paused_until = NULL,
      current_status = 'UP',
      consecutive_failures = 0,
      consecutive_successes = 0,
      consecutive_slow = 0,
      consecutive_healthy = 0,
      next_run_at = to_timestamp((
        CASE WHEN phase.candidate_ms > extract(epoch FROM now()) * 1000
          THEN phase.candidate_ms
          ELSE phase.candidate_ms + phase.interval_ms
        END
      ) / 1000.0)
    FROM phase
    WHERE m.id = phase.id
    RETURNING m.id
  `);
  return result.rows.map((row) => z.object({ id: z.uuid() }).parse(row).id);
}
