import { defineConfig } from "vitest/config";

// Resolve workspace packages to their TypeScript source. Vite replaces its
// defaults when conditions are set, so they are restated after ours.
const SOURCE_CONDITIONS = ["@sentinel/source", "module", "node", "development|production"];

export default defineConfig({
  resolve: { conditions: SOURCE_CONDITIONS },
  ssr: { resolve: { conditions: SOURCE_CONDITIONS, externalConditions: ["@sentinel/source"] } },
  test: {
    include: ["test/unit/**/*.test.ts"],
    environment: "node",
  },
});
