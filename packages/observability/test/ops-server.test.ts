import { afterEach, describe, expect, it } from "vitest";
import { createMetrics, createOpsServer, type OpsServer } from "../src/index.js";

let ops: OpsServer | undefined;
afterEach(async () => {
  await ops?.close();
  ops = undefined;
});

async function start(readiness: Parameters<typeof createOpsServer>[0]["readiness"]) {
  const metrics = createMetrics({ service: "worker", collectDefaults: false });
  metrics.probeTotal.inc({ outcome: "success", error_class: "none" });
  ops = createOpsServer({ registry: metrics.registry, readiness, readinessTimeoutMs: 100 });
  const port = await ops.listen(0, "127.0.0.1");
  return (path: string, method = "GET") => fetch(`http://127.0.0.1:${port}${path}`, { method });
}

describe("ops server", () => {
  it("reports liveness regardless of dependencies", async () => {
    const get = await start([{ name: "postgres", check: () => Promise.reject(new Error("down")) }]);
    const response = await get("/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("is ready only when every check passes", async () => {
    const get = await start([
      { name: "postgres", check: () => Promise.resolve() },
      { name: "redis", check: () => Promise.resolve("PONG") },
    ]);
    const response = await get("/ready");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ready: true, checks: { postgres: "ok", redis: "ok" } });
  });

  it("returns 503 naming the failed and the hung dependency", async () => {
    const get = await start([
      { name: "postgres", check: () => Promise.reject(new Error("ECONNREFUSED")) },
      { name: "redis", check: () => new Promise(() => undefined) },
      { name: "probe-target", check: () => Promise.resolve() },
    ]);
    const response = await get("/ready");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      ready: false,
      checks: { postgres: "failed", redis: "failed", "probe-target": "ok" },
    });
  });

  it("serves the process registry in Prometheus format", async () => {
    const get = await start([]);
    const response = await get("/metrics");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(await response.text()).toContain(
      'sentinel_probe_total{outcome="success",error_class="none",service="worker"} 1',
    );
  });

  it("rejects other paths and methods", async () => {
    const get = await start([]);
    expect((await get("/admin")).status).toBe(404);
    expect((await get("/metrics", "POST")).status).toBe(405);
  });
});
