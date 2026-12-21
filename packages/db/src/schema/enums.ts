import { pgEnum } from "drizzle-orm/pg-core";
import {
  CHANNEL_TYPES,
  CHECK_OUTCOMES,
  DELIVERY_STATUSES,
  ERROR_CLASSES,
  INCIDENT_SEVERITIES,
  INCIDENT_STATUSES,
  INCIDENT_UPDATE_STATUSES,
  KEYWORD_MATCHES,
  MONITOR_STATUSES,
  MONITOR_TYPES,
  NOTIFICATION_EVENT_TYPES,
} from "@sentinel/core";

// Value lists live in @sentinel/core so the probe engine, queue messages and
// API schemas share them without depending on the database.
export {
  CHANNEL_TYPES,
  CHECK_OUTCOMES,
  DELIVERY_STATUSES,
  ERROR_CLASSES,
  INCIDENT_SEVERITIES,
  INCIDENT_STATUSES,
  INCIDENT_UPDATE_STATUSES,
  KEYWORD_MATCHES,
  MONITOR_STATUSES,
  MONITOR_TYPES,
  NOTIFICATION_EVENT_TYPES,
  type ChannelType,
  type CheckOutcome,
  type DeliveryStatus,
  type ErrorClass,
  type IncidentSeverity,
  type IncidentStatus,
  type IncidentUpdateStatus,
  type KeywordMatch,
  type MonitorStatus,
  type MonitorType,
  type NotificationEventType,
} from "@sentinel/core";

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
