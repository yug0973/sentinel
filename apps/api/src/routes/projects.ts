/**
 * Projects (§8.2): the owner's grouping of monitors and status pages.
 * Slugs are unique per owner.
 */
import { audit, projects, type Project } from "@sentinel/db";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth, type AppDeps } from "../context.js";
import { notFound, Problem } from "../problems.js";
import { emptySchema, idParamsSchema, listOf, responses, slugSchema } from "../schemas.js";

const nameSchema = z.string().trim().min(1).max(100);

export const projectSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    createdAt: z.date(),
  })
  .meta({ id: "Project" });

function toProject(project: Project): z.infer<typeof projectSchema> {
  return { id: project.id, name: project.name, slug: project.slug, createdAt: project.createdAt };
}

const slugTaken = () => new Problem("conflict", "You already have a project with this slug.");

export function projectRoutes(deps: AppDeps): FastifyPluginCallbackZod {
  const { db } = deps.database;

  return (app, _options, done) => {
    app.get(
      "/projects",
      {
        schema: {
          tags: ["projects"],
          summary: "List your projects",
          response: responses({ 200: listOf(projectSchema) }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const rows = await projects.listProjectsForUser(db, user.id);
        return { items: rows.map(toProject) };
      },
    );

    app.post(
      "/projects",
      {
        schema: {
          tags: ["projects"],
          summary: "Create a project",
          body: z.object({ name: nameSchema, slug: slugSchema }),
          response: responses({ 201: projectSchema }),
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        const created = await projects.createProject(db, { userId: user.id, ...request.body });
        if (!created.ok) throw slugTaken();
        return reply.code(201).send(toProject(created.value));
      },
    );

    app.patch(
      "/projects/:id",
      {
        schema: {
          tags: ["projects"],
          summary: "Rename a project or change its slug",
          params: idParamsSchema,
          body: z.object({ name: nameSchema.optional(), slug: slugSchema.optional() }),
          response: responses({ 200: projectSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const { name, slug } = request.body;
        const updated = await projects.updateProject(db, user.id, request.params.id, {
          ...(name === undefined ? {} : { name }),
          ...(slug === undefined ? {} : { slug }),
        });
        if (updated.ok) return toProject(updated.value);
        throw updated.error.kind === "not_found" ? notFound("project") : slugTaken();
      },
    );

    app.delete(
      "/projects/:id",
      {
        schema: {
          tags: ["projects"],
          summary: "Delete a project with its monitors, history and status pages",
          params: idParamsSchema,
          response: responses({ 204: emptySchema }),
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        const { id } = request.params;
        if (!(await projects.deleteProject(db, user.id, id))) throw notFound("project");
        await audit.recordAudit(db, {
          userId: user.id,
          action: "project.deleted",
          entityType: "project",
          entityId: id,
          ip: request.ip,
        });
        return reply.code(204).send(null);
      },
    );
    done();
  };
}
