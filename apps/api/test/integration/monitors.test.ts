/**
 * Projects and monitors (§8.2): ownership, validation through the worker's
 * own probe mapping, channel links, pause/resume, check-now and history.
 */
import { checkResults } from "@sentinel/db";
import type { TestDatabase } from "@sentinel/db/testing";
import { probeJobSchema } from "@sentinel/queue";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  clientFor,
  openDatabase,
  signUp,
  startHarness,
  type Client,
  type Harness,
} from "../support/harness.js";

interface Project {
  id: string;
  slug: string;
}
interface Monitor {
  id: string;
  status: string;
  intervalSeconds: number;
  channels: { channelId: string; minSeverity: string }[];
}
interface Problem {
  type: string;
  errors?: { path: string; message: string }[];
}

let database: TestDatabase;
let harness: Harness;
let alice: Client;
let bob: Client;
let project: Project;

beforeAll(async () => {
  database = await openDatabase();
  harness = await startHarness(database);
});
afterAll(async () => {
  await harness.close();
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
  await harness.redis.del(harness.streams.probeJobs.stream);
  alice = clientFor(harness.app, (await signUp(harness.app)).cookie);
  bob = clientFor(harness.app, (await signUp(harness.app)).cookie);
  project = (await alice.post("/projects", { name: "Shop", slug: "shop" })).json<Project>();
});

const httpMonitor = (overrides: Record<string, unknown> = {}) => ({
  projectId: project.id,
  name: "Checkout",
  type: "http",
  target: "https://shop.example.com/health",
  intervalSeconds: 60,
  ...overrides,
});

async function createMonitor(overrides: Record<string, unknown> = {}): Promise<Monitor> {
  const response = await alice.post("/monitors", httpMonitor(overrides));
  expect(response.statusCode).toBe(201);
  return response.json<Monitor>();
}

describe("projects", () => {
  it("creates, lists, renames and deletes, with per-owner slugs", async () => {
    expect((await alice.post("/projects", { name: "Again", slug: "shop" })).statusCode).toBe(409);
    expect((await bob.post("/projects", { name: "Bob's", slug: "shop" })).statusCode).toBe(201);
    expect((await alice.post("/projects", { name: "Bad", slug: "Not A Slug" })).statusCode).toBe(
      400,
    );

    const renamed = await alice.patch(`/projects/${project.id}`, { name: "Storefront" });
    expect(renamed.json()).toMatchObject({ name: "Storefront", slug: "shop" });
    expect((await alice.get("/projects")).json<{ items: Project[] }>().items).toHaveLength(1);

    expect((await bob.patch(`/projects/${project.id}`, { name: "Mine" })).statusCode).toBe(404);
    expect((await bob.delete(`/projects/${project.id}`)).statusCode).toBe(404);
    expect((await alice.delete(`/projects/${project.id}`)).statusCode).toBe(204);
    expect((await alice.delete(`/projects/${project.id}`)).statusCode).toBe(404);
  });
});

describe("monitor configuration", () => {
  it("creates a monitor with the documented defaults", async () => {
    const monitor = await createMonitor();
    expect(monitor).toMatchObject({
      projectId: project.id,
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
      status: "UP",
      channels: [],
    });
    const listed = (await alice.get(`/projects/${project.id}/monitors`)).json<{
      items: Monitor[];
    }>();
    expect(listed.items.map((entry) => entry.id)).toEqual([monitor.id]);
  });

  it.each([
    [{ type: "keyword" }, "body.keyword"],
    [{ headers: { Host: "evil.example.com" } }, "body"],
    [{ type: "tcp", target: "db.example.com" }, "body"],
    [{ target: "ftp://example.com/" }, "body"],
    [{ intervalSeconds: 10 }, "body.intervalSeconds"],
    [{ regions: ["eu-west"] }, "body.regions.0"],
  ])("refuses unprobeable settings %j", async (overrides, path) => {
    const response = await alice.post("/monitors", httpMonitor(overrides));
    expect(response.statusCode).toBe(400);
    expect(response.json<Problem>().errors?.map((error) => error.path)).toContain(path);
  });

  it("accepts every monitor type the worker can probe", async () => {
    await createMonitor({ type: "keyword", keyword: "OK", keywordMatch: "contains" });
    await createMonitor({ type: "tcp", target: "db.example.com:5432" });
    await createMonitor({ type: "ssl", target: "example.com" });
  });

  it("hides other users' projects and monitors as not found", async () => {
    const monitor = await createMonitor();
    expect((await bob.post("/monitors", httpMonitor())).statusCode).toBe(404);
    expect((await bob.get(`/projects/${project.id}/monitors`)).statusCode).toBe(404);
    for (const response of [
      await bob.get(`/monitors/${monitor.id}`),
      await bob.patch(`/monitors/${monitor.id}`, { name: "x" }),
      await bob.delete(`/monitors/${monitor.id}`),
      await bob.post(`/monitors/${monitor.id}/check-now`),
      await bob.get(`/monitors/${monitor.id}/results`),
      await bob.get(`/monitors/${monitor.id}/uptime`),
      await bob.get(`/monitors/${monitor.id}/incidents`),
    ]) {
      expect(response.statusCode).toBe(404);
      expect(response.json<Problem>().type).toBe("/problems/not-found");
    }
  });

  it("links only the owner's channels and replaces links on update", async () => {
    const mine = (
      await alice.post("/channels", {
        name: "Mail",
        channel: { type: "email", config: { toAddress: "oncall@example.com" } },
      })
    ).json<{ id: string }>();
    const theirs = (
      await bob.post("/channels", {
        name: "Bob mail",
        channel: { type: "email", config: { toAddress: "bob@example.com" } },
      })
    ).json<{ id: string }>();

    const refused = await alice.post(
      "/monitors",
      httpMonitor({ channels: [{ channelId: theirs.id }] }),
    );
    expect(refused.statusCode).toBe(400);
    expect(refused.json<Problem>().errors?.[0]?.path).toBe("body.channels");
    // The refused create left nothing behind.
    expect(
      (await alice.get(`/projects/${project.id}/monitors`)).json<{ items: unknown[] }>().items,
    ).toHaveLength(0);

    const monitor = await createMonitor({
      channels: [{ channelId: mine.id, minSeverity: "down" }],
    });
    expect(monitor.channels).toEqual([{ channelId: mine.id, minSeverity: "down" }]);

    const relinked = (
      await alice.patch(`/monitors/${monitor.id}`, { channels: [{ channelId: mine.id }] })
    ).json<Monitor>();
    expect(relinked.channels).toEqual([{ channelId: mine.id, minSeverity: "degraded" }]);

    const renamed = (await alice.patch(`/monitors/${monitor.id}`, { name: "New" })).json<Monitor>();
    expect(renamed.channels).toEqual(relinked.channels);

    const unlinked = (
      await alice.patch(`/monitors/${monitor.id}`, { channels: [] })
    ).json<Monitor>();
    expect(unlinked.channels).toEqual([]);
  });

  it("validates a patch against the merged settings", async () => {
    const monitor = await createMonitor();
    // Valid alone, but a tcp monitor cannot probe an https URL target.
    const response = await alice.patch(`/monitors/${monitor.id}`, { type: "tcp" });
    expect(response.statusCode).toBe(400);
    expect(response.json<Problem>().errors?.[0]?.path).toBe("body");
    const ok = await alice.patch(`/monitors/${monitor.id}`, { intervalSeconds: 300 });
    expect(ok.json<Monitor>().intervalSeconds).toBe(300);
  });

  it("deletes a monitor and records it in the audit log", async () => {
    const monitor = await createMonitor();
    expect((await alice.delete(`/monitors/${monitor.id}`)).statusCode).toBe(204);
    expect((await alice.get(`/monitors/${monitor.id}`)).statusCode).toBe(404);
    const { rows } = await database.pool.query<{ action: string }>(
      "SELECT action FROM audit_log WHERE entity_id = $1",
      [monitor.id],
    );
    expect(rows).toEqual([{ action: "monitor.deleted" }]);
  });
});

describe("pause, resume and check-now", () => {
  it("pauses until a future time and resumes", async () => {
    const monitor = await createMonitor();
    const past = new Date(harness.clock.now.getTime() - 1000).toISOString();
    expect((await alice.post(`/monitors/${monitor.id}/pause`, { until: past })).statusCode).toBe(
      400,
    );

    const until = new Date(harness.clock.now.getTime() + 3_600_000).toISOString();
    const paused = await alice.post(`/monitors/${monitor.id}/pause`, { until });
    expect(paused.json()).toMatchObject({ status: "PAUSED", pausedUntil: until });
    expect((await alice.post(`/monitors/${monitor.id}/check-now`)).statusCode).toBe(409);

    const resumed = await alice.post(`/monitors/${monitor.id}/resume`);
    expect(resumed.json()).toMatchObject({ status: "UP", pausedUntil: null });
  });

  it("enqueues an immediate probe job, at most 6 a minute", async () => {
    const monitor = await createMonitor({ headers: { Accept: "application/json" } });
    const response = await alice.post(`/monitors/${monitor.id}/check-now`);
    expect(response.statusCode).toBe(202);
    const { runId } = response.json<{ runId: string }>();

    const entries = await harness.redis.xrange(harness.streams.probeJobs.stream, "-", "+");
    expect(entries).toHaveLength(1);
    const fields = entries[0]?.[1] ?? [];
    const payload = fields[fields.indexOf("payload") + 1] ?? "";
    const job = probeJobSchema.parse(JSON.parse(payload));
    expect(job).toMatchObject({
      runId,
      monitorId: monitor.id,
      region: "default",
      scheduledFor: harness.clock.now.toISOString(),
      monitor: {
        target: "https://shop.example.com/health",
        headers: { Accept: "application/json" },
      },
    });

    for (let request = 2; request <= 6; request++) {
      harness.clock.advance(1);
      expect((await alice.post(`/monitors/${monitor.id}/check-now`)).statusCode).toBe(202);
    }
    expect((await alice.post(`/monitors/${monitor.id}/check-now`)).statusCode).toBe(429);
  });
});

describe("history", () => {
  async function recordResults(monitorId: string, count: number) {
    for (let index = 0; index < count; index++) {
      const at = new Date(harness.clock.now.getTime() - (index + 1) * 60_000);
      await checkResults.insertCheckResult(database.db, {
        monitorId,
        scheduledFor: at,
        executedAt: at,
        region: "default",
        outcome: index === 0 ? "failure" : "success",
        statusCode: index === 0 ? 503 : 200,
        latencyMs: 100 + index,
        ...(index === 0
          ? { errorClass: "unexpected_status" as const, errorMessage: "HTTP 503" }
          : {}),
      });
    }
  }

  it("pages raw results newest first by opaque cursor", async () => {
    const monitor = await createMonitor();
    await recordResults(monitor.id, 5);

    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string =
        cursor === null ? "limit=2" : `limit=2&cursor=${encodeURIComponent(cursor)}`;
      const page = (await alice.get(`/monitors/${monitor.id}/results?${query}`)).json<{
        results: { latencyMs: number }[];
        nextCursor: string | null;
      }>();
      seen.push(...page.results.map((result) => result.latencyMs));
      cursor = page.nextCursor;
      pages++;
    } while (cursor !== null);
    expect(seen).toEqual([100, 101, 102, 103, 104]);
    expect(pages).toBe(3);

    const first = (await alice.get(`/monitors/${monitor.id}/results?limit=1`)).json<{
      results: Record<string, unknown>[];
    }>().results[0];
    expect(first).toMatchObject({
      outcome: "failure",
      statusCode: 503,
      errorClass: "unexpected_status",
    });
  });

  it("refuses a tampered cursor and an over-long range", async () => {
    const monitor = await createMonitor();
    for (const cursor of ["!!!", Buffer.from('{"at":"x"}').toString("base64url")]) {
      const response = await alice.get(`/monitors/${monitor.id}/results?cursor=${cursor}`);
      expect(response.statusCode).toBe(400);
      expect(response.json<Problem>().type).toBe("/problems/bad-cursor");
    }
    const from = new Date(harness.clock.now.getTime() - 8 * 86_400_000).toISOString();
    const tooLong = await alice.get(
      `/monitors/${monitor.id}/results?from=${encodeURIComponent(from)}`,
    );
    expect(tooLong.statusCode).toBe(400);
    const hourly = await alice.get(
      `/monitors/${monitor.id}/results?resolution=hourly&from=${encodeURIComponent(from)}`,
    );
    expect(hourly.statusCode).toBe(200);
  });

  it("serves rollups and uptime from rolled-up buckets", async () => {
    const monitor = await createMonitor();
    const today = new Date(
      Date.UTC(
        harness.clock.now.getUTCFullYear(),
        harness.clock.now.getUTCMonth(),
        harness.clock.now.getUTCDate(),
      ),
    );
    await database.pool.query(
      `INSERT INTO check_results_daily (monitor_id, bucket, region, total, success_count, degraded_count, failure_count, p95_ms)
       VALUES ($1, $2, 'default', 1000, 990, 5, 5, 240)`,
      [monitor.id, today],
    );

    const uptime = await alice.get(`/monitors/${monitor.id}/uptime?days=7`);
    expect(uptime.json()).toEqual({
      days: 7,
      total: 1000,
      successCount: 990,
      degradedCount: 5,
      failureCount: 5,
      uptime: 0.995,
    });
    const empty = await alice.get(`/monitors/${monitor.id}/uptime`);
    expect(empty.json()).toMatchObject({ days: 30, uptime: 0.995 });

    const from = new Date(today.getTime() - 86_400_000).toISOString();
    const daily = (
      await alice.get(
        `/monitors/${monitor.id}/results?resolution=daily&from=${encodeURIComponent(from)}`,
      )
    ).json<{ rollups: { bucket: string; p95Ms: number }[] }>();
    expect(daily.rollups).toEqual([
      expect.objectContaining({ bucket: today.toISOString(), p95Ms: 240 }) as unknown,
    ]);
  });
});
