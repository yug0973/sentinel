import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { z } from "zod";
import { startConsumerLoop } from "../../src/consumer-loop.js";
import { parseEntries } from "../../src/replies.js";
import { StreamConsumer, StreamProducer, type StreamNames } from "../../src/stream.js";
import { uniqueStreamNames } from "../support/index.js";

const payloadSchema = z.object({ n: z.int() }).strict();
type Payload = z.infer<typeof payloadSchema>;

let redis: Redis;
const consumers: StreamConsumer<Payload>[] = [];

beforeAll(() => {
  redis = new Redis(inject("redisUrl"), { maxRetriesPerRequest: 1 });
});
afterAll(async () => {
  for (const consumer of consumers) consumer.close();
  await redis.quit();
});

function consumer(
  names: StreamNames,
  consumerId: string,
  overrides: { visibilityTimeoutMs?: number; maxDeliveries?: number } = {},
): StreamConsumer<Payload> {
  const created = new StreamConsumer({
    redis,
    names,
    consumerId,
    schema: payloadSchema,
    visibilityTimeoutMs: overrides.visibilityTimeoutMs ?? 200,
    maxDeliveries: overrides.maxDeliveries ?? 5,
    blockMs: 100,
  });
  consumers.push(created);
  return created;
}

async function deadLetters(names: StreamNames) {
  return parseEntries(await redis.call("xrange", names.deadLetterStream, "-", "+"));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("StreamProducer / StreamConsumer", () => {
  it("delivers each message to exactly one consumer in the group, then ACK clears it", async () => {
    const names = uniqueStreamNames();
    const producer = new StreamProducer(redis, names.stream, payloadSchema);
    const a = consumer(names, "a");
    const b = consumer(names, "b");
    await a.ensureGroup();

    await producer.addMany(Array.from({ length: 10 }, (_, n) => ({ n })));
    const fromA = await a.read(6);
    const fromB = await b.read(10);

    const seen = [...fromA, ...fromB].map((delivery) => delivery.payload.n).sort((x, y) => x - y);
    expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await a.pending()).toBe(10);

    for (const delivery of [...fromA, ...fromB]) await a.ack(delivery.id);
    expect(await a.pending()).toBe(0);
    expect(await a.depth()).toBe(10);
  });

  it("delivers messages enqueued before the group existed", async () => {
    const names = uniqueStreamNames();
    await new StreamProducer(redis, names.stream, payloadSchema).add({ n: 1 });
    const late = consumer(names, "late");
    await late.ensureGroup();
    await late.ensureGroup(); // idempotent: BUSYGROUP is swallowed
    expect((await late.read(10)).map((delivery) => delivery.payload)).toEqual([{ n: 1 }]);
  });

  it("recovers by itself when Redis loses the stream and its group", async () => {
    const names = uniqueStreamNames();
    const producer = new StreamProducer(redis, names.stream, payloadSchema);
    const steady = consumer(names, "steady");
    await steady.ensureGroup();
    const handled: number[] = [];
    const loop = startConsumerLoop({
      consumer: steady,
      concurrency: 1,
      errorBackoffMs: 50,
      handler: ({ payload }) => {
        handled.push(payload.n);
        return Promise.resolve("ack");
      },
    });
    try {
      await producer.add({ n: 1 });
      await expect.poll(() => handled).toEqual([1]);

      // What a restart without persistence leaves behind: nothing.
      await redis.del(names.stream);
      await producer.add({ n: 2 });
      await expect.poll(() => handled).toEqual([1, 2]);
    } finally {
      await loop.stop();
    }
  });

  it("refuses to enqueue an invalid payload", async () => {
    const names = uniqueStreamNames();
    const producer = new StreamProducer(redis, names.stream, payloadSchema);
    await expect(producer.addMany([{ n: 1 }, { n: 1.5 }])).rejects.toThrow();
    expect(await redis.call("exists", names.stream)).toBe(0);
  });

  it("dead-letters a malformed message on first read instead of returning it", async () => {
    const names = uniqueStreamNames();
    const reader = consumer(names, "reader");
    await reader.ensureGroup();
    await redis.call("xadd", names.stream, "*", "payload", '{"n":"seven"}');
    await redis.call("xadd", names.stream, "*", "payload", "not json");
    await new StreamProducer(redis, names.stream, payloadSchema).add({ n: 7 });

    expect((await reader.read(10)).map((delivery) => delivery.payload)).toEqual([{ n: 7 }]);
    const letters = await deadLetters(names);
    expect(letters.map((letter) => letter.fields["reason"])).toEqual([
      expect.stringContaining("invalid payload: n:") as unknown,
      "invalid payload: not JSON",
    ]);
    expect(letters[0]?.fields["payload"]).toBe('{"n":"seven"}');
    expect(await reader.pending()).toBe(1);
    expect(await reader.deadLetterDepth()).toBe(2);
  });
});

describe("reaper (§3.7)", () => {
  it("reclaims a message abandoned by a crashed consumer after the visibility timeout", async () => {
    const names = uniqueStreamNames();
    const crashed = consumer(names, "crashed");
    const survivor = consumer(names, "survivor");
    await crashed.ensureGroup();
    await new StreamProducer(redis, names.stream, payloadSchema).add({ n: 42 });

    const [taken] = await crashed.read(1);
    expect(taken?.payload).toEqual({ n: 42 });

    expect(await survivor.reap()).toEqual([]); // not idle long enough yet
    await sleep(250);
    const reclaimed = await survivor.reap();
    expect(reclaimed).toEqual([{ id: taken?.id, payload: { n: 42 } }]);

    const [owner] = (await redis.call("xpending", names.stream, names.group, "-", "+", "10")) as [
      string,
      string,
      number,
      number,
    ][];
    expect(owner?.[1]).toBe("survivor");
    expect(owner?.[3]).toBe(2);
  });

  it("dead-letters a message that keeps failing after maxDeliveries", async () => {
    const names = uniqueStreamNames();
    const worker = consumer(names, "worker", { maxDeliveries: 3 });
    await worker.ensureGroup();
    await new StreamProducer(redis, names.stream, payloadSchema).add({ n: 13 });

    await worker.read(1); // delivery 1
    await sleep(250);
    expect(await worker.reap()).toHaveLength(1); // delivery 2
    await sleep(250);
    expect(await worker.reap()).toHaveLength(1); // delivery 3
    await sleep(250);
    expect(await worker.reap()).toEqual([]); // 3 ≥ maxDeliveries → DLQ

    expect(await worker.pending()).toBe(0);
    const [letter] = await deadLetters(names);
    expect(letter?.fields).toMatchObject({
      stream: names.stream,
      payload: '{"n":13}',
      reason: "not acknowledged after 3 deliveries",
      deliveries: "3",
    });
  });
});

describe("consumer loop", () => {
  it("acks handled messages, keeps failed ones pending and retries them via the reaper", async () => {
    const names = uniqueStreamNames();
    const source = consumer(names, "loop");
    await source.ensureGroup();
    await new StreamProducer(redis, names.stream, payloadSchema).addMany([{ n: 1 }, { n: 2 }]);

    const attempts = new Map<number, number>();
    const errors: string[] = [];
    const loop = startConsumerLoop({
      consumer: source,
      concurrency: 4,
      reapIntervalMs: 60_000,
      handler: ({ payload }) => {
        const attempt = (attempts.get(payload.n) ?? 0) + 1;
        attempts.set(payload.n, attempt);
        if (payload.n === 2 && attempt === 1) return Promise.reject(new Error("transient"));
        return Promise.resolve("ack");
      },
      onHandlerError: (error) => errors.push(String(error)),
    });

    await expect.poll(() => attempts.get(2)).toBe(1);
    await expect.poll(() => source.pending()).toBe(1);
    await sleep(250);
    expect(await loop.reapNow()).toBe(1);
    await expect.poll(() => source.pending()).toBe(0);
    await loop.stop();

    expect(Object.fromEntries(attempts)).toEqual({ 1: 1, 2: 2 });
    expect(errors).toEqual(["Error: transient"]);
  });

  it("never runs more than `concurrency` handlers at once and drains on stop", async () => {
    const names = uniqueStreamNames();
    const source = consumer(names, "bounded");
    await source.ensureGroup();
    await new StreamProducer(redis, names.stream, payloadSchema).addMany(
      Array.from({ length: 12 }, (_, n) => ({ n })),
    );

    let running = 0;
    let peak = 0;
    let done = 0;
    const loop = startConsumerLoop({
      consumer: source,
      concurrency: 3,
      handler: async () => {
        running += 1;
        peak = Math.max(peak, running);
        await sleep(30);
        running -= 1;
        done += 1;
        return "ack";
      },
    });

    await expect.poll(() => done, { timeout: 5_000 }).toBe(12);
    await loop.stop();
    expect(peak).toBe(3);
    expect(loop.inFlight()).toBe(0);
    expect(await source.pending()).toBe(0);
  });

  it("dead-letters when the handler says the message can never succeed", async () => {
    const names = uniqueStreamNames();
    const source = consumer(names, "poison");
    await source.ensureGroup();
    await new StreamProducer(redis, names.stream, payloadSchema).add({ n: 9 });

    const loop = startConsumerLoop({
      consumer: source,
      concurrency: 1,
      handler: () => Promise.resolve({ deadLetter: "monitor no longer exists" }),
    });
    await expect.poll(async () => (await deadLetters(names)).length).toBe(1);
    await loop.stop();

    expect(await source.pending()).toBe(0);
    expect((await deadLetters(names))[0]?.fields["reason"]).toBe("monitor no longer exists");
  });
});
