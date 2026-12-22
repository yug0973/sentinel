/**
 * Notification channels (§6.1, §8.2).
 *
 * Configs are write-only (§11.2): they are validated, sealed with
 * AES-256-GCM and never returned or decrypted here. Responses carry the
 * masked preview derived at write time; a change replaces the whole config.
 *
 * A test send is queued for the notifier, the only process that may decrypt a
 * config. Its outcome appears on the channel as lastTestedAt/lastTestError.
 */
import {
  CHANNEL_TYPES,
  emailConfigSchema,
  incomingWebhookConfigSchema,
  quietHoursSchema,
  telegramConfigSchema,
  webhookConfigSchema,
} from "@sentinel/core";
import { audit, channels, deliveries, type Channel } from "@sentinel/db";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth, type AppDeps } from "../context.js";
import { decodeCursor, pageOf, pageQuerySchema, timeIdCursorSchema } from "../pagination.js";
import { notFound } from "../problems.js";
import { enforceRateLimit, RATE_LIMITS } from "../rate-limit.js";
import {
  compact,
  emptySchema,
  idParamsSchema,
  listOf,
  pageOf as pageSchemaOf,
  responses,
} from "../schemas.js";
import { deliverySchema, toDelivery } from "./incidents.js";

const channelConfigInputSchema = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("telegram"), config: telegramConfigSchema }),
    z.object({ type: z.literal("email"), config: emailConfigSchema }),
    z.object({ type: z.literal("webhook"), config: webhookConfigSchema }),
    z.object({ type: z.literal("slack"), config: incomingWebhookConfigSchema }),
    z.object({ type: z.literal("discord"), config: incomingWebhookConfigSchema }),
  ])
  .meta({ id: "ChannelConfigInput" });

const optionsFields = {
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  quietHours: quietHoursSchema
    .nullable()
    .describe("Hold non-critical notifications during these local hours; null to disable."),
  escalationIntervalMinutes: z.int().min(1).max(1440),
  maxEscalations: z.int().min(0).max(50),
};

const createChannelSchema = z.object({
  name: optionsFields.name,
  channel: channelConfigInputSchema,
  enabled: optionsFields.enabled.default(true),
  quietHours: optionsFields.quietHours.default(null),
  escalationIntervalMinutes: optionsFields.escalationIntervalMinutes.default(30),
  maxEscalations: optionsFields.maxEscalations.default(3),
});

const patchChannelSchema = z
  .object(optionsFields)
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
    verifiedAt: z.date().nullable(),
    lastTestedAt: z.date().nullable(),
    lastTestError: z.string().nullable(),
    createdAt: z.date(),
  })
  .meta({ id: "Channel" });

function toChannel(channel: Channel): z.infer<typeof channelSchema> {
  return {
    id: channel.id,
    type: channel.type,
    name: channel.name,
    config: channel.configPreview,
    enabled: channel.enabled,
    quietHours: channels.quietHoursOf(channel),
    escalationIntervalMinutes: channel.escalationIntervalMinutes,
    maxEscalations: channel.maxEscalations,
    verifiedAt: channel.verifiedAt,
    lastTestedAt: channel.lastTestedAt,
    lastTestError: channel.lastTestError,
    createdAt: channel.createdAt,
  };
}

export function channelRoutes(deps: AppDeps): FastifyPluginCallbackZod {
  const { db } = deps.database;

  async function ownedChannel(userId: string, id: string): Promise<Channel> {
    const channel = await channels.findChannelForUser(db, userId, id);
    if (channel === null) throw notFound("channel");
    return channel;
  }

  return (app, _options, done) => {
    app.get(
      "/channels",
      {
        schema: {
          tags: ["channels"],
          summary: "List your notification channels",
          response: responses({ 200: listOf(channelSchema) }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const rows = await channels.listChannelsForUser(db, user.id);
        return { items: rows.map(toChannel) };
      },
    );

    app.post(
      "/channels",
      {
        schema: {
          tags: ["channels"],
          summary: "Create a notification channel",
          body: createChannelSchema,
          response: responses({ 201: channelSchema }),
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        const created = await channels.createChannel(db, deps.box, {
          userId: user.id,
          ...request.body,
        });
        return reply.code(201).send(toChannel(created));
      },
    );

    app.patch(
      "/channels/:id",
      {
        schema: {
          tags: ["channels"],
          summary: "Change a channel's options or replace its config",
          params: idParamsSchema,
          body: patchChannelSchema,
          response: responses({ 200: channelSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const updated = await channels.updateChannel(
          db,
          deps.box,
          user.id,
          request.params.id,
          compact(request.body),
        );
        if (updated === null) throw notFound("channel");
        return toChannel(updated);
      },
    );

    app.delete(
      "/channels/:id",
      {
        schema: {
          tags: ["channels"],
          summary: "Delete a channel and its delivery history",
          params: idParamsSchema,
          response: responses({ 204: emptySchema }),
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        const { id } = request.params;
        if (!(await channels.deleteChannel(db, user.id, id))) throw notFound("channel");
        await audit.recordAudit(db, {
          userId: user.id,
          action: "channel.deleted",
          entityType: "channel",
          entityId: id,
          ip: request.ip,
        });
        return reply.code(204).send(null);
      },
    );

    app.post(
      "/channels/:id/test",
      {
        schema: {
          tags: ["channels"],
          summary: "Send a test notification",
          description:
            "Queues one test message. The outcome appears on the channel as `lastTestedAt` (at or after `requestedAt`) and `lastTestError`.",
          params: idParamsSchema,
          response: responses({ 202: z.object({ requestedAt: z.date() }) }),
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        const channel = await ownedChannel(user.id, request.params.id);
        await enforceRateLimit(deps, reply, RATE_LIMITS.channelTest, channel.id);
        const requestedAt = deps.now();
        await deps.notifications.add({
          kind: "channel_test",
          channelId: channel.id,
          requestedAt: requestedAt.toISOString(),
        });
        return reply.code(202).send({ requestedAt });
      },
    );

    app.get(
      "/channels/:id/deliveries",
      {
        schema: {
          tags: ["channels"],
          summary: "A channel's notification history, newest first",
          params: idParamsSchema,
          querystring: pageQuerySchema,
          response: responses({ 200: pageSchemaOf(deliverySchema) }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const channel = await ownedChannel(user.id, request.params.id);
        const { cursor, limit } = request.query;
        const position =
          cursor === undefined ? undefined : decodeCursor(timeIdCursorSchema, cursor);
        const rows = await deliveries.listDeliveries(db, {
          channelId: channel.id,
          limit: limit + 1,
          ...(position === undefined
            ? {}
            : { before: { createdAt: new Date(position.at), id: position.id } }),
        });
        const page = pageOf(rows, limit, (row) => ({
          at: row.createdAt.toISOString(),
          id: row.id,
        }));
        return { items: page.items.map(toDelivery), nextCursor: page.nextCursor };
      },
    );
    done();
  };
}
