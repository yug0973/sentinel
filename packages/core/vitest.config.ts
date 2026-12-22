import { defineConfig } from "vitest/config";

// Resolve workspace packages to their TypeScript source. Vite replaces its
// defaults when conditions are set, so they are restated after ours.
const SOURCE_CONDITIONS = ["@sentinel/source", "module", "node", "development|production"];

export default defineConfig({
  resolve: { conditions: SOURCE_CONDITIONS },
  ssr: { resolve: { conditions: SOURCE_CONDITIONS, externalConditions: ["@sentinel/source"] } },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // §11.4: the domain layer is held to 100% of branches.
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/index.ts"],
      thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
    },
  },
});
