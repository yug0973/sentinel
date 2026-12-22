/**
 * GET /health/pipeline against real Postgres: idle without monitors, ok
 * while results arrive, 503 once they stop.
 */
import type { TestDatabase } from "@sentinel/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clientFor, openDatabase, signUp, startHarness, type Harness } from "../support/harness.js";

let database: TestDatabase;
let harness: Harness;

beforeAll(async () => {
  database = await openDatabase();
  harness = await startHarness(database);
});
afterAll(async () => {
  await harness.close();
  await database.close();
});

const pipeline = () => harness.app.inject({ method: "GET", url: "/health/pipeline" });

describe("GET /health/pipeline", () => {
  it("reports idle, then ok while checks finish, then stale when they stop", async () => {
    harness.clock.now = new Date();
    expect((await pipeline()).json()).toMatchObject({ status: "idle", activeMonitors: 0 });

    const alice = clientFor(harness.app, (await signUp(harness.app)).cookie);
    const projectId = (await alice.post("/projects", { name: "Ops", slug: "ops" })).json<{
      id: string;
    }>().id;
    const monitorId = (
      await alice.post("/monitors", {
        projectId,
        name: "Home",
        type: "http",
        target: "https://example.com/",
        intervalSeconds: 60,
      })
    ).json<{ id: string }>().id;

    // Active but nothing has run yet.
    const waiting = await pipeline();
    expect(waiting.statusCode).toBe(503);
    expect(waiting.headers["cache-control"]).toBe("no-store");

    await database.pool.query(
      `INSERT INTO check_results (monitor_id, scheduled_for, executed_at, region, outcome, latency_ms)
       VALUES ($1, $2, $2, 'default', 'success', 90)`,
      [monitorId, harness.clock.now],
    );
    const fresh = await pipeline();
    expect(fresh.statusCode).toBe(200);
    expect(fresh.json()).toEqual({
      status: "ok",
      activeMonitors: 1,
      lastResultAt: harness.clock.now.toISOString(),
      staleAfterSeconds: 240,
    });

    harness.clock.advance(241_000);
    expect((await pipeline()).statusCode).toBe(503);

    // Pausing the only monitor makes silence expected again.
    await database.pool.query("UPDATE monitors SET enabled = false");
    expect((await pipeline()).json()).toMatchObject({ status: "idle" });
  });
});
