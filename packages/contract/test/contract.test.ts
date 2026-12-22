/**
 * The wire format's two directions: what the API encodes is what the
 * dashboard decodes, and requests the dashboard builds pass the API's checks.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createChannelBodySchema,
  createMonitorBodySchema,
  incidentSchema,
  loginBodySchema,
  overviewSchema,
  patchStatusPageBodySchema,
  pageQuerySchema,
  problemSchema,
  timestampSchema,
  updateAccountBodySchema,
} from "../src/index.js";

const PROJECT_ID = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
const MONITOR_ID = "7a1d4c2e-5b3f-4e6a-8c9d-0e1f2a3b4c5d";

describe("timestamps", () => {
  it("encode a Date to ISO and decode it back", () => {
    const at = new Date("2026-12-21T10:15:30.123Z");
    const wire = z.encode(timestampSchema, at);
    expect(wire).toBe("2026-12-21T10:15:30.123Z");
    expect(z.decode(timestampSchema, wire)).toEqual(at);
  });

  it("accept explicit offsets and refuse local times", () => {
    expect(timestampSchema.parse("2026-12-21T15:45:30+05:30")).toEqual(
      new Date("2026-12-21T10:15:30Z"),
    );
    expect(timestampSchema.safeParse("2026-12-21T10:15:30").success).toBe(false);
    expect(timestampSchema.safeParse("yesterday").success).toBe(false);
  });

  it("round-trip a whole resource through JSON", () => {
    const incident = {
      id: "0b8c1d2e-3f4a-4b5c-8d6e-7f8091a2b3c4",
      monitorId: MONITOR_ID,
      status: "open" as const,
      severity: "down" as const,
      startedAt: new Date("2026-12-21T10:00:00Z"),
      resolvedAt: null,
      durationSeconds: null,
      causeErrorClass: "timeout" as const,
      causeMessage: "timed out after 10000 ms",
      acknowledgedAt: null,
      escalationCount: 0,
    };
    const json = JSON.parse(JSON.stringify(z.encode(incidentSchema, incident))) as unknown;
    expect(incidentSchema.parse(json)).toEqual(incident);
  });
});

describe("request bodies", () => {
  it("fill a new monitor's documented defaults", () => {
    const monitor = createMonitorBodySchema.parse({
      projectId: PROJECT_ID,
      name: "Checkout",
      type: "http",
      target: "https://shop.example.com/health",
      intervalSeconds: 60,
    });
    expect(monitor).toMatchObject({
      method: "GET",
      expectedStatusCodes: [200],
      timeoutMs: 10_000,
      failureThreshold: 3,
      recoveryThreshold: 2,
      regions: ["default"],
      channels: [],
    });
  });

  it("lowercase sign-in emails", () => {
    expect(loginBodySchema.parse({ email: "Ops@Example.com", password: "x" }).email).toBe(
      "ops@example.com",
    );
  });

  it("validate a channel config by its type", () => {
    const telegram = createChannelBodySchema.safeParse({
      name: "Ops",
      channel: { type: "telegram", config: { botToken: "not-a-token", chatId: "-100123" } },
    });
    expect(telegram.success).toBe(false);
    const email = createChannelBodySchema.parse({
      name: "Mail",
      channel: { type: "email", config: { toAddress: "oncall@example.com" } },
    });
    expect(email).toMatchObject({
      enabled: true,
      escalationIntervalMinutes: 30,
      maxEscalations: 3,
    });
  });

  it("keep absent theme keys absent", () => {
    const patch = patchStatusPageBodySchema.parse({ theme: { accentColor: "#0a7cff" } });
    expect(patch.theme).toEqual({ accentColor: "#0a7cff" });
    expect(Object.keys(patch.theme ?? {})).toEqual(["accentColor"]);
  });

  it("accept IANA time zones only", () => {
    expect(updateAccountBodySchema.safeParse({ timezone: "Asia/Kolkata" }).success).toBe(true);
    expect(updateAccountBodySchema.safeParse({ timezone: "Mars/Olympus_Mons" }).success).toBe(
      false,
    );
  });

  it("bound the page size", () => {
    expect(pageQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(pageQuerySchema.safeParse({ limit: "101" }).success).toBe(false);
  });
});

describe("responses", () => {
  it("parse an empty overview and a problem document", () => {
    expect(overviewSchema.parse({ monitors: [], openIncidents: [] })).toEqual({
      monitors: [],
      openIncidents: [],
    });
    expect(
      problemSchema.parse({
        type: "/problems/validation",
        title: "Your request is not valid",
        status: 400,
        detail: "Bad input.",
        instance: "/api/v1/monitors",
        errors: [{ path: "body.target", message: "Required" }],
      }).errors,
    ).toHaveLength(1);
  });
});
