/**
 * Shapes every resource shares: timestamps, ids, slugs, lists, pages and
 * RFC 9457 problem documents (§8.4).
 *
 * Timestamps are codecs between the wire (an ISO 8601 string) and a `Date`.
 * The API encodes when it serialises a response; the dashboard decodes when
 * it parses one; the OpenAPI document shows the wire side. One definition,
 * so the two ends cannot drift.
 */
import { z } from "zod";

/** An instant on the wire: ISO 8601 with an explicit offset, decoded to a Date. */
export const timestampSchema = z.codec(
  z.iso.datetime({ offset: true, error: "must be an ISO 8601 timestamp with an offset" }),
  z.date(),
  {
    decode: (value) => new Date(value),
    encode: (date) => date.toISOString(),
  },
);

/** `/:id` on every resource. A malformed id is a 400, never a database error. */
export const idParamsSchema = z.object({ id: z.uuid({ error: "must be a UUID" }) });

/** Lowercase words joined by single hyphens, as projects and status pages use. */
export const slugSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    error: "must be lowercase letters and digits joined by single hyphens",
  });

export const emptySchema = z.null().describe("No content.");

/** A list returned whole: these collections stay small per account. */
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

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;

export const pageQuerySchema = z.object({
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
});

export const fieldErrorSchema = z.object({
  path: z.string().describe('Dotted path into the request, e.g. "body.channels.0.channelId".'),
  message: z.string(),
});

export const problemSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.int(),
    detail: z.string(),
    instance: z.string(),
    errors: z
      .array(fieldErrorSchema)
      .optional()
      .describe("Present on validation problems: one entry per invalid field."),
  })
  .meta({ id: "Problem" });

export type Problem = z.infer<typeof problemSchema>;
export type FieldError = z.infer<typeof fieldErrorSchema>;
