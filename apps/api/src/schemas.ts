/**
 * Schema pieces shared by every route. One Zod definition per shape serves
 * request validation, response serialisation and the OpenAPI document.
 */
import { z } from "zod";
import { problemSchema } from "./problems.js";

/** `/:id` on every resource. A malformed id is a 400, never a database error. */
export const idParamsSchema = z.object({ id: z.uuid({ error: "must be a UUID" }) });

/** An instant from a client: an ISO 8601 timestamp with an explicit offset. */
export const instantSchema = z.iso
  .datetime({ offset: true, error: "must be an ISO 8601 timestamp with an offset" })
  .transform((value) => new Date(value));

/** Lowercase words joined by single hyphens, as projects and status pages use. */
export const slugSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    error: "must be lowercase letters and digits joined by single hyphens",
  });

export const emptySchema = z.null().describe("No content.");

/** A list that is returned whole: these collections stay small per account. */
export function listOf<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item) });
}

/** A list that grows without bound, paged by opaque cursor (§8.4). */
export function pageOf<T extends z.ZodType>(item: T) {
  return z.object({
    items: z.array(item),
    nextCursor: z
      .string()
      .nullable()
      .describe("Pass as `cursor` to fetch the next page; null on the last page."),
  });
}

/**
 * A route's responses: the success shapes given, plus problem details for
 * every client and server error, so the OpenAPI document describes failures.
 */
export function responses<T extends Partial<Record<200 | 201 | 202 | 204, z.ZodType>>>(success: T) {
  return { ...success, "4xx": problemSchema, "5xx": problemSchema };
}

/**
 * Drops keys whose value is undefined. A parsed PATCH body has optional keys
 * typed `T | undefined`; repositories take `T` or absent, and the difference
 * matters: absent means "leave unchanged", never "set to undefined".
 */
export function compact<T extends object>(value: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}
