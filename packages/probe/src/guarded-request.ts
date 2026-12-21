/**
 * One outbound request to a user-supplied URL behind the same SSRF guard as
 * the probes (§4.3): every resolved address is judged, the checked address is
 * pinned, and redirects are not followed. The notifier uses it for webhook,
 * Slack and Discord deliveries, whose URLs a user controls.
 *
 * Errors never include the URL's path or query: for incoming webhooks the URL
 * itself is the credential.
 */
import { err, ok, type ErrorClass, type Result } from "@sentinel/core";
import { request } from "undici";
import type { ProbeEnvironment } from "./environment.js";
import { createGuardedAgent, readCappedBody } from "./http.js";
import { createDeadline, PhaseRecorder, type SocketContext } from "./net.js";
import { classifyError } from "./outcome.js";

/** Enough of a response body to explain a rejection. */
const MAX_RESPONSE_BYTES = 4 * 1024;

export interface GuardedRequest {
  readonly url: string;
  readonly method: "POST" | "PUT";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeoutMs: number;
}

export interface GuardedResponse {
  readonly statusCode: number;
  /** At most 4 KiB of the response body. */
  readonly body: string;
}

export interface GuardedRequestError {
  readonly errorClass: ErrorClass;
  readonly message: string;
}

export async function guardedRequest(
  input: GuardedRequest,
  signal: AbortSignal,
  environment: ProbeEnvironment,
): Promise<Result<GuardedResponse, GuardedRequestError>> {
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    return err({ errorClass: "unknown", message: "invalid URL" });
  }
  const verdict = environment.guard.checkUrl(url);
  if (verdict !== null && !verdict.allowed) {
    return err({ errorClass: "ssrf_blocked", message: `refused ${url.host}: ${verdict.reason}` });
  }

  const deadline = createDeadline(input.timeoutMs, signal);
  const context: SocketContext = {
    guard: environment.guard,
    resolver: environment.resolver,
    signal: deadline.signal,
    recorder: new PhaseRecorder(),
    extraCaCertificates: environment.extraCaCertificates,
  };
  const agent = createGuardedAgent(context, true, input.timeoutMs);
  try {
    const response = await request(url, {
      dispatcher: agent,
      method: input.method,
      headers: { "user-agent": environment.userAgent, ...input.headers },
      body: input.body,
      signal: deadline.signal,
      reset: true,
    });
    const body = await readCappedBody(response.body, MAX_RESPONSE_BYTES);
    return ok({ statusCode: response.statusCode, body: body.text });
  } catch (error) {
    const classified = classifyError(
      deadline.signal.aborted ? (deadline.signal.reason ?? error) : error,
    );
    return err({
      errorClass: classified.errorClass,
      // Messages may quote the target; keep only the host.
      message: classified.message.split(url.href).join(url.host),
    });
  } finally {
    deadline.dispose();
    await agent.destroy().catch(() => undefined);
  }
}
