/**
 * Phase 8's acceptance, against the real API: the public status page renders
 * with JavaScript disabled, arrives in one response under 15 KB, answers a
 * repeat request with 304, passes axe, scores 100 in all four Lighthouse
 * categories, and its badge renders as an image.
 *
 * The page reads only rollups (§7.3), which nothing writes before Phase 9,
 * so 90 days of them are seeded directly, with a past incident.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { createDatabase } from "@sentinel/db";
import { expect, test, type Request } from "@playwright/test";
import lighthouse from "lighthouse";
import desktopConfig from "lighthouse/core/config/desktop-config.js";

const API = "http://localhost:3000";
/** The compose database, as playwright.config.ts gives the API. */
const DATABASE_URL = "postgres://sentinel:sentinel@localhost:5432/sentinel";
const DEBUGGING_PORT = 9334;
const BUDGET_BYTES = 15 * 1024;
const CATEGORIES = ["performance", "accessibility", "best-practices", "seo"] as const;
const RUNS = 3;

const SERVICES = [
  { name: "Storefront", group: "Customers" },
  { name: "Checkout", group: "Customers" },
  { name: "Public API", group: "Developers" },
] as const;

let pageUrl = "";
let badgeUrl = "";

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ playwright }) => {
  const run = randomBytes(4).toString("hex");
  const api = await playwright.request.newContext({ baseURL: `${API}/api/v1/` });
  const database = createDatabase({ url: DATABASE_URL, maxConnections: 2 });
  try {
    const registered = await api.post("auth/register", {
      data: {
        email: `e2e-status-${run}@example.test`,
        password: randomBytes(12).toString("base64url"),
      },
    });
    expect(registered.status()).toBe(201);
    const project = await api.post("projects", {
      data: { name: `Status ${run}`, slug: `s-${run}` },
    });
    const { id: projectId } = (await project.json()) as { id: string };

    const monitorIds: string[] = [];
    for (const service of SERVICES) {
      const monitor = await api.post("monitors", {
        data: {
          projectId,
          name: service.name,
          type: "http",
          target: "http://127.0.0.1:8080/",
          intervalSeconds: 300,
        },
      });
      expect(monitor.status()).toBe(201);
      monitorIds.push(((await monitor.json()) as { id: string }).id);
    }

    const slug = `acme-${run}`;
    const created = await api.post("status-pages", {
      data: {
        projectId,
        slug,
        title: "Acme",
        description: "Live status of the Acme storefront, checkout and API.",
        published: true,
        showLatency: true,
        monitors: SERVICES.map((service, index) => ({
          monitorId: monitorIds[index],
          displayName: service.name,
          groupName: service.group,
          sortOrder: index,
        })),
      },
    });
    expect(created.status()).toBe(201);
    pageUrl = `${API}/s/${slug}`;
    badgeUrl = `${pageUrl}/badge/${monitorIds[1] ?? ""}.svg`;

    // 90 days of daily rollups with a few bad days, and 24 hours of hourly ones.
    for (const [index, monitorId] of monitorIds.entries()) {
      await database.pool.query(
        `INSERT INTO check_results_daily (monitor_id, bucket, region, total, success_count, degraded_count, failure_count, p50_ms)
         SELECT $1, date_trunc('day', now(), 'UTC') - d * interval '1 day', 'default', 288,
                288 - CASE WHEN d % (17 + $2) = 0 THEN 9 ELSE 0 END - CASE WHEN d % (11 + $2) = 3 THEN 2 ELSE 0 END,
                CASE WHEN d % (11 + $2) = 3 THEN 2 ELSE 0 END,
                CASE WHEN d % (17 + $2) = 0 THEN 9 ELSE 0 END,
                120 + $2 * 40
         FROM generate_series(0, 89) AS d`,
        [monitorId, index],
      );
      await database.pool.query(
        `INSERT INTO check_results_hourly (monitor_id, bucket, region, total, success_count, degraded_count, failure_count, p50_ms)
         SELECT $1, date_trunc('hour', now()) - h * interval '1 hour', 'default', 12, 12, 0, 0, 120 + $2 * 40
         FROM generate_series(0, 23) AS h`,
        [monitorId, index],
      );
    }
    const incident = await database.pool.query<{ id: string }>(
      `INSERT INTO incidents (monitor_id, status, severity, started_at, resolved_at, duration_seconds)
       VALUES ($1, 'resolved', 'down', now() - interval '3 days', now() - interval '3 days' + interval '14 minutes', 840)
       RETURNING id`,
      [monitorIds[1]],
    );
    await database.pool.query(
      `INSERT INTO incident_updates (incident_id, status, message, created_at) VALUES
         ($1, 'investigating', 'Payments are failing for some customers.', now() - interval '3 days' + interval '2 minutes'),
         ($1, 'resolved', 'A faulty deploy was rolled back. Payments are working again.', now() - interval '3 days' + interval '14 minutes')`,
      [incident.rows[0]?.id],
    );
  } finally {
    await api.dispose();
    await database.close();
  }
});

test("renders with JavaScript disabled, in one response under 15 KB", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    const finished: Request[] = [];
    page.on("requestfinished", (request) => {
      if (!request.url().startsWith("data:")) finished.push(request);
    });
    const response = await page.goto(pageUrl);
    expect(response?.status()).toBe(200);
    expect(response?.headers()["content-encoding"]).toBe("br");

    await expect(page.getByRole("heading", { level: 1, name: "Acme" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "All systems operational" })).toBeVisible();
    await expect(page.getByRole("img", { name: /last 90 days/ })).toHaveCount(3);
    await expect(page.getByRole("heading", { name: "Customers" })).toBeVisible();
    await page.getByText("Checkout: outage").click();
    await expect(page.getByText("A faulty deploy was rolled back.")).toBeVisible();

    expect(finished.map((request) => request.url())).toEqual([pageUrl]);
    let transferred = 0;
    for (const request of finished) {
      const sizes = await request.sizes();
      transferred += sizes.responseHeadersSize + sizes.responseBodySize;
    }
    test.info().annotations.push({ type: "transfer", description: `${String(transferred)} bytes` });
    expect(transferred).toBeLessThan(BUDGET_BYTES);
  } finally {
    await context.close();
  }
});

test("answers a repeat request with 304", async ({ request }) => {
  const first = await request.get(pageUrl, { headers: { "accept-encoding": "br" } });
  const etag = first.headers()["etag"] ?? "";
  expect(etag).toMatch(/^"[A-Za-z0-9_-]+-br"$/);
  expect(first.headers()["cache-control"]).toBe("public, max-age=30, stale-while-revalidate=300");
  const repeat = await request.get(pageUrl, {
    headers: { "accept-encoding": "br", "if-none-match": etag },
  });
  expect(repeat.status()).toBe(304);
  expect((await repeat.body()).byteLength).toBe(0);
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`passes axe in the ${colorScheme} theme`, async ({ browser }) => {
    const context = await browser.newContext({ colorScheme });
    try {
      const page = await context.newPage();
      await page.goto(pageUrl);
      // Open the past incident too, so its updates are checked.
      await page.getByText("Checkout: outage").click();
      const { violations } = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
        .analyze();
      expect(
        violations.map((violation) => `${violation.id}: ${violation.help}`),
        `axe violations, ${colorScheme}`,
      ).toEqual([]);
    } finally {
      await context.close();
    }
  });
}

test("its badge renders as an image", async ({ page, request }) => {
  const response = await request.get(badgeUrl);
  expect(response.status()).toBe(200);
  // What GitHub's image proxy requires: an SVG content type and a self-contained document.
  expect(response.headers()["content-type"]).toBe("image/svg+xml; charset=utf-8");
  expect(response.headers()["cache-control"]).toBe("public, max-age=300");
  const svg = await response.text();
  expect(svg).not.toMatch(/<script|href=|<foreignObject/i);
  expect(svg).toMatch(/>uptime<\/text>.*>\d+(\.\d+)?%<\/text>/);

  await page.setContent(`<p><img alt="Checkout uptime" src="${badgeUrl}"></p>`);
  const image = page.getByRole("img", { name: "Checkout uptime" });
  await expect
    .poll(() =>
      image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth),
    )
    .toBeGreaterThan(60);
  expect(await image.evaluate((element: HTMLImageElement) => element.naturalHeight)).toBe(20);
  await test.info().attach("badge", { body: await image.screenshot(), contentType: "image/png" });
});

test("Lighthouse scores 100 in every category, on mobile and desktop", async ({
  playwright,
}, testInfo) => {
  const channel = testInfo.project.use.channel;
  // A short path: Chrome refuses profiles under Windows' long test-output paths.
  const profile = mkdtempSync(join(tmpdir(), "sentinel-lh-status-"));
  const context = await playwright.chromium.launchPersistentContext(profile, {
    ...(channel === undefined ? {} : { channel }),
    args: [`--remote-debugging-port=${String(DEBUGGING_PORT)}`],
  });
  try {
    const failing: string[] = [];
    const scores: Record<string, number | null> = {};
    for (const formFactor of ["mobile", "desktop"] as const) {
      // Lighthouse's own advice on variance: judge the median of several runs, not one.
      const runs = [];
      for (let run = 0; run < RUNS; run += 1) {
        const result = await lighthouse(
          pageUrl,
          { port: DEBUGGING_PORT, logLevel: "error", output: "json" },
          // Lighthouse's presets: each form factor scored under its own throttling.
          formFactor === "desktop"
            ? {
                ...desktopConfig,
                settings: { ...desktopConfig.settings, onlyCategories: [...CATEGORIES] },
              }
            : { extends: "lighthouse:default", settings: { onlyCategories: [...CATEGORIES] } },
        );
        if (result === undefined) throw new Error(`Lighthouse returned nothing (${formFactor})`);
        runs.push(result.lhr);
      }
      for (const id of CATEGORIES) {
        const median = [...runs].sort(
          (a, b) => (a.categories[id]?.score ?? 0) - (b.categories[id]?.score ?? 0),
        )[Math.floor(RUNS / 2)];
        const category = median?.categories[id];
        scores[`${formFactor} ${id}`] = category?.score ?? null;
        if (median === undefined || category === undefined || category.score === 1) continue;
        for (const ref of category.auditRefs) {
          const audit = median.audits[ref.id];
          if (ref.weight > 0 && audit !== undefined && audit.score !== null && audit.score < 1) {
            failing.push(
              `${formFactor} ${id}: ${audit.id} (${String(audit.score)}) ${audit.explanation ?? audit.errorMessage ?? ""}`.trim(),
            );
          }
        }
      }
    }
    expect(failing).toEqual([]);
    expect(
      Object.values(scores).every((score) => score === 1),
      JSON.stringify(scores),
    ).toBe(true);
  } finally {
    await context.close();
    rmSync(profile, { recursive: true, force: true });
  }
});
