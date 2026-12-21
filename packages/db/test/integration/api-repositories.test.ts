/**
 * The repositories the API reads and writes through (§8), against real
 * Postgres: sessions, audit, channel management, status pages, maintenance
 * windows, user-scoped incident lists and monitor history.
 */
import { randomBytes } from "node:crypto";
import { createSecretBox, unwrap } from "@sentinel/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  audit,
  channels,
  deliveries,
  incidents,
  maintenance,
  results,
  sessions,
  statusPages,
} from "../../src/index.js";
import {
  createFixture,
  createHttpMonitor,
  createTestDatabase,
  type Fixture,
  type TestDatabase,
} from "../support/index.js";

const box = createSecretBox(randomBytes(32));
const telegram = {
  type: "telegram" as const,
  config: { botToken: "123456789:AAH4bX9kZ2c3d4e5f6g7h8i9j0kLmNoPqRs", chatId: "-100123" },
};

let database: TestDatabase;
let alice: Fixture;
let bob: Fixture;

beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
  alice = await createFixture(database, "alice@example.com");
  bob = await createFixture(database, "bob@example.com");
});

async function openIncident(monitorId: string, startedAt: Date, status = "open") {
  const { rows } = await database.pool.query<{ id: string }>(
    `INSERT INTO incidents (monitor_id, severity, started_at, status, resolved_at, duration_seconds)
     VALUES ($1, 'down', $2, $3::incident_status, CASE WHEN $3::text = 'resolved' THEN $2::timestamptz + interval '5 minutes' END,
             CASE WHEN $3::text = 'resolved' THEN 300 END)
     RETURNING id`,
    [monitorId, startedAt, status],
  );
  return rows[0]?.id ?? "";
}

describe("sessions", () => {
  const day = 86_400_000;

  it("finds only unexpired sessions, with their user", async () => {
    const now = new Date("2026-12-21T10:00:00Z");
    const session = await sessions.createSession(database.db, {
      userId: alice.user.id,
      tokenHash: "hash-a",
      expiresAt: new Date(now.getTime() + day),
      userAgent: "vitest",
      ip: "203.0.113.7",
    });
    expect(await sessions.findActiveSession(database.db, "hash-a", now)).toMatchObject({
      session: { id: session.id, ip: "203.0.113.7" },
      user: { id: alice.user.id, email: "alice@example.com" },
    });
    expect(
      await sessions.findActiveSession(database.db, "hash-a", new Date(now.getTime() + 2 * day)),
    ).toBeNull();
    expect(await sessions.findActiveSession(database.db, "unknown", now)).toBeNull();
  });

  it("rolls expiry forward at most once per interval", async () => {
    const created = new Date("2026-12-21T10:00:00Z");
    await database.pool.query("SET timezone = 'UTC'");
    const session = await sessions.createSession(database.db, {
      userId: alice.user.id,
      tokenHash: "hash-b",
      expiresAt: new Date(created.getTime() + day),
      userAgent: null,
      ip: null,
    });
    await database.pool.query("UPDATE sessions SET last_used_at = $1", [created]);

    const soon = new Date(created.getTime() + 30_000);
    expect(
      await sessions.touchSession(
        database.db,
        session.id,
        new Date(soon.getTime() + 30 * day),
        60_000,
        soon,
      ),
    ).toBeNull();
    const later = new Date(created.getTime() + 120_000);
    expect(
      await sessions.touchSession(
        database.db,
        session.id,
        new Date(later.getTime() + 30 * day),
        60_000,
        later,
      ),
    ).toEqual(new Date(later.getTime() + 30 * day));
  });

  it("revokes other sessions and expired ones", async () => {
    const future = new Date(Date.now() + day);
    const keep = await sessions.createSession(database.db, {
      userId: alice.user.id,
      tokenHash: "k",
      expiresAt: future,
      userAgent: null,
      ip: null,
    });
    await sessions.createSession(database.db, {
      userId: alice.user.id,
      tokenHash: "o",
      expiresAt: future,
      userAgent: null,
      ip: null,
    });
    await sessions.createSession(database.db, {
      userId: bob.user.id,
      tokenHash: "b",
      expiresAt: future,
      userAgent: null,
      ip: null,
    });
    expect(await sessions.deleteOtherSessions(database.db, alice.user.id, keep.id)).toBe(1);
    expect(await sessions.findActiveSession(database.db, "b")).not.toBeNull();

    await sessions.createSession(database.db, {
      userId: bob.user.id,
      tokenHash: "x",
      expiresAt: new Date(Date.now() - 1000),
      userAgent: null,
      ip: null,
    });
    expect(await sessions.deleteExpiredSessions(database.db)).toBe(1);
    await sessions.deleteSession(database.db, keep.id);
    expect(await sessions.findActiveSession(database.db, "k")).toBeNull();
  });
});

describe("audit", () => {
  it("records an entry", async () => {
    await audit.recordAudit(database.db, {
      userId: alice.user.id,
      action: "auth.login_failed",
      entityType: "user",
      entityId: alice.user.id,
      ip: "198.51.100.4",
    });
    const { rows } = await database.pool.query<{ action: string; metadata: unknown }>(
      "SELECT action, metadata FROM audit_log",
    );
    expect(rows).toEqual([{ action: "auth.login_failed", metadata: {} }]);
  });
});

describe("channel management", () => {
  it("stores a masked preview and scopes every operation to the owner", async () => {
    const channel = await channels.createChannel(database.db, box, {
      userId: alice.user.id,
      name: "Ops",
      channel: telegram,
    });
    expect(channel.configPreview).toEqual({ botToken: "••••PqRs", chatId: "-100123" });
    expect(await channels.listChannelsForUser(database.db, alice.user.id)).toHaveLength(1);
    expect(await channels.listChannelsForUser(database.db, bob.user.id)).toEqual([]);
    expect(await channels.findChannelForUser(database.db, bob.user.id, channel.id)).toBeNull();
    expect(
      await channels.updateChannel(database.db, box, bob.user.id, channel.id, { name: "x" }),
    ).toBeNull();
    expect(await channels.deleteChannel(database.db, bob.user.id, channel.id)).toBe(false);
  });

  it("replaces a config write-only and resets verification", async () => {
    const channel = await channels.createChannel(database.db, box, {
      userId: alice.user.id,
      name: "Ops",
      channel: telegram,
    });
    await channels.recordTestResult(
      database.db,
      channel.id,
      null,
      new Date("2026-12-21T10:00:00Z"),
    );
    expect(await channels.findChannelForUser(database.db, alice.user.id, channel.id)).toMatchObject(
      {
        verifiedAt: new Date("2026-12-21T10:00:00Z"),
        lastTestError: null,
      },
    );
    await channels.recordTestResult(database.db, channel.id, "telegram: HTTP 401: Unauthorized");
    expect(
      (await channels.findChannelForUser(database.db, alice.user.id, channel.id))?.lastTestError,
    ).toBe("telegram: HTTP 401: Unauthorized");

    expect(
      await channels.updateChannel(database.db, box, alice.user.id, channel.id, {}),
    ).toMatchObject({ name: "Ops" });
    const replaced = await channels.updateChannel(database.db, box, alice.user.id, channel.id, {
      name: "Slack",
      enabled: false,
      quietHours: { timezone: "UTC", start: "22:00", end: "07:00", holdCritical: false },
      escalationIntervalMinutes: 15,
      maxEscalations: 5,
      channel: { type: "slack", config: { url: "https://hooks.slack.com/services/T0/B0/secret" } },
    });
    expect(replaced).toMatchObject({
      type: "slack",
      name: "Slack",
      enabled: false,
      escalationIntervalMinutes: 15,
      maxEscalations: 5,
      configPreview: { url: "https://hooks.slack.com/••••" },
      verifiedAt: null,
      lastTestError: null,
    });
    expect(replaced === null ? null : channels.openChannelConfig(box, replaced)).toEqual({
      ok: true,
      value: { type: "slack", config: { url: "https://hooks.slack.com/services/T0/B0/secret" } },
    });
    expect(await channels.deleteChannel(database.db, alice.user.id, channel.id)).toBe(true);
  });

  it("links a monitor only to its owner's channels, replacing earlier links", async () => {
    const monitor = await createHttpMonitor(database, alice.project.id);
    const mine = await channels.createChannel(database.db, box, {
      userId: alice.user.id,
      name: "Mine",
      channel: telegram,
    });
    const theirs = await channels.createChannel(database.db, box, {
      userId: bob.user.id,
      name: "Theirs",
      channel: telegram,
    });

    expect(
      await channels.setMonitorChannels(database.db, monitor.id, [
        { channelId: theirs.id, minSeverity: "down" },
      ]),
    ).toEqual({
      ok: false,
      error: { kind: "unknown_channel", channelId: theirs.id },
    });
    expect(
      await channels.setMonitorChannels(database.db, monitor.id, [
        { channelId: mine.id, minSeverity: "down" },
      ]),
    ).toEqual({
      ok: true,
      value: [{ channelId: mine.id, minSeverity: "down" }],
    });
    expect(unwrap(await channels.setMonitorChannels(database.db, monitor.id, []))).toEqual([]);
    expect(await channels.listMonitorChannelLinks(database.db, monitor.id)).toEqual([]);
  });

  it("pages a channel's delivery history newest first", async () => {
    const monitor = await createHttpMonitor(database, alice.project.id);
    const channel = await channels.createChannel(database.db, box, {
      userId: alice.user.id,
      name: "Ops",
      channel: telegram,
    });
    const incidentId = await openIncident(monitor.id, new Date("2026-12-21T09:00:00Z"));
    await deliveries.planDeliveries(
      database.db,
      [0, 1, 2].map((sequence) => ({
        incidentId,
        channelId: channel.id,
        eventType: "escalated" as const,
        sequence,
      })),
    );
    await database.pool.query(
      "UPDATE notification_deliveries SET created_at = now() - make_interval(mins => sequence)",
    );
    const first = await deliveries.listDeliveries(database.db, { channelId: channel.id, limit: 2 });
    expect(first.map((row) => row.sequence)).toEqual([0, 1]);
    const last = first.at(-1);
    const rest = await deliveries.listDeliveries(database.db, {
      channelId: channel.id,
      limit: 2,
      ...(last === undefined ? {} : { before: { createdAt: last.createdAt, id: last.id } }),
    });
    expect(rest.map((row) => row.sequence)).toEqual([2]);
  });
});

describe("status pages", () => {
  it("creates, lists, updates and deletes, with monitors from the page's project only", async () => {
    const api = await createHttpMonitor(database, alice.project.id, { name: "API" });
    const web = await createHttpMonitor(database, alice.project.id, { name: "Web" });
    const foreign = await createHttpMonitor(database, bob.project.id, { name: "Bob" });

    expect(
      await statusPages.createStatusPage(
        database.db,
        alice.project.id,
        { slug: "acme", title: "Acme" },
        [{ monitorId: foreign.id, displayName: "Nope", sortOrder: 0, groupName: null }],
      ),
    ).toEqual({ ok: false, error: { kind: "unknown_monitor", monitorId: foreign.id } });
    await database.pool.query("DELETE FROM status_pages");

    const created = unwrap(
      await statusPages.createStatusPage(
        database.db,
        alice.project.id,
        { slug: "acme", title: "Acme status", customDomain: "status.acme.test" },
        [
          { monitorId: web.id, displayName: "Website", sortOrder: 2, groupName: null },
          { monitorId: api.id, displayName: "API", sortOrder: 1, groupName: "Backend" },
        ],
      ),
    );
    expect(created.monitors.map((entry) => entry.displayName)).toEqual(["API", "Website"]);

    expect(
      await statusPages.createStatusPage(
        database.db,
        bob.project.id,
        { slug: "acme", title: "Dup" },
        [],
      ),
    ).toEqual({
      ok: false,
      error: { kind: "slug_taken" },
    });
    expect(
      await statusPages.createStatusPage(
        database.db,
        bob.project.id,
        { slug: "bob", title: "B", customDomain: "status.acme.test" },
        [],
      ),
    ).toEqual({ ok: false, error: { kind: "custom_domain_taken" } });

    expect(await statusPages.listStatusPagesForUser(database.db, alice.user.id)).toEqual([created]);
    expect(
      await statusPages.findStatusPageForUser(database.db, bob.user.id, created.page.id),
    ).toBeNull();

    await database.pool.query("UPDATE status_pages SET custom_domain_verified_at = now()");
    const verified = await statusPages.findStatusPageForUser(
      database.db,
      alice.user.id,
      created.page.id,
    );
    if (verified === null) throw new Error("page missing");
    const kept = unwrap(
      await statusPages.updateStatusPage(database.db, verified.page, { title: "Acme" }),
    );
    expect(kept.page.customDomainVerifiedAt).not.toBeNull();
    expect(kept.monitors).toHaveLength(2);

    const moved = unwrap(
      await statusPages.updateStatusPage(
        database.db,
        kept.page,
        { customDomain: "status.acme.example" },
        [{ monitorId: api.id, displayName: "API", sortOrder: 0, groupName: null }],
      ),
    );
    expect(moved.page).toMatchObject({
      customDomain: "status.acme.example",
      customDomainVerifiedAt: null,
    });
    expect(moved.monitors.map((entry) => entry.monitorId)).toEqual([api.id]);
    expect(unwrap(await statusPages.updateStatusPage(database.db, moved.page, {})).page.title).toBe(
      "Acme",
    );

    expect(await statusPages.deleteStatusPage(database.db, created.page.id)).toBe(true);
    expect(await statusPages.deleteStatusPage(database.db, created.page.id)).toBe(false);
  });

  it("reports a slug conflict on update", async () => {
    unwrap(
      await statusPages.createStatusPage(
        database.db,
        alice.project.id,
        { slug: "taken", title: "A" },
        [],
      ),
    );
    const other = unwrap(
      await statusPages.createStatusPage(
        database.db,
        alice.project.id,
        { slug: "free", title: "B" },
        [],
      ),
    );
    expect(await statusPages.updateStatusPage(database.db, other.page, { slug: "taken" })).toEqual({
      ok: false,
      error: { kind: "slug_taken" },
    });
  });
});

describe("maintenance windows", () => {
  it("creates, filters and deletes within the owner's monitors", async () => {
    const monitor = await createHttpMonitor(database, alice.project.id);
    const other = await createHttpMonitor(database, alice.project.id, { name: "Other" });
    const now = new Date("2026-12-21T10:00:00Z");
    const past = await maintenance.createMaintenanceWindow(database.db, {
      monitorId: monitor.id,
      title: "Old",
      startsAt: new Date("2026-12-20T00:00:00Z"),
      endsAt: new Date("2026-12-20T01:00:00Z"),
    });
    const upcoming = await maintenance.createMaintenanceWindow(database.db, {
      monitorId: other.id,
      title: "DB upgrade",
      startsAt: new Date("2026-12-22T00:00:00Z"),
      endsAt: new Date("2026-12-22T02:00:00Z"),
    });

    expect(await maintenance.listMaintenanceWindowsForUser(database.db, alice.user.id)).toEqual([
      past,
      upcoming,
    ]);
    expect(
      await maintenance.listMaintenanceWindowsForUser(database.db, alice.user.id, {
        endingAfter: now,
      }),
    ).toEqual([upcoming]);
    expect(
      await maintenance.listMaintenanceWindowsForUser(database.db, alice.user.id, {
        monitorId: monitor.id,
      }),
    ).toEqual([past]);
    expect(await maintenance.listMaintenanceWindowsForUser(database.db, bob.user.id)).toEqual([]);

    expect(
      await maintenance.deleteMaintenanceWindowForUser(database.db, bob.user.id, past.id),
    ).toBe(false);
    expect(
      await maintenance.deleteMaintenanceWindowForUser(database.db, alice.user.id, past.id),
    ).toBe(true);
  });
});

describe("user-scoped incidents", () => {
  it("lists newest first with status filter and keyset cursor, hiding other users'", async () => {
    const monitor = await createHttpMonitor(database, alice.project.id);
    const resolvedId = await openIncident(monitor.id, new Date("2026-12-19T10:00:00Z"), "resolved");
    const middleId = await openIncident(
      (await createHttpMonitor(database, alice.project.id, { name: "B" })).id,
      new Date("2026-12-20T10:00:00Z"),
    );
    const newestId = await openIncident(
      (await createHttpMonitor(database, alice.project.id, { name: "C" })).id,
      new Date("2026-12-21T10:00:00Z"),
    );
    await openIncident(
      (await createHttpMonitor(database, bob.project.id)).id,
      new Date("2026-12-21T11:00:00Z"),
    );

    const page1 = await incidents.listIncidentsForUser(database.db, alice.user.id, { limit: 2 });
    expect(page1.map((row) => row.id)).toEqual([newestId, middleId]);
    const last = page1.at(-1);
    const page2 = await incidents.listIncidentsForUser(database.db, alice.user.id, {
      limit: 2,
      ...(last === undefined ? {} : { before: { startedAt: last.startedAt, id: last.id } }),
    });
    expect(page2.map((row) => row.id)).toEqual([resolvedId]);

    expect(
      (
        await incidents.listIncidentsForUser(database.db, alice.user.id, {
          limit: 10,
          status: "open",
        })
      ).map((row) => row.id),
    ).toEqual([newestId, middleId]);
    expect(
      (
        await incidents.listIncidentsForUser(database.db, alice.user.id, {
          limit: 10,
          monitorId: monitor.id,
        })
      ).map((row) => row.id),
    ).toEqual([resolvedId]);
    await expect(
      incidents.listIncidentsForUser(database.db, alice.user.id, { limit: 0 }),
    ).rejects.toThrow(RangeError);

    expect(await incidents.findIncidentForUser(database.db, alice.user.id, newestId)).toMatchObject(
      { id: newestId },
    );
    expect(await incidents.findIncidentForUser(database.db, bob.user.id, newestId)).toBeNull();
  });
});

describe("monitor history", () => {
  it("pages raw results within a range", async () => {
    const monitor = await createHttpMonitor(database, alice.project.id);
    for (const minute of [0, 1, 2, 3]) {
      await database.pool.query(
        `INSERT INTO check_results (monitor_id, scheduled_for, executed_at, region, outcome, latency_ms)
         VALUES ($1, now() - make_interval(mins => $2), now(), 'default', 'success', 50)`,
        [monitor.id, minute],
      );
    }
    const from = new Date(Date.now() - 2.5 * 60_000);
    const to = new Date(Date.now() + 60_000);
    const page1 = await results.listRawResults(database.db, monitor.id, { from, to, limit: 2 });
    expect(page1).toHaveLength(2);
    const last = page1.at(-1);
    const page2 = await results.listRawResults(database.db, monitor.id, {
      from,
      to,
      limit: 2,
      ...(last === undefined
        ? {}
        : { before: { scheduledFor: last.scheduledFor, region: last.region } }),
    });
    expect(page2).toHaveLength(1);
    await expect(
      results.listRawResults(database.db, monitor.id, { from, to, limit: 0 }),
    ).rejects.toThrow(RangeError);
  });

  it("reads rollups and computes uptime from daily buckets only", async () => {
    const monitor = await createHttpMonitor(database, alice.project.id);
    const now = new Date("2026-12-21T15:00:00Z");
    expect(await results.uptimeSummary(database.db, monitor.id, 30, now)).toEqual({
      days: 30,
      total: 0,
      successCount: 0,
      degradedCount: 0,
      failureCount: 0,
      uptime: null,
    });

    for (const [table, bucket, total, failures] of [
      ["check_results_daily", "2026-12-21T00:00:00Z", 1440, 6],
      ["check_results_daily", "2026-12-20T00:00:00Z", 1440, 0],
      ["check_results_daily", "2026-11-01T00:00:00Z", 1440, 1440],
      ["check_results_hourly", "2026-12-21T14:00:00Z", 60, 6],
    ] as const) {
      await database.pool.query(
        `INSERT INTO ${table} (monitor_id, bucket, region, total, success_count, degraded_count, failure_count)
         VALUES ($1, $2, 'default', $3::int, $3::int - $4::int - 10, 10, $4::int)`,
        [monitor.id, bucket, total, failures],
      );
    }
    const summary = await results.uptimeSummary(database.db, monitor.id, 30, now);
    expect(summary).toMatchObject({ total: 2880, failureCount: 6, degradedCount: 20 });
    expect(summary.uptime).toBeCloseTo(2874 / 2880, 10);
    expect((await results.uptimeSummary(database.db, monitor.id, 1, now)).total).toBe(1440);
    await expect(results.uptimeSummary(database.db, monitor.id, 0, now)).rejects.toThrow(
      RangeError,
    );

    const hourly = await results.listRollups(
      database.db,
      monitor.id,
      "hourly",
      new Date("2026-12-21T00:00:00Z"),
      now,
    );
    expect(hourly.map((row) => row.failureCount)).toEqual([6]);
    const daily = await results.listRollups(
      database.db,
      monitor.id,
      "daily",
      new Date("2026-12-01T00:00:00Z"),
      now,
    );
    expect(daily.map((row) => row.bucket.toISOString())).toEqual([
      "2026-12-20T00:00:00.000Z",
      "2026-12-21T00:00:00.000Z",
    ]);
  });
});
