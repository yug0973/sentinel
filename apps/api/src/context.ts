/**
 * What the API is built from, and what each request carries.
 *
 * Every dependency is injected, so tests build the same app over real
 * Postgres and Redis with a controllable clock, and `main.ts` is the only
 * place that reads configuration or opens connections.
 */
import type { SecretBox } from "@sentinel/core";
import type { Database, Session, User } from "@sentinel/db";
import type { Logger, SentinelMetrics } from "@sentinel/observability";
import type { ProbeEnvironment } from "@sentinel/probe";
import type { NotifierMessage, ProbeJob, StreamProducer } from "@sentinel/queue";
import type { FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { Problem } from "./problems.js";
import type { RateLimiter } from "./rate-limit.js";
import type { WebApp } from "./web-app.js";

export interface ApiSettings {
  /** HMAC key for session token hashes. */
  readonly sessionSecret: string;
  /** Marks the session cookie `secure`. Off only for plain-http local development. */
  readonly secureCookies: boolean;
  /** Reverse proxies whose X-Forwarded-For is trusted for the client address. */
  readonly trustProxyHops: number;
  /** STATUS_BASE_URL: where public status pages are served (§10). */
  readonly statusBaseUrl: string;
}

export interface AppDeps {
  readonly database: Database;
  readonly redis: Redis;
  readonly box: SecretBox;
  readonly logger: Logger;
  readonly metrics: SentinelMetrics;
  readonly limiter: RateLimiter;
  readonly probeJobs: StreamProducer<ProbeJob>;
  readonly notifications: StreamProducer<NotifierMessage>;
  /** For "test this check now": the same SSRF guard as the worker (§4.3). */
  readonly probe: ProbeEnvironment;
  readonly settings: ApiSettings;
  /** The built dashboard, served on this origin; null when another server serves it (development). */
  readonly web: WebApp | null;
  readonly now: () => Date;
}

export interface Authenticated {
  readonly session: Session;
  readonly user: User;
}

declare module "fastify" {
  interface FastifyRequest {
    /** The signed-in user, resolved from the session cookie; null when anonymous. */
    auth: Authenticated | null;
  }
}

/** The signed-in user, or a 401. Every resource route starts here. */
export function requireAuth(request: FastifyRequest): Authenticated {
  if (request.auth === null) {
    throw new Problem("unauthenticated", "Sign in to use this endpoint.");
  }
  return request.auth;
}
