import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const SOURCE_CONDITIONS = ["@sentinel/source", "module", "browser", "development|production"];

export default defineConfig({
  plugins: [react()],
  resolve: { conditions: SOURCE_CONDITIONS },
  test: {
    include: ["test/**/*.test.{ts,tsx}"],
    environment: "jsdom",
    setupFiles: ["test/setup.ts"],
  },
});
