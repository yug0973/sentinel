import { verify } from "@node-rs/argon2";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listMonitorsForProject } from "../../src/repositories/monitors.js";
import { findUserByEmail } from "../../src/repositories/users.js";
import { SEED_EMAIL, SEED_MONITORS, seed } from "../../src/seed.js";
import { createTestDatabase, type TestDatabase } from "../support/helpers.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(async () => {
  await database.destroy();
});

describe("seed", () => {
  it("inserts a user, a project and three monitors", async () => {
    const report = await seed(database.db);

    expect(report.monitorsCreated).toBe(3);
    expect(report.generatedPassword).toMatch(/^[A-Za-z0-9_-]{24}$/);

    const user = await findUserByEmail(database.db, SEED_EMAIL);
    expect(user?.id).toBe(report.userId);
    // Argon2id with the spec's parameters, and the shown password verifies.
    expect(user?.passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verify(user?.passwordHash ?? "", report.generatedPassword ?? "")).toBe(true);

    const monitors = await listMonitorsForProject(database.db, report.projectId);
    expect(monitors.map((m) => m.name).sort()).toEqual(SEED_MONITORS.map((m) => m.name).sort());
    expect(new Set(monitors.map((m) => m.type))).toEqual(new Set(["http", "keyword", "ssl"]));
  });

  it("is idempotent: a second run creates nothing and keeps the password", async () => {
    const before = await findUserByEmail(database.db, SEED_EMAIL);

    const report = await seed(database.db);

    expect(report).toMatchObject({ monitorsCreated: 0, generatedPassword: null });
    expect((await findUserByEmail(database.db, SEED_EMAIL))?.passwordHash).toBe(
      before?.passwordHash,
    );
    expect(await listMonitorsForProject(database.db, report.projectId)).toHaveLength(3);
  });

  it("restores a monitor that was deleted", async () => {
    const first = await seed(database.db);
    await database.pool.query("DELETE FROM monitors WHERE project_id = $1 AND type = 'ssl'", [
      first.projectId,
    ]);

    expect((await seed(database.db)).monitorsCreated).toBe(1);
  });
});
