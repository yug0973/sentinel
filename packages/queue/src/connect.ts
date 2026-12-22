import { Redis } from "ioredis";

/**
 * The Redis client every process uses.
 *
 * `family: 0` resolves both IPv4 and IPv6. Fly's private network names
 * (`<app>.internal`) resolve to IPv6 only, and ioredis's default of IPv4
 * would fail to connect to them; plain hostnames and IPv4 still work.
 * A command fails after three reconnect attempts rather than queueing
 * forever, so a Redis outage surfaces in logs and readiness checks.
 */
export function connectRedis(url: string): Redis {
  return new Redis(url, { family: 0, maxRetriesPerRequest: 3 });
}
