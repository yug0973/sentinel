/**
 * Channels, sealed configs and the delivery work table (§6), against real Postgres.
 */
import { randomBytes } from "node:crypto";
import { createSecretBox, type ChannelConfig } from "@sentinel/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { channels, deliveries, incidents, type Channel, type Incident } from "../../src/index.js";
import {
  createFixture,
  createHttpMonitor,
  createTestDatabase,
  type Fixture,
  type TestDatabase,
} from "../support/index.js";

const box = createSecretBox(randomBytes(32));
const telegram: ChannelConfig = {
  type: "telegram",
  config: { botToken: "123456789:AAH4bX9kZ2c3d4e5f6g7h8i9j0kLmNoPqRs", chatId: "-100123" },
};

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

function newChannel(overrides: Partial<channels.NewChannel> = {}): Promise<Channel> {
  return channels.createChannel(database.db, box, {
    userId: fixture.user.id,
    name: "On-call Telegram",
    channel: telegram,
    ...overrides,
  });
}

/** An open incident that started `minutesAgo` minutes before now(). */
async function openIncident(
  monitorId: string,
  minutesAgo: number,
  severity: "down" | "degraded" = "down",
) {
  const { rows } = await database.pool.query<{ id: string }>(
    `INSERT INTO incidents (monitor_id, severity, started_at)
     VALUES ($1, $2, now() - make_interval(mins => $3)) RETURNING id`,
    [monitorId, severity, minutesAgo],
  );
  const incident = await incidents.findIncidentById(database.db, rows[0]?.id ?? "");
  if (incident === null) throw new Error("incident not created");
  return incident;
}

describe("channels", () => {
  it("seals the config at rest and opens it only with the same key and row", async () => {
    const channel = await newChannel();
    const { rows } = await database.pool.query<{ config_encrypted: Buffer }>(
      "SELECT config_encrypted FROM notification_channels WHERE id = $1",
      [channel.id],
    );
    expect(rows[0]?.config_encrypted.toString("utf8")).not.toContain("AAH4bX9k");
    expect(channels.openChannelConfig(box, channel)).toEqual({ ok: true, value: telegram });

    expect(channels.openChannelConfig(createSecretBox(randomBytes(32)), channel)).toEqual({
      ok: false,
      error: "channel config could not be decrypted (authentication_failed)",
    });
    const other = await newChannel({ name: "Other" });
    const swapped = {
      ...other,
      configEncrypted: channel.configEncrypted,
      configIv: channel.configIv,
      configTag: channel.configTag,
    };
    expect(channels.openChannelConfig(box, swapped).ok).toBe(false);
  });

  it("reports a config that no longer matches its schema", async () => {
    const channel = await newChannel();
    const sealed = box.seal(
      JSON.stringify({ botToken: "x" }),
      channels.channelSecretContext(channel.id),
    );
    const broken = {
      ...channel,
      configEncrypted: sealed.ciphertext,
      configIv: sealed.iv,
      configTag: sealed.tag,
    };
    const opened = channels.openChannelConfig(box, broken);
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.error).toMatch(/^channel config is invalid: /);

    const garbage = box.seal("{not json", channels.channelSecretContext(channel.id));
    expect(
      channels.openChannelConfig(box, {
        ...channel,
        configEncrypted: garbage.ciphertext,
        configIv: garbage.iv,
        configTag: garbage.tag,
      }),
    ).toEqual({ ok: false, error: "channel config is not valid JSON" });
  });

  it("lists enabled linked channels with severity floor and owner timezone", async () => {
    const monitor = await createHttpMonitor(database, fixture.project.id);
    const first = await newChannel({
      quietHours: { timezone: "Asia/Kolkata", start: "22:00", end: "07:00", holdCritical: false },
    });
    const second = await newChannel({ name: "Disabled", enabled: false });
    await channels.linkMonitorChannel(database.db, monitor.id, first.id);
    await channels.linkMonitorChannel(database.db, monitor.id, second.id);
    await channels.linkMonitorChannel(database.db, monitor.id, first.id, "down");

    const targets = await channels.listChannelTargets(database.db, monitor.id);
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      minSeverity: "down",
      ownerTimezone: "UTC",
      channel: { id: first.id },
    });
    expect(channels.quietHoursOf(first)).toMatchObject({ timezone: "Asia/Kolkata" });
    expect(channels.quietHoursOf(second)).toBeNull();
  });

  it("applies the severity floor", () => {
    expect(channels.wantsSeverity("degraded", "degraded")).toBe(true);
    expect(channels.wantsSeverity("degraded", "down")).toBe(true);
    expect(channels.wantsSeverity("down", "degraded")).toBe(false);
    expect(channels.wantsSeverity("down", "down")).toBe(true);
  });
});

describe("delivery work", () => {
  async function setup(): Promise<{ channel: Channel; incident: Incident }> {
    const monitor = await createHttpMonitor(database, fixture.project.id);
    const channel = await newChannel();
    await channels.linkMonitorChannel(database.db, monitor.id, channel.id);
    return { channel, incident: await openIncident(monitor.id, 1) };
  }

  it("plans idempotently: a duplicated event plans nothing new", async () => {
    const { channel, incident } = await setup();
    const plan = {
      incidentId: incident.id,
      channelId: channel.id,
      eventType: "opened" as const,
      sequence: 0,
    };
    expect(await deliveries.planDeliveries(database.db, [plan])).toHaveLength(1);
    expect(await deliveries.planDeliveries(database.db, [plan])).toEqual([]);
    expect(await deliveries.planDeliveries(database.db, [])).toEqual([]);
  });

  it("leases due rows to one claimer at a time, and they fall due again after the lease", async () => {
    const { channel, incident } = await setup();
    const [planned] = await deliveries.planDeliveries(database.db, [
      { incidentId: incident.id, channelId: channel.id, eventType: "opened", sequence: 0 },
    ]);
    const id = planned?.id ?? "";

    const [mine, theirs] = await Promise.all([
      deliveries.claimDueDeliveries(database.db, { leaseMs: 60_000, limit: 10 }),
      deliveries.claimDueDeliveries(database.db, { leaseMs: 60_000, limit: 10 }),
    ]);
    expect([...mine, ...theirs].map((delivery) => delivery.id)).toEqual([id]);
    expect(
      await deliveries.claimDueDeliveries(database.db, { leaseMs: 60_000, limit: 10 }),
    ).toEqual([]);
    expect(
      await deliveries.claimDueDeliveries(database.db, { leaseMs: 60_000, limit: 10, ids: [] }),
    ).toEqual([]);

    await deliveries.rescheduleDelivery(database.db, id, new Date(Date.now() - 1000));
    const reclaimed = await deliveries.claimDueDeliveries(database.db, {
      leaseMs: 60_000,
      limit: 10,
      ids: [id],
    });
    expect(reclaimed.map((delivery) => delivery.id)).toEqual([id]);
  });

  it("records attempts and errors, then a terminal status that sticks", async () => {
    const { channel, incident } = await setup();
    const [planned] = await deliveries.planDeliveries(database.db, [
      { incidentId: incident.id, channelId: channel.id, eventType: "opened", sequence: 0 },
    ]);
    const id = planned?.id ?? "";
    expect(
      await deliveries.recordFailedAttempt(database.db, id, "telegram: 401 Unauthorized"),
    ).toMatchObject({
      attempts: 1,
      lastError: "telegram: 401 Unauthorized",
    });
    await deliveries.markFailed(database.db, id, "telegram: 401 Unauthorized");
    await deliveries.markDelivered(database.db, id, new Date(), true);

    const failed = await deliveries.listDeliveries(database.db, { status: "failed", limit: 10 });
    expect(failed).toEqual([
      expect.objectContaining({ id, status: "failed", attempts: 1, deliveredAt: null }),
    ]);
    expect(
      await deliveries.listDeliveries(database.db, {
        channelId: channel.id,
        incidentId: incident.id,
        limit: 10,
      }),
    ).toHaveLength(1);
    await expect(deliveries.listDeliveries(database.db, { limit: 0 })).rejects.toThrow(RangeError);
    await expect(
      deliveries.recordFailedAttempt(database.db, "00000000-0000-4000-8000-000000000000", "x"),
    ).rejects.toThrow("vanished");
  });

  it("marks a delivery delivered with its attempt counted", async () => {
    const { channel, incident } = await setup();
    const [planned] = await deliveries.planDeliveries(database.db, [
      { incidentId: incident.id, channelId: channel.id, eventType: "opened", sequence: 0 },
    ]);
    const at = new Date("2026-12-21T10:00:00Z");
    await deliveries.markDelivered(database.db, planned?.id ?? "", at, true);
    const context = await deliveries.findDeliveryContext(database.db, planned?.id ?? "");
    expect(context).toMatchObject({
      delivery: { status: "delivered", attempts: 1, deliveredAt: at },
      incident: { id: incident.id },
      channel: { id: channel.id },
      ownerTimezone: "UTC",
    });
    expect(
      await deliveries.findDeliveryContext(database.db, "00000000-0000-4000-8000-000000000000"),
    ).toBeNull();
  });
});

describe("escalation reminders (§6.2)", () => {
  async function linked(intervalMinutes: number, maxEscalations: number) {
    const monitor = await createHttpMonitor(database, fixture.project.id);
    const channel = await newChannel({
      escalationIntervalMinutes: intervalMinutes,
      maxEscalations,
    });
    await channels.linkMonitorChannel(database.db, monitor.id, channel.id);
    return { monitor, channel };
  }

  async function reminders(incidentId: string): Promise<{ sequence: number; status: string }[]> {
    const { rows } = await database.pool.query<{ sequence: number; status: string }>(
      "SELECT sequence, status FROM notification_deliveries WHERE incident_id = $1 AND event_type = 'escalated' ORDER BY sequence",
      [incidentId],
    );
    return rows;
  }

  it("plans the latest due reminder once, capped at max_escalations", async () => {
    const { monitor } = await linked(30, 3);
    const young = await openIncident(monitor.id, 10);
    expect(await deliveries.planEscalationReminders(database.db, 100)).toEqual([]);

    await database.pool.query(
      "UPDATE incidents SET started_at = now() - interval '65 minutes' WHERE id = $1",
      [young.id],
    );
    const planned = await deliveries.planEscalationReminders(database.db, 100);
    expect(planned.map((delivery) => delivery.sequence)).toEqual([2]);
    expect(await deliveries.planEscalationReminders(database.db, 100)).toEqual([]);
    expect((await incidents.findIncidentById(database.db, young.id))?.escalationCount).toBe(2);

    await database.pool.query(
      "UPDATE incidents SET started_at = now() - interval '10 hours' WHERE id = $1",
      [young.id],
    );
    await deliveries.planEscalationReminders(database.db, 100);
    expect((await reminders(young.id)).map((row) => row.sequence)).toEqual([2, 3]);
  });

  it("skips acknowledged, flapping, paused, maintenance and below-floor incidents", async () => {
    const { monitor, channel } = await linked(1, 3);
    const incident = await openIncident(monitor.id, 5);
    const plan = () => deliveries.planEscalationReminders(database.db, 100);

    await incidents.acknowledgeIncident(database.db, incident.id);
    expect(await plan()).toEqual([]);
    await database.pool.query("UPDATE incidents SET acknowledged_at = NULL");

    await database.pool.query("UPDATE monitors SET flapping_until = now() + interval '1 hour'");
    expect(await plan()).toEqual([]);
    await database.pool.query(
      "UPDATE monitors SET flapping_until = NULL, current_status = 'PAUSED'",
    );
    expect(await plan()).toEqual([]);
    await database.pool.query("UPDATE monitors SET current_status = 'DOWN'");

    await database.pool.query(
      "INSERT INTO maintenance_windows (monitor_id, title, starts_at, ends_at) VALUES ($1, 'm', now() - interval '1 minute', now() + interval '1 hour')",
      [monitor.id],
    );
    expect(await plan()).toEqual([]);
    await database.pool.query("DELETE FROM maintenance_windows");

    await database.pool.query("UPDATE incidents SET severity = 'degraded'");
    await channels.linkMonitorChannel(database.db, monitor.id, channel.id, "down");
    expect(await plan()).toEqual([]);
    await channels.linkMonitorChannel(database.db, monitor.id, channel.id, "degraded");
    expect((await plan()).map((delivery) => delivery.sequence)).toEqual([3]);
  });

  it("acknowledgement or resolution cancels pending reminders but not state-change events", async () => {
    const { monitor, channel } = await linked(1, 3);
    const incident = await openIncident(monitor.id, 2);
    await deliveries.planDeliveries(database.db, [
      { incidentId: incident.id, channelId: channel.id, eventType: "opened", sequence: 0 },
    ]);
    await deliveries.planEscalationReminders(database.db, 100);
    expect(await deliveries.cancelStaleReminders(database.db)).toBe(0);

    await incidents.acknowledgeIncident(database.db, incident.id);
    expect(await deliveries.cancelStaleReminders(database.db)).toBe(1);
    const rows = await deliveries.listDeliveries(database.db, {
      incidentId: incident.id,
      limit: 10,
    });
    expect(rows.map((row) => [row.eventType, row.status, row.lastError]).sort()).toEqual([
      ["escalated", "cancelled", "incident acknowledged"],
      ["opened", "pending", null],
    ]);

    const other = await openIncident((await createHttpMonitor(database, fixture.project.id)).id, 3);
    await channels.linkMonitorChannel(database.db, other.monitorId, channel.id);
    const [reminder] = await deliveries.planEscalationReminders(database.db, 100);
    await database.pool.query(
      "UPDATE incidents SET status = 'resolved', resolved_at = now(), duration_seconds = 180 WHERE id = $1",
      [other.id],
    );
    expect(await deliveries.cancelStaleReminders(database.db)).toBe(1);
    expect(
      (await deliveries.findDeliveryContext(database.db, reminder?.id ?? ""))?.delivery.lastError,
    ).toBe("incident resolved");
    await deliveries.cancelDelivery(database.db, reminder?.id ?? "", "ignored: already terminal");
    expect(
      (await deliveries.findDeliveryContext(database.db, reminder?.id ?? ""))?.delivery.lastError,
    ).toBe("incident resolved");
  });
});
