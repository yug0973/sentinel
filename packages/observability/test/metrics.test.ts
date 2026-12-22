import { describe, expect, it } from "vitest";
import { createMetrics, renderMetrics } from "../src/index.js";

const SPEC_METRICS = [
  ["sentinel_dispatch_lag_seconds", "histogram"],
  ["sentinel_dispatch_batch_size", "histogram"],
  ["sentinel_queue_depth", "gauge"],
  ["sentinel_queue_pending", "gauge"],
  ["sentinel_probe_duration_seconds", "histogram"],
  ["sentinel_probe_total", "counter"],
  ["sentinel_state_transitions_total", "counter"],
  ["sentinel_notification_total", "counter"],
  ["sentinel_dlq_depth", "gauge"],
  ["sentinel_http_request_duration_seconds", "histogram"],
  ["sentinel_rate_limited_total", "counter"],
] as const;

describe("createMetrics", () => {
  it("registers every metric named in §11.3 with the right type", async () => {
    const { registry } = createMetrics({ service: "dispatcher", collectDefaults: false });
    const json = await registry.getMetricsAsJSON();
    const byName = new Map(json.map((metric) => [metric.name, String(metric.type)]));

    for (const [name, type] of SPEC_METRICS) {
      expect(byName.get(name), name).toBe(type);
    }
    expect(json).toHaveLength(SPEC_METRICS.length);
  });

  it("adds the service as a default label on every series", async () => {
    const metrics = createMetrics({ service: "worker", collectDefaults: false });
    metrics.probeTotal.inc({ outcome: "failure", error_class: "timeout" });
    const { body } = await renderMetrics(metrics.registry);
    expect(body).toContain(
      'sentinel_probe_total{outcome="failure",error_class="timeout",service="worker"} 1',
    );
  });

  it("records dispatch lag observations into the expected buckets", async () => {
    const metrics = createMetrics({ service: "dispatcher", collectDefaults: false });
    metrics.dispatchLag.observe(0.4);
    metrics.dispatchLag.observe(1.8);
    metrics.dispatchLag.observe(4);
    const { body } = await renderMetrics(metrics.registry);

    expect(body).toContain('sentinel_dispatch_lag_seconds_bucket{le="0.5",service="dispatcher"} 1');
    expect(body).toContain('sentinel_dispatch_lag_seconds_bucket{le="2",service="dispatcher"} 2');
    expect(body).toContain(
      'sentinel_dispatch_lag_seconds_bucket{le="+Inf",service="dispatcher"} 3',
    );
    expect(body).toContain('sentinel_dispatch_lag_seconds_count{service="dispatcher"} 3');
  });

  it("supports labelled gauges for queue and DLQ depth", async () => {
    const metrics = createMetrics({ service: "worker", collectDefaults: false });
    metrics.queueDepth.set({ stream: "probe-jobs" }, 42);
    metrics.queuePending.set({ stream: "probe-jobs", group: "probe-workers" }, 3);
    metrics.dlqDepth.set({ stream: "probe-jobs-dlq" }, 0);
    const { body } = await renderMetrics(metrics.registry);

    expect(body).toContain('sentinel_queue_depth{stream="probe-jobs",service="worker"} 42');
    expect(body).toContain(
      'sentinel_queue_pending{stream="probe-jobs",group="probe-workers",service="worker"} 3',
    );
    expect(body).toContain('sentinel_dlq_depth{stream="probe-jobs-dlq",service="worker"} 0');
  });

  it("gives each call an isolated registry so instances never collide", async () => {
    const a = createMetrics({ service: "api", collectDefaults: false });
    const b = createMetrics({ service: "api", collectDefaults: false });
    a.stateTransitions.inc({ from: "UP", to: "DOWN" });

    expect((await renderMetrics(a.registry)).body).toContain(
      'sentinel_state_transitions_total{from="UP",to="DOWN",service="api"} 1',
    );
    expect((await renderMetrics(b.registry)).body).not.toContain('from="UP"');
  });

  it("collects prefixed Node.js process metrics by default", async () => {
    const { registry } = createMetrics({ service: "notifier" });
    const { contentType, body } = await renderMetrics(registry);
    expect(contentType).toContain("text/plain");
    expect(body).toContain("sentinel_process_nodejs_eventloop_lag_seconds");
  });
});
