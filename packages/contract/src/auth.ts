/** Accounts, passwords and sessions (§8.1). */
import { timeZoneSchema } from "@sentinel/core/channels";
import { z } from "zod";
import { timestampSchema } from "./primitives.js";

export const MIN_PASSWORD_LENGTH = 10;
/** Argon2 accepts more, but nobody types this much and it bounds hashing cost. */
export const MAX_PASSWORD_LENGTH = 256;

export const emailSchema = z
  .email({ error: "must be an email address" })
  .max(254)
  .transform((value) => value.toLowerCase());

export const newPasswordSchema = z
  .string()
  .min(MIN_PASSWORD_LENGTH, { error: `must be at least ${String(MIN_PASSWORD_LENGTH)} characters` })
  .max(MAX_PASSWORD_LENGTH);

/** Any non-empty string: rules for new passwords must not lock out old ones. */
export const existingPasswordSchema = z.string().min(1).max(MAX_PASSWORD_LENGTH);

export const registerBodySchema = z.object({ email: emailSchema, password: newPasswordSchema });

export const loginBodySchema = z.object({ email: emailSchema, password: existingPasswordSchema });

export const changePasswordBodySchema = z.object({
  currentPassword: existingPasswordSchema,
  newPassword: newPasswordSchema,
});

export const updateAccountBodySchema = z.object({
  timezone: timeZoneSchema.describe('An IANA time zone, e.g. "Europe/London".'),
});

export const userSchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    timezone: z.string(),
    emailVerifiedAt: timestampSchema.nullable(),
    createdAt: timestampSchema,
  })
  .meta({ id: "User" });

export const userResponseSchema = z.object({ user: userSchema });

export const sessionSchema = z
  .object({
    id: z.uuid(),
    current: z.boolean().describe("True for the session that made this request."),
    userAgent: z.string().nullable(),
    ip: z.string().nullable(),
    createdAt: timestampSchema,
    lastUsedAt: timestampSchema,
    expiresAt: timestampSchema,
  })
  .meta({ id: "Session" });

export type User = z.infer<typeof userSchema>;
export type Session = z.infer<typeof sessionSchema>;
