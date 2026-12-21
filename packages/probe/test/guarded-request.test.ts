import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createProbeEnvironment, guardedRequest } from "../src/index.js";
import { closedPort, scriptedResolver, testEnvironment } from "./helpers.js";

const never = new AbortController().signal;

interface Received {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
}

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (server === undefined) resolve();
    else
      server.close(() => {
        resolve();
      });
  });
  server = undefined;
});

async function receiver(
  respond: (request: Received) => { status: number; body?: string; delayMs?: number },
): Promise<{ port: number; received: Received[] }> {
  const received: Received[] = [];
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const entry = {
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      received.push(entry);
      const reply = respond(entry);
      setTimeout(() => {
        response.writeHead(reply.status, { location: "http://127.0.0.1:1/elsewhere" });
        response.end(reply.body ?? "");
      }, reply.delayMs ?? 0);
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { port: address.port, received };
}

const post = (url: string, timeoutMs = 2_000) => ({
  url,
  method: "POST" as const,
  headers: { "content-type": "application/json", "x-test": "1" },
  body: '{"hello":"world"}',
  timeoutMs,
});

describe("guardedRequest", () => {
  it("posts the body and headers and returns status and body", async () => {
    const { port, received } = await receiver(() => ({ status: 202, body: "accepted" }));
    const result = await guardedRequest(
      post(`http://127.0.0.1:${port}/hook?token=abc`),
      never,
      testEnvironment(),
    );

    expect(result).toEqual({ ok: true, value: { statusCode: 202, body: "accepted" } });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      method: "POST",
      url: "/hook?token=abc",
      body: '{"hello":"world"}',
      headers: { "content-type": "application/json", "x-test": "1" },
    });
    expect(received[0]?.headers["user-agent"]).toContain("Sentinel");
  });

  it("does not follow redirects", async () => {
    const { port, received } = await receiver(() => ({ status: 302 }));
    const result = await guardedRequest(
      post(`http://127.0.0.1:${port}/`),
      never,
      testEnvironment(),
    );
    expect(result).toMatchObject({ ok: true, value: { statusCode: 302 } });
    expect(received).toHaveLength(1);
  });

  it("refuses private addresses, literal and resolved, without connecting", async () => {
    const { port, received } = await receiver(() => ({ status: 200 }));
    const strict = createProbeEnvironment();
    expect(await guardedRequest(post(`http://127.0.0.1:${port}/`), never, strict)).toMatchObject({
      ok: false,
      error: { errorClass: "ssrf_blocked" },
    });
    const rebinding = createProbeEnvironment({
      resolver: scriptedResolver({ "hooks.example.com": [["10.0.0.5"]] }),
    });
    expect(
      await guardedRequest(post("http://hooks.example.com/secret-path"), never, rebinding),
    ).toMatchObject({
      ok: false,
      error: { errorClass: "ssrf_blocked" },
    });
    expect(received).toHaveLength(0);
  });

  it("times out and keeps the URL path out of error messages", async () => {
    const { port } = await receiver(() => ({ status: 200, delayMs: 5_000 }));
    const result = await guardedRequest(
      post(`http://127.0.0.1:${port}/T0/B0/secret`, 200),
      never,
      testEnvironment(),
    );
    expect(result).toMatchObject({ ok: false, error: { errorClass: "timeout" } });

    const refused = await guardedRequest(
      post(`http://127.0.0.1:${await closedPort()}/T0/B0/secret`),
      never,
      testEnvironment(),
    );
    expect(refused).toMatchObject({ ok: false, error: { errorClass: "connection_refused" } });
    expect(JSON.stringify([result, refused])).not.toContain("secret");
  });

  it("rejects an unparseable URL and non-http schemes", async () => {
    expect(await guardedRequest(post("not a url"), never, testEnvironment())).toEqual({
      ok: false,
      error: { errorClass: "unknown", message: "invalid URL" },
    });
    expect(
      await guardedRequest(post("file:///etc/passwd"), never, testEnvironment()),
    ).toMatchObject({
      ok: false,
      error: { errorClass: "ssrf_blocked" },
    });
  });
});
