import { z } from "zod";

const ENCRYPTION_KEY_BYTES = 32;
const MIN_SESSION_SECRET_LENGTH = 32;

/** Matches `ops@example.com` or `Sentinel <ops@example.com>`. */
const EMAIL_FROM_PATTERN =
  /^(?:[^<>\r\n]+\s)?<[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+>$|^[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+$/;

const intInRange = (min: number, max: number) =>
  z.coerce
    .number({ error: "must be an integer" })
    .int({ error: "must be an integer" })
    .min(min, { error: `must be at least ${min}` })
    .max(max, { error: `must be at most ${max}` });

const baseUrl = z
  .url({ protocol: /^https?$/, error: "must be an absolute http(s) URL" })
  .transform((value) => value.replace(/\/+$/, ""));

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
export const NODE_ENVS = ["development", "test", "production"] as const;

const nodeEnv = z.enum(NODE_ENVS).default("development");
const logLevel = z.enum(LOG_LEVELS).default("info");
const databaseUrl = z.url({
  protocol: /^postgres(?:ql)?$/,
  error: "must be a postgres:// or postgresql:// URL",
});

const encryptionKey = z
  .base64({ error: "must be base64-encoded" })
  .refine((value) => Buffer.from(value, "base64").length === ENCRYPTION_KEY_BYTES, {
    error: `must decode to exactly ${ENCRYPTION_KEY_BYTES} bytes (generate with: openssl rand -base64 32)`,
  })
  .transform((value) => Buffer.from(value, "base64"));

const resendApiKey = z.string().min(1).optional();
const emailFrom = z
  .string()
  .regex(EMAIL_FROM_PATTERN, {
    error: 'must be "address@domain" or "Name <address@domain>"',
  })
  .optional();

/**
 * Email delivery is optional everywhere: without it the notifier starts and
 * email channels fail visibly while Telegram, Slack, Discord and webhooks
 * deliver. Half a configuration is a mistake, so the two come together.
 */
function requireEmailPair(
  env: { readonly RESEND_API_KEY?: string | undefined; readonly EMAIL_FROM?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  const missing = (["RESEND_API_KEY", "EMAIL_FROM"] as const).filter(
    (key) => env[key] === undefined,
  );
  if (missing.length !== 1) return;
  const [key] = missing;
  if (key === undefined) return;
  ctx.addIssue({
    code: "custom",
    path: [key],
    message: "must be set together with RESEND_API_KEY and EMAIL_FROM, or both left unset",
  });
}

/**
 * Postgres connections each process may hold. Hosted poolers in session
 * mode cap the total across every process (Supabase Free: about 15), so
 * production sets this low; unset, each process keeps its own default.
 */
const databasePoolSize = intInRange(1, 100).optional();
const redisUrl = z.url({ protocol: /^rediss?$/, error: "must be a redis:// or rediss:// URL" });
const port = intInRange(1, 65_535).default(3000);
const pipelineFields = {
  DISPATCH_BATCH_SIZE: intInRange(1, 5_000).default(200),
  DISPATCH_TICK_MS: intInRange(100, 60_000).default(1_000),
  WORKER_CONCURRENCY: intInRange(1, 5_000).default(50),
  VISIBILITY_TIMEOUT_MS: intInRange(5_000, 3_600_000).default(90_000),
  MAX_DELIVERY_ATTEMPTS: intInRange(1, 100).default(5),
};

/**
 * CIDRs the probe engine may reach despite the SSRF guard. Exists only so
 * local development and end-to-end tests can probe the docker-compose target
 * on a private network; refused outright in production.
 */
const probeAllowCidrs = z
  .string()
  .optional()
  .transform((value) =>
    value === undefined
      ? []
      : value
          .split(",")
          .map((cidr) => cidr.trim())
          .filter((cidr) => cidr !== ""),
  );

/**
 * The raw shape of `process.env`, exactly as the spec (§11.1) names it.
 * Every value arrives as a string; coercion and defaults happen here.
 */
export const envSchema = z
  .object({
    NODE_ENV: nodeEnv,
    LOG_LEVEL: logLevel,
    PORT: port,

    DATABASE_URL: databaseUrl,
    DATABASE_POOL_SIZE: databasePoolSize,
    REDIS_URL: redisUrl,

    SESSION_SECRET: z.string().min(MIN_SESSION_SECRET_LENGTH, {
      error: `must be at least ${MIN_SESSION_SECRET_LENGTH} characters`,
    }),
    ENCRYPTION_KEY: encryptionKey,

    PUBLIC_BASE_URL: baseUrl,
    STATUS_BASE_URL: baseUrl,

    RESEND_API_KEY: resendApiKey,
    EMAIL_FROM: emailFrom,

    /**
     * How many reverse proxies sit in front of the API. The client address
     * (for per-IP rate limits and audit) is read that many hops back in
     * X-Forwarded-For; 0 trusts no forwarding header at all.
     */
    TRUST_PROXY_HOPS: intInRange(0, 5).default(0),

    /** The API probes too: the dashboard's "test this check" runs before a monitor is saved. */
    PROBE_ALLOW_CIDRS: probeAllowCidrs,

    /**
     * The built dashboard (apps/web/dist). When set, the API serves it on its
     * own origin; unset in development, where Vite serves it.
     */
    WEB_DIST_DIR: z.string().min(1).optional(),

    ...pipelineFields,
  })
  .superRefine((env, ctx) => {
    requireEmailPair(env, ctx);
    if (env.NODE_ENV !== "production") return;
    if (env.PROBE_ALLOW_CIDRS.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["PROBE_ALLOW_CIDRS"],
        message: "must be unset when NODE_ENV=production (it bypasses SSRF protection)",
      });
    }

    // Session cookies are `secure` (§8.1); serving them over plain http would break login.
    for (const key of ["PUBLIC_BASE_URL", "STATUS_BASE_URL"] as const) {
      if (!env[key].startsWith("https://")) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "must use https when NODE_ENV=production",
        });
      }
    }
  })
  .transform((env) => ({
    env: env.NODE_ENV,
    isProduction: env.NODE_ENV === "production",
    logLevel: env.LOG_LEVEL,
    port: env.PORT,
    database: { url: env.DATABASE_URL, poolSize: env.DATABASE_POOL_SIZE ?? null },
    redis: { url: env.REDIS_URL },
    session: { secret: env.SESSION_SECRET },
    http: { trustProxyHops: env.TRUST_PROXY_HOPS },
    probe: { allowCidrs: env.PROBE_ALLOW_CIDRS },
    encryption: { key: env.ENCRYPTION_KEY },
    urls: { public: env.PUBLIC_BASE_URL, status: env.STATUS_BASE_URL },
    web: { distDir: env.WEB_DIST_DIR ?? null },
    email: {
      resendApiKey: env.RESEND_API_KEY ?? null,
      from: env.EMAIL_FROM ?? null,
    },
    dispatcher: {
      batchSize: env.DISPATCH_BATCH_SIZE,
      tickMs: env.DISPATCH_TICK_MS,
    },
    worker: { concurrency: env.WORKER_CONCURRENCY },
    queue: {
      visibilityTimeoutMs: env.VISIBILITY_TIMEOUT_MS,
      maxDeliveryAttempts: env.MAX_DELIVERY_ATTEMPTS,
    },
  }));

export type RawEnv = z.input<typeof envSchema>;
export type Config = z.output<typeof envSchema>;
export type LogLevel = (typeof LOG_LEVELS)[number];
export type NodeEnv = (typeof NODE_ENVS)[number];

/**
 * The subset needed by database tooling — migrations (run as a release
 * command, §11.5) and the seed script — which must not demand session
 * secrets or email credentials it never uses.
 */
export const databaseEnvSchema = z
  .object({
    NODE_ENV: nodeEnv,
    LOG_LEVEL: logLevel,
    DATABASE_URL: databaseUrl,
  })
  .transform((env) => ({
    env: env.NODE_ENV,
    logLevel: env.LOG_LEVEL,
    database: { url: env.DATABASE_URL },
  }));

export type DatabaseConfig = z.output<typeof databaseEnvSchema>;

/**
 * What the dispatcher and worker need: the database, Redis and the queue
 * tuning knobs. Session, encryption and email secrets are deliberately absent,
 * so these processes never hold them.
 */
export const pipelineEnvSchema = z
  .object({
    NODE_ENV: nodeEnv,
    LOG_LEVEL: logLevel,
    PORT: port,
    DATABASE_URL: databaseUrl,
    DATABASE_POOL_SIZE: databasePoolSize,
    REDIS_URL: redisUrl,
    PROBE_ALLOW_CIDRS: probeAllowCidrs,
    ...pipelineFields,
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === "production" && env.PROBE_ALLOW_CIDRS.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["PROBE_ALLOW_CIDRS"],
        message: "must be unset when NODE_ENV=production (it bypasses SSRF protection)",
      });
    }
  })
  .transform((env) => ({
    env: env.NODE_ENV,
    isProduction: env.NODE_ENV === "production",
    logLevel: env.LOG_LEVEL,
    port: env.PORT,
    database: { url: env.DATABASE_URL, poolSize: env.DATABASE_POOL_SIZE ?? null },
    redis: { url: env.REDIS_URL },
    probe: { allowCidrs: env.PROBE_ALLOW_CIDRS },
    dispatcher: { batchSize: env.DISPATCH_BATCH_SIZE, tickMs: env.DISPATCH_TICK_MS },
    worker: { concurrency: env.WORKER_CONCURRENCY },
    queue: {
      visibilityTimeoutMs: env.VISIBILITY_TIMEOUT_MS,
      maxDeliveryAttempts: env.MAX_DELIVERY_ATTEMPTS,
    },
  }));

export type PipelineConfig = z.output<typeof pipelineEnvSchema>;

/**
 * What the notifier needs: Redis and Postgres, the key that opens channel
 * configs, email credentials and the dashboard URL for deep links. It is the
 * only process that decrypts channel configs (§11.2). PROBE_ALLOW_CIDRS
 * exempts private ranges from the webhook SSRF guard, as for probes.
 */
export const notifierEnvSchema = z
  .object({
    NODE_ENV: nodeEnv,
    LOG_LEVEL: logLevel,
    PORT: port,
    DATABASE_URL: databaseUrl,
    DATABASE_POOL_SIZE: databasePoolSize,
    REDIS_URL: redisUrl,
    ENCRYPTION_KEY: encryptionKey,
    PUBLIC_BASE_URL: baseUrl,
    RESEND_API_KEY: resendApiKey,
    EMAIL_FROM: emailFrom,
    PROBE_ALLOW_CIDRS: probeAllowCidrs,
    NOTIFIER_CONCURRENCY: intInRange(1, 500).default(20),
    VISIBILITY_TIMEOUT_MS: pipelineFields.VISIBILITY_TIMEOUT_MS,
    MAX_DELIVERY_ATTEMPTS: pipelineFields.MAX_DELIVERY_ATTEMPTS,
  })
  .superRefine((env, ctx) => {
    requireEmailPair(env, ctx);
    if (env.NODE_ENV !== "production") return;
    if (!env.PUBLIC_BASE_URL.startsWith("https://")) {
      ctx.addIssue({
        code: "custom",
        path: ["PUBLIC_BASE_URL"],
        message: "must use https when NODE_ENV=production",
      });
    }
    if (env.PROBE_ALLOW_CIDRS.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["PROBE_ALLOW_CIDRS"],
        message: "must be unset when NODE_ENV=production (it bypasses SSRF protection)",
      });
    }
  })
  .transform((env) => ({
    env: env.NODE_ENV,
    isProduction: env.NODE_ENV === "production",
    logLevel: env.LOG_LEVEL,
    port: env.PORT,
    database: { url: env.DATABASE_URL, poolSize: env.DATABASE_POOL_SIZE ?? null },
    redis: { url: env.REDIS_URL },
    encryption: { key: env.ENCRYPTION_KEY },
    urls: { public: env.PUBLIC_BASE_URL },
    email: { resendApiKey: env.RESEND_API_KEY ?? null, from: env.EMAIL_FROM ?? null },
    probe: { allowCidrs: env.PROBE_ALLOW_CIDRS },
    notifier: { concurrency: env.NOTIFIER_CONCURRENCY },
    queue: {
      visibilityTimeoutMs: env.VISIBILITY_TIMEOUT_MS,
      maxDeliveryAttempts: env.MAX_DELIVERY_ATTEMPTS,
    },
  }));

export type NotifierConfig = z.output<typeof notifierEnvSchema>;
