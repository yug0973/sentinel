/**
 * The worker against real Postgres, Redis and the controllable probe target,
 * including §11.4 test 2: crash-safe redelivery.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Monitor } from "@sentinel/db";
import {
  createFixture,
  createHttpMonitor,
  createTestDatabase,
  type TestDatabase,
} from "@sentinel/db/testing";
import { createLogger, createMetrics, type SentinelMetrics } from "@sentinel/observability";
import { createProbeEnvironment } from "@sentinel/probe";
import { createProbeTarget, type ProbeTarget } from "@sentinel/probe-target";
import {
  notificationEventSchema,
  probeJobSchema,
  runIdFor,
  StreamProducer,
  type ProbeJob,
  type StreamNames,
} from "@sentinel/queue";
import { uniqueStreamNames } from "@sentinel/queue/testing";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { Worker } from "../../src/worker.js";

const logger = createLogger({ service: "worker", level: "silent" });

let database: TestDatabase;
let redis: Redis;
let target: ProbeTarget;
let targetPort: number;
let projectId: string;
const workers: Worker[] = [];
const children: ChildProcess[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  redis = new Redis(inject("redisUrl"), { maxRetriesPerRequest: 1 });
  target = createProbeTarget();
  targetPort = await target.listen(0, "127.0.0.1");
});
afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  await target.close();
  await redis.quit();
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
  projectId = (await createFixture(database)).project.id;
  await fetch(`http://127.0.0.1:${targetPort}/__control/reset`, { method: "POST" });
});
afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.stop()));
});

async function setTarget(behaviour: Record<string, unknown>): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${targetPort}/__control`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(behaviour),
  });
  expect(response.ok).toBe(true);
}

function startWorker(
  names: StreamNames,
  overrides: Partial<{
    visibilityTimeoutMs: number;
    reapIntervalMs: number;
    metrics: SentinelMetrics;
    notificationStream: string;
  }> = {},
): Promise<Worker> {
  const worker = new Worker({
    db: database.db,
    redis,
    environment: createProbeEnvironment({ allowCidrs: ["127.0.0.1/32"] }),
    metrics: overrides.metrics ?? createMetrics({ service: "worker", collectDefaults: false }),
    logger,
    consumerId: `worker-${workers.length}`,
    concurrency: 4,
    visibilityTimeoutMs: overrides.visibilityTimeoutMs ?? 60_000,
    maxDeliveries: 5,
    reapIntervalMs: overrides.reapIntervalMs ?? 60_000,
    blockMs: 200,
    names,
    notificationStream: overrides.notificationStream ?? `${names.stream}-notifications`,
  });
  workers.push(worker);
  return worker.start().then(() => worker);
}

function jobFor(monitor: Monitor, overrides: Partial<ProbeJob["monitor"]> = {}): ProbeJob {
  const scheduledFor = new Date(Math.floor(Date.now() / 1000) * 1000);
  return {
    runId: runIdFor(monitor.id, scheduledFor),
    monitorId: monitor.id,
    scheduledFor: scheduledFor.toISOString(),
    region: "default",
    dispatchedAt: new Date().toISOString(),
    monitor: {
      type: monitor.type,
      target: monitor.target,
      method: monitor.method as ProbeJob["monitor"]["method"],
      headers: monitor.headers,
      body: monitor.body,
      expectedStatusCodes: monitor.expectedStatusCodes,
      keyword: monitor.keyword,
      keywordMatch: monitor.keywordMatch,
      timeoutMs: monitor.timeoutMs,
      followRedirects: monitor.followRedirects,
      verifyTls: monitor.verifyTls,
      sslWarnDays: monitor.sslWarnDays,
      ...overrides,
    },
  };
}

/** Entries in the stream not yet delivered to the group (XINFO GROUPS "lag", Redis 7). */
async function groupLag(names: StreamNames): Promise<number> {
  const groups = (await redis.call("xinfo", "GROUPS", names.stream)) as unknown[][];
  for (const group of groups) {
    const fields = new Map<unknown, unknown>();
    for (let index = 0; index < group.length; index += 2)
      fields.set(group[index], group[index + 1]);
    if (fields.get("name") === names.group) return Number(fields.get("lag"));
  }
  throw new Error(`group ${names.group} not found`);
}

async function enqueue(names: StreamNames, ...jobs: ProbeJob[]): Promise<void> {
  await new StreamProducer(redis, names.stream, probeJobSchema).addMany(jobs);
}

interface ResultRow {
  outcome: string;
  status_code: number | null;
  latency_ms: number | null;
  error_class: string | null;
  error_message: string | null;
  body_hash: string | null;
  scheduled_for: Date;
}

async function results(monitorId: string): Promise<ResultRow[]> {
  const { rows } = await database.pool.query<ResultRow>(
    "SELECT * FROM check_results WHERE monitor_id = $1 ORDER BY executed_at",
    [monitorId],
  );
  return rows;
}

const targetMonitor = (overrides: Parameters<typeof createHttpMonitor>[2] = {}) =>
  createHttpMonitor(database, projectId, {
    target: `http://127.0.0.1:${targetPort}/`,
    ...overrides,
  });

describe("probe worker", () => {
  it("probes, records the result, stamps last_checked_at and acks", async () => {
    const names = uniqueStreamNames("ok");
    const metrics = createMetrics({ service: "worker", collectDefaults: false });
    const monitor = await targetMonitor();
    const worker = await startWorker(names, { metrics });
    const job = jobFor(monitor);
    await enqueue(names, job);

    await expect.poll(() => results(monitor.id), { timeout: 10_000 }).toHaveLength(1);
    const [row] = await results(monitor.id);
    expect(row).toMatchObject({
      outcome: "success",
      status_code: 200,
      error_class: null,
      scheduled_for: new Date(job.scheduledFor),
    });
    expect(row?.latency_ms).toBeGreaterThanOrEqual(0);
    expect(row?.body_hash).toMatch(/^[0-9a-f]{64}$/);
    await expect.poll(() => worker.consumer.pending()).toBe(0);

    const { rows } = await database.pool.query<{ last_checked_at: Date | null }>(
      "SELECT last_checked_at FROM monitors WHERE id = $1",
      [monitor.id],
    );
    expect(rows[0]?.last_checked_at).toBeInstanceOf(Date);

    await worker.refreshGauges();
    const pending = await metrics.queuePending.get();
    expect(pending.values[0]?.value).toBe(0);
    expect((await metrics.probeTotal.get()).values).toEqual([
      expect.objectContaining({
        labels: { outcome: "success", error_class: "none" },
        value: 1,
      }) as unknown,
    ]);
  });

  it("records a failure outcome with its error class", async () => {
    const names = uniqueStreamNames("fail");
    await setTarget({ status: 500 });
    const monitor = await targetMonitor();
    await startWorker(names);
    await enqueue(names, jobFor(monitor));

    await expect.poll(() => results(monitor.id), { timeout: 10_000 }).toHaveLength(1);
    expect((await results(monitor.id))[0]).toMatchObject({
      outcome: "failure",
      status_code: 500,
      error_class: "unexpected_status",
    });
  });

  it("records ssrf_blocked for a monitor aimed at a private address", async () => {
    const names = uniqueStreamNames("ssrf");
    const monitor = await targetMonitor({ target: "http://169.254.169.254/latest/meta-data/" });
    await startWorker(names);
    await enqueue(names, jobFor(monitor));

    await expect.poll(() => results(monitor.id), { timeout: 10_000 }).toHaveLength(1);
    expect((await results(monitor.id))[0]).toMatchObject({
      outcome: "failure",
      error_class: "ssrf_blocked",
    });
  });

  it("writes exactly one row for a duplicated job (§3.5)", async () => {
    const names = uniqueStreamNames("dup");
    const monitor = await targetMonitor();
    const worker = await startWorker(names);
    const job = jobFor(monitor);
    await enqueue(names, job, job, job);

    // Wait until the group has read all three entries and acknowledged them.
    await expect
      .poll(
        async () => ({ lag: await groupLag(names), pending: await worker.consumer.pending() }),
        {
          timeout: 10_000,
        },
      )
      .toEqual({ lag: 0, pending: 0 });
    expect(await results(monitor.id)).toHaveLength(1);
  });

  it("records an invalid definition as a visible failure instead of dropping it", async () => {
    const names = uniqueStreamNames("invalid");
    const monitor = await targetMonitor();
    await startWorker(names);
    await enqueue(names, jobFor(monitor, { type: "tcp", target: "no-port.example" }));

    await expect.poll(() => results(monitor.id), { timeout: 10_000 }).toHaveLength(1);
    const [row] = await results(monitor.id);
    expect(row?.error_class).toBe("unknown");
    expect(row?.error_message).toContain("invalid monitor definition");
  });

  it("acks and drops a job whose monitor was deleted after dispatch", async () => {
    const names = uniqueStreamNames("deleted");
    const monitor = await targetMonitor();
    const job = jobFor(monitor);
    await database.pool.query("DELETE FROM monitors WHERE id = $1", [monitor.id]);
    const worker = await startWorker(names);
    await enqueue(names, job);

    await expect.poll(() => worker.consumer.depth()).toBe(1);
    await expect.poll(() => worker.consumer.pending(), { timeout: 10_000 }).toBe(0);
    expect(await worker.consumer.deadLetterDepth()).toBe(0);
  });

  it("leaves an in-flight job pending, unrecorded, when stopped mid-probe", async () => {
    const names = uniqueStreamNames("stop");
    await setTarget({ mode: "hang" });
    const monitor = await targetMonitor({ timeoutMs: 30_000 });
    const worker = await startWorker(names);
    await enqueue(names, jobFor(monitor));

    await expect.poll(() => worker.consumer.pending(), { timeout: 10_000 }).toBe(1);
    await worker.stop();
    workers.splice(workers.indexOf(worker), 1);

    expect(await worker.consumer.pending()).toBe(1);
    expect(await results(monitor.id)).toHaveLength(0);
  });
});

describe("crash-safe redelivery (§11.4 test 2)", () => {
  it("reclaims a job from a killed worker and records it exactly once", async () => {
    const names = uniqueStreamNames("crash");
    await setTarget({ mode: "hang" });
    const monitor = await targetMonitor({ timeoutMs: 30_000 });
    const job = jobFor(monitor);
    // The group must exist before the doomed worker reads, as in production.
    await redis.call("xgroup", "CREATE", names.stream, names.group, "0", "MKSTREAM");
    await enqueue(names, job);

    // 1. A real worker process takes the job and hangs on the probe.
    const fixture = fileURLToPath(new URL("../fixtures/doomed-worker.ts", import.meta.url));
    const doomed = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--conditions=@sentinel/source",
        fixture,
        JSON.stringify({
          databaseUrl: database.url,
          redisUrl: inject("redisUrl"),
          names,
          consumerId: "doomed",
        }),
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    children.push(doomed);
    await expect
      .poll(
        async () => {
          const pending = (await redis.call(
            "xpending",
            names.stream,
            names.group,
            "-",
            "+",
            "10",
          )) as [string, string, number, number][];
          return pending.map(([, consumer]) => consumer);
        },
        { timeout: 30_000, interval: 200 },
      )
      .toEqual(["doomed"]);

    // 2. Kill it before it can XACK.
    const exited = new Promise((resolve) => doomed.once("exit", resolve));
    doomed.kill("SIGKILL");
    await exited;
    expect(await results(monitor.id)).toHaveLength(0);

    // 3. A second worker's reaper claims the job within the visibility timeout.
    await setTarget({ mode: "respond", status: 200 });
    const visibilityTimeoutMs = 1_500;
    const started = Date.now();
    const survivor = await startWorker(names, { visibilityTimeoutMs, reapIntervalMs: 250 });

    await expect.poll(() => results(monitor.id), { timeout: 15_000 }).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(visibilityTimeoutMs + 5_000);
    await expect.poll(() => survivor.consumer.pending()).toBe(0);

    // 4. Exactly one row for (monitor_id, scheduled_for): at-least-once made safe.
    const { rows } = await database.pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM check_results WHERE monitor_id = $1 AND scheduled_for = $2",
      [monitor.id, new Date(job.scheduledFor)],
    );
    expect(rows[0]?.count).toBe(1);
    expect((await results(monitor.id))[0]?.outcome).toBe("success");
  }, 90_000);
});

describe("incident state machine through the worker (§5)", () => {
  /** A job for the run `n` intervals before the current second, in schedule order. */
  function jobAt(monitor: Monitor, n: number): ProbeJob {
    const job = jobFor(monitor);
    const scheduledFor = new Date(Date.parse(job.scheduledFor) - (10 - n) * 60_000);
    return {
      ...job,
      scheduledFor: scheduledFor.toISOString(),
      runId: runIdFor(monitor.id, scheduledFor),
    };
  }

  async function notificationsOn(
    stream: string,
  ): Promise<{ eventType: string; incidentId: string }[]> {
    const entries = (await redis.call("xrange", stream, "-", "+")) as [string, string[]][];
    return entries.map(([, fields]) => {
      const parsed = notificationEventSchema.parse(JSON.parse(fields[1] ?? ""));
      return { eventType: parsed.eventType, incidentId: parsed.incidentId };
    });
  }

  /** Runs jobs one at a time, each fully processed before the next is enqueued. */
  async function runInOrder(
    worker: Worker,
    names: StreamNames,
    jobs: ProbeJob[],
    monitorId: string,
  ) {
    for (const job of jobs) {
      const before = (await results(monitorId)).length;
      await enqueue(names, job);
      await expect.poll(() => results(monitorId), { timeout: 10_000 }).toHaveLength(before + 1);
      await expect.poll(() => worker.consumer.pending()).toBe(0);
    }
  }

  it("no false alarms: failure, success, failure, success enqueues zero notifications (§11.4 test 3)", async () => {
    const names = uniqueStreamNames("no-false-alarm");
    const notificationStream = `${names.stream}-notifications`;
    const monitor = await targetMonitor({ failureThreshold: 3 });
    const worker = await startWorker(names, { notificationStream });

    for (const [n, status] of [500, 200, 500, 200].entries()) {
      await setTarget({ status });
      await runInOrder(worker, names, [jobAt(monitor, n)], monitor.id);
    }

    expect((await results(monitor.id)).map((row) => row.outcome)).toEqual([
      "failure",
      "success",
      "failure",
      "success",
    ]);
    const { rows } = await database.pool.query("SELECT 1 FROM incidents WHERE monitor_id = $1", [
      monitor.id,
    ]);
    expect(rows).toHaveLength(0);
    expect(await redis.call("exists", notificationStream)).toBe(0);
  });

  it("a real outage opens one incident, publishes 'opened', and recovery publishes 'resolved'", async () => {
    const names = uniqueStreamNames("outage");
    const notificationStream = `${names.stream}-notifications`;
    const metrics = createMetrics({ service: "worker", collectDefaults: false });
    const monitor = await targetMonitor();
    const worker = await startWorker(names, { notificationStream, metrics });

    await setTarget({ status: 503 });
    await runInOrder(
      worker,
      names,
      [jobAt(monitor, 0), jobAt(monitor, 1), jobAt(monitor, 2)],
      monitor.id,
    );
    const opened = await notificationsOn(notificationStream);
    expect(opened.map((event) => event.eventType)).toEqual(["opened"]);

    await setTarget({ status: 200 });
    await runInOrder(worker, names, [jobAt(monitor, 3), jobAt(monitor, 4)], monitor.id);
    const all = await notificationsOn(notificationStream);
    expect(all.map((event) => event.eventType)).toEqual(["opened", "resolved"]);
    expect(new Set(all.map((event) => event.incidentId)).size).toBe(1);

    const { rows } = await database.pool.query<{ status: string; duration_seconds: number }>(
      "SELECT status, duration_seconds FROM incidents WHERE monitor_id = $1",
      [monitor.id],
    );
    // Durations follow real execution times here; their arithmetic is covered in @sentinel/db.
    expect(rows).toEqual([{ status: "resolved", duration_seconds: expect.any(Number) as unknown }]);
    const { rows: unpublished } = await database.pool.query(
      "SELECT 1 FROM incident_events WHERE published_at IS NULL",
    );
    expect(unpublished).toHaveLength(0);

    const transitions = (await metrics.stateTransitions.get()).values.map((value) => value.labels);
    expect(transitions).toEqual([
      { from: "UP", to: "DOWN" },
      { from: "DOWN", to: "UP" },
    ]);
  });
});
