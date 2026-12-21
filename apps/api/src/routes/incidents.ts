/**
 * Incidents (§5, §8.2): list, inspect, acknowledge (stops escalation),
 * post public updates, and resolve by hand.
 *
 * A manual resolution notifies like an automatic one: its `resolved` event
 * goes through the outbox and the notifications stream.
 */
import {
  deliveries,
  incidents,
  monitors,
  type Delivery,
  type Incident,
  type IncidentUpdate,
} from "@sentinel/db";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import type { deliverySchema, incidentUpdateSchema } from "@sentinel/contract";
import {
  idParamsSchema,
  incidentDetailSchema,
  incidentPageQuerySchema,
  incidentSchema,
  pageOf as pageSchemaOf,
  postIncidentUpdateBodySchema,
  postIncidentUpdateResponseSchema,
  resolveIncidentBodySchema,
} from "@sentinel/contract";
import type { z } from "zod";
import { requireAuth, type AppDeps } from "../context.js";
import { publishEvents } from "../events.js";
import { decodeCursor, pageOf, timeIdCursorSchema } from "../pagination.js";
import { notFound, Problem } from "../problems.js";
import { responses } from "../schemas.js";

/** Deliveries shown on an incident: enough for every channel and every reminder. */
const DELIVERIES_SHOWN = 100;

export function toIncident(incident: Incident): z.infer<typeof incidentSchema> {
  return {
    id: incident.id,
    monitorId: incident.monitorId,
    status: incident.status,
    severity: incident.severity,
    startedAt: incident.startedAt,
    resolvedAt: incident.resolvedAt,
    durationSeconds: incident.durationSeconds,
    causeErrorClass: incident.causeErrorClass,
    causeMessage: incident.causeMessage,
    acknowledgedAt: incident.acknowledgedAt,
    escalationCount: incident.escalationCount,
  };
}

function toUpdate(update: IncidentUpdate): z.infer<typeof incidentUpdateSchema> {
  return {
    id: update.id,
    status: update.status,
    message: update.message,
    createdAt: update.createdAt,
  };
}

export function toDelivery(delivery: Delivery): z.infer<typeof deliverySchema> {
  return {
    id: delivery.id,
    incidentId: delivery.incidentId,
    channelId: delivery.channelId,
    eventType: delivery.eventType,
    sequence: delivery.sequence,
    status: delivery.status,
    attempts: delivery.attempts,
    lastError: delivery.lastError,
    deliverAfter: delivery.deliverAfter,
    deliveredAt: delivery.deliveredAt,
    createdAt: delivery.createdAt,
  };
}

/** One page of the user's incidents, optionally for one monitor. */
export async function incidentPage(
  deps: AppDeps,
  userId: string,
  query: z.infer<typeof incidentPageQuerySchema>,
  monitorId?: string,
) {
  const cursor =
    query.cursor === undefined ? undefined : decodeCursor(timeIdCursorSchema, query.cursor);
  const rows = await incidents.listIncidentsForUser(deps.database.db, userId, {
    limit: query.limit + 1,
    ...(query.status === undefined ? {} : { status: query.status }),
    ...(monitorId === undefined ? {} : { monitorId }),
    ...(cursor === undefined ? {} : { before: { startedAt: new Date(cursor.at), id: cursor.id } }),
  });
  const page = pageOf(rows, query.limit, (row) => ({
    at: row.startedAt.toISOString(),
    id: row.id,
  }));
  return { items: page.items.map(toIncident), nextCursor: page.nextCursor };
}

export function incidentRoutes(deps: AppDeps): FastifyPluginCallbackZod {
  const { db } = deps.database;

  async function ownedIncident(userId: string, id: string): Promise<Incident> {
    const incident = await incidents.findIncidentForUser(db, userId, id);
    if (incident === null) throw notFound("incident");
    return incident;
  }

  return (app, _options, done) => {
    app.get(
      "/incidents",
      {
        schema: {
          tags: ["incidents"],
          summary: "List incidents across your monitors, newest first",
          querystring: incidentPageQuerySchema,
          response: responses({ 200: pageSchemaOf(incidentSchema) }),
        },
      },
      async (request) => incidentPage(deps, requireAuth(request).user.id, request.query),
    );

    app.get(
      "/incidents/:id",
      {
        schema: {
          tags: ["incidents"],
          summary: "An incident with its updates and notification deliveries",
          params: idParamsSchema,
          response: responses({ 200: incidentDetailSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const incident = await ownedIncident(user.id, request.params.id);
        const [monitor, updates, sent] = await Promise.all([
          monitors.findMonitorById(db, incident.monitorId),
          incidents.listIncidentUpdates(db, incident.id),
          deliveries.listDeliveries(db, { incidentId: incident.id, limit: DELIVERIES_SHOWN }),
        ]);
        if (monitor === null) throw notFound("incident");
        return {
          incident: toIncident(incident),
          monitor: { id: monitor.id, name: monitor.name, target: monitor.target },
          updates: updates.map(toUpdate),
          deliveries: sent.map(toDelivery),
        };
      },
    );

    app.post(
      "/incidents/:id/acknowledge",
      {
        schema: {
          tags: ["incidents"],
          summary: "Acknowledge an incident, which stops escalation reminders",
          params: idParamsSchema,
          response: responses({ 200: incidentSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const incident = await ownedIncident(user.id, request.params.id);
        const acknowledged = await incidents.acknowledgeIncident(db, incident.id, deps.now());
        if (acknowledged === null) throw notFound("incident");
        return toIncident(acknowledged);
      },
    );

    app.post(
      "/incidents/:id/updates",
      {
        schema: {
          tags: ["incidents"],
          summary: "Post a public update; status `resolved` resolves an open incident",
          params: idParamsSchema,
          body: postIncidentUpdateBodySchema,
          response: responses({
            201: postIncidentUpdateResponseSchema,
          }),
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        const incident = await ownedIncident(user.id, request.params.id);
        const posted = await db.transaction((tx) =>
          incidents.postIncidentUpdate(tx, incident.id, request.body, deps.now()),
        );
        if (!posted.ok) throw notFound("incident");
        await publishEvents(deps, posted.value.events, request.log);
        return reply.code(201).send({
          incident: toIncident(posted.value.incident),
          update: toUpdate(posted.value.update),
        });
      },
    );

    app.post(
      "/incidents/:id/resolve",
      {
        schema: {
          tags: ["incidents"],
          summary: "Resolve an open incident by hand",
          params: idParamsSchema,
          body: resolveIncidentBodySchema,
          response: responses({ 200: incidentSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const incident = await ownedIncident(user.id, request.params.id);
        if (incident.status === "resolved") {
          throw new Problem("conflict", "This incident is already resolved.");
        }
        const message = request.body?.message ?? "This incident has been resolved.";
        const posted = await db.transaction((tx) =>
          incidents.postIncidentUpdate(
            tx,
            incident.id,
            { status: "resolved", message },
            deps.now(),
          ),
        );
        if (!posted.ok) throw notFound("incident");
        await publishEvents(deps, posted.value.events, request.log);
        return toIncident(posted.value.incident);
      },
    );
    done();
  };
}
