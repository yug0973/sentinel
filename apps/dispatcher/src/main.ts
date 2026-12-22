/**
 * Dispatcher process entrypoint. A bad environment crashes before any work
 * starts; SIGTERM/SIGINT finish the current tick, then close connections.
 */
import { ConfigError, loadPipelineConfig } from "@sentinel/config";
import { createDatabase } from "@sentinel/db";
import { createLogger, createMetrics, createOpsServer } from "@sentinel/observability";
import {
  NOTIFICATIONS,
  PROBE_JOBS,
  StreamProducer,
  notificationEventSchema,
  probeJobSchema,
} from "@sentinel/queue";
import { Redis } from "ioredis";
import { Dispatcher } from "./dispatcher.js";

async function main(): Promise<void> {
  const config = loadPipelineConfig();
  const logger = createLogger({ service: "dispatcher", level: config.logLevel });
  const metrics = createMetrics({ service: "dispatcher" });

  const database = createDatabase({
    onConnectionError: (error) => {
      logger.warn({ err: error }, "idle postgres connection lost; it will be replaced");
    },
    url: config.database.url,
    applicationName: "sentinel-dispatcher",
    maxConnections: 5,
  });
  const redis = new Redis(config.redis.url, { maxRetriesPerRequest: 3 });
  redis.on("error", (error) => {
    logger.warn({ err: error }, "redis connection error");
  });

  const dispatcher = new Dispatcher({
    db: database.db,
    producer: new StreamProducer(redis, PROBE_JOBS.stream, probeJobSchema),
    notifications: new StreamProducer(redis, NOTIFICATIONS.stream, notificationEventSchema),
    metrics,
    logger,
    batchSize: config.dispatcher.batchSize,
    tickMs: config.dispatcher.tickMs,
  });

  const ops = createOpsServer({
    registry: metrics.registry,
    readiness: [
      { name: "postgres", check: () => database.pool.query("SELECT 1") },
      { name: "redis", check: () => redis.ping() },
    ],
  });

  await dispatcher.start();
  const port = await ops.listen(config.port);
  logger.info(
    { port, batchSize: config.dispatcher.batchSize, tickMs: config.dispatcher.tickMs },
    "dispatcher started",
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "dispatcher stopping");
    await dispatcher.stop();
    await ops.close();
    await redis.quit();
    await database.close();
    logger.info("dispatcher stopped");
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
  // The logger may not exist yet (bad config); stderr is the only safe sink.
  const message = error instanceof ConfigError ? error.message : String(error);
  process.stderr.write(`dispatcher failed to start: ${message}\n`);
  process.exit(1);
});
