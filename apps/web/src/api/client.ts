/**
 * The dashboard's one door to the API. Every response is parsed with the
 * shared contract (§0.5), which also turns ISO timestamps into Dates; every
 * error body is read as an RFC 9457 problem document.
 */
import { problemSchema, type Problem } from "@sentinel/contract";
import { ZodError, type z } from "zod";

export const API_BASE = "/api/v1";

/** A failed request, carrying the server's problem document. */
export class ApiError extends Error {
  override readonly name = "ApiError";

  constructor(
    readonly status: number,
    readonly problem: Problem,
  ) {
    super(problem.detail);
  }

  /** The message for one field (a problem path such as "body.target"), if the server gave one. */
  fieldError(field: string): string | undefined {
    return this.problem.errors?.find(
      (error) =>
        error.path === `body.${field}` ||
        error.path.startsWith(`body.${field}.`) ||
        error.path === field,
    )?.message;
  }
}

function fallbackProblem(status: number, statusText: string, path: string): Problem {
  const title = statusText === "" ? `Request failed with status ${String(status)}` : statusText;
  return {
    type: "about:blank",
    title,
    status,
    detail: `${title}. Try again in a moment.`,
    instance: path,
  };
}

async function problemOf(response: Response, path: string): Promise<Problem> {
  try {
    const parsed = problemSchema.safeParse(await response.json());
    if (parsed.success) return parsed.data;
  } catch {
    // Not JSON: a proxy or gateway error page.
  }
  return fallbackProblem(response.status, response.statusText, path);
}

type Method = "GET" | "POST" | "PATCH" | "DELETE";

export interface RequestOptions {
  readonly body?: unknown;
  readonly signal?: AbortSignal;
}

/** Sends a request and parses a 2xx body with `schema`; a 204 parses `undefined`. */
export async function request<T extends z.ZodType>(
  method: Method,
  path: string,
  schema: T,
  options: RequestOptions = {},
): Promise<z.output<T>> {
  const init: RequestInit = {
    method,
    credentials: "same-origin",
    headers: options.body === undefined ? {} : { "content-type": "application/json" },
  };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  if (options.signal !== undefined) init.signal = options.signal;

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, init);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError(0, {
      type: "about:blank",
      title: "Sentinel is unreachable",
      status: 0,
      detail: "Sentinel is unreachable. Check your connection; the dashboard retries on its own.",
      instance: path,
    });
  }
  if (!response.ok) throw new ApiError(response.status, await problemOf(response, path));
  const body: unknown = response.status === 204 ? undefined : await response.json();
  return schema.parse(body);
}

export function isUnauthenticated(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

/** A sentence for any thrown value, for toasts and inline errors. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  // A 2xx body that is not JSON, or not the contract's shape. Their own
  // messages are a parser's position or a dump of issues, not a sentence.
  if (error instanceof SyntaxError || error instanceof ZodError) {
    return "Sentinel sent a reply this page could not read. Reload the page and try again.";
  }
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}
