/**
 * Rollups and retention against real Postgres (§7.3), and the Phase 9
 * acceptance criteria: 30 days of synthetic results roll up through the
 * scheduled tasks with percentiles equal to a direct computation over the
 * raw rows, and raw partitions older than 7 days are dropped.
 */
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { partitions, rollups, tasks, type Monitor } from "../../src/index.js";
import {
  createFixture,
  createHttpMonitor,
  createTestDatabase,
  type TestDatabase,
} from "../support/index.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const DAYS = 30;
const START = new Date("2026-11-01T00:00:00.000Z");
const END = new Date(START.getTime() + DAYS * DAY_MS);
const REGIONS = ["fra", "iad"] as const;
/** Checks every five minutes: 288 a day per monitor and region. */
const CHECKS_PER_DAY = 288;
const MAINTENANCE_DAY = new Date(START.getTime() + 9 * DAY_MS);
const MAINTENANCE_FROM = new Date(MAINTENANCE_DAY.getTime() + 2 * HOUR_MS);
const MAINTENANCE_TO = new Date(MAINTENANCE_DAY.getTime() + 4 * HOUR_MS);

/** The scheduled time at which `day` days after START is rolled up: 00:15 the next day. */
const dailyRunAfter = (day: number) => new Date(START.getTime() + (day + 1) * DAY_MS + 15 * 60_000);

interface Aggregate {
  readonly total: number;
  readonly successCount: number;
  readonly degradedCount: number;
  readonly failureCount: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly p99Ms: number | null;
  readonly minMs: number | null;
  readonly maxMs: number | null;
}

type Row = Aggregate & {
  readonly monitorId: string;
  readonly bucketMs: number;
  readonly region: string;
};

const AGGREGATE_COLUMNS = `
  total::int AS "total", success_count::int AS "successCount",
  degraded_count::int AS "degradedCount", failure_count::int AS "failureCount",
  p50_ms AS "p50Ms", p95_ms AS "p95Ms", p99_ms AS "p99Ms", min_ms AS "minMs", max_ms AS "maxMs"`;

const keyOf = (row: Row) => `${row.monitorId}/${row.bucketMs}/${row.region}`;

let database: TestDatabase;
let api: Monitor;
let web: Monitor;
/** Computed from raw rows before any are dropped; the rollups must match exactly. */
let expectedHourly: Map<string, Row>;
let expectedDaily: Map<string, Row>;

/** What the rollup must produce, computed independently: plain SQL over the raw table. */
async function directAggregate(unit: "hour" | "day"): Promise<Map<string, Row>> {
  const result = await database.pool.query<Row>(
    `SELECT monitor_id AS "monitorId",
            (extract(epoch FROM date_trunc($1, scheduled_for, 'UTC')) * 1000)::float8 AS "bucketMs",
            region,
            count(*)::int AS "total",
            count(*) FILTER (WHERE outcome = 'success')::int AS "successCount",
            count(*) FILTER (WHERE outcome = 'degraded')::int AS "degradedCount",
            count(*) FILTER (WHERE outcome = 'failure')::int AS "failureCount",
            percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) AS "p50Ms",
            percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS "p95Ms",
            percentile_cont(0.99) WITHIN GROUP (ORDER BY latency_ms) AS "p99Ms",
            min(latency_ms) AS "minMs", max(latency_ms) AS "maxMs"
     FROM check_results r
     WHERE NOT EXISTS (
       SELECT 1 FROM maintenance_windows w
       WHERE w.monitor_id = r.monitor_id AND r.scheduled_for >= w.starts_at AND r.scheduled_for < w.ends_at
     )
     GROUP BY 1, 2, 3`,
    [unit],
  );
  return new Map(result.rows.map((row) => [keyOf(row), row]));
}

async function rollupRows(
  table: "check_results_hourly" | "check_results_daily",
): Promise<Map<string, Row>> {
  const result = await database.pool.query<Row>(
    `SELECT monitor_id AS "monitorId", (extract(epoch FROM bucket) * 1000)::float8 AS "bucketMs",
            region, ${AGGREGATE_COLUMNS}
     FROM ${table}`,
  );
  return new Map(result.rows.map((row) => [keyOf(row), row]));
}

function expectSameAggregates(actual: Map<string, Row>, expected: Map<string, Row>): void {
  expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
  for (const [key, want] of expected) {
    const got = actual.get(key);
    expect(got, key).toBeDefined();
    if (got === undefined) continue;
    expect({ ...got, p50Ms: null, p95Ms: null, p99Ms: null }, key).toEqual({
      ...want,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
    });
    for (const field of ["p50Ms", "p95Ms", "p99Ms"] as const) {
      const value = got[field];
      const wanted = want[field];
      if (wanted === null) expect(value, `${key} ${field}`).toBeNull();
      else expect(value, `${key} ${field}`).toBeCloseTo(wanted, 9);
    }
  }
}

async function makeDue(name: string, at: Date): Promise<void> {
  await database.pool.query("UPDATE scheduled_tasks SET next_run_at = $2 WHERE name = $1", [
    name,
    at,
  ]);
}

beforeAll(async () => {
  database = await createTestDatabase();
  const owner = await createFixture(database, "owner@example.com");
  api = await createHttpMonitor(database, owner.project.id, { name: "API" }, START);
  web = await createHttpMonitor(database, owner.project.id, { name: "Web" }, START);

  await partitions.ensureCheckResultPartitions(database.db, START, DAYS);
  // Three percent failures (no latency), seven percent degraded, latency 50–499 ms.
  await database.pool.query(
    `INSERT INTO check_results (monitor_id, scheduled_for, executed_at, region, outcome, latency_ms, error_class)
     SELECT m.id, t, t + interval '1 second', g.region,
            CASE WHEN x < 0.03 THEN 'failure' WHEN x < 0.10 THEN 'degraded' ELSE 'success' END::check_outcome,
            CASE WHEN x < 0.03 THEN NULL ELSE 50 + floor(random() * 450)::int END,
            CASE WHEN x < 0.03 THEN 'timeout'::error_class END
     FROM unnest($1::uuid[]) AS m(id)
     CROSS JOIN unnest($2::text[]) AS g(region)
     CROSS JOIN generate_series($3::timestamptz, $4::timestamptz - interval '5 minutes', interval '5 minutes') AS t
     CROSS JOIN LATERAL (SELECT random() + 0 * extract(epoch FROM t) AS x) AS draw`,
    [[api.id, web.id], [...REGIONS], START, END],
  );
  await database.pool.query(
    `INSERT INTO maintenance_windows (monitor_id, title, starts_at, ends_at) VALUES ($1, 'Upgrade', $2, $3)`,
    [api.id, MAINTENANCE_FROM, MAINTENANCE_TO],
  );

  expectedHourly = await directAggregate("hour");
  expectedDaily = await directAggregate("day");
  // The migration made both tasks due at install time; this history is older.
  await makeDue(rollups.HOURLY_ROLLUP_TASK, START);
  await makeDue(rollups.DAILY_ROLLUP_TASK, START);
}, 120_000);

afterAll(async () => {
  await database.close();
});

describe("30 days through the scheduled tasks", () => {
  it("rolls every hour and day up with percentiles equal to raw, then drops raw past 7 days", async () => {
    for (let day = 0; day < DAYS; day += 1) {
      const now = dailyRunAfter(day);
      const hourly = await rollups.runHourlyRollup(database.db, now);
      const daily = await rollups.runDailyRollup(database.db, now);
      expect(hourly.kind, `hourly at ${now.toISOString()}`).toBe("ran");
      expect(daily.kind, `daily at ${now.toISOString()}`).toBe("ran");
    }

    expect(expectedDaily.size).toBe(DAYS * 2 * REGIONS.length);
    // Less the two hours the API spent in maintenance, in each region.
    expect(expectedHourly.size).toBe(DAYS * 24 * 2 * REGIONS.length - 2 * REGIONS.length);
    expectSameAggregates(await rollupRows("check_results_daily"), expectedDaily);
    expectSameAggregates(await rollupRows("check_results_hourly"), expectedHourly);

    // The last run, at 00:15 on Dec 1, keeps Nov 24 onwards.
    const days = (await partitions.listCheckResultPartitions(database.db)).map(
      (partition) => partition.day,
    );
    expect(days.filter((day) => day < "2026-12-01")).toEqual([
      "2026-11-24",
      "2026-11-25",
      "2026-11-26",
      "2026-11-27",
      "2026-11-28",
      "2026-11-29",
      "2026-11-30",
    ]);
  }, 120_000);

  it("leaves results inside a maintenance window out", async () => {
    const daily = await rollupRows("check_results_daily");
    const bucketMs = MAINTENANCE_DAY.getTime();
    // Two hours of five-minute checks: 24 fewer for the monitor under maintenance.
    expect(daily.get(`${api.id}/${bucketMs}/fra`)?.total).toBe(CHECKS_PER_DAY - 24);
    expect(daily.get(`${web.id}/${bucketMs}/fra`)?.total).toBe(CHECKS_PER_DAY);
    const hourly = await rollupRows("check_results_hourly");
    expect(hourly.has(`${api.id}/${MAINTENANCE_FROM.getTime()}/fra`)).toBe(false);
    expect(hourly.get(`${api.id}/${MAINTENANCE_TO.getTime()}/fra`)?.total).toBe(12);
  });

  it("records where each task got to and when it runs next", async () => {
    const hourly = await tasks.findScheduledTask(database.db, rollups.HOURLY_ROLLUP_TASK);
    const daily = await tasks.findScheduledTask(database.db, rollups.DAILY_ROLLUP_TASK);
    expect(hourly?.watermark).toEqual(END);
    expect(hourly?.nextRunAt).toEqual(new Date(END.getTime() + HOUR_MS + 10 * 60_000));
    expect(daily?.watermark).toEqual(END);
    expect(daily?.nextRunAt).toEqual(new Date(END.getTime() + DAY_MS + 15 * 60_000));
    expect(hourly?.lastError).toBeNull();
  });
});

describe("re-rolling", () => {
  it("is idempotent, and picks up a result that arrived late", async () => {
    const hour = new Date("2026-11-30T10:00:00.000Z");
    const key = `${web.id}/${hour.getTime()}/iad`;
    const before = (await rollupRows("check_results_hourly")).get(key);
    expect(before?.total).toBe(12);

    await rollups.rollUpHours(database.db, hour, new Date(hour.getTime() + HOUR_MS));
    expect((await rollupRows("check_results_hourly")).get(key)).toEqual(before);

    await database.pool.query(
      `INSERT INTO check_results (monitor_id, scheduled_for, executed_at, region, outcome, latency_ms)
       VALUES ($1, $2, $2, 'iad', 'success', 9999)`,
      [web.id, new Date(hour.getTime() + 150_000)],
    );
    await rollups.rollUpHours(database.db, hour, new Date(hour.getTime() + HOUR_MS));
    const after = (await rollupRows("check_results_hourly")).get(key);
    expect(after?.total).toBe(13);
    expect(after?.maxMs).toBe(9999);
  });

  it("refuses a range off unit edges", async () => {
    await expect(
      rollups.rollUpDays(database.db, new Date("2026-11-30T01:00:00.000Z"), END),
    ).rejects.toThrow(RangeError);
  });
});

describe("hourly retention", () => {
  it("deletes hourly rows older than 90 days and keeps daily rows", async () => {
    const now = new Date(END.getTime() + DAY_MS + 15 * 60_000);
    const old = new Date(now.getTime() - 91 * DAY_MS);
    const kept = new Date(now.getTime() - 89 * DAY_MS);
    for (const table of ["check_results_hourly", "check_results_daily"]) {
      await database.pool.query(
        `INSERT INTO ${table} (monitor_id, bucket, region, total, success_count, degraded_count, failure_count)
         VALUES ($1, date_trunc('hour', $2::timestamptz), 'fra', 1, 1, 0, 0),
                ($1, date_trunc('hour', $3::timestamptz), 'fra', 1, 1, 0, 0)`,
        [web.id, old, kept],
      );
    }

    const outcome = await rollups.runDailyRollup(database.db, now);

    expect(outcome.kind).toBe("ran");
    if (outcome.kind === "ran") expect(outcome.report.deletedHourlyRows).toBe(1);
    const hourly = await database.pool.query(
      "SELECT 1 FROM check_results_hourly WHERE monitor_id = $1 AND bucket < $2",
      [web.id, START],
    );
    expect(hourly.rowCount).toBe(1);
    const daily = await database.pool.query(
      "SELECT 1 FROM check_results_daily WHERE monitor_id = $1 AND bucket < $2",
      [web.id, START],
    );
    expect(daily.rowCount).toBe(2);
  });
});

describe("scheduled tasks", () => {
  it("runs a due task in exactly one of several concurrent callers", async () => {
    const now = new Date(END.getTime() + 2 * DAY_MS);
    await makeDue(rollups.HOURLY_ROLLUP_TASK, now);
    const outcomes = await Promise.all(
      Array.from({ length: 4 }, () => rollups.runHourlyRollup(database.db, now)),
    );
    expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual([
      "ran",
      "skipped",
      "skipped",
      "skipped",
    ]);
  });

  it("skips a task that is not due without running its work", async () => {
    const task = await tasks.findScheduledTask(database.db, rollups.DAILY_ROLLUP_TASK);
    const early = new Date((task?.nextRunAt.getTime() ?? 0) - 1);
    let ran = false;
    const outcome = await tasks.runScheduledTask(
      database.db,
      rollups.DAILY_ROLLUP_TASK,
      early,
      () => {
        ran = true;
        return Promise.resolve({ watermark: null, nextRunAt: early, report: null });
      },
    );
    expect(outcome.kind).toBe("skipped");
    expect(ran).toBe(false);
  });

  it("rolls a failed run back, records the error and retries later", async () => {
    const now = new Date(END.getTime() + 3 * DAY_MS);
    await makeDue(rollups.DAILY_ROLLUP_TASK, now);
    const before = await tasks.findScheduledTask(database.db, rollups.DAILY_ROLLUP_TASK);

    const outcome = await tasks.runScheduledTask(
      database.db,
      rollups.DAILY_ROLLUP_TASK,
      now,
      async (tx) => {
        await rollups.rollUpDays(tx, END, new Date(END.getTime() + DAY_MS));
        await tx.execute(sql`INSERT INTO check_results_daily (monitor_id) VALUES (NULL)`);
        return { watermark: now, nextRunAt: now, report: null };
      },
    );

    expect(outcome.kind).toBe("failed");
    const after = await tasks.findScheduledTask(database.db, rollups.DAILY_ROLLUP_TASK);
    expect(after?.watermark).toEqual(before?.watermark);
    expect(after?.lastError).toMatch(/null value/);
    expect(after?.nextRunAt).toEqual(new Date(now.getTime() + tasks.TASK_RETRY_DELAY_MS));
  });
});

describe("next run times", () => {
  it("lands on :10 past the hour and 00:15 UTC", () => {
    expect(rollups.nextHourlyRun(new Date("2026-12-01T05:09:59.000Z"))).toEqual(
      new Date("2026-12-01T05:10:00.000Z"),
    );
    expect(rollups.nextHourlyRun(new Date("2026-12-01T05:10:00.000Z"))).toEqual(
      new Date("2026-12-01T06:10:00.000Z"),
    );
    expect(rollups.nextDailyRun(new Date("2026-12-01T00:14:00.000Z"))).toEqual(
      new Date("2026-12-01T00:15:00.000Z"),
    );
    expect(rollups.nextDailyRun(new Date("2026-12-01T00:15:00.000Z"))).toEqual(
      new Date("2026-12-02T00:15:00.000Z"),
    );
  });
});
