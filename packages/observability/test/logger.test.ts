import { describe, expect, it } from "vitest";
import { REDACTED, createLogger, withContext, type Logger } from "../src/index.js";

type LogLine = Record<string, unknown>;

function capture(level: "debug" | "info" | "warn" = "debug"): {
  logger: Logger;
  lines: LogLine[];
} {
  const lines: LogLine[] = [];
  const destination = {
    write(chunk: string): void {
      lines.push(JSON.parse(chunk) as LogLine);
    },
  };
  return { logger: createLogger({ service: "worker", level, destination }), lines };
}

describe("createLogger", () => {
  it("emits one JSON object per line with service, pid, ISO time and a string level", () => {
    const { logger, lines } = capture();
    logger.info({ durationMs: 12 }, "probe finished");

    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(line).toMatchObject({
      level: "info",
      service: "worker",
      pid: process.pid,
      msg: "probe finished",
      durationMs: 12,
    });
    expect(typeof line?.["time"]).toBe("string");
    expect(Number.isNaN(Date.parse(String(line?.["time"])))).toBe(false);
  });

  it("respects the configured level", () => {
    const { logger, lines } = capture("warn");
    logger.debug("dropped");
    logger.info("dropped");
    logger.warn("kept");
    logger.error("kept");
    expect(lines.map((line) => line["level"])).toEqual(["warn", "error"]);
  });

  it.each([
    ["password", { password: "hunter2" }],
    ["passwordHash", { passwordHash: "$argon2id$..." }],
    ["botToken", { botToken: "123:ABC" }],
    ["secret", { secret: "whsec" }],
    ["apiKey", { apiKey: "re_123" }],
    ["config", { config: { botToken: "123:ABC", chatId: "1" } }],
  ])("redacts top-level %s", (field, payload) => {
    const { logger, lines } = capture();
    logger.info(payload, "event");
    expect(lines[0]?.[field]).toBe(REDACTED);
  });

  it("redacts sensitive fields nested one level deep", () => {
    const { logger, lines } = capture();
    logger.info({ channel: { id: "c1", botToken: "123:ABC", config: { url: "x" } } }, "event");
    expect(lines[0]?.["channel"]).toEqual({ id: "c1", botToken: REDACTED, config: REDACTED });
  });

  it("redacts cookies, authorization headers and request bodies", () => {
    const { logger, lines } = capture();
    logger.info(
      {
        req: {
          method: "POST",
          url: "/api/v1/auth/login",
          headers: { cookie: "sid=abc", authorization: "Bearer t", "user-agent": "curl" },
          body: { email: "a@b.c", password: "hunter2" },
        },
        res: { statusCode: 200, headers: { "set-cookie": "sid=new" } },
      },
      "request completed",
    );

    const serialised = JSON.stringify(lines[0]);
    expect(serialised).not.toContain("sid=abc");
    expect(serialised).not.toContain("sid=new");
    expect(serialised).not.toContain("Bearer t");
    expect(serialised).not.toContain("hunter2");
    expect(serialised).toContain("curl");
  });
});

describe("withContext", () => {
  it("binds correlation ids to every subsequent line", () => {
    const { logger, lines } = capture();
    const child = withContext(logger, { runId: "m1:1700000000000", monitorId: "m1" });
    child.info("one");
    child.warn("two");

    for (const line of lines) {
      expect(line).toMatchObject({ runId: "m1:1700000000000", monitorId: "m1", service: "worker" });
    }
  });

  it("omits fields that are not provided", () => {
    const { logger, lines } = capture();
    withContext(logger, { requestId: "req-1" }).info("hello");
    expect(lines[0]).toHaveProperty("requestId", "req-1");
    expect(lines[0]).not.toHaveProperty("runId");
    expect(lines[0]).not.toHaveProperty("monitorId");
  });
});
