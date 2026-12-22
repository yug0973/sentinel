/**
 * Public status pages over HTTP (§8.3, §10): the page, feed and badges at
 * /s/:slug and on a custom domain, caching with strong ETags and 304s,
 * compression, drafts hidden, and an outage reflected on the page.
 */
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import type { TestDatabase } from "@sentinel/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  clientFor,
  openDatabase,
  signUp,
  startHarness,
  type Client,
  type Harness,
} from "../support/harness.js";

const DAY_MS = 86_400_000;

let database: TestDatabase;
let harness: Harness;
let alice: Client;
let projectId: string;
let monitorId: string;
let pageId: string;

beforeAll(async () => {
  database = await openDatabase();
  harness = await startHarness(database);
});
afterAll(async () => {
  await harness.close();
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
  harness.clock.now = new Date("2026-12-21T12:30:00.000Z");
  alice = clientFor(harness.app, (await signUp(harness.app)).cookie);
  projectId = (await alice.post("/projects", { name: "Shop", slug: "shop" })).json<{ id: string }>()
    .id;
  const monitor = await alice.post("/monitors", {
    projectId,
    name: "Checkout",
    type: "http",
    target: "https://shop.example.com/",
    intervalSeconds: 60,
  });
  monitorId = monitor.json<{ id: string }>().id;
  const page = await alice.post("/status-pages", {
    projectId,
    slug: "shop",
    title: "Shop status",
    description: "Checkout and storefront.",
    customDomain: "status.shop.test",
    published: true,
    monitors: [{ monitorId, displayName: "Checkout" }],
  });
  expect(page.statusCode).toBe(201);
  pageId = page.json<{ id: string }>().id;

  // Yesterday: 1 failure in 1440 checks. Today: clean so far.
  const today = new Date("2026-12-21T00:00:00.000Z");
  await database.pool.query(
    `INSERT INTO check_results_daily (monitor_id, bucket, region, total, success_count, degraded_count, failure_count)
     VALUES ($1, $2, 'default', 1440, 1439, 0, 1), ($1, $3, 'default', 750, 750, 0, 0)`,
    [monitorId, new Date(today.getTime() - DAY_MS), today],
  );
});

async function verificationOf(): Promise<{ customDomainVerifiedAt: string | null }> {
  const listed = (await alice.get("/status-pages")).json<{
    items: { id: string; customDomainVerifiedAt: string | null }[];
  }>();
  const page = listed.items.find((entry) => entry.id === pageId);
  if (page === undefined) throw new Error("page not listed");
  return page;
}

function get(url: string, headers: Record<string, string> = {}) {
  return harness.app.inject({ method: "GET", url, headers });
}

describe("the page at /s/:slug", () => {
  it("renders HTML with no script, cache headers, a strong ETag and a strict CSP", async () => {
    const response = await get("/s/shop");
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(response.headers["cache-control"]).toBe(
      "public, max-age=30, stale-while-revalidate=300",
    );
    expect(response.headers.etag).toMatch(/^"[A-Za-z0-9_-]{32}"$/);
    expect(response.headers.vary).toBe("Accept-Encoding");
    expect(response.headers["content-security-policy"]).toMatch(
      /^default-src 'none'; style-src 'sha256-/,
    );
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["set-cookie"]).toBeUndefined();

    const html = response.body;
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain("<title>Shop status status</title>");
    expect(html).toContain("All systems operational");
    expect(html).toContain("Checkout");
    expect(html).toContain("99.95% uptime");
    expect(html).toContain('<link rel="canonical" href="https://status.example.test/s/shop">');
    expect(html).toContain('href="/s/shop/feed.rss"');
  });

  it("answers a repeat request with 304 and no body, then 200 once the minute turns", async () => {
    const first = await get("/s/shop");
    const etag = String(first.headers.etag);
    const repeat = await get("/s/shop", { "if-none-match": etag });
    expect(repeat.statusCode).toBe(304);
    expect(repeat.body).toBe("");
    expect(repeat.headers.etag).toBe(etag);
    expect(repeat.headers["cache-control"]).toBe("public, max-age=30, stale-while-revalidate=300");

    harness.clock.advance(20_000);
    expect((await get("/s/shop", { "if-none-match": etag })).statusCode).toBe(304);
    harness.clock.advance(60_000);
    expect((await get("/s/shop", { "if-none-match": etag })).statusCode).toBe(200);
  });

  it("changes its ETag when an incident update is posted", async () => {
    const before = String((await get("/s/shop")).headers.etag);
    const [incident] = (
      await database.pool.query<{ id: string }>(
        `INSERT INTO incidents (monitor_id, severity, started_at) VALUES ($1, 'down', $2) RETURNING id`,
        [monitorId, harness.clock.now],
      )
    ).rows;
    const middle = String((await get("/s/shop")).headers.etag);
    expect(middle).not.toBe(before);
    await alice.post(`/incidents/${incident?.id ?? ""}/updates`, {
      status: "identified",
      message: "A bad deploy.",
    });
    const after = await get("/s/shop", { "if-none-match": middle });
    expect(after.statusCode).toBe(200);
    expect(after.body).toContain("A bad deploy.");
  });

  it("compresses with Brotli or gzip, each encoding with its own ETag", async () => {
    const plain = await get("/s/shop");
    const br = await get("/s/shop", { "accept-encoding": "gzip, deflate, br" });
    expect(br.headers["content-encoding"]).toBe("br");
    expect(brotliDecompressSync(br.rawPayload).toString()).toBe(plain.body);
    expect(br.rawPayload.byteLength).toBeLessThan(15 * 1024);
    expect(br.headers.etag).toBe(String(plain.headers.etag).replace(/"$/, '-br"'));

    const gz = await get("/s/shop", { "accept-encoding": "gzip" });
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(gz.rawPayload).toString()).toBe(plain.body);
    expect(
      (await get("/s/shop", { "accept-encoding": "br", "if-none-match": String(gz.headers.etag) }))
        .statusCode,
    ).toBe(200);
    expect(
      (await get("/s/shop", { "accept-encoding": "br", "if-none-match": String(br.headers.etag) }))
        .statusCode,
    ).toBe(304);
  });

  it("hides drafts and unknown slugs", async () => {
    await alice.patch(`/status-pages/${pageId}`, { published: false });
    expect((await get("/s/shop")).statusCode).toBe(404);
    expect((await get("/s/nobody")).statusCode).toBe(404);
    expect((await get("/s/shop/feed.rss")).statusCode).toBe(404);
    expect((await get(`/s/shop/badge/${monitorId}.svg`)).statusCode).toBe(404);
  });

  it("reports an outage, its incident and the open duration", async () => {
    await database.pool.query(`UPDATE monitors SET current_status = 'DOWN' WHERE id = $1`, [
      monitorId,
    ]);
    await database.pool.query(
      `INSERT INTO incidents (monitor_id, severity, started_at) VALUES ($1, 'down', $2)`,
      [monitorId, new Date(harness.clock.now.getTime() - 12 * 60_000)],
    );
    const html = (await get("/s/shop")).body;
    expect(html).toContain("Major outage");
    expect(html).toContain("Active incidents");
    expect(html).toContain("Checkout: outage");
    expect(html).toContain("ongoing for 12 min");
  });

  it("serves HEAD like GET without a body", async () => {
    const response = await harness.app.inject({ method: "HEAD", url: "/s/shop" });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("");
    expect(response.headers.etag).toBeDefined();
  });
});

describe("custom domains", () => {
  it("serves the page on its domain and marks the domain verified", async () => {
    const before = await verificationOf();
    expect(before.customDomainVerifiedAt).toBeNull();

    const response = await harness.app.inject({
      method: "GET",
      url: "/",
      headers: { host: "Status.Shop.TEST:443" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("Shop status");
    expect(response.body).toContain('href="/feed.rss"');
    expect(response.body).toContain('<link rel="canonical" href="https://status.shop.test/">');

    const after = await verificationOf();
    expect(after.customDomainVerifiedAt).toBe(harness.clock.now.toISOString());
    // The slug address now names the domain as canonical.
    expect((await get("/s/shop")).body).toContain(
      '<link rel="canonical" href="https://status.shop.test/">',
    );
  });

  it("serves the feed and badges on the domain", async () => {
    const host = { host: "status.shop.test" };
    const feed = await get("/feed.rss", host);
    expect(feed.statusCode).toBe(200);
    expect(feed.headers["content-type"]).toBe("application/rss+xml; charset=utf-8");
    expect(feed.body).toContain('<atom:link href="http://status.shop.test/feed.rss"');
    const badge = await get(`/badge/${monitorId}.svg`, host);
    expect(badge.statusCode).toBe(200);
    expect(badge.headers["content-type"]).toBe("image/svg+xml; charset=utf-8");
  });

  it("answers 404 for hosts that match no published page, and for the status host itself", async () => {
    expect((await get("/", { host: "elsewhere.test" })).statusCode).toBe(404);
    expect((await get("/", { host: "status.example.test" })).statusCode).toBe(404);
    await alice.patch(`/status-pages/${pageId}`, { published: false });
    expect((await get("/", { host: "status.shop.test" })).statusCode).toBe(404);
  });
});

describe("the feed", () => {
  it("lists incidents with their updates", async () => {
    await database.pool.query(
      `INSERT INTO incidents (monitor_id, status, severity, started_at, resolved_at, duration_seconds)
       VALUES ($1, 'resolved', 'degraded', $2, $3, 600)`,
      [
        monitorId,
        new Date(harness.clock.now.getTime() - DAY_MS),
        new Date(harness.clock.now.getTime() - DAY_MS + 600_000),
      ],
    );
    const response = await get("/s/shop/feed.rss");
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe(
      "public, max-age=30, stale-while-revalidate=300",
    );
    expect(response.body).toContain("<title>Shop status incidents</title>");
    expect(response.body).toContain("<title>Checkout: degraded performance (resolved)</title>");
    expect(response.body).toContain(
      '<atom:link href="https://status.example.test/s/shop/feed.rss" rel="self"',
    );
    const etag = String(response.headers.etag);
    expect((await get("/s/shop/feed.rss", { "if-none-match": etag })).statusCode).toBe(304);
  });
});

describe("robots.txt", () => {
  it("lets crawlers find status pages and keeps them out of the API", async () => {
    const response = await get("/robots.txt");
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(response.body).toBe("User-agent: *\nDisallow: /api/\n");
  });
});

describe("badges", () => {
  it("serves an SVG badge with a five-minute cache", async () => {
    const response = await get(`/s/shop/badge/${monitorId}.svg`);
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("image/svg+xml; charset=utf-8");
    expect(response.headers["cache-control"]).toBe("public, max-age=300");
    expect(response.body).toContain(">99.95%</text>");
    expect(response.body).toContain('fill="#4c1"');
    const etag = String(response.headers.etag);
    expect(
      (await get(`/s/shop/badge/${monitorId}.svg`, { "if-none-match": etag })).statusCode,
    ).toBe(304);
  });

  it("refuses monitors not on the page and malformed names", async () => {
    const other = await alice.post("/monitors", {
      projectId,
      name: "Hidden",
      type: "http",
      target: "https://hidden.example.com/",
      intervalSeconds: 60,
    });
    const hidden = other.json<{ id: string }>().id;
    expect((await get(`/s/shop/badge/${hidden}.svg`)).statusCode).toBe(404);
    expect((await get(`/s/shop/badge/${monitorId}.png`)).statusCode).toBe(400);
    expect((await get("/s/shop/badge/not-an-id.svg")).statusCode).toBe(400);
  });
});

describe("what the public pages read", () => {
  interface Captured {
    readonly text: string;
    readonly values: readonly unknown[];
  }

  /** Every relation a plan touches, from EXPLAIN's JSON output. */
  function relationsIn(node: unknown, into: Set<string>): Set<string> {
    if (Array.isArray(node)) {
      for (const child of node) relationsIn(child, into);
    } else if (typeof node === "object" && node !== null) {
      for (const [key, value] of Object.entries(node)) {
        if (key === "Relation Name" && typeof value === "string") into.add(value);
        else relationsIn(value, into);
      }
    }
    return into;
  }

  it("plans every status page, feed and badge query without touching raw check results", async () => {
    // A recent outage, so the page has an incident and raw results exist to be avoided.
    harness.clock.now = new Date(Date.now());
    await database.pool.query(
      `INSERT INTO check_results (monitor_id, scheduled_for, executed_at, region, outcome, latency_ms)
       VALUES ($1, now(), now(), 'default', 'success', 120)`,
      [monitorId],
    );

    // With latency shown, the page also reads hourly rollups.
    await database.pool.query("UPDATE status_pages SET show_latency = true WHERE id = $1", [
      pageId,
    ]);

    // Drizzle sends each non-transaction query through the pool; record them on their way.
    const captured: Captured[] = [];
    const pool = database.pool;
    const original = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
    const recording = (...args: unknown[]): Promise<unknown> => {
      const [first, second] = args;
      if (typeof first === "string") {
        captured.push({ text: first, values: Array.isArray(second) ? second : [] });
      } else if (typeof first === "object" && first !== null && "text" in first) {
        const query = first as { text: string; values?: unknown[] };
        captured.push({
          text: query.text,
          values: query.values ?? (Array.isArray(second) ? second : []),
        });
      }
      return original(...args);
    };
    Object.defineProperty(pool, "query", { value: recording, configurable: true, writable: true });
    try {
      for (const [url, headers] of [
        ["/s/shop", {}],
        ["/s/shop/feed.rss", {}],
        [`/s/shop/badge/${monitorId}.svg`, {}],
        ["/", { host: "status.shop.test" }],
      ] as const) {
        expect((await get(url, headers)).statusCode, url).toBe(200);
      }
    } finally {
      Reflect.deleteProperty(pool, "query");
    }

    const relations = new Set<string>();
    for (const query of captured) {
      const plan = await database.pool.query<{ "QUERY PLAN": unknown }>(
        `EXPLAIN (FORMAT JSON) ${query.text}`,
        [...query.values],
      );
      relationsIn(plan.rows[0]?.["QUERY PLAN"], relations);
    }
    expect(captured.length).toBeGreaterThan(0);
    expect(relations).toContain("check_results_daily");
    expect(relations).toContain("check_results_hourly");
    const raw = [...relations].filter((name) => /^check_results(_p\d{8})?$/.test(name));
    expect(raw).toEqual([]);
  });
});
