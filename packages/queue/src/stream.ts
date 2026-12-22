/**
 * Redis Streams with consumer groups, hand-rolled (§2.3, §3.7).
 *
 *   producer   XADD <stream> MAXLEN ~ 100000 * payload <json>
 *   consumer   XREADGROUP GROUP <group> <consumer> BLOCK 5000 COUNT n STREAMS <stream> >
 *   complete   XACK — only after the work is durably committed, never before
 *   reaper     XAUTOCLAIM idle > visibility timeout → retried by this consumer
 *   poison     delivered ≥ maxDeliveries → XADD to the DLQ with a reason, then XACK
 *
 * Delivery is at-least-once. Consumers make processing idempotent (probe
 * results are keyed on (monitor_id, scheduled_for, region)), which makes the
 * whole pipeline effectively-once.
 */
import type { Redis } from "ioredis";
import type { z } from "zod";
import {
  parseAutoClaim,
  parseEntries,
  parsePendingCount,
  parsePendingRange,
  parseReadGroup,
  type StreamEntry,
} from "./replies.js";

/** Approximate cap per stream: bounded memory even if every consumer is down. */
export const STREAM_MAX_LENGTH = 100_000;
const PAYLOAD_FIELD = "payload";

export interface StreamNames {
  readonly stream: string;
  readonly group: string;
  readonly deadLetterStream: string;
}

export const PROBE_JOBS: StreamNames = {
  stream: "probe-jobs",
  group: "probe-workers",
  deadLetterStream: "probe-jobs-dlq",
};

export const NOTIFICATIONS: StreamNames = {
  stream: "notifications",
  group: "notifiers",
  deadLetterStream: "notifications-dlq",
};

/** Raw XADD command for a payload, for use in pipelines alongside other work. */
export function xaddCommand(stream: string, payload: unknown): string[] {
  return [
    "xadd",
    stream,
    "MAXLEN",
    "~",
    String(STREAM_MAX_LENGTH),
    "*",
    PAYLOAD_FIELD,
    JSON.stringify(payload),
  ];
}

async function execPipeline(redis: Redis, commands: string[][]): Promise<unknown[]> {
  if (commands.length === 0) return [];
  const results = await redis.pipeline(commands).exec();
  if (results === null) throw new Error("Redis pipeline was discarded");
  return results.map(([error, value]) => {
    if (error !== null) throw error;
    return value;
  });
}

export class StreamProducer<T> {
  constructor(
    private readonly redis: Redis,
    private readonly stream: string,
    private readonly schema: z.ZodType<T>,
  ) {}

  /**
   * Validates and appends payloads in one round trip; returns their entry ids
   * in order. Validation happens before anything is sent, so a bad payload
   * enqueues nothing.
   */
  async addMany(payloads: readonly T[]): Promise<string[]> {
    const commands = payloads.map((payload) =>
      xaddCommand(this.stream, this.schema.parse(payload)),
    );
    const ids = await execPipeline(this.redis, commands);
    return ids.map((id) => {
      if (typeof id !== "string") throw new Error("XADD returned a non-string id");
      return id;
    });
  }

  async add(payload: T): Promise<string> {
    const [id] = await this.addMany([payload]);
    if (id === undefined) throw new Error("XADD returned no id");
    return id;
  }
}

export interface Delivery<T> {
  readonly id: string;
  readonly payload: T;
}

export interface DeadLetter {
  readonly originalId: string;
  readonly stream: string;
  readonly payload: string;
  readonly reason: string;
  readonly deliveries: number;
  readonly failedAt: string;
}

/**
 * Raw XADD of a dead letter, for producers that dead-letter work which did
 * not arrive as a stream message (the notifier's exhausted deliveries).
 */
export function deadLetterCommand(deadLetterStream: string, letter: DeadLetter): string[] {
  return [
    "xadd",
    deadLetterStream,
    "MAXLEN",
    "~",
    String(STREAM_MAX_LENGTH),
    "*",
    ...Object.entries(letter).flatMap(([field, value]) => [field, String(value)]),
  ];
}

export interface StreamConsumerOptions<T> {
  readonly redis: Redis;
  readonly names: StreamNames;
  /** `${hostname}-${pid}`: stable per process, distinct per instance (§3.7). */
  readonly consumerId: string;
  readonly schema: z.ZodType<T>;
  /** A message pending longer than this is presumed abandoned and reclaimed. */
  readonly visibilityTimeoutMs: number;
  /** A message delivered this many times without an ACK is dead-lettered. */
  readonly maxDeliveries: number;
  /** XREADGROUP BLOCK duration. */
  readonly blockMs?: number;
  /** Messages examined per reaper pass. */
  readonly reapBatchSize?: number;
}

export class StreamConsumer<T> {
  readonly names: StreamNames;
  readonly consumerId: string;
  readonly visibilityTimeoutMs: number;
  readonly maxDeliveries: number;
  private readonly redis: Redis;
  /** XREADGROUP BLOCK holds its connection; ACKs and claims must not queue behind it. */
  private readonly blocking: Redis;
  private readonly schema: z.ZodType<T>;
  private readonly blockMs: number;
  private readonly reapBatchSize: number;

  constructor(options: StreamConsumerOptions<T>) {
    if (options.maxDeliveries < 1) throw new RangeError("maxDeliveries must be at least 1");
    this.redis = options.redis;
    this.blocking = options.redis.duplicate();
    this.names = options.names;
    this.consumerId = options.consumerId;
    this.schema = options.schema;
    this.visibilityTimeoutMs = options.visibilityTimeoutMs;
    this.maxDeliveries = options.maxDeliveries;
    this.blockMs = options.blockMs ?? 5_000;
    this.reapBatchSize = options.reapBatchSize ?? 50;
  }

  /**
   * Creates the group if missing. It starts at "0", not "$": jobs enqueued
   * before the first worker ever started must still be delivered.
   */
  async ensureGroup(): Promise<void> {
    try {
      await this.redis.call(
        "xgroup",
        "CREATE",
        this.names.stream,
        this.names.group,
        "0",
        "MKSTREAM",
      );
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith("BUSYGROUP")) throw error;
    }
  }

  /**
   * Blocks up to `blockMs` for at most `count` new messages. Messages whose
   * payload fails the schema can never succeed: they are dead-lettered at
   * once and not returned.
   *
   * If the group is gone (Redis restarted without its data), it is recreated
   * and nothing is returned; the next read finds whatever was enqueued since.
   */
  async read(count: number): Promise<Delivery<T>[]> {
    try {
      return await this.readNew(count);
    } catch (error) {
      if (!isMissingGroup(error)) throw error;
      await this.ensureGroup();
      return [];
    }
  }

  private async readNew(count: number): Promise<Delivery<T>[]> {
    const raw = await this.blocking.call(
      "xreadgroup",
      "GROUP",
      this.names.group,
      this.consumerId,
      "COUNT",
      String(count),
      "BLOCK",
      String(this.blockMs),
      "STREAMS",
      this.names.stream,
      ">",
    );
    return this.decode(parseReadGroup(raw), 1);
  }

  async ack(id: string): Promise<void> {
    await this.redis.call("xack", this.names.stream, this.names.group, id);
  }

  /** Moves a message to the dead-letter stream and acknowledges it, atomically. */
  async deadLetter(id: string, payload: string, reason: string, deliveries: number): Promise<void> {
    const letter: DeadLetter = {
      originalId: id,
      stream: this.names.stream,
      payload,
      reason,
      deliveries,
      failedAt: new Date().toISOString(),
    };
    const results = await this.redis
      .multi([
        deadLetterCommand(this.names.deadLetterStream, letter),
        ["xack", this.names.stream, this.names.group, id],
      ])
      .exec();
    if (results === null) throw new Error("dead-letter transaction was discarded");
    for (const [error] of results) if (error !== null) throw error;
  }

  /**
   * One reaper pass (§3.7):
   *  1. Messages idle past the visibility timeout that have already been
   *     delivered `maxDeliveries` times are dead-lettered.
   *  2. The rest of the idle messages are claimed by this consumer (XAUTOCLAIM
   *     increments their delivery count) and returned for retry.
   */
  async reap(): Promise<Delivery<T>[]> {
    const idle = parsePendingRange(
      await this.redis.call(
        "xpending",
        this.names.stream,
        this.names.group,
        "IDLE",
        String(this.visibilityTimeoutMs),
        "-",
        "+",
        String(this.reapBatchSize),
      ),
    );
    for (const entry of idle.filter((pending) => pending.deliveries >= this.maxDeliveries)) {
      const [stored] = parseEntries(
        await this.redis.call("xrange", this.names.stream, entry.id, entry.id),
      );
      await this.deadLetter(
        entry.id,
        stored?.fields[PAYLOAD_FIELD] ?? "",
        `not acknowledged after ${entry.deliveries} deliveries`,
        entry.deliveries,
      );
    }

    const claimed = parseAutoClaim(
      await this.redis.call(
        "xautoclaim",
        this.names.stream,
        this.names.group,
        this.consumerId,
        String(this.visibilityTimeoutMs),
        "0-0",
        "COUNT",
        String(this.reapBatchSize),
      ),
    );
    const deliveries = new Map(idle.map((entry) => [entry.id, entry.deliveries + 1]));
    return this.decode(claimed.entries, (id) => deliveries.get(id) ?? 1);
  }

  /** XLEN of the main stream. */
  async depth(): Promise<number> {
    return Number(await this.redis.call("xlen", this.names.stream));
  }

  /** Messages delivered to the group and not yet acknowledged. */
  async pending(): Promise<number> {
    return parsePendingCount(
      await this.redis.call("xpending", this.names.stream, this.names.group),
    );
  }

  async deadLetterDepth(): Promise<number> {
    return Number(await this.redis.call("xlen", this.names.deadLetterStream));
  }

  /** Releases the blocking connection; the shared one belongs to the caller. */
  close(): void {
    this.blocking.disconnect();
  }

  private async decode(
    entries: readonly StreamEntry[],
    deliveries: number | ((id: string) => number),
  ): Promise<Delivery<T>[]> {
    const valid: Delivery<T>[] = [];
    for (const entry of entries) {
      const raw = entry.fields[PAYLOAD_FIELD] ?? "";
      const count = typeof deliveries === "number" ? deliveries : deliveries(entry.id);
      const parsed = parsePayload(raw, this.schema);
      if (parsed.ok) valid.push({ id: entry.id, payload: parsed.value });
      else await this.deadLetter(entry.id, raw, `invalid payload: ${parsed.reason}`, count);
    }
    return valid;
  }
}

/** Redis's reply when the stream or its consumer group does not exist. */
function isMissingGroup(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("NOGROUP");
}

function parsePayload<T>(
  raw: string,
  schema: z.ZodType<T>,
): { ok: true; value: T } | { ok: false; reason: string } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "not JSON" };
  }
  const result = schema.safeParse(json);
  if (result.success) return { ok: true, value: result.data };
  const issues = result.error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
  return { ok: false, reason: issues.join("; ") };
}
