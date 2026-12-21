import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { firstRunAt, jitterOffsetMs } from "../../src/scheduling.js";

describe("jitterOffsetMs", () => {
  it("is deterministic for a given monitor and interval", () => {
    const id = "0b7c6f5e-3f2a-4d7e-9a51-2a3f0d1c4b6e";
    expect(jitterOffsetMs(id, 60)).toBe(jitterOffsetMs(id, 60));
  });

  it("always falls within [0, interval)", () => {
    for (let i = 0; i < 2_000; i++) {
      const interval = [30, 60, 300, 86_400][i % 4] ?? 60;
      const offset = jitterOffsetMs(randomUUID(), interval);
      expect(offset).toBeGreaterThanOrEqual(0);
      expect(offset).toBeLessThan(interval * 1000);
      expect(Number.isInteger(offset)).toBe(true);
    }
  });

  it("spreads monitors on the same interval uniformly (no thundering herd)", () => {
    // 5,000 monitors on 60s, bucketed into 10 six-second slices: each slice
    // should hold ~500. A herd at :00 would put nearly all in the first.
    const buckets = new Array<number>(10).fill(0);
    for (let i = 0; i < 5_000; i++) {
      const slice = Math.floor(jitterOffsetMs(randomUUID(), 60) / 6_000);
      buckets[slice] = (buckets[slice] ?? 0) + 1;
    }
    for (const count of buckets) {
      expect(count).toBeGreaterThan(400);
      expect(count).toBeLessThan(600);
    }
  });

  it.each([0, -60, 1.5, Number.NaN])("rejects invalid interval %s", (interval) => {
    expect(() => jitterOffsetMs(randomUUID(), interval)).toThrow(RangeError);
  });
});

describe("firstRunAt", () => {
  const now = new Date("2026-12-21T10:00:30.000Z"); // 30s into a 60s window

  it("schedules later in the current window when the offset is still ahead", () => {
    expect(firstRunAt(45_000, 60, now).toISOString()).toBe("2026-12-21T10:00:45.000Z");
  });

  it("schedules in the next window when the offset has passed", () => {
    expect(firstRunAt(10_000, 60, now).toISOString()).toBe("2026-12-21T10:01:10.000Z");
  });

  it("never schedules at exactly now", () => {
    expect(firstRunAt(30_000, 60, now).toISOString()).toBe("2026-12-21T10:01:30.000Z");
  });

  it("is always strictly after now and within one interval", () => {
    for (let offset = 0; offset < 300_000; offset += 7_919) {
      const at = firstRunAt(offset, 300, now).getTime();
      expect(at).toBeGreaterThan(now.getTime());
      expect(at - now.getTime()).toBeLessThanOrEqual(300_000);
    }
  });

  it("keeps the jitter phase: run time minus offset lands on an interval boundary", () => {
    const at = firstRunAt(12_345, 300, now).getTime();
    expect((at - 12_345) % 300_000).toBe(0);
  });

  it.each([-1, 60_000, 1.5])("rejects an out-of-range offset %s", (offset) => {
    expect(() => firstRunAt(offset, 60, now)).toThrow(RangeError);
  });
});
