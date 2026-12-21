/**
 * A discriminated success-or-failure value (§0.6).
 *
 * Fallible I/O at domain boundaries — probe execution, notification delivery,
 * repository writes that can hit a business conflict — returns a Result
 * instead of throwing, so the failure is visible in the signature and the
 * compiler forces the caller to handle it.
 */
export type Result<T, E> = Ok<T> | Err<E>;

export interface Ok<T> {
  readonly ok: true;
  readonly value: T;
}

export interface Err<E> {
  readonly ok: false;
  readonly error: E;
}

export function ok<T>(value: T): Ok<T> {
  return { ok: true, value };
}

export function err<E>(error: E): Err<E> {
  return { ok: false, error };
}

export function isOk<T, E>(result: Result<T, E>): result is Ok<T> {
  return result.ok;
}

export function isErr<T, E>(result: Result<T, E>): result is Err<E> {
  return !result.ok;
}

export function map<T, U, E>(result: Result<T, E>, fn: (value: T) => U): Result<U, E> {
  return result.ok ? ok(fn(result.value)) : result;
}

export function mapErr<T, E, F>(result: Result<T, E>, fn: (error: E) => F): Result<T, F> {
  return result.ok ? result : err(fn(result.error));
}

export function andThen<T, U, E, F>(
  result: Result<T, E>,
  fn: (value: T) => Result<U, F>,
): Result<U, E | F> {
  return result.ok ? fn(result.value) : result;
}

export function unwrapOr<T, E>(result: Result<T, E>, fallback: T): T {
  return result.ok ? result.value : fallback;
}

/** Thrown only by `unwrap` on an Err: reaching it is a programmer error. */
export class UnwrapError extends Error {
  override readonly name = "UnwrapError";
  readonly error: unknown;

  constructor(error: unknown) {
    super(`Called unwrap on an Err: ${describe(error)}`);
    this.error = error;
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * Returns the value or throws. Use only where an Err is impossible by
 * construction (tests, startup); domain code must branch on `ok`.
 */
export function unwrap<T, E>(result: Result<T, E>): T {
  if (result.ok) return result.value;
  throw new UnwrapError(result.error);
}

/**
 * Runs a promise-returning function and captures a rejection as an Err.
 * The bridge from throwing libraries into Result-returning domain code.
 */
export async function fromPromise<T, E>(
  fn: () => Promise<T>,
  onError: (cause: unknown) => E,
): Promise<Result<T, E>> {
  try {
    return ok(await fn());
  } catch (cause) {
    return err(onError(cause));
  }
}
