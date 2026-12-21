/**
 * Route helpers. The shapes live in @sentinel/contract, shared with the
 * dashboard; this module adds what only the server needs.
 */
import { problemSchema } from "@sentinel/contract";
import type { z } from "zod";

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
