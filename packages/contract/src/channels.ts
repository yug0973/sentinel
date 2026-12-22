/**
 * Notification channels (§6.1, §8.2). Configs are write-only (§11.2): the
 * create and update bodies carry them; responses carry only a masked preview.
 */
import {
  emailConfigSchema,
  incomingWebhookConfigSchema,
  quietHoursSchema,
  telegramConfigSchema,
  webhookConfigSchema,
} from "@sentinel/core/channels";
import { CHANNEL_TYPES } from "@sentinel/core/domain";
import { z } from "zod";
import { timestampSchema } from "./primitives.js";

export const channelConfigInputSchema = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("telegram"), config: telegramConfigSchema }),
    z.object({ type: z.literal("email"), config: emailConfigSchema }),
    z.object({ type: z.literal("webhook"), config: webhookConfigSchema }),
    z.object({ type: z.literal("slack"), config: incomingWebhookConfigSchema }),
    z.object({ type: z.literal("discord"), config: incomingWebhookConfigSchema }),
  ])
  .meta({ id: "ChannelConfigInput" });

const channelOptionFields = {
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  quietHours: quietHoursSchema
    .nullable()
    .describe("Hold non-critical notifications during these local hours; null to disable."),
  escalationIntervalMinutes: z.int().min(1).max(1440),
  maxEscalations: z.int().min(0).max(50),
};

export const createChannelBodySchema = z.object({
  name: channelOptionFields.name,
  channel: channelConfigInputSchema,
  enabled: channelOptionFields.enabled.default(true),
  quietHours: channelOptionFields.quietHours.default(null),
  escalationIntervalMinutes: channelOptionFields.escalationIntervalMinutes.default(30),
  maxEscalations: channelOptionFields.maxEscalations.default(3),
});

export const patchChannelBodySchema = z
  .object(channelOptionFields)
  .partial()
  .extend({
    channel: channelConfigInputSchema
      .optional()
      .describe("A replacement config. Resets verification until the next successful test."),
  });

export const channelSchema = z
  .object({
    id: z.uuid(),
    type: z.enum(CHANNEL_TYPES),
    name: z.string(),
    config: z
      .record(z.string(), z.string())
      .describe("Masked: tokens show their last four characters, URLs only their origin."),
    enabled: z.boolean(),
    quietHours: quietHoursSchema.nullable(),
    escalationIntervalMinutes: z.int(),
    maxEscalations: z.int(),
    verifiedAt: timestampSchema.nullable(),
    lastTestedAt: timestampSchema.nullable(),
    lastTestError: z.string().nullable(),
    createdAt: timestampSchema,
  })
  .meta({ id: "Channel" });

export const channelTestResponseSchema = z.object({ requestedAt: timestampSchema });

export type Channel = z.infer<typeof channelSchema>;
export type CreateChannelInput = z.input<typeof createChannelBodySchema>;
