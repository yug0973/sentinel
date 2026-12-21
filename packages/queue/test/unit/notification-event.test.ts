import { describe, expect, it } from "vitest";
import { notificationEventSchema, toNotificationEvent } from "../../src/jobs.js";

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
