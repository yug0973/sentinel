/**
 * Development seed: one user, one project, three monitors. Idempotent.
 * Refuses to run against production.
 */
import { loadDatabaseConfig } from "@sentinel/config";
import { createDatabase } from "../client.js";
import { SEED_EMAIL, seed } from "../seed.js";

async function main(): Promise<void> {
  const config = loadDatabaseConfig();
  if (config.env === "production") {
    throw new Error("Refusing to seed: NODE_ENV=production.");
  }

  const database = createDatabase({ url: config.database.url, applicationName: "sentinel-seed" });
  try {
    const report = await seed(database.db);
    const lines = [
      `Seeded project ${report.projectId} for ${SEED_EMAIL}; ${report.monitorsCreated} monitor(s) created.`,
    ];
    if (report.generatedPassword !== null) {
      // Shown once on the developer's terminal and stored nowhere but as an Argon2id hash.
      lines.push(`Login password (shown once): ${report.generatedPassword}`);
    } else {
      lines.push("User already existed; password unchanged.");
    }
    process.stdout.write(`${lines.join("\n")}\n`);
  } finally {
    await database.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
