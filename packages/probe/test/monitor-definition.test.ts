import { describe, expect, it } from "vitest";
import { monitorProbeDefinition, type MonitorProbeSettings } from "../src/monitor-definition.js";

function monitor(overrides: Partial<MonitorProbeSettings> = {}): MonitorProbeSettings {
  return {
    type: "http",
    target: "https://example.com/health",
    method: "GET",
    headers: { Accept: "text/html" },
    body: null,
    expectedStatusCodes: [200, 204],
    keyword: null,
    keywordMatch: null,
    timeoutMs: 10_000,
    followRedirects: true,
    verifyTls: true,
    sslWarnDays: 14,
    ...overrides,
  };
}

describe("monitorProbeDefinition", () => {
  it("maps an http monitor", () => {
    expect(monitorProbeDefinition(monitor())).toEqual({
      ok: true,
      value: {
        type: "http",
        url: "https://example.com/health",
        method: "GET",
        headers: { Accept: "text/html" },
        body: null,
        expectedStatusCodes: [200, 204],
        followRedirects: true,
        verifyTls: true,
        timeoutMs: 10_000,
      },
    });
  });

  it("maps a keyword monitor", () => {
    const result = monitorProbeDefinition(
      monitor({ type: "keyword", keyword: "Example", keywordMatch: "not_contains" }),
    );
    expect(result).toMatchObject({
      ok: true,
      value: { type: "keyword", keyword: "Example", keywordMatch: "not_contains" },
    });
  });

  it("maps tcp and ssl targets, defaulting ssl to port 443", () => {
    expect(monitorProbeDefinition(monitor({ type: "tcp", target: "db.example.com:5432" }))).toEqual(
      {
        ok: true,
        value: { type: "tcp", host: "db.example.com", port: 5432, timeoutMs: 10_000 },
      },
    );
    expect(monitorProbeDefinition(monitor({ type: "ssl", target: "example.com" }))).toEqual({
      ok: true,
      value: { type: "ssl", host: "example.com", port: 443, timeoutMs: 10_000, sslWarnDays: 14 },
    });
  });

  it.each([
    [
      "a tcp target without a port",
      monitor({ type: "tcp", target: "db.example.com" }),
      "host:port",
    ],
    ["a keyword monitor without a keyword", monitor({ type: "keyword" }), "keyword"],
    ["an http monitor on a non-http scheme", monitor({ target: "ftp://example.com/" }), "url"],
    ["a CRLF header", monitor({ headers: { "X-A": "x\r\nHost: evil" } }), "headers"],
  ])("rejects %s with a readable reason", (_label, input, mention) => {
    const result = monitorProbeDefinition(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(mention);
  });
});
