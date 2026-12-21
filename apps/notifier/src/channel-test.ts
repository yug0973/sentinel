/**
 * Sends a test message through one channel on request (POST
 * /channels/:id/test) and records the outcome on the channel row, where the
 * API reads it back. The API cannot send it itself: only the notifier may
 * decrypt a channel config (§11.2).
 *
 * One attempt, no retries: the point is to show the operator the first error
 * quickly, not to get a message through eventually. A redelivered request is
 * suppressed by a Redis key, so the operator receives each test once.
 */
import type { SecretBox } from "@sentinel/core";
import { channels, type Db } from "@sentinel/db";
import { withContext, type Logger, type SentinelMetrics } from "@sentinel/observability";
import type { ChannelTestRequest, HandlerResult } from "@sentinel/queue";
import type { Redis } from "ioredis";
import type { Message } from "./format.js";
import type { Sender, TestNotification } from "./senders.js";

/** Long enough to outlive any redelivery of the same request. */
const TEST_DEDUP_TTL_SECONDS = 60 * 60;

export interface ChannelTestOptions {
  readonly db: Db;
  readonly redis: Redis;
  readonly box: SecretBox;
  readonly sender: Sender;
  readonly metrics: SentinelMetrics;
  readonly logger: Logger;
  readonly publicBaseUrl: string;
  readonly signal: AbortSignal;
  readonly now?: () => Date;
}

export function testMessage(channelName: string, link: string): Message {
  const summary = `Sentinel test message for "${channelName}"`;
  return {
    summary,
    subject: summary,
    text: [
      summary,
      "If you can read this, Sentinel alerts will reach you here.",
      `Channel: ${link}`,
    ].join("\n"),
    link,
  };
}

export type ChannelTestHandler = (
  messageId: string,
  request: ChannelTestRequest,
) => Promise<HandlerResult>;

export function createChannelTestHandler(options: ChannelTestOptions): ChannelTestHandler {
  const { db, redis, metrics } = options;
  const now = options.now ?? (() => new Date());

  return async (messageId, request) => {
    const logger = withContext(options.logger, { channelId: request.channelId });
    const channel = await channels.findChannelById(db, request.channelId);
    if (channel === null) {
      logger.info({ messageId }, "channel gone; test dropped");
      return "ack";
    }

    const key = `notify:test:${request.channelId}:${request.requestedAt}`;
    const claimed = await redis.set(key, "sent", "EX", TEST_DEDUP_TTL_SECONDS, "NX");
    if (claimed === null) {
      logger.info({ messageId }, "channel test already sent; duplicate suppressed");
      return "ack";
    }

    const config = channels.openChannelConfig(options.box, channel);
    let error: string | null;
    if (config.ok) {
      const notification: TestNotification = {
        eventType: "test",
        deliveryId: `test-${messageId}`,
        sequence: 0,
        message: testMessage(
          channel.name,
          `${options.publicBaseUrl.replace(/\/+$/, "")}/channels/${channel.id}`,
        ),
      };
      const result = await options.sender.send(notification, config.value, options.signal);
      error = result.ok ? null : result.error;
    } else {
      error = config.error;
    }

    await channels.recordTestResult(db, channel.id, error, now());
    metrics.notificationTotal.inc({
      channel_type: channel.type,
      status: error === null ? "test_delivered" : "test_failed",
    });
    if (error === null) logger.info({ channelType: channel.type }, "channel test delivered");
    else logger.warn({ channelType: channel.type, error }, "channel test failed");
    return "ack";
  };
}
