import { describe, expect, it } from "vitest";
import { parseHostPort, probeDefinitionSchema } from "../src/definition.js";
import {
  classifyError,
  ProbeAbortedError,
  ProbeTimeoutError,
  SsrfBlockedError,
} from "../src/outcome.js";
import { httpDefinition } from "./helpers.js";

const coded = (code: string) => Object.assign(new Error(code), { code });

describe("probeDefinitionSchema", () => {
  it("accepts each probe type", () => {
    const definitions = [
      httpDefinition("https://example.com/health"),
      {
        ...httpDefinition("https://example.com/"),
        type: "keyword",
        keyword: "ok",
        keywordMatch: "contains",
      },
      { type: "tcp", host: "db.example.com", port: 5432, timeoutMs: 5_000 },
      { type: "ssl", host: "2001:db8::1", port: 443, timeoutMs: 5_000, sslWarnDays: 14 },
    ];
    for (const definition of definitions) {
      expect(probeDefinitionSchema.safeParse(definition).success, JSON.stringify(definition)).toBe(
        true,
      );
    }
  });

  it.each([
    ["a non-http scheme", { url: "file:///etc/passwd" }],
    ["a timeout over 30 s (§4.2)", { timeoutMs: 30_001 }],
    ["a zero timeout", { timeoutMs: 0 }],
    ["no expected status codes", { expectedStatusCodes: [] }],
    ["an out-of-range status code", { expectedStatusCodes: [600] }],
    ["an unknown method", { method: "TRACE" }],
    ["a header value with CRLF injection", { headers: { "X-Test": "a\r\nHost: evil" } }],
    ["an invalid header name", { headers: { "Bad Header": "x" } }],
    ["a framing header", { headers: { "Transfer-Encoding": "chunked" } }],
    ["a Host override", { headers: { host: "internal" } }],
    ["unknown keys", { extra: true }],
  ])("rejects %s", (_label, override) => {
    const candidate = { ...httpDefinition("https://example.com/"), ...override };
    expect(probeDefinitionSchema.safeParse(candidate).success).toBe(false);
  });

  it("requires a keyword and match mode on keyword probes", () => {
    const candidate = { ...httpDefinition("https://example.com/"), type: "keyword" };
    expect(probeDefinitionSchema.safeParse(candidate).success).toBe(false);
  });

  it.each([0, 65_536, 1.5])("rejects port %d", (port) => {
    expect(
      probeDefinitionSchema.safeParse({ type: "tcp", host: "example.com", port, timeoutMs: 1_000 })
        .success,
    ).toBe(false);
  });
});

describe("parseHostPort", () => {
  it.each([
    ["example.com:443", { host: "example.com", port: 443 }],
    ["Example.COM:443", { host: "example.com", port: 443 }],
    ["10.0.0.1:5432", { host: "10.0.0.1", port: 5432 }],
    ["[2001:db8::1]:8443", { host: "2001:db8::1", port: 8443 }],
    ["  db.internal:6379 ", { host: "db.internal", port: 6379 }],
  ])("parses %j", (target, expected) => {
    expect(parseHostPort(target)).toEqual(expected);
  });

  it.each([
    "example.com",
    "example.com:",
    ":443",
    "example.com:0",
    "example.com:70000",
    "2001:db8::1:443",
    "[not-ip]:443",
    "http://example.com:443",
  ])("rejects %j", (target) => {
    expect(parseHostPort(target)).toBeNull();
  });
});

describe("classifyError", () => {
  it.each([
    [coded("ENOTFOUND"), "dns_failure"],
    [coded("EAI_AGAIN"), "dns_failure"],
    [coded("ECONNREFUSED"), "connection_refused"],
    [coded("ECONNRESET"), "connection_reset"],
    [coded("UND_ERR_SOCKET"), "connection_reset"],
    [coded("ETIMEDOUT"), "timeout"],
    [coded("UND_ERR_HEADERS_TIMEOUT"), "timeout"],
    [coded("CERT_HAS_EXPIRED"), "tls_expired"],
    [coded("DEPTH_ZERO_SELF_SIGNED_CERT"), "tls_invalid"],
    [coded("ERR_TLS_CERT_ALTNAME_INVALID"), "tls_invalid"],
    [coded("HOSTNAME_MISMATCH"), "tls_invalid"],
    [coded("CERT_CHAIN_TOO_LONG"), "tls_invalid"],
    [coded("INVALID_PURPOSE"), "tls_invalid"],
    [coded("PATH_LENGTH_EXCEEDED"), "tls_invalid"],
    [coded("ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE"), "tls_invalid"],
    [new SsrfBlockedError("blocked"), "ssrf_blocked"],
    [new ProbeTimeoutError("late"), "timeout"],
    [new ProbeAbortedError("stop"), "unknown"],
    [new Error("weird"), "unknown"],
    ["a string", "unknown"],
  ] as const)("maps %s to %s", (error, errorClass) => {
    expect(classifyError(error).errorClass).toBe(errorClass);
  });

  it("walks the cause chain undici wraps errors in", () => {
    const wrapped = new TypeError("fetch failed", { cause: coded("ECONNREFUSED") });
    expect(classifyError(wrapped)).toEqual({
      errorClass: "connection_refused",
      message: "ECONNREFUSED: ECONNREFUSED",
    });
  });

  it("terminates on a cyclic cause chain", () => {
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    Object.assign(a, { cause: b });
    expect(classifyError(a).errorClass).toBe("unknown");
  });
});
