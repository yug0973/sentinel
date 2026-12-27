/**
 * Escaping and wording shared by the status page, its feed and its badges.
 * Everything an operator typed (titles, names, update messages) passes
 * through `escapeMarkup` before it reaches HTML, XML or SVG.
 */
import type { IncidentSeverity, IncidentUpdateStatus } from "@sentinel/core";

const ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Control characters XML 1.0 has no way to write, even escaped; one makes a whole feed unreadable. */
const UNPRINTABLE = /[^\P{Cc}\t\n\r]|[\uFFFE\uFFFF]/gu;

/** Safe in text and in quoted attributes, for HTML and XML alike. */
export function escapeMarkup(value: string): string {
  return value.replace(UNPRINTABLE, "").replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char);
}

const DATE_TIME = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const DAY = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });

/** "21 Dec 2026, 12:30 UTC". A page without JavaScript cannot know the visitor's zone, so it says which one it uses. */
export function formatDateTimeUtc(at: Date): string {
  return `${DATE_TIME.format(at)} UTC`;
}

/** "21 Dec". */
export function formatDayUtc(at: Date): string {
  return DAY.format(at);
}

export const SEVERITY_LABEL: Readonly<Record<IncidentSeverity, string>> = {
  down: "outage",
  degraded: "degraded performance",
};

export const UPDATE_LABEL: Readonly<Record<IncidentUpdateStatus, string>> = {
  investigating: "Investigating",
  identified: "Identified",
  monitoring: "Monitoring",
  resolved: "Resolved",
};
