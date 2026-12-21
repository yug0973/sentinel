/**
 * Rate limits trigger at the documented thresholds (§8.1, §8.4):
 *   login            5 / 15 min per IP and, separately, per email
 *   authenticated    100 / min per session
 *   unauthenticated  300 / min per IP
 * and the windows slide: capacity returns as old requests age out.
 */
import type { TestDatabase } from "@sentinel/db/testing";
import type { LightMyRequestResponse } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  clientFor,
  openDatabase,
  PASSWORD,
  sessionCookieOf,
  signUp,
  startHarness,
  type Harness,
} from "../support/harness.js";

let database: TestDatabase;
let harness: Harness;

beforeAll(async () => {
  database = await openDatabase();
});
afterAll(async () => {
  await database.close();
});
// A fresh app per test: each starts with empty budgets and its own clock.
// One trusted hop lets tests choose the client address with X-Forwarded-For.
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
  harness = await startHarness(database, { trustProxyHops: 1 });
});
afterEach(async () => {
  await harness.close();
});

function loginFrom(ip: string, email: string, password = "wrong password!") {
  return harness.app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    headers: { "x-forwarded-for": ip },
    payload: { email, password },
  });
}

function expectLimited(response: LightMyRequestResponse, limit: string): void {
  expect(response.statusCode).toBe(429);
  expect(response.headers["content-type"]).toContain("application/problem+json");
  expect(response.json<{ type: string; detail: string }>()).toMatchObject({
    type: "/problems/rate-limited",
    detail: expect.stringContaining(limit) as unknown,
  });
  expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
  expect(response.headers["ratelimit-remaining"]).toBe("0");
}

describe("login limits", () => {
  it("allows 5 attempts per IP in 15 minutes, then refuses even the right password", async () => {
    await signUp(harness.app, "target@example.com");
    for (let attempt = 1; attempt <= 5; attempt++) {
      const response = await loginFrom("203.0.113.10", `guess-${String(attempt)}@example.com`);
      expect(response.statusCode).toBe(401);
      expect(response.headers["ratelimit-remaining"]).toBe(String(5 - attempt));
    }
    const sixth = await loginFrom("203.0.113.10", "target@example.com", PASSWORD);
    expectLimited(sixth, "Limit of 5 requests per 15 minutes");
    expect(Number(sixth.headers["retry-after"])).toBeLessThanOrEqual(15 * 60);

    // Another IP is unaffected.
    expect((await loginFrom("203.0.113.11", "target@example.com", PASSWORD)).statusCode).toBe(200);
  });

  it("allows 5 attempts per email across many IPs, defeating distributed stuffing", async () => {
    await signUp(harness.app, "victim@example.com");
    for (let attempt = 1; attempt <= 5; attempt++) {
      const response = await loginFrom(`198.51.100.${String(attempt)}`, "victim@example.com");
      expect(response.statusCode).toBe(401);
    }
    expectLimited(
      await loginFrom("198.51.100.99", "Victim@Example.com", PASSWORD),
      "Limit of 5 requests per 15 minutes",
    );
    expect(
      await harness.metrics.registry.getSingleMetricAsString("sentinel_rate_limited_total"),
    ).toContain('limit="login-email"');
  });

  it("frees capacity as attempts slide out of the 15-minute window", async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      await loginFrom("203.0.113.20", "someone@example.com");
      harness.clock.advance(60_000);
    }
    expectLimited(await loginFrom("203.0.113.20", "someone@example.com"), "15 minutes");
    // The first attempt was at t=0; at t=15m+1ms it has aged out, and one slot is free.
    harness.clock.advance(10 * 60_000 + 1);
    expect((await loginFrom("203.0.113.20", "someone@example.com")).statusCode).toBe(401);
    expectLimited(await loginFrom("203.0.113.20", "someone@example.com"), "15 minutes");
  });
});

describe("general limits", () => {
  it("allows 100 requests per minute per session", async () => {
    const { cookie, user } = await signUp(harness.app);
    const client = clientFor(harness.app, cookie);
    for (let request = 1; request <= 100; request++) {
      expect((await client.get("/projects")).statusCode).toBe(200);
    }
    expectLimited(await client.get("/projects"), "Limit of 100 requests per minute");

    // Another session of the same user has its own budget.
    const other = await loginFrom("192.0.2.50", user.email, PASSWORD);
    expect(other.statusCode).toBe(200);
    expect((await clientFor(harness.app, sessionCookieOf(other)).get("/projects")).statusCode).toBe(
      200,
    );

    harness.clock.advance(60_001);
    expect((await client.get("/projects")).statusCode).toBe(200);
  });

  it("allows 300 unauthenticated requests per minute per IP", async () => {
    const anonymous = (ip: string) =>
      harness.app.inject({
        method: "GET",
        url: "/api/v1/auth/me",
        headers: { "x-forwarded-for": ip },
      });
    for (let request = 1; request <= 300; request++) {
      expect((await anonymous("192.0.2.1")).statusCode).toBe(401);
    }
    expectLimited(await anonymous("192.0.2.1"), "Limit of 300 requests per minute");
    expect((await anonymous("192.0.2.2")).statusCode).toBe(401);
  });

  it("does not limit operations endpoints", async () => {
    for (let request = 0; request < 320; request++) {
      expect((await harness.app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    }
  });
});
