import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    conditions: ["@sentinel/source"],
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
