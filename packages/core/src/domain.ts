/**
 * Domain vocabularies shared by every layer: the database enums, probe
 * outcomes, queue messages and API schemas all derive from these tuples, so a
 * value can never exist in one layer and be unknown to another.
 *
 * Adding a value here requires a forward-only migration that runs
 * `ALTER TYPE ... ADD VALUE` for the matching Postgres enum.
 */

export const MONITOR_TYPES = ["http", "keyword", "tcp", "ssl"] as const;
export const KEYWORD_MATCHES = ["contains", "not_contains"] as const;
export const MONITOR_STATUSES = ["UP", "DEGRADED", "DOWN", "PAUSED"] as const;
export const CHECK_OUTCOMES = ["success", "degraded", "failure"] as const;

export const ERROR_CLASSES = [
  "dns_failure",
  "connection_refused",
  "connection_reset",
  "timeout",
  "tls_invalid",
  "tls_expired",
  /** Certificate valid today but expiring within the monitor's ssl_warn_days. */
  "tls_expiring",
  "unexpected_status",
  "keyword_missing",
  "keyword_present",
  "redirect_loop",
  "ssrf_blocked",
  "unknown",
] as const;

export const INCIDENT_STATUSES = ["open", "resolved"] as const;
export const INCIDENT_SEVERITIES = ["degraded", "down"] as const;
export const INCIDENT_UPDATE_STATUSES = [
  "investigating",
  "identified",
  "monitoring",
  "resolved",
] as const;
export const CHANNEL_TYPES = ["telegram", "email", "webhook", "slack", "discord"] as const;
export const NOTIFICATION_EVENT_TYPES = [
  "opened",
  "escalated",
  "resolved",
  "flapping_detected",
] as const;
/** cancelled: an escalation reminder dropped because the incident was acknowledged or resolved. */
export const DELIVERY_STATUSES = ["pending", "delivered", "failed", "cancelled"] as const;
export const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

export type MonitorType = (typeof MONITOR_TYPES)[number];
export type KeywordMatch = (typeof KEYWORD_MATCHES)[number];
export type MonitorStatus = (typeof MONITOR_STATUSES)[number];
export type CheckOutcome = (typeof CHECK_OUTCOMES)[number];
export type ErrorClass = (typeof ERROR_CLASSES)[number];
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];
export type IncidentUpdateStatus = (typeof INCIDENT_UPDATE_STATUSES)[number];
export type ChannelType = (typeof CHANNEL_TYPES)[number];
export type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number];
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];
export type HttpMethod = (typeof HTTP_METHODS)[number];
