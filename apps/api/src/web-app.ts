/**
 * The dashboard SPA, served by the API on its own origin (§9).
 *
 * The dashboard calls /api/v1 with relative URLs and authenticates with a
 * SameSite=Lax cookie, so it must share the API's origin: serving it here
 * needs no CORS and no cross-site cookies. The build is a few hundred
 * kilobytes, so it is read once at startup, compressed once with brotli and
 * gzip at maximum quality, and served from memory.
 *
 * Hashed files under /assets/ never change, so they are cached for a year.
 * index.html is revalidated on every load, so a deploy reaches users on
 * their next navigation. Any other GET that wants HTML and is not an API,
 * status page or operational route gets index.html: the SPA routes itself.
 * Source maps are not served.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import type { FastifyReply, FastifyRequest } from "fastify";
import { matchesEtag, negotiateEncoding } from "./http-cache.js";

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export const ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";
export const INDEX_CACHE_CONTROL = "no-cache";
export const FILE_CACHE_CONTROL = "public, max-age=3600";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".svg", ".json", ".webmanifest", ".txt"]);
/** Smaller than this, compression saves less than its headers cost. */
const MIN_COMPRESS_BYTES = 512;

interface StaticFile {
  readonly contentType: string;
  readonly cacheControl: string;
  /** Strong validator of the identity bytes; encodings append a suffix. */
  readonly digest: string;
  readonly identity: Buffer;
  readonly br: Buffer | null;
  readonly gzip: Buffer | null;
}

export interface WebApp {
  /** URL paths served as files, such as /favicon.svg and /assets/index-abc123.js. */
  readonly paths: readonly string[];
  /** Sends the file at a URL path; false when there is none. */
  sendFile(request: FastifyRequest, reply: FastifyReply, path: string): Promise<boolean>;
  /** Sends index.html, which boots the SPA on whatever route was asked for. */
  sendIndex(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply>;
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

async function compress(bytes: Buffer): Promise<{ br: Buffer; gzip: Buffer }> {
  const [br, gz] = await Promise.all([
    brotli(bytes, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
      },
    }),
    gzipAsync(bytes, { level: 9 }),
  ]);
  return { br, gzip: gz };
}

const INLINE_SCRIPT = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;

/**
 * The dashboard's CSP. Inline scripts in index.html (the theme switch that
 * runs before first paint) are allowed by hash, so no other inline script
 * can run.
 */
export function dashboardCsp(indexHtml: string): string {
  const hashes = [...indexHtml.matchAll(INLINE_SCRIPT)].map(
    ([, body = ""]) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`,
  );
  return [
    "default-src 'self'",
    `script-src 'self'${hashes.map((hash) => ` ${hash}`).join("")}`,
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Reads the built dashboard from `distDir`. Throws if it has no index.html. */
export async function loadWebApp(distDir: string): Promise<WebApp> {
  const files = new Map<string, StaticFile>();
  for (const path of await filesUnder(distDir)) {
    const extension = extname(path).toLowerCase();
    if (extension === ".map") continue;
    const urlPath = `/${relative(distDir, path).split(sep).join("/")}`;
    const identity = await readFile(path);
    const compressed =
      COMPRESSIBLE.has(extension) && identity.length >= MIN_COMPRESS_BYTES
        ? await compress(identity)
        : null;
    files.set(urlPath, {
      contentType: CONTENT_TYPES[extension] ?? "application/octet-stream",
      cacheControl:
        urlPath === "/index.html"
          ? INDEX_CACHE_CONTROL
          : urlPath.startsWith("/assets/")
            ? ASSET_CACHE_CONTROL
            : FILE_CACHE_CONTROL,
      digest: createHash("sha256").update(identity).digest("base64url").slice(0, 32),
      identity,
      br: compressed?.br ?? null,
      gzip: compressed?.gzip ?? null,
    });
  }

  const index = files.get("/index.html");
  if (index === undefined) throw new Error(`no index.html in WEB_DIST_DIR ${distDir}`);
  const csp = dashboardCsp(index.identity.toString("utf8"));

  async function send(
    request: FastifyRequest,
    reply: FastifyReply,
    file: StaticFile,
  ): Promise<FastifyReply> {
    const wanted = negotiateEncoding(request.headers["accept-encoding"]);
    const encoding =
      wanted === "br" && file.br !== null
        ? "br"
        : wanted !== "identity" && file.gzip !== null
          ? "gzip"
          : "identity";
    const etag = `"${file.digest}${encoding === "identity" ? "" : `-${encoding}`}"`;
    reply
      .header("cache-control", file.cacheControl)
      .header("etag", etag)
      .header("x-content-type-options", "nosniff");
    if (file.br !== null) reply.header("vary", "Accept-Encoding");
    if (file === index) {
      reply
        .header("content-security-policy", csp)
        .header("referrer-policy", "same-origin")
        .header("x-frame-options", "DENY");
    }
    if (matchesEtag(request.headers["if-none-match"], etag)) return reply.code(304).send();
    reply.type(file.contentType);
    if (encoding === "identity") return reply.send(file.identity);
    const body = encoding === "br" ? file.br : file.gzip;
    return reply.header("content-encoding", encoding).send(body);
  }

  return {
    paths: [...files.keys()].filter((path) => path !== "/index.html"),
    async sendFile(request, reply, path) {
      const file = files.get(path);
      if (file === undefined || file === index) return false;
      await send(request, reply, file);
      return true;
    },
    sendIndex: (request, reply) => send(request, reply, index),
  };
}

/**
 * True for a request the SPA should answer: a GET or HEAD for a page, not
 * for the API, a status page, a file or an operational endpoint.
 */
export function wantsDashboard(request: FastifyRequest): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const path = request.url.split("?")[0] ?? "";
  if (/^\/(api|s)(\/|$)/.test(path)) return false;
  if (/^\/(health|ready|metrics)$/.test(path)) return false;
  if (extname(path) !== "") return false;
  const accept = request.headers.accept ?? "";
  return accept.includes("text/html") || accept.includes("*/*");
}
