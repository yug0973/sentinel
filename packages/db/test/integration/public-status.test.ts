/**
 * The public status page's reads against real Postgres: published-only
 * lookup by slug and custom domain, monitor status inputs, 90 days of
 * region-merged daily rollups, hourly latency, and incidents with updates.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { unwrap } from "@sentinel/core";
import {
  checkResultsDaily,
  checkResultsHourly,
  incidentUpdates,
  maintenance,
  publicStatus,
  statusPages,
  type Monitor,
  type StatusPage,
} from "../../src/index.js";
import { incidents } from "../../src/schema/index.js";
import {
  createFixture,
  createHttpMonitor,
  createTestDatabase,
  type Fixture,
  type TestDatabase,
} from "../support/index.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const NOW = new Date("2026-12-21T12:30:00.000Z");
const TODAY = new Date("2026-12-21T00:00:00.000Z");
const daysAgo = (days: number) => new Date(TODAY.getTime() - days * DAY_MS);

let database: TestDatabase;
let owner: Fixture;
let api: Monitor;
let web: Monitor;
let page: StatusPage;

beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
  owner = await createFixture(database, "owner@example.com");
  api = await createHttpMonitor(database, owner.project.id, { name: "API" }, NOW);
  web = await createHttpMonitor(database, owner.project.id, { name: "Web" }, NOW);
  page = unwrap(
    await statusPages.createStatusPage(
      database.db,
      owner.project.id,
      { slug: "acme", title: "Acme status", published: true, customDomain: "status.acme.test" },
      [
        { monitorId: web.id, displayName: "Website", sortOrder: 1, groupName: "Public" },
        { monitorId: api.id, displayName: "Public API", sortOrder: 0, groupName: null },
      ],
    ),
  ).page;
});

describe("finding a page", () => {
  it("finds a published page by slug and by its custom domain, in any case, with a port", async () => {
    expect((await publicStatus.findPublishedBySlug(database.db, "acme"))?.id).toBe(page.id);
    expect(
      (await publicStatus.findPublishedByDomain(database.db, "Status.ACME.test:443"))?.id,
    ).toBe(page.id);
    expect(await publicStatus.findPublishedByDomain(database.db, "other.test")).toBeNull();
    expect(await publicStatus.findPublishedByDomain(database.db, "")).toBeNull();
  });

  it("hides drafts", async () => {
    await database.pool.query("UPDATE status_pages SET published = false");
    expect(await publicStatus.findPublishedBySlug(database.db, "acme")).toBeNull();
    expect(await publicStatus.findPublishedByDomain(database.db, "status.acme.test")).toBeNull();
  });
});

describe("markCustomDomainVerified", () => {
  it("records the first verification and keeps it", async () => {
    await publicStatus.markCustomDomainVerified(database.db, page.id, NOW);
    await publicStatus.markCustomDomainVerified(
      database.db,
      page.id,
      new Date(NOW.getTime() + HOUR_MS),
    );
    const found = await publicStatus.findPublishedBySlug(database.db, "acme");
    expect(found?.customDomainVerifiedAt).toEqual(NOW);
  });
});

describe("pageMonitors", () => {
  it("lists monitors in display order with their status inputs", async () => {
    await database.pool.query(
      `UPDATE monitors SET current_status = 'DOWN', flapping_until = $2 WHERE id = $1`,
      [api.id, new Date(NOW.getTime() + HOUR_MS)],
    );
    await database.pool.query(`UPDATE monitors SET paused_until = $2 WHERE id = $1`, [
      web.id,
      new Date(NOW.getTime() + HOUR_MS),
    ]);
    const listed = await publicStatus.pageMonitors(database.db, page.id, NOW);
    expect(listed).toEqual([
      {
        monitorId: api.id,
        displayName: "Public API",
        groupName: null,
        status: "DOWN",
        paused: false,
        flapping: true,
        inMaintenance: false,
      },
      {
        monitorId: web.id,
        displayName: "Website",
        groupName: "Public",
        status: "UP",
        paused: true,
        flapping: false,
        inMaintenance: false,
      },
    ]);
  });

  it("marks a monitor in a maintenance window that covers now", async () => {
    await maintenance.createMaintenanceWindow(database.db, {
      monitorId: api.id,
      title: "Upgrade",
      startsAt: new Date(NOW.getTime() - HOUR_MS),
      endsAt: new Date(NOW.getTime() + HOUR_MS),
    });
    await maintenance.createMaintenanceWindow(database.db, {
      monitorId: web.id,
      title: "Later",
      startsAt: new Date(NOW.getTime() + HOUR_MS),
      endsAt: new Date(NOW.getTime() + 2 * HOUR_MS),
    });
    const listed = await publicStatus.pageMonitors(database.db, page.id, NOW);
    expect(listed.map((monitor) => monitor.inMaintenance)).toEqual([true, false]);
  });
});

describe("dailyHistory", () => {
  it("returns 90 days ending today, regions summed, gaps as zeros, nothing from raw results", async () => {
    await database.db.insert(checkResultsDaily).values([
      {
        monitorId: api.id,
        bucket: TODAY,
        region: "eu",
        total: 10,
        successCount: 9,
        degradedCount: 0,
        failureCount: 1,
      },
      {
        monitorId: api.id,
        bucket: TODAY,
        region: "us",
        total: 10,
        successCount: 10,
        degradedCount: 0,
        failureCount: 0,
      },
      {
        monitorId: api.id,
        bucket: daysAgo(89),
        region: "eu",
        total: 5,
        successCount: 4,
        degradedCount: 1,
        failureCount: 0,
      },
      // Outside the window on both sides.
      {
        monitorId: api.id,
        bucket: daysAgo(90),
        region: "eu",
        total: 7,
        successCount: 7,
        degradedCount: 0,
        failureCount: 0,
      },
      {
        monitorId: api.id,
        bucket: new Date(TODAY.getTime() + DAY_MS),
        region: "eu",
        total: 7,
        successCount: 7,
        degradedCount: 0,
        failureCount: 0,
      },
    ]);
    const history = await publicStatus.dailyHistory(database.db, [api.id, web.id], 90, NOW);

    const apiDays = history.get(api.id) ?? [];
    expect(apiDays).toHaveLength(90);
    expect(apiDays[0]).toEqual({
      day: daysAgo(89),
      total: 5,
      successCount: 4,
      degradedCount: 1,
      failureCount: 0,
    });
    expect(apiDays[89]).toEqual({
      day: TODAY,
      total: 20,
      successCount: 19,
      degradedCount: 0,
      failureCount: 1,
    });
    expect(apiDays.slice(1, 89).every((day) => day.total === 0)).toBe(true);
    expect(history.get(web.id)?.every((day) => day.total === 0)).toBe(true);
  });

  it("sums hourly rollups for days the daily rollup has not reached, and prefers daily rows", async () => {
    const hour = (day: Date, h: number) => new Date(day.getTime() + h * HOUR_MS);
    const hourly = (
      monitorId: string,
      bucket: Date,
      region: string,
      total: number,
      failures: number,
    ) => ({
      monitorId,
      bucket,
      region,
      total,
      successCount: total - failures,
      degradedCount: 0,
      failureCount: failures,
    });
    await database.db.insert(checkResultsHourly).values([
      // Today so far: no daily row yet, so these two regions and hours add up.
      hourly(web.id, hour(TODAY, 0), "eu", 60, 1),
      hourly(web.id, hour(TODAY, 0), "us", 60, 0),
      hourly(web.id, hour(TODAY, 11), "eu", 60, 2),
      // Yesterday: the daily row exists and wins over these hours.
      hourly(web.id, hour(daysAgo(1), 5), "eu", 60, 60),
      // Older than the window.
      hourly(web.id, hour(daysAgo(90), 5), "eu", 60, 0),
    ]);
    await database.db.insert(checkResultsDaily).values({
      monitorId: web.id,
      bucket: daysAgo(1),
      region: "eu",
      total: 1440,
      successCount: 1440,
      degradedCount: 0,
      failureCount: 0,
    });

    const days =
      (await publicStatus.dailyHistory(database.db, [web.id], 90, NOW)).get(web.id) ?? [];

    expect(days[89]).toEqual({
      day: TODAY,
      total: 180,
      successCount: 177,
      degradedCount: 0,
      failureCount: 3,
    });
    expect(days[88]).toEqual({
      day: daysAgo(1),
      total: 1440,
      successCount: 1440,
      degradedCount: 0,
      failureCount: 0,
    });
    expect(days.slice(0, 88).every((day) => day.total === 0)).toBe(true);
  });

  it("returns nothing for no monitors", async () => {
    expect((await publicStatus.dailyHistory(database.db, [], 90, NOW)).size).toBe(0);
  });
});

describe("recentLatency", () => {
  it("weights each hour's median by its checks over the last 24 hours", async () => {
    const thisHour = new Date("2026-12-21T12:00:00.000Z");
    await database.db.insert(checkResultsHourly).values([
      {
        monitorId: api.id,
        bucket: thisHour,
        region: "eu",
        total: 30,
        successCount: 30,
        degradedCount: 0,
        failureCount: 0,
        p50Ms: 100,
      },
      {
        monitorId: api.id,
        bucket: new Date(thisHour.getTime() - 23 * HOUR_MS),
        region: "eu",
        total: 10,
        successCount: 10,
        degradedCount: 0,
        failureCount: 0,
        p50Ms: 200,
      },
      // A bucket of failures only has no median and doesn't dilute the mean.
      {
        monitorId: api.id,
        bucket: new Date(thisHour.getTime() - HOUR_MS),
        region: "eu",
        total: 5,
        successCount: 0,
        degradedCount: 0,
        failureCount: 5,
        p50Ms: null,
      },
      // 24 hours back is outside the window.
      {
        monitorId: api.id,
        bucket: new Date(thisHour.getTime() - 24 * HOUR_MS),
        region: "eu",
        total: 100,
        successCount: 100,
        degradedCount: 0,
        failureCount: 0,
        p50Ms: 900,
      },
    ]);
    const latency = await publicStatus.recentLatency(database.db, [api.id, web.id], NOW);
    expect(latency.get(api.id)).toBeCloseTo(125, 6);
    expect(latency.get(web.id)).toBeNull();
  });
});

describe("pageIncidents", () => {
  it("lists open incidents first, then those resolved in the window, with updates newest first", async () => {
    const [open] = await database.db
      .insert(incidents)
      .values({ monitorId: api.id, severity: "down", startedAt: new Date(NOW.getTime() - HOUR_MS) })
      .returning();
    const [recent] = await database.db
      .insert(incidents)
      .values({
        monitorId: web.id,
        status: "resolved",
        severity: "degraded",
        startedAt: daysAgo(3),
        resolvedAt: new Date(daysAgo(3).getTime() + 600_000),
        durationSeconds: 600,
      })
      .returning();
    await database.db.insert(incidents).values({
      monitorId: web.id,
      status: "resolved",
      severity: "down",
      startedAt: daysAgo(40),
      resolvedAt: daysAgo(39),
      durationSeconds: 86_400,
    });
    if (open === undefined || recent === undefined) throw new Error("insert returned no row");
    await database.db.insert(incidentUpdates).values([
      {
        incidentId: open.id,
        status: "investigating",
        message: "Looking",
        createdAt: new Date(NOW.getTime() - 50 * 60_000),
      },
      {
        incidentId: open.id,
        status: "identified",
        message: "Found it",
        createdAt: new Date(NOW.getTime() - 10 * 60_000),
      },
    ]);

    const listed = await publicStatus.pageIncidents(database.db, [api.id, web.id], daysAgo(30));
    expect(listed.map((incident) => incident.id)).toEqual([open.id, recent.id]);
    expect(listed[0]?.updates.map((update) => update.message)).toEqual(["Found it", "Looking"]);
    expect(listed[1]).toMatchObject({ severity: "degraded", durationSeconds: 600, updates: [] });
  });

  it("ignores monitors not on the page", async () => {
    expect(await publicStatus.pageIncidents(database.db, [], daysAgo(30))).toEqual([]);
  });
});

describe("normalizeHost", () => {
  it("lowercases and drops the port and a trailing dot", () => {
    expect(publicStatus.normalizeHost(" Status.Acme.TEST.:8443 ")).toBe("status.acme.test");
  });
});
