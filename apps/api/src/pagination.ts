/**
 * Cursor pagination (§8.4). A cursor is the sort key of the last item on a
 * page, as base64url JSON. Clients treat it as opaque; the server validates
 * it like any other input, so a tampered cursor is a 400, never a 500.
 *
 * Keyset pagination stays correct while rows are inserted: offset pagination
 * over a growing time-series table skips or repeats rows as it shifts.
 */
import { z } from "zod";
import { Problem } from "./problems.js";

export const DEFAULT_PAGE_SIZE = 50;

export function encodeCursor(key: unknown): string {
  return Buffer.from(JSON.stringify(key), "utf8").toString("base64url");
}

export function decodeCursor<S extends z.ZodType>(schema: S, cursor: string): z.output<S> {
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new Problem("bad_cursor", "The cursor could not be decoded. Use nextCursor as given.");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new Problem(
      "bad_cursor",
      "The cursor does not belong to this list. Use nextCursor as given.",
    );
  }
  return parsed.data;
}

/** A (timestamp, id) position: the key of every time-ordered list here. */
export const timeIdCursorSchema = z.strictObject({
  at: z.iso.datetime({ offset: true }),
  id: z.string().min(1).max(100),
});

export type TimeIdCursor = z.infer<typeof timeIdCursorSchema>;

/**
 * Fetches one more row than the page holds to learn whether another page
 * exists, without a count query.
 */
export function pageOf<T>(
  rows: readonly T[],
  limit: number,
  keyOf: (row: T) => unknown,
): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > limit && last !== undefined ? encodeCursor(keyOf(last)) : null,
  };
}

export const pageQuerySchema = z.object({
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(DEFAULT_PAGE_SIZE),
});
