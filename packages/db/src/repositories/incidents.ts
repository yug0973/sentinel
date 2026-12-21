/**
 * Incident lifecycle (§5.4) and the notification outbox.
 *
 * The state machine decides; this module applies its decision inside the
 * caller's transaction. At most one incident per monitor is open at a time
 * (enforced by a partial unique index), so "the open incident" is unambiguous.
 *
 * Every notification starts life as an incident_events row written in the same
 * transaction as the change it reports. Publishing it to the notifications
 * stream happens after commit; markEventsPublished closes the loop, and
 * claimStaleEvents lets a relay resend anything a crash left behind.
 */
import {
  err,
  ok,
  type IncidentCause,
  type IncidentEffect,
  type IncidentUpdateStatus,
  type NotificationEventType,
  type Result,
} from "@sentinel/core";
import { and, asc, desc, eq, getTableColumns, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { Executor } from "../client.js";
import { incidentEvents, incidents, incidentUpdates, monitors, projects } from "../schema/index.js";

export type Incident = typeof incidents.$inferSelect;
export type IncidentUpdate = typeof incidentUpdates.$inferSelect;
export type IncidentEvent = typeof incidentEvents.$inferSelect;

/** The open incident for a monitor, row-locked for the rest of the transaction. */
export async function findOpenIncident(db: Executor, monitorId: string): Promise<Incident | null> {
  const [row] = await db
    .select()
    .from(incidents)
    .where(and(eq(incidents.monitorId, monitorId), eq(incidents.status, "open")))
    .for("update");
  return row ?? null;
}

export async function findIncidentById(db: Executor, id: string): Promise<Incident | null> {
  const [row] = await db.select().from(incidents).where(eq(incidents.id, id));
  return row ?? null;
}

/** Newest first. */
export async function listIncidentsForMonitor(
  db: Executor,
  monitorId: string,
  limit = 50,
): Promise<Incident[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new RangeError(`limit must be an integer in [1, 500], got ${limit}`);
  }
  return db
    .select()
    .from(incidents)
    .where(eq(incidents.monitorId, monitorId))
    .orderBy(desc(incidents.startedAt))
    .limit(limit);
}

/** Oldest first: the order they render on a status page timeline. */
export async function listIncidentUpdates(
  db: Executor,
  incidentId: string,
): Promise<IncidentUpdate[]> {
  return db
    .select()
    .from(incidentUpdates)
    .where(eq(incidentUpdates.incidentId, incidentId))
    .orderBy(asc(incidentUpdates.createdAt), asc(incidentUpdates.id));
}

async function addUpdate(
  db: Executor,
  incidentId: string,
  status: IncidentUpdateStatus,
  message: string,
  at: Date,
): Promise<IncidentUpdate> {
  const [row] = await db
    .insert(incidentUpdates)
    .values({ incidentId, status, message, createdAt: at })
    .returning();
  if (row === undefined) throw new Error("incident update insert returned no row");
  return row;
}

async function resolve(db: Executor, incident: Incident, at: Date): Promise<Incident> {
  // A late clock must never produce a negative duration (a CHECK forbids it).
  const resolvedAt = new Date(Math.max(at.getTime(), incident.startedAt.getTime()));
  const durationSeconds = Math.round((resolvedAt.getTime() - incident.startedAt.getTime()) / 1000);
  const [row] = await db
    .update(incidents)
    .set({ status: "resolved", resolvedAt, durationSeconds })
    .where(eq(incidents.id, incident.id))
    .returning();
  if (row === undefined) throw new Error(`incident ${incident.id} vanished while resolving`);
  return row;
}

async function escalate(
  db: Executor,
  incident: Incident,
  cause: IncidentCause,
  at: Date,
): Promise<Incident> {
  const [row] = await db
    .update(incidents)
    .set({ severity: "down", causeErrorClass: cause.errorClass, causeMessage: cause.message })
    .where(eq(incidents.id, incident.id))
    .returning();
  if (row === undefined) throw new Error(`incident ${incident.id} vanished while escalating`);
  await addUpdate(
    db,
    incident.id,
    "investigating",
    `Escalated from degraded to down: ${cause.message}`,
    at,
  );
  return row;
}

/**
 * Applies the state machine's incident effect and returns the incident it
 * touched, or null when there was nothing to act on.
 *
 * The effect is reconciled with what is actually open, because an operator
 * may have resolved an incident by hand while the monitor was still failing:
 *   open      → reuses an open incident (escalating it if this one is worse)
 *   escalate  → opens a down incident if none is open
 *   resolve   → does nothing if none is open
 */
export async function applyIncidentEffect(
  db: Executor,
  monitorId: string,
  effect: IncidentEffect,
  at: Date,
): Promise<Incident | null> {
  const open = await findOpenIncident(db, monitorId);
  switch (effect.type) {
    case "open": {
      if (open !== null) {
        return effect.severity === "down" && open.severity === "degraded"
          ? escalate(db, open, effect.cause, at)
          : open;
      }
      const [row] = await db
        .insert(incidents)
        .values({
          monitorId,
          severity: effect.severity,
          startedAt: at,
          causeErrorClass: effect.cause.errorClass,
          causeMessage: effect.cause.message,
        })
        .returning();
      if (row === undefined) throw new Error("incident insert returned no row");
      return row;
    }
    case "escalate":
      return open === null
        ? applyIncidentEffect(
            db,
            monitorId,
            { type: "open", severity: "down", cause: effect.cause },
            at,
          )
        : escalate(db, open, effect.cause, at);
    case "resolve": {
      if (open === null) return null;
      const resolved = await resolve(db, open, at);
      await addUpdate(db, open.id, "resolved", "Recovered: checks are passing again.", at);
      return resolved;
    }
  }
}

/** Writes outbox rows for the given events, in the caller's transaction. */
export async function recordEvents(
  db: Executor,
  incident: Pick<Incident, "id" | "monitorId">,
  eventTypes: readonly NotificationEventType[],
  at: Date,
): Promise<IncidentEvent[]> {
  if (eventTypes.length === 0) return [];
  return db
    .insert(incidentEvents)
    .values(
      eventTypes.map((eventType) => ({
        incidentId: incident.id,
        monitorId: incident.monitorId,
        eventType,
        occurredAt: at,
      })),
    )
    .returning();
}

export interface IncidentUpdateInput {
  readonly status: IncidentUpdateStatus;
  readonly message: string;
}

export interface PostedUpdate {
  readonly incident: Incident;
  readonly update: IncidentUpdate;
  /** A manual resolution notifies like an automatic one. */
  readonly events: IncidentEvent[];
}

export interface PostUpdateError {
  readonly kind: "incident_not_found";
}

/**
 * An operator's public update (§5.4). Posting `resolved` on an open incident
 * resolves it manually. Updates on a resolved incident (a post-mortem note,
 * say) are recorded without reopening it.
 */
export async function postIncidentUpdate(
  db: Executor,
  incidentId: string,
  input: IncidentUpdateInput,
  at: Date = new Date(),
): Promise<Result<PostedUpdate, PostUpdateError>> {
  const [current] = await db
    .select()
    .from(incidents)
    .where(eq(incidents.id, incidentId))
    .for("update");
  if (current === undefined) return err({ kind: "incident_not_found" });

  const resolving = input.status === "resolved" && current.status === "open";
  const incident = resolving ? await resolve(db, current, at) : current;
  const update = await addUpdate(db, incidentId, input.status, input.message, at);
  const events = resolving ? await recordEvents(db, incident, ["resolved"], at) : [];
  return ok({ incident, update, events });
}

/** Stops escalation (§6.2). Idempotent: the first acknowledgement wins. */
export async function acknowledgeIncident(
  db: Executor,
  incidentId: string,
  at: Date = new Date(),
): Promise<Incident | null> {
  const [row] = await db
    .update(incidents)
    .set({ acknowledgedAt: sql`coalesce(${incidents.acknowledgedAt}, ${at}::timestamptz)` })
    .where(eq(incidents.id, incidentId))
    .returning();
  return row ?? null;
}

/** Marks outbox rows as sent; already-published rows keep their first timestamp. */
export async function markEventsPublished(
  db: Executor,
  ids: readonly number[],
  at: Date = new Date(),
): Promise<void> {
  if (ids.length === 0) return;
  await db
    .update(incidentEvents)
    .set({ publishedAt: at })
    .where(and(inArray(incidentEvents.id, [...ids]), isNull(incidentEvents.publishedAt)));
}

/**
 * Unpublished events older than `olderThanMs`, oldest first, locked so that
 * concurrent relays take disjoint sets. The age margin leaves events alone
 * while the transaction that wrote them is still publishing them itself.
 */
export async function claimStaleEvents(
  db: Executor,
  olderThanMs: number,
  limit: number,
): Promise<IncidentEvent[]> {
  return db
    .select()
    .from(incidentEvents)
    .where(
      and(
        isNull(incidentEvents.publishedAt),
        sql`${incidentEvents.createdAt} < now() - make_interval(secs => ${olderThanMs / 1000})`,
      ),
    )
    .orderBy(asc(incidentEvents.createdAt), asc(incidentEvents.id))
    .limit(limit)
    .for("update", { skipLocked: true });
}

export interface UserIncidentQuery {
  readonly status?: Incident["status"];
  readonly monitorId?: string;
  /** 1–100. */
  readonly limit: number;
  /** Keyset cursor: only incidents strictly older than this (started_at, id). */
  readonly before?: { readonly startedAt: Date; readonly id: string };
}

/** A user's incidents across all their monitors, newest first. */
export async function listIncidentsForUser(
  db: Executor,
  userId: string,
  query: UserIncidentQuery,
): Promise<Incident[]> {
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
    throw new RangeError(`limit must be an integer in [1, 100], got ${query.limit}`);
  }
  const conditions: SQL[] = [eq(projects.userId, userId)];
  if (query.status !== undefined) conditions.push(eq(incidents.status, query.status));
  if (query.monitorId !== undefined) conditions.push(eq(incidents.monitorId, query.monitorId));
  if (query.before !== undefined) {
    conditions.push(
      sql`(${incidents.startedAt}, ${incidents.id}) < (${query.before.startedAt}::timestamptz, ${query.before.id}::uuid)`,
    );
  }
  return db
    .select(getTableColumns(incidents))
    .from(incidents)
    .innerJoin(monitors, eq(monitors.id, incidents.monitorId))
    .innerJoin(projects, eq(projects.id, monitors.projectId))
    .where(and(...conditions))
    .orderBy(desc(incidents.startedAt), desc(incidents.id))
    .limit(query.limit);
}

/** Ownership-scoped lookup: another user's incident reads as missing. */
export async function findIncidentForUser(
  db: Executor,
  userId: string,
  id: string,
): Promise<Incident | null> {
  const [row] = await db
    .select(getTableColumns(incidents))
    .from(incidents)
    .innerJoin(monitors, eq(monitors.id, incidents.monitorId))
    .innerJoin(projects, eq(projects.id, monitors.projectId))
    .where(and(eq(incidents.id, id), eq(projects.userId, userId)))
    .limit(1);
  return row ?? null;
}
