import { describe, expect, it } from "vitest";
import {
  composeMessage,
  formatDuration,
  formatTimestamp,
  type MessageInput,
} from "../../src/format.js";

const base: MessageInput = {
  eventType: "opened",
  sequence: 0,
  maxEscalations: 3,
  incident: {
    id: "7a1d4c2e-5b3f-4e6a-8c9d-0e1f2a3b4c5d",
    severity: "down",
    startedAt: new Date("2026-12-21T10:02:00Z"),
    resolvedAt: null,
    durationSeconds: null,
    causeErrorClass: "unexpected_status",
    causeMessage: "status 503 is not one of 200",
  },
  monitor: {
    id: "4f2c2b1e-8a5d-4c1e-9f0a-3b6d7e8f9a01",
    name: "Checkout API",
    target: "https://shop.example.com/health",
  },
  timezone: "Asia/Kolkata",
  publicBaseUrl: "https://app.example.com",
  now: new Date("2026-12-21T11:32:00Z"),
};

const compose = (
  overrides: Partial<MessageInput> = {},
  incident: Partial<MessageInput["incident"]> = {},
) => composeMessage({ ...base, ...overrides, incident: { ...base.incident, ...incident } });

describe("composeMessage (§6.3)", () => {
  it("an outage alert states monitor, change, reason, local time and link", () => {
    const message = compose();
    expect(message.summary).toBe(
      "DOWN: Checkout API — status 503 is not one of 200 (unexpected_status)",
    );
    expect(message.subject).toBe("DOWN: Checkout API");
    expect(message.link).toBe(
      "https://app.example.com/monitors/4f2c2b1e-8a5d-4c1e-9f0a-3b6d7e8f9a01/incidents/7a1d4c2e-5b3f-4e6a-8c9d-0e1f2a3b4c5d",
    );
    expect(message.text.split("\n")).toEqual([
      message.summary,
      "Started: 21 Dec 2026, 15:32 GMT+5:30",
      "Target: https://shop.example.com/health",
      message.link,
    ]);
  });

  it.each([
    [
      { eventType: "opened" },
      {
        severity: "degraded",
        causeErrorClass: null,
        causeMessage: "latency 900 ms above 500 ms for 3 consecutive checks",
      },
      "DEGRADED: Checkout API — latency 900 ms above 500 ms for 3 consecutive checks",
    ],
    [
      { eventType: "escalated" },
      {},
      "DOWN: Checkout API (was degraded) — status 503 is not one of 200 (unexpected_status)",
    ],
    [
      { eventType: "escalated", sequence: 2 },
      {},
      "STILL DOWN: Checkout API for 1h 30m (reminder 2 of 3) — status 503 is not one of 200 (unexpected_status)",
    ],
    [
      { eventType: "escalated", sequence: 1 },
      { severity: "degraded", causeMessage: null },
      "STILL DEGRADED: Checkout API for 1h 30m (reminder 1 of 3) — no details recorded",
    ],
    [
      { eventType: "resolved" },
      { resolvedAt: new Date("2026-12-21T10:14:04Z"), durationSeconds: 724 },
      "RECOVERED: Checkout API is back up after 12m 4s",
    ],
    [
      { eventType: "resolved" },
      { resolvedAt: new Date("2026-12-21T10:14:04Z") },
      "RECOVERED: Checkout API is back up",
    ],
    [
      { eventType: "flapping_detected" },
      {},
      "FLAPPING: Checkout API keeps switching between up and down; alerts paused for 1 hour",
    ],
  ] as const)("summarises %o", (overrides, incident, summary) => {
    expect(compose(overrides, incident).summary).toBe(summary);
  });

  it("adds the resolution time when resolved", () => {
    const message = compose(
      { eventType: "resolved" },
      { resolvedAt: new Date("2026-12-21T10:14:04Z"), durationSeconds: 724 },
    );
    expect(message.text).toContain("Resolved: 21 Dec 2026, 15:44 GMT+5:30");
  });
});

describe("formatting helpers", () => {
  it.each([
    [0, "0s"],
    [45, "45s"],
    [60, "1m"],
    [724, "12m 4s"],
    [3600, "1h"],
    [5400, "1h 30m"],
    [86_400, "1d"],
    [183_600, "2d 3h"],
    [-5, "0s"],
  ])("formatDuration(%i) = %s", (seconds, text) => {
    expect(formatDuration(seconds)).toBe(text);
  });

  it("formats in the operator's zone", () => {
    expect(formatTimestamp(new Date("2026-12-21T10:02:00Z"), "UTC")).toBe("21 Dec 2026, 10:02 UTC");
  });
});
