/**
 * The dashboard's aggregate reads (§9.1) against real Postgres: exact raw
 * percentiles, region-merged rollups, daily bars that splice rollups and raw
 * results, the per-user overview, and the device list.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkResults, dashboard, partitions, sessions } from "../../src/index.js";
import {
  createFixture,
  createHttpMonitor,
  createTestDatabase,
  type Fixture,
  type TestDatabase,
} from "../support/index.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** 12:30 UTC, so "today" and "this hour" are unambiguous. */
const NOW = new Date("2026-12-21T12:30:00.000Z");

let database: TestDatabase;
let alice: Fixture;
let bob: Fixture;

beforeAll(async () => {
  database = await createTestDatabase();
  await partitions.ensureCheckResultPartitions(
    database.db,
    new Date(NOW.getTime() - 10 * DAY_MS),
    12,
  );
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
  alice = await createFixture(database, "alice@example.com");
  bob = await createFixture(database, "bob@example.com");
});

async function record(
  monitorId: string,
  at: Date,
  outcome: "success" | "degraded" | "failure",
  latencyMs: number | null,
) {
  await checkResults.insertCheckResult(database.db, {
    monitorId,
    scheduledFor: at,
    executedAt: at,
    region: "default",
    outcome,
    latencyMs,
    statusCode: outcome === "failure" ? 503 : 200,
    ...(outcome === "failure"
      ? { errorClass: "unexpected_status" as const, errorMessage: "HTTP 503" }
      : {}),
  });
}

async function rollup(
  table: "check_results_hourly" | "check_results_daily",
  monitorId: string,
  bucket: Date,
  region: string,
  counts: { total: number; success: number; degraded: number; failure: number; p95: number },
) {
  await database.pool.query(
    `INSERT INTO ${table} (monitor_id, bucket, region, total, success_count, degraded_count, failure_count, p50_ms, p95_ms, p99_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $8)`,
    [
      monitorId,
      bucket,
      region,
      counts.total,
      counts.success,
      counts.degraded,
      counts.failure,
      counts.p95,
    ],
  );
}

describe("latency series", () => {
  it("buckets raw results with exact percentiles", async () => {
    const monitor = await createHttpMonitor(database, alice.project.id);
    const start = new Date(NOW.getTime() - HOUR_MS);
    // Bucket 1: latencies 1..100 ms. Bucket 2: one failure without latency.
    for (let index = 0; index < 100; index++) {
      await record(monitor.id, new Date(start.getTime() + index * 300), "success", index + 1);
    }
    await record(monitor.id, new Date(start.getTime() + 10 * MINUTE_MS), "failure", null);

    const points = await dashboard.rawLatencySeries(database.db, monitor.id, {
      from: start,
      to: NOW,
      bucketSeconds: 600,
    });
    expect(points).toHaveLength(2);
    expect(points[0]).toMatchObject({
      bucket: start,
      total: 100,
      successCount: 100,
      failureCount: 0,
      p50Ms: 50.5,
    });
    expect(points[0]?.p95Ms).toBeCloseTo(95.05, 5);
    expect(points[1]).toMatchObject({
      bucket: new Date(start.getTime() + 10 * MINUTE_MS),
      total: 1,
      failureCount: 1,
      p50Ms: null,
    });
  });

  it("merges rollup regions, weighting percentiles by check count", async () => {
    const monitor = await createHttpMonitor(database, alice.project.id);
    const hour = new Date(NOW.getTime() - 5 * HOUR_MS - 30 * MINUTE_MS);
    await rollup("check_results_hourly", monitor.id, hour, "eu", {
      total: 30,
      success: 30,
      degraded: 0,
      failure: 0,
      p95: 100,
    });
    await rollup("check_results_hourly", monitor.id, hour, "us", {
      total: 10,
      success: 8,
      degraded: 0,
      failure: 2,
      p95: 300,
    });
    const points = await dashboard.rollupLatencySeries(
      database.db,
      monitor.id,
      "hourly",
      new Date(NOW.getTime() - DAY_MS),
      NOW,
    );
    expect(points).toEqual([
      {
        bucket: hour,
        total: 40,
        successCount: 38,
        degradedCount: 0,
        failureCount: 2,
        p50Ms: 150,
        p95Ms: 150,
        p99Ms: 150,
      },
    ]);
  });

  it("refuses an empty range", async () => {
    const monitor = await createHttpMonitor(database, alice.project.id);
    await expect(
      dashboard.rawLatencySeries(database.db, monitor.id, {
        from: NOW,
        to: NOW,
        bucketSeconds: 60,
      }),
    ).rejects.toThrow(RangeError);
  });
});

describe("daily bars", () => {
  it("reads rolled-up days and fills later days from raw, zero-filling the rest", async () => {
    const monitor = await createHttpMonitor(database, alice.project.id);
    const today = new Date("2026-12-21T00:00:00.000Z");
    const day = (offset: number) => new Date(today.getTime() - offset * DAY_MS);

    // Rolled up: 20 and 3 days ago. Raw rows exist for 3 days ago too and must not count twice.
    await rollup("check_results_daily", monitor.id, day(20), "default", {
      total: 1440,
      success: 1430,
      degraded: 4,
      failure: 6,
      p95: 120,
    });
    await rollup("check_results_daily", monitor.id, day(3), "default", {
      total: 1440,
      success: 1440,
      degraded: 0,
      failure: 0,
      p95: 110,
    });
    await record(monitor.id, new Date(day(3).getTime() + HOUR_MS), "failure", null);
    // Not yet rolled up: yesterday and today.
    await record(monitor.id, new Date(day(1).getTime() + HOUR_MS), "success", 90);
    await record(monitor.id, new Date(day(1).getTime() + 2 * HOUR_MS), "failure", null);
    await record(monitor.id, new Date(today.getTime() + HOUR_MS), "degraded", 900);

    const bars = await dashboard.dailyBars(database.db, monitor.id, 30, NOW);
    expect(bars).toHaveLength(30);
    expect(bars[0]?.day).toEqual(day(29));
    expect(bars.at(-1)?.day).toEqual(today);

    const byOffset = (offset: number) => bars[29 - offset];
    expect(byOffset(20)).toMatchObject({ total: 1440, failureCount: 6 });
    expect(byOffset(3)).toMatchObject({ total: 1440, failureCount: 0 });
    expect(byOffset(2)).toMatchObject({ total: 0 });
    expect(byOffset(1)).toMatchObject({ total: 2, successCount: 1, failureCount: 1 });
    expect(byOffset(0)).toMatchObject({ total: 1, degradedCount: 1 });
    expect(bars.filter((bar) => bar.total > 0)).toHaveLength(4);
  });

  it("uses raw results within retention when nothing is rolled up", async () => {
    const monitor = await createHttpMonitor(database, alice.project.id);
    await record(monitor.id, new Date(NOW.getTime() - 5 * DAY_MS), "success", 80);
    const bars = await dashboard.dailyBars(database.db, monitor.id, 7, NOW);
    // Five days before 21 Dec is 16 Dec, the second of the seven days 15–21 Dec.
    expect(bars.map((bar) => bar.total)).toEqual([0, 1, 0, 0, 0, 0, 0]);
  });
});

describe("overview", () => {
  it("lists only the user's monitors with their last check and last 24 hours", async () => {
    const checkout = await createHttpMonitor(database, alice.project.id, { name: "Checkout" });
    const api = await createHttpMonitor(database, alice.project.id, { name: "API" });
    await createHttpMonitor(database, bob.project.id, { name: "Bob's" });

    const currentHour = new Date("2026-12-21T12:00:00.000Z");
    await record(checkout.id, new Date(currentHour.getTime() - 30 * HOUR_MS), "failure", null);
    await record(checkout.id, new Date(currentHour.getTime() - 23 * HOUR_MS), "success", 100);
    await record(
      checkout.id,
      new Date(currentHour.getTime() - 23 * HOUR_MS + MINUTE_MS),
      "failure",
      null,
    );
    await record(checkout.id, new Date(currentHour.getTime() + 10 * MINUTE_MS), "degraded", 900);

    const entries = await dashboard.overviewForUser(database.db, alice.user.id, NOW);
    expect(entries.map((entry) => entry.monitor.name)).toEqual(["API", "Checkout"]);

    const [apiEntry, checkoutEntry] = entries;
    expect(apiEntry).toMatchObject({
      monitor: { id: api.id },
      project: { id: alice.project.id },
      lastCheck: null,
      uptime24h: null,
      p95Ms24h: null,
    });
    expect(apiEntry?.hours).toHaveLength(24);

    expect(checkoutEntry?.lastCheck).toMatchObject({ outcome: "degraded", latencyMs: 900 });
    const hours = checkoutEntry?.hours ?? [];
    expect(hours[0]).toMatchObject({
      hour: new Date(currentHour.getTime() - 23 * HOUR_MS),
      total: 2,
      successCount: 1,
      failureCount: 1,
      p95Ms: 100,
    });
    expect(hours[23]).toMatchObject({
      hour: currentHour,
      total: 1,
      degradedCount: 1,
      p95Ms: 900,
    });
    expect(hours.slice(1, 23).every((hour) => hour.total === 0 && hour.p95Ms === null)).toBe(true);
    // The failure 30 hours ago is outside the window.
    expect(checkoutEntry?.uptime24h).toBeCloseTo(2 / 3, 10);
    expect(checkoutEntry?.p95Ms24h).toBeCloseTo(860, 5);
  });

  it("is empty for a user without monitors", async () => {
    const lonely = await createFixture(database, "lonely@example.com");
    await database.pool.query("DELETE FROM monitors WHERE project_id = $1", [lonely.project.id]);
    expect(await dashboard.overviewForUser(database.db, lonely.user.id, NOW)).toEqual([]);
  });
});

describe("devices", () => {
  it("lists a user's live sessions, most recent first, and revokes only their own", async () => {
    const make = (userId: string, lastUsedAt: Date, expiresAt: Date) =>
      sessions
        .createSession(database.db, {
          userId,
          tokenHash: `${userId}-${lastUsedAt.toISOString()}`,
          expiresAt,
          userAgent: "Firefox",
          ip: "203.0.113.7",
        })
        .then(async (session) => {
          await database.pool.query("UPDATE sessions SET last_used_at = $2 WHERE id = $1", [
            session.id,
            lastUsedAt,
          ]);
          return session;
        });
    const future = new Date(NOW.getTime() + 10 * DAY_MS);
    const older = await make(alice.user.id, new Date(NOW.getTime() - DAY_MS), future);
    const newer = await make(alice.user.id, new Date(NOW.getTime() - HOUR_MS), future);
    await make(
      alice.user.id,
      new Date(NOW.getTime() - 40 * DAY_MS),
      new Date(NOW.getTime() - DAY_MS),
    );
    const bobs = await make(bob.user.id, NOW, future);

    const listed = await sessions.listSessionsForUser(database.db, alice.user.id, NOW);
    expect(listed.map((session) => session.id)).toEqual([newer.id, older.id]);

    expect(await sessions.deleteSessionForUser(database.db, alice.user.id, bobs.id)).toBe(false);
    expect(await sessions.deleteSessionForUser(database.db, alice.user.id, older.id)).toBe(true);
    expect(
      (await sessions.listSessionsForUser(database.db, alice.user.id, NOW)).map((s) => s.id),
    ).toEqual([newer.id]);
  });
});
