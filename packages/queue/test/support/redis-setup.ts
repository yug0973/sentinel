/**
 * Vitest global setup: one Redis 7 container for the whole integration run.
 * Exported as `@sentinel/queue/testing` so app packages reuse it.
 */
import { RedisContainer } from "@testcontainers/redis";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    redisUrl: string;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const container = await new RedisContainer("redis:7-alpine").start();
  project.provide("redisUrl", container.getConnectionUrl());
  return async () => {
    await container.stop();
  };
}
