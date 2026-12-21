import { describe, expect, it } from "vitest";
import {
  isChannelTest,
  notificationEventSchema,
  notifierMessageSchema,
  toNotificationEvent,
} from "../../src/jobs.js";

const outbox = {
  id: 42,
  incidentId: "7a1d4c2e-5b3f-4e6a-8c9d-0e1f2a3b4c5d",
  monitorId: "4f2c2b1e-8a5d-4c1e-9f0a-3b6d7e8f9a01",
  eventType: "opened",
  occurredAt: new Date("2026-12-21T10:02:00.150Z"),
} as const;

describe("notification events", () => {
  it("maps an outbox row to a valid message", () => {
    const event = toNotificationEvent(outbox);
    expect(event).toEqual({
      eventId: "42",
      incidentId: outbox.incidentId,
      monitorId: outbox.monitorId,
      eventType: "opened",
      occurredAt: "2026-12-21T10:02:00.150Z",
    });
    expect(notificationEventSchema.parse(event)).toEqual(event);
  });

  it.each([
    ["a non-numeric event id", { eventId: "abc" }],
    ["a zero-padded event id", { eventId: "042" }],
    ["an unknown event type", { eventType: "acknowledged" }],
    ["a malformed incident id", { incidentId: "not-a-uuid" }],
    ["a timestamp without offset", { occurredAt: "2026-12-21T10:02:00" }],
    ["an unexpected field", { channelId: "x" }],
  ])("rejects %s", (_label, override) => {
    expect(
      notificationEventSchema.safeParse({ ...toNotificationEvent(outbox), ...override }).success,
    ).toBe(false);
  });
});

describe("notifier messages", () => {
  const test = {
    kind: "channel_test",
    channelId: "9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e",
    requestedAt: "2026-12-21T10:05:00.000Z",
  } as const;

  it("accepts both incident events and channel tests, and tells them apart", () => {
    const event = notifierMessageSchema.parse(toNotificationEvent(outbox));
    const parsedTest = notifierMessageSchema.parse(test);
    expect(isChannelTest(event)).toBe(false);
    expect(isChannelTest(parsedTest)).toBe(true);
    expect(parsedTest).toEqual(test);
  });

  it("rejects a channel test with extra or malformed fields", () => {
    expect(notifierMessageSchema.safeParse({ ...test, channelId: "nope" }).success).toBe(false);
    expect(notifierMessageSchema.safeParse({ ...test, secret: "x" }).success).toBe(false);
  });
});
