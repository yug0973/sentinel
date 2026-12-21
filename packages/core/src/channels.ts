/**
 * Notification channel contracts (§6): the decrypted config each channel type
 * needs, the quiet-hours rule, and the retry backoff. Shared by the API, which
 * validates and encrypts configs, and the notifier, which decrypts and sends.
 */
import { z } from "zod";
import type { ChannelType } from "./domain.js";
import { err, ok, type Result } from "./result.js";

const webUrl = z.url({ protocol: /^https?$/, error: "must be an absolute http(s) URL" }).max(2048);

/** Bot token as issued by @BotFather: "<bot id>:<secret>". */
export const telegramConfigSchema = z.strictObject({
  botToken: z.string().regex(/^\d{1,20}:[A-Za-z0-9_-]{30,100}$/, {
    error: "must be a bot token from @BotFather",
  }),
  /** A numeric chat id (negative for groups) or a public "@channel" name. */
  chatId: z.string().regex(/^-?\d{1,20}$|^@[A-Za-z0-9_]{5,32}$/, {
    error: 'must be a numeric chat id or "@channelname"',
  }),
});

export const emailConfigSchema = z.strictObject({
  toAddress: z.email({ error: "must be an email address" }).max(254),
});

export const webhookConfigSchema = z.strictObject({
  url: webUrl,
  /** HMAC-SHA256 key for the X-Sentinel-Signature header. */
  secret: z.string().min(16, { error: "must be at least 16 characters" }).max(256),
});

/** Slack and Discord incoming webhooks: the URL is the credential. */
export const incomingWebhookConfigSchema = z.strictObject({ url: webUrl });

export const CHANNEL_CONFIG_SCHEMAS = {
  telegram: telegramConfigSchema,
  email: emailConfigSchema,
  webhook: webhookConfigSchema,
  slack: incomingWebhookConfigSchema,
  discord: incomingWebhookConfigSchema,
} as const satisfies Record<ChannelType, z.ZodType>;

export type TelegramConfig = z.infer<typeof telegramConfigSchema>;
export type EmailConfig = z.infer<typeof emailConfigSchema>;
export type WebhookConfig = z.infer<typeof webhookConfigSchema>;
export type IncomingWebhookConfig = z.infer<typeof incomingWebhookConfigSchema>;

/** A channel's type together with its matching config. */
export type ChannelConfig =
  | { readonly type: "telegram"; readonly config: TelegramConfig }
  | { readonly type: "email"; readonly config: EmailConfig }
  | { readonly type: "webhook"; readonly config: WebhookConfig }
  | { readonly type: "slack"; readonly config: IncomingWebhookConfig }
  | { readonly type: "discord"; readonly config: IncomingWebhookConfig };

function issues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
}

/** Validates an untrusted config for a channel type. Messages never echo values. */
export function parseChannelConfig(
  type: ChannelType,
  input: unknown,
): Result<ChannelConfig, string> {
  switch (type) {
    case "telegram": {
      const parsed = telegramConfigSchema.safeParse(input);
      return parsed.success ? ok({ type, config: parsed.data }) : err(issues(parsed.error));
    }
    case "email": {
      const parsed = emailConfigSchema.safeParse(input);
      return parsed.success ? ok({ type, config: parsed.data }) : err(issues(parsed.error));
    }
    case "webhook": {
      const parsed = webhookConfigSchema.safeParse(input);
      return parsed.success ? ok({ type, config: parsed.data }) : err(issues(parsed.error));
    }
    case "slack":
    case "discord": {
      const parsed = incomingWebhookConfigSchema.safeParse(input);
      return parsed.success ? ok({ type, config: parsed.data }) : err(issues(parsed.error));
    }
  }
}

// ─── Quiet hours ─────────────────────────────────────────────────────────────

/** True for an IANA time zone name the runtime knows, such as "Europe/London". */
export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const timeZoneSchema = z.string().refine(isTimeZone, { error: "must be an IANA timezone" });

const wallClock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, { error: 'must be "HH:MM"' });

export const quietHoursSchema = z.strictObject({
  timezone: timeZoneSchema,
  start: wallClock,
  end: wallClock,
  /** Hold `down` notifications too. Default false: outages page through (§6.2). */
  holdCritical: z.boolean().default(false),
});

export type QuietHoursSettings = z.infer<typeof quietHoursSchema>;

const MINUTES_PER_DAY = 1440;

function minutesOf(clock: string): number {
  const [hours = 0, minutes = 0] = clock.split(":").map(Number);
  return hours * 60 + minutes;
}

/** Local wall-clock minute of the day at `at` in `timeZone`. */
export function localMinuteOfDay(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(at);
  const value = (type: "hour" | "minute") =>
    Number(parts.find((part) => part.type === type)?.value);
  return value("hour") * 60 + value("minute");
}

/**
 * When the quiet-hours window containing `at` ends, or null when `at` is
 * outside it. Windows may span midnight; start == end means no window.
 * A daylight-saving shift inside the window is corrected so the end lands on
 * the local wall clock's `end`.
 */
export function quietHoursEnd(quiet: QuietHoursSettings, at: Date): Date | null {
  const start = minutesOf(quiet.start);
  const end = minutesOf(quiet.end);
  if (start === end) return null;

  const now = localMinuteOfDay(at, quiet.timezone);
  const inside = start < end ? now >= start && now < end : now >= start || now < end;
  if (!inside) return null;

  // Zone offsets are whole minutes, so seconds and milliseconds are zone-independent.
  const intoMinuteMs = at.getUTCSeconds() * 1000 + at.getUTCMilliseconds();
  const ahead = (end - now + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const candidate = at.getTime() - intoMinuteMs + ahead * 60_000;
  const landed = localMinuteOfDay(new Date(candidate), quiet.timezone);
  const drift =
    ((end - landed + MINUTES_PER_DAY + MINUTES_PER_DAY / 2) % MINUTES_PER_DAY) -
    MINUTES_PER_DAY / 2;
  return new Date(candidate + drift * 60_000);
}

// ─── Retry ───────────────────────────────────────────────────────────────────

/** Delivery attempts per notification before it is dead-lettered (§6.2). */
export const MAX_NOTIFICATION_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_CAP_MS = 60_000;

/**
 * Exponential backoff with full jitter (§6.2): min(2^attempt × 1 s, 60 s) × U[0, 1).
 * `attempt` is the number of attempts already made (≥ 1).
 */
export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new RangeError(`attempt must be a positive integer, got ${attempt}`);
  }
  const ceiling = Math.min(2 ** attempt * BACKOFF_BASE_MS, BACKOFF_CAP_MS);
  return Math.floor(ceiling * random());
}

const MASK = "••••";

/** "abcd…wxyz" → "••••wxyz": enough to tell two tokens apart, not enough to use one. */
function lastFour(secret: string): string {
  return `${MASK}${secret.slice(-4)}`;
}

/** Scheme and host only: incoming-webhook paths are the credential. */
function originOf(url: string): string {
  return new URL(url).origin;
}

/**
 * The masked, non-secret view of a channel config that the API returns and
 * the dashboard shows (§11.2). Derived when the config is written, so the API
 * never needs to decrypt one. Secrets appear only as their last four
 * characters; webhook URLs only as their origin; signing secrets not at all.
 */
export function previewChannelConfig(channel: ChannelConfig): Record<string, string> {
  switch (channel.type) {
    case "telegram":
      return { botToken: lastFour(channel.config.botToken), chatId: channel.config.chatId };
    case "email":
      return { toAddress: channel.config.toAddress };
    case "webhook":
      return { url: `${originOf(channel.config.url)}/${MASK}`, secret: MASK };
    case "slack":
    case "discord":
      return { url: `${originOf(channel.config.url)}/${MASK}` };
  }
}
