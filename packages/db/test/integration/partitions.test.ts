import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PARTITION_LOOKAHEAD_DAYS,
  dropCheckResultPartitionsBefore,
  ensureCheckResultPartitions,
  listCheckResultPartitions,
  maintainCheckResultPartitions,
  utcDay,
} from "../../src/repositories/partitions.js";
import { insertCheckResult } from "../../src/repositories/check-results.js";
import {
  createFixture,
  createHttpMonitor,
  createTestDatabase,
  type TestDatabase,
} from "../support/helpers.js";

const DAY_MS = 86_400_000;
const partitionName = (instant: Date) => `check_results_p${utcDay(instant).replaceAll("-", "")}`;

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(async () => {
  await database.destroy();
});

describe("check_results partition maintenance", () => {
  it("creates tomorrow's partition when it is missing", async () => {
    const tomorrow = new Date(Date.now() + DAY_MS);
    // Simulate the window having rolled forward: remove tomorrow, then maintain.
    await database.pool.query(
      `ALTER TABLE check_results DETACH PARTITION ${partitionName(tomorrow)}`,
    );
    await database.pool.query(`DROP TABLE ${partitionName(tomorrow)}`);

    const report = await maintainCheckResultPartitions(database.db);

    expect(report.created).toContain(partitionName(tomorrow));
    const days = (await listCheckResultPartitions(database.db)).map((p) => p.day);
    expect(days).toContain(utcDay(tomorrow));
  });

  it("keeps the configured look-ahead as time advances", async () => {
    const future = new Date(Date.now() + 20 * DAY_MS);

    const report = await maintainCheckResultPartitions(database.db, future);

    expect(report.created).toContain(partitionName(future));
    expect(report.created).toContain(
      partitionName(new Date(future.getTime() + PARTITION_LOOKAHEAD_DAYS * DAY_MS)),
    );
    // Everything older than seven days before `future` is gone.
    const remaining = await listCheckResultPartitions(database.db);
    const cutoff = utcDay(new Date(future.getTime() - 7 * DAY_MS));
    expect(remaining.every((partition) => partition.day >= cutoff)).toBe(true);
  });

  it("is idempotent", async () => {
    await ensureCheckResultPartitions(database.db, new Date(), 3);
    expect(await ensureCheckResultPartitions(database.db, new Date(), 3)).toEqual([]);
  });

  it("is safe under concurrent callers (N dispatchers)", async () => {
    const start = new Date(Date.now() + 60 * DAY_MS);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => ensureCheckResultPartitions(database.db, start, 4)),
    );
    const created = results.flat();
    expect(created).toHaveLength(4);
    expect(new Set(created).size).toBe(4);
  });

  it("routes each result into the partition for its scheduled UTC day", async () => {
    const { project } = await createFixture(database);
    const monitor = await createHttpMonitor(database, project.id);
    const scheduledFor = new Date();

    await insertCheckResult(database.db, {
      monitorId: monitor.id,
      scheduledFor,
      executedAt: scheduledFor,
      region: "default",
      outcome: "success",
      statusCode: 200,
      latencyMs: 120,
    });

    const { rows } = await database.pool.query<{ partition: string }>(
      "SELECT tableoid::regclass::text AS partition FROM check_results WHERE monitor_id = $1",
      [monitor.id],
    );
    expect(rows).toEqual([{ partition: partitionName(scheduledFor) }]);
  });

  it("rejects a result for a day with no partition rather than silently misfiling it", async () => {
    const { project } = await createFixture(database);
    const monitor = await createHttpMonitor(database, project.id);
    const farFuture = new Date(Date.now() + 400 * DAY_MS);

    await expect(
      insertCheckResult(database.db, {
        monitorId: monitor.id,
        scheduledFor: farFuture,
        executedAt: farFuture,
        region: "default",
        outcome: "success",
      }),
    ).rejects.toThrow();
  });

  it("drops partitions before a cutoff and reports them", async () => {
    const past = new Date(Date.now() - 30 * DAY_MS);
    await ensureCheckResultPartitions(database.db, past, 2);

    const dropped = await dropCheckResultPartitionsBefore(
      database.db,
      new Date(past.getTime() + 2 * DAY_MS),
    );

    expect(dropped).toEqual([
      partitionName(past),
      partitionName(new Date(past.getTime() + DAY_MS)),
    ]);
    const days = (await listCheckResultPartitions(database.db)).map((p) => p.day);
    expect(days).not.toContain(utcDay(past));
  });

  it("rejects an out-of-range day count", async () => {
    await expect(ensureCheckResultPartitions(database.db, new Date(), 0)).rejects.toMatchObject({
      // Drizzle wraps the driver error; the database's message is on cause.
      cause: { message: expect.stringMatching(/p_days must be between 1 and 366/) as unknown },
    });
  });
});
