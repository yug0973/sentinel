import { createServer as createTlsServer, type Server as TlsServer } from "node:tls";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { generate } from "selfsigned";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { executeProbe, runSslProbe } from "../src/index.js";
import type { SslDefinition } from "../src/definition.js";
import {
  closedPort,
  hangingResolver,
  httpDefinition,
  scriptedResolver,
  startTarget,
  testEnvironment,
  type RunningTarget,
} from "./helpers.js";

const never = new AbortController().signal;
const DAY_MS = 24 * 60 * 60 * 1000;
const TLS_HOST = "secure.example";

describe("tcp probe", () => {
  let running: RunningTarget | undefined;
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  it("succeeds when the port accepts a connection", async () => {
    running = await startTarget();
    const outcome = await executeProbe(
      { type: "tcp", host: "127.0.0.1", port: running.port, timeoutMs: 2_000 },
      never,
      testEnvironment(),
    );
    expect(outcome).toMatchObject({
      kind: "success",
      statusCode: null,
      bodyHash: null,
      tlsExpiresAt: null,
      timings: { dnsMs: 0, tlsMs: 0, ttfbMs: 0 },
    });
  });

  it("fails with connection_refused on a closed port", async () => {
    const port = await closedPort();
    const outcome = await executeProbe(
      { type: "tcp", host: "127.0.0.1", port, timeoutMs: 2_000 },
      never,
      testEnvironment(),
    );
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "connection_refused" });
  });

  it("fails with dns_failure when the host does not resolve", async () => {
    const outcome = await executeProbe(
      { type: "tcp", host: "missing.example", port: 5432, timeoutMs: 2_000 },
      never,
      testEnvironment({ resolver: scriptedResolver({}) }),
    );
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "dns_failure" });
  });

  it("fails with timeout when the deadline passes", async () => {
    const outcome = await executeProbe(
      { type: "tcp", host: "slow-dns.example", port: 5432, timeoutMs: 150 },
      never,
      testEnvironment({ resolver: hangingResolver }),
    );
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "timeout" });
  });
});

interface Pki {
  readonly caCert: string;
  readonly leaf: (
    validity: { from: Date; to: Date },
    hostname?: string,
  ) => Promise<{
    cert: string;
    key: string;
  }>;
}

async function createPki(): Promise<Pki> {
  const ca = await generate([{ name: "commonName", value: "Sentinel Test CA" }], {
    keyType: "ec",
    curve: "P-256",
    algorithm: "sha256",
    notBeforeDate: new Date(Date.now() - 2 * DAY_MS),
    notAfterDate: new Date(Date.now() + 3650 * DAY_MS),
    extensions: [
      { name: "basicConstraints", cA: true, critical: true },
      { name: "keyUsage", keyCertSign: true, cRLSign: true, critical: true },
    ],
  });
  return {
    caCert: ca.cert,
    leaf: async ({ from, to }, hostname = TLS_HOST) => {
      const leaf = await generate([{ name: "commonName", value: hostname }], {
        keyType: "ec",
        curve: "P-256",
        algorithm: "sha256",
        notBeforeDate: from,
        notAfterDate: to,
        ca: { key: ca.private, cert: ca.cert },
        extensions: [
          { name: "basicConstraints", cA: false },
          { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
          { name: "extKeyUsage", serverAuth: true },
          { name: "subjectAltName", altNames: [{ type: 2, value: hostname }] },
        ],
      });
      return { cert: leaf.cert, key: leaf.private };
    },
  };
}

function listen(server: TlsServer | HttpsServer): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
}

function close(server: TlsServer | HttpsServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

describe("ssl probe and https", () => {
  let pki: Pki;
  const servers: (TlsServer | HttpsServer)[] = [];
  const resolver = scriptedResolver({
    [TLS_HOST]: [["127.0.0.1"]],
    "other.example": [["127.0.0.1"]],
  });

  beforeAll(async () => {
    pki = await createPki();
  }, 60_000);
  afterAll(async () => {
    await Promise.all(servers.map(close));
  });

  const trusting = () => testEnvironment({ resolver, extraCaCertificates: [pki.caCert] });

  async function tlsServer(validity: { from: Date; to: Date }, hostname?: string) {
    const credentials = await pki.leaf(validity, hostname);
    const server = createTlsServer(credentials, (socket) => {
      socket.end();
    });
    servers.push(server);
    return listen(server);
  }

  function ssl(port: number, overrides: Partial<SslDefinition> = {}): SslDefinition {
    return { type: "ssl", host: TLS_HOST, port, timeoutMs: 5_000, sslWarnDays: 14, ...overrides };
  }

  const now = Date.now();
  const valid = { from: new Date(now - DAY_MS), to: new Date(now + 90 * DAY_MS) };

  it("succeeds on a trusted certificate and reports its expiry", async () => {
    const port = await tlsServer(valid);
    const outcome = await executeProbe(ssl(port), never, trusting());
    expect(outcome.kind).toBe("success");
    if (outcome.kind !== "success") return;
    expect(outcome.tlsExpiresAt?.getTime()).toBeCloseTo(valid.to.getTime(), -4);
    expect(outcome.timings.tlsMs).toBeGreaterThanOrEqual(0);
  });

  it("fails with tls_expiring inside ssl_warn_days and still reports the expiry", async () => {
    const port = await tlsServer({ from: new Date(now - DAY_MS), to: new Date(now + 5 * DAY_MS) });
    const outcome = await executeProbe(ssl(port), never, trusting());
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "tls_expiring" });
    if (outcome.kind === "failure") {
      expect(outcome.tlsExpiresAt).toBeInstanceOf(Date);
      expect(outcome.message).toMatch(/expires in [45] day/);
    }
  });

  it("judges the warning window against the injected clock", async () => {
    const port = await tlsServer(valid);
    const outcome = await runSslProbe(
      ssl(port),
      never,
      trusting(),
      () => new Date(now + 80 * DAY_MS),
    );
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "tls_expiring" });
  });

  it("fails with tls_expired on an expired certificate", async () => {
    const port = await tlsServer({ from: new Date(now - 30 * DAY_MS), to: new Date(now - DAY_MS) });
    const outcome = await executeProbe(ssl(port), never, trusting());
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "tls_expired" });
    if (outcome.kind === "failure") expect(outcome.tlsExpiresAt).toBeInstanceOf(Date);
  });

  it("fails with tls_invalid on an untrusted certificate", async () => {
    const port = await tlsServer(valid);
    const outcome = await executeProbe(ssl(port), never, testEnvironment({ resolver }));
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "tls_invalid" });
  });

  it("fails with tls_invalid when the certificate names another host", async () => {
    const port = await tlsServer(valid, "other.example");
    const outcome = await executeProbe(ssl(port), never, trusting());
    expect(outcome).toMatchObject({ kind: "failure", errorClass: "tls_invalid" });
    if (outcome.kind === "failure")
      expect(outcome.message).toContain("ERR_TLS_CERT_ALTNAME_INVALID");
  });

  describe("https through the http probe", () => {
    async function httpsServer(validity: { from: Date; to: Date }) {
      const credentials = await pki.leaf(validity);
      const server = createHttpsServer(credentials, (_request, response) => {
        response.end("secure");
      });
      servers.push(server);
      return listen(server);
    }

    it("succeeds and records TLS time and expiry", async () => {
      const port = await httpsServer(valid);
      const outcome = await executeProbe(
        httpDefinition(`https://${TLS_HOST}:${port}/`),
        never,
        trusting(),
      );
      expect(outcome).toMatchObject({ kind: "success", statusCode: 200 });
      if (outcome.kind === "success") expect(outcome.tlsExpiresAt).toBeInstanceOf(Date);
    });

    it("fails with tls_expired when verification is on", async () => {
      const port = await httpsServer({
        from: new Date(now - 30 * DAY_MS),
        to: new Date(now - DAY_MS),
      });
      const outcome = await executeProbe(
        httpDefinition(`https://${TLS_HOST}:${port}/`),
        never,
        trusting(),
      );
      expect(outcome).toMatchObject({ kind: "failure", errorClass: "tls_expired" });
    });

    it("fails with tls_invalid on an untrusted chain, and succeeds when verifyTls is off", async () => {
      const port = await httpsServer(valid);
      const url = `https://${TLS_HOST}:${port}/`;
      const untrusted = testEnvironment({ resolver });

      expect(await executeProbe(httpDefinition(url), never, untrusted)).toMatchObject({
        kind: "failure",
        errorClass: "tls_invalid",
      });
      expect(
        await executeProbe(httpDefinition(url, { verifyTls: false }), never, untrusted),
      ).toMatchObject({ kind: "success", statusCode: 200 });
    });
  });
});

describe("aborts during connect", () => {
  it("settles cleanly without an unhandled socket error", async () => {
    // 10.255.255.1 is normally unroutable, so the TCP handshake is still in
    // flight when the caller aborts. On networks that reject it outright the
    // probe fails fast instead; either way nothing may escape the probe.
    const controller = new AbortController();
    const pending = executeProbe(
      { type: "tcp", host: "10.255.255.1", port: 9, timeoutMs: 5_000 },
      controller.signal,
      testEnvironment({ allowCidrs: ["10.255.255.1/32"] }),
    );
    setTimeout(() => {
      controller.abort();
    }, 100);
    const outcome = await pending;
    expect(outcome.kind).toBe("failure");
  });
});
