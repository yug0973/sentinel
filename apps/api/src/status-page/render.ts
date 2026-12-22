/**
 * The public status page as one HTML document (§10): no JavaScript, no web
 * fonts, no external stylesheet. It is read during outages, often on bad
 * networks, so everything it needs arrives in the first response.
 *
 * The stylesheet is inline and allowed by its SHA-256 hash in the CSP, which
 * also forbids every script: even injected markup cannot run.
 */
import { createHash } from "node:crypto";
import { formatDuration, formatUptime } from "@sentinel/core";
import {
  SEVERITY_LABEL,
  UPDATE_LABEL,
  escapeMarkup as e,
  formatDateTimeUtc,
  formatDayUtc,
} from "./markup.js";
import {
  HISTORY_DAYS,
  RESOLVED_WINDOW_DAYS,
  type DayTone,
  type DayView,
  type IncidentView,
  type MonitorView,
  type OverallState,
  type PublicState,
  type StatusView,
} from "./view.js";

export const REPOSITORY_URL = "https://github.com/yug0973/sentinel";

export interface PageLinks {
  /** Absolute URL of the page itself. */
  readonly canonical: string;
  /** Path prefix for the page's own resources: "/s/acme", or "" on a custom domain. */
  readonly basePath: string;
}

export interface RenderedPage {
  readonly html: string;
  readonly contentSecurityPolicy: string;
}

const HEX_COLOUR = /^#[0-9a-fA-F]{6}$/;

const BASE_CSS = `:root{color-scheme:light dark;--bg:#f2f2f3;--fg:#18181b;--mute:#5c5c66;--line:#dcdce0;--card:#fff;--up:#1b8a5a;--part:#b47a00;--down:#d03a2e;--none:#d2d2d7;--upt:#13694a;--partt:#7a5300;--downt:#a92c23;--maintt:#2f5c99}
@media (prefers-color-scheme:dark){:root{--bg:#111112;--fg:#f4f4f5;--mute:#a8a8b0;--line:#2f2f33;--card:#1a1a1c;--up:#4cc38a;--part:#f0b03f;--down:#ff6f61;--none:#3c3c41;--upt:#5fcf98;--partt:#f0b95a;--downt:#ff8d82;--maintt:#8fb4ec}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:1rem/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:inherit;text-underline-offset:.2em}
h1,h2,h3,p,ol,ul{margin:0}
ol,ul{padding:0;list-style:none}
.wrap{max-width:50rem;margin:0 auto;padding:0 1.25rem}
.sprite{position:absolute}
.top{border-top:4px solid var(--accent,transparent);padding:2.25rem 0 1.5rem}
.top .wrap{display:flex;gap:1rem;align-items:center}
.top img{height:2.5rem;width:auto}
h1{font-size:1.375rem;line-height:1.25;letter-spacing:-.02em}
.desc{color:var(--mute);margin-top:.25rem}
main.wrap{display:grid;gap:2.5rem;padding-bottom:3rem}
h2{font-size:1.125rem;letter-spacing:-.01em;margin-bottom:.75rem}
h3{font-size:1rem}
.mute{color:var(--mute)}
.ic{width:1em;height:1em;flex:none;fill:currentColor;vertical-align:-.125em}
.banner{display:flex;gap:1.25rem;align-items:center;padding:2.25rem 1.75rem;background:var(--card) radial-gradient(ellipse 80% 160% at 100% 0,color-mix(in oklab,currentColor 24%,transparent),transparent 75%);border:1px solid var(--line);border-radius:1rem}
.banner .ic{width:2.75rem;height:2.75rem}
.banner h2{font-size:clamp(1.5rem,5vw,2.125rem);line-height:1.15;letter-spacing:-.025em;margin:0 0 .25rem;color:var(--fg)}
.banner p{color:var(--mute)}
.s-operational{color:var(--upt)}.s-degraded{color:var(--partt)}.s-outage{color:var(--downt)}.s-maintenance,.s-paused{color:var(--maintt)}
.panel{background:var(--card);border:1px solid var(--line);border-radius:1rem}
.panel>li{padding:1.25rem 1.5rem}
.panel>li+li{border-top:1px solid var(--line)}
.group{margin:1.5rem 0 .5rem;font-size:.9375rem;color:var(--mute)}
.row{display:flex;flex-wrap:wrap;gap:.25rem 1rem;justify-content:space-between;align-items:baseline}
.name{font-weight:600}
.st{display:inline-flex;gap:.375rem;align-items:center;font-size:.9375rem}
.flap{font-size:.8125rem;border:1px solid currentColor;border-radius:1rem;padding:0 .5rem;color:var(--partt)}
.bar{display:block;width:100%;height:2.5rem;margin:.75rem 0 .375rem}
.u{fill:var(--up)}.p{fill:var(--part)}.d{fill:var(--down)}.n{fill:var(--none)}
.scale{display:flex;justify-content:space-between;gap:1rem;font-size:.8125rem;color:var(--mute)}
.legend{display:flex;flex-wrap:wrap;gap:.5rem 1.25rem;margin-top:.75rem;font-size:.8125rem;color:var(--mute)}
.legend i{display:inline-block;width:.625rem;height:.625rem;margin-right:.375rem;border-radius:2px}
.legend .u{background:var(--up)}.legend .p{background:var(--part)}.legend .d{background:var(--down)}.legend .n{background:var(--none)}
.inc{padding:1.25rem 1.5rem;border-color:color-mix(in oklab,currentColor 45%,var(--line));background:color-mix(in oklab,currentColor 9%,var(--card))}
.inc+.inc{margin-top:1rem}
.inc h3{color:var(--fg)}
.updates{margin-top:.75rem;display:grid;gap:.75rem;color:var(--fg)}
.updates p+p{white-space:pre-line}
.past>li{padding:1rem 1.5rem}
summary{cursor:pointer}
summary .mute{display:block;font-size:.9375rem}
details .updates{padding-left:1.25rem}
footer{display:flex;flex-wrap:wrap;justify-content:space-between;gap:.5rem 1rem;padding:1.5rem 1.25rem 3rem;border-top:1px solid var(--line);color:var(--mute);font-size:.9375rem}`;

/** One symbol per state; each state has its own shape so it never depends on colour alone. */
const ICONS = `<svg class="sprite" width="0" height="0" aria-hidden="true" xmlns="http://www.w3.org/2000/svg"><symbol id="i-operational" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7.5"/><path d="M4.6 8.3l2.2 2.2 4.6-4.8" fill="none" stroke="#fff" stroke-width="1.8"/></symbol><symbol id="i-degraded" viewBox="0 0 16 16"><path d="M8 .8l7.6 14H.4z"/><path d="M8 5.6v4.3m0 1.4v1.6" stroke="#fff" stroke-width="1.8"/></symbol><symbol id="i-outage" viewBox="0 0 16 16"><rect x=".5" y=".5" width="15" height="15" rx="3"/><path d="M5 5l6 6m0-6l-6 6" stroke="#fff" stroke-width="1.8"/></symbol><symbol id="i-maintenance" viewBox="0 0 16 16"><path d="M8 0l8 8-8 8-8-8z"/><path d="M8 4.5V8l2.2 1.6" fill="none" stroke="#fff" stroke-width="1.6"/></symbol><symbol id="i-paused" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7.5"/><path d="M6 5v6m4-6v6" stroke="#fff" stroke-width="1.8"/></symbol></svg>`;

const OVERALL_LABEL: Readonly<Record<OverallState, string>> = {
  operational: "All systems operational",
  degraded: "Degraded performance",
  outage: "Major outage",
};

const STATE_LABEL: Readonly<Record<PublicState, string>> = {
  operational: "Operational",
  degraded: "Degraded performance",
  outage: "Outage",
  maintenance: "Under maintenance",
  paused: "Monitoring paused",
};

const FAVICON_FILL: Readonly<Record<OverallState, string>> = {
  operational: "#1d7f45",
  degraded: "#b47a00",
  outage: "#c2352b",
};

const TONE_CLASS: Readonly<Record<DayTone, string>> = {
  up: "u",
  partial: "p",
  down: "d",
  none: "n",
};

function icon(state: PublicState): string {
  return `<svg class="ic" aria-hidden="true"><use href="#i-${state}"/></svg>`;
}

function time(at: Date, text: string = formatDateTimeUtc(at)): string {
  return `<time datetime="${at.toISOString()}">${e(text)}</time>`;
}

function plural(count: number, one: string, many: string): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

function dayTitle(day: DayView): string {
  const date = formatDayUtc(day.day);
  if (day.tone === "down" || day.failureCount > 0) {
    return `${date}: ${formatUptime(day.uptime)} uptime, ${String(day.failureCount)} of ${String(day.total)} checks failed`;
  }
  return `${date}: ${String(day.degradedCount)} of ${String(day.total)} checks slow`;
}

/** A screen reader's version of the bar. */
function barSummary(monitor: MonitorView): string {
  const counts = { up: 0, partial: 0, down: 0, none: 0 };
  for (const day of monitor.days) counts[day.tone] += 1;
  const parts = [`${monitor.name}, last ${String(HISTORY_DAYS)} days`];
  parts.push(monitor.uptime === null ? "no data yet" : `${formatUptime(monitor.uptime)} uptime`);
  const notes: string[] = [];
  if (counts.down > 0) notes.push(plural(counts.down, "day with an outage", "days with an outage"));
  if (counts.partial > 0) {
    notes.push(plural(counts.partial, "day with disruption", "days with disruption"));
  }
  if (counts.none > 0 && monitor.uptime !== null) {
    notes.push(plural(counts.none, "day without data", "days without data"));
  }
  return `${parts.join(": ")}${notes.length > 0 ? `; ${notes.join(", ")}` : ""}.`;
}

/** One rect per day (§10): days run left to right, oldest first. */
function uptimeBar(monitor: MonitorView): string {
  const rects = monitor.days
    .map((day, index) => {
      const attributes = `x="${String(index * 5)}" width="4" height="30" class="${TONE_CLASS[day.tone]}"`;
      return day.tone === "up" || day.tone === "none"
        ? `<rect ${attributes}/>`
        : `<rect ${attributes}><title>${e(dayTitle(day))}</title></rect>`;
    })
    .join("");
  const width = Math.max(1, monitor.days.length) * 5 - 1;
  return `<svg class="bar" viewBox="0 0 ${String(width)} 30" preserveAspectRatio="none" role="img" aria-label="${e(barSummary(monitor))}">${rects}</svg>`;
}

function monitorItem(monitor: MonitorView, view: StatusView): string {
  const flap = monitor.flapping ? ` <span class="flap">Intermittent</span>` : "";
  const uptime = view.showUptime
    ? `<span>${e(monitor.uptime === null ? "No data yet" : `${formatUptime(monitor.uptime)} uptime`)}</span>`
    : "";
  const latency =
    view.showLatency && monitor.latencyMs !== null
      ? `<p class="mute">Typical response ${String(Math.round(monitor.latencyMs))} ms over the last 24 hours</p>`
      : "";
  return `<li><div class="row"><span class="name">${e(monitor.name)}</span><span class="st s-${monitor.state}">${icon(monitor.state)}${STATE_LABEL[monitor.state]}${flap}</span></div>${uptimeBar(monitor)}<div class="scale" aria-hidden="true"><span>${String(HISTORY_DAYS)} days ago</span>${uptime}<span>Today</span></div>${latency}</li>`;
}

function updatesList(incident: IncidentView, empty: string): string {
  if (incident.updates.length === 0) return `<p class="updates mute">${empty}</p>`;
  const items = incident.updates
    .map(
      (update) =>
        `<li><p><strong>${UPDATE_LABEL[update.status]}</strong> <span class="mute">${time(update.createdAt)}</span></p><p>${e(update.message)}</p></li>`,
    )
    .join("");
  return `<ol class="updates">${items}</ol>`;
}

function incidentTitle(incident: IncidentView): string {
  return `${e(incident.monitorName)}: ${SEVERITY_LABEL[incident.severity]}`;
}

function activeIncident(incident: IncidentView): string {
  const tone = incident.severity === "down" ? "outage" : "degraded";
  return `<article class="panel inc s-${tone}" id="incident-${incident.id}"><h3>${incidentTitle(incident)}</h3><p class="mute">Started ${time(incident.startedAt)}, ongoing for ${formatDuration(incident.durationSeconds)}</p>${updatesList(incident, "No updates posted yet.")}</article>`;
}

function resolvedIncident(incident: IncidentView): string {
  return `<li id="incident-${incident.id}"><details><summary>${incidentTitle(incident)}<span class="mute">${time(incident.startedAt, formatDayUtc(incident.startedAt))}, lasted ${formatDuration(incident.durationSeconds)}</span></summary>${updatesList(incident, "No updates were posted.")}</details></li>`;
}

function banner(view: StatusView): string {
  const states = view.groups.flatMap((group) => group.monitors.map((monitor) => monitor.state));
  const maintenance =
    view.overall === "operational" && states.includes("maintenance")
      ? " Some services are under planned maintenance."
      : "";
  return `<section class="banner s-${view.overall}" aria-labelledby="overall">${icon(view.overall)}<div><h2 id="overall">${OVERALL_LABEL[view.overall]}</h2><p>Updated ${time(view.asOf)}.${maintenance}</p></div></section>`;
}

function services(view: StatusView): string {
  if (view.groups.length === 0) {
    return `<section aria-labelledby="services"><h2 id="services">Services</h2><p class="mute">No services are listed on this page yet.</p></section>`;
  }
  const body = view.groups
    .map((group) => {
      const heading = group.name === null ? "" : `<h3 class="group">${e(group.name)}</h3>`;
      return `${heading}<ul class="panel">${group.monitors.map((monitor) => monitorItem(monitor, view)).join("")}</ul>`;
    })
    .join("");
  const legend = `<ul class="legend" aria-label="Bar colours"><li><i class="u"></i>No problems</li><li><i class="p"></i>Some failed or slow checks</li><li><i class="d"></i>Under 99% uptime</li><li><i class="n"></i>No data</li></ul>`;
  return `<section aria-labelledby="services"><h2 id="services">Services</h2>${body}${legend}</section>`;
}

function pastIncidents(view: StatusView): string {
  const body =
    view.resolved.length === 0
      ? `<p class="mute">No incidents in the last ${String(RESOLVED_WINDOW_DAYS)} days.</p>`
      : `<ul class="panel past">${view.resolved.map(resolvedIncident).join("")}</ul>`;
  return `<section aria-labelledby="past"><h2 id="past">Past incidents</h2>${body}</section>`;
}

function faviconHref(overall: OverallState): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="${FAVICON_FILL[overall]}"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function stylesheet(view: StatusView): string {
  const accent =
    view.accentColor !== null && HEX_COLOUR.test(view.accentColor)
      ? `:root{--accent:${view.accentColor}}\n`
      : "";
  return accent + BASE_CSS;
}

function cspHash(source: string): string {
  return `'sha256-${createHash("sha256").update(source).digest("base64")}'`;
}

export function renderStatusPage(view: StatusView, links: PageLinks): RenderedPage {
  const css = stylesheet(view);
  const description =
    view.description.trim() === ""
      ? `Current status and incident history for ${view.title}.`
      : view.description;
  const logo = view.logoUrl === null ? "" : `<img src="${e(view.logoUrl)}" alt="" height="40">`;
  const descriptionLine =
    view.description.trim() === "" ? "" : `<p class="desc">${e(view.description)}</p>`;
  const active =
    view.active.length === 0
      ? ""
      : `<section aria-labelledby="active"><h2 id="active">Active incidents</h2>${view.active.map(activeIncident).join("")}</section>`;

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(view.title)} status</title><meta name="description" content="${e(description)}"><link rel="canonical" href="${e(links.canonical)}"><link rel="alternate" type="application/rss+xml" title="${e(view.title)} incidents" href="${e(links.basePath)}/feed.rss"><link rel="icon" href="${faviconHref(view.overall)}"><style>${css}</style></head>
<body>${ICONS}<header class="top"><div class="wrap">${logo}<div><h1>${e(view.title)}</h1>${descriptionLine}</div></div></header>
<main class="wrap">${banner(view)}${active}${services(view)}${pastIncidents(view)}</main>
<footer class="wrap"><a href="${e(links.basePath)}/feed.rss">Incident feed (RSS)</a><span>Powered by <a href="${REPOSITORY_URL}">Sentinel</a></span></footer>
</body></html>
`;

  return {
    html,
    contentSecurityPolicy: [
      "default-src 'none'",
      `style-src ${cspHash(css)}`,
      "img-src https: data:",
      // Same-origin fetches only, for in-page tools such as Lighthouse reading
      // /robots.txt. No script can run here, so the page itself never connects.
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
  };
}
