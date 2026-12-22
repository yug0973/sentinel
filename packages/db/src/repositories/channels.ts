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
  parseChannelConfig,
  quietHoursSchema,
  type ChannelConfig,
  type IncidentSeverity,
  type QuietHoursSettings,
  type Result,
  type SecretBox,
} from "@sentinel/core";
import { and, asc, eq } from "drizzle-orm";
import type { Executor } from "../client.js";
import { monitorChannels, notificationChannels, users } from "../schema/index.js";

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
