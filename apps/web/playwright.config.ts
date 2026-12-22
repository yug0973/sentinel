/**
 * End-to-end tests against the real stack: the API, dispatcher and worker
 * run from source against the docker compose services (Postgres, Redis, the
 * probe target), and the dashboard is served by Vite's preview of the build.
 *
 *   docker compose up -d --wait
 *   pnpm --filter @sentinel/web build
 *   pnpm --filter @sentinel/web test:e2e --project=chrome     # installed Chrome
 *   pnpm --filter @sentinel/web test:e2e --project=chromium   # Playwright's browser (CI)
 *
 * Servers already listening are reused, so a running dev stack works too.
 */
import { randomBytes } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";

const API_PORT = 3000;
const DISPATCHER_PORT = 3101;
const WORKER_PORT = 3102;
const WEB_PORT = 4173;

/**
 * The compose stack's development settings. The secrets are generated per
 * run: nothing outlives the test, and nothing secret is committed.
 */
const STACK_ENV = {
  NODE_ENV: "development",
  LOG_LEVEL: "warn",
  DATABASE_URL: "postgres://sentinel:sentinel@localhost:5432/sentinel",
  REDIS_URL: "redis://localhost:6379",
  SESSION_SECRET: randomBytes(32).toString("hex"),
  ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  PUBLIC_BASE_URL: `http://localhost:${String(WEB_PORT)}`,
  STATUS_BASE_URL: `http://localhost:${String(API_PORT)}/s`,
  TRUST_PROXY_HOPS: "0",
  // The probe target listens on loopback, which SSRF protection blocks otherwise.
  PROBE_ALLOW_CIDRS: "127.0.0.0/8",
  DISPATCH_BATCH_SIZE: "200",
  DISPATCH_TICK_MS: "1000",
  WORKER_CONCURRENCY: "10",
  NOTIFIER_CONCURRENCY: "5",
  VISIBILITY_TIMEOUT_MS: "90000",
  MAX_DELIVERY_ATTEMPTS: "5",
};

const service = (name: string, port: number, command: string) => ({
  name,
  command,
  cwd: "../..",
  url: `http://localhost:${String(port)}/health`,
  env: { ...STACK_ENV, PORT: String(port) },
  reuseExistingServer: true,
  timeout: 120_000,
  stdout: "ignore" as const,
  stderr: "pipe" as const,
});

export default defineConfig({
  testDir: "e2e",
  // Monitors are checked every 30 s at the fastest, so the critical path takes minutes.
  timeout: 8 * 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  outputDir: "test-results",
  use: {
    baseURL: `http://localhost:${String(WEB_PORT)}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    colorScheme: "dark",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "chrome", use: { ...devices["Desktop Chrome"], channel: "chrome" } },
  ],
  webServer: [
    service(
      "api",
      API_PORT,
      "pnpm --filter @sentinel/db migrate && pnpm --filter @sentinel/api dev",
    ),
    service("dispatcher", DISPATCHER_PORT, "pnpm --filter @sentinel/dispatcher dev"),
    service("worker", WORKER_PORT, "pnpm --filter @sentinel/worker dev"),
    {
      name: "web",
      command: `pnpm --filter @sentinel/web preview --port ${String(WEB_PORT)}`,
      cwd: "../..",
      url: `http://localhost:${String(WEB_PORT)}`,
      reuseExistingServer: true,
      timeout: 60_000,
    },
  ],
});
