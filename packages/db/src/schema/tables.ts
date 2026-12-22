/**
 * Drizzle table definitions (§7.1).
 *
 * These describe columns and primary keys so queries are fully typed. The
 * DDL itself — constraints, indexes, partitioning, triggers — lives in the
 * hand-written forward-only SQL files under `migrations/`, because Drizzle
 * cannot express declarative partitioning. An integration test asserts that
 * every table and column here matches the migrated database exactly, so the
 * two can never drift silently.
 */
import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  customType,
  doublePrecision,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import {
  channelType,
  checkOutcome,
  deliveryStatus,
  errorClass,
  incidentSeverity,
  incidentStatus,
  incidentUpdateStatus,
  keywordMatch,
  monitorStatus,
  monitorType,
  notificationEventType,
} from "./enums.js";

const citext = customType<{ data: string }>({
  dataType: () => "citext",
});

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

const inet = customType<{ data: string }>({
  dataType: () => "inet",
});

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export interface QuietHours {
  /** IANA timezone, e.g. "Asia/Kolkata". */
  readonly timezone: string;
  /** Local wall-clock start, "HH:MM". */
  readonly start: string;
  /** Local wall-clock end, "HH:MM". May be earlier than start (overnight window). */
  readonly end: string;
  /** Whether `down` severity is held too. Default false: outages page through (§6.2). */
  readonly holdCritical: boolean;
}

export interface StatusPageTheme {
  readonly accentColor?: string;
  readonly logoUrl?: string;
}

// ─── Identity ────────────────────────────────────────────────────────────────

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: citext("email").notNull(),
  passwordHash: text("password_hash").notNull(),
  timezone: text("timezone").notNull().default("UTC"),
  emailVerifiedAt: tstz("email_verified_at"),
  createdAt: tstz("created_at").notNull().defaultNow(),
  updatedAt: tstz("updated_at").notNull().defaultNow(),
});

export const sessions = pgTable("sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(),
  expiresAt: tstz("expires_at").notNull(),
  createdAt: tstz("created_at").notNull().defaultNow(),
  lastUsedAt: tstz("last_used_at").notNull().defaultNow(),
  userAgent: text("user_agent"),
  ip: inet("ip"),
});

export const projects = pgTable("projects", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  createdAt: tstz("created_at").notNull().defaultNow(),
});

// ─── Monitoring ──────────────────────────────────────────────────────────────

export const monitors = pgTable("monitors", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  type: monitorType("type").notNull(),
  target: text("target").notNull(),
  method: text("method").notNull().default("GET"),
  headers: jsonb("headers").$type<Record<string, string>>().notNull().default({}),
  body: text("body"),
  expectedStatusCodes: integer("expected_status_codes")
    .array()
    .notNull()
    .default(sql`'{200}'`),
  keyword: text("keyword"),
  keywordMatch: keywordMatch("keyword_match"),
  intervalSeconds: integer("interval_seconds").notNull(),
  timeoutMs: integer("timeout_ms").notNull().default(10_000),
  degradedLatencyMs: integer("degraded_latency_ms"),
  failureThreshold: integer("failure_threshold").notNull().default(3),
  recoveryThreshold: integer("recovery_threshold").notNull().default(2),
  sslWarnDays: integer("ssl_warn_days").notNull().default(14),
  followRedirects: boolean("follow_redirects").notNull().default(true),
  verifyTls: boolean("verify_tls").notNull().default(true),
  regions: text("regions")
    .array()
    .notNull()
    .default(sql`'{default}'`),
  enabled: boolean("enabled").notNull().default(true),
  pausedUntil: tstz("paused_until"),
  nextRunAt: tstz("next_run_at").notNull(),
  jitterOffsetMs: integer("jitter_offset_ms").notNull(),
  lastDispatchedAt: tstz("last_dispatched_at"),
  lastCheckedAt: tstz("last_checked_at"),
  currentStatus: monitorStatus("current_status").notNull().default("UP"),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  consecutiveSuccesses: integer("consecutive_successes").notNull().default(0),
  consecutiveSlow: integer("consecutive_slow").notNull().default(0),
  consecutiveHealthy: integer("consecutive_healthy").notNull().default(0),
  recentFlips: tstz("recent_flips")
    .array()
    .notNull()
    .default(sql`'{}'`),
  flappingUntil: tstz("flapping_until"),
  lastEvaluatedFor: tstz("last_evaluated_for"),
  createdAt: tstz("created_at").notNull().defaultNow(),
  updatedAt: tstz("updated_at").notNull().defaultNow(),
});

/** Partitioned by RANGE (scheduled_for), one partition per UTC day. */
export const checkResults = pgTable(
  "check_results",
  {
    id: bigserial("id", { mode: "number" }).notNull(),
    monitorId: uuid("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    scheduledFor: tstz("scheduled_for").notNull(),
    executedAt: tstz("executed_at").notNull(),
    region: text("region").notNull(),
    outcome: checkOutcome("outcome").notNull(),
    statusCode: integer("status_code"),
    latencyMs: integer("latency_ms"),
    dnsMs: integer("dns_ms"),
    connectMs: integer("connect_ms"),
    tlsMs: integer("tls_ms"),
    ttfbMs: integer("ttfb_ms"),
    errorClass: errorClass("error_class"),
    errorMessage: text("error_message"),
    bodyHash: text("body_hash"),
    tlsExpiresAt: tstz("tls_expires_at"),
  },
  (t) => [primaryKey({ columns: [t.id, t.scheduledFor] })],
);

const rollupColumns = {
  monitorId: uuid("monitor_id")
    .notNull()
    .references(() => monitors.id, { onDelete: "cascade" }),
  bucket: tstz("bucket").notNull(),
  region: text("region").notNull(),
  total: integer("total").notNull(),
  successCount: integer("success_count").notNull(),
  degradedCount: integer("degraded_count").notNull(),
  failureCount: integer("failure_count").notNull(),
  p50Ms: doublePrecision("p50_ms"),
  p95Ms: doublePrecision("p95_ms"),
  p99Ms: doublePrecision("p99_ms"),
  minMs: integer("min_ms"),
  maxMs: integer("max_ms"),
};

export const checkResultsHourly = pgTable("check_results_hourly", rollupColumns, (t) => [
  primaryKey({ columns: [t.monitorId, t.bucket, t.region] }),
]);

export const checkResultsDaily = pgTable("check_results_daily", rollupColumns, (t) => [
  primaryKey({ columns: [t.monitorId, t.bucket, t.region] }),
]);

// ─── Incidents ───────────────────────────────────────────────────────────────

export const incidents = pgTable("incidents", {
  id: uuid("id").primaryKey().defaultRandom(),
  monitorId: uuid("monitor_id")
    .notNull()
    .references(() => monitors.id, { onDelete: "cascade" }),
  status: incidentStatus("status").notNull().default("open"),
  severity: incidentSeverity("severity").notNull(),
  startedAt: tstz("started_at").notNull(),
  resolvedAt: tstz("resolved_at"),
  durationSeconds: integer("duration_seconds"),
  causeErrorClass: errorClass("cause_error_class"),
  causeMessage: text("cause_message"),
  acknowledgedAt: tstz("acknowledged_at"),
  escalationCount: integer("escalation_count").notNull().default(0),
  createdAt: tstz("created_at").notNull().defaultNow(),
});

export const incidentUpdates = pgTable("incident_updates", {
  id: uuid("id").primaryKey().defaultRandom(),
  incidentId: uuid("incident_id")
    .notNull()
    .references(() => incidents.id, { onDelete: "cascade" }),
  status: incidentUpdateStatus("status").notNull(),
  message: text("message").notNull(),
  createdAt: tstz("created_at").notNull().defaultNow(),
});

/** Transactional outbox: notification events awaiting publication to the notifications stream. */
export const incidentEvents = pgTable("incident_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  incidentId: uuid("incident_id")
    .notNull()
    .references(() => incidents.id, { onDelete: "cascade" }),
  monitorId: uuid("monitor_id")
    .notNull()
    .references(() => monitors.id, { onDelete: "cascade" }),
  eventType: notificationEventType("event_type").notNull(),
  occurredAt: tstz("occurred_at").notNull(),
  publishedAt: tstz("published_at"),
  createdAt: tstz("created_at").notNull().defaultNow(),
});

// ─── Notifications ───────────────────────────────────────────────────────────

export const notificationChannels = pgTable("notification_channels", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  type: channelType("type").notNull(),
  name: text("name").notNull(),
  configEncrypted: bytea("config_encrypted").notNull(),
  configIv: bytea("config_iv").notNull(),
  configTag: bytea("config_tag").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  quietHours: jsonb("quiet_hours").$type<QuietHours>(),
  escalationIntervalMinutes: integer("escalation_interval_minutes").notNull().default(30),
  maxEscalations: integer("max_escalations").notNull().default(3),
  verifiedAt: tstz("verified_at"),
  createdAt: tstz("created_at").notNull().defaultNow(),
  /** Masked, non-secret view of the config; the API shows this, never the config (§11.2). */
  configPreview: jsonb("config_preview").$type<Record<string, string>>().notNull().default({}),
  lastTestedAt: tstz("last_tested_at"),
  lastTestError: text("last_test_error"),
});

export const monitorChannels = pgTable(
  "monitor_channels",
  {
    monitorId: uuid("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => notificationChannels.id, { onDelete: "cascade" }),
    minSeverity: incidentSeverity("min_severity").notNull().default("degraded"),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.channelId] })],
);

export const notificationDeliveries = pgTable("notification_deliveries", {
  id: uuid("id").primaryKey().defaultRandom(),
  incidentId: uuid("incident_id")
    .notNull()
    .references(() => incidents.id, { onDelete: "cascade" }),
  channelId: uuid("channel_id")
    .notNull()
    .references(() => notificationChannels.id, { onDelete: "cascade" }),
  eventType: notificationEventType("event_type").notNull(),
  status: deliveryStatus("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  deliveredAt: tstz("delivered_at"),
  createdAt: tstz("created_at").notNull().defaultNow(),
  /** 0 for state-change events; n for the n-th escalation reminder. */
  sequence: integer("sequence").notNull().default(0),
  /** Schedule and lease: quiet hours and in-flight attempts push it forward. */
  deliverAfter: tstz("deliver_after").notNull().defaultNow(),
  updatedAt: tstz("updated_at").notNull().defaultNow(),
});

// ─── Status pages ────────────────────────────────────────────────────────────

export const statusPages = pgTable("status_pages", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  slug: text("slug").notNull(),
  customDomain: text("custom_domain"),
  customDomainVerifiedAt: tstz("custom_domain_verified_at"),
  title: text("title").notNull(),
  description: text("description").notNull().default(""),
  published: boolean("published").notNull().default(false),
  showUptimePercentage: boolean("show_uptime_percentage").notNull().default(true),
  showLatency: boolean("show_latency").notNull().default(false),
  theme: jsonb("theme").$type<StatusPageTheme>().notNull().default({}),
  createdAt: tstz("created_at").notNull().defaultNow(),
});

export const statusPageMonitors = pgTable(
  "status_page_monitors",
  {
    statusPageId: uuid("status_page_id")
      .notNull()
      .references(() => statusPages.id, { onDelete: "cascade" }),
    monitorId: uuid("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    displayName: text("display_name").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    groupName: text("group_name"),
  },
  (t) => [primaryKey({ columns: [t.statusPageId, t.monitorId] })],
);

export const maintenanceWindows = pgTable("maintenance_windows", {
  id: uuid("id").primaryKey().defaultRandom(),
  monitorId: uuid("monitor_id")
    .notNull()
    .references(() => monitors.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  startsAt: tstz("starts_at").notNull(),
  endsAt: tstz("ends_at").notNull(),
  createdAt: tstz("created_at").notNull().defaultNow(),
});

// ─── Operations ──────────────────────────────────────────────────────────────

export const auditLog = pgTable("audit_log", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  action: text("action").notNull(),
  entityType: text("entity_type").notNull(),
  entityId: text("entity_id"),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  ip: inet("ip"),
  createdAt: tstz("created_at").notNull().defaultNow(),
});

/**
 * Periodic jobs (rollups, partition maintenance) claimed with the same
 * FOR UPDATE SKIP LOCKED pattern as monitors, so they are safe with N
 * dispatchers (§7.3).
 */
export const scheduledTasks = pgTable("scheduled_tasks", {
  name: text("name").primaryKey(),
  intervalSeconds: integer("interval_seconds").notNull(),
  nextRunAt: tstz("next_run_at").notNull(),
  lastStartedAt: tstz("last_started_at"),
  lastCompletedAt: tstz("last_completed_at"),
  lastError: text("last_error"),
  /** How far the task has processed; it resumes from here after missed runs. */
  watermark: tstz("watermark"),
});
