/**
 * The one way a probe opens a socket (§4.3).
 *
 *   resolve hostname → judge EVERY resolved address → connect to the judged
 *   address (pinned) → optional TLS with SNI for the original hostname.
 *
 * Because resolution and connection happen here, with the IP pinned, a DNS
 * answer can never change between the check and the connect, and every
 * redirect hop (each a fresh connection) is resolved and judged again.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { connect as netConnect, isIP, type Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { connect as tlsConnect, rootCertificates, type TLSSocket } from "node:tls";
import type { AddressGuard } from "./address-guard.js";
import { ProbeAbortedError, ProbeTimeoutError, SsrfBlockedError } from "./outcome.js";

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

/** Resolves a hostname to every address it currently has. Injectable for tests. */
export type Resolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export const systemResolver: Resolver = async (hostname) => {
  const answers = await dnsLookup(hostname, { all: true, order: "verbatim" });
  return answers.map((answer) => ({
    address: answer.address,
    family: answer.family === 6 ? 6 : 4,
  }));
};

/** Phase timings and TLS facts collected across every connection a probe opens. */
export class PhaseRecorder {
  dnsMs = 0;
  connectMs = 0;
  tlsMs = 0;
  ttfbMs = 0;
  /** notAfter of the most recent peer certificate seen. */
  tlsExpiresAt: Date | null = null;
  /** OpenSSL verification error of the most recent TLS connection, if any. */
  tlsAuthorizationError: string | null = null;
  /** Address of the most recent connection. */
  remoteAddress: string | null = null;
}

/**
 * One AbortSignal for the whole probe (§4.2). Its reason distinguishes our
 * deadline (ProbeTimeoutError) from the caller giving up (ProbeAbortedError).
 */
export interface Deadline {
  readonly signal: AbortSignal;
  readonly startedAt: number;
  elapsedMs(): number;
  dispose(): void;
}

export function createDeadline(timeoutMs: number, callerSignal: AbortSignal): Deadline {
  const controller = new AbortController();
  const startedAt = performance.now();
  const timer = setTimeout(() => {
    controller.abort(new ProbeTimeoutError(`probe exceeded its ${timeoutMs} ms deadline`));
  }, timeoutMs);
  const onCallerAbort = () => {
    controller.abort(new ProbeAbortedError("probe aborted by caller"));
  };
  if (callerSignal.aborted) onCallerAbort();
  else callerSignal.addEventListener("abort", onCallerAbort, { once: true });

  return {
    signal: controller.signal,
    startedAt,
    elapsedMs: () => Math.round(performance.now() - startedAt),
    dispose: () => {
      clearTimeout(timer);
      callerSignal.removeEventListener("abort", onCallerAbort);
    },
  };
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new ProbeAbortedError("aborted");
}

/** Settles with `promise`, or rejects with the signal's reason as soon as it aborts. */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export interface SocketContext {
  readonly guard: AddressGuard;
  readonly resolver: Resolver;
  readonly signal: AbortSignal;
  readonly recorder: PhaseRecorder;
  /** PEM certificates trusted in addition to the system roots. */
  readonly extraCaCertificates: readonly string[];
}

function stripBrackets(host: string): string {
  return host.replace(/^\[|\]$/g, "");
}

/**
 * Resolves `host` and returns the address to pin. Every resolved address must
 * pass the guard: a name that resolves to one public and one private address
 * is refused, since the OS could pick either.
 */
export async function resolveGuarded(
  host: string,
  context: SocketContext,
): Promise<ResolvedAddress> {
  const bare = stripBrackets(host);
  const literal = isIP(bare);
  if (literal !== 0) {
    const verdict = context.guard.check(bare);
    if (!verdict.allowed) throw new SsrfBlockedError(`refused to connect: ${verdict.reason}`);
    return { address: bare, family: literal === 6 ? 6 : 4 };
  }

  const started = performance.now();
  let answers: readonly ResolvedAddress[];
  try {
    answers = await raceAbort(context.resolver(bare), context.signal);
  } finally {
    context.recorder.dnsMs += Math.round(performance.now() - started);
  }
  const [first] = answers;
  if (first === undefined) {
    throw Object.assign(new Error(`${bare} has no addresses`), { code: "ENOTFOUND" });
  }
  for (const answer of answers) {
    const verdict = context.guard.check(answer.address);
    if (!verdict.allowed) {
      throw new SsrfBlockedError(`refused to connect to ${bare}: ${verdict.reason}`);
    }
  }
  return first;
}

export interface OpenSocketOptions {
  readonly host: string;
  readonly port: number;
  /** When set, a TLS handshake follows the TCP connect. */
  readonly tls?: {
    /** Verify the chain and hostname. The ssl probe passes false and judges the certificate itself. */
    readonly rejectUnauthorized: boolean;
    readonly alpnProtocols?: readonly string[];
  };
}

function onceConnected(socket: Socket, event: "connect" | "secureConnect", signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      socket.off(event, onDone);
      socket.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onDone = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onAbort = () => {
      cleanup();
      const reason = abortReason(signal);
      // No error argument: our listeners are already removed, and an
      // "error" event with no listener would crash the process.
      socket.destroy();
      reject(reason);
    };
    socket.once(event, onDone);
    socket.once("error", onError);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

function certificateExpiry(socket: TLSSocket): Date | null {
  const certificate = socket.getPeerCertificate();
  if (typeof certificate.valid_to !== "string" || certificate.valid_to === "") return null;
  const expiresAt = new Date(certificate.valid_to);
  return Number.isNaN(expiresAt.getTime()) ? null : expiresAt;
}

/** Opens a TCP (and optionally TLS) connection to a guarded, pinned address. */
export async function openGuardedSocket(
  options: OpenSocketOptions,
  context: SocketContext,
): Promise<Socket | TLSSocket> {
  const host = stripBrackets(options.host);
  const pinned = await resolveGuarded(host, context);
  context.recorder.remoteAddress = pinned.address;

  const connectStarted = performance.now();
  const socket = netConnect({ host: pinned.address, port: options.port, family: pinned.family });
  try {
    await onceConnected(socket, "connect", context.signal);
  } finally {
    context.recorder.connectMs += Math.round(performance.now() - connectStarted);
  }

  if (options.tls === undefined) return socket;

  const tlsStarted = performance.now();
  const secure = tlsConnect({
    socket,
    // SNI must be a hostname (RFC 6066); certificate checks still use `host`.
    ...(isIP(host) === 0 ? { servername: host } : {}),
    host,
    rejectUnauthorized: options.tls.rejectUnauthorized,
    ...(context.extraCaCertificates.length > 0
      ? { ca: [...rootCertificates, ...context.extraCaCertificates] }
      : {}),
    ALPNProtocols: [...(options.tls.alpnProtocols ?? ["http/1.1"])],
  });
  try {
    await onceConnected(secure, "secureConnect", context.signal);
  } catch (error) {
    secure.destroy();
    throw error;
  } finally {
    context.recorder.tlsMs += Math.round(performance.now() - tlsStarted);
  }
  context.recorder.tlsExpiresAt = certificateExpiry(secure);
  context.recorder.tlsAuthorizationError = secure.authorized
    ? null
    : String(secure.authorizationError);
  return secure;
}
