import { randomUUID } from "node:crypto";
import type { StreamNames } from "../../src/stream.js";

export { default as redisGlobalSetup } from "./redis-setup.js";

/** Fresh stream, group and DLQ names so tests never share state. */
export function uniqueStreamNames(prefix = "test"): StreamNames {
  const id = randomUUID().slice(0, 8);
  return {
    stream: `${prefix}-${id}`,
    group: `${prefix}-group-${id}`,
    deadLetterStream: `${prefix}-${id}-dlq`,
  };
}
