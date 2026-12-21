/**
 * The pool survives its connections being killed server-side (Postgres
 * restart, failover, DROP DATABASE ... WITH (FORCE)) instead of crashing the
 * process with an unhandled 'error' event.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDatabase, type Database } from "../../src/client.js";
import { createTestDatabase, type TestDatabase } from "../support/index.js";

let owner: TestDatabase;
let database: Database;
const errors: Error[] = [];

beforeAll(async () => {
  owner = await createTestDatabase();
  database = createDatabase({
    url: owner.url,
    applicationName: "sentinel-pool-test",
    onConnectionError: (error) => errors.push(error),
  });
});
afterAll(async () => {
  await database.close();
  await owner.destroy();
});

it("reports a killed idle connection and reconnects on the next query", async () => {
  await database.pool.query("SELECT 1");
  expect(database.pool.idleCount).toBe(1);

  await owner.pool.query(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'sentinel-pool-test'",
  );
  await expect.poll(() => errors.length).toBe(1);
  expect(errors[0]).toMatchObject({ code: "57P01" });

  const { rows } = await database.pool.query<{ ok: number }>("SELECT 1 AS ok");
  expect(rows).toEqual([{ ok: 1 }]);
});
