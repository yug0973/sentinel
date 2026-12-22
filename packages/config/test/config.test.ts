import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ConfigError,
  parseConfig,
  parseDatabaseConfig,
  parseNotifierConfig,
  parsePipelineConfig,
} from "../src/index.js";

const ENCRYPTION_KEY = randomBytes(32).toString("base64");
const SESSION_SECRET = "s".repeat(48);

const validEnv = (): Record<string, string | undefined> => ({
  DATABASE_URL: "postgres://sentinel:sentinel@localhost:5432/sentinel",
  REDIS_URL: "redis://localhost:6379",
  SESSION_SECRET,
  ENCRYPTION_KEY,
  PUBLIC_BASE_URL: "http://localhost:3000/",
  STATUS_BASE_URL: "http://localhost:3000/s",
});

const productionEnv = (): Record<string, string | undefined> => ({
  ...validEnv(),
  NODE_ENV: "production",
  PUBLIC_BASE_URL: "https://app.example.com",
  STATUS_BASE_URL: "https://status.example.com",
  RESEND_API_KEY: "re_test_key",
  EMAIL_FROM: "Sentinel <alerts@example.com>",
});

function issuesOf(env: Record<string, string | undefined>): Map<string, string> {
  try {
    parseConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      return new Map(error.issues.map((issue) => [issue.variable, issue.message]));
    }
    throw error;
  }
  throw new Error("expected parseConfig to throw ConfigError");
}

describe("parseConfig", () => {
  it("parses a minimal valid environment and applies every default", () => {
    const config = parseConfig(validEnv());

    expect(config).toMatchObject({
      env: "development",
      isProduction: false,
      logLevel: "info",
      port: 3000,
      database: { url: "postgres://sentinel:sentinel@localhost:5432/sentinel", poolSize: null },
      redis: { url: "redis://localhost:6379" },
      session: { secret: SESSION_SECRET },
      http: { trustProxyHops: 0 },
      probe: { allowCidrs: [] },
      urls: { public: "http://localhost:3000", status: "http://localhost:3000/s" },
      email: { resendApiKey: null, from: null },
      dispatcher: { batchSize: 200, tickMs: 1000 },
      worker: { concurrency: 50 },
      queue: { visibilityTimeoutMs: 90_000, maxDeliveryAttempts: 5 },
    });
  });

  it("decodes the encryption key to exactly 32 bytes", () => {
    const config = parseConfig(validEnv());
    expect(Buffer.isBuffer(config.encryption.key)).toBe(true);
    expect(config.encryption.key.equals(Buffer.from(ENCRYPTION_KEY, "base64"))).toBe(true);
  });

  it("coerces numeric variables from strings", () => {
    const config = parseConfig({
      ...validEnv(),
      PORT: "8080",
      DISPATCH_BATCH_SIZE: "500",
      DISPATCH_TICK_MS: "250",
      WORKER_CONCURRENCY: "10",
      VISIBILITY_TIMEOUT_MS: "120000",
      MAX_DELIVERY_ATTEMPTS: "7",
    });
    expect(config.port).toBe(8080);
    expect(config.dispatcher).toEqual({ batchSize: 500, tickMs: 250 });
    expect(config.worker.concurrency).toBe(10);
    expect(config.queue).toEqual({ visibilityTimeoutMs: 120_000, maxDeliveryAttempts: 7 });
  });

  it("treats empty and whitespace-only values as unset", () => {
    const config = parseConfig({ ...validEnv(), PORT: "", LOG_LEVEL: "   " });
    expect(config.port).toBe(3000);
    expect(config.logLevel).toBe("info");
  });

  it("accepts postgresql:// and rediss:// schemes", () => {
    const config = parseConfig({
      ...validEnv(),
      DATABASE_URL: "postgresql://u:p@db.neon.tech/sentinel?sslmode=require",
      REDIS_URL: "rediss://default:pw@eu1.upstash.io:6379",
    });
    expect(config.database.url).toContain("postgresql://");
    expect(config.redis.url).toContain("rediss://");
  });

  it("returns a deeply frozen object", () => {
    const config = parseConfig(validEnv());
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.database)).toBe(true);
    expect(Object.isFrozen(config.queue)).toBe(true);
    expect(() => {
      (config as { port: number }).port = 1;
    }).toThrow(TypeError);
  });

  it("reports every missing required variable at once", () => {
    const issues = issuesOf({});
    expect([...issues.keys()].sort()).toEqual(
      [
        "DATABASE_URL",
        "ENCRYPTION_KEY",
        "PUBLIC_BASE_URL",
        "REDIS_URL",
        "SESSION_SECRET",
        "STATUS_BASE_URL",
      ].sort(),
    );
  });

  it.each([
    ["DATABASE_URL", "mysql://localhost/sentinel", "postgres"],
    ["DATABASE_URL", "not a url", "postgres"],
    ["REDIS_URL", "http://localhost:6379", "redis"],
    ["PUBLIC_BASE_URL", "ftp://example.com", "http(s)"],
    ["SESSION_SECRET", "too-short", "at least 32"],
    ["ENCRYPTION_KEY", "not base64!!", "base64"],
    ["ENCRYPTION_KEY", randomBytes(16).toString("base64"), "exactly 32 bytes"],
    ["PORT", "0", "at least 1"],
    ["PORT", "70000", "at most 65535"],
    ["PORT", "3000.5", "integer"],
    ["PORT", "abc", "integer"],
    ["DISPATCH_TICK_MS", "10", "at least 100"],
    ["VISIBILITY_TIMEOUT_MS", "1000", "at least 5000"],
    ["MAX_DELIVERY_ATTEMPTS", "0", "at least 1"],
    ["EMAIL_FROM", "not-an-email", "address@domain"],
    ["TRUST_PROXY_HOPS", "6", "at most 5"],
  ])("rejects %s=%j", (variable, value, expected) => {
    const issues = issuesOf({ ...validEnv(), [variable]: value });
    expect(issues.get(variable)).toContain(expected);
  });

  it("rejects an unknown NODE_ENV and LOG_LEVEL", () => {
    const issues = issuesOf({ ...validEnv(), NODE_ENV: "staging", LOG_LEVEL: "verbose" });
    expect(issues.has("NODE_ENV")).toBe(true);
    expect(issues.has("LOG_LEVEL")).toBe(true);
  });

  it("accepts both bare and display-name EMAIL_FROM forms", () => {
    expect(
      parseConfig({ ...validEnv(), RESEND_API_KEY: "re_test", EMAIL_FROM: "alerts@example.com" })
        .email.from,
    ).toBe("alerts@example.com");
    expect(
      parseConfig({
        ...validEnv(),
        RESEND_API_KEY: "re_test",
        EMAIL_FROM: "Sentinel Alerts <alerts@example.com>",
      }).email.from,
    ).toBe("Sentinel Alerts <alerts@example.com>");
  });

  describe("in production", () => {
    it("parses a complete production environment", () => {
      const config = parseConfig(productionEnv());
      expect(config.isProduction).toBe(true);
      expect(config.email).toEqual({
        resendApiKey: "re_test_key",
        from: "Sentinel <alerts@example.com>",
      });
    });

    it("runs without email delivery", () => {
      const config = parseConfig({
        ...productionEnv(),
        RESEND_API_KEY: undefined,
        EMAIL_FROM: undefined,
      });
      expect(config.email).toEqual({ resendApiKey: null, from: null });
    });

    it("refuses half an email configuration", () => {
      expect(issuesOf({ ...productionEnv(), EMAIL_FROM: undefined }).get("EMAIL_FROM")).toContain(
        "set together",
      );
      expect(
        issuesOf({ ...productionEnv(), RESEND_API_KEY: undefined }).get("RESEND_API_KEY"),
      ).toContain("set together");
    });

    it("requires https base URLs", () => {
      const issues = issuesOf({
        ...productionEnv(),
        PUBLIC_BASE_URL: "http://app.example.com",
        STATUS_BASE_URL: "http://status.example.com",
      });
      expect(issues.get("PUBLIC_BASE_URL")).toContain("https");
      expect(issues.get("STATUS_BASE_URL")).toContain("https");
    });

    it("refuses SSRF exemptions for the API's test probes", () => {
      const issues = issuesOf({ ...productionEnv(), PROBE_ALLOW_CIDRS: "10.0.0.0/8" });
      expect(issues.get("PROBE_ALLOW_CIDRS")).toContain("must be unset when NODE_ENV=production");
      expect(
        parseConfig({ ...validEnv(), PROBE_ALLOW_CIDRS: "10.0.0.0/8" }).probe.allowCidrs,
      ).toEqual(["10.0.0.0/8"]);
    });
  });

  describe("ConfigError", () => {
    it("formats a readable multi-line message naming each variable", () => {
      try {
        parseConfig({ ...validEnv(), DATABASE_URL: undefined, PORT: "0" });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        const message = (error as ConfigError).message;
        expect(message).toMatch(/^Invalid environment: 2 variables failed validation\./);
        expect(message).toContain("  - DATABASE_URL:");
        expect(message).toContain("  - PORT:");
      }
    });

    it("never echoes secret values in the message", () => {
      const leakySecret = "short-but-secret";
      const leakyKey = randomBytes(8).toString("base64");
      try {
        parseConfig({ ...validEnv(), SESSION_SECRET: leakySecret, ENCRYPTION_KEY: leakyKey });
        expect.unreachable();
      } catch (error) {
        const message = (error as ConfigError).message;
        expect(message).not.toContain(leakySecret);
        expect(message).not.toContain(leakyKey);
      }
    });
  });
});

describe("parseDatabaseConfig", () => {
  it("needs only DATABASE_URL and ignores unrelated secrets", () => {
    const config = parseDatabaseConfig({ DATABASE_URL: "postgres://u:p@localhost:5432/db" });
    expect(config).toEqual({
      env: "development",
      logLevel: "info",
      database: { url: "postgres://u:p@localhost:5432/db" },
    });
    expect(Object.isFrozen(config.database)).toBe(true);
  });

  it("rejects a missing or non-postgres DATABASE_URL", () => {
    expect(() => parseDatabaseConfig({})).toThrow(ConfigError);
    expect(() => parseDatabaseConfig({ DATABASE_URL: "redis://localhost" })).toThrow(
      /DATABASE_URL: must be a postgres/,
    );
  });
});

describe("parsePipelineConfig", () => {
  const pipelineEnv = {
    DATABASE_URL: "postgres://u:p@localhost:5432/db",
    REDIS_URL: "redis://localhost:6379",
  };

  it("needs only the database and Redis, with spec defaults for the queue", () => {
    const config = parsePipelineConfig(pipelineEnv);
    expect(config).toEqual({
      env: "development",
      isProduction: false,
      logLevel: "info",
      port: 3000,
      database: { url: pipelineEnv.DATABASE_URL, poolSize: null },
      redis: { url: pipelineEnv.REDIS_URL },
      probe: { allowCidrs: [] },
      dispatcher: { batchSize: 200, tickMs: 1_000 },
      worker: { concurrency: 50 },
      queue: { visibilityTimeoutMs: 90_000, maxDeliveryAttempts: 5 },
    });
    expect(config).not.toHaveProperty("session");
    expect(config).not.toHaveProperty("encryption");
  });

  it("caps the Postgres pool when DATABASE_POOL_SIZE is set", () => {
    expect(parsePipelineConfig({ ...pipelineEnv, DATABASE_POOL_SIZE: "3" }).database.poolSize).toBe(
      3,
    );
    expect(() => parsePipelineConfig({ ...pipelineEnv, DATABASE_POOL_SIZE: "0" })).toThrow(
      /DATABASE_POOL_SIZE/,
    );
  });

  it("splits PROBE_ALLOW_CIDRS outside production", () => {
    const config = parsePipelineConfig({
      ...pipelineEnv,
      PROBE_ALLOW_CIDRS: " 172.18.0.0/16, 127.0.0.1/32 ,",
    });
    expect(config.probe.allowCidrs).toEqual(["172.18.0.0/16", "127.0.0.1/32"]);
  });

  it("refuses PROBE_ALLOW_CIDRS in production", () => {
    expect(() =>
      parsePipelineConfig({
        ...pipelineEnv,
        NODE_ENV: "production",
        PROBE_ALLOW_CIDRS: "10.0.0.0/8",
      }),
    ).toThrow(/PROBE_ALLOW_CIDRS: must be unset when NODE_ENV=production/);
  });

  it("validates the queue knobs", () => {
    expect(() => parsePipelineConfig({ ...pipelineEnv, VISIBILITY_TIMEOUT_MS: "100" })).toThrow(
      /VISIBILITY_TIMEOUT_MS: must be at least 5000/,
    );
  });
});

describe("parseNotifierConfig", () => {
  const notifierEnv = {
    DATABASE_URL: "postgres://u:p@localhost:5432/db",
    REDIS_URL: "redis://localhost:6379",
    ENCRYPTION_KEY,
    PUBLIC_BASE_URL: "http://localhost:3000/",
  };

  it("needs the key and dashboard URL but no session secret; email is optional in development", () => {
    const config = parseNotifierConfig(notifierEnv);
    expect(config).toMatchObject({
      env: "development",
      urls: { public: "http://localhost:3000" },
      email: { resendApiKey: null, from: null },
      probe: { allowCidrs: [] },
      notifier: { concurrency: 20 },
      queue: { visibilityTimeoutMs: 90_000, maxDeliveryAttempts: 5 },
    });
    expect(config.encryption.key).toEqual(Buffer.from(ENCRYPTION_KEY, "base64"));
    expect(config).not.toHaveProperty("session");
  });

  it("requires https and no SSRF exemptions in production, and email is optional", () => {
    let issues = new Map<string, string>();
    try {
      parseNotifierConfig({
        ...notifierEnv,
        NODE_ENV: "production",
        PROBE_ALLOW_CIDRS: "10.0.0.0/8",
      });
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      issues = new Map(error.issues.map((issue) => [issue.variable, issue.message]));
    }
    expect([...issues.keys()].sort()).toEqual(["PROBE_ALLOW_CIDRS", "PUBLIC_BASE_URL"]);

    const withoutEmail = parseNotifierConfig({
      ...notifierEnv,
      NODE_ENV: "production",
      PUBLIC_BASE_URL: "https://app.example.com",
    });
    expect(withoutEmail.email).toEqual({ resendApiKey: null, from: null });

    const production = parseNotifierConfig({
      ...notifierEnv,
      NODE_ENV: "production",
      PUBLIC_BASE_URL: "https://app.example.com",
      RESEND_API_KEY: "re_live",
      EMAIL_FROM: "Sentinel <alerts@example.com>",
    });
    expect(production.email).toEqual({
      resendApiKey: "re_live",
      from: "Sentinel <alerts@example.com>",
    });
  });

  it("rejects a short encryption key", () => {
    expect(() =>
      parseNotifierConfig({ ...notifierEnv, ENCRYPTION_KEY: randomBytes(16).toString("base64") }),
    ).toThrow(/ENCRYPTION_KEY: must decode to exactly 32 bytes/);
  });
});
