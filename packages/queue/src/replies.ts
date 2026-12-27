/**
 * Parsers for raw Redis Streams replies (RESP2 arrays, as ioredis returns
 * them from `call`). Redis is a trust boundary like any other: a reply that
 * does not have the documented shape is a protocol error, not data.
 */

export class ReplyShapeError extends Error {
  override readonly name = "ReplyShapeError";
}

export interface StreamEntry {
  readonly id: string;
  readonly fields: Readonly<Record<string, string>>;
}

export interface PendingEntry {
  readonly id: string;
  readonly consumer: string;
  readonly idleMs: number;
  /** Times this message has been delivered (XREADGROUP and claims). */
  readonly deliveries: number;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function asArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new ReplyShapeError(`${what}: expected an array`);
  return value;
}

function asString(value: unknown, what: string): string {
  if (!isString(value)) throw new ReplyShapeError(`${what}: expected a string`);
  return value;
}

function asInteger(value: unknown, what: string): number {
  // Not parseInt: it would accept "3x" as 3.
  const number =
    typeof value === "number" ? value : /^-?\d+$/.test(asString(value, what)) ? Number(value) : NaN;
  if (!Number.isSafeInteger(number)) throw new ReplyShapeError(`${what}: expected an integer`);
  return number;
}

/**
 * One entry: [id, [field, value, field, value, ...]]. The field list is nil
 * for an entry that was deleted (e.g. trimmed by MAXLEN) while still pending;
 * that yields null so callers can drop it.
 */
export function parseEntry(raw: unknown): StreamEntry | null {
  const [id, fieldList] = asArray(raw, "entry");
  const entryId = asString(id, "entry id");
  if (fieldList === null) return null;
  const flat = asArray(fieldList, "entry fields");
  if (flat.length % 2 !== 0) throw new ReplyShapeError("entry fields: odd length");
  const fields: Record<string, string> = {};
  for (let index = 0; index < flat.length; index += 2) {
    fields[asString(flat[index], "field name")] = asString(flat[index + 1], "field value");
  }
  return { id: entryId, fields };
}

export function parseEntries(raw: unknown): StreamEntry[] {
  return asArray(raw, "entries")
    .map(parseEntry)
    .filter((entry): entry is StreamEntry => entry !== null);
}

/** XREADGROUP ... STREAMS <one stream> → [[stream, entries]] or nil on BLOCK timeout. */
export function parseReadGroup(raw: unknown): StreamEntry[] {
  if (raw === null) return [];
  const [first] = asArray(raw, "xreadgroup");
  if (first === undefined) return [];
  const [, entries] = asArray(first, "xreadgroup stream");
  return parseEntries(entries);
}

export interface AutoClaimReply {
  /** Cursor for the next XAUTOCLAIM call; "0-0" when the scan is complete. */
  readonly next: string;
  readonly entries: StreamEntry[];
}

/** XAUTOCLAIM → [next-cursor, entries, deleted-ids] (Redis ≥ 7). */
export function parseAutoClaim(raw: unknown): AutoClaimReply {
  const [next, entries] = asArray(raw, "xautoclaim");
  return { next: asString(next, "xautoclaim cursor"), entries: parseEntries(entries) };
}

/** Extended XPENDING (with a range) → [[id, consumer, idle-ms, deliveries], ...]. */
export function parsePendingRange(raw: unknown): PendingEntry[] {
  return asArray(raw, "xpending").map((row) => {
    const [id, consumer, idle, deliveries] = asArray(row, "xpending row");
    return {
      id: asString(id, "xpending id"),
      consumer: asString(consumer, "xpending consumer"),
      idleMs: asInteger(idle, "xpending idle"),
      deliveries: asInteger(deliveries, "xpending deliveries"),
    };
  });
}

/** Summary XPENDING → [count, smallest-id, greatest-id, consumers]; returns the count. */
export function parsePendingCount(raw: unknown): number {
  const [count] = asArray(raw, "xpending summary");
  return asInteger(count, "xpending count");
}
