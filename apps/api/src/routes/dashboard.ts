/**
 * The dashboard's views (§9.1): the overview, latency percentiles per chart
 * range, daily uptime bars, and "test this check now" for unsaved settings.
 *
 * Chart ranges follow retention (§7.3): up to 7 days are computed from raw
 * results with exact percentiles; 30 and 90 days read hourly and daily
 * rollups. Every range is aligned to its bucket size, so a polling chart
 * keeps stable buckets between refreshes.
 */
import { isSlow } from "@sentinel/core";
import { dashboard, incidents, monitors } from "@sentinel/db";
import { executeProbe, type ProbeOutcome } from "@sentinel/probe";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import type { LatencyRange, latencySeriesSchema, probeTestResultSchema } from "@sentinel/contract";
import {
  dailyBarsSchema,
  dailyQuerySchema,
  idParamsSchema,
  latencyQuerySchema,
  latencySeriesSchema as latencySeriesResponseSchema,
  overviewSchema,
  probeTestBodySchema,
  probeTestResultSchema as probeTestResponseSchema,
} from "@sentinel/contract";
import type { z } from "zod";
import { requireAuth, type AppDeps } from "../context.js";
import { notFound } from "../problems.js";
import { enforceRateLimit, RATE_LIMITS } from "../rate-limit.js";
import { responses } from "../schemas.js";
import { toIncident } from "./incidents.js";
import { probeDefinitionFor, toMonitor } from "./monitors.js";

const MINUTE_S = 60;
const HOUR_S = 3_600;
const DAY_S = 86_400;

/** Open incidents shown on the overview; one per monitor at most, so this is generous. */
const MAX_PINNED_INCIDENTS = 100;
/** Grace beyond the probe's own timeout before a test is abandoned. */
const PROBE_TEST_GRACE_MS = 5_000;

interface RangePlan {
  readonly bucketSeconds: number;
  readonly buckets: number;
  readonly source: "raw" | "hourly" | "daily";
}

/** Bucket size, count and source per range: 60, 96, 168, 720 and 90 points. */
export const RANGE_PLANS: Readonly<Record<LatencyRange, RangePlan>> = {
  "1h": { bucketSeconds: MINUTE_S, buckets: 60, source: "raw" },
  "24h": { bucketSeconds: 15 * MINUTE_S, buckets: 96, source: "raw" },
  "7d": { bucketSeconds: HOUR_S, buckets: 168, source: "raw" },
  "30d": { bucketSeconds: HOUR_S, buckets: 720, source: "hourly" },
  "90d": { bucketSeconds: DAY_S, buckets: 90, source: "daily" },
};

/** [from, to): `buckets` whole buckets ending with the one that holds `now`. */
export function rangeWindow(plan: RangePlan, now: Date): { from: Date; to: Date } {
  const bucketMs = plan.bucketSeconds * 1000;
  const to = Math.floor(now.getTime() / bucketMs) * bucketMs + bucketMs;
  return { from: new Date(to - plan.buckets * bucketMs), to: new Date(to) };
}

function toPoint(
  bucket: dashboard.LatencyBucket,
): z.infer<typeof latencySeriesSchema>["points"][number] {
  return {
    bucket: bucket.bucket,
    total: bucket.total,
    successCount: bucket.successCount,
    degradedCount: bucket.degradedCount,
    failureCount: bucket.failureCount,
    p50Ms: bucket.p50Ms,
    p95Ms: bucket.p95Ms,
    p99Ms: bucket.p99Ms,
  };
}

/** A probe outcome as the dashboard shows it, judged by the monitor's latency threshold. */
export function toProbeTestResult(
  outcome: ProbeOutcome,
  degradedLatencyMs: number | null,
): z.infer<typeof probeTestResultSchema> {
  const latencyMs = outcome.timings.totalMs ?? null;
  const common = {
    statusCode: outcome.statusCode,
    latencyMs,
    timings: {
      dnsMs: outcome.timings.dnsMs ?? null,
      connectMs: outcome.timings.connectMs ?? null,
      tlsMs: outcome.timings.tlsMs ?? null,
      ttfbMs: outcome.timings.ttfbMs ?? null,
    },
    tlsExpiresAt: outcome.tlsExpiresAt,
  };
  if (outcome.kind === "failure") {
    return {
      ...common,
      outcome: "failure",
      errorClass: outcome.errorClass,
      message: outcome.message,
    };
  }
  const slow = isSlow(latencyMs, { failureThreshold: 1, recoveryThreshold: 1, degradedLatencyMs });
  return { ...common, outcome: slow ? "degraded" : "success", errorClass: null, message: null };
}

export function dashboardRoutes(deps: AppDeps): FastifyPluginCallbackZod {
  const { db } = deps.database;

  async function ownedMonitorId(userId: string, id: string): Promise<string> {
    const monitor = await monitors.findMonitorForUser(db, userId, id);
    if (monitor === null) throw notFound("monitor");
    return monitor.id;
  }

  return (app, _options, done) => {
    app.get(
      "/overview",
      {
        schema: {
          tags: ["dashboard"],
          summary: "Every monitor with its last check and last 24 hours, and open incidents",
          response: responses({ 200: overviewSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const now = deps.now();
        const [entries, open] = await Promise.all([
          dashboard.overviewForUser(db, user.id, now),
          incidents.listIncidentsForUser(db, user.id, {
            status: "open",
            limit: MAX_PINNED_INCIDENTS,
          }),
        ]);
        const names = new Map(entries.map((entry) => [entry.monitor.id, entry.monitor.name]));
        return {
          monitors: entries.map((entry) => ({
            monitor: toMonitor(entry.monitor),
            project: entry.project,
            lastCheck: entry.lastCheck,
            hours: entry.hours,
            uptime24h: entry.uptime24h,
            p95Ms24h: entry.p95Ms24h,
          })),
          openIncidents: open.map((incident) => ({
            incident: toIncident(incident),
            monitor: { id: incident.monitorId, name: names.get(incident.monitorId) ?? "" },
          })),
        };
      },
    );

    app.get(
      "/monitors/:id/latency",
      {
        schema: {
          tags: ["dashboard"],
          summary: "Latency percentiles and outcomes for a chart range",
          params: idParamsSchema,
          querystring: latencyQuerySchema,
          response: responses({ 200: latencySeriesResponseSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const monitorId = await ownedMonitorId(user.id, request.params.id);
        const { range } = request.query;
        const plan = RANGE_PLANS[range];
        const { from, to } = rangeWindow(plan, deps.now());
        const buckets =
          plan.source === "raw"
            ? await dashboard.rawLatencySeries(db, monitorId, {
                from,
                to,
                bucketSeconds: plan.bucketSeconds,
              })
            : await dashboard.rollupLatencySeries(db, monitorId, plan.source, from, to);
        return {
          range,
          from,
          to,
          bucketSeconds: plan.bucketSeconds,
          source: plan.source,
          points: buckets.map(toPoint),
        };
      },
    );

    app.get(
      "/monitors/:id/daily",
      {
        schema: {
          tags: ["dashboard"],
          summary: "Checks per UTC day, for uptime bars",
          params: idParamsSchema,
          querystring: dailyQuerySchema,
          response: responses({ 200: dailyBarsSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const monitorId = await ownedMonitorId(user.id, request.params.id);
        const { days } = request.query;
        const bars = await dashboard.dailyBars(db, monitorId, days, deps.now());
        return { days, bars };
      },
    );

    app.post(
      "/monitors/test",
      {
        schema: {
          tags: ["dashboard"],
          summary: "Run a check with unsaved settings; nothing is recorded",
          body: probeTestBodySchema,
          response: responses({ 200: probeTestResponseSchema }),
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        const settings = request.body;
        const definition = probeDefinitionFor(settings);
        // The API makes the request itself, so it is limited like a check-now.
        await enforceRateLimit(deps, reply, RATE_LIMITS.probeTest, user.id);

        // A client that gives up stops the probe; the response closing first means it did.
        const controller = new AbortController();
        const onClose = () => {
          if (!reply.raw.writableEnded) controller.abort();
        };
        reply.raw.once("close", onClose);
        const signal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(settings.timeoutMs + PROBE_TEST_GRACE_MS),
        ]);
        try {
          const outcome = await executeProbe(definition, signal, deps.probe);
          return toProbeTestResult(outcome, settings.degradedLatencyMs);
        } finally {
          reply.raw.off("close", onClose);
        }
      },
    );

    done();
  };
}
