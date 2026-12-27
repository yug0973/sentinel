/**
 * Probe outcomes (§4). A probe never throws for a network condition: every
 * DNS, socket, TLS, HTTP and SSRF condition becomes a `failure` value with a
 * stable `errorClass`. Exceptions escaping a probe are programmer errors.
 */
import type { ErrorClass } from "@sentinel/core";

export interface Timings {
  /** Name resolution, summed over every hop. 0 for literal IPs. */
  readonly dnsMs: number;
  /** TCP handshake, summed over every hop. */
  readonly connectMs: number;
  /** TLS handshake, summed over every hop. 0 for plain http and tcp. */
  readonly tlsMs: number;
  /** Connection ready to response headers, summed over every hop. 0 for tcp and ssl. */
  readonly ttfbMs: number;
  /** Wall time of the whole probe, body read included. */
  readonly totalMs: number;
}

export interface ProbeSuccess {
  readonly kind: "success";
  /** Final response status; null for tcp and ssl probes, which speak no HTTP. */
  readonly statusCode: number | null;
  readonly timings: Timings;
  /** sha256 of the final response body (hex); null for tcp and ssl probes. */
  readonly bodyHash: string | null;
  /** notAfter of the certificate presented by the final https hop or the ssl target. */
  readonly tlsExpiresAt: Date | null;
}

export interface ProbeFailure {
  readonly kind: "failure";
  readonly errorClass: ErrorClass;
  readonly message: string;
  readonly timings: Partial<Timings>;
  readonly statusCode: number | null;
  /** Set when the certificate was read before the failure (e.g. ssl expiring). */
  readonly tlsExpiresAt: Date | null;
}

export type ProbeOutcome = ProbeSuccess | ProbeFailure;

export function failure(
  errorClass: ErrorClass,
  message: string,
  extra: {
    readonly timings?: Partial<Timings>;
    readonly statusCode?: number | null;
    readonly tlsExpiresAt?: Date | null;
  } = {},
): ProbeFailure {
  return {
    kind: "failure",
    errorClass,
    message,
    timings: extra.timings ?? {},
    statusCode: extra.statusCode ?? null,
    tlsExpiresAt: extra.tlsExpiresAt ?? null,
  };
}

/** Thrown inside a probe's own plumbing when the address guard refuses; never escapes a probe. */
export class SsrfBlockedError extends Error {
  override readonly name = "SsrfBlockedError";
  readonly code = "SENTINEL_SSRF_BLOCKED";
}

/** Thrown when the probe's own deadline (§4.2) fires; never escapes a probe. */
export class ProbeTimeoutError extends Error {
  override readonly name = "ProbeTimeoutError";
  readonly code = "SENTINEL_PROBE_TIMEOUT";
}

/** Thrown when the caller aborted the probe (worker shutdown); never escapes a probe. */
export class ProbeAbortedError extends Error {
  override readonly name = "ProbeAbortedError";
  readonly code = "SENTINEL_PROBE_ABORTED";
}

const TLS_EXPIRED_CODES = new Set(["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID"]);

const TLS_INVALID_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_SIGNATURE_FAILURE",
  "CERT_REVOKED",
  "CERT_UNTRUSTED",
  "CERT_REJECTED",
  "INVALID_CA",
  "INVALID_PURPOSE",
  "CERT_CHAIN_TOO_LONG",
  "PATH_LENGTH_EXCEEDED",
  "HOSTNAME_MISMATCH",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "EPROTO",
]);

const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "EAI_NONAME", "ENODATA"]);
const RESET_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "ERR_SOCKET_CLOSED",
]);
const TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Maps any error raised while probing to an ErrorClass. Walks `cause` because
 * undici wraps socket errors (e.g. TypeError "fetch failed" → cause ECONNRESET).
 */
export function classifyError(error: unknown): { errorClass: ErrorClass; message: string } {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof SsrfBlockedError) {
      return { errorClass: "ssrf_blocked", message: current.message };
    }
    if (current instanceof ProbeTimeoutError) {
      return { errorClass: "timeout", message: current.message };
    }
    if (current instanceof ProbeAbortedError) {
      return { errorClass: "unknown", message: current.message };
    }
    const code = errorCode(current);
    if (code !== null) {
      const message = `${code}: ${errorMessage(current)}`;
      if (DNS_CODES.has(code)) return { errorClass: "dns_failure", message };
      if (code === "ECONNREFUSED") return { errorClass: "connection_refused", message };
      if (RESET_CODES.has(code)) return { errorClass: "connection_reset", message };
      if (TIMEOUT_CODES.has(code)) return { errorClass: "timeout", message };
      if (TLS_EXPIRED_CODES.has(code)) return { errorClass: "tls_expired", message };
      if (TLS_INVALID_CODES.has(code) || code.startsWith("ERR_SSL_")) {
        return { errorClass: "tls_invalid", message };
      }
    }
    current = (current as { cause?: unknown }).cause;
  }
  return { errorClass: "unknown", message: errorMessage(error) };
}
