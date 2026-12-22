/**
 * Sliding-window rate limits in Redis (§2.3, §8.1, §8.4).
 *
 * Each key is a sorted set of request timestamps. One Lua script trims the
 * entries older than the window, counts what is left and, if under the
 * limit, records this request, so the check and the increment are atomic
 * across every API instance. A sliding window has no boundary burst: a fixed
 * window lets 2x the limit through around each reset.
 *
 * Limits in force:
 *   authenticated routes   100 / minute per session        (§8.4)
 *   unauthenticated routes 300 / minute per IP             (§8.4)
 *   POST /auth/login       5 / 15 minutes per IP AND per email (§8.1)
 *   POST /auth/register    10 / hour per IP
 *   POST /auth/password    5 / 15 minutes per user
 *   check-now              6 / minute per monitor
 *   channel test           5 / minute per channel
 */
import { randomUUID } from "node:crypto";
import type { FastifyReply } from "fastify";
import type { Redis } from "ioredis";
import type { AppDeps } from "./context.js";
import { Problem } from "./problems.js";

export interface RateLimitRule {
  /** Namespace, e.g. "login-ip". */
  readonly name: string;
  readonly limit: number;
  readonly windowMs: number;
}

export const RATE_LIMITS = {
  session: { name: "session", limit: 100, windowMs: 60_000 },
  ip: { name: "ip", limit: 300, windowMs: 60_000 },
  loginIp: { name: "login-ip", limit: 5, windowMs: 15 * 60_000 },
  loginEmail: { name: "login-email", limit: 5, windowMs: 15 * 60_000 },
  register: { name: "register-ip", limit: 10, windowMs: 60 * 60_000 },
  passwordChange: { name: "password-change", limit: 5, windowMs: 15 * 60_000 },
  checkNow: { name: "check-now", limit: 6, windowMs: 60_000 },
  probeTest: { name: "probe-test", limit: 10, windowMs: 60_000 },
  channelTest: { name: "channel-test", limit: 5, windowMs: 60_000 },
} as const satisfies Record<string, RateLimitRule>;

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  /** Milliseconds until a slot frees up; 0 when allowed. */
  readonly retryAfterMs: number;
}

/**
 * KEYS[1] the window's sorted set; ARGV: now (ms), window (ms), limit, member.
 * Returns { allowed (0|1), count after this request, oldest score in window }.
 */
const SLIDING_WINDOW = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local count = redis.call('ZCARD', key)
local allowed = 0
if count < limit then
  redis.call('ZADD', key, now, ARGV[4])
  count = count + 1
  allowed = 1
end
redis.call('PEXPIRE', key, window)
local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')[2]
return { allowed, count, oldest or now }
`;

function isTriple(value: unknown): value is [number, number, number | string] {
  return Array.isArray(value) && value.length === 3;
}

export class RateLimiter {
  private readonly redis: Redis;
  private readonly prefix: string;
  private readonly now: () => number;

  constructor(
    redis: Redis,
    options: { readonly prefix?: string; readonly now?: () => number } = {},
  ) {
    this.redis = redis;
    this.prefix = options.prefix ?? "ratelimit";
    this.now = options.now ?? Date.now;
  }

  /** Counts one request against `rule` for `subject` and says whether it may proceed. */
  async consume(rule: RateLimitRule, subject: string): Promise<RateLimitDecision> {
    const now = this.now();
    const reply = await this.redis.eval(
      SLIDING_WINDOW,
      1,
      `${this.prefix}:${rule.name}:${subject}`,
      String(now),
      String(rule.windowMs),
      String(rule.limit),
      `${String(now)}:${randomUUID()}`,
    );
    if (!isTriple(reply)) throw new Error("rate limit script returned an unexpected reply");
    const [allowed, count, oldest] = reply;
    return {
      allowed: allowed === 1,
      limit: rule.limit,
      remaining: Math.max(0, rule.limit - count),
      retryAfterMs: allowed === 1 ? 0 : Math.max(1, Number(oldest) + rule.windowMs - now),
    };
  }
}

/**
 * Counts a request against `rule` and throws a 429 problem with Retry-After
 * when the window is full. The RateLimit-* headers describe the most
 * restrictive limit the request was counted against, as a client needs.
 */
export async function enforceRateLimit(
  deps: Pick<AppDeps, "limiter" | "metrics">,
  reply: FastifyReply,
  rule: RateLimitRule,
  subject: string,
): Promise<void> {
  const decision = await deps.limiter.consume(rule, subject);
  const shown = reply.getHeader("ratelimit-remaining");
  if (shown === undefined || decision.remaining < Number(shown)) {
    reply.header("ratelimit-limit", String(decision.limit));
    reply.header("ratelimit-remaining", String(decision.remaining));
  }
  if (decision.allowed) return;
  deps.metrics.rateLimitedTotal.inc({ limit: rule.name });
  const retryAfterSeconds = Math.ceil(decision.retryAfterMs / 1000);
  throw new Problem(
    "rate_limited",
    `Limit of ${String(rule.limit)} requests per ${describeWindow(rule.windowMs)} reached. Retry in ${String(retryAfterSeconds)}s.`,
    { retryAfterSeconds },
  );
}

function describeWindow(windowMs: number): string {
  const minutes = windowMs / 60_000;
  if (minutes === 1) return "minute";
  if (minutes % 60 === 0) return minutes === 60 ? "hour" : `${String(minutes / 60)} hours`;
  return `${String(minutes)} minutes`;
}
