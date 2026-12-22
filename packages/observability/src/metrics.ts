import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";
import type { ServiceName } from "./logger.js";

/**
 * Dispatch lag is the primary SLI (§11.3). Buckets are dense around the
 * 2-second target so the p99 is measured precisely where it matters.
 */
export const DISPATCH_LAG_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 1.5, 2, 3, 5, 10, 30, 60] as const;

/** Probe timeouts are capped at 30s (§4.2), so the top bucket sits just above that. */
/** Runs per tick; the top bucket covers the maximum DISPATCH_BATCH_SIZE. */
export const DISPATCH_BATCH_BUCKETS = [0, 1, 5, 10, 25, 50, 100, 200, 500, 1000, 5000] as const;

export const PROBE_DURATION_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 31] as const;

/** API latency: most requests are a few indexed queries; anything over a second is a problem. */
export const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5] as const;

export interface SentinelMetrics {
  readonly registry: Registry;
  /** `now() - scheduled_for` at dispatch, in seconds. */
  readonly dispatchLag: Histogram;
  /** Runs claimed per tick (§3.6); a full batch means a backlog is draining. */
  readonly dispatchBatchSize: Histogram;
  /** Messages in a stream, via XLEN. */
  readonly queueDepth: Gauge<"stream">;
  /** Delivered-but-unacknowledged messages per consumer group, via XPENDING. */
  readonly queuePending: Gauge<"stream" | "group">;
  readonly probeDuration: Histogram<"type" | "outcome">;
  readonly probeTotal: Counter<"outcome" | "error_class">;
  readonly stateTransitions: Counter<"from" | "to">;
  readonly notificationTotal: Counter<"channel_type" | "status">;
  /** Must be zero in steady state; anything else is a bug to investigate. */
  readonly dlqDepth: Gauge<"stream">;
  /** API request latency, by route pattern (never the raw URL, which would explode cardinality). */
  readonly httpRequestDuration: Histogram<"method" | "route" | "status">;
  /** Requests refused with 429, by limit. A rising login count is an attack in progress. */
  readonly rateLimitedTotal: Counter<"limit">;
}

export interface MetricsOptions {
  readonly service: ServiceName;
  /** Collect Node.js process metrics (event loop lag, heap, GC). Default true. */
  readonly collectDefaults?: boolean;
}

/**
 * Builds a fresh registry holding every Sentinel metric from §11.3.
 *
 * Each process owns its own registry rather than using prom-client's global
 * one, so tests and multiple in-process instances never collide on
 * "metric already registered" errors.
 */
export function createMetrics(options: MetricsOptions): SentinelMetrics {
  const registry = new Registry();
  registry.setDefaultLabels({ service: options.service });

  if (options.collectDefaults ?? true) {
    collectDefaultMetrics({ register: registry, prefix: "sentinel_process_" });
  }

  const registers = [registry];

  return {
    registry,
    dispatchLag: new Histogram({
      name: "sentinel_dispatch_lag_seconds",
      help: "Seconds between a run's scheduled_for time and the moment it was dispatched.",
      buckets: [...DISPATCH_LAG_BUCKETS],
      registers,
    }),
    dispatchBatchSize: new Histogram({
      name: "sentinel_dispatch_batch_size",
      help: "Runs claimed by one dispatcher tick.",
      buckets: [...DISPATCH_BATCH_BUCKETS],
      registers,
    }),
    queueDepth: new Gauge({
      name: "sentinel_queue_depth",
      help: "Number of entries in a Redis stream (XLEN).",
      labelNames: ["stream"] as const,
      registers,
    }),
    queuePending: new Gauge({
      name: "sentinel_queue_pending",
      help: "Delivered but unacknowledged messages per consumer group (XPENDING).",
      labelNames: ["stream", "group"] as const,
      registers,
    }),
    probeDuration: new Histogram({
      name: "sentinel_probe_duration_seconds",
      help: "Wall-clock duration of a probe execution.",
      labelNames: ["type", "outcome"] as const,
      buckets: [...PROBE_DURATION_BUCKETS],
      registers,
    }),
    probeTotal: new Counter({
      name: "sentinel_probe_total",
      help: "Probes executed, by outcome and error class.",
      labelNames: ["outcome", "error_class"] as const,
      registers,
    }),
    stateTransitions: new Counter({
      name: "sentinel_state_transitions_total",
      help: "Monitor status transitions, by from/to status.",
      labelNames: ["from", "to"] as const,
      registers,
    }),
    notificationTotal: new Counter({
      name: "sentinel_notification_total",
      help: "Notification delivery attempts, by channel type and status.",
      labelNames: ["channel_type", "status"] as const,
      registers,
    }),
    dlqDepth: new Gauge({
      name: "sentinel_dlq_depth",
      help: "Entries in a dead-letter stream. Must be zero in steady state.",
      labelNames: ["stream"] as const,
      registers,
    }),
    httpRequestDuration: new Histogram({
      name: "sentinel_http_request_duration_seconds",
      help: "API request duration by method, route pattern and status.",
      labelNames: ["method", "route", "status"] as const,
      buckets: [...HTTP_DURATION_BUCKETS],
      registers,
    }),
    rateLimitedTotal: new Counter({
      name: "sentinel_rate_limited_total",
      help: "Requests refused with 429, by rate limit.",
      labelNames: ["limit"] as const,
      registers,
    }),
  };
}

export interface RenderedMetrics {
  readonly contentType: string;
  readonly body: string;
}

/** Serialises a registry in the Prometheus text exposition format, for `GET /metrics`. */
export async function renderMetrics(registry: Registry): Promise<RenderedMetrics> {
  return { contentType: registry.contentType, body: await registry.metrics() };
}
