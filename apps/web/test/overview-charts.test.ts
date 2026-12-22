import { describe, expect, it } from "vitest";
import { columnShares, fleetHours } from "../src/components/FleetPanel.js";
import { tracePaths } from "../src/components/LatencyTrace.js";

const FIRST = new Date("2026-12-21T10:00:00.000Z");
const SECOND = new Date("2026-12-21T11:00:00.000Z");

function hour(at: Date, successCount: number, degradedCount: number, failureCount: number) {
  return {
    hour: at,
    total: successCount + degradedCount + failureCount,
    successCount,
    degradedCount,
    failureCount,
    p95Ms: null,
  };
}

describe("fleetHours", () => {
  it("adds up every monitor's checks hour by hour, oldest first", () => {
    const buckets = fleetHours([
      { hours: [hour(SECOND, 5, 0, 1), hour(FIRST, 6, 0, 0)] },
      { hours: [hour(FIRST, 4, 2, 0)] },
    ]);
    expect(buckets).toEqual([
      { start: FIRST, total: 12, successCount: 10, degradedCount: 2, failureCount: 0 },
      { start: SECOND, total: 6, successCount: 5, degradedCount: 0, failureCount: 1 },
    ]);
  });
});

describe("columnShares", () => {
  const shares = (success: number, degraded: number, failure: number) =>
    columnShares({ start: FIRST, ...hour(FIRST, success, degraded, failure) });

  it("draws nothing extra when every check passed", () => {
    expect(shares(60, 0, 0)).toEqual({ slow: 0, failed: 0 });
  });

  it("keeps a single failure among many checks visible", () => {
    expect(shares(999, 0, 1).failed).toBe(10);
  });

  it("is proportional once a share is large enough to see", () => {
    expect(shares(50, 25, 25)).toEqual({ slow: 25, failed: 25 });
  });

  it("never fills more than the column", () => {
    const { slow, failed } = shares(0, 1, 99);
    expect(slow + failed).toBe(100);
  });
});

describe("tracePaths", () => {
  it("draws one line through consecutive readings", () => {
    expect(tracePaths([100, 200, 100]).line.match(/M/g)).toHaveLength(1);
  });

  it("breaks the line where there is no reading", () => {
    const { line, area } = tracePaths([100, 200, null, 100, 200]);
    expect(line.match(/M/g)).toHaveLength(2);
    expect(area.match(/Z/g)).toHaveLength(2);
  });

  it("draws a lone reading as a dash, inside the chart", () => {
    expect(tracePaths([100, null, null]).line).toBe("M0.0 3.0L40.0 3.0");
  });

  it("draws nothing without readings", () => {
    expect(tracePaths([null, null])).toEqual({ line: "", area: "" });
  });
});
