/**
 * The real API over real Postgres and Redis, for route tests. Each test gets
 * fresh streams and rate-limit keys and a clock it can move, so limits,
 * session expiry and cursors are tested without waiting.
 */
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { createSecretBox, type SecretBox } from "@sentinel/core";
import { createTestDatabase, type TestDatabase } from "@sentinel/db/testing";
import { createLogger, createMetrics, type SentinelMetrics } from "@sentinel/observability";
import { createProbeEnvironment } from "@sentinel/probe";
import {
  notifierMessageSchema,
  probeJobSchema,
  StreamProducer,
  type StreamNames,
} from "@sentinel/queue";
import { uniqueStreamNames } from "@sentinel/queue/testing";
import type { LightMyRequestResponse } from "fastify";
import { Redis } from "ioredis";
import { inject } from "vitest";
import { buildApp, RateLimiter, SESSION_COOKIE, type App } from "../../src/app.js";
import type { WebApp } from "../../src/web-app.js";

export const PASSWORD = "correct horse battery";

export interface Harness {
  readonly app: App;
  readonly database: TestDatabase;
  readonly redis: Redis;
  readonly box: SecretBox;
  readonly metrics: SentinelMetrics;
  readonly streams: { readonly probeJobs: StreamNames; readonly notifications: StreamNames };
  readonly clock: { now: Date; advance(ms: number): void };
  close(): Promise<void>;
}

export interface HarnessOptions {
  /** Defaults to the shared test Redis; pass another client to simulate an outage. */
  readonly redis?: Redis;
  readonly trustProxyHops?: number;
  /** SSRF exemptions for test checks; loopback by default, for the in-process probe target. */
  readonly probeAllowCidrs?: readonly string[];
  /** The dashboard build to serve; none by default. */
  readonly web?: WebApp;
}

export async function startHarness(
  database: TestDatabase,
  options: HarnessOptions = {},
): Promise<Harness> {
  const redis = options.redis ?? new Redis(inject("redisUrl"), { maxRetriesPerRequest: 1 });
  const box = createSecretBox(randomBytes(32));
  const metrics = createMetrics({ service: "api", collectDefaults: false });
  const streams = {
    probeJobs: uniqueStreamNames("probe-jobs"),
    notifications: uniqueStreamNames("notifications"),
  };
  const clock = {
    now: new Date(),
    advance(ms: number) {
      clock.now = new Date(clock.now.getTime() + ms);
    },
  };
  const limiter = new RateLimiter(redis, {
    prefix: `ratelimit-test-${randomUUID()}`,
    now: () => clock.now.getTime(),
  });
  const app = await buildApp({
    database,
    redis,
    box,
    logger: createLogger({ service: "api", level: "silent" }),
    metrics,
    limiter,
    probeJobs: new StreamProducer(redis, streams.probeJobs.stream, probeJobSchema),
    notifications: new StreamProducer(redis, streams.notifications.stream, notifierMessageSchema),
    probe: createProbeEnvironment({ allowCidrs: options.probeAllowCidrs ?? ["127.0.0.0/8"] }),
    settings: {
      sessionSecret: "s".repeat(48),
      secureCookies: true,
      trustProxyHops: options.trustProxyHops ?? 0,
      statusBaseUrl: "https://status.example.test/s",
    },
    web: options.web ?? null,
    now: () => clock.now,
  });
  return {
    app,
    database,
    redis,
    box,
    metrics,
    streams,
    clock,
    async close() {
      await app.close();
      if (options.redis === undefined) await redis.quit();
    },
  };
}

export async function openDatabase(): Promise<TestDatabase> {
  return createTestDatabase();
}

/** The session cookie a response set, as a Cookie header value. */
export function sessionCookieOf(response: LightMyRequestResponse): string {
  const cookie = response.cookies.find((entry) => entry.name === SESSION_COOKIE);
  if (cookie === undefined || cookie.value === "") throw new Error("no session cookie set");
  return `${SESSION_COOKIE}=${cookie.value}`;
}

/** Registers an account and returns its session cookie. */
export async function signUp(app: App, email = `user-${randomUUID()}@example.com`) {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/auth/register",
    // A distinct address per account keeps the 10-per-hour register limit out of the way.
    remoteAddress: `10.${String(randomInt(256))}.${String(randomInt(256))}.${String(randomInt(1, 255))}`,
    payload: { email, password: PASSWORD },
  });
  if (response.statusCode !== 201) {
    throw new Error(`register failed: ${String(response.statusCode)} ${response.body}`);
  }
  const body: unknown = response.json();
  const user = (body as { user: { id: string; email: string } }).user;
  return { cookie: sessionCookieOf(response), user };
}

/** An authenticated JSON client for one session. */
export function clientFor(app: App, cookie: string) {
  async function call(method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) {
    return app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { cookie },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  }
  return {
    get: (url: string) => call("GET", url),
    post: (url: string, payload?: unknown) => call("POST", url, payload),
    patch: (url: string, payload: unknown) => call("PATCH", url, payload),
    delete: (url: string) => call("DELETE", url),
  };
}

export type Client = ReturnType<typeof clientFor>;
