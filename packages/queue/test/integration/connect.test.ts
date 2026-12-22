import { afterEach, describe, expect, inject, it } from "vitest";
import type { Redis } from "ioredis";
import { connectRedis } from "../../src/index.js";

let client: Redis | null = null;
afterEach(async () => {
  await client?.quit();
  client = null;
});

describe("connectRedis", () => {
  it("connects, resolving IPv4 and IPv6 so Fly's IPv6-only .internal names work", async () => {
    client = connectRedis(inject("redisUrl"));
    expect(client.options.family).toBe(0);
    expect(client.options.maxRetriesPerRequest).toBe(3);
    expect(await client.ping()).toBe("PONG");
  });
});
