/**
 * A real Worker in its own OS process, for the crash-safe redelivery test
 * (§11.4 test 2). The parent kills it with SIGKILL while a probe is in flight,
 * so it never gets to XACK — exactly what a crashed worker looks like.
 *
 * Settings arrive as one JSON argument rather than through the environment,
 * so this fixture needs no config loading.
 */
import { createDatabase } from "@sentinel/db";
import { createLogger, createMetrics } from "@sentinel/observability";
import { createProbeEnvironment } from "@sentinel/probe";
import type { StreamNames } from "@sentinel/queue";
import { Redis } from "ioredis";
import { Worker } from "../../src/worker.js";

interface Settings {
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly names: StreamNames;
  readonly consumerId: string;
}

const settings = JSON.parse(process.argv[2] ?? "{}") as Settings;
const database = createDatabase({ url: settings.databaseUrl, maxConnections: 2 });
const redis = new Redis(settings.redisUrl);

const worker = new Worker({
  db: database.db,
  redis,
  environment: createProbeEnvironment({ allowCidrs: ["127.0.0.1/32"] }),
  metrics: createMetrics({ service: "worker", collectDefaults: false }),
  logger: createLogger({ service: "worker", level: "silent" }),
  consumerId: settings.consumerId,
  concurrency: 1,
  visibilityTimeoutMs: 60_000,
  maxDeliveries: 5,
  blockMs: 200,
  names: settings.names,
});

await worker.start();
process.stdout.write("ready\n");
