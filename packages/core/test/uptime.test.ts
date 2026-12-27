import { describe, expect, it } from "vitest";
import { formatDuration, formatUptime, uptimeRatio } from "../src/uptime.js";

describe("uptimeRatio", () => {
  it("counts slow checks as available and sums across buckets", () => {
    expect(
      uptimeRatio([
        { total: 10, successCount: 8, degradedCount: 1 },
        { total: 10, successCount: 10, degradedCount: 0 },
      ]),
    ).toBe(0.95);
  });

  it("is null without checks", () => {
    expect(uptimeRatio([])).toBeNull();
    expect(uptimeRatio([{ total: 0, successCount: 0, degradedCount: 0 }])).toBeNull();
  });
});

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

  it.each([
    [57, 100, "57.0%"],
    [29, 50, "58.0%"],
    [624, 625, "99.84%"],
    [999_999, 1_000_000, "99.99%"],
  ])("shows %d of %d checks exactly", (available, total, expected) => {
    expect(formatUptime(available / total)).toBe(expected);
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
