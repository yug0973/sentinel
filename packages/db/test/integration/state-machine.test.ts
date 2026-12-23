/**
 * The state machine applied transactionally with the result insert (§5),
 * against real Postgres: counters, incidents, updates, outbox events,
 * maintenance windows, flap suppression and concurrency.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  checkResults,
  incidents,
  monitors,
  partitions,
  type Monitor,
  type NewCheckResult,
  type RecordedCheck,
} from "../../src/index.js";
import {
  createFixture,
  createHttpMonitor,
  createTestDatabase,
  type TestDatabase,
} from "../support/index.js";

const T0 = Date.parse("2026-12-21T10:00:00.000Z");

let database: TestDatabase;
let projectId: string;

beforeAll(async () => {
  database = await createTestDatabase();
  // Migrations create partitions around today only; these results have a fixed date.
  await partitions.ensureCheckResultPartitions(database.db, new Date(T0), 2);
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
  projectId = (await createFixture(database)).project.id;
});

const minute = (n: number) => new Date(T0 + n * 60_000);

function failure(monitorId: string, n: number, region = "default"): NewCheckResult {
  return {
    monitorId,
    scheduledFor: minute(n),
    executedAt: new Date(minute(n).getTime() + 150),
    region,
    outcome: "failure",
    statusCode: 503,
    latencyMs: 40,
    errorClass: "unexpected_status",
    errorMessage: "expected one of 200, got 503",
  };
}

function success(monitorId: string, n: number, latencyMs = 80, region = "default"): NewCheckResult {
  return {
    monitorId,
    scheduledFor: minute(n),
    executedAt: new Date(minute(n).getTime() + 150),
    region,
    outcome: "success",
    statusCode: 200,
    latencyMs,
  };
}

async function record(result: NewCheckResult): Promise<RecordedCheck> {
  const recorded = await checkResults.recordCheckResult(database.db, result);
  if (!recorded.ok) throw new Error(`unexpected ${recorded.error.kind}`);
  return recorded.value;
}

async function recordAll(results: NewCheckResult[]): Promise<RecordedCheck[]> {
  const out: RecordedCheck[] = [];
  for (const result of results) out.push(await record(result));
  return out;
}

async function reload(monitor: Monitor): Promise<Monitor> {
  const current = await monitors.findMonitorById(database.db, monitor.id);
  if (current === null) throw new Error("monitor vanished");
  return current;
}

async function eventTypes(monitorId: string): Promise<string[]> {
  const { rows } = await database.pool.query<{ event_type: string }>(
    "SELECT event_type FROM incident_events WHERE monitor_id = $1 ORDER BY id",
    [monitorId],
  );
  return rows.map((row) => row.event_type);
}

describe("no false alarms (§11.4 test 3)", () => {
  it("failure, success, failure, success opens no incident and enqueues no notification", async () => {
    const monitor = await createHttpMonitor(database, projectId, { failureThreshold: 3 });
    await recordAll([
      failure(monitor.id, 0),
      success(monitor.id, 1),
      failure(monitor.id, 2),
      success(monitor.id, 3),
    ]);

    expect(await incidents.listIncidentsForMonitor(database.db, monitor.id)).toEqual([]);
    expect(await eventTypes(monitor.id)).toEqual([]);
    expect(await reload(monitor)).toMatchObject({
      currentStatus: "UP",
      consecutiveFailures: 0,
      consecutiveSuccesses: 1,
    });
  });
});

describe("outage lifecycle", () => {
  it("opens a down incident on the third failure and resolves it after two successes", async () => {
    const monitor = await createHttpMonitor(database, projectId);
    const [first, second, third] = await recordAll([
      failure(monitor.id, 0),
      failure(monitor.id, 1),
      failure(monitor.id, 2),
    ]);
    expect(first?.transition).toBeNull();
    expect(second?.transition).toBeNull();
    expect(third).toMatchObject({
      evaluated: true,
      transition: { from: "UP", to: "DOWN" },
      incident: {
        status: "open",
        severity: "down",
        startedAt: failure(monitor.id, 2).executedAt,
        causeErrorClass: "unexpected_status",
        causeMessage: "expected one of 200, got 503",
      },
    });
    expect(third?.events.map((event) => event.eventType)).toEqual(["opened"]);
    expect(await reload(monitor)).toMatchObject({ currentStatus: "DOWN", consecutiveFailures: 3 });

    const [, recovered] = await recordAll([success(monitor.id, 3), success(monitor.id, 4)]);
    expect(recovered).toMatchObject({
      transition: { from: "DOWN", to: "UP" },
      incident: {
        status: "resolved",
        resolvedAt: success(monitor.id, 4).executedAt,
        durationSeconds: 120,
      },
    });
    expect(await eventTypes(monitor.id)).toEqual(["opened", "resolved"]);
    const incidentId = recovered?.incident?.id ?? "";
    expect(
      (await incidents.listIncidentUpdates(database.db, incidentId)).map((update) => update.status),
    ).toEqual(["resolved"]);
  });

  it("degrades on slow successes, stores them as degraded, then escalates to down", async () => {
    const monitor = await createHttpMonitor(database, projectId, { degradedLatencyMs: 500 });
    const slow = await recordAll([
      success(monitor.id, 0, 900),
      success(monitor.id, 1, 900),
      success(monitor.id, 2, 900),
    ]);
    expect(slow.map((check) => check.outcome)).toEqual(["degraded", "degraded", "degraded"]);
    expect(slow[2]).toMatchObject({
      transition: { from: "UP", to: "DEGRADED" },
      incident: { severity: "degraded", causeErrorClass: null },
    });

    const failing = await recordAll([
      failure(monitor.id, 3),
      failure(monitor.id, 4),
      failure(monitor.id, 5),
    ]);
    const escalation = failing[2];
    expect(escalation).toMatchObject({
      transition: { from: "DEGRADED", to: "DOWN" },
      incident: {
        id: slow[2]?.incident?.id,
        status: "open",
        severity: "down",
        causeErrorClass: "unexpected_status",
      },
    });
    expect(await eventTypes(monitor.id)).toEqual(["opened", "escalated"]);
    const updates = await incidents.listIncidentUpdates(
      database.db,
      escalation?.incident?.id ?? "",
    );
    expect(updates).toEqual([
      expect.objectContaining({
        status: "investigating",
        message: expect.stringContaining("Escalated") as unknown,
      }),
    ]);
    expect(await incidents.listIncidentsForMonitor(database.db, monitor.id)).toHaveLength(1);
  });
});

describe("delivery semantics", () => {
  it("a duplicate delivery changes no counter and writes no event", async () => {
    const monitor = await createHttpMonitor(database, projectId);
    await recordAll([failure(monitor.id, 0), failure(monitor.id, 1)]);
    const duplicate = await record(failure(monitor.id, 1));

    expect(duplicate).toMatchObject({
      inserted: false,
      evaluated: false,
      transition: null,
      events: [],
    });
    expect((await reload(monitor)).consecutiveFailures).toBe(2);
  });

  it("a late result for an older run is stored but not evaluated", async () => {
    const monitor = await createHttpMonitor(database, projectId);
    await recordAll([failure(monitor.id, 5), failure(monitor.id, 6)]);
    const late = await record(failure(monitor.id, 1));

    expect(late).toMatchObject({ inserted: true, evaluated: false, transition: null });
    expect(await reload(monitor)).toMatchObject({
      currentStatus: "UP",
      consecutiveFailures: 2,
      lastEvaluatedFor: minute(6),
    });
  });

  it("serialises concurrent results for one monitor: one incident, one opened event", async () => {
    const monitor = await createHttpMonitor(database, projectId, {
      regions: ["default", "eu", "us", "ap", "sa"],
    });
    const settled = await Promise.all(
      ["default", "eu", "us", "ap", "sa"].map((region) => record(failure(monitor.id, 0, region))),
    );

    expect(settled.filter((check) => check.transition !== null)).toHaveLength(1);
    expect(await incidents.listIncidentsForMonitor(database.db, monitor.id)).toHaveLength(1);
    expect(await eventTypes(monitor.id)).toEqual(["opened"]);
    expect((await reload(monitor)).consecutiveFailures).toBe(5);
  });

  it("returns monitor_not_found for a deleted monitor", async () => {
    const monitor = await createHttpMonitor(database, projectId);
    await monitors.deleteMonitor(database.db, monitor.id);
    expect(await checkResults.recordCheckResult(database.db, failure(monitor.id, 0))).toEqual({
      ok: false,
      error: { kind: "monitor_not_found" },
    });
  });

  it("ignores results for a paused monitor", async () => {
    const monitor = await createHttpMonitor(database, projectId);
    await monitors.pauseMonitor(database.db, monitor.id, minute(600));
    await recordAll([failure(monitor.id, 0), failure(monitor.id, 1), failure(monitor.id, 2)]);

    expect(await reload(monitor)).toMatchObject({
      currentStatus: "PAUSED",
      consecutiveFailures: 0,
    });
    expect(await incidents.listIncidentsForMonitor(database.db, monitor.id)).toEqual([]);
  });
});

describe("maintenance windows (§5.5)", () => {
  it("records results inside a window but opens no incident and notifies nothing", async () => {
    const monitor = await createHttpMonitor(database, projectId);
    await database.pool.query(
      `INSERT INTO maintenance_windows (monitor_id, title, starts_at, ends_at) VALUES ($1, 'DB upgrade', $2, $3)`,
      [monitor.id, minute(0), minute(10)],
    );
    const inside = await recordAll([0, 1, 2, 3, 4].map((n) => failure(monitor.id, n)));

    expect(inside.every((check) => check.inserted && check.transition === null)).toBe(true);
    const { rows } = await database.pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM check_results WHERE monitor_id = $1",
      [monitor.id],
    );
    expect(rows[0]?.count).toBe(5);
    expect(await incidents.listIncidentsForMonitor(database.db, monitor.id)).toEqual([]);
    expect(await eventTypes(monitor.id)).toEqual([]);
    expect(await reload(monitor)).toMatchObject({ currentStatus: "UP", consecutiveFailures: 5 });

    // Still failing after the window: the first check after it opens the incident.
    const after = await record(failure(monitor.id, 10));
    expect(after.transition).toEqual({ from: "UP", to: "DOWN" });
    expect(await eventTypes(monitor.id)).toEqual(["opened"]);
  });
});

describe("flap suppression (§5.3)", () => {
  it("a monitor flapping 5 times in 30 minutes enters suppression with one alert", async () => {
    const monitor = await createHttpMonitor(database, projectId, {
      failureThreshold: 1,
      recoveryThreshold: 1,
    });
    // DOWN, UP, DOWN, UP, DOWN at minutes 0–4, then two more flips while suppressed.
    await recordAll([
      failure(monitor.id, 0),
      success(monitor.id, 1),
      failure(monitor.id, 2),
      success(monitor.id, 3),
      failure(monitor.id, 4),
      success(monitor.id, 5),
      failure(monitor.id, 6),
    ]);

    const current = await reload(monitor);
    expect(current.flappingUntil).toEqual(
      new Date(failure(monitor.id, 4).executedAt.getTime() + 3_600_000),
    );
    expect(current.recentFlips).toHaveLength(7);
    expect(await eventTypes(monitor.id)).toEqual([
      "opened",
      "resolved",
      "opened",
      "resolved",
      "flapping_detected",
    ]);
    // Incidents are still recorded while flapping: four opened, three resolved, one open.
    const history = await incidents.listIncidentsForMonitor(database.db, monitor.id);
    expect(history).toHaveLength(4);
    expect(history.filter((incident) => incident.status === "open")).toHaveLength(1);
  });
});

describe("operator actions", () => {
  async function openOutage(): Promise<{ monitor: Monitor; incidentId: string }> {
    const monitor = await createHttpMonitor(database, projectId);
    const [, , opened] = await recordAll([
      failure(monitor.id, 0),
      failure(monitor.id, 1),
      failure(monitor.id, 2),
    ]);
    return { monitor, incidentId: opened?.incident?.id ?? "" };
  }

  it("posts public updates and resolves manually with a resolved event", async () => {
    const { monitor, incidentId } = await openOutage();
    const investigating = await incidents.postIncidentUpdate(
      database.db,
      incidentId,
      { status: "identified", message: "Bad deploy; rolling back." },
      minute(3),
    );
    expect(investigating).toMatchObject({
      ok: true,
      value: { incident: { status: "open" }, events: [] },
    });

    const resolved = await incidents.postIncidentUpdate(
      database.db,
      incidentId,
      { status: "resolved", message: "Rolled back." },
      minute(12),
    );
    expect(resolved).toMatchObject({
      ok: true,
      value: { incident: { status: "resolved", resolvedAt: minute(12) } },
    });
    expect(await eventTypes(monitor.id)).toEqual(["opened", "resolved"]);

    // A post-mortem note on a resolved incident neither reopens it nor notifies.
    const note = await incidents.postIncidentUpdate(database.db, incidentId, {
      status: "resolved",
      message: "Post-mortem published.",
    });
    expect(note).toMatchObject({
      ok: true,
      value: { incident: { status: "resolved" }, events: [] },
    });
    expect(await incidents.listIncidentUpdates(database.db, incidentId)).toHaveLength(3);
  });

  it("an automatic recovery after a manual resolution does nothing", async () => {
    const { monitor, incidentId } = await openOutage();
    await incidents.postIncidentUpdate(
      database.db,
      incidentId,
      { status: "resolved", message: "Fixed." },
      minute(3),
    );
    const [, recovered] = await recordAll([success(monitor.id, 4), success(monitor.id, 5)]);

    expect(recovered).toMatchObject({
      transition: { from: "DOWN", to: "UP" },
      incident: null,
      events: [],
    });
    expect(await eventTypes(monitor.id)).toEqual(["opened", "resolved"]);
  });

  it("returns incident_not_found for an unknown incident", async () => {
    expect(
      await incidents.postIncidentUpdate(database.db, "00000000-0000-4000-8000-000000000000", {
        status: "identified",
        message: "x",
      }),
    ).toEqual({ ok: false, error: { kind: "incident_not_found" } });
  });

  it("acknowledgement is idempotent: the first timestamp wins", async () => {
    const { incidentId } = await openOutage();
    await incidents.acknowledgeIncident(database.db, incidentId, minute(4));
    const again = await incidents.acknowledgeIncident(database.db, incidentId, minute(9));
    expect(again?.acknowledgedAt).toEqual(minute(4));
  });
});

describe("notification outbox", () => {
  it("relays only stale unpublished events, to one claimer at a time", async () => {
    const { pool } = database;
    const monitor = await createHttpMonitor(database, projectId);
    const opened = (
      await recordAll([failure(monitor.id, 0), failure(monitor.id, 1), failure(monitor.id, 2)])
    )[2];
    const [event] = opened?.events ?? [];
    if (event === undefined) throw new Error("no event recorded");

    expect(await incidents.claimStaleEvents(database.db, 30_000, 10)).toEqual([]);
    await pool.query("UPDATE incident_events SET created_at = now() - interval '1 minute'");

    const claims = await database.db.transaction(async (tx) => {
      const mine = await incidents.claimStaleEvents(tx, 30_000, 10);
      const theirs = await database.db.transaction((other) =>
        incidents.claimStaleEvents(other, 30_000, 10),
      );
      return { mine, theirs };
    });
    expect(claims.mine.map((claimed) => claimed.id)).toEqual([event.id]);
    expect(claims.theirs).toEqual([]);

    await incidents.markEventsPublished(database.db, [event.id], minute(30));
    await incidents.markEventsPublished(database.db, [event.id], minute(40));
    expect(await incidents.claimStaleEvents(database.db, 30_000, 10)).toEqual([]);
    const { rows } = await pool.query<{ published_at: Date }>(
      "SELECT published_at FROM incident_events",
    );
    expect(rows[0]?.published_at).toEqual(minute(30));
  });
});
