/**
 * Worker process entrypoint. SIGTERM/SIGINT stop reading, abort in-flight
 * probes (their jobs are retried by another worker's reaper), then close.
 */
import { ConfigError, loadPipelineConfig } from "@sentinel/config";
import { createDatabase } from "@sentinel/db";
import { createLogger, createMetrics, createOpsServer } from "@sentinel/observability";
import { createProbeEnvironment } from "@sentinel/probe";
import { defaultConsumerId } from "@sentinel/queue";
import { Redis } from "ioredis";
import { Worker } from "./worker.js";

async function main(): Promise<void> {
  const config = loadPipelineConfig();
  const logger = createLogger({ service: "worker", level: config.logLevel });
  const metrics = createMetrics({ service: "worker" });

  if (config.probe.allowCidrs.length > 0) {
    logger.warn(
      { allowCidrs: config.probe.allowCidrs },
      "SSRF guard relaxed for these ranges (development only)",
    );
  }

  const database = createDatabase({
    onConnectionError: (error) => {
      logger.warn({ err: error }, "idle postgres connection lost; it will be replaced");
    },
    url: config.database.url,
    applicationName: "sentinel-worker",
    // One connection per concurrent result write, capped to protect Postgres.
    maxConnections: Math.min(config.worker.concurrency, 20),
  });
  const redis = new Redis(config.redis.url, { maxRetriesPerRequest: 3 });
  redis.on("error", (error) => {
    logger.warn({ err: error }, "redis connection error");
  });

  const consumerId = defaultConsumerId();
  const worker = new Worker({
    db: database.db,
    redis,
    environment: createProbeEnvironment({ allowCidrs: config.probe.allowCidrs }),
    metrics,
    logger,
    consumerId,
    concurrency: config.worker.concurrency,
    visibilityTimeoutMs: config.queue.visibilityTimeoutMs,
    maxDeliveries: config.queue.maxDeliveryAttempts,
  });

  const ops = createOpsServer({
    registry: metrics.registry,
    readiness: [
      { name: "postgres", check: () => database.pool.query("SELECT 1") },
      { name: "redis", check: () => redis.ping() },
    ],
  });

  await worker.start();
  const port = await ops.listen(config.port);
  logger.info({ port, consumerId, concurrency: config.worker.concurrency }, "worker started");

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "worker stopping");
    await worker.stop();
    await ops.close();
    await redis.quit();
    await database.close();
    logger.info("worker stopped");
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      shutdown(signal).then(
        () => process.exit(0),
        (error: unknown) => {
          logger.error({ err: error }, "unclean shutdown");
          process.exit(1);
        },
      );
    });
  }
}

main().catch((error: unknown) => {
  const message = error instanceof ConfigError ? error.message : String(error);
  process.stderr.write(`worker failed to start: ${message}\n`);
  process.exit(1);
});
