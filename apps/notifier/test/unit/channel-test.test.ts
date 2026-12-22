import { describe, expect, it } from "vitest";
import { testMessage } from "../../src/channel-test.js";
import { webhookPayload } from "../../src/senders.js";

describe("channel test messages", () => {
  const message = testMessage("On-call", "https://app.example.com/channels/abc");

  it("names the channel and links back to it", () => {
    expect(message.summary).toBe('Sentinel test message for "On-call"');
    expect(message.subject).toBe(message.summary);
    expect(message.text.split("\n")).toEqual([
      message.summary,
      "If you can read this, Sentinel alerts will reach you here.",
      "Channel: https://app.example.com/channels/abc",
    ]);
  });

  it("serialises as a webhook payload with no incident or monitor", () => {
    const body: unknown = JSON.parse(
      webhookPayload(
        { eventType: "test", deliveryId: "test-1-0", sequence: 0, message },
        new Date("2026-12-21T10:00:00Z"),
      ),
    );
    expect(body).toEqual({
      event: "test",
      sequence: 0,
      deliveryId: "test-1-0",
      sentAt: "2026-12-21T10:00:00.000Z",
      summary: message.summary,
      url: message.link,
      monitor: null,
      incident: null,
    });
  });
});
