import { connect } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_BEHAVIOUR, createProbeTarget, type ProbeTarget } from "../src/server.js";

let target: ProbeTarget;
let base: string;
let port: number;

beforeEach(async () => {
  target = createProbeTarget();
  port = await target.listen(0);
  base = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await target.close();
});

function control(patch: Record<string, unknown>): Promise<Response> {
  return fetch(`${base}/__control`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
}

describe("probe target", () => {
  it("answers 200 OK by default on any path", async () => {
    const res = await fetch(`${base}/any/path`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");
  });

  it("serves a health endpoint that ignores the configured behaviour", async () => {
    await control({ status: 503, mode: "reset" });
    const res = await fetch(`${base}/__health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("returns the configured status, body, content type and headers", async () => {
    const update = await control({
      status: 500,
      body: "database unavailable",
      contentType: "text/html",
      headers: { "x-test": "yes" },
    });
    expect(update.status).toBe(200);

    const res = await fetch(`${base}/`);
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toBe("text/html");
    expect(res.headers.get("x-test")).toBe("yes");
    expect(await res.text()).toBe("database unavailable");
  });

  it("delays the response by delayMs", async () => {
    await control({ delayMs: 150 });
    const started = performance.now();
    const res = await fetch(`${base}/`);
    await res.text();
    expect(performance.now() - started).toBeGreaterThanOrEqual(140);
  });

  it("never responds in hang mode, so clients time out", async () => {
    await control({ mode: "hang" });
    await expect(fetch(`${base}/`, { signal: AbortSignal.timeout(200) })).rejects.toThrow(
      /aborted|timeout/i,
    );
  });

  it("destroys the connection in reset mode", async () => {
    await control({ mode: "reset" });
    await expect(fetch(`${base}/`)).rejects.toThrow();
  });

  it("redirects every path when redirectTo is set", async () => {
    await control({ redirectTo: "http://127.0.0.1:1/private" });
    const res = await fetch(`${base}/`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://127.0.0.1:1/private");
  });

  it("follows a finite redirect chain to completion", async () => {
    const res = await fetch(`${base}/__redirect/3`);
    expect(res.status).toBe(200);
    expect(res.redirected).toBe(true);
    expect(await res.text()).toBe("redirect chain complete");
  });

  it("serves an infinite redirect loop", async () => {
    const res = await fetch(`${base}/__loop`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/__loop");
    await expect(fetch(`${base}/__loop`)).rejects.toThrow();
  });

  it("reports and resets the current behaviour", async () => {
    await control({ status: 404, body: "gone" });
    expect(await (await fetch(`${base}/__control`)).json()).toMatchObject({
      status: 404,
      body: "gone",
    });

    const reset = await fetch(`${base}/__control/reset`, { method: "POST" });
    expect(await reset.json()).toEqual(DEFAULT_BEHAVIOUR);
    expect(target.behaviour()).toEqual(DEFAULT_BEHAVIOUR);
  });

  it.each([
    [{ status: 99 }],
    [{ status: 600 }],
    [{ status: 200.5 }],
    [{ delayMs: -1 }],
    [{ mode: "explode" }],
    [{ headers: { "bad header": "x" } }],
    [{ unknownField: true }],
  ])("rejects an invalid behaviour patch %j with 422", async (patch) => {
    const res = await control(patch);
    expect(res.status).toBe(422);
    expect(target.behaviour()).toEqual(DEFAULT_BEHAVIOUR);
  });

  it("rejects malformed JSON with 400", async () => {
    const res = await fetch(`${base}/__control`, { method: "PUT", body: "{not json" });
    expect(res.status).toBe(400);
  });

  it("rejects unsupported control methods with 405", async () => {
    const res = await fetch(`${base}/__control`, { method: "DELETE" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, PUT");
  });

  it("accepts raw TCP connections, for tcp probe tests", async () => {
    await new Promise<void>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.end();
        resolve();
      });
      socket.on("error", reject);
    });
  });

  it("close() releases hung sockets promptly", async () => {
    await control({ mode: "hang" });
    const pending = fetch(`${base}/`).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await target.close();
    expect(await pending).toBeInstanceOf(Error);
  });
});
