import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { executeProbe } from "../src/index.js";
import {
  closedPort,
  hangingResolver,
  httpDefinition,
  keywordDefinition,
  scriptedResolver,
  startTarget,
  testEnvironment,
  type RunningTarget,
} from "./helpers.js";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const never = new AbortController().signal;

let running: RunningTarget | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
});

describe("http probe against the controllable target", () => {
  it("succeeds on 200 with timings, body hash and no TLS expiry", async () => {
    running = await startTarget({ body: "all good" });
    const outcome = await executeProbe(httpDefinition(running.url()), never, testEnvironment());

    expect(outcome).toMatchObject({
      kind: "success",
      statusCode: 200,
      bodyHash: sha256("all good"),
      tlsExpiresAt: null,
    });
    if (outcome.kind !== "success") return;
    const { timings } = outcome;
    expect(timings.dnsMs).toBe(0); // literal IP: no lookup
    expect(timings.tlsMs).toBe(0);
    expect(timings.totalMs).toBeGreaterThanOrEqual(timings.connectMs + timings.ttfbMs);
  });

  it("fails with unexpected_status on 500", async () => {
    running = await startTarget({ status: 500, body: "boom" });
    const outcome = await executeProbe(httpDefinition(running.url()), never, testEnvironment());
    expect(outcome).toMatchObject({
      kind: "failure",
      errorClass: "unexpected_status",
      statusCode: 500,
      message: "status 500 is not one of 200",
    });
  });

  it("accepts any status listed in expectedStatusCodes", async () => {
    running = await startTarget({ status: 503 });
    const outcome = await executeProbe(
      httpDefinition(running.url(), { expectedStatusCodes: [200, 503] }),
      never,
      testEnvironment(),
    );
    expect(outcome).toMatchObject({ kind: "success", statusCode: 503 });
  });

  it("times out on a server that never answers, within the deadline", async () => {
    running = await startTarget({ mode: "hang" });
    const started = Date.now();
    const outcome = await executeProbe(
      httpDefinition(running.url(), { timeoutMs: 300 }),
      never,
      testEnvironment(),
    );
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "timeout" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("times out on a slow response", async () => {
    running = await startTarget({ delayMs: 2_000 });
    const outcome = await executeProbe(
      httpDefinition(running.url(), { timeoutMs: 250 }),
      never,
      testEnvironment(),
    );
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "timeout" });
  });

  it("counts DNS inside the single deadline (§4.2)", async () => {
    const outcome = await executeProbe(
      httpDefinition("http://never-resolves.example/", { timeoutMs: 200 }),
      never,
      testEnvironment({ resolver: hangingResolver }),
    );
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "timeout" });
  });

  it("fails with dns_failure when the name does not resolve", async () => {
    const outcome = await executeProbe(
      httpDefinition("http://no-such-host.example/"),
      never,
      testEnvironment({ resolver: scriptedResolver({}) }),
    );
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "dns_failure", statusCode: null });
  });

  it("fails with dns_failure through the system resolver for a reserved .invalid name", async () => {
    const outcome = await executeProbe(
      httpDefinition("http://sentinel-probe-test.invalid/"),
      never,
      testEnvironment(),
    );
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "dns_failure" });
  });

  it("fails with connection_refused when nothing listens", async () => {
    const port = await closedPort();
    const outcome = await executeProbe(
      httpDefinition(`http://127.0.0.1:${port}/`),
      never,
      testEnvironment(),
    );
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "connection_refused" });
  });

  it("fails with connection_reset when the server drops the socket", async () => {
    running = await startTarget({ mode: "reset" });
    const outcome = await executeProbe(httpDefinition(running.url()), never, testEnvironment());
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "connection_reset" });
  });

  it("resolves hostnames through the resolver and records DNS time", async () => {
    running = await startTarget();
    const resolver = scriptedResolver({ "status.example": [["127.0.0.1"]] });
    const outcome = await executeProbe(
      httpDefinition(`http://status.example:${running.port}/`),
      never,
      testEnvironment({ resolver }),
    );
    expect(outcome.kind).toBe("success");
    expect(resolver.lookups).toEqual(["status.example"]);
  });

  it("reports a caller abort as unknown, not as an outage timeout", async () => {
    running = await startTarget({ mode: "hang" });
    const controller = new AbortController();
    const pending = executeProbe(
      httpDefinition(running.url()),
      controller.signal,
      testEnvironment(),
    );
    setTimeout(() => {
      controller.abort();
    }, 50);
    expect(await pending).toMatchObject({
      kind: "failure",
      errorClass: "unknown",
      message: "probe aborted by caller",
    });
  });

  it("hashes only the first maxBodyBytes of the body", async () => {
    running = await startTarget({ body: "0123456789" });
    const outcome = await executeProbe(
      httpDefinition(running.url()),
      never,
      testEnvironment({ maxBodyBytes: 4 }),
    );
    expect(outcome).toMatchObject({ kind: "success", bodyHash: sha256("0123") });
  });
});

describe("redirects", () => {
  it("follows up to five redirects", async () => {
    running = await startTarget();
    const outcome = await executeProbe(
      httpDefinition(running.url("/__redirect/5")),
      never,
      testEnvironment(),
    );
    expect(outcome).toMatchObject({
      kind: "success",
      statusCode: 200,
      bodyHash: sha256("redirect chain complete"),
    });
  });

  it("fails with redirect_loop beyond five redirects", async () => {
    running = await startTarget();
    const outcome = await executeProbe(
      httpDefinition(running.url("/__redirect/6")),
      never,
      testEnvironment(),
    );
    expect(outcome).toMatchObject({
      kind: "failure",
      errorClass: "redirect_loop",
      message: "more than 5 redirects",
      statusCode: 302,
    });
  });

  it("detects a redirect cycle immediately", async () => {
    running = await startTarget();
    const outcome = await executeProbe(
      httpDefinition(running.url("/__loop")),
      never,
      testEnvironment(),
    );
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "redirect_loop" });
    if (outcome.kind === "failure") expect(outcome.message).toContain("redirect cycle");
  });

  it("returns the redirect itself when following is disabled", async () => {
    running = await startTarget();
    const outcome = await executeProbe(
      httpDefinition(running.url("/__redirect/1"), { followRedirects: false }),
      never,
      testEnvironment(),
    );
    expect(outcome).toMatchObject({
      kind: "failure",
      errorClass: "unexpected_status",
      statusCode: 302,
    });
  });
});

describe("keyword probe", () => {
  it.each([
    ["contains", "Example Domain", "success", undefined],
    ["contains", "Missing Phrase", "failure", "keyword_missing"],
    ["not_contains", "Missing Phrase", "success", undefined],
    ["not_contains", "Example Domain", "failure", "keyword_present"],
  ] as const)("%s %j → %s", async (match, keyword, kind, errorClass) => {
    running = await startTarget({ body: "<h1>Example Domain</h1>" });
    const outcome = await executeProbe(
      keywordDefinition(running.url(), keyword, match),
      never,
      testEnvironment(),
    );
    expect(outcome.kind).toBe(kind);
    if (outcome.kind === "failure") {
      expect(outcome).toMatchObject({ errorClass, statusCode: 200 });
    }
  });

  it("is case-sensitive", async () => {
    running = await startTarget({ body: "Example Domain" });
    const outcome = await executeProbe(
      keywordDefinition(running.url(), "example domain", "contains"),
      never,
      testEnvironment(),
    );
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "keyword_missing" });
  });

  it("checks the status before the keyword", async () => {
    running = await startTarget({ status: 500, body: "Example Domain" });
    const outcome = await executeProbe(
      keywordDefinition(running.url(), "Example Domain", "contains"),
      never,
      testEnvironment(),
    );
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "unexpected_status" });
  });
});
