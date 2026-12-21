/**
 * Notifier process entrypoint. SIGTERM/SIGINT stop reading and sweeping,
 * release in-flight retries for another notifier, then close.
 */
import { ConfigError, loadNotifierConfig } from "@sentinel/config";
import { createSecretBox } from "@sentinel/core";
import { createDatabase } from "@sentinel/db";
import { createLogger, createMetrics, createOpsServer } from "@sentinel/observability";
import { createProbeEnvironment } from "@sentinel/probe";
import { defaultConsumerId } from "@sentinel/queue";
import { Redis } from "ioredis";
import { createSender, Notifier } from "./notifier.js";

async function main(): Promise<void> {
  const config = loadNotifierConfig();
  const logger = createLogger({ service: "notifier", level: config.logLevel });
  const metrics = createMetrics({ service: "notifier" });

  if (config.probe.allowCidrs.length > 0) {
    logger.warn(
      { allowCidrs: config.probe.allowCidrs },
      "SSRF guard relaxed for webhook URLs in these ranges (development only)",
    );
  }
  const { resendApiKey, from } = config.email;
  const email = resendApiKey !== null && from !== null ? { apiKey: resendApiKey, from } : null;
  if (email === null) logger.warn("email is not configured; email channels will fail visibly");

  const database = createDatabase({
    onConnectionError: (error) => {
      logger.warn({ err: error }, "idle postgres connection lost; it will be replaced");
    },
    url: config.database.url,
    applicationName: "sentinel-notifier",
    maxConnections: Math.min(config.notifier.concurrency, 20),
  });
  const redis = new Redis(config.redis.url, { maxRetriesPerRequest: 3 });
  redis.on("error", (error) => {
    logger.warn({ err: error }, "redis connection error");
  });

  const consumerId = defaultConsumerId();
  const notifier = new Notifier({
    db: database.db,
    redis,
    box: createSecretBox(config.encryption.key),
    sender: createSender({
      environment: createProbeEnvironment({ allowCidrs: config.probe.allowCidrs }),
      email,
    }),
    metrics,
    logger,
    consumerId,
    publicBaseUrl: config.urls.public,
    concurrency: config.notifier.concurrency,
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

  await notifier.start();
  const port = await ops.listen(config.port);
  logger.info({ port, consumerId, concurrency: config.notifier.concurrency }, "notifier started");

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "notifier stopping");
    await notifier.stop();
    await ops.close();
    await redis.quit();
    await database.close();
    logger.info("notifier stopped");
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
  process.stderr.write(`notifier failed to start: ${message}\n`);
  process.exit(1);
});
