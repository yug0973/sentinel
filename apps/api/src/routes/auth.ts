/**
 * Accounts and sessions (§8.1): sign-up, sign-in, the account's settings,
 * and the devices signed in, each of which can be signed out (§9.1).
 *
 * Login is limited to 5 attempts per 15 minutes per IP and, separately, per
 * email address: an IP limit alone leaves distributed credential stuffing
 * against one account unimpeded. Both counters are charged before the
 * password is checked, so a correct guess after the limit still fails.
 */
import { createHash } from "node:crypto";
import { audit, sessions, users, type Session, type User } from "@sentinel/db";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import type { sessionSchema, userSchema } from "@sentinel/contract";
import {
  changePasswordBodySchema,
  emptySchema,
  idParamsSchema,
  listOf,
  loginBodySchema,
  registerBodySchema,
  sessionSchema as sessionResourceSchema,
  updateAccountBodySchema,
  userResponseSchema,
} from "@sentinel/contract";
import type { z } from "zod";
import { requireAuth, type AppDeps } from "../context.js";
import { notFound, Problem } from "../problems.js";
import { enforceRateLimit, RATE_LIMITS } from "../rate-limit.js";
import { responses } from "../schemas.js";
import { hashPassword, verifyPassword } from "../security.js";
import { clearSessionCookie, startSession } from "../session.js";

export function toUser(user: User): z.infer<typeof userSchema> {
  return {
    id: user.id,
    email: user.email,
    timezone: user.timezone,
    emailVerifiedAt: user.emailVerifiedAt,
    createdAt: user.createdAt,
  };
}

function toSession(session: Session, currentId: string): z.infer<typeof sessionSchema> {
  return {
    id: session.id,
    current: session.id === currentId,
    userAgent: session.userAgent,
    ip: session.ip,
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
    expiresAt: session.expiresAt,
  };
}

/** Rate-limit keys hold a digest, not the address: Redis need not store emails. */
function emailSubject(email: string): string {
  return createHash("sha256").update(email).digest("hex");
}

export function authRoutes(deps: AppDeps): FastifyPluginCallbackZod {
  const { db } = deps.database;
  const noAuth: { security: [] } = { security: [] };

  return (app, _options, done) => {
    app.post(
      "/auth/register",
      {
        schema: {
          tags: ["auth"],
          summary: "Create an account and sign in",
          ...noAuth,
          body: registerBodySchema,
          response: responses({ 201: userResponseSchema }),
        },
      },
      async (request, reply) => {
        await enforceRateLimit(deps, reply, RATE_LIMITS.register, request.ip);
        const { email, password } = request.body;
        const created = await users.createUser(db, {
          email,
          passwordHash: await hashPassword(password),
        });
        if (!created.ok) {
          throw new Problem("conflict", "An account with this email already exists.");
        }
        const user = created.value;
        await startSession(deps, request, reply, user.id);
        await audit.recordAudit(db, {
          userId: user.id,
          action: "auth.register",
          entityType: "user",
          entityId: user.id,
          ip: request.ip,
        });
        return reply.code(201).send({ user: toUser(user) });
      },
    );

    app.post(
      "/auth/login",
      {
        schema: {
          tags: ["auth"],
          summary: "Sign in; sets the session cookie",
          ...noAuth,
          body: loginBodySchema,
          response: responses({ 200: userResponseSchema }),
        },
      },
      async (request, reply) => {
        const { email, password } = request.body;
        await enforceRateLimit(deps, reply, RATE_LIMITS.loginIp, request.ip);
        await enforceRateLimit(deps, reply, RATE_LIMITS.loginEmail, emailSubject(email));

        const user = await users.findUserByEmail(db, email);
        const valid = await verifyPassword(user?.passwordHash ?? null, password);
        if (user === null || !valid) {
          await audit.recordAudit(db, {
            userId: user?.id ?? null,
            action: "auth.login_failed",
            entityType: "user",
            entityId: user?.id ?? null,
            ip: request.ip,
          });
          throw new Problem("invalid_credentials", "Check the email and password and try again.");
        }
        await startSession(deps, request, reply, user.id);
        await audit.recordAudit(db, {
          userId: user.id,
          action: "auth.login",
          entityType: "user",
          entityId: user.id,
          ip: request.ip,
        });
        return { user: toUser(user) };
      },
    );

    app.post(
      "/auth/logout",
      {
        schema: {
          tags: ["auth"],
          summary: "Sign out this session",
          response: responses({ 204: emptySchema }),
        },
      },
      async (request, reply) => {
        // Idempotent: signing out without a session just clears the cookie.
        if (request.auth !== null) {
          await sessions.deleteSession(db, request.auth.session.id);
          await audit.recordAudit(db, {
            userId: request.auth.user.id,
            action: "auth.logout",
            entityType: "session",
            entityId: request.auth.session.id,
            ip: request.ip,
          });
        }
        clearSessionCookie(deps, reply);
        return reply.code(204).send(null);
      },
    );

    app.get(
      "/auth/me",
      {
        schema: {
          tags: ["auth"],
          summary: "The signed-in user",
          response: responses({ 200: userResponseSchema }),
        },
      },
      (request) => ({ user: toUser(requireAuth(request).user) }),
    );

    app.patch(
      "/auth/me",
      {
        schema: {
          tags: ["auth"],
          summary: "Update account settings",
          body: updateAccountBodySchema,
          response: responses({ 200: userResponseSchema }),
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        const updated = await users.updateTimezone(db, user.id, request.body.timezone);
        if (updated === null) throw notFound("user");
        return { user: toUser(updated) };
      },
    );

    app.get(
      "/auth/sessions",
      {
        schema: {
          tags: ["auth"],
          summary: "List the devices signed in to this account",
          response: responses({ 200: listOf(sessionResourceSchema) }),
        },
      },
      async (request) => {
        const { user, session } = requireAuth(request);
        const rows = await sessions.listSessionsForUser(db, user.id, deps.now());
        return { items: rows.map((row) => toSession(row, session.id)) };
      },
    );

    app.delete(
      "/auth/sessions/:id",
      {
        schema: {
          tags: ["auth"],
          summary: "Sign out a device; revoking the current session also signs this one out",
          params: idParamsSchema,
          response: responses({ 204: emptySchema }),
        },
      },
      async (request, reply) => {
        const { user, session } = requireAuth(request);
        const revoked = await sessions.deleteSessionForUser(db, user.id, request.params.id);
        if (!revoked) throw notFound("session");
        await audit.recordAudit(db, {
          userId: user.id,
          action: "auth.session_revoked",
          entityType: "session",
          entityId: request.params.id,
          ip: request.ip,
        });
        if (request.params.id === session.id) clearSessionCookie(deps, reply);
        return reply.code(204).send(null);
      },
    );

    app.post(
      "/auth/password",
      {
        schema: {
          tags: ["auth"],
          summary: "Change the password; signs out every other session",
          body: changePasswordBodySchema,
          response: responses({ 204: emptySchema }),
        },
      },
      async (request, reply) => {
        const { user, session } = requireAuth(request);
        // A stolen session must not brute-force the current password either.
        await enforceRateLimit(deps, reply, RATE_LIMITS.passwordChange, user.id);
        const { currentPassword, newPassword } = request.body;
        if (!(await verifyPassword(user.passwordHash, currentPassword))) {
          throw new Problem("invalid_credentials", "The current password is wrong.");
        }
        await users.updatePasswordHash(db, user.id, await hashPassword(newPassword));
        await sessions.deleteOtherSessions(db, user.id, session.id);
        await audit.recordAudit(db, {
          userId: user.id,
          action: "auth.password_changed",
          entityType: "user",
          entityId: user.id,
          ip: request.ip,
        });
        return reply.code(204).send(null);
      },
    );
    done();
  };
}
