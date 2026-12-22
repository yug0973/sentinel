/**
 * Errors as RFC 9457 problem details (§8.4): every failed request answers
 * `application/problem+json` with { type, title, status, detail, instance }.
 *
 * Routes throw a `Problem`; the error handler renders it. Anything else that
 * escapes a route is a bug: it is logged with its stack and answered as an
 * opaque 500 whose detail never echoes the internal message.
 */
import { z } from "zod";

export const PROBLEM_CONTENT_TYPE = "application/problem+json";

/** Relative `type` URIs resolve against the API origin, where docs can live later. */
const TYPE_BASE = "/problems/";

export const PROBLEM_KINDS = {
  validation: { status: 400, title: "Your request is not valid" },
  bad_request: { status: 400, title: "The request could not be read" },
  bad_cursor: { status: 400, title: "The pagination cursor is not valid" },
  unauthenticated: { status: 401, title: "You are not signed in" },
  invalid_credentials: { status: 401, title: "The email or password is wrong" },
  not_found: { status: 404, title: "Not found" },
  conflict: { status: 409, title: "That conflicts with existing data" },
  payload_too_large: { status: 413, title: "The request body is too large" },
  unsupported_media_type: { status: 415, title: "Send JSON" },
  rate_limited: { status: 429, title: "Too many requests" },
  internal: { status: 500, title: "Something went wrong on our side" },
  unavailable: { status: 503, title: "A dependency is unavailable" },
} as const;

export type ProblemKind = keyof typeof PROBLEM_KINDS;

export interface FieldError {
  /** Dotted path into the body, query or params, e.g. "body.channels.0.channelId". */
  readonly path: string;
  readonly message: string;
}

export class Problem extends Error {
  override readonly name = "Problem";
  readonly kind: ProblemKind;
  readonly status: number;
  readonly title: string;
  readonly detail: string;
  readonly errors: readonly FieldError[] | undefined;
  /** Seconds, for 429 and 503. */
  readonly retryAfterSeconds: number | undefined;

  constructor(
    kind: ProblemKind,
    detail: string,
    extra: { readonly errors?: readonly FieldError[]; readonly retryAfterSeconds?: number } = {},
  ) {
    super(detail);
    this.kind = kind;
    this.status = PROBLEM_KINDS[kind].status;
    this.title = PROBLEM_KINDS[kind].title;
    this.detail = detail;
    this.errors = extra.errors;
    this.retryAfterSeconds = extra.retryAfterSeconds;
  }
}

/** One resource missing or not the caller's: the two are indistinguishable on purpose. */
export function notFound(what: string): Problem {
  return new Problem("not_found", `No ${what} with that id exists in your account.`);
}

export const problemSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.int(),
    detail: z.string(),
    instance: z.string(),
    errors: z
      .array(z.object({ path: z.string(), message: z.string() }))
      .optional()
      .describe("Present on validation problems: one entry per invalid field."),
  })
  .meta({ id: "Problem" });

export type ProblemBody = z.infer<typeof problemSchema>;

export function problemBody(problem: Problem, instance: string): ProblemBody {
  return {
    type: `${TYPE_BASE}${problem.kind.replaceAll("_", "-")}`,
    title: problem.title,
    status: problem.status,
    detail: problem.detail,
    instance,
    ...(problem.errors === undefined ? {} : { errors: [...problem.errors] }),
  };
}
