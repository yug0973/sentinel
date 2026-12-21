import { runIdFor, type ProbeJob } from "@sentinel/queue";
import { describe, expect, it } from "vitest";
import { resultRow } from "../../src/handler.js";

const monitorId = "4f2c2b1e-8a5d-4c1e-9f0a-3b6d7e8f9a01";
const scheduledFor = new Date("2026-12-21T10:00:00.000Z");
const job: ProbeJob = {
  runId: runIdFor(monitorId, scheduledFor),
  monitorId,
  scheduledFor: scheduledFor.toISOString(),
  region: "default",
  dispatchedAt: "2026-12-21T10:00:00.120Z",
  monitor: {
    type: "http",
    target: "https://example.com/",
    method: "GET",
    headers: {},
    body: null,
    expectedStatusCodes: [200],
    keyword: null,
    keywordMatch: null,
    timeoutMs: 10_000,
    followRedirects: true,
    verifyTls: true,
    sslWarnDays: 14,
  },
};
const executedAt = new Date("2026-12-21T10:00:00.500Z");

describe("resultRow", () => {
  it("records a success with every timing and the body hash", () => {
    const tlsExpiresAt = new Date("2027-03-01T00:00:00Z");
    expect(
      resultRow(job, executedAt, {
        kind: "success",
        statusCode: 200,
        timings: { dnsMs: 3, connectMs: 10, tlsMs: 20, ttfbMs: 40, totalMs: 75 },
        bodyHash: "ab12",
        tlsExpiresAt,
      }),
    ).toEqual({
      monitorId,
      scheduledFor,
      executedAt,
      region: "default",
      outcome: "success",
      statusCode: 200,
      latencyMs: 75,
      dnsMs: 3,
      connectMs: 10,
      tlsMs: 20,
      ttfbMs: 40,
      bodyHash: "ab12",
      tlsExpiresAt,
    });
  });

  it("records a failure with missing timings as null and a bounded message", () => {
    const row = resultRow(job, executedAt, {
      kind: "failure",
      errorClass: "timeout",
      message: "x".repeat(5_000),
      timings: { dnsMs: 4 },
      statusCode: null,
      tlsExpiresAt: null,
    });
    expect(row).toMatchObject({
      outcome: "failure",
      errorClass: "timeout",
      latencyMs: null,
      dnsMs: 4,
      connectMs: null,
      tlsMs: null,
      ttfbMs: null,
    });
    expect(row.errorMessage).toHaveLength(1_000);
  });
});
