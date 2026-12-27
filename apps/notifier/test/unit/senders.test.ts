import { createServer } from "node:http";
import { createProbeEnvironment } from "@sentinel/probe";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { composeMessage } from "../../src/format.js";
import { createSender, signWebhook, type OutgoingNotification } from "../../src/senders.js";
import {
  BAD_BOT_TOKEN,
  startFakeServices,
  VALID_BOT_TOKEN,
  VALID_RESEND_KEY,
  type FakeServices,
} from "../support/fake-services.js";

let fake: FakeServices;
beforeAll(async () => {
  fake = await startFakeServices();
});
afterAll(async () => {
  await fake.close();
});
beforeEach(() => {
  fake.telegram.length = 0;
  fake.emails.length = 0;
  fake.hooks.length = 0;
  fake.hookStatus = 204;
});

const never = new AbortController().signal;
const incident = {
  id: "7a1d4c2e-5b3f-4e6a-8c9d-0e1f2a3b4c5d",
  status: "open" as const,
  severity: "down" as const,
  startedAt: new Date("2026-12-21T10:02:00Z"),
  resolvedAt: null,
  durationSeconds: null,
  causeErrorClass: "timeout" as const,
  causeMessage: "no response within 10000 ms",
};
const monitor = {
  id: "4f2c2b1e-8a5d-4c1e-9f0a-3b6d7e8f9a01",
  name: "Checkout API",
  target: "https://shop.example.com/",
};
const notification: OutgoingNotification = {
  deliveryId: "0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f",
  eventType: "opened",
  sequence: 0,
  incident,
  monitor,
  message: composeMessage({
    eventType: "opened",
    sequence: 0,
    maxEscalations: 3,
    incident,
    monitor,
    timezone: "UTC",
    publicBaseUrl: "https://app.example.com",
    now: new Date("2026-12-21T10:03:00Z"),
  }),
};

function sender(
  overrides: { email?: { apiKey: string; from: string } | null; timeoutMs?: number } = {},
) {
  return createSender({
    environment: createProbeEnvironment({ allowCidrs: ["127.0.0.1/32"] }),
    email:
      overrides.email === undefined
        ? { apiKey: VALID_RESEND_KEY, from: "Sentinel <alerts@example.com>" }
        : overrides.email,
    telegramApiBase: fake.baseUrl,
    resendApiBase: fake.baseUrl,
    ...(overrides.timeoutMs === undefined ? {} : { timeoutMs: overrides.timeoutMs }),
  });
}

describe("telegram", () => {
  it("sends the alert text to the chat", async () => {
    const result = await sender().send(
      notification,
      { type: "telegram", config: { botToken: VALID_BOT_TOKEN, chatId: "-100123" } },
      never,
    );
    expect(result).toEqual({ ok: true, value: undefined });
    expect(JSON.parse(fake.telegram[0]?.body ?? "")).toEqual({
      chat_id: "-100123",
      text: notification.message.text,
      disable_web_page_preview: true,
    });
  });

  it("does not cut a long alert through the middle of an emoji", async () => {
    const text = `${"x".repeat(4094)}\u{1F525}${"y".repeat(10)}`;
    await sender().send(
      { ...notification, message: { ...notification.message, text } },
      { type: "telegram", config: { botToken: VALID_BOT_TOKEN, chatId: "1" } },
      never,
    );
    expect(JSON.parse(fake.telegram[0]?.body ?? "")).toMatchObject({
      text: `${"x".repeat(4094)}…`,
    });
  });

  it("reports the API's reason for a bad token without the token", async () => {
    const result = await sender().send(
      notification,
      { type: "telegram", config: { botToken: BAD_BOT_TOKEN, chatId: "-100123" } },
      never,
    );
    expect(result).toEqual({ ok: false, error: "telegram: HTTP 401: Unauthorized" });
    expect(JSON.stringify(result)).not.toContain("ZZZZ");
  });

  it("describes an unreachable API by kind, not URL", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const address = closed.address();
    const port = address !== null && typeof address === "object" ? address.port : 0;
    await new Promise<void>((resolve) =>
      closed.close(() => {
        resolve();
      }),
    );
    const unreachable = createSender({
      environment: createProbeEnvironment(),
      email: null,
      telegramApiBase: `http://127.0.0.1:${String(port)}`,
    });
    const result = await unreachable.send(
      notification,
      { type: "telegram", config: { botToken: VALID_BOT_TOKEN, chatId: "1" } },
      never,
    );
    expect(result).toEqual({ ok: false, error: "telegram: network error (ECONNREFUSED)" });
  });
});

describe("email", () => {
  it("sends through Resend with the delivery id as idempotency key", async () => {
    const channel = { type: "email" as const, config: { toAddress: "oncall@example.com" } };
    expect(await sender().send(notification, channel, never)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await sender().send(notification, channel, never)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(fake.emails).toHaveLength(1);
    expect(fake.emails[0]?.headers["idempotency-key"]).toBe(notification.deliveryId);
    expect(JSON.parse(fake.emails[0]?.body ?? "")).toEqual({
      from: "Sentinel <alerts@example.com>",
      to: ["oncall@example.com"],
      subject: "DOWN: Checkout API",
      text: notification.message.text,
    });
  });

  it("fails visibly on a bad key or when email is not configured", async () => {
    const channel = { type: "email" as const, config: { toAddress: "oncall@example.com" } };
    const badKey = await sender({ email: { apiKey: "re_wrong", from: "a@example.com" } }).send(
      notification,
      channel,
      never,
    );
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.error).toMatch(/^email: HTTP 401: .*API key is invalid/);
    expect(JSON.stringify(badKey)).not.toContain("re_wrong");
    expect(await sender({ email: null }).send(notification, channel, never)).toEqual({
      ok: false,
      error: "email: not configured (set RESEND_API_KEY and EMAIL_FROM)",
    });
  });
});

describe("webhook, slack, discord", () => {
  it("signs the webhook body so the receiver can verify it", async () => {
    const secret = "whsec_0123456789abcdef";
    const result = await sender().send(
      notification,
      { type: "webhook", config: { url: `${fake.baseUrl}/hook/ops`, secret } },
      never,
    );
    expect(result).toEqual({ ok: true, value: undefined });
    const [hook] = fake.hooks;
    const timestamp = String(hook?.headers["x-sentinel-timestamp"]);
    expect(hook?.headers["x-sentinel-signature"]).toBe(
      signWebhook(secret, timestamp, hook?.body ?? ""),
    );
    expect(hook?.headers["x-sentinel-delivery"]).toBe(notification.deliveryId);
    expect(JSON.parse(hook?.body ?? "")).toMatchObject({
      event: "opened",
      monitor,
      incident: { id: incident.id, severity: "down", cause: { errorClass: "timeout" } },
      url: notification.message.link,
    });
  });

  it("posts Slack text and Discord content", async () => {
    await sender().send(
      notification,
      { type: "slack", config: { url: `${fake.baseUrl}/hook/slack` } },
      never,
    );
    await sender().send(
      notification,
      { type: "discord", config: { url: `${fake.baseUrl}/hook/discord` } },
      never,
    );
    expect(fake.hooks.map((hook) => JSON.parse(hook.body) as unknown)).toEqual([
      { text: notification.message.text },
      { content: notification.message.text, allowed_mentions: { parse: [] } },
    ]);
  });

  it("sends Slack markup in a name or reason as plain text", async () => {
    await sender().send(
      { ...notification, message: { ...notification.message, text: "DOWN: A&B <!channel>" } },
      { type: "slack", config: { url: `${fake.baseUrl}/hook/slack` } },
      never,
    );
    expect(JSON.parse(fake.hooks[0]?.body ?? "")).toEqual({
      text: "DOWN: A&amp;B &lt;!channel&gt;",
    });
  });

  it("treats non-2xx as failure and keeps the URL path out of the error", async () => {
    fake.hookStatus = 410;
    const result = await sender().send(
      notification,
      { type: "slack", config: { url: `${fake.baseUrl}/hook/T000/B000/secretpath` } },
      never,
    );
    expect(result).toEqual({ ok: false, error: "slack: HTTP 410" });
  });

  it("refuses a user URL on a private network", async () => {
    const strict = createSender({ environment: createProbeEnvironment(), email: null });
    const result = await strict.send(
      notification,
      { type: "discord", config: { url: `${fake.baseUrl}/hook/x` } },
      never,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/^discord: ssrf_blocked: /);
    expect(fake.hooks).toHaveLength(0);
  });
});
