export interface ConfigIssue {
  /** The environment variable at fault, e.g. `DATABASE_URL`. */
  readonly variable: string;
  /** A human-readable explanation. Never contains the variable's value. */
  readonly message: string;
}

/**
 * Thrown when the environment fails validation at startup.
 *
 * This is one of the few places Sentinel throws rather than returning a Result:
 * a misconfigured process is an unrecoverable startup failure and must crash
 * immediately with a message an operator can act on.
 */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[]) {
    super(ConfigError.format(issues));
    this.issues = Object.freeze([...issues]);
  }

  private static format(issues: readonly ConfigIssue[]): string {
    const noun = issues.length === 1 ? "variable" : "variables";
    const lines = issues.map((issue) => `  - ${issue.variable}: ${issue.message}`);
    return [`Invalid environment: ${issues.length} ${noun} failed validation.`, ...lines].join(
      "\n",
    );
  }
}
