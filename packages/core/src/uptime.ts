/**
 * Uptime arithmetic and its wording, shared by the dashboard and the public
 * status page so both say the same thing about the same numbers. No I/O,
 * safe in the browser.
 *
 * A slow (degraded) check still counts as available: the service answered.
 */

export interface CheckCounts {
  readonly total: number;
  readonly successCount: number;
  readonly degradedCount: number;
}

/** Available checks over all checks, or null when there were none. */
export function uptimeRatio(counts: readonly CheckCounts[]): number | null {
  let total = 0;
  let available = 0;
  for (const entry of counts) {
    total += entry.total;
    available += entry.successCount + entry.degradedCount;
  }
  return total === 0 ? null : available / total;
}

/**
 * Absorbs binary rounding before truncating: 0.57 * 1000 is 569.99…, which
 * would read 56.9%. Far smaller than the share of one check in a million.
 */
const ROUNDING_SLACK = 1e-6;

/**
 * Uptime as a percentage, truncated rather than rounded so a shortfall never
 * reads as 100%: 0.99996 is "99.99%", and only a perfect record is "100%".
 * Two decimals from 99% up, where the difference between 99.9 and 99.99 matters.
 */
export function formatUptime(ratio: number | null): string {
  if (ratio === null) return "–";
  if (ratio >= 1) return "100%";
  const decimals = ratio >= 0.99 ? 2 : 1;
  const factor = 10 ** decimals;
  return `${(Math.floor(ratio * 100 * factor + ROUNDING_SLACK) / factor).toFixed(decimals)}%`;
}

/** "45 s", "12 min", "3 h 20 min", "2 d 4 h". */
export function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.round(totalSeconds));
  if (seconds < 60) return `${String(seconds)} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest === 0 ? `${String(hours)} h` : `${String(hours)} h ${String(rest)} min`;
  }
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest === 0 ? `${String(days)} d` : `${String(days)} d ${String(rest)} h`;
}
