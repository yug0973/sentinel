/**
 * How readings are written: times in the operator's own time zone, latency
 * in milliseconds, uptime with as many decimals as it takes to show that
 * 99.9 % is not 100 %.
 */

/** "14:05" today, "Mon 14:05" this week, "3 Dec 14:05" otherwise. */
export function formatTime(at: Date, timeZone: string, now: Date = new Date()): string {
  const ageMs = now.getTime() - at.getTime();
  const sameDay =
    new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" }).format(at) ===
    new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" }).format(now);
  const options: Intl.DateTimeFormatOptions = sameDay
    ? { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
    : ageMs >= 0 && ageMs < 6 * 86_400_000
      ? { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
      : {
          timeZone,
          day: "numeric",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        };
  return new Intl.DateTimeFormat("en-GB", options).format(at);
}

/**
 * Labels for a chart's time axis (ticks in epoch seconds). Ranges up to two
 * days show times, with the date on the first tick and wherever a day starts;
 * longer ranges show dates only.
 */
export function axisTimeLabels(ticks: readonly number[], timeZone: string): string[] {
  const first = ticks[0];
  const last = ticks.at(-1);
  if (first === undefined || last === undefined) return [];
  const day = new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short" });
  if (last - first > 2 * 86_400) return ticks.map((tick) => day.format(new Date(tick * 1000)));
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  let previousDay = "";
  return ticks.map((tick) => {
    const at = new Date(tick * 1000);
    const date = day.format(at);
    const label = date === previousDay ? time.format(at) : `${time.format(at)}\n${date}`;
    previousDay = date;
    return label;
  });
}

/** Full timestamp for titles and screen readers. */
export function formatDateTime(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    dateStyle: "medium",
    timeStyle: "medium",
    hourCycle: "h23",
  }).format(at);
}

export function formatDay(at: Date): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
  }).format(at);
}

/** "just now", "42 s ago", "5 min ago", "3 h ago", "2 d ago". */
export function formatAgo(at: Date, now: Date = new Date()): string {
  const seconds = Math.round((now.getTime() - at.getTime()) / 1000);
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${String(seconds)} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${String(hours)} h ago`;
  return `${String(Math.floor(hours / 24))} d ago`;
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

export function formatMs(ms: number | null): string {
  if (ms === null) return "–";
  return ms >= 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${String(Math.round(ms))} ms`;
}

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
  return `${(Math.floor(ratio * 100 * factor) / factor).toFixed(decimals)}%`;
}

/** A project slug from its name: "Shop API" → "shop-api", "Café" → "cafe". */
export function slugify(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{Mark}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
}
