import { describe, expect, it } from "vitest";
import { assessPipeline, PIPELINE_SLACK_MS } from "../../src/pipeline-health.js";

const NOW = new Date("2026-12-22T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe("assessPipeline", () => {
  it("is idle with no active monitors, whatever the results", () => {
    expect(
      assessPipeline({ activeMonitors: 0, shortestIntervalSeconds: null, lastResultAt: null }, NOW),
    ).toEqual({ status: "idle", activeMonitors: 0, lastResultAt: null, staleAfterSeconds: null });
  });

  it("is ok within two of the shortest interval plus slack, and stale after", () => {
    const limit = 2 * 60_000 + PIPELINE_SLACK_MS;
    const at = (lastResultAt: Date | null) =>
      assessPipeline({ activeMonitors: 3, shortestIntervalSeconds: 60, lastResultAt }, NOW);

    expect(at(ago(limit))).toEqual({
      status: "ok",
      activeMonitors: 3,
      lastResultAt: ago(limit).toISOString(),
      staleAfterSeconds: 240,
    });
    expect(at(ago(limit + 1)).status).toBe("stale");
    expect(at(null).status).toBe("stale");
  });
});
