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

/**
 * The raw shape of `process.env`, exactly as the spec (§11.1) names it.
 * Every value arrives as a string; coercion and defaults happen here.
 */
export const envSchema = z
  .object({
    NODE_ENV: nodeEnv,
    LOG_LEVEL: logLevel,
    PORT: intInRange(1, 65_535).default(3000),

    DATABASE_URL: databaseUrl,
    REDIS_URL: z.url({ protocol: /^rediss?$/, error: "must be a redis:// or rediss:// URL" }),

    SESSION_SECRET: z.string().min(MIN_SESSION_SECRET_LENGTH, {
      error: `must be at least ${MIN_SESSION_SECRET_LENGTH} characters`,
    }),
    ENCRYPTION_KEY: z
      .base64({ error: "must be base64-encoded" })
      .refine((value) => Buffer.from(value, "base64").length === ENCRYPTION_KEY_BYTES, {
        error: `must decode to exactly ${ENCRYPTION_KEY_BYTES} bytes (generate with: openssl rand -base64 32)`,
      })
      .transform((value) => Buffer.from(value, "base64")),

    PUBLIC_BASE_URL: baseUrl,
    STATUS_BASE_URL: baseUrl,

    RESEND_API_KEY: z.string().min(1).optional(),
    EMAIL_FROM: z
      .string()
      .regex(EMAIL_FROM_PATTERN, {
        error: 'must be "address@domain" or "Name <address@domain>"',
      })
      .optional(),

    DISPATCH_BATCH_SIZE: intInRange(1, 5_000).default(200),
    DISPATCH_TICK_MS: intInRange(100, 60_000).default(1_000),
    WORKER_CONCURRENCY: intInRange(1, 5_000).default(50),
    VISIBILITY_TIMEOUT_MS: intInRange(5_000, 3_600_000).default(90_000),
    MAX_DELIVERY_ATTEMPTS: intInRange(1, 100).default(5),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV !== "production") return;

    // Email delivery is optional while developing, mandatory in production.
    if (env.RESEND_API_KEY === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["RESEND_API_KEY"],
        message: "is required when NODE_ENV=production",
      });
    }
    if (env.EMAIL_FROM === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["EMAIL_FROM"],
        message: "is required when NODE_ENV=production",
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
    database: { url: env.DATABASE_URL },
    redis: { url: env.REDIS_URL },
    session: { secret: env.SESSION_SECRET },
    encryption: { key: env.ENCRYPTION_KEY },
    urls: { public: env.PUBLIC_BASE_URL, status: env.STATUS_BASE_URL },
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
