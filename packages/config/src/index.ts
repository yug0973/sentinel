import type { z } from "zod";
import { ConfigError, type ConfigIssue } from "./errors.js";
import {
  databaseEnvSchema,
  envSchema,
  notifierEnvSchema,
  pipelineEnvSchema,
  type Config,
  type DatabaseConfig,
  type NotifierConfig,
  type PipelineConfig,
} from "./schema.js";

export { ConfigError, type ConfigIssue } from "./errors.js";
export {
  LOG_LEVELS,
  NODE_ENVS,
  databaseEnvSchema,
  envSchema,
  notifierEnvSchema,
  pipelineEnvSchema,
} from "./schema.js";
export type {
  Config,
  DatabaseConfig,
  LogLevel,
  NodeEnv,
  NotifierConfig,
  PipelineConfig,
  RawEnv,
} from "./schema.js";

type EnvSource = Readonly<Record<string, string | undefined>>;

/**
 * Recursively freezes plain objects. Binary views (the decoded encryption key)
 * cannot be frozen by the runtime and are left as-is; their owning object is
 * still frozen, so the reference itself cannot be replaced.
 */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || ArrayBuffer.isView(value)) {
    return value;
  }
  for (const nested of Object.values(value)) {
    deepFreeze(nested);
  }
  return Object.freeze(value);
}

/** Empty strings in a .env file mean "unset", not "set to the empty string". */
function normalise(source: EnvSource): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && value.trim() !== "") {
      out[key] = value.trim();
    }
  }
  return out;
}

function parseWith<S extends z.ZodType>(schema: S, source: EnvSource): Readonly<z.output<S>> {
  const result = schema.safeParse(normalise(source));
  if (!result.success) {
    const issues: ConfigIssue[] = result.error.issues.map((issue) => ({
      variable: issue.path.map(String).join(".") || "(root)",
      message: issue.message,
    }));
    throw new ConfigError(issues);
  }
  return deepFreeze(result.data);
}

/**
 * Validates an environment and returns a deeply frozen config.
 * Pure: takes the environment as an argument so it can be tested in isolation.
 *
 * @throws {ConfigError} listing every invalid or missing variable at once.
 */
export function parseConfig(source: EnvSource): Readonly<Config> {
  return parseWith(envSchema, source);
}

/**
 * Validates only what database tooling needs (migrations, seed).
 *
 * @throws {ConfigError} listing every invalid or missing variable at once.
 */
export function parseDatabaseConfig(source: EnvSource): Readonly<DatabaseConfig> {
  return parseWith(databaseEnvSchema, source);
}

/**
 * Validates what the dispatcher and worker need: no session, encryption or
 * email secrets.
 *
 * @throws {ConfigError} listing every invalid or missing variable at once.
 */
export function parsePipelineConfig(source: EnvSource): Readonly<PipelineConfig> {
  return parseWith(pipelineEnvSchema, source);
}

/**
 * Validates what the notifier needs: the encryption key and email
 * credentials, but no session secret.
 *
 * @throws {ConfigError} listing every invalid or missing variable at once.
 */
export function parseNotifierConfig(source: EnvSource): Readonly<NotifierConfig> {
  return parseWith(notifierEnvSchema, source);
}

let cached: Readonly<Config> | undefined;
let cachedPipeline: Readonly<PipelineConfig> | undefined;
let cachedDatabase: Readonly<DatabaseConfig> | undefined;
let cachedNotifier: Readonly<NotifierConfig> | undefined;

/**
 * Parses `process.env` once per process and memoises the result.
 * Call it at the top of each process entrypoint so a bad environment
 * crashes the process before it accepts any work.
 */
export function loadConfig(): Readonly<Config> {
  cached ??= parseConfig(process.env);
  return cached;
}

/** As `loadConfig`, for migration and seed scripts. */
export function loadDatabaseConfig(): Readonly<DatabaseConfig> {
  cachedDatabase ??= parseDatabaseConfig(process.env);
  return cachedDatabase;
}

/** As `loadConfig`, for the dispatcher and worker. */
export function loadPipelineConfig(): Readonly<PipelineConfig> {
  cachedPipeline ??= parsePipelineConfig(process.env);
  return cachedPipeline;
}

/** As `loadConfig`, for the notifier. */
export function loadNotifierConfig(): Readonly<NotifierConfig> {
  cachedNotifier ??= parseNotifierConfig(process.env);
  return cachedNotifier;
}
