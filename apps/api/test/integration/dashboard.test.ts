/**
 * The dashboard's endpoints (§9.1): overview, chart series, daily bars,
 * testing settings before saving, account settings and signed-in devices.
 */
import { checkResults } from "@sentinel/db";
import type { TestDatabase } from "@sentinel/db/testing";
import { createProbeTarget, type ProbeTarget } from "@sentinel/probe-target";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  clientFor,
  openDatabase,
  PASSWORD,
  sessionCookieOf,
  signUp,
  startHarness,
  type Client,
  type Harness,
} from "../support/harness.js";

interface Monitor {
  id: string;
  name: string;
}

let database: TestDatabase;
let harness: Harness;
let target: ProbeTarget;
let targetUrl: string;
let alice: Client;
let bob: Client;
let projectId: string;

beforeAll(async () => {
  database = await openDatabase();
  harness = await startHarness(database);
  target = createProbeTarget();
  targetUrl = `http://127.0.0.1:${String(await target.listen(0, "127.0.0.1"))}`;
});
afterAll(async () => {
  await target.close();
  await harness.close();
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
  await fetch(`${targetUrl}/__control/reset`, { method: "POST" });
  alice = clientFor(harness.app, (await signUp(harness.app)).cookie);
  bob = clientFor(harness.app, (await signUp(harness.app)).cookie);
  projectId = (await alice.post("/projects", { name: "Shop", slug: "shop" })).json<{ id: string }>()
    .id;
});

async function createMonitor(name: string): Promise<Monitor> {
  const response = await alice.post("/monitors", {
    projectId,
    name,
    type: "http",
    target: "https://shop.example.com/health",
    intervalSeconds: 60,
  });
  expect(response.statusCode).toBe(201);
  return response.json<Monitor>();
}

async function record(monitorId: string, minutesAgo: number, outcome: "success" | "failure") {
  const at = new Date(harness.clock.now.getTime() - minutesAgo * 60_000);
  await checkResults.insertCheckResult(database.db, {
    monitorId,
    scheduledFor: at,
    executedAt: at,
    region: "default",
    outcome,
    statusCode: outcome === "success" ? 200 : 503,
    latencyMs: outcome === "success" ? 120 : null,
    ...(outcome === "failure"
      ? { errorClass: "unexpected_status" as const, errorMessage: "HTTP 503" }
      : {}),
  });
}

describe("overview", () => {
  it("shows each monitor's last check and 24 hours, with open incidents pinned", async () => {
    const checkout = await createMonitor("Checkout");
    const api = await createMonitor("API");
    await record(checkout.id, 3, "success");
    await record(checkout.id, 2, "failure");
    await database.pool.query(
      "INSERT INTO incidents (monitor_id, severity, started_at, status) VALUES ($1, 'down', now(), 'open')",
      [checkout.id],
    );

    const response = await alice.get("/overview");
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      monitors: {
        monitor: Monitor;
        lastCheck: { outcome: string; executedAt: string } | null;
        hours: unknown[];
        uptime24h: number | null;
      }[];
      openIncidents: { incident: { status: string }; monitor: Monitor }[];
    }>();
    expect(body.monitors.map((entry) => entry.monitor.name)).toEqual(["API", "Checkout"]);
    expect(body.monitors[0]).toMatchObject({ monitor: { id: api.id }, lastCheck: null });
    expect(body.monitors[1]?.lastCheck?.outcome).toBe("failure");
    // Timestamps travel as ISO 8601 strings.
    expect(body.monitors[1]?.lastCheck?.executedAt).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
    expect(body.monitors[1]?.hours).toHaveLength(24);
    expect(body.monitors[1]?.uptime24h).toBe(0.5);
    expect(body.openIncidents).toHaveLength(1);
    expect(body.openIncidents[0]).toMatchObject({
      incident: { status: "open" },
      monitor: { id: checkout.id, name: "Checkout" },
    });

    expect((await bob.get("/overview")).json()).toEqual({ monitors: [], openIncidents: [] });
  });
});

describe("chart data", () => {
  it("serves aligned raw buckets for short ranges and rollups for long ones", async () => {
    const monitor = await createMonitor("Checkout");
    await record(monitor.id, 1, "success");

    const hour = (await alice.get(`/monitors/${monitor.id}/latency?range=1h`)).json<{
      from: string;
      to: string;
      bucketSeconds: number;
      source: string;
      points: { total: number; p95Ms: number }[];
    }>();
    expect(hour).toMatchObject({ bucketSeconds: 60, source: "raw" });
    expect(Date.parse(hour.to) - Date.parse(hour.from)).toBe(3_600_000);
    expect(Date.parse(hour.to) % 60_000).toBe(0);
    expect(hour.points).toHaveLength(1);
    expect(hour.points[0]).toMatchObject({ total: 1, p95Ms: 120 });

    const month: unknown = (await alice.get(`/monitors/${monitor.id}/latency?range=30d`)).json();
    expect(month).toMatchObject({ source: "hourly", bucketSeconds: 3600, points: [] });
    expect((await alice.get(`/monitors/${monitor.id}/latency`)).json()).toMatchObject({
      range: "24h",
      bucketSeconds: 900,
    });
    expect((await alice.get(`/monitors/${monitor.id}/latency?range=2y`)).statusCode).toBe(400);
    expect((await bob.get(`/monitors/${monitor.id}/latency`)).statusCode).toBe(404);
  });

  it("serves one zero-filled bar per day, today last", async () => {
    const monitor = await createMonitor("Checkout");
    await record(monitor.id, 1, "failure");
    const body = (await alice.get(`/monitors/${monitor.id}/daily?days=30`)).json<{
      days: number;
      bars: { total: number; failureCount: number }[];
    }>();
    expect(body.days).toBe(30);
    expect(body.bars).toHaveLength(30);
    expect(body.bars.reduce((sum, bar) => sum + bar.total, 0)).toBe(1);
    expect((await alice.get(`/monitors/${monitor.id}/daily`)).json()).toMatchObject({ days: 90 });
    expect((await alice.get(`/monitors/${monitor.id}/daily?days=91`)).statusCode).toBe(400);
  });
});

describe("test this check now", () => {
  it("probes unsaved settings and judges latency against the threshold", async () => {
    const ok = await alice.post("/monitors/test", { type: "http", target: `${targetUrl}/` });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ outcome: "success", statusCode: 200, errorClass: null });

    await fetch(`${targetUrl}/__control`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ delayMs: 50 }),
    });
    const slow = await alice.post("/monitors/test", {
      type: "http",
      target: `${targetUrl}/`,
      degradedLatencyMs: 10,
    });
    expect(slow.json()).toMatchObject({ outcome: "degraded" });

    await fetch(`${targetUrl}/__control`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ delayMs: 0, status: 503 }),
    });
    const down = await alice.post("/monitors/test", { type: "http", target: `${targetUrl}/` });
    expect(down.json()).toMatchObject({
      outcome: "failure",
      statusCode: 503,
      errorClass: "unexpected_status",
    });
    expect(down.json<{ message: string }>().message).toContain("503");
  });

  it("refuses unprobeable settings and keeps SSRF protection", async () => {
    const invalid = await alice.post("/monitors/test", {
      type: "keyword",
      target: `${targetUrl}/`,
    });
    expect(invalid.statusCode).toBe(400);

    const guarded = await startHarness(database, { probeAllowCidrs: [] });
    try {
      const client = clientFor(guarded.app, (await signUp(guarded.app)).cookie);
      const blocked = await client.post("/monitors/test", {
        type: "http",
        target: `${targetUrl}/`,
      });
      expect(blocked.statusCode).toBe(200);
      expect(blocked.json()).toMatchObject({ outcome: "failure", errorClass: "ssrf_blocked" });
    } finally {
      await guarded.close();
    }
  });

  it("is rate limited per user", async () => {
    const settings = { type: "http", target: `${targetUrl}/` };
    for (let request = 1; request <= 10; request++) {
      expect((await alice.post("/monitors/test", settings)).statusCode).toBe(200);
    }
    expect((await alice.post("/monitors/test", settings)).statusCode).toBe(429);
    expect((await bob.post("/monitors/test", settings)).statusCode).toBe(200);
  });
});

describe("account", () => {
  it("updates the time zone, rejecting unknown zones", async () => {
    const updated = await alice.patch("/auth/me", { timezone: "Asia/Kolkata" });
    expect(updated.json()).toMatchObject({ user: { timezone: "Asia/Kolkata" } });
    expect((await alice.get("/auth/me")).json()).toMatchObject({
      user: { timezone: "Asia/Kolkata" },
    });
    expect((await alice.patch("/auth/me", { timezone: "Mars/Olympus_Mons" })).statusCode).toBe(400);
  });

  it("lists signed-in devices and signs one out", async () => {
    const { user } = await signUp(harness.app, "carol@example.com");
    const login = await harness.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      remoteAddress: "10.9.9.9",
      headers: { "user-agent": "Laptop" },
      payload: { email: user.email, password: PASSWORD },
    });
    const laptop = clientFor(harness.app, sessionCookieOf(login));

    const listed = (await laptop.get("/auth/sessions")).json<{
      items: { id: string; current: boolean; userAgent: string | null }[];
    }>().items;
    expect(listed).toHaveLength(2);
    const current = listed.find((session) => session.current);
    const other = listed.find((session) => !session.current);
    expect(current?.userAgent).toBe("Laptop");
    if (current === undefined || other === undefined) throw new Error("expected two sessions");

    // Another account's session reads as missing.
    expect((await alice.delete(`/auth/sessions/${other.id}`)).statusCode).toBe(404);

    expect((await laptop.delete(`/auth/sessions/${other.id}`)).statusCode).toBe(204);
    expect((await laptop.get("/auth/sessions")).json<{ items: unknown[] }>().items).toHaveLength(1);

    const self = await laptop.delete(`/auth/sessions/${current.id}`);
    expect(self.statusCode).toBe(204);
    expect(self.cookies.find((cookie) => cookie.name === "sentinel_session")?.value).toBe("");
    expect((await laptop.get("/auth/me")).statusCode).toBe(401);
  });
});
