/**
 * Monitors (§4, §8.2): configuration, pause/resume, an out-of-band check, and
 * history — raw results, hourly/daily rollups, uptime and incidents.
 *
 * A monitor is accepted only if the worker could probe it: the merged
 * settings are run through the same monitor-to-probe mapping the worker uses
 * (`monitorProbeDefinition`), so header, target and body rules live in one
 * place. SSRF is enforced where the request is made — at probe time, after
 * DNS resolution (§4.3) — because a hostname that is public today can point
 * at 127.0.0.1 tomorrow; checking it here would only give false comfort.
 */
import { HTTP_METHODS } from "@sentinel/core";
import {
  audit,
  channels,
  monitors,
  projects,
  results,
  type CheckResult,
  type Monitor,
  type MonitorChannelLink,
  type RollupRow,
} from "@sentinel/db";
import {
  monitorProbeDefinition,
  type MonitorProbeSettings,
  type ProbeDefinition,
} from "@sentinel/probe";
import { probeJobMonitorSchema, runIdFor, type ProbeJob } from "@sentinel/queue";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import type { checkResultSchema, rollupSchema } from "@sentinel/contract";
import {
  checkNowResponseSchema,
  createMonitorBodySchema,
  emptySchema,
  idParamsSchema,
  incidentPageQuerySchema,
  incidentSchema,
  listOf,
  monitorDetailSchema,
  monitorSchema,
  pageOf as pageSchemaOf,
  patchMonitorBodySchema,
  pauseMonitorBodySchema,
  REGIONS,
  resultsQuerySchema,
  resultsResponseSchema,
  uptimeQuerySchema,
  uptimeSchema,
} from "@sentinel/contract";
import { z } from "zod";
import { requireAuth, type AppDeps } from "../context.js";
import { decodeCursor, pageOf, timeIdCursorSchema } from "../pagination.js";
import { notFound, Problem } from "../problems.js";
import { enforceRateLimit, RATE_LIMITS } from "../rate-limit.js";
import { compact, responses } from "../schemas.js";
import { incidentPage } from "./incidents.js";

const DAY_MS = 86_400_000;
/** Longest range per resolution: bounds every history query by an index range. */
const MAX_RANGE_MS = { raw: 7 * DAY_MS, hourly: 90 * DAY_MS, daily: 400 * DAY_MS } as const;
const MAX_PAUSE_MS = 365 * DAY_MS;

type Settings = Omit<z.output<typeof createMonitorBodySchema>, "projectId" | "channels">;

/**
 * Cross-field rules, then the worker's own mapping: a saved monitor is a
 * probeable one, and a tested one is probed exactly as the worker would.
 * (timeout <= interval needs no check: the shortest interval, 30 s, equals
 * the longest timeout.)
 */
export function probeDefinitionFor(settings: MonitorProbeSettings): ProbeDefinition {
  const errors: { path: string; message: string }[] = [];
  if (
    settings.type === "keyword" &&
    (settings.keyword === null || settings.keywordMatch === null)
  ) {
    errors.push({
      path: "body.keyword",
      message: "keyword monitors need both keyword and keywordMatch",
    });
  }
  if (errors.length === 0) {
    const definition = monitorProbeDefinition(settings);
    if (definition.ok) return definition.value;
    errors.push({ path: "body", message: definition.error });
  }
  throw new Problem("validation", "These monitor settings cannot be probed.", { errors });
}

function settingsOf(monitor: Monitor): Settings {
  return {
    name: monitor.name,
    type: monitor.type,
    target: monitor.target,
    method: z.enum(HTTP_METHODS).parse(monitor.method),
    headers: monitor.headers,
    body: monitor.body,
    expectedStatusCodes: monitor.expectedStatusCodes,
    keyword: monitor.keyword,
    keywordMatch: monitor.keywordMatch,
    intervalSeconds: monitor.intervalSeconds,
    timeoutMs: monitor.timeoutMs,
    degradedLatencyMs: monitor.degradedLatencyMs,
    failureThreshold: monitor.failureThreshold,
    recoveryThreshold: monitor.recoveryThreshold,
    sslWarnDays: monitor.sslWarnDays,
    followRedirects: monitor.followRedirects,
    verifyTls: monitor.verifyTls,
    regions: z.array(z.enum(REGIONS)).parse(monitor.regions),
    enabled: monitor.enabled,
  };
}

// ─── Output ──────────────────────────────────────────────────────────────────

export function toMonitor(monitor: Monitor): z.infer<typeof monitorSchema> {
  return {
    id: monitor.id,
    projectId: monitor.projectId,
    name: monitor.name,
    type: monitor.type,
    target: monitor.target,
    method: monitor.method,
    headers: monitor.headers,
    body: monitor.body,
    expectedStatusCodes: monitor.expectedStatusCodes,
    keyword: monitor.keyword,
    keywordMatch: monitor.keywordMatch,
    intervalSeconds: monitor.intervalSeconds,
    timeoutMs: monitor.timeoutMs,
    degradedLatencyMs: monitor.degradedLatencyMs,
    failureThreshold: monitor.failureThreshold,
    recoveryThreshold: monitor.recoveryThreshold,
    sslWarnDays: monitor.sslWarnDays,
    followRedirects: monitor.followRedirects,
    verifyTls: monitor.verifyTls,
    regions: monitor.regions,
    enabled: monitor.enabled,
    status: monitor.currentStatus,
    pausedUntil: monitor.pausedUntil,
    flappingUntil: monitor.flappingUntil,
    lastCheckedAt: monitor.lastCheckedAt,
    nextRunAt: monitor.nextRunAt,
    createdAt: monitor.createdAt,
    updatedAt: monitor.updatedAt,
  };
}

function toDetail(monitor: Monitor, links: readonly MonitorChannelLink[]) {
  return { ...toMonitor(monitor), channels: [...links] };
}

function toCheckResult(row: CheckResult): z.infer<typeof checkResultSchema> {
  return {
    scheduledFor: row.scheduledFor,
    executedAt: row.executedAt,
    region: row.region,
    outcome: row.outcome,
    statusCode: row.statusCode,
    latencyMs: row.latencyMs,
    dnsMs: row.dnsMs,
    connectMs: row.connectMs,
    tlsMs: row.tlsMs,
    ttfbMs: row.ttfbMs,
    errorClass: row.errorClass,
    errorMessage: row.errorMessage,
    tlsExpiresAt: row.tlsExpiresAt,
  };
}

function toRollup(row: RollupRow): z.infer<typeof rollupSchema> {
  return {
    bucket: row.bucket,
    region: row.region,
    total: row.total,
    successCount: row.successCount,
    degradedCount: row.degradedCount,
    failureCount: row.failureCount,
    p50Ms: row.p50Ms,
    p95Ms: row.p95Ms,
    p99Ms: row.p99Ms,
    minMs: row.minMs,
    maxMs: row.maxMs,
  };
}

// ─── Routes ──────────────────────────────────────────────────────────────────

export function monitorRoutes(deps: AppDeps): FastifyPluginCallbackZod {
  const { db } = deps.database;

  async function ownedMonitor(userId: string, id: string): Promise<Monitor> {
    const monitor = await monitors.findMonitorForUser(db, userId, id);
    if (monitor === null) throw notFound("monitor");
    return monitor;
  }

  function unknownChannel(channelId: string): Problem {
    return new Problem("validation", "A channel in `channels` does not exist in your account.", {
      errors: [{ path: "body.channels", message: `unknown channel ${channelId}` }],
    });
  }

  return (app, _options, done) => {
    app.get(
      "/projects/:id/monitors",
      {
        schema: {
          tags: ["monitors"],
          summary: "List a project's monitors",
          params: idParamsSchema,
          response: responses({ 200: listOf(monitorSchema) }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const project = await projects.findProjectForUser(db, user.id, request.params.id);
        if (project === null) throw notFound("project");
        const rows = await monitors.listMonitorsForProject(db, project.id);
        return { items: rows.map(toMonitor) };
      },
    );

    app.post(
      "/monitors",
      {
        schema: {
          tags: ["monitors"],
          summary: "Create a monitor",
          body: createMonitorBodySchema,
          response: responses({ 201: monitorDetailSchema }),
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        const { projectId, channels: links, ...settings } = request.body;
        const project = await projects.findProjectForUser(db, user.id, projectId);
        if (project === null) throw notFound("project");
        probeDefinitionFor(settings);

        const created = await db.transaction(async (tx) => {
          const monitor = await monitors.createMonitor(
            tx,
            { projectId: project.id, ...settings },
            deps.now(),
          );
          const linked = await channels.setMonitorChannels(tx, monitor.id, links);
          if (!linked.ok) throw unknownChannel(linked.error.channelId);
          return toDetail(monitor, linked.value);
        });
        return reply.code(201).send(created);
      },
    );

    app.get(
      "/monitors/:id",
      {
        schema: {
          tags: ["monitors"],
          summary: "A monitor with its notification channels",
          params: idParamsSchema,
          response: responses({ 200: monitorDetailSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const monitor = await ownedMonitor(user.id, request.params.id);
        return toDetail(monitor, await channels.listMonitorChannelLinks(db, monitor.id));
      },
    );

    app.patch(
      "/monitors/:id",
      {
        schema: {
          tags: ["monitors"],
          summary: "Change a monitor's settings or channels",
          params: idParamsSchema,
          body: patchMonitorBodySchema,
          response: responses({ 200: monitorDetailSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const current = await ownedMonitor(user.id, request.params.id);
        const { channels: links, ...rest } = request.body;
        const patch = compact(rest);
        probeDefinitionFor({ ...settingsOf(current), ...patch });

        return db.transaction(async (tx) => {
          const updated = await monitors.updateMonitor(tx, current.id, patch, deps.now());
          if (updated === null) throw notFound("monitor");
          if (links === undefined) {
            return toDetail(updated, await channels.listMonitorChannelLinks(tx, updated.id));
          }
          const linked = await channels.setMonitorChannels(tx, updated.id, links);
          if (!linked.ok) throw unknownChannel(linked.error.channelId);
          return toDetail(updated, linked.value);
        });
      },
    );

    app.delete(
      "/monitors/:id",
      {
        schema: {
          tags: ["monitors"],
          summary: "Delete a monitor with its history and incidents",
          params: idParamsSchema,
          response: responses({ 204: emptySchema }),
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        const monitor = await ownedMonitor(user.id, request.params.id);
        await monitors.deleteMonitor(db, monitor.id);
        await audit.recordAudit(db, {
          userId: user.id,
          action: "monitor.deleted",
          entityType: "monitor",
          entityId: monitor.id,
          metadata: { name: monitor.name, target: monitor.target },
          ip: request.ip,
        });
        return reply.code(204).send(null);
      },
    );

    app.post(
      "/monitors/:id/pause",
      {
        schema: {
          tags: ["monitors"],
          summary: "Pause checks and notifications until a time",
          params: idParamsSchema,
          body: pauseMonitorBodySchema,
          response: responses({ 200: monitorSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const monitor = await ownedMonitor(user.id, request.params.id);
        const { until } = request.body;
        const now = deps.now().getTime();
        if (until.getTime() <= now || until.getTime() > now + MAX_PAUSE_MS) {
          throw new Problem("validation", "Pause until a time in the next year.", {
            errors: [{ path: "body.until", message: "must be in the future, within a year" }],
          });
        }
        const paused = await monitors.pauseMonitor(db, monitor.id, until);
        if (paused === null) throw notFound("monitor");
        return toMonitor(paused);
      },
    );

    app.post(
      "/monitors/:id/resume",
      {
        schema: {
          tags: ["monitors"],
          summary: "Resume a paused monitor from a clean state",
          params: idParamsSchema,
          response: responses({ 200: monitorSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const monitor = await ownedMonitor(user.id, request.params.id);
        const resumed = await monitors.resumeMonitor(db, monitor.id, deps.now());
        if (resumed === null) throw notFound("monitor");
        return toMonitor(resumed);
      },
    );

    app.post(
      "/monitors/:id/check-now",
      {
        schema: {
          tags: ["monitors"],
          summary: "Run a check now, outside the schedule",
          description:
            "Enqueues one probe per region. The result is recorded and evaluated like any scheduled run.",
          params: idParamsSchema,
          response: responses({ 202: checkNowResponseSchema }),
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        const monitor = await ownedMonitor(user.id, request.params.id);
        if (!monitor.enabled || monitor.currentStatus === "PAUSED") {
          throw new Problem("conflict", "This monitor is paused or disabled; resume it first.");
        }
        await enforceRateLimit(deps, reply, RATE_LIMITS.checkNow, monitor.id);

        const now = deps.now();
        const runId = runIdFor(monitor.id, now);
        const settings = probeJobMonitorSchema.parse({
          type: monitor.type,
          target: monitor.target,
          method: monitor.method,
          headers: monitor.headers,
          body: monitor.body,
          expectedStatusCodes: monitor.expectedStatusCodes,
          keyword: monitor.keyword,
          keywordMatch: monitor.keywordMatch,
          timeoutMs: monitor.timeoutMs,
          followRedirects: monitor.followRedirects,
          verifyTls: monitor.verifyTls,
          sslWarnDays: monitor.sslWarnDays,
        });
        const jobs: ProbeJob[] = monitor.regions.map((region) => ({
          runId,
          monitorId: monitor.id,
          scheduledFor: now.toISOString(),
          region,
          dispatchedAt: now.toISOString(),
          monitor: settings,
        }));
        await deps.probeJobs.addMany(jobs);
        request.log.info({ monitorId: monitor.id, runId }, "out-of-band check enqueued");
        return reply.code(202).send({ runId, scheduledFor: now, regions: monitor.regions });
      },
    );

    app.get(
      "/monitors/:id/results",
      {
        schema: {
          tags: ["monitors"],
          summary: "Check results, raw or rolled up",
          description: `Ranges are capped: raw 7 days, hourly 90 days, daily 400 days.`,
          params: idParamsSchema,
          querystring: resultsQuerySchema,
          response: responses({ 200: resultsResponseSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const monitor = await ownedMonitor(user.id, request.params.id);
        const { resolution, limit, cursor } = request.query;
        const to = request.query.to ?? deps.now();
        const from = request.query.from ?? new Date(to.getTime() - DAY_MS);
        if (
          from.getTime() >= to.getTime() ||
          to.getTime() - from.getTime() > MAX_RANGE_MS[resolution]
        ) {
          throw new Problem("validation", "The range is empty or too long for this resolution.", {
            errors: [
              {
                path: "querystring.from",
                message: `must precede \`to\` by at most ${String(MAX_RANGE_MS[resolution] / DAY_MS)} days`,
              },
            ],
          });
        }
        if (resolution !== "raw") {
          const rows = await results.listRollups(db, monitor.id, resolution, from, to);
          return {
            resolution,
            from,
            to,
            results: [],
            rollups: rows.map(toRollup),
            nextCursor: null,
          };
        }
        const position =
          cursor === undefined ? undefined : decodeCursor(timeIdCursorSchema, cursor);
        const rows = await results.listRawResults(db, monitor.id, {
          from,
          to,
          limit: limit + 1,
          ...(position === undefined
            ? {}
            : { before: { scheduledFor: new Date(position.at), region: position.id } }),
        });
        const page = pageOf(rows, limit, (row) => ({
          at: row.scheduledFor.toISOString(),
          id: row.region,
        }));
        return {
          resolution,
          from,
          to,
          results: page.items.map(toCheckResult),
          rollups: [],
          nextCursor: page.nextCursor,
        };
      },
    );

    app.get(
      "/monitors/:id/uptime",
      {
        schema: {
          tags: ["monitors"],
          summary: "Uptime over the last N days, from daily rollups",
          params: idParamsSchema,
          querystring: uptimeQuerySchema,
          response: responses({ 200: uptimeSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const monitor = await ownedMonitor(user.id, request.params.id);
        return results.uptimeSummary(db, monitor.id, request.query.days, deps.now());
      },
    );

    app.get(
      "/monitors/:id/incidents",
      {
        schema: {
          tags: ["monitors"],
          summary: "A monitor's incidents, newest first",
          params: idParamsSchema,
          querystring: incidentPageQuerySchema,
          response: responses({ 200: pageSchemaOf(incidentSchema) }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const monitor = await ownedMonitor(user.id, request.params.id);
        return incidentPage(deps, user.id, request.query, monitor.id);
      },
    );
    done();
  };
}
