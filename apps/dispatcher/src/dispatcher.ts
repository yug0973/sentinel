/**
 * The dispatcher tick loop (§3.6).
 *
 *   every tickMs:
 *     resume expired pauses
 *     BEGIN
 *       claimed = claim up to batchSize due runs (FOR UPDATE SKIP LOCKED)
 *       XADD one probe job per run and region
 *     COMMIT
 *     record dispatch lag and batch size
 *     full batch → go again at once (a backlog is draining)
 *
 * Enqueue happens inside the claim transaction. If XADD fails the claim rolls
 * back and the run is retried next tick; if COMMIT fails after XADD, the next
 * claim re-emits the same deterministic runId and the idempotent result write
 * absorbs it. The reverse order (commit, then XADD) could lose a run on a
 * crash between the two, which no later step would notice.
 *
 * Safe at N ≥ 1 instances with no coordination beyond SKIP LOCKED.
 */
import { dispatch, incidents, partitions, rollups, type ClaimedRun, type Db } from "@sentinel/db";
import type { Logger, SentinelMetrics } from "@sentinel/observability";
import {
  runIdFor,
  toNotificationEvent,
  type NotificationEvent,
  type ProbeJob,
  type StreamProducer,
} from "@sentinel/queue";

/**
 * Outbox events younger than this are left to the worker that wrote them,
 * which publishes right after its commit; older ones were orphaned by a crash
 * or a failed publish.
 */
export const OUTBOX_RELAY_AGE_MS = 30_000;
const OUTBOX_RELAY_BATCH = 500;

export interface DispatcherOptions {
  readonly db: Db;
  readonly producer: StreamProducer<ProbeJob>;
  /** Where the outbox relay republishes orphaned incident events. */
  readonly notifications: StreamProducer<NotificationEvent>;
  readonly metrics: SentinelMetrics;
  readonly logger: Logger;
  readonly batchSize: number;
  readonly tickMs: number;
  /** How often check_results partitions are created ahead. */
  readonly partitionMaintenanceMs?: number;
  /** How often to look for due rollup tasks (§7.3); the tasks run hourly and daily. */
  readonly rollupCheckMs?: number;
}

export interface TickReport {
  /** Runs claimed from the database. */
  readonly claimed: number;
  /** Jobs enqueued (one per run and region). */
  readonly enqueued: number;
  /** Runs whose backlog was abandoned by the catch-up clamp. */
  readonly clamped: number;
  /** Monitors whose pause ended this tick. */
  readonly resumed: number;
  /** Orphaned incident events republished by the outbox relay. */
  readonly relayed: number;
}

export function jobsFor(run: ClaimedRun): ProbeJob[] {
  return run.regions.map((region) => ({
    runId: runIdFor(run.monitorId, run.scheduledFor),
    monitorId: run.monitorId,
    scheduledFor: run.scheduledFor.toISOString(),
    region,
    dispatchedAt: run.claimedAt.toISOString(),
    monitor: run.monitor,
  }));
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export class Dispatcher {
  private readonly options: DispatcherOptions;
  private readonly partitionMaintenanceMs: number;
  private readonly rollupCheckMs: number;
  private lastRollupCheck = Number.NEGATIVE_INFINITY;
  /** The rollup running beside the dispatch loop, if any. */
  private rollupRun: Promise<void> | null = null;
  private controller: AbortController | null = null;
  private loop: Promise<void> | null = null;
  private lastMaintenance = Number.NEGATIVE_INFINITY;

  constructor(options: DispatcherOptions) {
    if (!Number.isInteger(options.batchSize) || options.batchSize < 1) {
      throw new RangeError("batchSize must be a positive integer");
    }
    this.options = options;
    this.partitionMaintenanceMs = options.partitionMaintenanceMs ?? 3_600_000;
    this.rollupCheckMs = options.rollupCheckMs ?? 60_000;
  }

  /** One tick: resume pauses, claim and enqueue one batch, record metrics. */
  async tick(): Promise<TickReport> {
    const { db, producer, metrics, batchSize } = this.options;
    const resumed = await dispatch.resumeExpiredPauses(db);

    const runs = await db.transaction(async (tx) => {
      const claimed = await dispatch.claimDueRuns(tx, batchSize);
      if (claimed.length > 0) await producer.addMany(claimed.flatMap(jobsFor));
      return claimed;
    });

    for (const run of runs) {
      metrics.dispatchLag.observe((run.claimedAt.getTime() - run.dueAt.getTime()) / 1000);
    }
    metrics.dispatchBatchSize.observe(runs.length);

    const relayed = await this.relayOutbox();
    const report: TickReport = {
      claimed: runs.length,
      enqueued: runs.reduce((sum, run) => sum + run.regions.length, 0),
      clamped: runs.filter((run) => run.clamped).length,
      resumed: resumed.length,
      relayed,
    };
    if (report.clamped > 0) {
      this.options.logger.warn(
        { clamped: report.clamped },
        "catch-up clamp abandoned stale backlog; monitors resume from now",
      );
    }
    if (report.relayed > 0) {
      this.options.logger.warn({ relayed }, "republished incident events orphaned in the outbox");
    }
    if (report.resumed > 0) {
      this.options.logger.info({ monitorIds: resumed }, "resumed monitors whose pause expired");
    }
    return report;
  }

  /**
   * Publishes outbox events that their worker never published (it crashed
   * after commit, or Redis was briefly unavailable). Claimed with SKIP LOCKED
   * and published before commit, like dispatch itself: a commit failure only
   * repeats an event, which the notifier deduplicates.
   */
  async relayOutbox(): Promise<number> {
    const { db, notifications } = this.options;
    return db.transaction(async (tx) => {
      const stale = await incidents.claimStaleEvents(tx, OUTBOX_RELAY_AGE_MS, OUTBOX_RELAY_BATCH);
      if (stale.length === 0) return 0;
      await notifications.addMany(stale.map(toNotificationEvent));
      await incidents.markEventsPublished(
        tx,
        stale.map((event) => event.id),
      );
      return stale.length;
    });
  }

  /** Keeps the coming week's partitions present (§7.3); the daily rollup drops expired ones. */
  async maintainPartitions(now: Date = new Date()): Promise<void> {
    const report = await partitions.maintainCheckResultPartitions(this.options.db, now);
    this.lastMaintenance = now.getTime();
    if (report.created.length > 0) {
      this.options.logger.info(report, "check_results partitions maintained");
    }
  }

  /**
   * Runs whichever rollup tasks are due (§7.3). Any number of dispatchers may
   * call this; each task runs in exactly one of them. Failures are logged and
   * the task retries later; they never reach the dispatch loop.
   */
  async runRollups(now: Date = new Date()): Promise<void> {
    const { db, logger } = this.options;
    const hourly = await rollups.runHourlyRollup(db, now);
    if (hourly.kind === "failed") {
      logger.error(
        { err: hourly.error, task: rollups.HOURLY_ROLLUP_TASK },
        "rollup failed; retrying later",
      );
    } else if (hourly.kind === "ran") {
      logger.info({ task: rollups.HOURLY_ROLLUP_TASK, ...hourly.report }, "rollup ran");
    }
    const daily = await rollups.runDailyRollup(db, now);
    if (daily.kind === "failed") {
      logger.error(
        { err: daily.error, task: rollups.DAILY_ROLLUP_TASK },
        "rollup failed; retrying later",
      );
    } else if (daily.kind === "ran") {
      logger.info({ task: rollups.DAILY_ROLLUP_TASK, ...daily.report }, "rollup ran");
    }
  }

  /** Starts rollups beside the loop, unless one is still running: a catch-up never delays dispatch. */
  private startRollups(now: Date): void {
    if (this.rollupRun !== null) return;
    this.lastRollupCheck = now.getTime();
    this.rollupRun = this.runRollups(now)
      .catch((error: unknown) => {
        this.options.logger.error({ err: error }, "rollup check failed; retrying later");
      })
      .finally(() => {
        this.rollupRun = null;
      });
  }

  /** Starts the loop. Resolves once the first partition maintenance has run. */
  async start(): Promise<void> {
    if (this.loop !== null) throw new Error("dispatcher already started");
    await this.maintainPartitions();
    const controller = new AbortController();
    this.controller = controller;
    this.loop = this.run(controller.signal);
  }

  /** Stops after the current tick; a tick's transaction always completes or rolls back. */
  async stop(): Promise<void> {
    this.controller?.abort();
    await this.loop;
    await this.rollupRun;
    this.loop = null;
    this.controller = null;
  }

  private async run(signal: AbortSignal): Promise<void> {
    const { logger, tickMs, batchSize } = this.options;
    const stopped = (): boolean => signal.aborted;
    while (!stopped()) {
      const started = Date.now();
      let drainAgain = false;
      try {
        if (started - this.lastMaintenance >= this.partitionMaintenanceMs) {
          await this.maintainPartitions(new Date(started));
        }
        if (started - this.lastRollupCheck >= this.rollupCheckMs) {
          this.startRollups(new Date(started));
        }
        const report = await this.tick();
        drainAgain = report.claimed === batchSize;
        if (report.claimed > 0) logger.debug(report, "dispatched");
      } catch (error) {
        logger.error({ err: error }, "dispatch tick failed; retrying next tick");
      }
      if (drainAgain) continue;
      await sleep(Math.max(0, tickMs - (Date.now() - started)), signal);
    }
  }
}
