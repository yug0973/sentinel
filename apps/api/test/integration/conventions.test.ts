/**
 * Operations endpoints (§11.3) and the conventions every route shares
 * (§8.4): request ids, problem+json errors, JSON-only bodies, and an OpenAPI
 * document that validates.
 */
import SwaggerParser from "@apidevtools/swagger-parser";
import type { TestDatabase } from "@sentinel/db/testing";
import { Redis } from "ioredis";
import type { OpenAPIV3_1 } from "openapi-types";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, signUp, startHarness, type Harness } from "../support/harness.js";

let database: TestDatabase;
let harness: Harness;

beforeAll(async () => {
  database = await openDatabase();
  harness = await startHarness(database);
});
afterAll(async () => {
  await harness.close();
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
});

describe("operations endpoints", () => {
  it("/health answers 200 without touching dependencies", async () => {
    const response = await harness.app.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
  });

  it("/ready checks Postgres and Redis", async () => {
    const response = await harness.app.inject({ method: "GET", url: "/ready" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ready: true, checks: { postgres: "ok", redis: "ok" } });
  });

  it("/ready answers 503 and names the failed dependency when Redis is down", async () => {
    // Nothing listens on port 1; ioredis gives up at once instead of queueing.
    const deadRedis = new Redis({
      port: 1,
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    });
    deadRedis.on("error", () => undefined);
    const broken = await startHarness(database, { redis: deadRedis });
    try {
      const response = await broken.app.inject({ method: "GET", url: "/ready" });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({
        ready: false,
        checks: { postgres: "ok", redis: "failed" },
      });
    } finally {
      await broken.close();
      deadRedis.disconnect();
    }
  });

  it("/metrics exposes request latency by route pattern, never by raw URL", async () => {
    const { cookie } = await signUp(harness.app);
    await harness.app.inject({
      method: "GET",
      url: "/api/v1/monitors/7a1d4c2e-5b3f-4e6a-8c9d-0e1f2a3b4c5d",
      headers: { cookie },
    });
    const response = await harness.app.inject({ method: "GET", url: "/metrics" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/plain");
    expect(response.body).toContain(
      'sentinel_http_request_duration_seconds_count{service="api",method="GET",route="/api/v1/monitors/:id",status="404"} 1',
    );
    expect(response.body).not.toContain("7a1d4c2e-5b3f-4e6a-8c9d-0e1f2a3b4c5d");
  });
});

describe("request ids", () => {
  it("generates an X-Request-Id for every response", async () => {
    const response = await harness.app.inject({ method: "GET", url: "/health" });
    expect(response.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("echoes a well-formed incoming id and replaces a malformed one", async () => {
    const echoed = await harness.app.inject({
      method: "GET",
      url: "/health",
      headers: { "x-request-id": "edge-1234.abc" },
    });
    expect(echoed.headers["x-request-id"]).toBe("edge-1234.abc");

    const replaced = await harness.app.inject({
      method: "GET",
      url: "/health",
      headers: { "x-request-id": "bad id\nwith newline" },
    });
    expect(replaced.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("problem+json errors", () => {
  it("answers an unknown route with a 404 problem", async () => {
    const response = await harness.app.inject({ method: "GET", url: "/api/v1/nope?x=1" });
    expect(response.statusCode).toBe(404);
    expect(response.headers["content-type"]).toContain("application/problem+json");
    expect(response.json()).toEqual({
      type: "/problems/not-found",
      title: "Not found",
      status: 404,
      detail: "There is no GET /api/v1/nope.",
      instance: "/api/v1/nope?x=1",
    });
  });

  it("lists every invalid field on a validation problem", async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/v1/auth/register",
      payload: { email: "not-an-email", password: "short" },
    });
    expect(response.statusCode).toBe(400);
    const body = response.json<{ type: string; errors: { path: string; message: string }[] }>();
    expect(body.type).toBe("/problems/validation");
    expect(body.errors.map((error) => error.path).sort()).toEqual(["body.email", "body.password"]);
  });

  it("refuses bodies that are not JSON with 415, and malformed JSON with 400", async () => {
    const text = await harness.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "content-type": "text/plain" },
      payload: "email=a@b.c",
    });
    expect(text.statusCode).toBe(415);
    expect(text.json<{ type: string }>().type).toBe("/problems/unsupported-media-type");

    const form = await harness.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "email=a%40b.c&password=x",
    });
    expect(form.statusCode).toBe(415);

    const malformed = await harness.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json<{ type: string }>().type).toBe("/problems/bad-request");
  });

  it("refuses an oversized body with 413", async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "a@example.com", password: "x".repeat(70_000) },
    });
    expect(response.statusCode).toBe(413);
  });

  it("answers a malformed id with 400 before touching the database", async () => {
    const { cookie } = await signUp(harness.app);
    const response = await harness.app.inject({
      method: "GET",
      url: "/api/v1/monitors/not-a-uuid",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<{ errors: { path: string }[] }>().errors[0]?.path).toBe("params.id");
  });
});

describe("OpenAPI", () => {
  it("serves an OpenAPI 3.1 document that validates and covers every §8 route", async () => {
    const response = await harness.app.inject({ method: "GET", url: "/api/v1/openapi.json" });
    expect(response.statusCode).toBe(200);
    const document = response.json<OpenAPIV3_1.Document>();
    expect(document.openapi).toBe("3.1.0");

    await SwaggerParser.validate(structuredClone(document) as never);

    const operations = Object.entries(document.paths ?? {}).flatMap(([path, item]) =>
      Object.keys(item ?? {}).map((method) => `${method.toUpperCase()} ${path}`),
    );
    expect(operations.sort()).toEqual(
      [
        "GET /s/{slug}",
        "GET /s/{slug}/feed.rss",
        "GET /s/{slug}/badge/{file}",
        "POST /api/v1/auth/register",
        "POST /api/v1/auth/login",
        "POST /api/v1/auth/logout",
        "GET /api/v1/auth/me",
        "PATCH /api/v1/auth/me",
        "POST /api/v1/auth/password",
        "GET /api/v1/auth/sessions",
        "DELETE /api/v1/auth/sessions/{id}",
        "GET /api/v1/overview",
        "GET /api/v1/projects",
        "POST /api/v1/projects",
        "PATCH /api/v1/projects/{id}",
        "DELETE /api/v1/projects/{id}",
        "GET /api/v1/projects/{id}/monitors",
        "POST /api/v1/monitors",
        "GET /api/v1/monitors/{id}",
        "PATCH /api/v1/monitors/{id}",
        "DELETE /api/v1/monitors/{id}",
        "POST /api/v1/monitors/{id}/pause",
        "POST /api/v1/monitors/{id}/resume",
        "POST /api/v1/monitors/{id}/check-now",
        "GET /api/v1/monitors/{id}/results",
        "GET /api/v1/monitors/{id}/uptime",
        "GET /api/v1/monitors/{id}/incidents",
        "GET /api/v1/monitors/{id}/latency",
        "GET /api/v1/monitors/{id}/daily",
        "POST /api/v1/monitors/test",
        "GET /api/v1/incidents",
        "GET /api/v1/incidents/{id}",
        "POST /api/v1/incidents/{id}/acknowledge",
        "POST /api/v1/incidents/{id}/updates",
        "POST /api/v1/incidents/{id}/resolve",
        "GET /api/v1/channels",
        "POST /api/v1/channels",
        "PATCH /api/v1/channels/{id}",
        "DELETE /api/v1/channels/{id}",
        "POST /api/v1/channels/{id}/test",
        "GET /api/v1/channels/{id}/deliveries",
        "GET /api/v1/status-pages",
        "POST /api/v1/status-pages",
        "PATCH /api/v1/status-pages/{id}",
        "DELETE /api/v1/status-pages/{id}",
        "GET /api/v1/maintenance-windows",
        "POST /api/v1/maintenance-windows",
        "DELETE /api/v1/maintenance-windows/{id}",
      ].sort(),
    );

    // Shared shapes are components, so clients generate one type per resource.
    expect(Object.keys(document.components?.schemas ?? {})).toEqual(
      expect.arrayContaining(["Problem", "Monitor", "Incident", "Channel", "StatusPage", "User"]),
    );
    // Timestamps are documented as the strings on the wire, in responses and requests alike.
    const dateTime = { type: "string", format: "date-time" };
    expect(document.components?.schemas?.["Monitor"]).toMatchObject({
      properties: { createdAt: dateTime },
    });
    expect(document.paths?.["/api/v1/monitors/{id}/pause"]).toMatchObject({
      post: {
        requestBody: {
          content: { "application/json": { schema: { properties: { until: dateTime } } } },
        },
      },
    });
    // Sign-up, sign-in and the public status pages are the only operations open without a session.
    const open = Object.entries(document.paths ?? {}).flatMap(([path, item]) =>
      Object.entries(item ?? {})
        .filter(([, operation]) => {
          const security = (operation as OpenAPIV3_1.OperationObject).security;
          return Array.isArray(security) && security.length === 0;
        })
        .map(([method]) => `${method.toUpperCase()} ${path}`),
    );
    expect(open.sort()).toEqual(
      [
        "GET /s/{slug}",
        "GET /s/{slug}/badge/{file}",
        "GET /s/{slug}/feed.rss",
        "POST /api/v1/auth/login",
        "POST /api/v1/auth/register",
      ].sort(),
    );
  });
});
