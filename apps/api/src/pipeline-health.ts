/**
 * GET /health/pipeline: the end-to-end signal for the external outer check.
 *
 * Every process's /ready can be green while checks have silently stopped (a
 * dispatcher wedged in a loop, workers consuming from the wrong stream). The
 * one thing that cannot be faked is fresh results, so this reports stale
 * once no check has finished for two of the shortest active interval plus
 * two minutes of slack for jitter, queueing and probe timeouts.
 */
import type { health } from "@sentinel/db";

type PipelineActivity = health.PipelineActivity;

export const PIPELINE_SLACK_MS = 2 * 60_000;

export interface PipelineReport {
  readonly status: "ok" | "idle" | "stale";
  readonly activeMonitors: number;
  readonly lastResultAt: string | null;
  /** Results older than this mean the pipeline has stopped. */
  readonly staleAfterSeconds: number | null;
}

export function assessPipeline(activity: PipelineActivity, now: Date): PipelineReport {
  const { activeMonitors, shortestIntervalSeconds, lastResultAt } = activity;
  const lastResult = lastResultAt?.toISOString() ?? null;
  if (activeMonitors === 0 || shortestIntervalSeconds === null) {
    return { status: "idle", activeMonitors, lastResultAt: lastResult, staleAfterSeconds: null };
  }
  const staleAfterMs = 2 * shortestIntervalSeconds * 1000 + PIPELINE_SLACK_MS;
  const fresh = lastResultAt !== null && now.getTime() - lastResultAt.getTime() <= staleAfterMs;
  return {
    status: fresh ? "ok" : "stale",
    activeMonitors,
    lastResultAt: lastResult,
    staleAfterSeconds: staleAfterMs / 1000,
  };
}
