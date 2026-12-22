/**
 * Monitors (§4, §8.2): configuration, history and the dashboard's views of
 * it — the overview, latency percentiles and daily uptime bars (§9).
 */
import {
  CHECK_OUTCOMES,
  ERROR_CLASSES,
  HTTP_METHODS,
  INCIDENT_SEVERITIES,
  KEYWORD_MATCHES,
  MONITOR_STATUSES,
  MONITOR_TYPES,
} from "@sentinel/core/domain";
import { z } from "zod";
import { incidentSchema } from "./incidents.js";
import { DEFAULT_PAGE_SIZE, pageQuerySchema, timestampSchema } from "./primitives.js";

/** v1 probes from one region (§12 puts multi-region out of scope). */
export const REGIONS = ["default"] as const;

// ─── Settings ────────────────────────────────────────────────────────────────

const headerName = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/, {
  error: "must be a valid HTTP header name",
});

export const monitorSettingFields = {
  name: z.string().trim().min(1).max(200),
  type: z.enum(MONITOR_TYPES),
  target: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .describe("A URL for http and keyword monitors; host:port for tcp; a host for ssl."),
  method: z.enum(HTTP_METHODS),
  headers: z
    .record(headerName, z.string().max(8192))
    .refine((value) => Object.keys(value).length <= 50, { error: "at most 50 headers" }),
  body: z.string().max(32_768).nullable(),
  expectedStatusCodes: z.array(z.int().min(100).max(599)).min(1).max(50),
  keyword: z.string().min(1).max(1024).nullable(),
  keywordMatch: z.enum(KEYWORD_MATCHES).nullable(),
  intervalSeconds: z.int().min(30).max(86_400),
  timeoutMs: z.int().min(1).max(30_000),
  degradedLatencyMs: z.int().positive().max(30_000).nullable(),
  failureThreshold: z.int().min(1).max(100),
  recoveryThreshold: z.int().min(1).max(100),
  sslWarnDays: z.int().min(1).max(365),
  followRedirects: z.boolean(),
  verifyTls: z.boolean(),
  regions: z.array(z.enum(REGIONS)).min(1).max(REGIONS.length),
  enabled: z.boolean(),
};

/** What a probe needs, with the defaults a new monitor gets. */
const probeSettingFields = {
  type: monitorSettingFields.type,
  target: monitorSettingFields.target,
  method: monitorSettingFields.method.default("GET"),
  headers: monitorSettingFields.headers.default({}),
  body: monitorSettingFields.body.default(null),
  expectedStatusCodes: monitorSettingFields.expectedStatusCodes.default([200]),
  keyword: monitorSettingFields.keyword.default(null),
  keywordMatch: monitorSettingFields.keywordMatch.default(null),
  timeoutMs: monitorSettingFields.timeoutMs.default(10_000),
  degradedLatencyMs: monitorSettingFields.degradedLatencyMs.default(null),
  sslWarnDays: monitorSettingFields.sslWarnDays.default(14),
  followRedirects: monitorSettingFields.followRedirects.default(true),
  verifyTls: monitorSettingFields.verifyTls.default(true),
};

export const channelLinksSchema = z
  .array(
    z.object({
      channelId: z.uuid(),
      minSeverity: z
        .enum(INCIDENT_SEVERITIES)
        .default("degraded")
        .describe("`down` to be told only of outages; `degraded` for slowness too."),
    }),
  )
  .max(20)
  .refine((links) => new Set(links.map((link) => link.channelId)).size === links.length, {
    error: "each channel may appear once",
  })
  .describe("Replaces the channels this monitor notifies.");

export const createMonitorBodySchema = z.object({
  projectId: z.uuid(),
  name: monitorSettingFields.name,
  ...probeSettingFields,
  intervalSeconds: monitorSettingFields.intervalSeconds,
  failureThreshold: monitorSettingFields.failureThreshold.default(3),
  recoveryThreshold: monitorSettingFields.recoveryThreshold.default(2),
  regions: monitorSettingFields.regions.default(["default"]),
  enabled: monitorSettingFields.enabled.default(true),
  channels: channelLinksSchema.default([]),
});

export const patchMonitorBodySchema = z
  .object(monitorSettingFields)
  .partial()
  .extend({ channels: channelLinksSchema.optional() });

export const pauseMonitorBodySchema = z.object({ until: timestampSchema });

/** Settings to try before saving: the probe runs once and nothing is recorded. */
export const probeTestBodySchema = z.object(probeSettingFields);

// ─── Resources ───────────────────────────────────────────────────────────────

export const channelLinkSchema = z.object({
  channelId: z.uuid(),
  minSeverity: z.enum(INCIDENT_SEVERITIES),
});

export const monitorSchema = z
  .object({
    id: z.uuid(),
    projectId: z.uuid(),
    name: z.string(),
    type: z.enum(MONITOR_TYPES),
    target: z.string(),
    method: z.string(),
    headers: z.record(z.string(), z.string()),
    body: z.string().nullable(),
    expectedStatusCodes: z.array(z.int()),
    keyword: z.string().nullable(),
    keywordMatch: z.enum(KEYWORD_MATCHES).nullable(),
    intervalSeconds: z.int(),
    timeoutMs: z.int(),
    degradedLatencyMs: z.int().nullable(),
    failureThreshold: z.int(),
    recoveryThreshold: z.int(),
    sslWarnDays: z.int(),
    followRedirects: z.boolean(),
    verifyTls: z.boolean(),
    regions: z.array(z.string()),
    enabled: z.boolean(),
    status: z.enum(MONITOR_STATUSES),
    pausedUntil: timestampSchema.nullable(),
    flappingUntil: timestampSchema.nullable(),
    lastCheckedAt: timestampSchema.nullable(),
    nextRunAt: timestampSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .meta({ id: "Monitor" });

export const monitorDetailSchema = monitorSchema
  .extend({ channels: z.array(channelLinkSchema) })
  .meta({ id: "MonitorDetail" });

export const checkNowResponseSchema = z.object({
  runId: z.string(),
  scheduledFor: timestampSchema,
  regions: z.array(z.string()),
});

const timingsSchema = z.object({
  dnsMs: z.int().nullable(),
  connectMs: z.int().nullable(),
  tlsMs: z.int().nullable(),
  ttfbMs: z.int().nullable(),
});

export const probeTestResultSchema = z
  .object({
    outcome: z
      .enum(CHECK_OUTCOMES)
      .describe("`degraded`: succeeded, but slower than degradedLatencyMs."),
    statusCode: z.int().nullable(),
    latencyMs: z.int().nullable(),
    timings: timingsSchema,
    errorClass: z.enum(ERROR_CLASSES).nullable(),
    message: z.string().nullable().describe("Why the check failed; null on success."),
    tlsExpiresAt: timestampSchema.nullable(),
  })
  .meta({ id: "ProbeTestResult" });

// ─── History ─────────────────────────────────────────────────────────────────

export const checkResultSchema = z
  .object({
    scheduledFor: timestampSchema,
    executedAt: timestampSchema,
    region: z.string(),
    outcome: z.enum(CHECK_OUTCOMES),
    statusCode: z.int().nullable(),
    latencyMs: z.int().nullable(),
    dnsMs: z.int().nullable(),
    connectMs: z.int().nullable(),
    tlsMs: z.int().nullable(),
    ttfbMs: z.int().nullable(),
    errorClass: z.enum(ERROR_CLASSES).nullable(),
    errorMessage: z.string().nullable(),
    tlsExpiresAt: timestampSchema.nullable(),
  })
  .meta({ id: "CheckResult" });

export const rollupSchema = z
  .object({
    bucket: timestampSchema,
    region: z.string(),
    total: z.int(),
    successCount: z.int(),
    degradedCount: z.int(),
    failureCount: z.int(),
    p50Ms: z.number().nullable(),
    p95Ms: z.number().nullable(),
    p99Ms: z.number().nullable(),
    minMs: z.int().nullable(),
    maxMs: z.int().nullable(),
  })
  .meta({ id: "Rollup" });

export const RESOLUTIONS = ["raw", "hourly", "daily"] as const;

export const resultsQuerySchema = z.object({
  from: timestampSchema.optional().describe("Default: 24 hours before `to`."),
  to: timestampSchema.optional().describe("Default: now."),
  resolution: z.enum(RESOLUTIONS).default("raw"),
  cursor: pageQuerySchema.shape.cursor.describe("raw only."),
  limit: z.coerce.number().int().min(1).max(1000).default(DEFAULT_PAGE_SIZE).describe("raw only."),
});

export const resultsResponseSchema = z
  .object({
    resolution: z.enum(RESOLUTIONS),
    from: timestampSchema,
    to: timestampSchema,
    results: z.array(checkResultSchema).describe("raw: newest first, paged."),
    rollups: z.array(rollupSchema).describe("hourly and daily: oldest first, whole range."),
    nextCursor: z.string().nullable(),
  })
  .meta({ id: "MonitorResults" });

export const uptimeQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
});

export const uptimeSchema = z
  .object({
    days: z.int(),
    total: z.int(),
    successCount: z.int(),
    degradedCount: z.int(),
    failureCount: z.int(),
    uptime: z
      .number()
      .nullable()
      .describe("(success + degraded) / total over the window; null before any data is rolled up."),
  })
  .meta({ id: "Uptime" });

/** Counts of checks in one time bucket. */
export const outcomeCountsSchema = z.object({
  total: z.int(),
  successCount: z.int(),
  degradedCount: z.int(),
  failureCount: z.int(),
});

/** The chart ranges of §9.1, each with its own bucket size and source. */
export const LATENCY_RANGES = ["1h", "24h", "7d", "30d", "90d"] as const;
export type LatencyRange = (typeof LATENCY_RANGES)[number];

export const latencyQuerySchema = z.object({
  range: z.enum(LATENCY_RANGES).default("24h"),
});

export const latencyPointSchema = outcomeCountsSchema.extend({
  bucket: timestampSchema,
  p50Ms: z.number().nullable(),
  p95Ms: z.number().nullable(),
  p99Ms: z.number().nullable(),
});

export const latencySeriesSchema = z
  .object({
    range: z.enum(LATENCY_RANGES),
    from: timestampSchema,
    to: timestampSchema,
    bucketSeconds: z.int(),
    source: z
      .enum(RESOLUTIONS)
      .describe("raw: computed from individual checks; hourly/daily: read from rollups."),
    points: z
      .array(latencyPointSchema)
      .describe("Oldest first; buckets without checks are absent."),
  })
  .meta({ id: "LatencySeries" });

export const dailyQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(90).default(90),
});

export const dailyBarSchema = outcomeCountsSchema.extend({ day: timestampSchema });

export const dailyBarsSchema = z
  .object({
    days: z.int(),
    bars: z
      .array(dailyBarSchema)
      .describe("One per UTC day, oldest first, today last; total 0 means no data."),
  })
  .meta({ id: "DailyBars" });

// ─── Overview (§9.1 "/") ─────────────────────────────────────────────────────

export const lastCheckSchema = z.object({
  executedAt: timestampSchema,
  outcome: z.enum(CHECK_OUTCOMES),
  statusCode: z.int().nullable(),
  latencyMs: z.int().nullable(),
  errorClass: z.enum(ERROR_CLASSES).nullable(),
});

export const hourBucketSchema = outcomeCountsSchema.extend({
  hour: timestampSchema,
  p95Ms: z.number().nullable().describe("Null when no check in the hour recorded a latency."),
});

export const overviewMonitorSchema = z.object({
  monitor: monitorSchema,
  project: z.object({ id: z.uuid(), name: z.string() }),
  lastCheck: lastCheckSchema.nullable(),
  hours: z
    .array(hourBucketSchema)
    .describe("The last 24 hours, oldest first, the current hour last; total 0 means no data."),
  uptime24h: z.number().nullable(),
  p95Ms24h: z.number().nullable(),
});

export const overviewSchema = z
  .object({
    monitors: z.array(overviewMonitorSchema),
    openIncidents: z.array(
      z.object({ incident: incidentSchema, monitor: z.object({ id: z.uuid(), name: z.string() }) }),
    ),
  })
  .meta({ id: "Overview" });

export type Monitor = z.infer<typeof monitorSchema>;
export type MonitorDetail = z.infer<typeof monitorDetailSchema>;
export type CheckResult = z.infer<typeof checkResultSchema>;
export type ProbeTestResult = z.infer<typeof probeTestResultSchema>;
export type LatencySeries = z.infer<typeof latencySeriesSchema>;
export type DailyBars = z.infer<typeof dailyBarsSchema>;
export type Overview = z.infer<typeof overviewSchema>;
export type OverviewMonitor = z.infer<typeof overviewMonitorSchema>;
export type CreateMonitorInput = z.input<typeof createMonitorBodySchema>;
