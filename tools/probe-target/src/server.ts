/**
 * A controllable HTTP target for probe, integration and end-to-end tests.
 *
 * Every non-reserved path answers according to a mutable behaviour that tests
 * set through the control API, so a test can force a 500, a slow response, a
 * hung socket, a reset connection or a missing keyword on demand.
 *
 *   GET  /__health            always 200, for container health checks
 *   GET  /__control           current behaviour as JSON
 *   PUT  /__control           replace part of the behaviour (validated)
 *   POST /__control/reset     restore the default behaviour
 *   GET  /__redirect/:hops    redirects `hops` times, then answers 200
 *   GET  /__loop              redirects to itself forever
 *   *    anything else        answers with the current behaviour
 *
 * Runs directly under Node's type stripping (`node src/server.ts`), so this
 * file uses erasable TypeScript syntax only.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";

export const MAX_CONTROL_BODY_BYTES = 64 * 1024;

export const behaviourSchema = z
  .object({
    /** respond normally, never respond, or destroy the socket without a response. */
    mode: z.enum(["respond", "hang", "reset"]),
    status: z.int().min(100).max(599),
    delayMs: z.int().min(0).max(120_000),
    body: z.string().max(MAX_CONTROL_BODY_BYTES),
    contentType: z.string().min(1).max(200),
    headers: z.record(z.string().regex(/^[A-Za-z0-9-]+$/), z.string().max(4096)),
    /** When set, every non-reserved path answers with a redirect here. */
    redirectTo: z.string().min(1).max(2048).nullable(),
  })
  .strict();

export const behaviourPatchSchema = behaviourSchema.partial();

export type Behaviour = z.infer<typeof behaviourSchema>;
export type BehaviourPatch = z.infer<typeof behaviourPatchSchema>;

export const DEFAULT_BEHAVIOUR: Readonly<Behaviour> = Object.freeze({
  mode: "respond",
  status: 200,
  delayMs: 0,
  body: "OK",
  contentType: "text/plain; charset=utf-8",
  headers: {},
  redirectTo: null,
});

export interface ProbeTarget {
  readonly server: Server;
  /** Current behaviour; a fresh copy on every read. */
  behaviour(): Behaviour;
  /** Starts listening and resolves with the bound port. Pass 0 for an ephemeral port. */
  listen(port: number, host?: string): Promise<number>;
  /** Stops accepting connections and destroys open sockets, including hung ones. */
  close(): Promise<void>;
}

class BodyTooLargeError extends Error {
  override readonly name = "BodyTooLargeError";
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_CONTROL_BODY_BYTES * 2) {
        reject(new BodyTooLargeError("control body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function sendRedirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location, "content-length": 0 });
  res.end();
}

export function createProbeTarget(initial: BehaviourPatch = {}): ProbeTarget {
  let behaviour: Behaviour = behaviourSchema.parse({ ...DEFAULT_BEHAVIOUR, ...initial });
  const sockets = new Set<Socket>();
  const timers = new Set<NodeJS.Timeout>();

  const later = (ms: number, fn: () => void): void => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
  };

  async function handleControl(req: IncomingMessage, res: ServerResponse, path: string) {
    if (path === "/__control/reset" && req.method === "POST") {
      behaviour = { ...DEFAULT_BEHAVIOUR, headers: {} };
      sendJson(res, 200, behaviour);
      return;
    }
    if (path !== "/__control") {
      sendJson(res, 404, { error: "unknown control route" });
      return;
    }
    if (req.method === "GET") {
      sendJson(res, 200, behaviour);
      return;
    }
    if (req.method !== "PUT") {
      res.setHeader("allow", "GET, PUT");
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(await readBody(req));
    } catch (error) {
      const status = error instanceof BodyTooLargeError ? 413 : 400;
      sendJson(res, status, { error: status === 413 ? "body too large" : "invalid JSON" });
      return;
    }
    const parsed = behaviourPatchSchema.safeParse(raw);
    if (!parsed.success) {
      sendJson(res, 422, { error: "invalid behaviour", issues: z.treeifyError(parsed.error) });
      return;
    }
    const patch: Partial<Behaviour> = {};
    for (const [key, value] of Object.entries(parsed.data)) {
      if (value !== undefined) Object.assign(patch, { [key]: value });
    }
    behaviour = { ...behaviour, ...patch };
    sendJson(res, 200, behaviour);
  }

  function respondWithBehaviour(req: IncomingMessage, res: ServerResponse): void {
    const current = behaviour;

    if (current.mode === "reset") {
      req.socket.destroy();
      return;
    }
    if (current.mode === "hang") {
      // Hold the socket open with no response; close() destroys it.
      return;
    }

    later(current.delayMs, () => {
      if (res.destroyed) return;
      if (current.redirectTo !== null) {
        sendRedirect(res, current.redirectTo);
        return;
      }
      const body = req.method === "HEAD" ? "" : current.body;
      res.writeHead(current.status, {
        ...current.headers,
        "content-type": current.contentType,
        "content-length": Buffer.byteLength(current.body),
        "cache-control": "no-store",
      });
      res.end(body);
    });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://probe-target.local");
    const path = url.pathname;

    if (path === "/__health") {
      sendJson(res, 200, { status: "ok" });
      return;
    }
    if (path.startsWith("/__control")) {
      await handleControl(req, res, path);
      return;
    }
    if (path === "/__loop") {
      sendRedirect(res, "/__loop");
      return;
    }
    const redirectMatch = /^\/__redirect\/(\d{1,3})$/.exec(path);
    if (redirectMatch?.[1] !== undefined) {
      const hops = Number.parseInt(redirectMatch[1], 10);
      if (hops <= 0) {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end("redirect chain complete");
      } else {
        sendRedirect(res, `/__redirect/${hops - 1}`);
      }
      return;
    }
    respondWithBehaviour(req, res);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : "internal error" });
      } else {
        res.destroy();
      }
    });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  return {
    server,
    behaviour: () => ({ ...behaviour, headers: { ...behaviour.headers } }),
    listen(port, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve((server.address() as AddressInfo).port);
        });
      });
    },
    close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      return new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}

function log(msg: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(
    `${JSON.stringify({ time: new Date().toISOString(), service: "probe-target", msg, ...fields })}\n`,
  );
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      port: { type: "string", default: "8080" },
      host: { type: "string", default: "0.0.0.0" },
    },
  });
  const port = z.coerce.number().int().min(0).max(65_535).parse(values.port);
  const target = createProbeTarget();
  const bound = await target.listen(port, values.host);
  log("listening", { port: bound, host: values.host });

  const shutdown = (signal: string) => {
    log("shutting down", { signal });
    target.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGTERM", () => {
    shutdown("SIGTERM");
  });
  process.once("SIGINT", () => {
    shutdown("SIGINT");
  });
}

const entry = process.argv[1];
if (entry !== undefined && fileURLToPath(import.meta.url) === entry) {
  main().catch((error: unknown) => {
    log("fatal", { error: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  });
}
