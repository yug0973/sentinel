/**
 * The dashboard served by the API on its own origin: files from memory with
 * the right caching and compression, index.html for SPA routes, and the
 * API, status pages and custom domains untouched.
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import type { TestDatabase } from "@sentinel/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ASSET_CACHE_CONTROL,
  INDEX_CACHE_CONTROL,
  loadWebApp,
  type WebApp,
} from "../../src/web-app.js";
import { clientFor, openDatabase, signUp, startHarness, type Harness } from "../support/harness.js";

const THEME_SCRIPT = `if (localStorage.getItem("theme") === "light") document.documentElement.classList.remove("dark");`;
const INDEX_HTML = `<!doctype html><html><head><title>Sentinel</title><script>${THEME_SCRIPT}</script><script type="module" src="/assets/index-abc123.js"></script></head><body><div id="root"></div></body></html>`;
// Large enough to be worth compressing.
const BUNDLE = `console.log(${JSON.stringify("x".repeat(4000))});`;

let distDir: string;
let web: WebApp;
let database: TestDatabase;
let harness: Harness;

function get(url: string, headers: Record<string, string> = {}) {
  return harness.app.inject({ method: "GET", url, headers });
}

beforeAll(async () => {
  distDir = await mkdtemp(join(tmpdir(), "sentinel-web-"));
  await mkdir(join(distDir, "assets"));
  await writeFile(join(distDir, "index.html"), INDEX_HTML);
  await writeFile(join(distDir, "favicon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
  await writeFile(join(distDir, "assets", "index-abc123.js"), BUNDLE);
  await writeFile(join(distDir, "assets", "index-abc123.js.map"), "{}");
  web = await loadWebApp(distDir);

  database = await openDatabase();
  harness = await startHarness(database, { web });
});
afterAll(async () => {
  await harness.close();
  await database.close();
  await rm(distDir, { recursive: true, force: true });
});

describe("the dashboard's files", () => {
  it("serves index.html at /, revalidated every load, with a CSP that allows only its own inline script", async () => {
    const response = await get("/", { accept: "text/html" });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(response.headers["cache-control"]).toBe(INDEX_CACHE_CONTROL);
    expect(response.body).toBe(INDEX_HTML);
    const hash = createHash("sha256").update(THEME_SCRIPT).digest("base64");
    const csp = String(response.headers["content-security-policy"]);
    expect(csp).toContain(`script-src 'self' 'sha256-${hash}'`);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(response.headers["x-frame-options"]).toBe("DENY");
  });

  it("answers SPA routes with index.html", async () => {
    for (const path of ["/monitors/7d1c6b5e", "/incidents", "/login?next=%2F"]) {
      const response = await get(path, { accept: "text/html,application/xhtml+xml" });
      expect(response.statusCode, path).toBe(200);
      expect(response.body, path).toBe(INDEX_HTML);
    }
  });

  it("caches hashed assets for a year, compresses them, and revalidates with a strong ETag", async () => {
    const response = await get("/assets/index-abc123.js", { "accept-encoding": "gzip, br" });

    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe(ASSET_CACHE_CONTROL);
    expect(response.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(response.headers["content-encoding"]).toBe("br");
    expect(response.headers.vary).toBe("Accept-Encoding");
    expect(brotliDecompressSync(response.rawPayload).toString()).toBe(BUNDLE);

    const etag = String(response.headers.etag);
    const again = await get("/assets/index-abc123.js", {
      "accept-encoding": "gzip, br",
      "if-none-match": etag,
    });
    expect(again.statusCode).toBe(304);

    const plain = await get("/assets/index-abc123.js");
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.headers.etag).not.toBe(etag);
    expect(plain.body).toBe(BUNDLE);
  });

  it("serves small files uncompressed and never serves source maps", async () => {
    const favicon = await get("/favicon.svg", { "accept-encoding": "br" });
    expect(favicon.statusCode).toBe(200);
    expect(favicon.headers["content-encoding"]).toBeUndefined();
    expect(favicon.headers["content-type"]).toBe("image/svg+xml");

    const map = await get("/assets/index-abc123.js.map", { accept: "*/*" });
    expect(map.statusCode).toBe(404);
    const missing = await get("/assets/gone-123.js", { accept: "*/*" });
    expect(missing.statusCode).toBe(404);
  });
});

describe("what stays the API's", () => {
  it("keeps unknown API routes, operational endpoints and other methods as problems", async () => {
    const api = await get("/api/v1/nothing", { accept: "text/html" });
    expect(api.statusCode).toBe(404);
    expect(api.headers["content-type"]).toContain("application/problem+json");

    expect((await get("/health")).json()).toEqual({ status: "ok" });

    const post = await harness.app.inject({
      method: "POST",
      url: "/monitors",
      headers: { accept: "text/html" },
    });
    expect(post.statusCode).toBe(404);
    expect(post.headers["content-type"]).toContain("application/problem+json");
  });

  it("keeps status pages on /s/ and on custom domains", async () => {
    await database.pool.query("TRUNCATE users CASCADE");
    const alice = clientFor(harness.app, (await signUp(harness.app)).cookie);
    const projectId = (await alice.post("/projects", { name: "Shop", slug: "shop" })).json<{
      id: string;
    }>().id;
    const page = await alice.post("/status-pages", {
      projectId,
      slug: "shop",
      title: "Shop status",
      customDomain: "status.shop.test",
      published: true,
      monitors: [],
    });
    expect(page.statusCode).toBe(201);

    const bySlug = await get("/s/shop", { accept: "text/html" });
    expect(bySlug.statusCode).toBe(200);
    expect(bySlug.body).toContain("Shop status");

    const byDomain = await get("/", { accept: "text/html", host: "status.shop.test" });
    expect(byDomain.statusCode).toBe(200);
    expect(byDomain.body).toContain("Shop status");

    const otherHost = await get("/", { accept: "text/html", host: "sentinel.example.test" });
    expect(otherHost.body).toBe(INDEX_HTML);
  });
});

describe("loadWebApp", () => {
  it("refuses a directory without index.html", async () => {
    const empty = await mkdtemp(join(tmpdir(), "sentinel-web-empty-"));
    try {
      await expect(loadWebApp(empty)).rejects.toThrow(/no index.html/);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });
});
