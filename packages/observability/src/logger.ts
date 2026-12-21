import { pino, type DestinationStream, type Logger, type LevelWithSilent } from "pino";

export type { Logger } from "pino";

export const SERVICE_NAMES = ["api", "dispatcher", "worker", "notifier", "migrate"] as const;
export type ServiceName = (typeof SERVICE_NAMES)[number];

export interface LoggerOptions {
  readonly service: ServiceName;
  readonly level: LevelWithSilent;
  /** Where log lines go. Defaults to stdout. Injected in tests. */
  readonly destination?: DestinationStream;
}

/**
 * Identifiers bound to a child logger so every line in a request, probe run
 * or notification can be correlated (§11.3).
 */
export interface LogContext {
  readonly requestId?: string;
  readonly runId?: string;
  readonly monitorId?: string;
  readonly incidentId?: string;
  readonly channelId?: string;
}

export const REDACTED = "[redacted]";

/**
 * Never log request bodies, cookies, tokens or decrypted configs (§11.3).
 * Paths cover the field at the top level and one level deep, which is where
 * Fastify request/response serialisers and our own structured fields put them.
 */
export const REDACT_PATHS: readonly string[] = [
  "req.headers.cookie",
  "req.headers.authorization",
  'res.headers["set-cookie"]',
  "req.body",
  ...[
    "password",
    "currentPassword",
    "newPassword",
    "passwordHash",
    "token",
    "sessionToken",
    "botToken",
    "secret",
    "apiKey",
    "authorization",
    "cookie",
    "config",
  ].flatMap((field) => [field, `*.${field}`]),
];

export function createLogger(options: LoggerOptions): Logger {
  return pino(
    {
      level: options.level,
      base: { service: options.service, pid: process.pid },
      timestamp: pino.stdTimeFunctions.isoTime,
      messageKey: "msg",
      formatters: {
        // Emit "level":"warn" rather than "level":40 so log queries read naturally.
        level: (label) => ({ level: label }),
      },
      redact: { paths: [...REDACT_PATHS], censor: REDACTED },
    },
    options.destination,
  );
}

/** Returns a child logger with the defined fields of `context` bound to every line. */
export function withContext(logger: Logger, context: LogContext): Logger {
  const bindings: Record<string, string> = {};
  for (const [key, value] of Object.entries(context)) {
    if (typeof value === "string") {
      bindings[key] = value;
    }
  }
  return logger.child(bindings);
}
