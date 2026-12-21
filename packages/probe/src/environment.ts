import { AddressGuard } from "./address-guard.js";
import { systemResolver, type Resolver } from "./net.js";

/** What a probe needs from its host process. Built once per worker. */
export interface ProbeEnvironment {
  readonly guard: AddressGuard;
  readonly resolver: Resolver;
  /** Sent unless the monitor sets its own User-Agent. */
  readonly userAgent: string;
  /**
   * Bytes of the final response body read for hashing and keyword matching.
   * Reading stops (and the connection closes) beyond this, so a monitor
   * pointed at a huge or endless body cannot exhaust worker memory.
   */
  readonly maxBodyBytes: number;
  /**
   * PEM certificates trusted in addition to the system roots, for private
   * PKI. Empty means the system trust store only.
   */
  readonly extraCaCertificates: readonly string[];
}

export const DEFAULT_USER_AGENT = "Sentinel-Uptime/1.0 (+https://github.com/yug0973/sentinel)";
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export interface ProbeEnvironmentOptions {
  /** CIDRs exempt from SSRF blocking; for local development and tests only. */
  readonly allowCidrs?: readonly string[];
  readonly resolver?: Resolver;
  readonly userAgent?: string;
  readonly maxBodyBytes?: number;
  readonly extraCaCertificates?: readonly string[];
}

export function createProbeEnvironment(options: ProbeEnvironmentOptions = {}): ProbeEnvironment {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new RangeError(`maxBodyBytes must be a positive integer, got ${maxBodyBytes}`);
  }
  return {
    guard: new AddressGuard({ allowCidrs: options.allowCidrs ?? [] }),
    resolver: options.resolver ?? systemResolver,
    userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
    maxBodyBytes,
    extraCaCertificates: options.extraCaCertificates ?? [],
  };
}
