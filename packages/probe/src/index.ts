/**
 * @sentinel/probe — runs one probe and returns its outcome (§4). Knows
 * nothing of the database or the queue; the worker supplies a definition.
 */
import type { ProbeDefinition } from "./definition.js";
import type { ProbeEnvironment } from "./environment.js";
import { runHttpProbe } from "./http.js";
import type { ProbeOutcome } from "./outcome.js";
import { runSslProbe, runTcpProbe } from "./socket-probes.js";

/**
 * Executes a probe. Never rejects for network conditions: DNS, socket, TLS,
 * HTTP, SSRF and deadline conditions all resolve as `failure` outcomes.
 */
export function executeProbe(
  definition: ProbeDefinition,
  signal: AbortSignal,
  environment: ProbeEnvironment,
): Promise<ProbeOutcome> {
  switch (definition.type) {
    case "http":
    case "keyword":
      return runHttpProbe(definition, signal, environment);
    case "tcp":
      return runTcpProbe(definition, signal, environment);
    case "ssl":
      return runSslProbe(definition, signal, environment);
  }
}

export {
  ALLOWED_SCHEMES,
  AddressGuard,
  BLOCKED_IPV4_RANGES,
  BLOCKED_IPV6_RANGES,
  type AddressGuardOptions,
  type AddressVerdict,
  type BlockedRange,
} from "./address-guard.js";
export {
  DEFAULT_TIMEOUT_MS,
  FORBIDDEN_HEADERS,
  MAX_REDIRECTS,
  MAX_TIMEOUT_MS,
  httpDefinitionSchema,
  keywordDefinitionSchema,
  parseHostPort,
  probeDefinitionSchema,
  sslDefinitionSchema,
  tcpDefinitionSchema,
  type HostPort,
  type HttpDefinition,
  type KeywordDefinition,
  type ProbeDefinition,
  type SslDefinition,
  type TcpDefinition,
} from "./definition.js";
export { monitorProbeDefinition, type MonitorProbeSettings } from "./monitor-definition.js";
export {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_USER_AGENT,
  createProbeEnvironment,
  type ProbeEnvironment,
  type ProbeEnvironmentOptions,
} from "./environment.js";
export { systemResolver, type ResolvedAddress, type Resolver } from "./net.js";
export {
  classifyError,
  type ProbeFailure,
  type ProbeOutcome,
  type ProbeSuccess,
  type Timings,
} from "./outcome.js";
export { runHttpProbe } from "./http.js";
export { runSslProbe, runTcpProbe } from "./socket-probes.js";
export {
  guardedRequest,
  type GuardedRequest,
  type GuardedRequestError,
  type GuardedResponse,
} from "./guarded-request.js";
