/**
 * Accounts and sessions (§8.1): Argon2id hashes, opaque hashed session
 * tokens, the cookie's attributes and rolling expiry, revocation, audit.
 */
import type { TestDatabase } from "@sentinel/db/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE } from "../../src/app.js";
import {
  clientFor,
  openDatabase,
  PASSWORD,
  sessionCookieOf,
  signUp,
  startHarness,
  type Harness,
} from "../support/harness.js";

const DAY_MS = 86_400_000;

let database: TestDatabase;
let harness: Harness;

beforeAll(async () => {
  database = await openDatabase();
});
afterAll(async () => {
  await database.close();
});
// A fresh app per test: each starts with an empty rate-limit budget and its own clock.
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
  harness = await startHarness(database);
});
afterEach(async () => {
  await harness.close();
});

const login = (email: string, password = PASSWORD) =>
  harness.app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { email, password },
  });

async function auditActions(): Promise<string[]> {
  const { rows } = await database.pool.query<{ action: string }>(
    "SELECT action FROM audit_log ORDER BY created_at, action",
  );
  return rows.map((row) => row.action);
}

describe("registration", () => {
  it("creates the account with an Argon2id hash and signs in with a secure cookie", async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/v1/auth/register",
      payload: { email: "Ops@Example.com", password: PASSWORD },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ user: { email: "ops@example.com", timezone: "UTC" } });

    const cookie = response.cookies.find((entry) => entry.name === SESSION_COOKIE);
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "Lax", path: "/" });
    expect(cookie?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const expires = cookie?.expires?.getTime() ?? 0;
    expect(Math.abs(expires - (harness.clock.now.getTime() + 30 * DAY_MS))).toBeLessThan(2_000);

    const { rows } = await database.pool.query<{ password_hash: string; token_hash: string }>(
      "SELECT u.password_hash, s.token_hash FROM users u JOIN sessions s ON s.user_id = u.id",
    );
    expect(rows[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    // The database never holds the token itself.
    expect(rows[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]?.token_hash).not.toContain(cookie?.value ?? "");
    expect(await auditActions()).toEqual(["auth.register"]);
  });

  it("refuses a second account for the same email, case-insensitively", async () => {
    await signUp(harness.app, "dup@example.com");
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/v1/auth/register",
      payload: { email: "DUP@example.com", password: PASSWORD },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json<{ type: string }>().type).toBe("/problems/conflict");
  });
});

describe("sign-in", () => {
  it("signs in with the right password and refuses a wrong one or an unknown email alike", async () => {
    await signUp(harness.app, "me@example.com");

    const ok = await login("ME@example.com");
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ user: { email: "me@example.com" } });
    expect(sessionCookieOf(ok)).toContain(SESSION_COOKIE);

    const wrong = await login("me@example.com", "wrong password!");
    const unknown = await login("nobody@example.com");
    for (const response of [wrong, unknown]) {
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({
        type: "/problems/invalid-credentials",
        detail: "Check the email and password and try again.",
      });
      expect(response.cookies.find((entry) => entry.name === SESSION_COOKIE)).toBeUndefined();
    }
    expect((await auditActions()).sort()).toEqual(
      ["auth.register", "auth.login", "auth.login_failed", "auth.login_failed"].sort(),
    );
  });

  it("reports who is signed in, and 401 without a session", async () => {
    const { cookie, user } = await signUp(harness.app);
    const me = await clientFor(harness.app, cookie).get("/auth/me");
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({
      user: expect.objectContaining({ id: user.id, email: user.email }) as unknown,
    });

    const anonymous = await harness.app.inject({ method: "GET", url: "/api/v1/auth/me" });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json<{ type: string }>().type).toBe("/problems/unauthenticated");
  });

  it("ignores and clears a forged or malformed cookie", async () => {
    for (const value of ["A".repeat(43), "not a token"]) {
      const response = await harness.app.inject({
        method: "GET",
        url: "/api/v1/auth/me",
        headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(value)}` },
      });
      expect(response.statusCode).toBe(401);
      const cleared = response.cookies.find((entry) => entry.name === SESSION_COOKIE);
      expect(cleared?.value).toBe("");
      expect(cleared?.expires?.getTime()).toBeLessThan(Date.now());
    }
  });
});

describe("session lifetime", () => {
  it("rolls the 30-day expiry forward on use, at most once a minute", async () => {
    const { cookie } = await signUp(harness.app);
    const client = clientFor(harness.app, cookie);

    harness.clock.advance(30_000);
    const soon = await client.get("/auth/me");
    expect(soon.statusCode).toBe(200);
    expect(soon.cookies).toHaveLength(0);

    harness.clock.advance(10 * DAY_MS);
    const later = await client.get("/auth/me");
    expect(later.statusCode).toBe(200);
    const rolled = later.cookies.find((entry) => entry.name === SESSION_COOKIE);
    // Cookie dates have one-second precision.
    expect(rolled?.expires?.getTime()).toBe(
      Math.floor((harness.clock.now.getTime() + 30 * DAY_MS) / 1000) * 1000,
    );
  });

  it("expires a session left unused for 30 days", async () => {
    const { cookie } = await signUp(harness.app);
    harness.clock.advance(30 * DAY_MS + 1_000);
    const response = await clientFor(harness.app, cookie).get("/auth/me");
    expect(response.statusCode).toBe(401);
  });

  it("signs out by deleting the session, idempotently", async () => {
    const { cookie } = await signUp(harness.app);
    const client = clientFor(harness.app, cookie);
    const out = await client.post("/auth/logout");
    expect(out.statusCode).toBe(204);
    expect(out.cookies.find((entry) => entry.name === SESSION_COOKIE)?.value).toBe("");
    expect((await client.get("/auth/me")).statusCode).toBe(401);
    expect((await client.post("/auth/logout")).statusCode).toBe(204);
    expect(await auditActions()).toContain("auth.logout");
  });
});

describe("password change", () => {
  it("requires the current password, then signs out every other session", async () => {
    const { cookie } = await signUp(harness.app, "pw@example.com");
    const other = sessionCookieOf(await login("pw@example.com"));
    const client = clientFor(harness.app, cookie);

    const wrong = await client.post("/auth/password", {
      currentPassword: "not my password",
      newPassword: "a brand new passphrase",
    });
    expect(wrong.statusCode).toBe(401);

    const changed = await client.post("/auth/password", {
      currentPassword: PASSWORD,
      newPassword: "a brand new passphrase",
    });
    expect(changed.statusCode).toBe(204);
    expect((await client.get("/auth/me")).statusCode).toBe(200);
    expect((await clientFor(harness.app, other).get("/auth/me")).statusCode).toBe(401);

    expect((await login("pw@example.com")).statusCode).toBe(401);
    expect((await login("pw@example.com", "a brand new passphrase")).statusCode).toBe(200);
    expect(await auditActions()).toContain("auth.password_changed");
  });

  it("refuses a new password shorter than 10 characters", async () => {
    const { cookie } = await signUp(harness.app);
    const response = await clientFor(harness.app, cookie).post("/auth/password", {
      currentPassword: PASSWORD,
      newPassword: "short",
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<{ errors: { path: string }[] }>().errors[0]?.path).toBe(
      "body.newPassword",
    );
  });
});
