/**
 * The public status page's pure parts (§10): what each service's state is,
 * how the page, badge and feed are written, and the transfer budget.
 */
import { createHash } from "node:crypto";
import { brotliCompressSync, gzipSync } from "node:zlib";
import type { PublicDay, PublicIncident, PublicMonitor, StatusPage } from "@sentinel/db";
import { describe, expect, it } from "vitest";
import { matchesEtag, negotiateEncoding } from "../../src/http-cache.js";
import { badgeColour, renderBadge, textWidth } from "../../src/status-page/badge.js";
import { renderFeed } from "../../src/status-page/feed.js";
import { escapeMarkup } from "../../src/status-page/markup.js";
import { renderStatusPage } from "../../src/status-page/render.js";
import {
  buildView,
  dayToneOf,
  groupMonitors,
  overallStateOf,
  publicStateOf,
  type MonitorView,
  type StatusData,
} from "../../src/status-page/view.js";

const DAY_MS = 86_400_000;
const NOW = new Date("2026-12-21T12:30:45.000Z");
const TODAY = new Date("2026-12-21T00:00:00.000Z");
const LINKS = { canonical: "https://status.example.test/s/acme", basePath: "/s/acme" };

function page(overrides: Partial<StatusPage> = {}): StatusPage {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    projectId: "00000000-0000-4000-8000-000000000002",
    slug: "acme",
    customDomain: null,
    customDomainVerifiedAt: null,
    title: "Acme",
    description: "",
    published: true,
    showUptimePercentage: true,
    showLatency: false,
    theme: {},
    createdAt: TODAY,
    ...overrides,
  };
}

function monitor(index: number, overrides: Partial<PublicMonitor> = {}): PublicMonitor {
  return {
    monitorId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    displayName: `Service ${String(index)}`,
    groupName: null,
    status: "UP",
    paused: false,
    flapping: false,
    inMaintenance: false,
    ...overrides,
  };
}

function day(offset: number, counts: Partial<PublicDay> = {}): PublicDay {
  return {
    day: new Date(TODAY.getTime() - offset * DAY_MS),
    total: 2880,
    successCount: 2880,
    degradedCount: 0,
    failureCount: 0,
    ...counts,
  };
}

/** 90 days, oldest first, every day checked and clean unless overridden. */
function history(overrides: Record<number, Partial<PublicDay>> = {}): PublicDay[] {
  return Array.from({ length: 90 }, (_, index) => day(89 - index, overrides[89 - index]));
}

function data(overrides: Partial<StatusData> = {}): StatusData {
  const monitors = overrides.monitors ?? [monitor(1)];
  return {
    page: page(),
    monitors,
    history: new Map(monitors.map((entry) => [entry.monitorId, history()])),
    latency: new Map(),
    incidents: [],
    ...overrides,
  };
}

function incident(overrides: Partial<PublicIncident> = {}): PublicIncident {
  return {
    id: "00000000-0000-4000-8000-0000000000aa",
    monitorId: monitor(1).monitorId,
    severity: "down",
    startedAt: new Date(NOW.getTime() - 42 * 60_000),
    resolvedAt: null,
    durationSeconds: null,
    updates: [],
    ...overrides,
  };
}

describe("publicStateOf", () => {
  it.each([
    [{}, "operational"],
    [{ status: "DEGRADED" as const }, "degraded"],
    [{ status: "DOWN" as const }, "outage"],
    [{ status: "DOWN" as const, paused: true }, "paused"],
    // Planned work is not an outage.
    [{ status: "DOWN" as const, inMaintenance: true }, "maintenance"],
  ])("%o is %s", (overrides, expected) => {
    expect(publicStateOf(monitor(1, overrides))).toBe(expected);
  });
});

describe("overallStateOf", () => {
  it("is the worst state, ignoring paused and maintenance", () => {
    expect(overallStateOf([])).toBe("operational");
    expect(overallStateOf(["operational", "paused", "maintenance"])).toBe("operational");
    expect(overallStateOf(["operational", "degraded"])).toBe("degraded");
    expect(overallStateOf(["degraded", "outage", "operational"])).toBe("outage");
  });
});

describe("dayToneOf", () => {
  it("separates clean, disrupted, failing and unchecked days", () => {
    expect(dayToneOf(day(0))).toBe("up");
    expect(dayToneOf(day(0, { successCount: 2879, degradedCount: 1 }))).toBe("partial");
    expect(dayToneOf(day(0, { successCount: 2860, failureCount: 20 }))).toBe("partial");
    expect(dayToneOf(day(0, { successCount: 2800, failureCount: 80 }))).toBe("down");
    expect(dayToneOf(day(0, { total: 0, successCount: 0 }))).toBe("none");
  });
});

describe("groupMonitors", () => {
  const view = (name: string, group: string | null) =>
    ({ id: name, name, group }) as MonitorView & { group: string | null };

  it("keeps first-appearance order and joins consecutive ungrouped monitors", () => {
    const groups = groupMonitors([
      view("a", null),
      view("b", null),
      view("c", "Edge"),
      view("d", "Core"),
      view("e", "Edge"),
      view("f", null),
    ]);
    expect(groups.map((group) => [group.name, group.monitors.map((entry) => entry.name)])).toEqual([
      [null, ["a", "b"]],
      ["Edge", ["c", "e"]],
      ["Core", ["d"]],
      [null, ["f"]],
    ]);
  });
});

describe("buildView", () => {
  it("truncates to the minute and measures open incidents up to it", () => {
    const view = buildView(data({ incidents: [incident()] }), NOW);
    expect(view.asOf).toEqual(new Date("2026-12-21T12:30:00.000Z"));
    expect(view.active[0]?.durationSeconds).toBe(42 * 60 - 45);
    expect(view.active[0]?.monitorName).toBe("Service 1");
    expect(view.resolved).toEqual([]);
  });

  it("splits resolved incidents and keeps their recorded duration", () => {
    const resolved = incident({ resolvedAt: NOW, durationSeconds: 600 });
    const view = buildView(data({ incidents: [resolved] }), NOW);
    expect(view.active).toEqual([]);
    expect(view.resolved[0]?.durationSeconds).toBe(600);
  });

  it("computes uptime over the whole bar and hides latency unless enabled", () => {
    const entry = monitor(1);
    const input = data({
      monitors: [entry],
      history: new Map([
        [entry.monitorId, history({ 3: { successCount: 0, failureCount: 2880 } })],
      ]),
      latency: new Map([[entry.monitorId, 182]]),
    });
    const hidden = buildView(input, NOW).groups[0]?.monitors[0];
    expect(hidden?.uptime).toBeCloseTo(89 / 90, 10);
    expect(hidden?.latencyMs).toBeNull();
    expect(hidden?.days[86]?.tone).toBe("down");

    const shown = buildView({ ...input, page: page({ showLatency: true }) }, NOW);
    expect(shown.groups[0]?.monitors[0]?.latencyMs).toBe(182);
  });

  it("reports the worst state in the banner", () => {
    const view = buildView(data({ monitors: [monitor(1), monitor(2, { status: "DOWN" })] }), NOW);
    expect(view.overall).toBe("outage");
  });
});

describe("renderStatusPage", () => {
  const hostile = "<script>alert(1)</script>";

  it("escapes everything an operator typed and carries no script", () => {
    const entry = monitor(1, { displayName: hostile, groupName: `"><img src=x>` });
    const { html } = renderStatusPage(
      buildView(
        data({
          page: page({ title: hostile, description: `a & b` }),
          monitors: [entry],
          incidents: [
            incident({
              updates: [
                {
                  id: "u1",
                  status: "identified",
                  message: `</p>${hostile}`,
                  createdAt: NOW,
                },
              ],
            }),
          ],
        }),
        NOW,
      ),
      LINKS,
    );
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain(`"><img`);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("a &amp; b");
  });

  it("allows its stylesheet by hash and nothing else", () => {
    const { html, contentSecurityPolicy } = renderStatusPage(buildView(data(), NOW), LINKS);
    const css = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
    const hash = createHash("sha256").update(css).digest("base64");
    expect(contentSecurityPolicy).toContain(`style-src 'sha256-${hash}'`);
    expect(contentSecurityPolicy).toContain("default-src 'none'");
    expect(contentSecurityPolicy).not.toContain("script-src");
    expect(html).not.toMatch(/\sstyle="/);
  });

  it("applies a valid accent colour and ignores anything else", () => {
    const accent = renderStatusPage(
      buildView(data({ page: page({ theme: { accentColor: "#0a7cff" } }) }), NOW),
      LINKS,
    );
    expect(accent.html).toContain("--accent:#0a7cff");
    const forged = renderStatusPage(
      buildView(data({ page: page({ theme: { accentColor: "red}body{display:none" } }) }), NOW),
      LINKS,
    );
    expect(forged.html).not.toContain("display:none");
  });

  it("keeps the icon sheet out of the layout", () => {
    // `hidden` means nothing on an <svg>: unsized, it would push the page down 150 px.
    const { html } = renderStatusPage(buildView(data(), NOW), LINKS);
    expect(html).toContain('<svg class="sprite" width="0" height="0"');
  });

  it("states the banner, each service's state and the bar in words", () => {
    const { html } = renderStatusPage(
      buildView(
        data({
          monitors: [
            monitor(1, { status: "DOWN" }),
            monitor(2, { inMaintenance: true }),
            monitor(3, { flapping: true, status: "DEGRADED" }),
          ],
          incidents: [incident()],
        }),
        NOW,
      ),
      LINKS,
    );
    expect(html).toContain("Major outage");
    expect(html).toContain("Under maintenance");
    expect(html).toContain("Intermittent");
    expect(html).toContain('aria-label="Service 1, last 90 days: 100% uptime."');
    expect(html).toContain("Service 1: outage");
    expect(html).toContain("ongoing for 41 min");
    expect(html).toContain("No updates posted yet.");
    expect(html.match(/<rect x="\d+" width="4"/g)).toHaveLength(270);
    expect(html).toContain('href="/s/acme/feed.rss"');
    expect(html).toContain('<link rel="canonical" href="https://status.example.test/s/acme">');
  });

  it("names a bad day in a tooltip", () => {
    const entry = monitor(1);
    const { html } = renderStatusPage(
      buildView(
        data({
          monitors: [entry],
          history: new Map([
            [entry.monitorId, history({ 0: { successCount: 2800, failureCount: 80 } })],
          ]),
        }),
        NOW,
      ),
      LINKS,
    );
    expect(html).toContain("<title>21 Dec: 97.2% uptime, 80 of 2880 checks failed</title>");
    expect(html).toContain("1 day with an outage");
  });

  it("stays under 15 KB compressed with ten services, history and incidents", () => {
    const monitors = Array.from({ length: 10 }, (_, index) =>
      monitor(index + 1, { groupName: index < 5 ? "Public" : "Internal" }),
    );
    const histories = new Map(
      monitors.map((entry, index) => [
        entry.monitorId,
        history({
          [index * 7]: { successCount: 2700, failureCount: 180 },
          [index * 3 + 1]: { successCount: 2870, degradedCount: 10 },
        }),
      ]),
    );
    const incidents = Array.from({ length: 8 }, (_, index) =>
      incident({
        id: `00000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`,
        resolvedAt: index === 0 ? null : new Date(NOW.getTime() - index * DAY_MS),
        durationSeconds: index === 0 ? null : 900,
        updates: [
          {
            id: `a${String(index)}`,
            status: "investigating",
            message: "Looking into elevated errors on checkout.",
            createdAt: NOW,
          },
          {
            id: `b${String(index)}`,
            status: "resolved",
            message: "A bad deploy was rolled back.",
            createdAt: NOW,
          },
        ],
      }),
    );
    const { html } = renderStatusPage(
      buildView(
        data({ page: page({ showLatency: true }), monitors, history: histories, incidents }),
        NOW,
      ),
      LINKS,
    );
    expect(gzipSync(html, { level: 9 }).byteLength).toBeLessThan(15 * 1024);
    expect(brotliCompressSync(html).byteLength).toBeLessThan(15 * 1024);
  });
});

describe("renderBadge", () => {
  it("reads uptime | value with the threshold colour", () => {
    const svg = renderBadge(0.99853);
    expect(svg).toContain(">uptime</text>");
    expect(svg).toContain(">99.85%</text>");
    expect(svg).toContain('aria-label="uptime: 99.85%"');
    expect(svg).toContain('fill="#97ca00"');
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="\d+" height="20"/);
    expect(svg).not.toMatch(/<script|href=/i);
  });

  it("says no data in grey without checks", () => {
    expect(renderBadge(null)).toContain(">no data</text>");
    expect(badgeColour(null)).toBe("#9f9f9f");
  });

  it.each([
    [1, "#4c1"],
    [0.999, "#4c1"],
    [0.995, "#97ca00"],
    [0.98, "#dfb317"],
    [0.96, "#fe7d37"],
    [0.5, "#e05d44"],
  ])("%d is %s", (ratio, colour) => {
    expect(badgeColour(ratio)).toBe(colour);
  });

  it("widens with its text", () => {
    expect(textWidth("100%")).toBeLessThan(textWidth("99.94%"));
  });
});

describe("renderFeed", () => {
  it("lists open incidents, then resolved ones, with escaped text", () => {
    const view = buildView(
      data({
        monitors: [monitor(1, { displayName: "API & <Edge>" })],
        incidents: [
          incident(),
          incident({
            id: "00000000-0000-4000-8000-0000000000bb",
            resolvedAt: NOW,
            durationSeconds: 600,
            updates: [{ id: "u", status: "resolved", message: "Fixed <now>", createdAt: NOW }],
          }),
        ],
      }),
      NOW,
    );
    const xml = renderFeed(view, {
      page: "https://status.example.test/s/acme",
      feed: "https://status.example.test/s/acme/feed.rss",
    });
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    const titles = [...xml.matchAll(/<item><title>(.*?)<\/title>/g)].map((match) => match[1]);
    expect(titles).toEqual([
      "API &amp; &lt;Edge&gt;: outage (ongoing)",
      "API &amp; &lt;Edge&gt;: outage (resolved)",
    ]);
    expect(xml).toContain(
      "<link>https://status.example.test/s/acme#incident-00000000-0000-4000-8000-0000000000aa</link>",
    );
    expect(xml).toContain("Fixed &lt;now&gt;");
    expect(xml).toContain('<guid isPermaLink="false">sentinel-incident-');
    expect(xml).not.toMatch(
      /<(?!\/?(rss|channel|title|link|description|language|lastBuildDate|atom:link|item|guid|pubDate)\b|\?xml)/,
    );
  });
});

describe("content negotiation", () => {
  it.each([
    [undefined, "identity"],
    ["", "identity"],
    ["gzip, deflate", "gzip"],
    ["gzip, deflate, br", "br"],
    ["br;q=0, gzip", "gzip"],
    ["br;q=0.0", "identity"],
    ["*", "gzip"],
    ["gzip;q=0, *", "identity"],
    ["*, br;q=0", "gzip"],
  ])("Accept-Encoding %o picks %s", (header, expected) => {
    expect(negotiateEncoding(header)).toBe(expected);
  });

  it("matches If-None-Match lists, weak tags and *", () => {
    expect(matchesEtag(undefined, '"a"')).toBe(false);
    expect(matchesEtag('"b", W/"a"', '"a"')).toBe(true);
    expect(matchesEtag("*", '"a"')).toBe(true);
    expect(matchesEtag('"b"', '"a"')).toBe(false);
  });
});

describe("escapeMarkup", () => {
  it("escapes the five characters that matter", () => {
    expect(escapeMarkup(`<a href="x">'&'</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;",
    );
  });

  it("drops control characters XML cannot carry, keeping tabs and line breaks", () => {
    expect(escapeMarkup("a\u0000b\u0008c\u001b\td\r\ne\uffff")).toBe("abc\td\r\ne");
    expect(escapeMarkup("Café \u{1F525}")).toBe("Café \u{1F525}");
  });
});
