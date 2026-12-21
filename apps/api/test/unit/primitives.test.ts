/**
 * The API's pure building blocks: problem documents, cursors, password
 * hashing and session tokens.
 */
import { describe, expect, it } from "vitest";
import {
  decodeCursor,
  encodeCursor,
  pageOf,
  pageQuerySchema,
  timeIdCursorSchema,
} from "../../src/pagination.js";
import {
  notFound,
  Problem,
  problemBody,
  problemSchema,
  PROBLEM_KINDS,
} from "../../src/problems.js";
import { RATE_LIMITS } from "../../src/rate-limit.js";
import {
  hashPassword,
  hashSessionToken,
  isSessionTokenShaped,
  newSessionToken,
  verifyPassword,
} from "../../src/security.js";

describe("problems", () => {
  it("renders an RFC 9457 body whose type names the kind", () => {
    const problem = new Problem("validation", "Bad input.", {
      errors: [{ path: "body.email", message: "Invalid email" }],
    });
    const body = problemBody(problem, "/api/v1/auth/register");
    expect(body).toEqual({
      type: "/problems/validation",
      title: "Your request is not valid",
      status: 400,
      detail: "Bad input.",
      instance: "/api/v1/auth/register",
      errors: [{ path: "body.email", message: "Invalid email" }],
    });
    expect(problemSchema.parse(body)).toEqual(body);
    expect(problemBody(new Problem("rate_limited", "Slow down."), "/x").type).toBe(
      "/problems/rate-limited",
    );
  });

  it("gives every kind an error status and a title", () => {
    for (const { status, title } of Object.values(PROBLEM_KINDS)) {
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(600);
      expect(title.length).toBeGreaterThan(0);
    }
  });

  it("phrases a missing resource the same whether absent or someone else's", () => {
    const problem = notFound("monitor");
    expect(problem.status).toBe(404);
    expect(problem.detail).toBe("No monitor with that id exists in your account.");
  });
});

describe("cursors", () => {
  const key = { at: "2026-12-21T10:00:00.000Z", id: "a1" };

  it("round-trips a key as opaque base64url", () => {
    const cursor = encodeCursor(key);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(timeIdCursorSchema, cursor)).toEqual(key);
  });

  it.each([
    ["garbage", "%%%"],
    ["not JSON", Buffer.from("not json").toString("base64url")],
    ["another list's key", encodeCursor({ sequence: 3 })],
    ["an extra field", encodeCursor({ ...key, admin: true })],
  ])("refuses %s with a bad_cursor problem", (_label, cursor) => {
    expect(() => decodeCursor(timeIdCursorSchema, cursor)).toThrow(
      expect.objectContaining({ kind: "bad_cursor", status: 400 }) as Error,
    );
  });

  it("offers a next cursor only when another page exists", () => {
    const rows = [1, 2, 3];
    expect(pageOf(rows, 2, (row) => row)).toEqual({ items: [1, 2], nextCursor: encodeCursor(2) });
    expect(pageOf(rows, 3, (row) => row)).toEqual({ items: [1, 2, 3], nextCursor: null });
    expect(pageOf([], 3, (row) => row)).toEqual({ items: [], nextCursor: null });
  });

  it("bounds the page size", () => {
    expect(pageQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(pageQuerySchema.parse({ limit: "100" }).limit).toBe(100);
    expect(pageQuerySchema.safeParse({ limit: "101" }).success).toBe(false);
    expect(pageQuerySchema.safeParse({ limit: "0" }).success).toBe(false);
  });
});

describe("passwords", () => {
  it("hashes with Argon2id at the spec's parameters, salted per hash", async () => {
    const first = await hashPassword("correct horse battery");
    const second = await hashPassword("correct horse battery");
    expect(first).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(first).not.toBe(second);
    expect(await verifyPassword(first, "correct horse battery")).toBe(true);
    expect(await verifyPassword(first, "correct horse batterY")).toBe(false);
  });

  it("verifies nothing for a missing or malformed stored hash", async () => {
    expect(await verifyPassword(null, "anything at all")).toBe(false);
    expect(await verifyPassword("not-a-hash", "anything at all")).toBe(false);
  });
});

describe("session tokens", () => {
  it("issues 256-bit base64url tokens that pass the shape check", () => {
    const tokens = new Set(Array.from({ length: 100 }, () => newSessionToken()));
    expect(tokens.size).toBe(100);
    for (const token of tokens) expect(isSessionTokenShaped(token)).toBe(true);
    expect(isSessionTokenShaped("short")).toBe(false);
    expect(isSessionTokenShaped(`${"a".repeat(42)}=`)).toBe(false);
  });

  it("stores a keyed digest, not the token", () => {
    const token = newSessionToken();
    const digest = hashSessionToken("secret-one", token);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(hashSessionToken("secret-one", token)).toBe(digest);
    expect(hashSessionToken("secret-two", token)).not.toBe(digest);
  });
});

describe("documented rate limits", () => {
  it("match §8.1 and §8.4", () => {
    expect(RATE_LIMITS.session).toMatchObject({ limit: 100, windowMs: 60_000 });
    expect(RATE_LIMITS.ip).toMatchObject({ limit: 300, windowMs: 60_000 });
    expect(RATE_LIMITS.loginIp).toMatchObject({ limit: 5, windowMs: 900_000 });
    expect(RATE_LIMITS.loginEmail).toMatchObject({ limit: 5, windowMs: 900_000 });
  });
});
