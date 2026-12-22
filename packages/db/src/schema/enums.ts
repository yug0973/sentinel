import { pgEnum } from "drizzle-orm/pg-core";

/**
 * Enum value lists are exported as `as const` tuples so validation schemas
 * (API, queue messages) can derive from the same source as the database.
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
export const DELIVERY_STATUSES = ["pending", "delivered", "failed"] as const;

export const monitorType = pgEnum("monitor_type", MONITOR_TYPES);
export const keywordMatch = pgEnum("keyword_match", KEYWORD_MATCHES);
export const monitorStatus = pgEnum("monitor_status", MONITOR_STATUSES);
export const checkOutcome = pgEnum("check_outcome", CHECK_OUTCOMES);
export const errorClass = pgEnum("error_class", ERROR_CLASSES);
export const incidentStatus = pgEnum("incident_status", INCIDENT_STATUSES);
export const incidentSeverity = pgEnum("incident_severity", INCIDENT_SEVERITIES);
export const incidentUpdateStatus = pgEnum("incident_update_status", INCIDENT_UPDATE_STATUSES);
export const channelType = pgEnum("channel_type", CHANNEL_TYPES);
export const notificationEventType = pgEnum("notification_event_type", NOTIFICATION_EVENT_TYPES);
export const deliveryStatus = pgEnum("delivery_status", DELIVERY_STATUSES);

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
