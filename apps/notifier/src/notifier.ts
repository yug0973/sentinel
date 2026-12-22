/**
 * The notifier (§6): a consumer loop on `notifications` (group `notifiers`)
 * that plans delivery rows and answers channel test requests, plus a sweeper that every few seconds
 *
 *   1. cancels reminders for acknowledged or resolved incidents,
 *   2. plans escalation reminders that have come due,
 *   3. claims due deliveries (new, released, held past quiet hours, or
 *      abandoned by a crashed notifier) into the bounded task pool.
 *
 * Safe at N ≥ 1: stream messages go to one consumer, rows are claimed with
 * SKIP LOCKED, and the Redis dedup key stops a second send across instances.
 */
import type { SecretBox } from "@sentinel/core";
import { deliveries, type Db } from "@sentinel/db";
import type { Logger, SentinelMetrics } from "@sentinel/observability";
import {
  NOTIFICATIONS,
  StreamConsumer,
  isChannelTest,
  notifierMessageSchema,
  startConsumerLoop,
  type ConsumerLoop,
  type NotifierMessage,
  type StreamNames,
} from "@sentinel/queue";
import type { Redis } from "ioredis";
import { createChannelTestHandler } from "./channel-test.js";
import { createDeliveryProcessor, DEFAULT_LEASE_MS, type DeliveryProcessor } from "./delivery.js";
import { createEventHandler } from "./handler.js";
import type { Sender } from "./senders.js";
import { TaskPool } from "./task-pool.js";

export { composeMessage, formatDuration, formatTimestamp, type Message } from "./format.js";
export {
  createSender,
  signWebhook,
  webhookPayload,
  type Sender,
  type SenderOptions,
} from "./senders.js";
export { dedupKey, type DeliveryOutcome } from "./delivery.js";

const ESCALATION_BATCH = 500;

export interface NotifierOptions {
  readonly db: Db;
  readonly redis: Redis;
  readonly box: SecretBox;
  readonly sender: Sender;
  readonly metrics: SentinelMetrics;
  readonly logger: Logger;
  readonly consumerId: string;
  readonly publicBaseUrl: string;
  /** Deliveries in flight at once. */
  readonly concurrency: number;
  readonly visibilityTimeoutMs: number;
  readonly maxDeliveries: number;
  /** How often due, held and escalation work is swept. */
  readonly sweepIntervalMs?: number;
  readonly leaseMs?: number;
  readonly reapIntervalMs?: number;
  readonly gaugeIntervalMs?: number;
  readonly blockMs?: number;
  /** Overridable for tests; production uses the spec's stream names. */
  readonly names?: StreamNames;
  /** Overridable for tests: scales retry backoff. */
  readonly random?: () => number;
}

export class Notifier {
  readonly consumer: StreamConsumer<NotifierMessage>;
  private readonly options: NotifierOptions;
  private readonly shutdown = new AbortController();
  private readonly pool: TaskPool;
  private readonly process: DeliveryProcessor;
  private readonly leaseMs: number;
  private loop: ConsumerLoop | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private gaugeTimer: NodeJS.Timeout | null = null;
  private sweeping: Promise<number> | null = null;

  constructor(options: NotifierOptions) {
    this.options = options;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    const names = options.names ?? NOTIFICATIONS;
    this.consumer = new StreamConsumer({
      redis: options.redis,
      names,
      consumerId: options.consumerId,
      schema: notifierMessageSchema,
      visibilityTimeoutMs: options.visibilityTimeoutMs,
      maxDeliveries: options.maxDeliveries,
      ...(options.blockMs === undefined ? {} : { blockMs: options.blockMs }),
    });
    this.pool = new TaskPool(options.concurrency, (error) => {
      options.logger.error({ err: error }, "delivery task failed; it is retried after its lease");
    });
    this.process = createDeliveryProcessor({
      db: options.db,
      redis: options.redis,
      box: options.box,
      sender: options.sender,
      metrics: options.metrics,
      logger: options.logger,
      publicBaseUrl: options.publicBaseUrl,
      signal: this.shutdown.signal,
      deadLetterStream: names.deadLetterStream,
      ...(options.random === undefined ? {} : { random: options.random }),
    });
  }

  async start(): Promise<void> {
    if (this.loop !== null) throw new Error("notifier already started");
    const { logger } = this.options;
    await this.consumer.ensureGroup();

    const handleEvent = createEventHandler({
      db: this.options.db,
      pool: this.pool,
      process: this.process,
      logger,
      leaseMs: this.leaseMs,
    });
    const testChannel = createChannelTestHandler({
      db: this.options.db,
      redis: this.options.redis,
      box: this.options.box,
      sender: this.options.sender,
      metrics: this.options.metrics,
      logger,
      publicBaseUrl: this.options.publicBaseUrl,
      signal: this.shutdown.signal,
    });

    this.loop = startConsumerLoop({
      consumer: this.consumer,
      // Planning is a few short queries; sending happens in the pool.
      concurrency: 10,
      ...(this.options.reapIntervalMs === undefined
        ? {}
        : { reapIntervalMs: this.options.reapIntervalMs }),
      handler: async ({ id, payload }) =>
        isChannelTest(payload) ? testChannel(id, payload) : handleEvent({ id, payload }),
      onHandlerError: (error, id) => {
        logger.warn(
          { err: error, messageId: id },
          "notification event left pending for redelivery",
        );
      },
      onLoopError: (error, phase) => {
        logger.error({ err: error, phase }, "consumer loop error; backing off");
      },
      onReaped: (count) => {
        if (count > 0)
          logger.warn({ count }, "reclaimed notification events abandoned by another notifier");
      },
    });

    this.sweepTimer = setInterval(() => {
      this.sweep().catch((error: unknown) => {
        logger.warn({ err: error }, "notification sweep failed");
      });
    }, this.options.sweepIntervalMs ?? 5_000);
    this.sweepTimer.unref();

    await this.refreshGauges();
    this.gaugeTimer = setInterval(() => {
      this.refreshGauges().catch((error: unknown) => {
        logger.warn({ err: error }, "queue gauge refresh failed");
      });
    }, this.options.gaugeIntervalMs ?? 15_000);
    this.gaugeTimer.unref();
  }

  /** One sweep (single-flight). Returns how many deliveries it started. */
  sweep(): Promise<number> {
    this.sweeping ??= this.runSweep().finally(() => {
      this.sweeping = null;
    });
    return this.sweeping;
  }

  private async runSweep(): Promise<number> {
    if (this.shutdown.signal.aborted) return 0;
    const { db, logger } = this.options;
    const cancelled = await deliveries.cancelStaleReminders(db);
    const reminders = await deliveries.planEscalationReminders(db, ESCALATION_BATCH);
    if (cancelled > 0 || reminders.length > 0) {
      logger.info({ cancelled, reminders: reminders.length }, "escalation reminders updated");
    }
    if (this.pool.available === 0) return 0;
    const claimed = await deliveries.claimDueDeliveries(db, {
      leaseMs: this.leaseMs,
      limit: this.pool.available,
    });
    let started = 0;
    for (const delivery of claimed) {
      if (this.pool.tryRun(() => this.process(delivery.id))) started += 1;
    }
    return started;
  }

  /** Resolves once every delivery started so far has settled. */
  idle(): Promise<void> {
    return this.pool.idle();
  }

  async refreshGauges(): Promise<void> {
    const { metrics } = this.options;
    const { stream, group, deadLetterStream } = this.consumer.names;
    const [depth, pending, dead] = await Promise.all([
      this.consumer.depth(),
      this.consumer.pending(),
      this.consumer.deadLetterDepth(),
    ]);
    metrics.queueDepth.set({ stream }, depth);
    metrics.queuePending.set({ stream, group }, pending);
    metrics.dlqDepth.set({ stream: deadLetterStream }, dead);
  }

  /**
   * Stops reading and sweeping, aborts in-flight retries (their rows are
   * released for another notifier) and waits for every task to settle.
   */
  async stop(): Promise<void> {
    if (this.sweepTimer !== null) clearInterval(this.sweepTimer);
    if (this.gaugeTimer !== null) clearInterval(this.gaugeTimer);
    this.sweepTimer = null;
    this.gaugeTimer = null;
    this.shutdown.abort();
    await this.loop?.stop();
    this.loop = null;
    await this.sweeping;
    await this.pool.idle();
  }
}
