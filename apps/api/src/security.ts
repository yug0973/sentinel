/**
 * Passwords and session tokens (§8.1).
 *
 * Passwords: Argon2id with the spec's parameters (19 MiB, t=2, p=1), the
 * OWASP minimum for Argon2id. A sign-in for an unknown email still verifies
 * against a fixed hash, so response time does not reveal which emails exist.
 *
 * Session tokens: 32 random bytes in the cookie; the database stores only
 * HMAC-SHA256(SESSION_SECRET, token). A copy of the sessions table is
 * useless without the secret, and the secret alone forges nothing.
 */
import { createHmac, randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";

/**
 * The algorithm is the binding's default, Argon2id: its Algorithm enum is an
 * ambient const enum that isolated modules cannot read. The "$argon2id$"
 * prefix of every hash is asserted in the tests.
 */
const ARGON2_OPTIONS = {
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

export const MIN_PASSWORD_LENGTH = 10;
/** Argon2 accepts more, but nobody types this much and it bounds hashing cost. */
export const MAX_PASSWORD_LENGTH = 256;

export function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON2_OPTIONS);
}

let dummyHash: Promise<string> | undefined;

/**
 * Verifies a password against a stored hash, or against a throwaway hash
 * when there is none, so both paths cost the same.
 */
export async function verifyPassword(
  storedHash: string | null,
  password: string,
): Promise<boolean> {
  dummyHash ??= hashPassword(randomBytes(16).toString("hex"));
  const target = storedHash ?? (await dummyHash);
  let matches: boolean;
  try {
    matches = await verify(target, password);
  } catch {
    // A malformed stored hash verifies nothing.
    matches = false;
  }
  return storedHash !== null && matches;
}

const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** A fresh session token for the cookie: 256 bits, base64url. */
export function newSessionToken(): string {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

/** True for strings shaped like our tokens; anything else is not looked up. */
export function isSessionTokenShaped(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

export function hashSessionToken(secret: string, token: string): string {
  return createHmac("sha256", secret).update(token).digest("hex");
}
