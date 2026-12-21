/**
 * Accounts and sessions (§8.1).
 *
 * Login is limited to 5 attempts per 15 minutes per IP and, separately, per
 * email address: an IP limit alone leaves distributed credential stuffing
 * against one account unimpeded. Both counters are charged before the
 * password is checked, so a correct guess after the limit still fails.
 */
import { createHash } from "node:crypto";
import { audit, sessions, users, type User } from "@sentinel/db";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAuth, type AppDeps } from "../context.js";
import { Problem } from "../problems.js";
import { enforceRateLimit, RATE_LIMITS } from "../rate-limit.js";
import { emptySchema, responses } from "../schemas.js";
import {
  hashPassword,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  verifyPassword,
} from "../security.js";
import { clearSessionCookie, startSession } from "../session.js";

const emailSchema = z
  .email({ error: "must be an email address" })
  .max(254)
  .transform((value) => value.toLowerCase());

const newPasswordSchema = z
  .string()
  .min(MIN_PASSWORD_LENGTH, { error: `must be at least ${String(MIN_PASSWORD_LENGTH)} characters` })
  .max(MAX_PASSWORD_LENGTH);

/** Any non-empty string: rules for new passwords must not lock out old ones. */
const existingPasswordSchema = z.string().min(1).max(MAX_PASSWORD_LENGTH);

export const userSchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    timezone: z.string(),
    emailVerifiedAt: z.date().nullable(),
    createdAt: z.date(),
  })
  .meta({ id: "User" });

const userResponseSchema = z.object({ user: userSchema });

export function toUser(user: User): z.infer<typeof userSchema> {
  return {
    id: user.id,
    email: user.email,
    timezone: user.timezone,
    emailVerifiedAt: user.emailVerifiedAt,
    createdAt: user.createdAt,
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
          body: z.object({ email: emailSchema, password: newPasswordSchema }),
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
          body: z.object({ email: emailSchema, password: existingPasswordSchema }),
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

    app.post(
      "/auth/password",
      {
        schema: {
          tags: ["auth"],
          summary: "Change the password; signs out every other session",
          body: z.object({
            currentPassword: existingPasswordSchema,
            newPassword: newPasswordSchema,
          }),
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
