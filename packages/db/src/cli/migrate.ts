/**
 * Release command (§11.5): applies pending migrations, then makes sure the
 * coming week of check_results partitions exists. Exits non-zero on any
 * failure so the deploy halts before new machines take traffic.
 */
import { loadDatabaseConfig } from "@sentinel/config";
import { createLogger } from "@sentinel/observability";
import { createDatabase } from "../client.js";
import { migrate, readMigrations } from "../migrate.js";
import { maintainCheckResultPartitions } from "../repositories/partitions.js";

async function main(): Promise<void> {
  const config = loadDatabaseConfig();
  const logger = createLogger({ service: "migrate", level: config.logLevel });
  const database = createDatabase({
    url: config.database.url,
    maxConnections: 2,
    applicationName: "sentinel-migrate",
    statementTimeoutMs: 0,
  });

  try {
    const files = await readMigrations();
    const report = await migrate(database.pool, files, (name) => {
      logger.info({ migration: name }, "migration applied");
    });
    const partitions = await maintainCheckResultPartitions(database.db);
    logger.info(
      {
        applied: report.applied.length,
        alreadyApplied: report.alreadyApplied.length,
        partitionsCreated: partitions.created,
        partitionsDropped: partitions.dropped,
      },
      "database is up to date",
    );
  } finally {
    await database.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
