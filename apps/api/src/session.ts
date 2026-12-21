/**
 * The session cookie (§8.1): httpOnly, secure, SameSite=Lax, 30-day rolling
 * expiry refreshed on use.
 *
 * "Refreshed on use" is throttled to one write per minute per session, so a
 * dashboard polling every few seconds does not turn every read into a write.
 * The cookie is re-issued with the database expiry whenever it moves.
 *
 * CSRF: SameSite=Lax keeps the cookie off cross-site POST, PATCH and DELETE,
 * and the API accepts only application/json bodies, which a cross-site form
 * cannot send without a CORS preflight this API never grants.
 */
import { sessions } from "@sentinel/db";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppDeps, Authenticated } from "./context.js";
import { hashSessionToken, isSessionTokenShaped, newSessionToken } from "./security.js";

export const SESSION_COOKIE = "sentinel_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TOUCH_INTERVAL_MS = 60_000;
const MAX_USER_AGENT_LENGTH = 512;

function setSessionCookie(
  deps: AppDeps,
  reply: FastifyReply,
  token: string,
  expiresAt: Date,
): void {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: deps.settings.secureCookies,
    sameSite: "lax",
    path: "/",
    expires: expiresAt,
  });
}

export function clearSessionCookie(deps: AppDeps, reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    secure: deps.settings.secureCookies,
    sameSite: "lax",
    path: "/",
  });
}

/** Opens a session for `userId` and sets its cookie. */
export async function startSession(
  deps: AppDeps,
  request: FastifyRequest,
  reply: FastifyReply,
  userId: string,
): Promise<Authenticated["session"]> {
  const token = newSessionToken();
  const expiresAt = new Date(deps.now().getTime() + SESSION_TTL_MS);
  const userAgent = request.headers["user-agent"];
  const session = await sessions.createSession(deps.database.db, {
    userId,
    tokenHash: hashSessionToken(deps.settings.sessionSecret, token),
    expiresAt,
    userAgent: userAgent === undefined ? null : userAgent.slice(0, MAX_USER_AGENT_LENGTH),
    ip: request.ip,
  });
  setSessionCookie(deps, reply, token, expiresAt);
  return session;
}

/**
 * Resolves the session cookie to a signed-in user, rolling its expiry
 * forward. An unknown or expired cookie is cleared, so the browser stops
 * sending it.
 */
export async function resolveSession(
  deps: AppDeps,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<Authenticated | null> {
  const token = request.cookies[SESSION_COOKIE];
  if (token === undefined) return null;
  if (!isSessionTokenShaped(token)) {
    clearSessionCookie(deps, reply);
    return null;
  }
  const now = deps.now();
  const active = await sessions.findActiveSession(
    deps.database.db,
    hashSessionToken(deps.settings.sessionSecret, token),
    now,
  );
  if (active === null) {
    clearSessionCookie(deps, reply);
    return null;
  }
  const rolled = await sessions.touchSession(
    deps.database.db,
    active.session.id,
    new Date(now.getTime() + SESSION_TTL_MS),
    TOUCH_INTERVAL_MS,
    now,
  );
  if (rolled !== null) setSessionCookie(deps, reply, token, rolled);
  return active;
}
