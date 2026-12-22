/**
 * API process entrypoint. SIGTERM/SIGINT stop accepting connections, let
 * in-flight requests finish, then close Redis and Postgres.
 */
import { ConfigError, loadConfig } from "@sentinel/config";
import { createSecretBox } from "@sentinel/core";
import { createDatabase } from "@sentinel/db";
import { createLogger, createMetrics } from "@sentinel/observability";
import { createProbeEnvironment } from "@sentinel/probe";
import {
  NOTIFICATIONS,
  notifierMessageSchema,
  PROBE_JOBS,
  probeJobSchema,
  StreamProducer,
  connectRedis,
} from "@sentinel/queue";
import { buildApp } from "./app.js";
import { RateLimiter } from "./rate-limit.js";
import { loadWebApp } from "./web-app.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ service: "api", level: config.logLevel });
  const metrics = createMetrics({ service: "api" });

  const database = createDatabase({
    url: config.database.url,
    applicationName: "sentinel-api",
    maxConnections: config.database.poolSize ?? 10,
    onConnectionError: (error) => {
      logger.warn({ err: error }, "idle postgres connection lost; it will be replaced");
    },
  });
  const redis = connectRedis(config.redis.url);
  redis.on("error", (error) => {
    logger.warn({ err: error }, "redis connection error");
  });

  if (config.probe.allowCidrs.length > 0) {
    logger.warn(
      { allowCidrs: config.probe.allowCidrs },
      "PROBE_ALLOW_CIDRS exempts these ranges from SSRF protection for test checks",
    );
  }

  const secureCookies = config.urls.public.startsWith("https://");
  if (!secureCookies) {
    logger.warn("PUBLIC_BASE_URL is plain http; session cookies are not marked secure");
  }

  const web = config.web.distDir === null ? null : await loadWebApp(config.web.distDir);
  if (web !== null)
    logger.info(
      { distDir: config.web.distDir, files: web.paths.length + 1 },
      "serving the dashboard",
    );

  const app = await buildApp({
    database,
    redis,
    box: createSecretBox(config.encryption.key),
    logger,
    metrics,
    limiter: new RateLimiter(redis),
    probeJobs: new StreamProducer(redis, PROBE_JOBS.stream, probeJobSchema),
    notifications: new StreamProducer(redis, NOTIFICATIONS.stream, notifierMessageSchema),
    probe: createProbeEnvironment({ allowCidrs: config.probe.allowCidrs }),
    web,
    settings: {
      sessionSecret: config.session.secret,
      secureCookies,
      trustProxyHops: config.http.trustProxyHops,
      statusBaseUrl: config.urls.status,
    },
    now: () => new Date(),
  });
  await app.listen({ host: "0.0.0.0", port: config.port });
  logger.info({ port: config.port, trustProxyHops: config.http.trustProxyHops }, "api started");

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "api stopping");
    await app.close();
    await redis.quit();
    await database.close();
    logger.info("api stopped");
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
  process.stderr.write(`api failed to start: ${message}\n`);
  process.exit(1);
});
