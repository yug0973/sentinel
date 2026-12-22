/**
 * The scheduler's guarantees (§3.1, §11.4), against real Postgres and Redis.
 */
import { randomUUID } from "node:crypto";
import {
  checkResults,
  createDatabase,
  firstRunAt,
  jitterOffsetMs,
  type Database,
} from "@sentinel/db";
import {
  createFixture,
  createHttpMonitor,
  createTestDatabase,
  type TestDatabase,
} from "@sentinel/db/testing";
import { createLogger, createMetrics, type SentinelMetrics } from "@sentinel/observability";
import {
  notificationEventSchema,
  probeJobSchema,
  StreamProducer,
  type NotificationEvent,
  type ProbeJob,
} from "@sentinel/queue";
import { uniqueStreamNames } from "@sentinel/queue/testing";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { Dispatcher } from "../../src/dispatcher.js";

const logger = createLogger({ service: "dispatcher", level: "silent" });

let database: TestDatabase;
let redis: Redis;
let projectId: string;

beforeAll(async () => {
  database = await createTestDatabase();
  redis = new Redis(inject("redisUrl"), { maxRetriesPerRequest: 1 });
});
afterAll(async () => {
  await redis.quit();
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
  projectId = (await createFixture(database)).project.id;
});

function newDispatcher(
  db: Database,
  stream: string,
  overrides: {
    batchSize?: number;
    tickMs?: number;
    metrics?: SentinelMetrics;
    notificationStream?: string;
  } = {},
): Dispatcher {
  return new Dispatcher({
    db: db.db,
    producer: new StreamProducer(redis, stream, probeJobSchema),
    notifications: new StreamProducer(
      redis,
      overrides.notificationStream ?? uniqueStreamNames("notifications").stream,
      notificationEventSchema,
    ),
    metrics: overrides.metrics ?? createMetrics({ service: "dispatcher", collectDefaults: false }),
    logger,
    batchSize: overrides.batchSize ?? 200,
    tickMs: overrides.tickMs ?? 1_000,
  });
}

/** Inserts `count` http monitors in one statement, each due `secondsAgo` before now(). */
async function seedDueMonitors(count: number, secondsAgo: number, intervalSeconds = 60) {
  await database.pool.query(
    `INSERT INTO monitors (project_id, name, type, target, interval_seconds, next_run_at, jitter_offset_ms)
     SELECT $1, 'monitor ' || g, 'http', 'https://example.com/', $3,
            date_trunc('milliseconds', now()) - make_interval(secs => $2), 0
     FROM generate_series(1, $4) AS g`,
    [projectId, secondsAgo, intervalSeconds, count],
  );
}

async function readJobs(stream: string): Promise<ProbeJob[]> {
  const entries = (await redis.call("xrange", stream, "-", "+")) as [string, string[]][];
  return entries.map(([, fields]) => probeJobSchema.parse(JSON.parse(fields[1] ?? "")));
}

async function drain(dispatcher: Dispatcher): Promise<number> {
  let total = 0;
  for (;;) {
    const report = await dispatcher.tick();
    total += report.claimed;
    if (report.claimed === 0) return total;
  }
}

describe("no double dispatch (§11.4 test 1)", () => {
  it("5 concurrent dispatchers enqueue exactly one job per due monitor, 50 times in a row", async () => {
    const instances = Array.from({ length: 5 }, () =>
      createDatabase({ url: database.url, maxConnections: 2 }),
    );
    try {
      for (let iteration = 0; iteration < 50; iteration += 1) {
        await database.pool.query("DELETE FROM monitors");
        await seedDueMonitors(100, 1);
        const stream = uniqueStreamNames("no-double").stream;
        // Small batches force many interleaved claims across the five instances.
        const dispatchers = instances.map((instance) =>
          newDispatcher(instance, stream, { batchSize: 7 }),
        );

        const claimed = await Promise.all(dispatchers.map(drain));

        const jobs = await readJobs(stream);
        const context = `iteration ${iteration}, per-instance claims ${claimed.join("/")}`;
        expect(jobs, context).toHaveLength(100);
        expect(new Set(jobs.map((job) => job.runId)).size, context).toBe(100);
        expect(new Set(jobs.map((job) => job.monitorId)).size, context).toBe(100);
        expect(
          claimed.reduce((sum, count) => sum + count, 0),
          context,
        ).toBe(100);
        await redis.del(stream);
      }
    } finally {
      await Promise.all(instances.map((instance) => instance.close()));
    }
  });
});

describe("catch-up clamp (§3.1 no backlog storm)", () => {
  it("dispatches one run per monitor after a 10-minute outage, then nothing until the next interval", async () => {
    await seedDueMonitors(40, 600, 30);
    const stream = uniqueStreamNames("clamp").stream;
    const metrics = createMetrics({ service: "dispatcher", collectDefaults: false });
    const dispatcher = newDispatcher(database, stream, { metrics });

    const first = await dispatcher.tick();
    const second = await dispatcher.tick();

    expect(first).toMatchObject({ claimed: 40, enqueued: 40, clamped: 40 });
    expect(second.claimed).toBe(0);
    expect(await readJobs(stream)).toHaveLength(40);

    // Lag reports the true lateness of the abandoned run (≈ 600 s), not zero.
    const lag = await metrics.dispatchLag.get();
    const sum = lag.values.find(
      (value) => value.metricName === "sentinel_dispatch_lag_seconds_sum",
    );
    expect((sum?.value ?? 0) / 40).toBeGreaterThanOrEqual(600);

    const { rows } = await database.pool.query<{ min: Date; max: Date; now: Date }>(
      "SELECT min(next_run_at), max(next_run_at), now() FROM monitors",
    );
    const [range] = rows;
    expect(range?.min.getTime()).toBeGreaterThan(Date.now() + 25_000);
    expect(range?.max.getTime()).toBeLessThanOrEqual(Date.now() + 31_000);
  });
});

describe("job contents", () => {
  it("enqueues one valid job per region with the deterministic run id", async () => {
    await database.pool.query(
      `INSERT INTO monitors (project_id, name, type, target, interval_seconds, next_run_at,
                             jitter_offset_ms, regions, keyword, keyword_match)
       VALUES ($1, 'kw', 'keyword', 'https://example.com/', 60,
               date_trunc('milliseconds', now()) - interval '1 second', 0,
               '{default,eu}', 'Example', 'contains')`,
      [projectId],
    );
    const stream = uniqueStreamNames("regions").stream;
    expect(await newDispatcher(database, stream).tick()).toMatchObject({
      claimed: 1,
      enqueued: 2,
    });

    const jobs = await readJobs(stream);
    expect(jobs.map((job) => job.region)).toEqual(["default", "eu"]);
    const [first, second] = jobs;
    expect(first?.runId).toBe(second?.runId);
    expect(first?.runId).toBe(`${first?.monitorId}:${Date.parse(first?.scheduledFor ?? "")}`);
    expect(first?.monitor).toMatchObject({
      type: "keyword",
      keyword: "Example",
      keywordMatch: "contains",
    });
  });

  it("rolls the claim back when the enqueue fails, so the run is retried", async () => {
    await seedDueMonitors(3, 1);
    const broken = new Redis(inject("redisUrl"), { maxRetriesPerRequest: 0, lazyConnect: true });
    broken.disconnect();
    const failing = new Dispatcher({
      db: database.db,
      producer: new StreamProducer(broken, uniqueStreamNames("rollback").stream, probeJobSchema),
      notifications: new StreamProducer(
        broken,
        uniqueStreamNames("rollback-n").stream,
        notificationEventSchema,
      ),
      metrics: createMetrics({ service: "dispatcher", collectDefaults: false }),
      logger,
      batchSize: 200,
      tickMs: 1_000,
    });

    await expect(failing.tick()).rejects.toThrow();

    const stream = uniqueStreamNames("rollback-ok").stream;
    expect((await newDispatcher(database, stream).tick()).claimed).toBe(3);
  });
});

describe("outbox relay", () => {
  async function readEvents(stream: string): Promise<NotificationEvent[]> {
    const entries = (await redis.call("xrange", stream, "-", "+")) as [string, string[]][];
    return entries.map(([, fields]) => notificationEventSchema.parse(JSON.parse(fields[1] ?? "")));
  }

  it("republishes orphaned incident events once and leaves fresh ones to their worker", async () => {
    const monitor = await createHttpMonitor(database, projectId);
    const now = Date.now();
    let opened: string[] = [];
    for (const n of [0, 1, 2]) {
      const recorded = await checkResults.recordCheckResult(database.db, {
        monitorId: monitor.id,
        scheduledFor: new Date(now - (3 - n) * 60_000),
        executedAt: new Date(now - (3 - n) * 60_000 + 100),
        region: "default",
        outcome: "failure",
        errorClass: "timeout",
        errorMessage: "no response",
      });
      if (recorded.ok) opened = recorded.value.events.map((event) => String(event.id));
    }
    expect(opened).toHaveLength(1);

    const notificationStream = uniqueStreamNames("relay").stream;
    const dispatcher = newDispatcher(database, uniqueStreamNames("relay-jobs").stream, {
      notificationStream,
    });

    // Fresh: the worker that wrote it is expected to publish it.
    expect(await dispatcher.relayOutbox()).toBe(0);

    // Orphaned: the worker crashed between commit and publish.
    await database.pool.query(
      "UPDATE incident_events SET created_at = now() - interval '1 minute'",
    );
    expect((await dispatcher.tick()).relayed).toBe(1);
    expect(await dispatcher.relayOutbox()).toBe(0);

    const events = await readEvents(notificationStream);
    expect(events).toEqual([
      expect.objectContaining({ eventId: opened[0], monitorId: monitor.id, eventType: "opened" }),
    ]);
  });
});

describe("dispatch lag SLI (§11.3)", () => {
  it("stays under 2 seconds for 500 jittered monitors on a 30-second interval", async () => {
    const now = new Date();
    const values: unknown[] = [];
    const placeholders: string[] = [];
    for (let index = 0; index < 500; index += 1) {
      const id = randomUUID();
      const jitter = jitterOffsetMs(id, 30);
      values.push(id, jitter, firstRunAt(jitter, 30, now));
      const base = index * 3;
      placeholders.push(
        `($${base + 1}::uuid, $1501::uuid, 'm', 'http', 'https://example.com/', 30, $${base + 2}::int, $${base + 3}::timestamptz)`,
      );
    }
    await database.pool.query(
      `INSERT INTO monitors (id, project_id, name, type, target, interval_seconds, jitter_offset_ms, next_run_at)
       VALUES ${placeholders.join(", ")}`,
      [...values, projectId],
    );

    const stream = uniqueStreamNames("lag").stream;
    const metrics = createMetrics({ service: "dispatcher", collectDefaults: false });
    const dispatcher = newDispatcher(database, stream, { metrics, tickMs: 1_000 });
    await dispatcher.start();
    await new Promise((resolve) => setTimeout(resolve, 31_000));
    await dispatcher.stop();

    const lag = await metrics.dispatchLag.get();
    const bucket = (le: string) =>
      lag.values.find(
        (value) =>
          value.metricName === "sentinel_dispatch_lag_seconds_bucket" &&
          String(value.labels["le"]) === le,
      )?.value ?? 0;
    const total = bucket("+Inf");
    // Every monitor fires once in a 31-second window (a few may fire twice).
    expect(total).toBeGreaterThanOrEqual(500);
    expect(bucket("2")).toBe(total);
    expect(await redis.call("xlen", stream)).toBe(total);
  }, 60_000);
});

describe("rollups (§7.3)", () => {
  it("runs due rollup tasks beside the dispatch loop", async () => {
    const monitor = await createHttpMonitor(database, projectId, {}, new Date());
    // Two hours ago, so the hour is complete and past the rollup's grace.
    await database.pool.query(
      `INSERT INTO check_results (monitor_id, scheduled_for, executed_at, region, outcome, latency_ms)
       VALUES ($1, date_trunc('hour', now()) - interval '2 hours' + interval '1 minute', now(), 'default', 'success', 80)`,
      [monitor.id],
    );
    await database.pool.query(
      "UPDATE scheduled_tasks SET next_run_at = now() - interval '1 minute', watermark = NULL, last_completed_at = NULL",
    );

    const dispatcher = newDispatcher(database, uniqueStreamNames("probe-jobs").stream);
    await dispatcher.start();
    const deadline = Date.now() + 15_000;
    let completed = 0;
    while (completed < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const result = await database.pool.query<{ done: number }>(
        "SELECT count(*)::int AS done FROM scheduled_tasks WHERE last_completed_at IS NOT NULL",
      );
      completed = result.rows[0]?.done ?? 0;
    }
    await dispatcher.stop();

    expect(completed).toBe(2);
    const hourly = await database.pool.query<{ total: number; p50: number }>(
      "SELECT total, p50_ms AS p50 FROM check_results_hourly WHERE monitor_id = $1",
      [monitor.id],
    );
    expect(hourly.rows).toEqual([{ total: 1, p50: 80 }]);
  });
});
