/**
 * tcp and ssl probes (§4.1). Both connect through the same guarded, pinned
 * socket path as http, so the SSRF guard covers every probe type.
 */
import type { SslDefinition, TcpDefinition } from "./definition.js";
import type { ProbeEnvironment } from "./environment.js";
import { createDeadline, openGuardedSocket, PhaseRecorder } from "./net.js";
import { classifyError, failure, type ProbeOutcome, type Timings } from "./outcome.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPIRED_CODES = new Set(["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID"]);

function timingsOf(recorder: PhaseRecorder, totalMs: number): Timings {
  return {
    dnsMs: recorder.dnsMs,
    connectMs: recorder.connectMs,
    tlsMs: recorder.tlsMs,
    ttfbMs: 0,
    totalMs,
  };
}

/** Opens a TCP connection to host:port and closes it. */
export async function runTcpProbe(
  definition: TcpDefinition,
  signal: AbortSignal,
  environment: ProbeEnvironment,
): Promise<ProbeOutcome> {
  const deadline = createDeadline(definition.timeoutMs, signal);
  const recorder = new PhaseRecorder();
  try {
    const socket = await openGuardedSocket(
      { host: definition.host, port: definition.port },
      {
        guard: environment.guard,
        resolver: environment.resolver,
        signal: deadline.signal,
        recorder,
        extraCaCertificates: environment.extraCaCertificates,
      },
    );
    socket.destroy();
    return {
      kind: "success",
      statusCode: null,
      timings: timingsOf(recorder, deadline.elapsedMs()),
      bodyHash: null,
      tlsExpiresAt: null,
    };
  } catch (error) {
    const classified = classifyError(
      deadline.signal.aborted ? (deadline.signal.reason ?? error) : error,
    );
    return failure(classified.errorClass, classified.message, {
      timings: timingsOf(recorder, deadline.elapsedMs()),
    });
  } finally {
    deadline.dispose();
  }
}

/**
 * Completes a TLS handshake and judges the certificate. The handshake runs
 * without chain verification so the certificate can be read even when it is
 * expired or untrusted; the verification result is then judged explicitly:
 *
 *   untrusted / wrong host → tls_invalid
 *   expired / not yet valid → tls_expired
 *   valid but expiring within sslWarnDays → tls_expiring
 */
export async function runSslProbe(
  definition: SslDefinition,
  signal: AbortSignal,
  environment: ProbeEnvironment,
  now: () => Date = () => new Date(),
): Promise<ProbeOutcome> {
  const deadline = createDeadline(definition.timeoutMs, signal);
  const recorder = new PhaseRecorder();
  try {
    const socket = await openGuardedSocket(
      { host: definition.host, port: definition.port, tls: { rejectUnauthorized: false } },
      {
        guard: environment.guard,
        resolver: environment.resolver,
        signal: deadline.signal,
        recorder,
        extraCaCertificates: environment.extraCaCertificates,
      },
    );
    socket.destroy();
    const timings = timingsOf(recorder, deadline.elapsedMs());
    const expiresAt = recorder.tlsExpiresAt;
    const verifyError = recorder.tlsAuthorizationError;

    if (verifyError !== null) {
      const errorClass = EXPIRED_CODES.has(verifyError) ? "tls_expired" : "tls_invalid";
      return failure(errorClass, `certificate rejected: ${verifyError}`, {
        timings,
        tlsExpiresAt: expiresAt,
      });
    }
    if (expiresAt === null) {
      return failure("tls_invalid", "peer presented no readable certificate", { timings });
    }
    const remainingMs = expiresAt.getTime() - now().getTime();
    if (remainingMs <= 0) {
      return failure("tls_expired", `certificate expired at ${expiresAt.toISOString()}`, {
        timings,
        tlsExpiresAt: expiresAt,
      });
    }
    if (remainingMs < definition.sslWarnDays * DAY_MS) {
      const days = Math.floor(remainingMs / DAY_MS);
      return failure(
        "tls_expiring",
        `certificate expires in ${days} day(s), at ${expiresAt.toISOString()}; warning threshold is ${definition.sslWarnDays} days`,
        { timings, tlsExpiresAt: expiresAt },
      );
    }
    return { kind: "success", statusCode: null, timings, bodyHash: null, tlsExpiresAt: expiresAt };
  } catch (error) {
    const classified = classifyError(
      deadline.signal.aborted ? (deadline.signal.reason ?? error) : error,
    );
    return failure(classified.errorClass, classified.message, {
      timings: timingsOf(recorder, deadline.elapsedMs()),
      tlsExpiresAt: recorder.tlsExpiresAt,
    });
  } finally {
    deadline.dispose();
  }
}
