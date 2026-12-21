import { createServer } from "node:net";
import { createProbeTarget, type BehaviourPatch, type ProbeTarget } from "@sentinel/probe-target";
import type { HttpDefinition, KeywordDefinition } from "../src/definition.js";
import { createProbeEnvironment, type ProbeEnvironmentOptions } from "../src/environment.js";
import type { ResolvedAddress, Resolver } from "../src/net.js";

export interface RunningTarget {
  readonly target: ProbeTarget;
  readonly port: number;
  readonly host: string;
  url(path?: string): string;
  close(): Promise<void>;
}

export async function startTarget(
  behaviour: BehaviourPatch = {},
  host = "127.0.0.1",
): Promise<RunningTarget> {
  const target = createProbeTarget(behaviour);
  const port = await target.listen(0, host);
  const authority = host.includes(":") ? `[${host}]` : host;
  return {
    target,
    port,
    host,
    url: (path = "/") => `http://${authority}:${port}${path}`,
    close: () => target.close(),
  };
}

/** A port that was free a moment ago and has nothing listening on it. */
export async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port bound");
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
  return address.port;
}

/** Loopback stands in for "the public internet" in tests; nothing else is exempt. */
export const LOOPBACK_ALLOWED: ProbeEnvironmentOptions = { allowCidrs: ["127.0.0.1/32"] };

export function testEnvironment(options: ProbeEnvironmentOptions = {}) {
  return createProbeEnvironment({ ...LOOPBACK_ALLOWED, ...options });
}

export function httpDefinition(
  url: string,
  overrides: Partial<HttpDefinition> = {},
): HttpDefinition {
  return {
    type: "http",
    url,
    method: "GET",
    headers: {},
    body: null,
    expectedStatusCodes: [200],
    followRedirects: true,
    verifyTls: true,
    timeoutMs: 5_000,
    ...overrides,
  };
}

export function keywordDefinition(
  url: string,
  keyword: string,
  keywordMatch: KeywordDefinition["keywordMatch"],
  overrides: Partial<Omit<KeywordDefinition, "type">> = {},
): KeywordDefinition {
  return { ...httpDefinition(url), type: "keyword", keyword, keywordMatch, ...overrides };
}

/**
 * A resolver driven by a script: each lookup of a name returns the next
 * answer for that name (the last answer repeats). Records every lookup.
 */
export function scriptedResolver(
  script: Record<string, readonly (readonly string[])[]>,
): Resolver & {
  readonly lookups: string[];
} {
  const lookups: string[] = [];
  const counts = new Map<string, number>();
  const resolver = (hostname: string): Promise<readonly ResolvedAddress[]> => {
    lookups.push(hostname);
    const answers = script[hostname];
    if (answers === undefined || answers.length === 0) {
      return Promise.reject(
        Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" }),
      );
    }
    const index = counts.get(hostname) ?? 0;
    counts.set(hostname, index + 1);
    const addresses = answers[Math.min(index, answers.length - 1)] ?? [];
    return Promise.resolve(
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }) as const),
    );
  };
  return Object.assign(resolver, { lookups });
}

/** A resolver whose lookups never settle: proves the deadline covers DNS. */
export const hangingResolver: Resolver = () => new Promise(() => undefined);
