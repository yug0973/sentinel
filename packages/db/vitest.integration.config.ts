import { defineConfig } from "vitest/config";

// Resolve workspace packages to their TypeScript source. Vite replaces its
// defaults when conditions are set, so they are restated after ours.
const SOURCE_CONDITIONS = ["@sentinel/source", "module", "node", "development|production"];

/**
 * Integration tests run against a real Postgres 16 started by Testcontainers:
 * partitioning, SKIP LOCKED and constraint behaviour cannot be verified
 * against mocks (§2.3).
 */
export default defineConfig({
  resolve: { conditions: SOURCE_CONDITIONS },
  ssr: { resolve: { conditions: SOURCE_CONDITIONS, externalConditions: ["@sentinel/source"] } },
  test: {
    include: ["test/integration/**/*.test.ts"],
    environment: "node",
    globalSetup: ["test/integration/global-setup.ts"],
    hookTimeout: 120_000,
    testTimeout: 30_000,
  },
});
