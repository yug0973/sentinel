/**
 * Status pages (§8.2): which monitors a public page shows and how. Rendering
 * the public page itself is §8.3.
 *
 * Slugs and custom domains are unique across all accounts, because both
 * address a page publicly. A page may show only monitors from its own project.
 */
import { statusPages, type StatusPageError, type StatusPageWithMonitors } from "@sentinel/db";
import { audit, projects } from "@sentinel/db";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import {
  createStatusPageBodySchema,
  emptySchema,
  idParamsSchema,
  listOf,
  patchStatusPageBodySchema,
  statusPageSchema,
} from "@sentinel/contract";
import type { z } from "zod";
import { requireAuth, type AppDeps } from "../context.js";
import { notFound, Problem } from "../problems.js";
import { compact, responses } from "../schemas.js";

/** The page as the dashboard shows it, with where it is served and how to point a domain at it. */
function toStatusPage(
  { page, monitors }: StatusPageWithMonitors,
  statusBaseUrl: string,
): z.infer<typeof statusPageSchema> {
  return {
    id: page.id,
    projectId: page.projectId,
    slug: page.slug,
    title: page.title,
    description: page.description,
    url: `${statusBaseUrl.replace(/\/+$/, "")}/${page.slug}`,
    customDomain: page.customDomain,
    customDomainVerifiedAt: page.customDomainVerifiedAt,
    dnsTarget: new URL(statusBaseUrl).hostname,
    published: page.published,
    showUptimePercentage: page.showUptimePercentage,
    showLatency: page.showLatency,
    theme: page.theme,
    monitors: monitors.map((entry) => ({
      monitorId: entry.monitorId,
      displayName: entry.displayName,
      sortOrder: entry.sortOrder,
      groupName: entry.groupName,
    })),
    createdAt: page.createdAt,
  };
}

/** Thrown inside the transaction, so a failed save leaves nothing behind. */
function problemFor(error: StatusPageError): Problem {
  switch (error.kind) {
    case "slug_taken":
      return new Problem("conflict", "That slug is taken; status page slugs are global.");
    case "custom_domain_taken":
      return new Problem("conflict", "That custom domain is already used by another status page.");
    case "unknown_monitor":
      return new Problem("validation", "A monitor in `monitors` is not in this page's project.", {
        errors: [{ path: "body.monitors", message: `unknown monitor ${error.monitorId}` }],
      });
  }
}

export function statusPageRoutes(deps: AppDeps): FastifyPluginCallbackZod {
  const { db } = deps.database;

  async function ownedPage(userId: string, id: string): Promise<StatusPageWithMonitors> {
    const page = await statusPages.findStatusPageForUser(db, userId, id);
    if (page === null) throw notFound("status page");
    return page;
  }

  return (app, _options, done) => {
    app.get(
      "/status-pages",
      {
        schema: {
          tags: ["status pages"],
          summary: "List your status pages",
          response: responses({ 200: listOf(statusPageSchema) }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const pages = await statusPages.listStatusPagesForUser(db, user.id);
        return { items: pages.map((entry) => toStatusPage(entry, deps.settings.statusBaseUrl)) };
      },
    );

    app.post(
      "/status-pages",
      {
        schema: {
          tags: ["status pages"],
          summary: "Create a status page",
          body: createStatusPageBodySchema,
          response: responses({ 201: statusPageSchema }),
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        const { projectId, monitors: entries, ...settings } = request.body;
        const project = await projects.findProjectForUser(db, user.id, projectId);
        if (project === null) throw notFound("project");
        const created = await db.transaction(async (tx) => {
          const result = await statusPages.createStatusPage(tx, project.id, settings, entries);
          if (!result.ok) throw problemFor(result.error);
          return result.value;
        });
        return reply.code(201).send(toStatusPage(created, deps.settings.statusBaseUrl));
      },
    );

    app.patch(
      "/status-pages/:id",
      {
        schema: {
          tags: ["status pages"],
          summary: "Change a status page or the monitors it shows",
          description: "Changing the custom domain clears its verification.",
          params: idParamsSchema,
          body: patchStatusPageBodySchema,
          response: responses({ 200: statusPageSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const current = await ownedPage(user.id, request.params.id);
        const { monitors: entries, ...rest } = request.body;
        const updated = await db.transaction(async (tx) => {
          const result = await statusPages.updateStatusPage(
            tx,
            current.page,
            compact(rest),
            entries,
          );
          if (!result.ok) throw problemFor(result.error);
          return result.value;
        });
        return toStatusPage(updated, deps.settings.statusBaseUrl);
      },
    );

    app.delete(
      "/status-pages/:id",
      {
        schema: {
          tags: ["status pages"],
          summary: "Delete a status page",
          params: idParamsSchema,
          response: responses({ 204: emptySchema }),
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        const { page } = await ownedPage(user.id, request.params.id);
        await statusPages.deleteStatusPage(db, page.id);
        await audit.recordAudit(db, {
          userId: user.id,
          action: "status_page.deleted",
          entityType: "status_page",
          entityId: page.id,
          metadata: { slug: page.slug },
          ip: request.ip,
        });
        return reply.code(204).send(null);
      },
    );
    done();
  };
}
