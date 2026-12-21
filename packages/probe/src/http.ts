/**
 * http and keyword probes (§4.1).
 *
 * Redirects are followed here, not by undici, so that every hop's URL is
 * judged by the address guard and every hop opens a fresh, re-resolved and
 * re-judged connection (`reset: true`): no hop can reuse a socket validated
 * for a different hostname.
 */
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Agent, request, type Dispatcher } from "undici";
import { MAX_REDIRECTS, type HttpDefinition, type KeywordDefinition } from "./definition.js";
import type { ProbeEnvironment } from "./environment.js";
import { openGuardedSocket, PhaseRecorder, createDeadline, type SocketContext } from "./net.js";
import { classifyError, failure, type ProbeOutcome, type Timings } from "./outcome.js";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Credentials are not forwarded to a different origin on redirect (as browsers do). */
const CROSS_ORIGIN_STRIPPED = ["authorization", "cookie", "proxy-authorization"];

function defaultPort(protocol: string): number {
  return protocol === "https:" ? 443 : 80;
}

export function createGuardedAgent(
  context: SocketContext,
  verifyTls: boolean,
  timeoutMs: number,
): Agent {
  return new Agent({
    connections: 1,
    pipelining: 1,
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
    connect: (options, callback) => {
      const port = options.port === "" ? defaultPort(options.protocol) : Number(options.port);
      openGuardedSocket(
        {
          host: options.hostname,
          port,
          ...(options.protocol === "https:" ? { tls: { rejectUnauthorized: verifyTls } } : {}),
        },
        context,
      ).then(
        (socket) => {
          callback(null, socket);
        },
        (error: unknown) => {
          callback(error instanceof Error ? error : new Error(String(error)), null);
        },
      );
    },
  });
}

function timingsOf(recorder: PhaseRecorder, totalMs: number): Timings {
  return {
    dnsMs: recorder.dnsMs,
    connectMs: recorder.connectMs,
    tlsMs: recorder.tlsMs,
    ttfbMs: recorder.ttfbMs,
    totalMs,
  };
}

interface Body {
  readonly hash: string;
  readonly text: string;
}

/** Reads at most `limit` bytes, hashing what was read; stops the stream beyond it. */
export async function readCappedBody(
  body: Dispatcher.ResponseData["body"],
  limit: number,
): Promise<Body> {
  const hash = createHash("sha256");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body as AsyncIterable<Buffer>) {
    const room = limit - size;
    const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
    hash.update(slice);
    chunks.push(slice);
    size += slice.length;
    if (size >= limit) {
      body.destroy();
      break;
    }
  }
  return { hash: hash.digest("hex"), text: Buffer.concat(chunks).toString("utf8") };
}

interface Hop {
  url: URL;
  method: HttpDefinition["method"];
  body: string | null;
  headers: Record<string, string>;
}

function nextHop(current: Hop, statusCode: number, location: string): Hop {
  const url = new URL(location, current.url);
  const switchToGet =
    (statusCode === 303 && current.method !== "HEAD") ||
    ((statusCode === 301 || statusCode === 302) && current.method === "POST");
  const headers = { ...current.headers };
  if (switchToGet) {
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === "content-type") Reflect.deleteProperty(headers, name);
    }
  }
  if (url.origin !== current.url.origin) {
    for (const name of Object.keys(headers)) {
      if (CROSS_ORIGIN_STRIPPED.includes(name.toLowerCase())) Reflect.deleteProperty(headers, name);
    }
  }
  return {
    url,
    method: switchToGet ? "GET" : current.method,
    body: switchToGet ? null : current.body,
    headers,
  };
}

function headerValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

export async function runHttpProbe(
  definition: HttpDefinition | KeywordDefinition,
  signal: AbortSignal,
  environment: ProbeEnvironment,
): Promise<ProbeOutcome> {
  const deadline = createDeadline(definition.timeoutMs, signal);
  const recorder = new PhaseRecorder();
  const context: SocketContext = {
    guard: environment.guard,
    resolver: environment.resolver,
    signal: deadline.signal,
    recorder,
    extraCaCertificates: environment.extraCaCertificates,
  };
  const agent = createGuardedAgent(context, definition.verifyTls, definition.timeoutMs);

  const hasUserAgent = Object.keys(definition.headers).some(
    (name) => name.toLowerCase() === "user-agent",
  );
  let hop: Hop = {
    url: new URL(definition.url),
    method: definition.method,
    body: definition.body,
    headers: hasUserAgent
      ? { ...definition.headers }
      : { ...definition.headers, "user-agent": environment.userAgent },
  };
  const visited = new Set<string>();
  let statusCode: number | null = null;

  try {
    for (let redirects = 0; ; redirects += 1) {
      const verdict = environment.guard.checkUrl(hop.url);
      if (verdict !== null && !verdict.allowed) {
        return failure("ssrf_blocked", `refused ${hop.url.href}: ${verdict.reason}`, {
          timings: timingsOf(recorder, deadline.elapsedMs()),
          statusCode,
        });
      }
      visited.add(hop.url.href);

      const phasesBefore = recorder.dnsMs + recorder.connectMs + recorder.tlsMs;
      const hopStarted = performance.now();
      const response = await request(hop.url, {
        dispatcher: agent,
        method: hop.method,
        headers: hop.headers,
        body: hop.body,
        signal: deadline.signal,
        // A fresh connection per hop: re-resolved and re-judged (DNS rebinding).
        reset: true,
      });
      const phasesDuringHop = recorder.dnsMs + recorder.connectMs + recorder.tlsMs - phasesBefore;
      recorder.ttfbMs += Math.max(0, Math.round(performance.now() - hopStarted) - phasesDuringHop);
      statusCode = response.statusCode;

      const location = headerValue(response.headers["location"]);
      if (definition.followRedirects && REDIRECT_STATUSES.has(statusCode) && location !== null) {
        await response.body.dump();
        if (redirects >= MAX_REDIRECTS) {
          return failure("redirect_loop", `more than ${MAX_REDIRECTS} redirects`, {
            timings: timingsOf(recorder, deadline.elapsedMs()),
            statusCode,
          });
        }
        hop = nextHop(hop, statusCode, location);
        if (visited.has(hop.url.href)) {
          return failure("redirect_loop", `redirect cycle back to ${hop.url.href}`, {
            timings: timingsOf(recorder, deadline.elapsedMs()),
            statusCode,
          });
        }
        continue;
      }

      const body = await readCappedBody(response.body, environment.maxBodyBytes);
      const timings = timingsOf(recorder, deadline.elapsedMs());
      const tlsExpiresAt = hop.url.protocol === "https:" ? recorder.tlsExpiresAt : null;

      if (!definition.expectedStatusCodes.includes(statusCode)) {
        return failure(
          "unexpected_status",
          `status ${statusCode} is not one of ${definition.expectedStatusCodes.join(", ")}`,
          { timings, statusCode, tlsExpiresAt },
        );
      }
      if (definition.type === "keyword") {
        const found = body.text.includes(definition.keyword);
        if (definition.keywordMatch === "contains" && !found) {
          return failure(
            "keyword_missing",
            `body does not contain ${JSON.stringify(definition.keyword)}`,
            {
              timings,
              statusCode,
              tlsExpiresAt,
            },
          );
        }
        if (definition.keywordMatch === "not_contains" && found) {
          return failure("keyword_present", `body contains ${JSON.stringify(definition.keyword)}`, {
            timings,
            statusCode,
            tlsExpiresAt,
          });
        }
      }
      return { kind: "success", statusCode, timings, bodyHash: body.hash, tlsExpiresAt };
    }
  } catch (error) {
    const classified = classifyError(
      deadline.signal.aborted ? (deadline.signal.reason ?? error) : error,
    );
    return failure(classified.errorClass, classified.message, {
      timings: timingsOf(recorder, deadline.elapsedMs()),
      statusCode,
    });
  } finally {
    deadline.dispose();
    await agent.destroy().catch(() => undefined);
  }
}
