import { describe, expect, it } from "vitest";
import { TaskPool } from "../../src/task-pool.js";

describe("TaskPool", () => {
  it("runs up to capacity, reports room, and waits for every task", async () => {
    const errors: unknown[] = [];
    const pool = new TaskPool(2, (error) => errors.push(error));
    const release: (() => void)[] = [];
    const task = () => new Promise<void>((resolve) => release.push(resolve));

    expect(pool.tryRun(task)).toBe(true);
    expect(pool.tryRun(() => Promise.reject(new Error("boom")))).toBe(true);
    expect(pool.tryRun(task)).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toEqual([new Error("boom")]);
    expect(pool.available).toBe(1);
    expect(pool.size).toBe(1);

    let idle = false;
    const waiting = pool.idle().then(() => {
      idle = true;
    });
    await Promise.resolve();
    expect(idle).toBe(false);
    release.forEach((done) => {
      done();
    });
    await waiting;
    expect(pool.available).toBe(2);
  });

  it("rejects a nonsensical capacity", () => {
    expect(() => new TaskPool(0, () => undefined)).toThrow(RangeError);
  });
});
