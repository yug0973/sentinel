import { defineConfig } from "vitest/config";

// Resolve workspace packages to their TypeScript source. Vite replaces its
// defaults when conditions are set, so they are restated after ours.
const SOURCE_CONDITIONS = ["@sentinel/source", "module", "node", "development|production"];

/** The scheduler's guarantees are tested against real Postgres 16 and Redis 7 (§11.4). */
export default defineConfig({
  resolve: { conditions: SOURCE_CONDITIONS },
  ssr: { resolve: { conditions: SOURCE_CONDITIONS, externalConditions: ["@sentinel/source"] } },
  test: {
    include: ["test/integration/**/*.test.ts"],
    environment: "node",
    globalSetup: [
      "../../packages/db/test/support/postgres-setup.ts",
      "../../packages/queue/test/support/redis-setup.ts",
    ],
    hookTimeout: 120_000,
    testTimeout: 120_000,
    // The architecture tests share one database and stream per file.
    fileParallelism: false,
  },
});
