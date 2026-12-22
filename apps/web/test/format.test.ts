import { describe, expect, it } from "vitest";
import {
  axisTimeLabels,
  formatAgo,
  formatDuration,
  formatMs,
  formatTime,
  formatUptime,
  slugify,
} from "../src/lib/format.js";

describe("formatUptime", () => {
  it("truncates so a shortfall never reads as 100%", () => {
    expect(formatUptime(1)).toBe("100%");
    expect(formatUptime(0.99996)).toBe("99.99%");
    expect(formatUptime(0.9999999)).toBe("99.99%");
  });

  it("uses one decimal below 99%", () => {
    expect(formatUptime(0.9876)).toBe("98.7%");
    expect(formatUptime(0.4)).toBe("40.0%");
    expect(formatUptime(0)).toBe("0.0%");
  });

  it("shows a dash without data", () => {
    expect(formatUptime(null)).toBe("–");
  });
});

describe("formatDuration", () => {
  it.each([
    [0, "0 s"],
    [-5, "0 s"],
    [44.6, "45 s"],
    [60, "1 min"],
    [3599, "59 min"],
    [3600, "1 h"],
    [12_000, "3 h 20 min"],
    [86_400, "1 d"],
    [187_200, "2 d 4 h"],
  ])("%d s reads %s", (seconds, expected) => {
    expect(formatDuration(seconds)).toBe(expected);
  });
});

describe("formatAgo", () => {
  const now = new Date("2026-12-22T12:00:00Z");
  const ago = (seconds: number) => formatAgo(new Date(now.getTime() - seconds * 1000), now);

  it("counts up through seconds, minutes, hours and days", () => {
    expect(ago(2)).toBe("just now");
    expect(ago(42)).toBe("42 s ago");
    expect(ago(5 * 60)).toBe("5 min ago");
    expect(ago(3 * 3600)).toBe("3 h ago");
    expect(ago(3 * 86_400)).toBe("3 d ago");
  });
});

describe("formatMs", () => {
  it("switches to seconds from 10 s", () => {
    expect(formatMs(27.4)).toBe("27 ms");
    expect(formatMs(9_999)).toBe("9999 ms");
    expect(formatMs(12_340)).toBe("12.3 s");
    expect(formatMs(null)).toBe("–");
  });
});

describe("formatTime", () => {
  const now = new Date("2026-12-22T12:00:00Z");

  it("shows the time alone for today, in the operator's zone", () => {
    expect(formatTime(new Date("2026-12-22T09:05:00Z"), "UTC", now)).toBe("09:05");
    expect(formatTime(new Date("2026-12-22T09:05:00Z"), "Asia/Kolkata", now)).toBe("14:35");
  });

  it("adds the weekday within the week and the date before that", () => {
    expect(formatTime(new Date("2026-12-20T09:05:00Z"), "UTC", now)).toBe("Sun 09:05");
    expect(formatTime(new Date("2026-11-02T09:05:00Z"), "UTC", now)).toBe("2 Nov, 09:05");
  });
});

describe("axisTimeLabels", () => {
  const at = (iso: string) => new Date(iso).getTime() / 1000;

  it("shows times, with the date where each day starts", () => {
    const ticks = [
      at("2026-12-21T20:00:00Z"),
      at("2026-12-21T22:00:00Z"),
      at("2026-12-22T00:00:00Z"),
    ];
    expect(axisTimeLabels(ticks, "UTC")).toEqual(["20:00\n21 Dec", "22:00", "00:00\n22 Dec"]);
  });

  it("shows dates alone for ranges over two days", () => {
    const ticks = [at("2026-12-01T00:00:00Z"), at("2026-12-08T00:00:00Z")];
    expect(axisTimeLabels(ticks, "UTC")).toEqual(["1 Dec", "8 Dec"]);
  });

  it("returns nothing for no ticks", () => {
    expect(axisTimeLabels([], "UTC")).toEqual([]);
  });
});

describe("slugify", () => {
  it.each([
    ["Shop API", "shop-api"],
    ["Café  Ünïcode", "cafe-unicode"],
    ["  --Edge__case!!  ", "edge-case"],
    ["日本", ""],
  ])("%s → %s", (name, slug) => {
    expect(slugify(name)).toBe(slug);
  });

  it("caps the length at 64 without a trailing hyphen", () => {
    const slug = slugify(`${"a".repeat(63)} b`);
    expect(slug).toBe("a".repeat(63));
  });
});
