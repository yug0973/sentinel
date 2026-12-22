import { randomUUID } from "node:crypto";
import { unwrap } from "@sentinel/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  insertCheckResult,
  listRecentCheckResults,
  type NewCheckResult,
} from "../../src/repositories/check-results.js";
import {
  deleteMonitor,
  findMonitorById,
  findMonitorForUser,
  listMonitorsForProject,
  pauseMonitor,
  resumeMonitor,
  updateMonitor,
} from "../../src/repositories/monitors.js";
import {
  createProject,
  deleteProject,
  findProjectForUser,
  listProjectsForUser,
  updateProject,
} from "../../src/repositories/projects.js";
import {
  createUser,
  findUserByEmail,
  findUserById,
  updatePasswordHash,
  updateTimezone,
} from "../../src/repositories/users.js";
import {
  createFixture,
  createHttpMonitor,
  createTestDatabase,
  type TestDatabase,
} from "../support/helpers.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(async () => {
  await database.destroy();
});

const uniqueEmail = () => `user-${randomUUID()}@example.com`;

describe("users", () => {
  it("creates a user with defaults and finds it by id and email", async () => {
    const email = uniqueEmail();
    const user = unwrap(await createUser(database.db, { email, passwordHash: "hash" }));

    expect(user.timezone).toBe("UTC");
    expect(user.emailVerifiedAt).toBeNull();
    expect(await findUserById(database.db, user.id)).toEqual(user);
    expect(await findUserByEmail(database.db, email)).toEqual(user);
  });

  it("treats email as case-insensitive for lookup and uniqueness", async () => {
    const email = uniqueEmail();
    unwrap(await createUser(database.db, { email, passwordHash: "hash" }));

    expect(await findUserByEmail(database.db, email.toUpperCase())).not.toBeNull();
    expect(
      await createUser(database.db, { email: email.toUpperCase(), passwordHash: "other" }),
    ).toEqual({ ok: false, error: { kind: "email_taken" } });
  });

  it("rejects a malformed email at the database", async () => {
    await expect(
      createUser(database.db, { email: "not-an-email", passwordHash: "h" }),
    ).rejects.toThrow();
  });

  it("updates password hash and timezone, and maintains updated_at", async () => {
    const user = unwrap(await createUser(database.db, { email: uniqueEmail(), passwordHash: "a" }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(await updatePasswordHash(database.db, user.id, "b")).toBe(true);
    const updated = await updateTimezone(database.db, user.id, "Asia/Kolkata");

    expect(updated?.passwordHash).toBe("b");
    expect(updated?.timezone).toBe("Asia/Kolkata");
    expect(updated?.updatedAt.getTime()).toBeGreaterThan(user.updatedAt.getTime());
    expect(await updatePasswordHash(database.db, randomUUID(), "x")).toBe(false);
    expect(await findUserById(database.db, randomUUID())).toBeNull();
  });
});

describe("projects", () => {
  it("enforces slug uniqueness per user, not globally", async () => {
    const a = await createFixture(database);
    const b = await createFixture(database);

    expect(
      await createProject(database.db, { userId: a.user.id, name: "Dup", slug: "test" }),
    ).toEqual({ ok: false, error: { kind: "slug_taken" } });
    // b already owns "test" too: same slug, different user, both exist.
    expect(b.project.slug).toBe(a.project.slug);
  });

  it("scopes reads, updates and deletes to the owner", async () => {
    const owner = await createFixture(database);
    const stranger = await createFixture(database);

    expect(await findProjectForUser(database.db, owner.user.id, owner.project.id)).toEqual(
      owner.project,
    );
    expect(await findProjectForUser(database.db, stranger.user.id, owner.project.id)).toBeNull();
    expect(
      await updateProject(database.db, stranger.user.id, owner.project.id, { name: "Hijacked" }),
    ).toEqual({ ok: false, error: { kind: "not_found" } });
    expect(await deleteProject(database.db, stranger.user.id, owner.project.id)).toBe(false);
  });

  it("lists a user's projects oldest first", async () => {
    const { user, project } = await createFixture(database);
    const second = unwrap(
      await createProject(database.db, { userId: user.id, name: "Second", slug: "second" }),
    );
    expect((await listProjectsForUser(database.db, user.id)).map((p) => p.id)).toEqual([
      project.id,
      second.id,
    ]);
  });

  it("renames, reports slug conflicts on update, and handles empty patches", async () => {
    const { user, project } = await createFixture(database);
    unwrap(await createProject(database.db, { userId: user.id, name: "Other", slug: "other" }));

    const renamed = unwrap(
      await updateProject(database.db, user.id, project.id, { name: "Renamed", slug: "renamed" }),
    );
    expect(renamed).toMatchObject({ name: "Renamed", slug: "renamed" });
    expect(await updateProject(database.db, user.id, project.id, { slug: "other" })).toEqual({
      ok: false,
      error: { kind: "slug_taken" },
    });
    expect(unwrap(await updateProject(database.db, user.id, project.id, {}))).toEqual(renamed);
    expect(await updateProject(database.db, user.id, randomUUID(), {})).toEqual({
      ok: false,
      error: { kind: "not_found" },
    });
  });

  it("rejects an invalid slug at the database", async () => {
    const { user } = await createFixture(database);
    await expect(
      createProject(database.db, { userId: user.id, name: "Bad", slug: "Not A Slug" }),
    ).rejects.toThrow();
  });
});

describe("monitors", () => {
  it("creates a monitor with defaults, a stable jitter and a first run within one interval", async () => {
    const { project } = await createFixture(database);
    const now = new Date();
    const monitor = await createHttpMonitor(database, project.id, { intervalSeconds: 300 }, now);

    expect(monitor).toMatchObject({
      method: "GET",
      headers: {},
      expectedStatusCodes: [200],
      timeoutMs: 10_000,
      failureThreshold: 3,
      recoveryThreshold: 2,
      sslWarnDays: 14,
      followRedirects: true,
      verifyTls: true,
      regions: ["default"],
      enabled: true,
      currentStatus: "UP",
      consecutiveFailures: 0,
      consecutiveSuccesses: 0,
      pausedUntil: null,
    });
    expect(monitor.jitterOffsetMs).toBeGreaterThanOrEqual(0);
    expect(monitor.jitterOffsetMs).toBeLessThan(300_000);
    const lead = monitor.nextRunAt.getTime() - now.getTime();
    expect(lead).toBeGreaterThan(0);
    expect(lead).toBeLessThanOrEqual(300_000);
    expect((monitor.nextRunAt.getTime() - monitor.jitterOffsetMs) % 300_000).toBe(0);
  });

  it("stores headers, keyword settings and status code arrays faithfully", async () => {
    const { project } = await createFixture(database);
    const monitor = await createHttpMonitor(database, project.id, {
      type: "keyword",
      headers: { Authorization: "Bearer x", "X-Probe": "sentinel" },
      expectedStatusCodes: [200, 204, 301],
      keyword: "healthy",
      keywordMatch: "contains",
      method: "POST",
      body: '{"ping":true}',
    });
    expect(await findMonitorById(database.db, monitor.id)).toMatchObject({
      headers: { Authorization: "Bearer x", "X-Probe": "sentinel" },
      expectedStatusCodes: [200, 204, 301],
      keyword: "healthy",
      keywordMatch: "contains",
      method: "POST",
      body: '{"ping":true}',
    });
  });

  it.each([
    ["an interval below 30s", { intervalSeconds: 10 }],
    ["a timeout above 30s", { timeoutMs: 31_000 }],
    ["a keyword monitor without a keyword", { type: "keyword" as const }],
    ["an empty status code list", { expectedStatusCodes: [] }],
    ["an invalid status code", { expectedStatusCodes: [700] }],
    ["an unsupported method", { method: "TRACE" }],
  ])("rejects %s at the database", async (_label, overrides) => {
    const { project } = await createFixture(database);
    await expect(createHttpMonitor(database, project.id, overrides)).rejects.toThrow();
  });

  it("re-derives jitter and reschedules when the interval changes", async () => {
    const { project } = await createFixture(database);
    const monitor = await createHttpMonitor(database, project.id, { intervalSeconds: 60 });
    const now = new Date();

    const updated = await updateMonitor(database.db, monitor.id, { intervalSeconds: 3600 }, now);

    expect(updated?.intervalSeconds).toBe(3600);
    expect(updated?.jitterOffsetMs).toBeLessThan(3_600_000);
    expect(updated?.nextRunAt.getTime()).toBeGreaterThan(now.getTime());
    expect(((updated?.nextRunAt.getTime() ?? 0) - (updated?.jitterOffsetMs ?? 0)) % 3_600_000).toBe(
      0,
    );
  });

  it("leaves the schedule alone for other edits and ignores empty patches", async () => {
    const { project } = await createFixture(database);
    const monitor = await createHttpMonitor(database, project.id);

    const renamed = await updateMonitor(database.db, monitor.id, { name: "Renamed" });

    expect(renamed?.name).toBe("Renamed");
    expect(renamed?.nextRunAt).toEqual(monitor.nextRunAt);
    expect(renamed?.jitterOffsetMs).toBe(monitor.jitterOffsetMs);
    expect((await updateMonitor(database.db, monitor.id, {}))?.name).toBe("Renamed");
    expect(await updateMonitor(database.db, randomUUID(), { name: "x" })).toBeNull();
  });

  it("pauses and resumes from a clean slate at the monitor's own phase", async () => {
    const { project } = await createFixture(database);
    const monitor = await createHttpMonitor(database, project.id);
    await database.pool.query(
      "UPDATE monitors SET consecutive_failures = 2, current_status = 'DOWN' WHERE id = $1",
      [monitor.id],
    );
    const until = new Date(Date.now() + 3_600_000);

    const paused = await pauseMonitor(database.db, monitor.id, until);
    expect(paused).toMatchObject({ currentStatus: "PAUSED", pausedUntil: until });

    const now = new Date();
    const resumed = await resumeMonitor(database.db, monitor.id, now);
    expect(resumed).toMatchObject({
      currentStatus: "UP",
      pausedUntil: null,
      consecutiveFailures: 0,
      consecutiveSuccesses: 0,
    });
    expect(resumed?.nextRunAt.getTime()).toBeGreaterThan(now.getTime());
    expect(((resumed?.nextRunAt.getTime() ?? 0) - monitor.jitterOffsetMs) % 60_000).toBe(0);
    expect(await resumeMonitor(database.db, randomUUID())).toBeNull();
  });

  it("scopes lookups by owner and lists a project's monitors by name", async () => {
    const owner = await createFixture(database);
    const stranger = await createFixture(database);
    const b = await createHttpMonitor(database, owner.project.id, { name: "B" });
    const a = await createHttpMonitor(database, owner.project.id, { name: "A" });

    expect(await findMonitorForUser(database.db, owner.user.id, a.id)).toEqual(a);
    expect(await findMonitorForUser(database.db, stranger.user.id, a.id)).toBeNull();
    expect((await listMonitorsForProject(database.db, owner.project.id)).map((m) => m.id)).toEqual([
      a.id,
      b.id,
    ]);
  });

  it("cascades a project delete to its monitors and their results", async () => {
    const { user, project } = await createFixture(database);
    const monitor = await createHttpMonitor(database, project.id);
    await insertCheckResult(database.db, result(monitor.id, new Date()));

    expect(await deleteProject(database.db, user.id, project.id)).toBe(true);

    expect(await findMonitorById(database.db, monitor.id)).toBeNull();
    const { rows } = await database.pool.query(
      "SELECT 1 FROM check_results WHERE monitor_id = $1",
      [monitor.id],
    );
    expect(rows).toHaveLength(0);
  });

  it("deletes a single monitor", async () => {
    const { project } = await createFixture(database);
    const monitor = await createHttpMonitor(database, project.id);
    expect(await deleteMonitor(database.db, monitor.id)).toBe(true);
    expect(await deleteMonitor(database.db, monitor.id)).toBe(false);
  });
});

function result(monitorId: string, scheduledFor: Date, region = "default"): NewCheckResult {
  return {
    monitorId,
    scheduledFor,
    executedAt: new Date(scheduledFor.getTime() + 250),
    region,
    outcome: "success",
    statusCode: 200,
    latencyMs: 180,
    dnsMs: 5,
    connectMs: 20,
    tlsMs: 40,
    ttfbMs: 150,
    bodyHash: "abc",
  };
}

describe("check results", () => {
  it("writes once per (monitor, scheduled_for, region): duplicates are no-ops (§3.5)", async () => {
    const { project } = await createFixture(database);
    const monitor = await createHttpMonitor(database, project.id);
    const scheduledFor = new Date();

    const first = await insertCheckResult(database.db, result(monitor.id, scheduledFor));
    const duplicate = await insertCheckResult(database.db, {
      ...result(monitor.id, scheduledFor),
      outcome: "failure",
      errorClass: "timeout",
    });
    const otherRegion = await insertCheckResult(
      database.db,
      result(monitor.id, scheduledFor, "eu-west"),
    );

    expect(first).toEqual({ inserted: true });
    expect(duplicate).toEqual({ inserted: false });
    expect(otherRegion).toEqual({ inserted: true });
    const { rows } = await database.pool.query<{ outcome: string }>(
      "SELECT outcome FROM check_results WHERE monitor_id = $1 AND region = 'default'",
      [monitor.id],
    );
    expect(rows).toEqual([{ outcome: "success" }]);
  });

  it("is idempotent under concurrent duplicate deliveries", async () => {
    const { project } = await createFixture(database);
    const monitor = await createHttpMonitor(database, project.id);
    const scheduledFor = new Date();

    const outcomes = await Promise.all(
      Array.from({ length: 10 }, () =>
        insertCheckResult(database.db, result(monitor.id, scheduledFor)),
      ),
    );

    expect(outcomes.filter((outcome) => outcome.inserted)).toHaveLength(1);
  });

  it("requires an error class on failures", async () => {
    const { project } = await createFixture(database);
    const monitor = await createHttpMonitor(database, project.id);
    await expect(
      insertCheckResult(database.db, { ...result(monitor.id, new Date()), outcome: "failure" }),
    ).rejects.toThrow();
  });

  it("lists newest first with keyset pagination", async () => {
    const { project } = await createFixture(database);
    const monitor = await createHttpMonitor(database, project.id);
    const base = Date.now() - 10 * 60_000;
    for (let i = 0; i < 5; i++) {
      await insertCheckResult(database.db, result(monitor.id, new Date(base + i * 60_000)));
    }

    const page1 = await listRecentCheckResults(database.db, monitor.id, { limit: 2 });
    const cursor = page1.at(-1)?.scheduledFor;
    const page2 = await listRecentCheckResults(database.db, monitor.id, {
      limit: 2,
      ...(cursor !== undefined && { before: cursor }),
    });
    const page3 = await listRecentCheckResults(database.db, monitor.id, {
      limit: 2,
      before: page2.at(-1)?.scheduledFor ?? new Date(0),
    });

    const times = [...page1, ...page2, ...page3].map((row) => row.scheduledFor.getTime());
    expect(times).toEqual([4, 3, 2, 1, 0].map((i) => base + i * 60_000));
    expect(page1[0]).toMatchObject({ statusCode: 200, latencyMs: 180, ttfbMs: 150 });
  });

  it.each([0, 1001, 2.5])("rejects limit %s", async (limit) => {
    await expect(listRecentCheckResults(database.db, randomUUID(), { limit })).rejects.toThrow(
      RangeError,
    );
  });
});
