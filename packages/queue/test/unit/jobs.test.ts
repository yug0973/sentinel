import { describe, expect, it } from "vitest";
import { probeJobSchema, runIdFor, type ProbeJob } from "../../src/jobs.js";

const monitorId = "4f2c2b1e-8a5d-4c1e-9f0a-3b6d7e8f9a01";
const scheduledFor = new Date("2026-12-21T10:00:30.000Z");

function job(overrides: Partial<ProbeJob> = {}): ProbeJob {
  return {
    runId: runIdFor(monitorId, scheduledFor),
    monitorId,
    scheduledFor: scheduledFor.toISOString(),
    region: "default",
    dispatchedAt: "2026-12-21T10:00:30.120Z",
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
    ...overrides,
  };
}

describe("probe job contract", () => {
  it("derives the run id from monitor and logical time (§3.5)", () => {
    expect(runIdFor(monitorId, scheduledFor)).toBe(`${monitorId}:1797847230000`);
  });

  it("accepts a well-formed job and survives a JSON round trip", () => {
    const parsed = probeJobSchema.parse(JSON.parse(JSON.stringify(job())));
    expect(parsed).toEqual(job());
  });

  it("rejects a run id that does not match its monitor and time", () => {
    const result = probeJobSchema.safeParse(job({ runId: `${monitorId}:1` }));
    expect(result.success).toBe(false);
  });

  it.each([
    ["an unknown monitor type", { monitor: { ...job().monitor, type: "icmp" } }],
    ["a non-ISO scheduledFor", { scheduledFor: "yesterday" }],
    ["extra keys", { extra: 1 }],
  ])("rejects %s", (_label, override) => {
    expect(probeJobSchema.safeParse({ ...job(), ...override }).success).toBe(false);
  });
});
