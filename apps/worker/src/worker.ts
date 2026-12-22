/**
 * The probe worker: a consumer loop on `probe-jobs` (group `probe-workers`)
 * plus the reaper, with queue depth, pending and DLQ depth exported as gauges.
 * Safe at N ≥ 1: the consumer group hands each message to one consumer, and
 * a message abandoned by a dead worker is reclaimed after the visibility
 * timeout and absorbed by the idempotent result write if it ran twice.
 */
import type { Db } from "@sentinel/db";
import type { Logger, SentinelMetrics } from "@sentinel/observability";
import type { ProbeEnvironment } from "@sentinel/probe";
import {
  NOTIFICATIONS,
  PROBE_JOBS,
  StreamConsumer,
  StreamProducer,
  notificationEventSchema,
  probeJobSchema,
  startConsumerLoop,
  type ConsumerLoop,
  type ProbeJob,
  type StreamNames,
} from "@sentinel/queue";
import type { Redis } from "ioredis";
import { createProbeHandler } from "./handler.js";

export interface WorkerOptions {
  readonly db: Db;
  readonly redis: Redis;
  readonly environment: ProbeEnvironment;
  readonly metrics: SentinelMetrics;
  readonly logger: Logger;
  readonly consumerId: string;
  readonly concurrency: number;
  readonly visibilityTimeoutMs: number;
  readonly maxDeliveries: number;
  /** §3.7: 30 s. */
  readonly reapIntervalMs?: number;
  /** How often queue gauges are refreshed. */
  readonly gaugeIntervalMs?: number;
  readonly blockMs?: number;
  /** Overridable for tests; production uses the spec's stream names. */
  readonly names?: StreamNames;
  /** Overridable for tests; production publishes to `notifications`. */
  readonly notificationStream?: string;
}

export class Worker {
  readonly consumer: StreamConsumer<ProbeJob>;
  private readonly options: WorkerOptions;
  private readonly shutdown = new AbortController();
  private loop: ConsumerLoop | null = null;
  private gaugeTimer: NodeJS.Timeout | null = null;

  constructor(options: WorkerOptions) {
    this.options = options;
    this.consumer = new StreamConsumer({
      redis: options.redis,
      names: options.names ?? PROBE_JOBS,
      consumerId: options.consumerId,
      schema: probeJobSchema,
      visibilityTimeoutMs: options.visibilityTimeoutMs,
      maxDeliveries: options.maxDeliveries,
      ...(options.blockMs === undefined ? {} : { blockMs: options.blockMs }),
    });
  }

  async start(): Promise<void> {
    if (this.loop !== null) throw new Error("worker already started");
    const { logger } = this.options;
    await this.consumer.ensureGroup();

    this.loop = startConsumerLoop({
      consumer: this.consumer,
      concurrency: this.options.concurrency,
      ...(this.options.reapIntervalMs === undefined
        ? {}
        : { reapIntervalMs: this.options.reapIntervalMs }),
      handler: createProbeHandler({
        db: this.options.db,
        environment: this.options.environment,
        metrics: this.options.metrics,
        logger,
        notifications: new StreamProducer(
          this.options.redis,
          this.options.notificationStream ?? NOTIFICATIONS.stream,
          notificationEventSchema,
        ),
        signal: this.shutdown.signal,
      }),
      onHandlerError: (error, id) => {
        logger.warn({ err: error, messageId: id }, "probe job left pending for redelivery");
      },
      onLoopError: (error, phase) => {
        logger.error({ err: error, phase }, "consumer loop error; backing off");
      },
      onReaped: (count) => {
        if (count > 0) logger.warn({ count }, "reclaimed probe jobs abandoned by another worker");
      },
    });

    await this.refreshGauges();
    this.gaugeTimer = setInterval(() => {
      this.refreshGauges().catch((error: unknown) => {
        logger.warn({ err: error }, "queue gauge refresh failed");
      });
    }, this.options.gaugeIntervalMs ?? 15_000);
    this.gaugeTimer.unref();
  }

  /** XLEN, XPENDING and DLQ depth into the §11.3 gauges. */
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
   * Stops reading, aborts in-flight probes (their jobs stay pending and are
   * retried elsewhere) and waits for every handler to settle.
   */
  async stop(): Promise<void> {
    if (this.gaugeTimer !== null) clearInterval(this.gaugeTimer);
    this.gaugeTimer = null;
    this.shutdown.abort();
    await this.loop?.stop();
    this.loop = null;
  }

  /** Runs a reaper pass now. */
  reapNow(): Promise<number> {
    if (this.loop === null) throw new Error("worker not started");
    return this.loop.reapNow();
  }
}
