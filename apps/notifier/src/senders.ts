/**
 * Channel transports (§6.1). Each send is one attempt: it resolves to ok or
 * to an error string fit for notification_deliveries.last_error. Retrying,
 * dedup and recording belong to the caller.
 *
 * Errors never contain secrets: no bot token, API key, webhook URL path or
 * signing secret is ever placed in one.
 *
 *   telegram  Bot API sendMessage                      (fixed host, fetch)
 *   email     Resend POST /emails, idempotency keyed   (fixed host, fetch)
 *   webhook   POST JSON, HMAC-SHA256 signed            (user URL, SSRF-guarded)
 *   slack     incoming webhook {text}                  (user URL, SSRF-guarded)
 *   discord   incoming webhook {content}               (user URL, SSRF-guarded)
 */
import { createHmac } from "node:crypto";
import {
  err,
  ok,
  type ChannelConfig,
  type IncidentSeverity,
  type IncidentStatus,
  type NotificationEventType,
  type Result,
  type WebhookConfig,
} from "@sentinel/core";
import { guardedRequest, type ProbeEnvironment } from "@sentinel/probe";
import type { Message } from "./format.js";

export const DEFAULT_SEND_TIMEOUT_MS = 10_000;
const TELEGRAM_MAX_TEXT = 4096;
const DISCORD_MAX_CONTENT = 2000;
const MAX_ERROR_DETAIL = 300;

/** An alert about an incident. */
export interface IncidentNotification {
  /** Stable across retries: receivers and Resend use it to drop repeats. */
  readonly deliveryId: string;
  readonly eventType: NotificationEventType;
  readonly sequence: number;
  readonly message: Message;
  readonly incident: {
    readonly id: string;
    readonly status: IncidentStatus;
    readonly severity: IncidentSeverity;
    readonly startedAt: Date;
    readonly resolvedAt: Date | null;
    readonly durationSeconds: number | null;
    readonly causeErrorClass: string | null;
    readonly causeMessage: string | null;
  };
  readonly monitor: { readonly id: string; readonly name: string; readonly target: string };
}

/** A message sent on request to prove a channel works (POST /channels/:id/test). */
export interface TestNotification {
  readonly eventType: "test";
  /** Unique per test request; doubles as the idempotency key. */
  readonly deliveryId: string;
  readonly sequence: 0;
  readonly message: Message;
}

export type OutgoingNotification = IncidentNotification | TestNotification;

export type SendResult = Result<void, string>;

export interface Sender {
  send(
    notification: OutgoingNotification,
    channel: ChannelConfig,
    signal: AbortSignal,
  ): Promise<SendResult>;
}

export interface EmailSettings {
  readonly apiKey: string;
  /** "alerts@example.com" or "Sentinel <alerts@example.com>". */
  readonly from: string;
}

export interface SenderOptions {
  /** For webhook, Slack and Discord URLs, which users control. */
  readonly environment: ProbeEnvironment;
  /** Null when RESEND_API_KEY / EMAIL_FROM are unset: email deliveries then fail visibly. */
  readonly email: EmailSettings | null;
  readonly timeoutMs?: number;
  /** Overridable for tests. */
  readonly telegramApiBase?: string;
  readonly resendApiBase?: string;
  readonly fetch?: typeof globalThis.fetch;
}

/** Cuts to `limit` UTF-16 units, never through a surrogate pair: half an emoji is not valid UTF-8. */
function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** Slack reads <...> as links and mentions, and asks for exactly these three to be escaped. */
function escapeSlack(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function detail(text: string): string {
  return truncate(text.replace(/\s+/g, " ").trim(), MAX_ERROR_DETAIL);
}

/** Describes a fetch rejection by its kind, never by its URL. */
function describeFetchError(error: unknown, timeoutMs: number): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return `no response within ${timeoutMs} ms`;
  }
  const cause: unknown = error instanceof Error ? error.cause : undefined;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
      ? cause.code
      : null;
  return code === null ? "network error" : `network error (${code})`;
}

/** Signature over `${timestamp}.${body}`, as receivers recompute it. */
export function signWebhook(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

export function webhookPayload(notification: OutgoingNotification, sentAt: Date): string {
  if (notification.eventType === "test") {
    return JSON.stringify({
      event: "test",
      sequence: 0,
      deliveryId: notification.deliveryId,
      sentAt: sentAt.toISOString(),
      summary: notification.message.summary,
      url: notification.message.link,
      monitor: null,
      incident: null,
    });
  }
  const { incident } = notification;
  return JSON.stringify({
    event: notification.eventType,
    sequence: notification.sequence,
    deliveryId: notification.deliveryId,
    sentAt: sentAt.toISOString(),
    summary: notification.message.summary,
    url: notification.message.link,
    monitor: notification.monitor,
    incident: {
      id: incident.id,
      status: incident.status,
      severity: incident.severity,
      startedAt: incident.startedAt.toISOString(),
      resolvedAt: incident.resolvedAt?.toISOString() ?? null,
      durationSeconds: incident.durationSeconds,
      cause: { errorClass: incident.causeErrorClass, message: incident.causeMessage },
    },
  });
}

export function createSender(options: SenderOptions): Sender {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const telegramBase = options.telegramApiBase ?? "https://api.telegram.org";
  const resendBase = options.resendApiBase ?? "https://api.resend.com";

  async function postTrusted(
    label: string,
    url: string,
    headers: Record<string, string>,
    body: unknown,
    signal: AbortSignal,
    describe: (status: number, text: string) => string,
  ): Promise<SendResult> {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        redirect: "error",
      });
    } catch (error) {
      return err(`${label}: ${describeFetchError(error, timeoutMs)}`);
    }
    const text = await response.text().catch(() => "");
    return response.ok ? ok(undefined) : err(`${label}: ${describe(response.status, text)}`);
  }

  async function postGuarded(
    label: string,
    url: string,
    headers: Record<string, string>,
    body: string,
    signal: AbortSignal,
  ): Promise<SendResult> {
    const result = await guardedRequest(
      {
        url,
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
        timeoutMs,
      },
      signal,
      options.environment,
    );
    if (!result.ok)
      return err(`${label}: ${result.error.errorClass}: ${detail(result.error.message)}`);
    const { statusCode } = result.value;
    if (statusCode >= 200 && statusCode < 300) return ok(undefined);
    const responseText = detail(result.value.body);
    return err(`${label}: HTTP ${statusCode}${responseText === "" ? "" : `: ${responseText}`}`);
  }

  async function sendWebhook(
    notification: OutgoingNotification,
    config: WebhookConfig,
    signal: AbortSignal,
  ): Promise<SendResult> {
    const sentAt = new Date();
    const timestamp = String(Math.floor(sentAt.getTime() / 1000));
    const body = webhookPayload(notification, sentAt);
    return postGuarded(
      "webhook",
      config.url,
      {
        "x-sentinel-event": notification.eventType,
        "x-sentinel-delivery": notification.deliveryId,
        "x-sentinel-timestamp": timestamp,
        "x-sentinel-signature": signWebhook(config.secret, timestamp, body),
      },
      body,
      signal,
    );
  }

  return {
    async send(notification, channel, signal) {
      const { message } = notification;
      switch (channel.type) {
        case "telegram":
          return postTrusted(
            "telegram",
            `${telegramBase}/bot${channel.config.botToken}/sendMessage`,
            {},
            {
              chat_id: channel.config.chatId,
              text: truncate(message.text, TELEGRAM_MAX_TEXT),
              disable_web_page_preview: true,
            },
            signal,
            (status, text) => {
              // The Bot API explains failures in "description", e.g. "Unauthorized".
              let description = "";
              try {
                const parsed: unknown = JSON.parse(text);
                if (typeof parsed === "object" && parsed !== null && "description" in parsed) {
                  description = String(parsed.description);
                }
              } catch {
                description = "";
              }
              return `HTTP ${status}${description === "" ? "" : `: ${detail(description)}`}`;
            },
          );
        case "email": {
          if (options.email === null) {
            return err("email: not configured (set RESEND_API_KEY and EMAIL_FROM)");
          }
          return postTrusted(
            "email",
            `${resendBase}/emails`,
            {
              authorization: `Bearer ${options.email.apiKey}`,
              // Resend drops a repeated send with the same key: a retry after a
              // lost response cannot email twice.
              "idempotency-key": notification.deliveryId,
            },
            {
              from: options.email.from,
              to: [channel.config.toAddress],
              subject: message.subject,
              text: message.text,
            },
            signal,
            (status, text) => `HTTP ${status}${text === "" ? "" : `: ${detail(text)}`}`,
          );
        }
        case "webhook":
          return sendWebhook(notification, channel.config, signal);
        case "slack":
          return postGuarded(
            "slack",
            channel.config.url,
            {},
            JSON.stringify({ text: escapeSlack(message.text) }),
            signal,
          );
        case "discord":
          return postGuarded(
            "discord",
            channel.config.url,
            {},
            JSON.stringify({
              content: truncate(message.text, DISCORD_MAX_CONTENT),
              // Names and failure reasons are data: "@everyone" in one must not ping.
              allowed_mentions: { parse: [] },
            }),
            signal,
          );
      }
    },
  };
}
