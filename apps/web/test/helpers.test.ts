/** The pure helpers behind screens: navigation safety, shortcuts, strips, charts, timelines. */
import type { IncidentDetail, LatencySeries } from "@sentinel/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ApiError, errorMessage, request } from "../src/api/client.js";
import { readoutIndex, toColumns } from "../src/components/LatencyChart.js";
import { describeStrip, segmentKind, type StripBucket } from "../src/components/UptimeStrip.js";
import { createSequenceMatcher } from "../src/lib/shortcuts.js";
import { safeNext } from "../src/pages/AuthPage.js";
import { timelineOf } from "../src/pages/IncidentDetail.js";
import { verdict } from "../src/pages/Overview.js";
import { describeDevice } from "../src/pages/Settings.js";

describe("verdict", () => {
  const checked = new Date("2026-12-22T10:00:00Z");
  const up = { status: "UP", lastCheckedAt: checked } as const;
  const down = { status: "DOWN", lastCheckedAt: checked } as const;
  const slow = { status: "DEGRADED", lastCheckedAt: checked } as const;
  const paused = { status: "PAUSED", lastCheckedAt: checked } as const;
  const fresh = { status: "UP", lastCheckedAt: null } as const;

  it.each([
    [[up], "up", "Your monitor is up"],
    [[up, up], "up", "All 2 monitors are up"],
    [[up, paused, fresh], "up", "1 monitor up, 1 waiting for a first check, 1 paused"],
    [[up, slow], "degraded", "1 of 2 monitors degraded"],
    [[up, down, slow], "down", "1 of 3 monitors down, 1 degraded"],
    [[paused], "paused", "Every monitor is paused"],
    [[fresh, paused], "nodata", "Waiting for the first checks"],
  ])("sums up case %#", (monitors, tone, text) => {
    expect(verdict(monitors)).toEqual({ tone, text });
  });
});

describe("readoutIndex", () => {
  it("prefers the hovered bucket, and falls back to the latest with checks", () => {
    expect(readoutIndex([10, null, 30, null], 0)).toBe(0);
    expect(readoutIndex([10, null, 30, null], 1)).toBe(2);
    expect(readoutIndex([10, null, 30, null], null)).toBe(2);
    expect(readoutIndex([null, null], null)).toBeNull();
  });
});

describe("safeNext", () => {
  it("keeps same-app paths", () => {
    expect(safeNext("/monitors/abc?tab=1")).toBe("/monitors/abc?tab=1");
  });

  it.each([
    null,
    "",
    "https://evil.example",
    "//evil.example",
    "/\\evil.example",
    "javascript:alert(1)",
  ])("sends %s to the overview", (next) => {
    expect(safeNext(next)).toBe("/");
  });
});

describe("createSequenceMatcher", () => {
  const sequences = ["g o", "g i", "/", "?"];

  it("matches single keys and two-key sequences", () => {
    const match = createSequenceMatcher(sequences);
    expect(match("/", 0)).toBe("/");
    expect(match("g", 100)).toBeNull();
    expect(match("o", 200)).toBe("g o");
  });

  it("forgets a prefix after the timeout", () => {
    const match = createSequenceMatcher(sequences);
    expect(match("g", 0)).toBeNull();
    expect(match("o", 5_000)).toBeNull();
  });

  it("restarts from a key that begins a new sequence", () => {
    const match = createSequenceMatcher(sequences);
    expect(match("g", 0)).toBeNull();
    expect(match("x", 100)).toBeNull();
    expect(match("g", 200)).toBeNull();
    expect(match("i", 300)).toBe("g i");
  });

  it("matches a single-key shortcut typed after a dangling prefix", () => {
    const match = createSequenceMatcher(sequences);
    expect(match("g", 0)).toBeNull();
    expect(match("?", 100)).toBe("?");
  });
});

const bucket = (patch: Partial<StripBucket>): StripBucket => ({
  start: new Date("2026-12-22T00:00:00Z"),
  total: 10,
  successCount: 10,
  degradedCount: 0,
  failureCount: 0,
  ...patch,
});

describe("uptime strip", () => {
  it("ranks failures above slowness above success", () => {
    expect(segmentKind(bucket({ total: 0, successCount: 0 }))).toBe("nodata");
    expect(segmentKind(bucket({ failureCount: 1, degradedCount: 3 }))).toBe("down");
    expect(segmentKind(bucket({ degradedCount: 1 }))).toBe("degraded");
    expect(segmentKind(bucket({}))).toBe("up");
  });

  it("describes the strip in words for screen readers", () => {
    const buckets = [
      bucket({}),
      bucket({}),
      bucket({ failureCount: 2 }),
      bucket({ total: 0, successCount: 0 }),
    ];
    expect(describeStrip(buckets, "hours")).toBe(
      "Last 4 hours: 2 all checks passed, 1 with failures, 1 no checks.",
    );
  });
});

describe("toColumns", () => {
  it("lays out every bucket in the range, leaving gaps as nulls", () => {
    const from = new Date("2026-12-22T10:00:00Z");
    const series: LatencySeries = {
      range: "1h",
      source: "raw",
      bucketSeconds: 60,
      from,
      to: new Date(from.getTime() + 3 * 60_000),
      points: [
        {
          bucket: new Date(from.getTime() + 60_000),
          total: 1,
          successCount: 1,
          degradedCount: 0,
          failureCount: 0,
          p50Ms: 10,
          p95Ms: 20,
          p99Ms: 30,
        },
      ],
    };
    const [xs, p50, p95, p99] = toColumns(series);
    expect(xs).toEqual([0, 60, 120].map((offset) => from.getTime() / 1000 + offset));
    expect(p50).toEqual([null, 10, null]);
    expect(p95).toEqual([null, 20, null]);
    expect(p99).toEqual([null, 30, null]);
  });
});

describe("timelineOf", () => {
  const started = new Date("2026-12-22T10:00:00Z");
  const later = (minutes: number) => new Date(started.getTime() + minutes * 60_000);
  const detail = (patch: { resolvedAt: Date | null; resolvedUpdate: boolean }): IncidentDetail => ({
    incident: {
      id: "00000000-0000-4000-8000-000000000001",
      monitorId: "00000000-0000-4000-8000-000000000002",
      status: patch.resolvedAt === null ? "open" : "resolved",
      severity: "down",
      startedAt: started,
      acknowledgedAt: later(2),
      resolvedAt: patch.resolvedAt,
      causeErrorClass: "unexpected_status",
      causeMessage: "status 500 is not one of 200",
      durationSeconds: null,
      escalationCount: 0,
    },
    monitor: {
      id: "00000000-0000-4000-8000-000000000002",
      name: "Shop",
      target: "https://shop.example",
    },
    deliveries: [],
    updates: [
      { id: "u1", status: "investigating", message: "Looking", createdAt: later(1) },
      ...(patch.resolvedUpdate
        ? [{ id: "u2", status: "resolved" as const, message: "Recovered", createdAt: later(5) }]
        : []),
    ],
  });

  it("orders detection, updates and acknowledgement by time", () => {
    const events = timelineOf(detail({ resolvedAt: null, resolvedUpdate: false }));
    expect(events.map((event) => event.title)).toEqual([
      "Outage detected",
      "Update: Investigating",
      "Acknowledged; reminders stopped",
    ]);
    expect(events[0]?.body).toBe("status 500 is not one of 200");
  });

  it("shows recovery once, preferring the public update", () => {
    const withUpdate = timelineOf(detail({ resolvedAt: later(5), resolvedUpdate: true }));
    expect(withUpdate.map((event) => event.title).at(-1)).toBe("Update: Resolved");
    expect(withUpdate.some((event) => event.title === "Recovered")).toBe(false);
    const without = timelineOf(detail({ resolvedAt: later(5), resolvedUpdate: false }));
    expect(without.at(-1)?.title).toBe("Recovered");
  });
});

describe("describeDevice", () => {
  it.each([
    [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
      "Chrome on Windows",
    ],
    [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_1; rv:133.0) Gecko/20100101 Firefox/133.0",
      "Firefox on macOS",
    ],
    [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      "Safari on iOS",
    ],
    [
      "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0",
      "Edge on Windows",
    ],
    ["curl/8.5.0", "curl/8.5.0"],
    [null, "Unknown device"],
  ])("%s → %s", (userAgent, expected) => {
    expect(describeDevice(userAgent)).toBe(expected);
  });
});

describe("ApiError.fieldError", () => {
  const error = new ApiError(400, {
    type: "/problems/validation",
    title: "Invalid request",
    status: 400,
    detail: "The request is invalid.",
    instance: "/api/v1/monitors",
    errors: [
      { path: "body.target", message: "Enter a URL." },
      { path: "body.expectedStatusCodes.0", message: "Use a status from 100 to 599." },
    ],
  });

  it("finds a field's message, including nested paths", () => {
    expect(error.fieldError("target")).toBe("Enter a URL.");
    expect(error.fieldError("expectedStatusCodes")).toBe("Use a status from 100 to 599.");
    expect(error.fieldError("name")).toBeUndefined();
  });
});

describe("errorMessage", () => {
  const unreadable =
    "Sentinel sent a reply this page could not read. Reload the page and try again.";

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["is not JSON", "<html>Starting up</html>"],
    ["does not match the contract", '{"id":7}'],
  ])("explains a reply that %s", async (_label, body) => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(body, { status: 200 })));
    const error: unknown = await request("GET", "/x", z.object({ id: z.string() })).catch(
      (reason: unknown) => reason,
    );
    expect(errorMessage(error)).toBe(unreadable);
  });

  it("keeps a message already written for people", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    const error: unknown = await request("GET", "/x", z.unknown()).catch(
      (reason: unknown) => reason,
    );
    expect(errorMessage(error)).toMatch(/^Sentinel is unreachable\./);
  });
});
