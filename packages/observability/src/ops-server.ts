/**
 * The operational HTTP surface of a background process (§11.3):
 *
 *   GET /health   200 while the process is alive
 *   GET /ready    200 when every dependency check passes, else 503
 *   GET /metrics  Prometheus text exposition of the process's registry
 *
 * Dispatcher and worker have no other HTTP surface; the API process mounts
 * equivalent routes on Fastify instead.
 */
import { createServer, type Server } from "node:http";
import type { Registry } from "prom-client";
import { renderMetrics } from "./metrics.js";

export interface ReadinessCheck {
  readonly name: string;
  /** Resolves when healthy; rejects (or times out) when not. */
  readonly check: () => Promise<unknown>;
}

export interface OpsServerOptions {
  readonly registry: Registry;
  readonly readiness: readonly ReadinessCheck[];
  /** Per-check deadline for /ready. */
  readonly readinessTimeoutMs?: number;
}

export interface OpsServer {
  readonly server: Server;
  /** Resolves with the bound port. Pass 0 for an ephemeral port. */
  listen(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

function withTimeout(promise: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`timed out after ${ms} ms`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

export async function checkReadiness(
  checks: readonly ReadinessCheck[],
  timeoutMs: number,
): Promise<{ ready: boolean; checks: Record<string, "ok" | "failed"> }> {
  const results = await Promise.allSettled(
    checks.map((entry) => withTimeout(entry.check(), timeoutMs)),
  );
  const report: Record<string, "ok" | "failed"> = {};
  checks.forEach((entry, index) => {
    report[entry.name] = results[index]?.status === "fulfilled" ? "ok" : "failed";
  });
  return { ready: Object.values(report).every((status) => status === "ok"), checks: report };
}

export function createOpsServer(options: OpsServerOptions): OpsServer {
  const timeoutMs = options.readinessTimeoutMs ?? 2_000;

  const server = createServer((request, response) => {
    const path = (request.url ?? "/").split("?")[0];
    const send = (status: number, contentType: string, body: string) => {
      response.writeHead(status, { "content-type": contentType, "cache-control": "no-store" });
      response.end(body);
    };
    if (request.method !== "GET") {
      send(405, "text/plain; charset=utf-8", "method not allowed");
      return;
    }

    void (async () => {
      try {
        if (path === "/health") {
          send(200, "application/json", JSON.stringify({ status: "ok" }));
        } else if (path === "/ready") {
          const report = await checkReadiness(options.readiness, timeoutMs);
          send(report.ready ? 200 : 503, "application/json", JSON.stringify(report));
        } else if (path === "/metrics") {
          const rendered = await renderMetrics(options.registry);
          send(200, rendered.contentType, rendered.body);
        } else {
          send(404, "text/plain; charset=utf-8", "not found");
        }
      } catch {
        if (!response.headersSent) send(500, "text/plain; charset=utf-8", "internal error");
        else response.destroy();
      }
    })();
  });

  return {
    server,
    listen(port, host = "0.0.0.0") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          const address = server.address();
          resolve(typeof address === "object" && address !== null ? address.port : port);
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
        server.closeAllConnections();
      });
    },
  };
}
