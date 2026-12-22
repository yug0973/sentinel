/**
 * Incidents and notification channels (§5, §6, §8.2): listing by cursor,
 * acknowledgement, public updates and manual resolution (which notifies like
 * an automatic one), and channel configs that are write-only.
 */
import { channels, deliveries } from "@sentinel/db";
import type { TestDatabase } from "@sentinel/db/testing";
import { notificationEventSchema, notifierMessageSchema } from "@sentinel/queue";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  clientFor,
  openDatabase,
  signUp,
  startHarness,
  type Client,
  type Harness,
} from "../support/harness.js";

interface Incident {
  id: string;
  status: string;
  acknowledgedAt: string | null;
  resolvedAt: string | null;
}
interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
interface Channel {
  id: string;
  type: string;
  config: Record<string, string>;
  verifiedAt: string | null;
  lastTestError: string | null;
}

const BOT_TOKEN = "123456789:AAH4bX9kZ2c3d4e5f6g7h8i9j0kLmNoPqRs";
const BOT_SECRET = BOT_TOKEN.split(":")[1] ?? "";
const WEBHOOK_SECRET = "whsec-super-secret-value-0123456789";
const SLACK_URL = "https://hooks.slack.com/services/T000/B000/XXXXsecretpath";

let database: TestDatabase;
let harness: Harness;
let alice: Client;
let bob: Client;
let monitorId: string;

beforeAll(async () => {
  database = await openDatabase();
  harness = await startHarness(database);
});
afterAll(async () => {
  await harness.close();
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
  await harness.redis.del(harness.streams.notifications.stream);
  alice = clientFor(harness.app, (await signUp(harness.app)).cookie);
  bob = clientFor(harness.app, (await signUp(harness.app)).cookie);
  const project = (await alice.post("/projects", { name: "Shop", slug: "shop" })).json<{
    id: string;
  }>();
  monitorId = (
    await alice.post("/monitors", {
      projectId: project.id,
      name: "Checkout",
      type: "http",
      target: "https://shop.example.com/",
      intervalSeconds: 60,
    })
  ).json<{ id: string }>().id;
});

async function openIncident(minutesAgo: number, forMonitor = monitorId): Promise<string> {
  const { rows } = await database.pool.query<{ id: string }>(
    `INSERT INTO incidents (monitor_id, severity, started_at, cause_error_class, cause_message)
     VALUES ($1, 'down', $2, 'timeout', 'timed out after 10000 ms') RETURNING id`,
    [forMonitor, new Date(harness.clock.now.getTime() - minutesAgo * 60_000)],
  );
  return rows[0]?.id ?? "";
}

async function streamMessages(): Promise<unknown[]> {
  const entries = await harness.redis.xrange(harness.streams.notifications.stream, "-", "+");
  return entries.map(([, fields]): unknown =>
    JSON.parse(fields[fields.indexOf("payload") + 1] ?? "null"),
  );
}

describe("incidents", () => {
  it("lists the user's incidents newest first, by cursor and status", async () => {
    // One open incident per monitor, so the oldest belongs to a second monitor.
    const projectId = (await alice.get("/projects")).json<{ items: { id: string }[] }>().items[0]
      ?.id;
    const other = (
      await alice.post("/monitors", {
        projectId,
        name: "Search",
        type: "http",
        target: "https://shop.example.com/search",
        intervalSeconds: 60,
      })
    ).json<{ id: string }>();
    const oldest = await openIncident(30, other.id);
    const middle = await openIncident(20);
    await database.pool.query(
      `UPDATE incidents SET status = 'resolved', resolved_at = started_at + interval '1 minute',
         duration_seconds = 60 WHERE id = $1`,
      [middle],
    );
    const newest = await openIncident(10);

    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const suffix: string = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
      const page: Page<Incident> = (await alice.get(`/incidents?limit=2${suffix}`)).json<
        Page<Incident>
      >();
      ids.push(...page.items.map((incident) => incident.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(ids).toEqual([newest, middle, oldest]);

    const open = (await alice.get("/incidents?status=open")).json<Page<Incident>>();
    expect(open.items.map((incident) => incident.id)).toEqual([newest, oldest]);
    const forMonitor = (await alice.get(`/monitors/${monitorId}/incidents`)).json<Page<Incident>>();
    expect(forMonitor.items.map((incident) => incident.id)).toEqual([newest, middle]);

    expect((await bob.get("/incidents")).json<Page<Incident>>().items).toEqual([]);
    expect((await bob.get(`/incidents/${newest}`)).statusCode).toBe(404);
    expect((await bob.post(`/incidents/${newest}/acknowledge`)).statusCode).toBe(404);
    expect((await bob.post(`/incidents/${newest}/resolve`)).statusCode).toBe(404);
  });

  it("shows an incident with its monitor, updates and deliveries", async () => {
    const incidentId = await openIncident(5);
    const channel = (
      await alice.post("/channels", {
        name: "Mail",
        channel: { type: "email", config: { toAddress: "oncall@example.com" } },
      })
    ).json<Channel>();
    await deliveries.planDeliveries(database.db, [
      { incidentId, channelId: channel.id, eventType: "opened", sequence: 0 },
    ]);
    await alice.post(`/incidents/${incidentId}/updates`, {
      status: "investigating",
      message: "Looking into checkout timeouts.",
    });

    const detail = await alice.get(`/incidents/${incidentId}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      incident: {
        id: incidentId,
        status: "open",
        severity: "down",
        causeErrorClass: "timeout",
        causeMessage: "timed out after 10000 ms",
      },
      monitor: { id: monitorId, name: "Checkout" },
      updates: [{ status: "investigating", message: "Looking into checkout timeouts." }],
      deliveries: [{ channelId: channel.id, eventType: "opened", status: "pending", attempts: 0 }],
    });
  });

  it("acknowledges once; the first acknowledgement wins", async () => {
    const incidentId = await openIncident(5);
    const first = (await alice.post(`/incidents/${incidentId}/acknowledge`)).json<Incident>();
    expect(first.acknowledgedAt).toBe(harness.clock.now.toISOString());
    harness.clock.advance(60_000);
    const second = (await alice.post(`/incidents/${incidentId}/acknowledge`)).json<Incident>();
    expect(second.acknowledgedAt).toBe(first.acknowledgedAt);
  });

  it("posts updates; a `resolved` update resolves and notifies", async () => {
    const incidentId = await openIncident(5);
    const identified = await alice.post(`/incidents/${incidentId}/updates`, {
      status: "identified",
      message: "A bad deploy.",
    });
    expect(identified.statusCode).toBe(201);
    expect(identified.json()).toMatchObject({ incident: { status: "open" } });
    expect(await streamMessages()).toEqual([]);

    const resolved = await alice.post(`/incidents/${incidentId}/updates`, {
      status: "resolved",
      message: "Rolled back.",
    });
    expect(resolved.json()).toMatchObject({
      incident: { status: "resolved", durationSeconds: 300 },
      update: { status: "resolved", message: "Rolled back." },
    });
    const messages = await streamMessages();
    expect(messages).toHaveLength(1);
    expect(notificationEventSchema.parse(messages[0])).toMatchObject({
      incidentId,
      eventType: "resolved",
    });
    const { rows } = await database.pool.query<{ published: boolean }>(
      "SELECT published_at IS NOT NULL AS published FROM incident_events WHERE incident_id = $1",
      [incidentId],
    );
    expect(rows).toEqual([{ published: true }]);
  });

  it("resolves by hand once, with a default public note", async () => {
    const incidentId = await openIncident(5);
    const resolved = await alice.post(`/incidents/${incidentId}/resolve`);
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json<Incident>().status).toBe("resolved");
    expect(await streamMessages()).toHaveLength(1);

    const detail = (await alice.get(`/incidents/${incidentId}`)).json<{
      updates: { message: string }[];
    }>();
    expect(detail.updates.map((update) => update.message)).toEqual([
      "This incident has been resolved.",
    ]);
    const again = await alice.post(`/incidents/${incidentId}/resolve`, { message: "Again" });
    expect(again.statusCode).toBe(409);
  });
});

describe("channels", () => {
  it("never returns or logs a secret: configs come back masked", async () => {
    const responses = [
      await alice.post("/channels", {
        name: "Telegram",
        channel: { type: "telegram", config: { botToken: BOT_TOKEN, chatId: "-100123" } },
      }),
      await alice.post("/channels", {
        name: "Hook",
        channel: {
          type: "webhook",
          config: { url: "https://hooks.example.com/sentinel/abc", secret: WEBHOOK_SECRET },
        },
      }),
      await alice.post("/channels", {
        name: "Slack",
        channel: { type: "slack", config: { url: SLACK_URL } },
      }),
    ];
    expect(responses.map((response) => response.statusCode)).toEqual([201, 201, 201]);
    const list = await alice.get("/channels");
    for (const body of [...responses.map((response) => response.body), list.body]) {
      for (const secret of [BOT_SECRET, WEBHOOK_SECRET, "XXXXsecretpath", "/sentinel/abc"]) {
        expect(body).not.toContain(secret);
      }
    }
    expect(list.json<{ items: Channel[] }>().items.map((channel) => channel.config)).toEqual([
      { botToken: "••••PqRs", chatId: "-100123" },
      { url: "https://hooks.example.com/••••", secret: "••••" },
      { url: "https://hooks.slack.com/••••" },
    ]);

    // Stored sealed: the plaintext is nowhere in the row.
    const { rows } = await database.pool.query<{ row: string }>(
      "SELECT row_to_json(c)::text AS row FROM notification_channels c",
    );
    for (const { row } of rows) {
      expect(row).not.toContain(BOT_SECRET);
      expect(row).not.toContain(WEBHOOK_SECRET);
      expect(row).not.toContain("XXXXsecretpath");
    }
  });

  it("refuses an invalid config without echoing it", async () => {
    const response = await alice.post("/channels", {
      name: "Bad",
      channel: { type: "telegram", config: { botToken: "leaky-not-a-token", chatId: "x" } },
    });
    expect(response.statusCode).toBe(400);
    const paths = response.json<{ errors: { path: string }[] }>().errors.map((error) => error.path);
    expect(paths).toEqual(
      expect.arrayContaining(["body.channel.config.botToken", "body.channel.config.chatId"]),
    );
    expect(response.body).not.toContain("leaky-not-a-token");
  });

  it("changes options in place and resets verification when the config is replaced", async () => {
    const created = (
      await alice.post("/channels", {
        name: "Telegram",
        channel: { type: "telegram", config: { botToken: BOT_TOKEN, chatId: "-100123" } },
      })
    ).json<Channel>();
    await channels.recordTestResult(database.db, created.id, null, harness.clock.now);

    const renamed = (
      await alice.patch(`/channels/${created.id}`, {
        name: "Ops",
        quietHours: { timezone: "Europe/London", start: "22:00", end: "07:00" },
      })
    ).json<Channel>();
    expect(renamed).toMatchObject({
      name: "Ops",
      verifiedAt: harness.clock.now.toISOString(),
      quietHours: { timezone: "Europe/London", start: "22:00", end: "07:00", holdCritical: false },
      config: { botToken: "••••PqRs" },
    });

    const replaced = (
      await alice.patch(`/channels/${created.id}`, {
        channel: { type: "discord", config: { url: "https://discord.com/api/webhooks/1/abc" } },
      })
    ).json<Channel>();
    expect(replaced).toMatchObject({
      type: "discord",
      verifiedAt: null,
      config: { url: "https://discord.com/••••" },
    });
    expect((await bob.patch(`/channels/${created.id}`, { name: "x" })).statusCode).toBe(404);
  });

  it("queues a test send for the notifier, at most 5 a minute", async () => {
    const channel = (
      await alice.post("/channels", {
        name: "Mail",
        channel: { type: "email", config: { toAddress: "oncall@example.com" } },
      })
    ).json<Channel>();
    const response = await alice.post(`/channels/${channel.id}/test`);
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ requestedAt: harness.clock.now.toISOString() });
    const [message] = await streamMessages();
    expect(notifierMessageSchema.parse(message)).toEqual({
      kind: "channel_test",
      channelId: channel.id,
      requestedAt: harness.clock.now.toISOString(),
    });

    for (let request = 2; request <= 5; request++) {
      expect((await alice.post(`/channels/${channel.id}/test`)).statusCode).toBe(202);
    }
    expect((await alice.post(`/channels/${channel.id}/test`)).statusCode).toBe(429);
    expect((await bob.post(`/channels/${channel.id}/test`)).statusCode).toBe(404);
  });

  it("pages a channel's delivery history and deletes the channel", async () => {
    const channel = (
      await alice.post("/channels", {
        name: "Mail",
        channel: { type: "email", config: { toAddress: "oncall@example.com" } },
      })
    ).json<Channel>();
    const incidentId = await openIncident(5);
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

    const first = (await alice.get(`/channels/${channel.id}/deliveries?limit=2`)).json<
      Page<{ sequence: number }>
    >();
    expect(first.items.map((delivery) => delivery.sequence)).toEqual([0, 1]);
    const rest = (
      await alice.get(
        `/channels/${channel.id}/deliveries?limit=2&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
      )
    ).json<Page<{ sequence: number }>>();
    expect(rest).toEqual({
      items: [expect.objectContaining({ sequence: 2 }) as unknown],
      nextCursor: null,
    });
    expect((await bob.get(`/channels/${channel.id}/deliveries`)).statusCode).toBe(404);

    expect((await alice.delete(`/channels/${channel.id}`)).statusCode).toBe(204);
    expect((await alice.delete(`/channels/${channel.id}`)).statusCode).toBe(404);
  });
});
