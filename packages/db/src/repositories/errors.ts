/** Postgres SQLSTATE for unique_violation. */
const UNIQUE_VIOLATION = "23505";

interface PgErrorShape {
  readonly code?: unknown;
  readonly constraint?: unknown;
  readonly cause?: unknown;
}

/**
 * True when `error` (or the error it wraps — Drizzle wraps driver errors)
 * is a unique violation, optionally of a specific constraint.
 */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
    const shape = current as PgErrorShape;
    if (shape.code === UNIQUE_VIOLATION) {
      return constraint === undefined || shape.constraint === constraint;
    }
    current = shape.cause;
  }
  return false;
}

/** Postgres SQLSTATE for foreign_key_violation. */
const FOREIGN_KEY_VIOLATION = "23503";

/** True when `error` (or an error it wraps) is a foreign-key violation. */
export function isForeignKeyViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
    const shape = current as PgErrorShape;
    if (shape.code === FOREIGN_KEY_VIOLATION) return true;
    current = shape.cause;
  }
  return false;
}
