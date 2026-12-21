import { createHash } from "node:crypto";

/**
 * Stable per-monitor jitter (§3.4): `hash(monitor_id) mod (interval * 1000)`.
 *
 * Deterministic, so a monitor keeps the same phase within its interval for
 * life, and uniformly distributed, so 500 monitors on a 60-second interval
 * spread across the minute instead of all firing at :00.
 */
export function jitterOffsetMs(monitorId: string, intervalSeconds: number): number {
  assertInterval(intervalSeconds);
  // 48 bits of SHA-256: uniform, and exact within a JS number.
  const hash = createHash("sha256").update(monitorId).digest().readUIntBE(0, 6);
  return hash % (intervalSeconds * 1000);
}

/**
 * The first `next_run_at` for a monitor: the next instant strictly after
 * `now` that sits `jitterOffsetMs` into an interval-aligned window.
 *
 * Windows are aligned to the Unix epoch, so every monitor with the same
 * interval shares the same window boundaries and differs only by jitter.
 * Because the dispatcher advances `next_run_at` by exactly one interval
 * (§3.3), this phase persists forever.
 */
export function firstRunAt(jitterOffset: number, intervalSeconds: number, now: Date): Date {
  assertInterval(intervalSeconds);
  const intervalMs = intervalSeconds * 1000;
  if (!Number.isInteger(jitterOffset) || jitterOffset < 0 || jitterOffset >= intervalMs) {
    throw new RangeError(`jitter offset ${jitterOffset} is outside [0, ${intervalMs})`);
  }
  const nowMs = now.getTime();
  const windowStart = Math.floor(nowMs / intervalMs) * intervalMs;
  const candidate = windowStart + jitterOffset;
  return new Date(candidate > nowMs ? candidate : candidate + intervalMs);
}

function assertInterval(intervalSeconds: number): void {
  if (!Number.isInteger(intervalSeconds) || intervalSeconds <= 0) {
    throw new RangeError(
      `interval must be a positive integer number of seconds, got ${intervalSeconds}`,
    );
  }
}
