/**
 * Maintenance windows (§5.5, §8.2): while one is active, a monitor's status
 * is frozen and no incident opens or notifies.
 */
import { audit, maintenance, monitors, type MaintenanceWindow } from "@sentinel/db";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import {
  createMaintenanceBodySchema,
  emptySchema,
  idParamsSchema,
  listOf,
  maintenanceQuerySchema,
  maintenanceWindowSchema,
  MAX_MAINTENANCE_WINDOW_DAYS,
} from "@sentinel/contract";
import type { z } from "zod";
import { requireAuth, type AppDeps } from "../context.js";
import { notFound, Problem } from "../problems.js";
import { responses } from "../schemas.js";

/** A window longer than this is a pause, not maintenance. */
const MAX_WINDOW_MS = MAX_MAINTENANCE_WINDOW_DAYS * 86_400_000;

function toWindow(window: MaintenanceWindow): z.infer<typeof maintenanceWindowSchema> {
  return {
    id: window.id,
    monitorId: window.monitorId,
    title: window.title,
    startsAt: window.startsAt,
    endsAt: window.endsAt,
    createdAt: window.createdAt,
  };
}

export function maintenanceRoutes(deps: AppDeps): FastifyPluginCallbackZod {
  const { db } = deps.database;

  return (app, _options, done) => {
    app.get(
      "/maintenance-windows",
      {
        schema: {
          tags: ["maintenance"],
          summary: "List maintenance windows on your monitors, by start time",
          querystring: maintenanceQuerySchema,
          response: responses({ 200: listOf(maintenanceWindowSchema) }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const { monitorId, current } = request.query;
        const rows = await maintenance.listMaintenanceWindowsForUser(db, user.id, {
          ...(monitorId === undefined ? {} : { monitorId }),
          ...(current ? { endingAfter: deps.now() } : {}),
        });
        return { items: rows.map(toWindow) };
      },
    );

    app.post(
      "/maintenance-windows",
      {
        schema: {
          tags: ["maintenance"],
          summary: "Schedule a maintenance window",
          body: createMaintenanceBodySchema,
          response: responses({ 201: maintenanceWindowSchema }),
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        const { monitorId, title, startsAt, endsAt } = request.body;
        const monitor = await monitors.findMonitorForUser(db, user.id, monitorId);
        if (monitor === null) throw notFound("monitor");
        const length = endsAt.getTime() - startsAt.getTime();
        if (length <= 0 || length > MAX_WINDOW_MS || endsAt.getTime() <= deps.now().getTime()) {
          throw new Problem("validation", "The window must end after it starts, in the future.", {
            errors: [
              {
                path: "body.endsAt",
                message: "must be after startsAt and in the future, at most 30 days after startsAt",
              },
            ],
          });
        }
        const created = await maintenance.createMaintenanceWindow(db, {
          monitorId: monitor.id,
          title,
          startsAt,
          endsAt,
        });
        return reply.code(201).send(toWindow(created));
      },
    );

    app.delete(
      "/maintenance-windows/:id",
      {
        schema: {
          tags: ["maintenance"],
          summary: "Cancel a maintenance window",
          params: idParamsSchema,
          response: responses({ 204: emptySchema }),
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        const { id } = request.params;
        if (!(await maintenance.deleteMaintenanceWindowForUser(db, user.id, id))) {
          throw notFound("maintenance window");
        }
        await audit.recordAudit(db, {
          userId: user.id,
          action: "maintenance_window.deleted",
          entityType: "maintenance_window",
          entityId: id,
          ip: request.ip,
        });
        return reply.code(204).send(null);
      },
    );
    done();
  };
}
