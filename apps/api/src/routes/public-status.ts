/**
 * Public status pages (§8.3, §10): the page, its incident feed and uptime
 * badges, served without an account at /s/:slug and on the page's custom
 * domain, matched by the Host header.
 *
 * Caching: `public, max-age=30, stale-while-revalidate=300` and a strong
 * ETag. The ETag hashes the view the response is rendered from — rollups,
 * incidents and their updates, monitor states, page settings, and the minute
 * — so a repeat request inside a minute with nothing changed is a 304 and
 * skips rendering. A slightly stale page that loads beats a fresh one that
 * times out.
 *
 * No rate limit: the limiter lives in Redis, and the status page must keep
 * working when Redis does not. Edge caching carries the load.
 */
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import { slugSchema } from "@sentinel/contract";
import { publicStatus, type StatusPage } from "@sentinel/db";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { AppDeps } from "../context.js";
import { Problem } from "../problems.js";
import { renderBadge } from "../status-page/badge.js";
import { renderFeed } from "../status-page/feed.js";
import { renderStatusPage } from "../status-page/render.js";
import { buildView, loadStatusData, type StatusView } from "../status-page/view.js";

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export const PAGE_CACHE_CONTROL = "public, max-age=30, stale-while-revalidate=300";
export const BADGE_CACHE_CONTROL = "public, max-age=300";

/** Status pages are meant to be found; the API is not. */
export const ROBOTS_TXT = "User-agent: *\nDisallow: /api/\n";

const BADGE_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.svg$/i;

const slugParams = z.object({ slug: slugSchema });
const badgeFile = z
  .string()
  .regex(BADGE_FILE, { error: "must be a monitor id followed by .svg" })
  .transform((file) => (BADGE_FILE.exec(file)?.[1] ?? "").toLowerCase());
const slugBadgeParams = z.object({ slug: slugSchema, file: badgeFile });
const domainBadgeParams = z.object({ file: badgeFile });

type Encoding = "br" | "gzip" | "identity";

/** The best encoding the client accepts; q=0 refuses one. */
export function negotiateEncoding(header: string | undefined): Encoding {
  const accepted = new Set<string>();
  for (const part of (header ?? "").split(",")) {
    const [name = "", ...params] = part.trim().toLowerCase().split(";");
    const refused = params.some((param) => /^\s*q=0(\.0*)?\s*$/.test(param));
    if (name !== "" && !refused) accepted.add(name);
  }
  if (accepted.has("br")) return "br";
  if (accepted.has("gzip") || accepted.has("*")) return "gzip";
  return "identity";
}

/** True when If-None-Match names this ETag; weak comparison, as RFC 9110 asks for If-None-Match. */
export function matchesEtag(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
}

interface Representation {
  /** What the bytes are derived from; equal sources give equal bytes. */
  readonly source: string;
  readonly contentType: string;
  readonly cacheControl: string;
  readonly render: () => { readonly body: string; readonly csp?: string };
}

async function sendCached(
  request: FastifyRequest,
  reply: FastifyReply,
  representation: Representation,
): Promise<FastifyReply> {
  const encoding = negotiateEncoding(request.headers["accept-encoding"]);
  const digest = createHash("sha256").update(representation.source).digest("base64url");
  // Each encoding is its own representation, so it gets its own strong ETag.
  const etag = `"${digest.slice(0, 32)}${encoding === "identity" ? "" : `-${encoding}`}"`;

  reply
    .header("cache-control", representation.cacheControl)
    .header("vary", "Accept-Encoding")
    .header("etag", etag)
    .header("x-content-type-options", "nosniff");

  if (matchesEtag(request.headers["if-none-match"], etag)) {
    return reply.code(304).send();
  }

  const { body, csp } = representation.render();
  reply.header("content-security-policy", csp ?? "default-src 'none'; frame-ancestors 'none'");
  reply.type(representation.contentType);
  if (encoding === "identity") return reply.send(body);

  const compressed =
    encoding === "br"
      ? await brotli(body, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 9,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: Buffer.byteLength(body),
          },
        })
      : await gzipAsync(body, { level: 9 });
  return reply.header("content-encoding", encoding).send(compressed);
}

interface PageAddress {
  readonly page: StatusPage;
  /** Path prefix for the page's own resources. */
  readonly basePath: string;
  /** Absolute URL of the page. */
  readonly pageUrl: string;
  /** Absolute URL of the feed, where it was asked for. */
  readonly feedUrl: string;
}

export function publicStatusRoutes(deps: AppDeps): FastifyPluginCallbackZod {
  const { db } = deps.database;
  const statusBase = deps.settings.statusBaseUrl.replace(/\/+$/, "");
  const statusHost = publicStatus.normalizeHost(new URL(statusBase).host);

  function canonicalUrl(page: StatusPage): string {
    return page.customDomain !== null && page.customDomainVerifiedAt !== null
      ? `https://${page.customDomain}/`
      : `${statusBase}/${page.slug}`;
  }

  async function bySlug(slug: string): Promise<PageAddress> {
    const page = await publicStatus.findPublishedBySlug(db, slug);
    if (page === null) throw new Problem("not_found", "There is no published status page here.");
    return {
      page,
      basePath: `/s/${page.slug}`,
      pageUrl: canonicalUrl(page),
      feedUrl: `${statusBase}/${page.slug}/feed.rss`,
    };
  }

  async function byHost(request: FastifyRequest): Promise<PageAddress> {
    const host = publicStatus.normalizeHost(request.host);
    const page =
      host === statusHost || host === ""
        ? null
        : await publicStatus.findPublishedByDomain(db, host);
    if (page === null) {
      throw new Problem(
        "not_found",
        `There is no ${request.method} ${request.url.split("?")[0] ?? ""}.`,
      );
    }
    let verified = page;
    if (page.customDomainVerifiedAt === null) {
      const now = deps.now();
      await publicStatus.markCustomDomainVerified(db, page.id, now);
      verified = { ...page, customDomainVerifiedAt: now };
      request.log.info({ statusPageId: page.id, domain: host }, "custom domain verified");
    }
    return {
      page: verified,
      basePath: "",
      pageUrl: canonicalUrl(verified),
      feedUrl: `${request.protocol}://${request.host}/feed.rss`,
    };
  }

  async function viewOf(address: PageAddress): Promise<StatusView> {
    const now = deps.now();
    return buildView(await loadStatusData(db, address.page, now), now);
  }

  async function sendPage(request: FastifyRequest, reply: FastifyReply, address: PageAddress) {
    const view = await viewOf(address);
    const links = { canonical: address.pageUrl, basePath: address.basePath };
    return sendCached(request, reply, {
      source: JSON.stringify(["page", links, view]),
      contentType: "text/html; charset=utf-8",
      cacheControl: PAGE_CACHE_CONTROL,
      render: () => {
        const rendered = renderStatusPage(view, links);
        return { body: rendered.html, csp: rendered.contentSecurityPolicy };
      },
    });
  }

  async function sendFeed(request: FastifyRequest, reply: FastifyReply, address: PageAddress) {
    const view = await viewOf(address);
    const links = { page: address.pageUrl, feed: address.feedUrl };
    return sendCached(request, reply, {
      source: JSON.stringify(["feed", links, view]),
      contentType: "application/rss+xml; charset=utf-8",
      cacheControl: PAGE_CACHE_CONTROL,
      render: () => ({ body: renderFeed(view, links) }),
    });
  }

  async function sendBadge(
    request: FastifyRequest,
    reply: FastifyReply,
    address: PageAddress,
    monitorId: string,
  ) {
    const view = await viewOf(address);
    const monitor = view.groups
      .flatMap((group) => group.monitors)
      .find((entry) => entry.id === monitorId);
    if (monitor === undefined) {
      throw new Problem("not_found", "That monitor is not shown on this status page.");
    }
    return sendCached(request, reply, {
      source: JSON.stringify(["badge", monitor.uptime]),
      contentType: "image/svg+xml; charset=utf-8",
      cacheControl: BADGE_CACHE_CONTROL,
      render: () => ({ body: renderBadge(monitor.uptime) }),
    });
  }

  const tags = ["public status pages"];

  return (app, _options, done) => {
    app.get(
      "/s/:slug",
      {
        schema: {
          tags,
          summary: "The public status page, server-rendered HTML",
          security: [],
          params: slugParams,
        },
      },
      async (request, reply) => sendPage(request, reply, await bySlug(request.params.slug)),
    );
    app.get(
      "/s/:slug/feed.rss",
      {
        schema: {
          tags,
          summary: "Incident feed (RSS 2.0)",
          security: [],
          params: slugParams,
        },
      },
      async (request, reply) => sendFeed(request, reply, await bySlug(request.params.slug)),
    );
    app.get(
      "/s/:slug/badge/:file",
      {
        schema: {
          tags,
          summary: "Uptime badge (SVG) for a monitor on the page: /s/:slug/badge/:monitorId.svg",
          security: [],
          params: slugBadgeParams,
        },
      },
      async (request, reply) =>
        sendBadge(request, reply, await bySlug(request.params.slug), request.params.file),
    );

    app.get("/robots.txt", { schema: { hide: true } }, (_request, reply) =>
      reply
        .header("cache-control", "public, max-age=86400")
        .type("text/plain; charset=utf-8")
        .send(ROBOTS_TXT),
    );

    // The same three on a page's custom domain.
    app.get("/", { schema: { hide: true } }, async (request, reply) =>
      sendPage(request, reply, await byHost(request)),
    );
    app.get("/feed.rss", { schema: { hide: true } }, async (request, reply) =>
      sendFeed(request, reply, await byHost(request)),
    );
    app.get(
      "/badge/:file",
      { schema: { hide: true, params: domainBadgeParams } },
      async (request, reply) =>
        sendBadge(request, reply, await byHost(request), request.params.file),
    );
    done();
  };
}
