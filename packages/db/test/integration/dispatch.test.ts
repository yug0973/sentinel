import { randomUUID } from "node:crypto";
import { isErr, isOk } from "@sentinel/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "../../src/client.js";
import { recordCheckResult } from "../../src/repositories/check-results.js";
import { claimDueRuns, resumeExpiredPauses } from "../../src/repositories/dispatch.js";
import { deleteMonitor, findMonitorById, pauseMonitor } from "../../src/repositories/monitors.js";
import {
  createFixture,
  createHttpMonitor,
  createTestDatabase,
  type Fixture,
  type TestDatabase,
} from "../support/helpers.js";

let database: TestDatabase;
let fixture: Fixture;

beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
  fixture = await createFixture(database);
});

/** Places a monitor's next run `secondsAgo` before the database's now(), at ms precision. */
async function makeDue(id: string, secondsAgo: number): Promise<Date> {
  const { rows } = await database.pool.query<{ next_run_at: Date }>(
    `UPDATE monitors
       SET next_run_at = date_trunc('milliseconds', now()) - make_interval(secs => $2)
     WHERE id = $1
     RETURNING next_run_at`,
    [id, secondsAgo],
  );
  const [row] = rows;
  if (row === undefined) throw new Error(`monitor ${id} not found`);
  return row.next_run_at;
}

async function nextRunAt(id: string): Promise<Date> {
  const monitor = await findMonitorById(database.db, id);
  if (monitor === null) throw new Error(`monitor ${id} not found`);
  return monitor.nextRunAt;
}

describe("claimDueRuns (§3.3)", () => {
  it("claims a due monitor and advances from the scheduled time, not now (no drift)", async () => {
    const monitor = await createHttpMonitor(database, fixture.project.id, {
      intervalSeconds: 60,
      headers: { "X-Probe": "1" },
      sslWarnDays: 21,
    });
    const dueAt = await makeDue(monitor.id, 5);

    const [run, ...rest] = await claimDueRuns(database.db, 10);
    expect(rest).toEqual([]);
    expect(run).toMatchObject({
      monitorId: monitor.id,
      intervalSeconds: 60,
      scheduledFor: dueAt,
      dueAt,
      clamped: false,
      regions: ["default"],
      monitor: {
        type: "http",
        target: "https://example.com/",
        method: "GET",
        headers: { "X-Probe": "1" },
        expectedStatusCodes: [200],
        sslWarnDays: 21,
      },
    });
    expect(run?.claimedAt.getTime()).toBeGreaterThanOrEqual(dueAt.getTime() + 5_000);
    expect((await nextRunAt(monitor.id)).getTime()).toBe(dueAt.getTime() + 60_000);
    expect(await claimDueRuns(database.db, 10)).toEqual([]);
  });

  it("ignores monitors that are not due, disabled or paused", async () => {
    const future = await createHttpMonitor(database, fixture.project.id);
    const disabled = await createHttpMonitor(database, fixture.project.id, { enabled: false });
    const paused = await createHttpMonitor(database, fixture.project.id);
    await makeDue(disabled.id, 1);
    await makeDue(paused.id, 1);
    await pauseMonitor(database.db, paused.id, new Date(Date.now() + 3_600_000));

    expect(await claimDueRuns(database.db, 10)).toEqual([]);
    expect(future.nextRunAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("claims at most batchSize, most overdue first", async () => {
    const monitors = await Promise.all(
      [10, 30, 20].map(async (secondsAgo) => {
        const monitor = await createHttpMonitor(database, fixture.project.id);
        await makeDue(monitor.id, secondsAgo);
        return { id: monitor.id, secondsAgo };
      }),
    );
    const claimed = await claimDueRuns(database.db, 2);
    const order = [...monitors].sort((a, b) => b.secondsAgo - a.secondsAgo).map((m) => m.id);
    expect(claimed.map((run) => run.monitorId)).toEqual(order.slice(0, 2));
  });

  it("clamps a backlog older than three intervals into one run from now (no backlog storm)", async () => {
    const monitor = await createHttpMonitor(database, fixture.project.id, { intervalSeconds: 30 });
    const dueAt = await makeDue(monitor.id, 600); // a 10-minute dispatcher outage

    const [run] = await claimDueRuns(database.db, 10);
    expect(run?.clamped).toBe(true);
    expect(run?.dueAt).toEqual(dueAt);
    // Scheduled at the claim instant (now(), truncated to milliseconds).
    expect(
      Math.abs((run?.scheduledFor.getTime() ?? 0) - (run?.claimedAt.getTime() ?? 0)),
    ).toBeLessThanOrEqual(1);
    expect((await nextRunAt(monitor.id)).getTime()).toBe(
      (run?.scheduledFor.getTime() ?? 0) + 30_000,
    );
    // The 19 stale runs are abandoned, not replayed.
    expect(await claimDueRuns(database.db, 10)).toEqual([]);
  });

  it("catches up run by run inside the clamp window", async () => {
    const monitor = await createHttpMonitor(database, fixture.project.id, { intervalSeconds: 30 });
    const dueAt = await makeDue(monitor.id, 65); // just over two intervals behind

    const first = await claimDueRuns(database.db, 10);
    const second = await claimDueRuns(database.db, 10);
    const third = await claimDueRuns(database.db, 10);
    const fourth = await claimDueRuns(database.db, 10);

    expect([...first, ...second, ...third].map((run) => run.scheduledFor.getTime())).toEqual([
      dueAt.getTime(),
      dueAt.getTime() + 30_000,
      dueAt.getTime() + 60_000,
    ]);
    expect([...first, ...second, ...third].every((run) => !run.clamped)).toBe(true);
    expect(fourth).toEqual([]);
  });

  it("gives concurrent claimers disjoint rows that together cover every due monitor", async () => {
    const ids = await Promise.all(
      Array.from({ length: 60 }, async () => {
        const monitor = await createHttpMonitor(database, fixture.project.id);
        await makeDue(monitor.id, 1);
        return monitor.id;
      }),
    );
    const claimers = Array.from({ length: 5 }, () =>
      createDatabase({ url: database.url, maxConnections: 1 }),
    );
    try {
      const claimed = (
        await Promise.all(
          claimers.map((claimer) =>
            claimer.db.transaction(async (tx) => {
              const runs = await claimDueRuns(tx, 15);
              // Hold the locks briefly so the claimers genuinely overlap.
              await tx.execute(sql`SELECT pg_sleep(0.05)`);
              return runs;
            }),
          ),
        )
      ).flat();
      const claimedIds = claimed.map((run) => run.monitorId);
      expect(new Set(claimedIds).size).toBe(claimedIds.length);
      expect(new Set(claimedIds)).toEqual(new Set(ids));
    } finally {
      await Promise.all(claimers.map((claimer) => claimer.close()));
    }
  });
});

describe("resumeExpiredPauses", () => {
  it("resumes only expired pauses, at the monitor's jitter phase after now", async () => {
    const expired = await createHttpMonitor(database, fixture.project.id, { intervalSeconds: 60 });
    const active = await createHttpMonitor(database, fixture.project.id);
    await pauseMonitor(database.db, expired.id, new Date(Date.now() - 1_000));
    await pauseMonitor(database.db, active.id, new Date(Date.now() + 3_600_000));
    await database.pool.query("UPDATE monitors SET consecutive_failures = 4 WHERE id = $1", [
      expired.id,
    ]);

    const before = Date.now();
    expect(await resumeExpiredPauses(database.db)).toEqual([expired.id]);

    const resumed = await findMonitorById(database.db, expired.id);
    expect(resumed).toMatchObject({
      pausedUntil: null,
      currentStatus: "UP",
      consecutiveFailures: 0,
    });
    const next = resumed?.nextRunAt.getTime() ?? 0;
    expect(next).toBeGreaterThan(before - 1_000);
    expect(next).toBeLessThanOrEqual(before + 61_000);
    expect(next % 60_000).toBe(expired.jitterOffsetMs);

    expect((await findMonitorById(database.db, active.id))?.currentStatus).toBe("PAUSED");
    expect(await resumeExpiredPauses(database.db)).toEqual([]);
  });
});

describe("recordCheckResult", () => {
  function result(monitorId: string, scheduledFor: Date, executedAt: Date) {
    return {
      monitorId,
      scheduledFor,
      executedAt,
      region: "default",
      outcome: "success" as const,
      statusCode: 200,
      latencyMs: 42,
    };
  }

  it("writes once per (monitor, scheduled_for, region) and stamps last_checked_at once", async () => {
    const monitor = await createHttpMonitor(database, fixture.project.id);
    const scheduledFor = new Date(Date.now() - 1_000);
    const executedAt = new Date();

    const first = await recordCheckResult(
      database.db,
      result(monitor.id, scheduledFor, executedAt),
    );
    const duplicate = await recordCheckResult(
      database.db,
      result(monitor.id, scheduledFor, new Date(executedAt.getTime() + 5_000)),
    );

    expect(first).toMatchObject({ ok: true, value: { inserted: true } });
    expect(duplicate).toMatchObject({ ok: true, value: { inserted: false } });
    expect((await findMonitorById(database.db, monitor.id))?.lastCheckedAt).toEqual(executedAt);
    const { rows } = await database.pool.query<{ count: number }>(
      "SELECT count(*) FROM check_results WHERE monitor_id = $1",
      [monitor.id],
    );
    expect(rows[0]?.count).toBe(1);
  });

  it("never moves last_checked_at backwards for a late, older run", async () => {
    const monitor = await createHttpMonitor(database, fixture.project.id);
    const now = Date.now();
    await recordCheckResult(database.db, result(monitor.id, new Date(now - 1_000), new Date(now)));
    await recordCheckResult(
      database.db,
      result(monitor.id, new Date(now - 61_000), new Date(now - 30_000)),
    );
    expect((await findMonitorById(database.db, monitor.id))?.lastCheckedAt).toEqual(new Date(now));
  });

  it("reports a monitor deleted after dispatch instead of throwing", async () => {
    const monitor = await createHttpMonitor(database, fixture.project.id);
    await deleteMonitor(database.db, monitor.id);
    const outcome = await recordCheckResult(
      database.db,
      result(monitor.id, new Date(), new Date()),
    );
    expect(isErr(outcome) && outcome.error.kind).toBe("monitor_not_found");
    expect(isOk(outcome)).toBe(false);
  });

  it("accepts any region as a distinct run", async () => {
    const monitor = await createHttpMonitor(database, fixture.project.id);
    const scheduledFor = new Date(Date.now() - 1_000);
    for (const region of ["default", `region-${randomUUID().slice(0, 4)}`]) {
      const outcome = await recordCheckResult(database.db, {
        ...result(monitor.id, scheduledFor, new Date()),
        region,
      });
      expect(outcome).toMatchObject({ ok: true, value: { inserted: true } });
    }
  });
});
