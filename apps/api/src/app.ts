/**
 * The Sentinel API (§8): a Fastify app whose routes are typed and validated
 * by Zod schemas that also generate its OpenAPI document.
 *
 *   /health, /ready, /metrics   operations (§11.3), outside the versioned API
 *   /api/v1/...                 the REST API, session-authenticated
 *   /api/v1/openapi.json        the generated OpenAPI 3.1 document
 *
 * Cross-cutting behaviour lives here: request ids, one structured log line
 * per request, latency metrics, session resolution, rate limits and
 * problem+json errors. Routes only describe resources.
 */
import { randomUUID } from "node:crypto";
import cookie from "@fastify/cookie";
import swagger from "@fastify/swagger";
import { health } from "@sentinel/db";
import { checkReadiness, renderMetrics } from "@sentinel/observability";
import Fastify, {
  LogController,
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type RawReplyDefaultExpression,
  type RawRequestDefaultExpression,
  type RawServerDefault,
} from "fastify";
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  jsonSchemaTransformObject,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import type { AppDeps } from "./context.js";
import {
  Problem,
  PROBLEM_CONTENT_TYPE,
  problemBody,
  type FieldError,
  type ProblemKind,
} from "./problems.js";
import { enforceRateLimit, RATE_LIMITS } from "./rate-limit.js";
import { authRoutes } from "./routes/auth.js";
import { channelRoutes } from "./routes/channels.js";
import { incidentRoutes } from "./routes/incidents.js";
import { maintenanceRoutes } from "./routes/maintenance.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { monitorRoutes } from "./routes/monitors.js";
import { projectRoutes } from "./routes/projects.js";
import { publicStatusRoutes } from "./routes/public-status.js";
import { statusPageRoutes } from "./routes/status-pages.js";
import { resolveSession, SESSION_COOKIE } from "./session.js";
import { assessPipeline } from "./pipeline-health.js";
import { wantsDashboard } from "./web-app.js";

export type { AppDeps, ApiSettings } from "./context.js";
export { RateLimiter, RATE_LIMITS } from "./rate-limit.js";
export { SESSION_COOKIE } from "./session.js";

export const API_PREFIX = "/api/v1";
/** JSON bodies here are small: the largest is a monitor with headers and a request body. */
const BODY_LIMIT_BYTES = 64 * 1024;
const READINESS_TIMEOUT_MS = 2_000;
/** Incoming ids worth echoing: short and log-safe. Anything else is replaced. */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function requestIdFor(request: { headers: Record<string, string | string[] | undefined> }): string {
  const incoming = request.headers["x-request-id"];
  return typeof incoming === "string" && REQUEST_ID_PATTERN.test(incoming)
    ? incoming
    : randomUUID();
}

function fieldErrors(error: FastifyError): FieldError[] {
  const context = error.validationContext ?? "body";
  return (error.validation ?? []).map((issue) => {
    const path = issue.instancePath.split("/").filter((segment) => segment !== "");
    return { path: [context, ...path].join("."), message: issue.message ?? "is invalid" };
  });
}

/** Fastify's own 4xx errors (malformed JSON, wrong content type, huge body) as problems. */
function frameworkProblem(error: FastifyError): Problem | null {
  const status = error.statusCode ?? 500;
  if (status < 400 || status >= 500) return null;
  const kinds: Partial<Record<number, ProblemKind>> = {
    404: "not_found",
    413: "payload_too_large",
    415: "unsupported_media_type",
  };
  return new Problem(kinds[status] ?? "bad_request", error.message);
}

function sendProblem(request: FastifyRequest, reply: FastifyReply, problem: Problem): void {
  if (problem.retryAfterSeconds !== undefined) {
    reply.header("retry-after", String(problem.retryAfterSeconds));
  }
  void reply
    .code(problem.status)
    .type(PROBLEM_CONTENT_TYPE)
    .send(problemBody(problem, request.url));
}

/**
 * The configured server. Named rather than inferred: the inferred type
 * reaches pino's Logger through a path declaration emit can't name under
 * pnpm's isolated node_modules (TS2883).
 */
export type App = FastifyInstance<
  RawServerDefault,
  RawRequestDefaultExpression,
  RawReplyDefaultExpression,
  AppDeps["logger"],
  ZodTypeProvider
>;

export async function buildApp(deps: AppDeps): Promise<App> {
  const { logger, metrics } = deps;
  const app = Fastify({
    loggerInstance: logger,
    // One line per request, written in onResponse below, instead of Fastify's two.
    logController: new LogController({
      disableRequestLogging: true,
      requestIdLogLabel: "requestId",
    }),
    genReqId: requestIdFor,
    // Hop 0 is the socket peer; trusting n hops reads the client n entries back.
    trustProxy: (_address: string, hop: number) => hop < deps.settings.trustProxyHops,
    bodyLimit: BODY_LIMIT_BYTES,
    routerOptions: { ignoreTrailingSlash: true },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest("auth", null);

  // JSON only: no form or text bodies, which is half of the CSRF defence (see session.ts).
  app.removeContentTypeParser("text/plain");

  await app.register(cookie);

  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });
  app.addHook("onResponse", async (request, reply) => {
    const route = request.routeOptions.url ?? "unmatched";
    const durationMs = reply.elapsedTime;
    metrics.httpRequestDuration.observe(
      { method: request.method, route, status: String(reply.statusCode) },
      durationMs / 1000,
    );
    request.log.info(
      {
        method: request.method,
        route,
        status: reply.statusCode,
        durationMs: Math.round(durationMs * 10) / 10,
        userId: request.auth?.user.id,
      },
      "request completed",
    );
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof Problem) {
      sendProblem(request, reply, error);
      return;
    }
    if (hasZodFastifySchemaValidationErrors(error)) {
      const errors = fieldErrors(error);
      sendProblem(
        request,
        reply,
        new Problem("validation", `${String(errors.length)} field(s) are invalid.`, { errors }),
      );
      return;
    }
    const framework = frameworkProblem(error);
    if (framework !== null) {
      sendProblem(request, reply, framework);
      return;
    }
    request.log.error({ err: error }, "unhandled error");
    sendProblem(
      request,
      reply,
      new Problem("internal", `The error was logged with request id ${request.id}.`),
    );
  });

  const { web } = deps;
  if (web !== null) {
    for (const path of web.paths) {
      app.get(path, { schema: { hide: true } }, async (request, reply) => {
        await web.sendFile(request, reply, path);
        return reply;
      });
    }
  }

  app.setNotFoundHandler(async (request, reply) => {
    if (web !== null && wantsDashboard(request)) return web.sendIndex(request, reply);
    sendProblem(
      request,
      reply,
      new Problem("not_found", `There is no ${request.method} ${request.url.split("?")[0] ?? ""}.`),
    );
    return reply;
  });

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Sentinel API",
        version: "1.0.0",
        description:
          "Uptime monitoring, incidents and status pages. Errors are RFC 9457 problem details; lists that grow page by opaque cursor.",
      },
      servers: [{ url: "/" }],
      components: {
        securitySchemes: {
          session: { type: "apiKey", in: "cookie", name: SESSION_COOKIE },
        },
      },
      security: [{ session: [] }],
    },
    transform: jsonSchemaTransform,
    transformObject: jsonSchemaTransformObject,
  });

  // ─── Operations (§11.3) ──────────────────────────────────────────────────
  app.get("/health", { schema: { hide: true } }, (_request, reply) => reply.send({ status: "ok" }));
  app.get("/ready", { schema: { hide: true } }, async (_request, reply) => {
    const report = await checkReadiness(
      [
        { name: "postgres", check: () => deps.database.pool.query("SELECT 1") },
        { name: "redis", check: () => deps.redis.ping() },
      ],
      READINESS_TIMEOUT_MS,
    );
    return reply.code(report.ready ? 200 : 503).send(report);
  });
  app.get("/health/pipeline", { schema: { hide: true } }, async (_request, reply) => {
    const now = deps.now();
    const report = assessPipeline(await health.pipelineActivity(deps.database.db, now), now);
    return reply
      .code(report.status === "stale" ? 503 : 200)
      .header("cache-control", "no-store")
      .send(report);
  });
  app.get("/metrics", { schema: { hide: true } }, async (_request, reply) => {
    const rendered = await renderMetrics(metrics.registry);
    return reply.type(rendered.contentType).send(rendered.body);
  });

  // ─── Public status pages (§8.3): no session, no rate limit ───────────────
  await app.register(publicStatusRoutes(deps));

  // ─── The versioned API ───────────────────────────────────────────────────
  await app.register(
    async (api) => {
      api.addHook("onRequest", async (request, reply) => {
        request.auth = await resolveSession(deps, request, reply);
        // §8.4: 100/min per session when signed in, 300/min per IP otherwise.
        if (request.auth === null) {
          await enforceRateLimit(deps, reply, RATE_LIMITS.ip, request.ip);
        } else {
          await enforceRateLimit(deps, reply, RATE_LIMITS.session, request.auth.session.id);
        }
      });

      api.get("/openapi.json", { schema: { hide: true } }, (_request, reply) =>
        reply.send(app.swagger()),
      );

      await api.register(authRoutes(deps));
      await api.register(projectRoutes(deps));
      await api.register(monitorRoutes(deps));
      await api.register(dashboardRoutes(deps));
      await api.register(incidentRoutes(deps));
      await api.register(channelRoutes(deps));
      await api.register(statusPageRoutes(deps));
      await api.register(maintenanceRoutes(deps));
    },
    { prefix: API_PREFIX },
  );

  await app.ready();
  return app;
}
