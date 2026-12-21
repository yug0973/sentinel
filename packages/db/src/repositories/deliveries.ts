/**
 * Notification deliveries as durable work (§6.2).
 *
 * Lifecycle of a row:
 *
 *   plan ─▶ pending ─▶ claim (lease) ─▶ attempt ×≤5 ─▶ delivered | failed
 *                  ╰─▶ reschedule (quiet hours)  ╰─▶ cancelled (reminder no longer wanted)
 *
 * Planning is idempotent on (incident, channel, event type, sequence), so a
 * duplicated stream message plans nothing new. Claiming pushes deliver_after
 * forward by a lease with SKIP LOCKED, so concurrent notifiers take disjoint
 * rows and a crashed notifier's rows fall due again when the lease lapses.
 * Every attempt is recorded with its error: silent failure is not an option.
 */
import type { NotificationEventType } from "@sentinel/core";
import { and, asc, desc, eq, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { Executor } from "../client.js";
import {
  incidents,
  monitors,
  notificationChannels,
  notificationDeliveries,
  users,
} from "../schema/index.js";
import type { Channel } from "./channels.js";
import type { Incident } from "./incidents.js";
import type { Monitor } from "./monitors.js";

export type Delivery = typeof notificationDeliveries.$inferSelect;
export type DeliveryStatus = Delivery["status"];

export interface PlannedDelivery {
  readonly incidentId: string;
  readonly channelId: string;
  readonly eventType: NotificationEventType;
  /** 0 for state-change events; n for the n-th escalation reminder. */
  readonly sequence: number;
}

/** Inserts the deliveries not planned before. Returns only the new rows. */
export async function planDeliveries(
  db: Executor,
  planned: readonly PlannedDelivery[],
): Promise<Delivery[]> {
  if (planned.length === 0) return [];
  return db
    .insert(notificationDeliveries)
    .values(planned.map((delivery) => ({ ...delivery })))
    .onConflictDoNothing({
      target: [
        notificationDeliveries.incidentId,
        notificationDeliveries.channelId,
        notificationDeliveries.eventType,
        notificationDeliveries.sequence,
      ],
    })
    .returning();
}

export interface ClaimOptions {
  /** How long the claimer owns the rows before they fall due again. */
  readonly leaseMs: number;
  readonly limit: number;
  /** Restrict the claim to these rows (the ones a handler just planned). */
  readonly ids?: readonly string[];
}

/** Leases due pending deliveries, oldest first, skipping rows another notifier holds. */
export async function claimDueDeliveries(db: Executor, options: ClaimOptions): Promise<Delivery[]> {
  if (options.ids?.length === 0) return [];
  const conditions: SQL[] = [
    eq(notificationDeliveries.status, "pending"),
    lte(notificationDeliveries.deliverAfter, sql`now()`),
  ];
  if (options.ids !== undefined)
    conditions.push(inArray(notificationDeliveries.id, [...options.ids]));
  const due = db
    .select({ id: notificationDeliveries.id })
    .from(notificationDeliveries)
    .where(and(...conditions))
    .orderBy(asc(notificationDeliveries.deliverAfter), asc(notificationDeliveries.id))
    .limit(options.limit)
    .for("update", { skipLocked: true });
  return db
    .update(notificationDeliveries)
    .set({
      deliverAfter: sql`now() + make_interval(secs => ${options.leaseMs / 1000})`,
      updatedAt: sql`now()`,
    })
    .where(inArray(notificationDeliveries.id, due))
    .returning();
}

/** Moves a pending delivery to a later time (quiet hours) or releases its lease. */
export async function rescheduleDelivery(db: Executor, id: string, at: Date): Promise<void> {
  await db
    .update(notificationDeliveries)
    .set({ deliverAfter: at, updatedAt: sql`now()` })
    .where(and(eq(notificationDeliveries.id, id), eq(notificationDeliveries.status, "pending")));
}

/** Counts a failed attempt and records its error. Returns the updated row. */
export async function recordFailedAttempt(
  db: Executor,
  id: string,
  error: string,
): Promise<Delivery> {
  const [row] = await db
    .update(notificationDeliveries)
    .set({
      attempts: sql`${notificationDeliveries.attempts} + 1`,
      lastError: error,
      updatedAt: sql`now()`,
    })
    .where(eq(notificationDeliveries.id, id))
    .returning();
  if (row === undefined) throw new Error(`delivery ${id} vanished while recording an attempt`);
  return row;
}

export async function markDelivered(
  db: Executor,
  id: string,
  at: Date,
  countAttempt: boolean,
): Promise<void> {
  await db
    .update(notificationDeliveries)
    .set({
      status: "delivered",
      deliveredAt: at,
      ...(countAttempt ? { attempts: sql`${notificationDeliveries.attempts} + 1` } : {}),
      updatedAt: sql`now()`,
    })
    .where(and(eq(notificationDeliveries.id, id), eq(notificationDeliveries.status, "pending")));
}

export async function markFailed(db: Executor, id: string, error: string): Promise<void> {
  await db
    .update(notificationDeliveries)
    .set({ status: "failed", lastError: error, updatedAt: sql`now()` })
    .where(and(eq(notificationDeliveries.id, id), eq(notificationDeliveries.status, "pending")));
}

export async function cancelDelivery(db: Executor, id: string, reason: string): Promise<void> {
  await db
    .update(notificationDeliveries)
    .set({ status: "cancelled", lastError: reason, updatedAt: sql`now()` })
    .where(and(eq(notificationDeliveries.id, id), eq(notificationDeliveries.status, "pending")));
}

/**
 * Cancels pending escalation reminders whose incident was acknowledged or
 * resolved: acknowledgement stops escalation immediately (§6.2).
 */
export async function cancelStaleReminders(db: Executor): Promise<number> {
  const result = await db.execute(sql`
    UPDATE notification_deliveries d
    SET status = 'cancelled',
        last_error = CASE WHEN i.status = 'resolved' THEN 'incident resolved' ELSE 'incident acknowledged' END,
        updated_at = now()
    FROM incidents i
    WHERE d.incident_id = i.id
      AND d.status = 'pending'
      AND d.sequence > 0
      AND (i.status = 'resolved' OR i.acknowledged_at IS NOT NULL)
  `);
  return result.rowCount ?? 0;
}

/**
 * Plans the escalation reminders now due (§6.2): for every open,
 * unacknowledged incident and every channel that wants it, reminder
 * n = min(max_escalations, ⌊age / escalation_interval⌋), if no reminder at or
 * beyond n exists. A notifier that was down for hours sends the latest
 * reminder once, not every missed one. Paused, flapping and in-maintenance
 * monitors are not escalated. Returns the new rows.
 */
export async function planEscalationReminders(db: Executor, limit: number): Promise<Delivery[]> {
  const result = await db.execute<{ id: string }>(sql`
    WITH due AS (
      SELECT i.id AS incident_id,
             c.id AS channel_id,
             LEAST(
               c.max_escalations,
               floor(extract(epoch FROM now() - i.started_at) / (c.escalation_interval_minutes * 60))
             )::int AS sequence
      FROM incidents i
      JOIN monitors m ON m.id = i.monitor_id
      JOIN monitor_channels mc ON mc.monitor_id = m.id
      JOIN notification_channels c ON c.id = mc.channel_id
      WHERE i.status = 'open'
        AND i.acknowledged_at IS NULL
        AND c.enabled
        AND c.max_escalations > 0
        AND (mc.min_severity = 'degraded' OR i.severity = 'down')
        AND m.current_status <> 'PAUSED'
        AND (m.flapping_until IS NULL OR m.flapping_until <= now())
        AND NOT EXISTS (
          SELECT 1 FROM maintenance_windows w
          WHERE w.monitor_id = m.id AND w.starts_at <= now() AND w.ends_at > now()
        )
    ),
    inserted AS (
      INSERT INTO notification_deliveries (incident_id, channel_id, event_type, sequence)
      SELECT due.incident_id, due.channel_id, 'escalated', due.sequence
      FROM due
      WHERE due.sequence >= 1
        AND NOT EXISTS (
          SELECT 1 FROM notification_deliveries d
          WHERE d.incident_id = due.incident_id
            AND d.channel_id = due.channel_id
            AND d.event_type = 'escalated'
            AND d.sequence >= due.sequence
        )
      LIMIT ${limit}
      ON CONFLICT DO NOTHING
      RETURNING id, incident_id, sequence
    ),
    counted AS (
      UPDATE incidents i
      SET escalation_count = GREATEST(i.escalation_count, x.reminders)
      FROM (SELECT incident_id, max(sequence) AS reminders FROM inserted GROUP BY incident_id) x
      WHERE i.id = x.incident_id
      RETURNING i.id
    )
    SELECT id FROM inserted
  `);
  const ids = result.rows.map((row) => row.id);
  if (ids.length === 0) return [];
  return db
    .select()
    .from(notificationDeliveries)
    .where(inArray(notificationDeliveries.id, ids))
    .orderBy(asc(notificationDeliveries.createdAt));
}

export interface DeliveryContext {
  readonly delivery: Delivery;
  readonly incident: Incident;
  readonly monitor: Monitor;
  readonly channel: Channel;
  /** The channel owner's timezone, for timestamps in messages (§6.3). */
  readonly ownerTimezone: string;
}

/** Everything needed to compose and send one delivery. */
export async function findDeliveryContext(
  db: Executor,
  id: string,
): Promise<DeliveryContext | null> {
  const [row] = await db
    .select({
      delivery: notificationDeliveries,
      incident: incidents,
      monitor: monitors,
      channel: notificationChannels,
      ownerTimezone: users.timezone,
    })
    .from(notificationDeliveries)
    .innerJoin(incidents, eq(incidents.id, notificationDeliveries.incidentId))
    .innerJoin(monitors, eq(monitors.id, incidents.monitorId))
    .innerJoin(notificationChannels, eq(notificationChannels.id, notificationDeliveries.channelId))
    .innerJoin(users, eq(users.id, notificationChannels.userId))
    .where(eq(notificationDeliveries.id, id));
  return row ?? null;
}

export interface DeliveryFilter {
  readonly incidentId?: string;
  readonly channelId?: string;
  readonly status?: DeliveryStatus;
  /** 1–500. */
  readonly limit: number;
  /** Keyset cursor: only rows strictly older than this (created_at, id). */
  readonly before?: { readonly createdAt: Date; readonly id: string };
}

/** Newest first: what the dashboard and API show, failures and their errors included. */
export async function listDeliveries(db: Executor, filter: DeliveryFilter): Promise<Delivery[]> {
  if (!Number.isInteger(filter.limit) || filter.limit < 1 || filter.limit > 500) {
    throw new RangeError(`limit must be an integer in [1, 500], got ${filter.limit}`);
  }
  const conditions: SQL[] = [];
  if (filter.incidentId !== undefined) {
    conditions.push(eq(notificationDeliveries.incidentId, filter.incidentId));
  }
  if (filter.channelId !== undefined) {
    conditions.push(eq(notificationDeliveries.channelId, filter.channelId));
  }
  if (filter.status !== undefined)
    conditions.push(eq(notificationDeliveries.status, filter.status));
  if (filter.before !== undefined) {
    conditions.push(
      sql`(${notificationDeliveries.createdAt}, ${notificationDeliveries.id}) < (${filter.before.createdAt}::timestamptz, ${filter.before.id}::uuid)`,
    );
  }
  return db
    .select()
    .from(notificationDeliveries)
    .where(and(...conditions))
    .orderBy(desc(notificationDeliveries.createdAt), desc(notificationDeliveries.id))
    .limit(filter.limit);
}
