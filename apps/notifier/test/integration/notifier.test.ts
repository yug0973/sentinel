/**
 * The notifier against real Postgres and Redis, with local stand-ins for
 * Telegram, Resend and webhook receivers. Covers Phase 5's acceptance:
 *  - a forced outage delivers a Telegram message and an email;
 *  - a duplicated stream message sends exactly once;
 *  - a bad token retries 5 times with observable backoff, then lands in the
 *    DLQ with its error recorded on the delivery row;
 * plus quiet hours, escalation and channel test requests.
 */
import { randomBytes } from "node:crypto";
import { createSecretBox, MAX_NOTIFICATION_ATTEMPTS, type ChannelConfig } from "@sentinel/core";
import {
  channels,
  checkResults,
  deliveries,
  incidents,
  type Channel,
  type Delivery,
  type IncidentEvent,
  type Monitor,
  type NewCheckResult,
} from "@sentinel/db";
import {
  createFixture,
  createHttpMonitor,
  createTestDatabase,
  type Fixture,
  type TestDatabase,
} from "@sentinel/db/testing";
import { createLogger, createMetrics, type SentinelMetrics } from "@sentinel/observability";
import { createProbeEnvironment } from "@sentinel/probe";
import {
  notificationEventSchema,
  notifierMessageSchema,
  StreamProducer,
  toNotificationEvent,
  type StreamNames,
} from "@sentinel/queue";
import { uniqueStreamNames } from "@sentinel/queue/testing";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { dedupKey } from "../../src/delivery.js";
import { createSender, Notifier } from "../../src/notifier.js";
import {
  BAD_BOT_TOKEN,
  startFakeServices,
  VALID_BOT_TOKEN,
  VALID_RESEND_KEY,
  type FakeServices,
} from "../support/fake-services.js";

const logger = createLogger({ service: "notifier", level: "silent" });
const box = createSecretBox(randomBytes(32));
/** Scales §6.2's backoff to 5% so five attempts take ~1.5 s instead of ~30 s. */
const BACKOFF_SCALE = 0.05;

let database: TestDatabase;
let redis: Redis;
let fake: FakeServices;
let fixture: Fixture;
let names: StreamNames;
const notifiers: Notifier[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  redis = new Redis(inject("redisUrl"), { maxRetriesPerRequest: 1 });
  fake = await startFakeServices();
});
afterAll(async () => {
  await fake.close();
  await redis.quit();
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
  fixture = await createFixture(database);
  names = uniqueStreamNames("notifications");
  fake.telegram.length = 0;
  fake.emails.length = 0;
  fake.hooks.length = 0;
});
afterEach(async () => {
  await Promise.all(notifiers.splice(0).map((notifier) => notifier.stop()));
});

async function startNotifier(metrics: SentinelMetrics = createMetrics({ service: "notifier" })) {
  const notifier = new Notifier({
    db: database.db,
    redis,
    box,
    sender: createSender({
      environment: createProbeEnvironment({ allowCidrs: ["127.0.0.1/32"] }),
      email: { apiKey: VALID_RESEND_KEY, from: "Sentinel <alerts@example.com>" },
      telegramApiBase: fake.baseUrl,
      resendApiBase: fake.baseUrl,
    }),
    metrics,
    logger,
    consumerId: `notifier-${String(notifiers.length)}`,
    publicBaseUrl: "https://app.example.com",
    concurrency: 10,
    visibilityTimeoutMs: 30_000,
    maxDeliveries: 5,
    // Sweeps are driven by the tests.
    sweepIntervalMs: 3_600_000,
    blockMs: 100,
    names,
    random: () => BACKOFF_SCALE,
  });
  notifiers.push(notifier);
  await notifier.start();
  return notifier;
}

function addChannel(channel: ChannelConfig, overrides: Partial<channels.NewChannel> = {}) {
  return channels.createChannel(database.db, box, {
    userId: fixture.user.id,
    name: `${channel.type} channel`,
    channel,
    ...overrides,
  });
}

const telegram = (botToken = VALID_BOT_TOKEN): ChannelConfig => ({
  type: "telegram",
  config: { botToken, chatId: "-100123" },
});
const email: ChannelConfig = { type: "email", config: { toAddress: "oncall@example.com" } };

const T0 = Date.now() - 10 * 60_000;
const minute = (n: number) => new Date(T0 + n * 60_000);

function result(monitorId: string, n: number, healthy: boolean): NewCheckResult {
  return healthy
    ? {
        monitorId,
        scheduledFor: minute(n),
        executedAt: minute(n),
        region: "default",
        outcome: "success",
        statusCode: 200,
        latencyMs: 50,
      }
    : {
        monitorId,
        scheduledFor: minute(n),
        executedAt: minute(n),
        region: "default",
        outcome: "failure",
        statusCode: 503,
        latencyMs: 40,
        errorClass: "unexpected_status",
        errorMessage: "status 503 is not one of 200",
      };
}

/** Records results through the real state machine; returns the outbox events written. */
async function record(monitorId: string, from: number, count: number, healthy: boolean) {
  const events: IncidentEvent[] = [];
  for (let n = from; n < from + count; n += 1) {
    const recorded = await checkResults.recordCheckResult(
      database.db,
      result(monitorId, n, healthy),
    );
    if (!recorded.ok) throw new Error(recorded.error.kind);
    events.push(...recorded.value.events);
  }
  return events;
}

/** Publishes events to the stream as the worker does after commit. */
async function publish(events: readonly IncidentEvent[]) {
  const producer = new StreamProducer(redis, names.stream, notificationEventSchema);
  await producer.addMany(events.map(toNotificationEvent));
}

/** A monitor whose outage has opened an incident and been published, routed to the given channels. */
async function outage(
  routes: readonly Channel[],
): Promise<{ monitor: Monitor; events: IncidentEvent[] }> {
  const monitor = await createHttpMonitor(database, fixture.project.id, { name: "Checkout API" });
  for (const channel of routes)
    await channels.linkMonitorChannel(database.db, monitor.id, channel.id);
  const events = await record(monitor.id, 0, 3, false);
  expect(events.map((event) => event.eventType)).toEqual(["opened"]);
  return { monitor, events };
}

async function waitFor<T>(
  probe: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 15_000,
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const settled = (rows: readonly Delivery[]) =>
  rows.length > 0 && rows.every((row) => row.status !== "pending");
const deliveriesOf = (incidentId: string) =>
  deliveries.listDeliveries(database.db, { incidentId, limit: 100 });

describe("Phase 5 acceptance", () => {
  it("a forced outage delivers a Telegram message and an email, then the recovery", async () => {
    await startNotifier();
    const routes = [await addChannel(telegram()), await addChannel(email)];
    const { monitor, events } = await outage(routes);
    await publish(events);

    const incidentId = events[0]?.incidentId ?? "";
    const rows = await waitFor(() => deliveriesOf(incidentId), settled);
    expect(rows.map((row) => [row.eventType, row.status, row.attempts])).toEqual([
      ["opened", "delivered", 1],
      ["opened", "delivered", 1],
    ]);

    const text = (JSON.parse(fake.telegram[0]?.body ?? "{}") as { text: string }).text;
    expect(text.split("\n")[0]).toBe(
      "DOWN: Checkout API — status 503 is not one of 200 (unexpected_status)",
    );
    expect(text).toContain(
      `https://app.example.com/monitors/${monitor.id}/incidents/${incidentId}`,
    );
    expect(JSON.parse(fake.emails[0]?.body ?? "{}")).toMatchObject({
      to: ["oncall@example.com"],
      subject: "DOWN: Checkout API",
    });

    await publish(await record(monitor.id, 3, 2, true));
    await waitFor(
      () => deliveriesOf(incidentId),
      (all) =>
        all.filter((row) => row.eventType === "resolved" && row.status === "delivered").length ===
        2,
    );
    expect((JSON.parse(fake.telegram[1]?.body ?? "{}") as { text: string }).text).toMatch(
      /^RECOVERED: Checkout API is back up after 2m\n/,
    );
  });

  it("a duplicated stream message sends exactly once, even across two notifiers", async () => {
    await startNotifier();
    await startNotifier();
    const { events } = await outage([await addChannel(telegram())]);
    await publish([...events, ...events, ...events]);

    const incidentId = events[0]?.incidentId ?? "";
    await waitFor(() => deliveriesOf(incidentId), settled);
    await waitFor(
      async () => Number(await redis.call("xlen", names.stream)),
      (length) => length === 3,
    );
    await Promise.all(notifiers.map((notifier) => notifier.idle()));
    await Promise.all(notifiers.map((notifier) => notifier.sweep()));
    expect(fake.telegram).toHaveLength(1);
    expect(await deliveriesOf(incidentId)).toHaveLength(1);
  });

  it("a bad token retries 5 times with backoff, then fails into the DLQ with its error", async () => {
    const metrics = createMetrics({ service: "notifier" });
    await startNotifier(metrics);
    const channel = await addChannel(telegram(BAD_BOT_TOKEN));
    const { events } = await outage([channel]);
    await publish(events);

    const incidentId = events[0]?.incidentId ?? "";
    const [row] = await waitFor(() => deliveriesOf(incidentId), settled);
    expect(row).toMatchObject({
      status: "failed",
      attempts: MAX_NOTIFICATION_ATTEMPTS,
      lastError: "telegram: HTTP 401: Unauthorized",
      deliveredAt: null,
    });

    // Backoff is observable: each gap is at least min(2^n s, 60 s) × random().
    expect(fake.telegram).toHaveLength(MAX_NOTIFICATION_ATTEMPTS);
    const gaps = fake.telegram
      .slice(1)
      .map((request, i) => request.at - (fake.telegram[i]?.at ?? 0));
    gaps.forEach((gap, i) => {
      expect(gap).toBeGreaterThanOrEqual(2 ** (i + 1) * 1000 * BACKOFF_SCALE - 5);
    });

    const dead = (await redis.call("xrange", names.deadLetterStream, "-", "+")) as [
      string,
      string[],
    ][];
    expect(dead).toHaveLength(1);
    const fields = dead[0]?.[1] ?? [];
    const letter = Object.fromEntries(
      fields.flatMap((value, i) => (i % 2 === 0 ? [[value, fields[i + 1]]] : [])),
    ) as Record<string, string>;
    expect(letter).toMatchObject({
      originalId: `delivery:${row?.id ?? ""}`,
      stream: "notifications",
      reason: "telegram: HTTP 401: Unauthorized",
      deliveries: "5",
    });
    expect(JSON.parse(letter["payload"] ?? "{}")).toMatchObject({
      incidentId,
      channelId: channel.id,
    });
    expect(JSON.stringify(letter)).not.toContain("ZZZZ");

    // The error the API will show (Phase 6 serves this query).
    const failed = await deliveries.listDeliveries(database.db, {
      channelId: channel.id,
      status: "failed",
      limit: 10,
    });
    expect(failed.map((delivery) => delivery.lastError)).toEqual([
      "telegram: HTTP 401: Unauthorized",
    ]);

    const counts = await metrics.notificationTotal.get();
    const byStatus = Object.fromEntries(
      counts.values.map((sample) => [String(sample.labels.status), sample.value]),
    );
    expect(byStatus).toEqual({ retried: 4, failed: 1 });
    expect(
      await redis.exists(
        dedupKey(row ?? { incidentId, eventType: "opened", channelId: channel.id, sequence: 0 }),
      ),
    ).toBe(0);
  });
});

describe("quiet hours (§6.2)", () => {
  /** A window from an hour ago to an hour from now, in UTC. */
  function windowAroundNow() {
    const hhmm = (date: Date) => date.toISOString().slice(11, 16);
    return {
      timezone: "UTC",
      start: hhmm(new Date(Date.now() - 3_600_000)),
      end: hhmm(new Date(Date.now() + 3_600_000)),
      holdCritical: false,
    };
  }

  it("holds a non-critical alert until the window ends, then delivers it", async () => {
    const notifier = await startNotifier();
    const channel = await addChannel(telegram(), { quietHours: windowAroundNow() });
    const monitor = await createHttpMonitor(database, fixture.project.id, { name: "Checkout API" });
    await channels.linkMonitorChannel(database.db, monitor.id, channel.id);
    const events = await record(monitor.id, 0, 5, false);
    // Resolving is not critical, even for an outage; the opening alert is.
    events.push(...(await record(monitor.id, 5, 2, true)));
    await publish(events);

    const incidentId = events[0]?.incidentId ?? "";
    await waitFor(
      () => deliveriesOf(incidentId),
      (rows) => rows.length === 2 && rows.some((row) => row.status === "delivered"),
    );
    await notifier.idle();
    const resolved = (await deliveriesOf(incidentId)).find((row) => row.eventType === "resolved");
    expect(resolved?.status).toBe("pending");
    const end = new Date(Date.now() + 3_600_000);
    end.setUTCSeconds(0, 0);
    expect(resolved?.deliverAfter).toEqual(end);
    expect(fake.telegram).toHaveLength(1);

    // The window ends.
    await database.pool.query("UPDATE notification_channels SET quiet_hours = NULL");
    await database.pool.query("UPDATE notification_deliveries SET deliver_after = now()");
    expect(await notifier.sweep()).toBe(1);
    await notifier.idle();
    expect((await deliveriesOf(incidentId)).every((row) => row.status === "delivered")).toBe(true);
    expect(fake.telegram).toHaveLength(2);
  });

  it("holds even an outage when the channel asks to", async () => {
    await startNotifier();
    const channel = await addChannel(telegram(), {
      quietHours: { ...windowAroundNow(), holdCritical: true },
    });
    const { events } = await outage([channel]);
    await publish(events);
    const [row] = await waitFor(
      () => deliveriesOf(events[0]?.incidentId ?? ""),
      (rows) => rows[0] !== undefined && rows[0].deliverAfter.getTime() > Date.now() + 60_000,
    );
    expect(row?.status).toBe("pending");
    expect(fake.telegram).toHaveLength(0);
  });
});

describe("escalation (§6.2)", () => {
  it("re-notifies an unacknowledged outage, and acknowledgement stops it", async () => {
    const notifier = await startNotifier();
    const channel = await addChannel(telegram(), {
      escalationIntervalMinutes: 1,
      maxEscalations: 3,
    });
    const { events } = await outage([channel]);
    await publish(events);
    const incidentId = events[0]?.incidentId ?? "";
    await waitFor(() => deliveriesOf(incidentId), settled);

    // Ten minutes in: one reminder for the latest step, not one per missed step.
    await notifier.sweep();
    await notifier.idle();
    const reminders = (await deliveriesOf(incidentId)).filter(
      (row) => row.eventType === "escalated",
    );
    expect(reminders.map((row) => [row.sequence, row.status])).toEqual([[3, "delivered"]]);
    expect((JSON.parse(fake.telegram[1]?.body ?? "{}") as { text: string }).text).toMatch(
      /^STILL DOWN: Checkout API for \d+m \d*s?.*\(reminder 3 of 3\) — status 503/,
    );

    // Capped at max_escalations.
    await notifier.sweep();
    await notifier.idle();
    expect(fake.telegram).toHaveLength(2);

    // A reminder planned but not yet sent is cancelled by acknowledgement.
    await database.pool.query(
      "UPDATE notification_channels SET max_escalations = 50; UPDATE incidents SET started_at = started_at - interval '1 hour'",
    );
    const [pending] = await deliveries.planEscalationReminders(database.db, 10);
    await incidents.acknowledgeIncident(database.db, incidentId);
    await notifier.sweep();
    await notifier.idle();
    const after = await deliveries.findDeliveryContext(database.db, pending?.id ?? "");
    expect(after?.delivery).toMatchObject({
      status: "cancelled",
      lastError: "incident acknowledged",
    });
    expect(fake.telegram).toHaveLength(2);
  });
});

describe("channel tests", () => {
  async function requestTest(channelId: string, requestedAt = new Date().toISOString()) {
    const producer = new StreamProducer(redis, names.stream, notifierMessageSchema);
    await producer.add({ kind: "channel_test", channelId, requestedAt });
  }
  const tested = (channelId: string) => () => channels.findChannelById(database.db, channelId);

  it("sends one message per request and marks the channel verified", async () => {
    const metrics = createMetrics({ service: "notifier" });
    await startNotifier(metrics);
    const channel = await addChannel(telegram());
    const requestedAt = new Date().toISOString();
    await requestTest(channel.id, requestedAt);
    await requestTest(channel.id, requestedAt);

    const row = await waitFor(
      tested(channel.id),
      (value) => (value?.lastTestedAt ?? null) !== null,
    );
    expect(row).toMatchObject({ lastTestError: null });
    expect(row?.verifiedAt).not.toBeNull();
    await waitFor(
      async () => redis.xpending(names.stream, names.group),
      (summary) => summary[0] === 0,
    );
    expect(fake.telegram).toHaveLength(1);
    expect(fake.telegram[0]?.body).toContain("Sentinel test message");
    expect(await metrics.registry.getSingleMetricAsString("sentinel_notification_total")).toContain(
      `status="test_delivered"`,
    );
  });

  it("records the first error without retrying", async () => {
    await startNotifier();
    const channel = await addChannel(telegram(BAD_BOT_TOKEN));
    await requestTest(channel.id);

    const row = await waitFor(
      tested(channel.id),
      (value) => (value?.lastTestedAt ?? null) !== null,
    );
    expect(row?.lastTestError).toMatch(/^telegram: HTTP 401/);
    expect(row?.lastTestError).not.toContain(BAD_BOT_TOKEN);
    expect(row?.verifiedAt).toBeNull();
    expect(fake.telegram).toHaveLength(1);
  });

  it("sends a signed test payload to a webhook, with no incident", async () => {
    await startNotifier();
    const channel = await addChannel({
      type: "webhook",
      config: { url: `${fake.baseUrl}/hook/test`, secret: "s".repeat(32) },
    });
    await requestTest(channel.id);
    await waitFor(tested(channel.id), (value) => (value?.lastTestedAt ?? null) !== null);
    const body: unknown = JSON.parse(fake.hooks[0]?.body ?? "null");
    expect(body).toMatchObject({ event: "test", incident: null, monitor: null });
    expect(fake.hooks[0]?.headers["x-sentinel-event"]).toBe("test");
  });
});
