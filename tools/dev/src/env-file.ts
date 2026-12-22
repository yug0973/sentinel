/**
 * Builds a working .env from .env.example: every line is kept, and the two
 * secrets the example leaves blank are filled with fresh random values.
 */
import { randomBytes } from "node:crypto";

/** Generators for the secrets, in the formats @sentinel/config validates. */
const SECRETS: Readonly<Record<string, () => string>> = {
  SESSION_SECRET: () => randomBytes(48).toString("base64"),
  ENCRYPTION_KEY: () => randomBytes(32).toString("base64"),
};

/**
 * @throws if the template has no blank line for a secret: a silent miss
 * would surface later as a confusing startup failure.
 */
export function fillSecrets(template: string): string {
  let contents = template;
  for (const [name, generate] of Object.entries(SECRETS)) {
    const blank = new RegExp(`^${name}=[ \\t]*$`, "m");
    if (!blank.test(contents)) {
      throw new Error(`.env.example has no blank ${name}= line to fill`);
    }
    contents = contents.replace(blank, () => `${name}=${generate()}`);
  }
  return contents;
}
