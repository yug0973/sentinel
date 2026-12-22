/**
 * The incident feed (§8.3): RSS 2.0 with one item per incident, open ones
 * and those resolved in the last 30 days. An item's guid is the incident id,
 * so a reader shows each incident once and refreshes it as updates arrive.
 */
import { formatDuration } from "@sentinel/core";
import { SEVERITY_LABEL, UPDATE_LABEL, escapeMarkup as e, formatDateTimeUtc } from "./markup.js";
import type { IncidentView, StatusView } from "./view.js";

export interface FeedLinks {
  /** Absolute URL of the status page. */
  readonly page: string;
  /** Absolute URL of this feed. */
  readonly feed: string;
}

function itemDescription(incident: IncidentView): string {
  const lines = [
    incident.resolvedAt === null
      ? `Started ${formatDateTimeUtc(incident.startedAt)}, ongoing for ${formatDuration(incident.durationSeconds)}.`
      : `Started ${formatDateTimeUtc(incident.startedAt)}, resolved ${formatDateTimeUtc(incident.resolvedAt)} after ${formatDuration(incident.durationSeconds)}.`,
  ];
  for (const update of incident.updates) {
    lines.push(
      "",
      `${UPDATE_LABEL[update.status]} (${formatDateTimeUtc(update.createdAt)})`,
      update.message,
    );
  }
  return lines.join("\n");
}

function item(incident: IncidentView, links: FeedLinks): string {
  const state = incident.resolvedAt === null ? "ongoing" : "resolved";
  const title = `${incident.monitorName}: ${SEVERITY_LABEL[incident.severity]} (${state})`;
  return `<item><title>${e(title)}</title><link>${e(`${links.page}#incident-${incident.id}`)}</link><guid isPermaLink="false">sentinel-incident-${incident.id}</guid><pubDate>${incident.startedAt.toUTCString()}</pubDate><description>${e(itemDescription(incident))}</description></item>`;
}

export function renderFeed(view: StatusView, links: FeedLinks): string {
  const incidents = [...view.active, ...view.resolved];
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>${e(`${view.title} incidents`)}</title><link>${e(links.page)}</link><description>${e(`Incidents on the ${view.title} status page.`)}</description><language>en</language><lastBuildDate>${view.asOf.toUTCString()}</lastBuildDate><atom:link href="${e(links.feed)}" rel="self" type="application/rss+xml"/>${incidents.map((incident) => item(incident, links)).join("")}</channel></rss>
`;
}
