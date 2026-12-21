import { describe, expect, it } from "vitest";
import {
  isTimeZone,
  timeZoneSchema,
  CHANNEL_CONFIG_SCHEMAS,
  localMinuteOfDay,
  parseChannelConfig,
  previewChannelConfig,
  quietHoursEnd,
  quietHoursSchema,
  retryDelayMs,
  type QuietHoursSettings,
} from "../src/index.js";

const BOT_TOKEN = "123456789:AAH4bX9kZ2c3d4e5f6g7h8i9j0kLmNoPqRs";

describe("channel configs", () => {
  it.each([
    ["telegram", { botToken: BOT_TOKEN, chatId: "-1001234567890" }],
    ["telegram", { botToken: BOT_TOKEN, chatId: "@sentinel_ops" }],
    ["email", { toAddress: "oncall@example.com" }],
    ["webhook", { url: "https://hooks.example.com/sentinel", secret: "0123456789abcdef" }],
    ["slack", { url: "https://hooks.slack.com/services/T000/B000/XXXX" }],
    ["discord", { url: "https://discord.com/api/webhooks/1/abc" }],
  ] as const)("accepts a valid %s config", (type, config) => {
    expect(parseChannelConfig(type, config)).toEqual({ ok: true, value: { type, config } });
  });

  it.each([
    ["telegram", { botToken: "not-a-token", chatId: "1" }, "botToken"],
    ["telegram", { botToken: BOT_TOKEN, chatId: "ops" }, "chatId"],
    ["email", { toAddress: "nobody" }, "toAddress"],
    ["webhook", { url: "https://example.com/", secret: "short" }, "secret"],
    ["webhook", { url: "ftp://example.com/", secret: "0123456789abcdef" }, "url"],
    ["slack", { url: "https://example.com/", extra: true }, "(root)"],
    ["discord", { url: "javascript:alert(1)" }, "url"],
  ] as const)("rejects an invalid %s config, naming the field", (type, config, field) => {
    const parsed = parseChannelConfig(type, config);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain(field);
  });

  it("never echoes the rejected value", () => {
    const parsed = parseChannelConfig("telegram", { botToken: "leaked-secret-value", chatId: "1" });
    expect(JSON.stringify(parsed)).not.toContain("leaked-secret-value");
  });

  it("defines a schema for every channel type", () => {
    expect(Object.keys(CHANNEL_CONFIG_SCHEMAS).sort()).toEqual(
      ["discord", "email", "slack", "telegram", "webhook"].sort(),
    );
  });
});

describe("quiet hours", () => {
  const overnight: QuietHoursSettings = {
    timezone: "Asia/Kolkata",
    start: "22:00",
    end: "07:00",
    holdCritical: false,
  };

  it("validates and defaults holdCritical to false", () => {
    expect(quietHoursSchema.parse({ timezone: "UTC", start: "09:00", end: "17:00" })).toEqual({
      timezone: "UTC",
      start: "09:00",
      end: "17:00",
      holdCritical: false,
    });
    expect(
      quietHoursSchema.safeParse({ timezone: "Mars/Olympus", start: "09:00", end: "17:00" })
        .success,
    ).toBe(false);
    expect(
      quietHoursSchema.safeParse({ timezone: "UTC", start: "24:00", end: "07:00" }).success,
    ).toBe(false);
  });

  it("reads the local wall clock", () => {
    // 18:00 UTC is 23:30 in Kolkata (UTC+05:30).
    expect(localMinuteOfDay(new Date("2026-12-21T18:00:00Z"), "Asia/Kolkata")).toBe(23 * 60 + 30);
  });

  it.each([
    [
      "before midnight inside an overnight window",
      "2026-12-21T18:00:00Z",
      "2026-12-22T01:30:00.000Z",
    ],
    [
      "after midnight inside an overnight window",
      "2026-12-21T22:15:42.500Z",
      "2026-12-22T01:30:00.000Z",
    ],
    ["exactly at the start", "2026-12-21T16:30:00Z", "2026-12-22T01:30:00.000Z"],
  ])("returns the window end %s", (_label, at, end) => {
    expect(quietHoursEnd(overnight, new Date(at))?.toISOString()).toBe(end);
  });

  it.each([
    ["during the day", "2026-12-21T06:00:00Z"],
    ["exactly at the end", "2026-12-22T01:30:00Z"],
  ])("returns null outside the window: %s", (_label, at) => {
    expect(quietHoursEnd(overnight, new Date(at))).toBeNull();
  });

  it("handles a same-day window", () => {
    const daytime = { ...overnight, timezone: "UTC", start: "09:00", end: "17:00" };
    expect(quietHoursEnd(daytime, new Date("2026-12-21T12:00:00Z"))?.toISOString()).toBe(
      "2026-12-21T17:00:00.000Z",
    );
    expect(quietHoursEnd(daytime, new Date("2026-12-21T08:59:00Z"))).toBeNull();
    expect(quietHoursEnd(daytime, new Date("2026-12-21T17:00:00Z"))).toBeNull();
  });

  it("treats start == end as no window", () => {
    expect(
      quietHoursEnd({ ...overnight, end: "22:00" }, new Date("2026-12-21T17:00:00Z")),
    ).toBeNull();
  });

  it("lands on the local end time across a daylight-saving change", () => {
    const newYork = { ...overnight, timezone: "America/New_York" };
    // Spring forward 2026-03-08 02:00 → 03:00: 07:00 EDT is 11:00Z, not 12:00Z.
    expect(quietHoursEnd(newYork, new Date("2026-03-08T04:00:00Z"))?.toISOString()).toBe(
      "2026-03-08T11:00:00.000Z",
    );
    // Fall back 2026-11-01 02:00 → 01:00: 07:00 EST is 12:00Z.
    expect(quietHoursEnd(newYork, new Date("2026-11-01T04:00:00Z"))?.toISOString()).toBe(
      "2026-11-01T12:00:00.000Z",
    );
  });
});

describe("time zones", () => {
  it("accepts IANA names and refuses anything else", () => {
    expect(isTimeZone("Europe/London")).toBe(true);
    expect(isTimeZone("UTC")).toBe(true);
    expect(isTimeZone("Mars/Olympus_Mons")).toBe(false);
    expect(timeZoneSchema.safeParse("Asia/Kolkata").success).toBe(true);
    expect(timeZoneSchema.safeParse("GMT+25").success).toBe(false);
  });
});

describe("retry backoff (§6.2)", () => {
  it("is min(2^attempt × 1 s, 60 s) × random", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((attempt) => retryDelayMs(attempt, () => 0.999999))).toEqual([
      1999, 3999, 7999, 15999, 31999, 59999, 59999,
    ]);
    expect(retryDelayMs(3, () => 0)).toBe(0);
    expect(retryDelayMs(3, () => 0.5)).toBe(4000);
  });

  it("uses Math.random by default and stays within the ceiling", () => {
    for (let index = 0; index < 100; index += 1) {
      const delay = retryDelayMs(2);
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThan(4000);
    }
  });

  it("rejects attempt numbers below 1", () => {
    expect(() => retryDelayMs(0)).toThrow(RangeError);
    expect(() => retryDelayMs(1.5)).toThrow(RangeError);
  });
});

describe("previewChannelConfig (§11.2)", () => {
  it.each([
    [
      { type: "telegram", config: { botToken: BOT_TOKEN, chatId: "-100123" } },
      { botToken: "••••PqRs", chatId: "-100123" },
    ],
    [
      { type: "email", config: { toAddress: "oncall@example.com" } },
      { toAddress: "oncall@example.com" },
    ],
    [
      {
        type: "webhook",
        config: { url: "https://hooks.example.com/sentinel/abc?token=x", secret: "s".repeat(32) },
      },
      { url: "https://hooks.example.com/••••", secret: "••••" },
    ],
    [
      { type: "slack", config: { url: "https://hooks.slack.com/services/T0/B0/secret" } },
      { url: "https://hooks.slack.com/••••" },
    ],
    [
      { type: "discord", config: { url: "https://discord.com/api/webhooks/1/secret" } },
      { url: "https://discord.com/••••" },
    ],
  ] as const)("masks %o", (channel, preview) => {
    expect(previewChannelConfig(channel)).toEqual(preview);
    expect(Object.values(previewChannelConfig(channel)).join(" ")).not.toMatch(
      /s{8}|AAH4|token=x|services|webhooks|sentinel/,
    );
  });
});
