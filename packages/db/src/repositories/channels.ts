/**
 * Notification channels (§6.1) and their links to monitors.
 *
 * A channel's config (bot token, webhook URL and secret) is stored sealed
 * with AES-256-GCM (§11.2), bound to the channel's id so a ciphertext cannot
 * be moved to another row. This module seals on write; only the notifier
 * opens, via openChannelConfig, at send time.
 */
import { randomUUID } from "node:crypto";
import {
  err,
  ok,
  parseChannelConfig,
  previewChannelConfig,
  quietHoursSchema,
  type ChannelConfig,
  type IncidentSeverity,
  type QuietHoursSettings,
  type Result,
  type SecretBox,
} from "@sentinel/core";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Executor } from "../client.js";
import {
  monitorChannels,
  monitors,
  notificationChannels,
  projects,
  users,
} from "../schema/index.js";

export type Channel = typeof notificationChannels.$inferSelect;

/** The additional authenticated data a channel's config is sealed with. */
export function channelSecretContext(channelId: string): string {
  return `notification_channel:${channelId}`;
}

export interface NewChannel {
  readonly userId: string;
  readonly name: string;
  readonly channel: ChannelConfig;
  readonly enabled?: boolean;
  readonly quietHours?: QuietHoursSettings | null;
  readonly escalationIntervalMinutes?: number;
  readonly maxEscalations?: number;
}

export async function createChannel(
  db: Executor,
  box: SecretBox,
  input: NewChannel,
): Promise<Channel> {
  const id = randomUUID();
  const sealed = box.seal(JSON.stringify(input.channel.config), channelSecretContext(id));
  const [row] = await db
    .insert(notificationChannels)
    .values({
      id,
      userId: input.userId,
      type: input.channel.type,
      name: input.name,
      configEncrypted: sealed.ciphertext,
      configIv: sealed.iv,
      configTag: sealed.tag,
      configPreview: previewChannelConfig(input.channel),
      ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
      quietHours: input.quietHours ?? null,
      ...(input.escalationIntervalMinutes === undefined
        ? {}
        : { escalationIntervalMinutes: input.escalationIntervalMinutes }),
      ...(input.maxEscalations === undefined ? {} : { maxEscalations: input.maxEscalations }),
    })
    .returning();
  if (row === undefined) throw new Error("channel insert returned no row");
  return row;
}

export async function findChannelById(db: Executor, id: string): Promise<Channel | null> {
  const [row] = await db.select().from(notificationChannels).where(eq(notificationChannels.id, id));
  return row ?? null;
}

/**
 * Decrypts and validates a channel's config. The error says what went wrong
 * (wrong key, tampering, schema drift) without any of the secret.
 */
export function openChannelConfig(box: SecretBox, channel: Channel): Result<ChannelConfig, string> {
  const opened = box.open(
    { ciphertext: channel.configEncrypted, iv: channel.configIv, tag: channel.configTag },
    channelSecretContext(channel.id),
  );
  if (!opened.ok) return err(`channel config could not be decrypted (${opened.error.kind})`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(opened.value);
  } catch {
    return err("channel config is not valid JSON");
  }
  const config = parseChannelConfig(channel.type, parsed);
  return config.ok ? config : err(`channel config is invalid: ${config.error}`);
}

/** The channel's quiet hours, or null when unset or unreadable. */
export function quietHoursOf(channel: Channel): QuietHoursSettings | null {
  const parsed = quietHoursSchema.safeParse(channel.quietHours);
  return parsed.success ? parsed.data : null;
}

/** Routes a monitor's incidents to a channel; re-linking updates the severity floor. */
export async function linkMonitorChannel(
  db: Executor,
  monitorId: string,
  channelId: string,
  minSeverity: IncidentSeverity = "degraded",
): Promise<void> {
  await db
    .insert(monitorChannels)
    .values({ monitorId, channelId, minSeverity })
    .onConflictDoUpdate({
      target: [monitorChannels.monitorId, monitorChannels.channelId],
      set: { minSeverity },
    });
}

export interface ChannelTarget {
  readonly channel: Channel;
  readonly minSeverity: IncidentSeverity;
  /** The channel owner's timezone, for timestamps in messages (§6.3). */
  readonly ownerTimezone: string;
}

/** Enabled channels linked to a monitor, oldest first. */
export async function listChannelTargets(
  db: Executor,
  monitorId: string,
): Promise<ChannelTarget[]> {
  const rows = await db
    .select({
      channel: notificationChannels,
      minSeverity: monitorChannels.minSeverity,
      ownerTimezone: users.timezone,
    })
    .from(monitorChannels)
    .innerJoin(notificationChannels, eq(notificationChannels.id, monitorChannels.channelId))
    .innerJoin(users, eq(users.id, notificationChannels.userId))
    .where(and(eq(monitorChannels.monitorId, monitorId), eq(notificationChannels.enabled, true)))
    .orderBy(asc(notificationChannels.createdAt), asc(notificationChannels.id));
  return rows;
}

/** Whether a channel with this severity floor wants an incident of this severity. */
export function wantsSeverity(minSeverity: IncidentSeverity, severity: IncidentSeverity): boolean {
  return minSeverity === "degraded" || severity === "down";
}

/** A user's channels, oldest first. */
export async function listChannelsForUser(db: Executor, userId: string): Promise<Channel[]> {
  return db
    .select()
    .from(notificationChannels)
    .where(eq(notificationChannels.userId, userId))
    .orderBy(asc(notificationChannels.createdAt), asc(notificationChannels.id));
}

/** Ownership-scoped lookup: another user's channel reads as missing. */
export async function findChannelForUser(
  db: Executor,
  userId: string,
  id: string,
): Promise<Channel | null> {
  const [row] = await db
    .select()
    .from(notificationChannels)
    .where(and(eq(notificationChannels.id, id), eq(notificationChannels.userId, userId)));
  return row ?? null;
}

export interface ChannelPatch {
  readonly name?: string;
  readonly enabled?: boolean;
  readonly quietHours?: QuietHoursSettings | null;
  readonly escalationIntervalMinutes?: number;
  readonly maxEscalations?: number;
  /** A replacement config: configs are write-only, so a change is a whole new one. */
  readonly channel?: ChannelConfig;
}

export async function updateChannel(
  db: Executor,
  box: SecretBox,
  userId: string,
  id: string,
  patch: ChannelPatch,
): Promise<Channel | null> {
  const sealed =
    patch.channel === undefined
      ? null
      : box.seal(JSON.stringify(patch.channel.config), channelSecretContext(id));
  const set = {
    ...(patch.name === undefined ? {} : { name: patch.name }),
    ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
    ...(patch.quietHours === undefined ? {} : { quietHours: patch.quietHours }),
    ...(patch.escalationIntervalMinutes === undefined
      ? {}
      : { escalationIntervalMinutes: patch.escalationIntervalMinutes }),
    ...(patch.maxEscalations === undefined ? {} : { maxEscalations: patch.maxEscalations }),
    ...(patch.channel === undefined || sealed === null
      ? {}
      : {
          type: patch.channel.type,
          configEncrypted: sealed.ciphertext,
          configIv: sealed.iv,
          configTag: sealed.tag,
          configPreview: previewChannelConfig(patch.channel),
          // A new config has not been proven to work yet.
          verifiedAt: null,
          lastTestedAt: null,
          lastTestError: null,
        }),
  };
  if (Object.keys(set).length === 0) return findChannelForUser(db, userId, id);
  const [row] = await db
    .update(notificationChannels)
    .set(set)
    .where(and(eq(notificationChannels.id, id), eq(notificationChannels.userId, userId)))
    .returning();
  return row ?? null;
}

/** Cascades to monitor links and delivery history. */
export async function deleteChannel(db: Executor, userId: string, id: string): Promise<boolean> {
  const rows = await db
    .delete(notificationChannels)
    .where(and(eq(notificationChannels.id, id), eq(notificationChannels.userId, userId)))
    .returning({ id: notificationChannels.id });
  return rows.length === 1;
}

/** Outcome of a test send, recorded by the notifier. Success also marks the channel verified. */
export async function recordTestResult(
  db: Executor,
  id: string,
  error: string | null,
  at: Date = new Date(),
): Promise<void> {
  await db
    .update(notificationChannels)
    .set({
      lastTestedAt: at,
      lastTestError: error,
      ...(error === null ? { verifiedAt: at } : {}),
    })
    .where(eq(notificationChannels.id, id));
}

export interface MonitorChannelLink {
  readonly channelId: string;
  readonly minSeverity: IncidentSeverity;
}

/** The channels a monitor routes to. */
export async function listMonitorChannelLinks(
  db: Executor,
  monitorId: string,
): Promise<MonitorChannelLink[]> {
  return db
    .select({ channelId: monitorChannels.channelId, minSeverity: monitorChannels.minSeverity })
    .from(monitorChannels)
    .where(eq(monitorChannels.monitorId, monitorId))
    .orderBy(asc(monitorChannels.channelId));
}

export interface SetLinksError {
  readonly kind: "unknown_channel";
  readonly channelId: string;
}

/**
 * Replaces a monitor's channel links. Every channel must belong to the
 * monitor's owner; otherwise nothing changes. Run it in a transaction.
 */
export async function setMonitorChannels(
  db: Executor,
  monitorId: string,
  links: readonly MonitorChannelLink[],
): Promise<Result<MonitorChannelLink[], SetLinksError>> {
  const ids = [...new Set(links.map((link) => link.channelId))];
  if (ids.length > 0) {
    const owned = await db
      .select({ id: notificationChannels.id })
      .from(notificationChannels)
      .innerJoin(projects, eq(projects.userId, notificationChannels.userId))
      .innerJoin(monitors, eq(monitors.projectId, projects.id))
      .where(and(eq(monitors.id, monitorId), inArray(notificationChannels.id, ids)));
    const ownedIds = new Set(owned.map((row) => row.id));
    const missing = ids.find((id) => !ownedIds.has(id));
    if (missing !== undefined) return err({ kind: "unknown_channel", channelId: missing });
  }
  await db.delete(monitorChannels).where(eq(monitorChannels.monitorId, monitorId));
  if (links.length > 0) {
    await db
      .insert(monitorChannels)
      .values(links.map((link) => ({ monitorId, ...link })))
      .onConflictDoUpdate({
        target: [monitorChannels.monitorId, monitorChannels.channelId],
        set: { minSeverity: sql`excluded.min_severity` },
      });
  }
  return ok(await listMonitorChannelLinks(db, monitorId));
}
