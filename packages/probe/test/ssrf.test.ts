/**
 * §4.3 end to end: the guard as the probes actually use it. Every blocked case
 * must come back as `ssrf_blocked` — never as a connection error, which would
 * mean a socket was attempted — and must never reach the target.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createProbeEnvironment, executeProbe, type ProbeOutcome } from "../src/index.js";
import {
  httpDefinition,
  scriptedResolver,
  startTarget,
  testEnvironment,
  type RunningTarget,
} from "./helpers.js";

const never = new AbortController().signal;
/** Production configuration: nothing allow-listed. */
const production = createProbeEnvironment();

function expectBlocked(outcome: ProbeOutcome): void {
  expect(outcome.kind).toBe("failure");
  if (outcome.kind === "failure") expect(outcome.errorClass, outcome.message).toBe("ssrf_blocked");
}

let running: RunningTarget[] = [];
afterEach(async () => {
  await Promise.all(running.map((target) => target.close()));
  running = [];
});

async function start(...args: Parameters<typeof startTarget>): Promise<RunningTarget> {
  const target = await startTarget(...args);
  running.push(target);
  return target;
}

describe("literal addresses in the monitor URL", () => {
  it.each([
    "http://127.0.0.1/",
    "http://127.255.255.254:8080/",
    "http://10.0.0.1/",
    "http://172.16.5.4/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://0.0.0.0/",
    "http://100.64.0.1/",
    "http://192.0.0.8/",
    "http://192.0.2.1/",
    "http://198.18.0.1/",
    "http://224.0.0.1/",
    "http://240.0.0.1/",
    "http://255.255.255.255/",
    "http://[::1]/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:169.254.169.254]/",
    "http://0x7f000001/",
    "http://2130706433/",
  ])("blocks %s", async (url) => {
    expectBlocked(await executeProbe(httpDefinition(url), never, production));
  });

  it.each(["file:///etc/passwd", "ftp://example.com/", "gopher://example.com/"])(
    "blocks the non-http scheme %s even if schema validation was bypassed",
    async (url) => {
      expectBlocked(await executeProbe(httpDefinition(url), never, production));
    },
  );
});

describe("hostnames resolving to blocked addresses", () => {
  it.each([
    ["127.0.0.1"],
    ["10.1.2.3"],
    ["169.254.169.254"],
    ["::1"],
    ["fd12::1"],
    ["::ffff:192.168.0.1"],
  ])("blocks a name resolving to %s", async (address) => {
    const resolver = scriptedResolver({ "evil.example": [[address]] });
    expectBlocked(
      await executeProbe(
        httpDefinition("http://evil.example/"),
        never,
        createProbeEnvironment({ resolver }),
      ),
    );
  });

  it("blocks a name whose answer mixes a public and a private address", async () => {
    const resolver = scriptedResolver({ "mixed.example": [["93.184.215.14", "10.0.0.5"]] });
    const outcome = await executeProbe(
      httpDefinition("http://mixed.example/"),
      never,
      createProbeEnvironment({ resolver }),
    );
    expectBlocked(outcome);
    if (outcome.kind === "failure") expect(outcome.message).toContain("10.0.0.5");
  });

  it("blocks tcp and ssl probes the same way", async () => {
    const resolver = scriptedResolver({ "db.internal.example": [["10.0.0.9"]] });
    const environment = createProbeEnvironment({ resolver });
    expectBlocked(
      await executeProbe(
        { type: "tcp", host: "db.internal.example", port: 5432, timeoutMs: 2_000 },
        never,
        environment,
      ),
    );
    expectBlocked(
      await executeProbe(
        { type: "ssl", host: "169.254.169.254", port: 443, timeoutMs: 2_000, sslWarnDays: 14 },
        never,
        environment,
      ),
    );
  });
});

describe("redirects", () => {
  let ipv6Loopback = true;
  beforeAll(async () => {
    try {
      const probe = await startTarget({}, "::1");
      await probe.close();
    } catch {
      ipv6Loopback = false;
    }
  });

  it("blocks a redirect from a public host to 127.0.0.1", async ({ skip }) => {
    // The "public" origin listens on ::1, which this test alone exempts; the
    // redirect points at 127.0.0.1, which stays blocked.
    if (!ipv6Loopback) skip("IPv6 loopback unavailable");
    const internal = await start({ body: "internal secret" });
    const publicTarget = await start({ redirectTo: internal.url("/admin") }, "::1");
    const resolver = scriptedResolver({ "public.example": [["::1"]] });

    const outcome = await executeProbe(
      httpDefinition(`http://public.example:${publicTarget.port}/`),
      never,
      createProbeEnvironment({ resolver, allowCidrs: ["::1/128"] }),
    );

    expectBlocked(outcome);
    expect(outcome).toMatchObject({ statusCode: 302 });
    if (outcome.kind === "failure") expect(outcome.message).toContain("127.0.0.1");
  });

  it.each(["http://169.254.169.254/latest/meta-data/", "http://10.0.0.1/", "http://[::1]/"])(
    "blocks a redirect from an allowed origin to %s",
    async (location) => {
      const origin = await start({ redirectTo: location });
      expectBlocked(await executeProbe(httpDefinition(origin.url()), never, testEnvironment()));
    },
  );

  it("blocks a redirect to a hostname that resolves to a private address", async () => {
    const origin = await start({ redirectTo: "http://metadata.example/computeMetadata/v1/" });
    const resolver = scriptedResolver({ "metadata.example": [["169.254.169.254"]] });
    expectBlocked(
      await executeProbe(httpDefinition(origin.url()), never, testEnvironment({ resolver })),
    );
  });

  it("blocks a redirect to a non-http scheme", async () => {
    const origin = await start({ redirectTo: "file:///etc/passwd" });
    expectBlocked(await executeProbe(httpDefinition(origin.url()), never, testEnvironment()));
  });
});

describe("DNS rebinding", () => {
  it("re-resolves on the next hop and blocks a private second answer", async () => {
    const origin = await start({ redirectTo: "/next" });
    const host = `rebind.example:${origin.port}`;
    // First answer passes the guard; the second, for the same name, does not.
    const resolver = scriptedResolver({ "rebind.example": [["127.0.0.1"], ["10.0.0.7"]] });

    const outcome = await executeProbe(
      httpDefinition(`http://${host}/start`),
      never,
      testEnvironment({ resolver }),
    );

    expectBlocked(outcome);
    if (outcome.kind === "failure") expect(outcome.message).toContain("10.0.0.7");
    expect(resolver.lookups).toEqual(["rebind.example", "rebind.example"]);
  });

  it("pins the validated address: one lookup per connection, never a second for the same hop", async () => {
    const origin = await start();
    const resolver = scriptedResolver({ "pinned.example": [["127.0.0.1"], ["10.0.0.7"]] });

    const outcome = await executeProbe(
      httpDefinition(`http://pinned.example:${origin.port}/`),
      never,
      testEnvironment({ resolver }),
    );

    expect(outcome.kind).toBe("success");
    expect(resolver.lookups).toEqual(["pinned.example"]);
  });
});
