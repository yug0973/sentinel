/**
 * p50/p95/p99 latency over a range, drawn with uPlot. Buckets without checks
 * break the lines instead of being bridged. The same numbers are available
 * as a table (§9.3), and the canvas itself is hidden from assistive tech.
 */
import type { LatencySeries } from "@sentinel/contract";
import { useEffect, useMemo, useRef } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { axisTimeLabels, formatMs, formatTime } from "../lib/format.js";

const SERIES = [
  { key: "p50Ms", label: "p50", dash: [] as number[], width: 1.5 },
  { key: "p95Ms", label: "p95", dash: [6, 3], width: 2 },
  { key: "p99Ms", label: "p99", dash: [2, 3], width: 1.5 },
] as const;

type Column = (number | null)[];

/** Every bucket in the range, so gaps show as gaps: [x seconds, p50, p95, p99]. */
export function toColumns(series: LatencySeries): [number[], Column, Column, Column] {
  const byBucket = new Map(series.points.map((point) => [point.bucket.getTime(), point]));
  const xs: number[] = [];
  const columns: [Column, Column, Column] = [[], [], []];
  const step = series.bucketSeconds * 1000;
  for (let at = series.from.getTime(); at < series.to.getTime(); at += step) {
    const point = byBucket.get(at);
    xs.push(at / 1000);
    SERIES.forEach((spec, index) => {
      columns[index]?.push(point?.[spec.key] ?? null);
    });
  }
  return [xs, ...columns];
}

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function LatencyChart({ series, timeZone }: { series: LatencySeries; timeZone: string }) {
  const container = useRef<HTMLDivElement>(null);
  const columns = useMemo(() => toColumns(series), [series]);
  const hasData = series.points.some((point) => point.p95Ms !== null);

  useEffect(() => {
    const element = container.current;
    if (element === null || !hasData) return;
    const ink = cssVar("--muted");
    const grid = cssVar("--line");
    const accent = cssVar("--accent");
    const options: uPlot.Options = {
      width: element.clientWidth,
      height: 240,
      legend: { show: false },
      cursor: { drag: { x: false, y: false } },
      scales: { x: { time: true }, y: { range: (_u, _min, max) => [0, Math.max(10, max * 1.1)] } },
      axes: [
        {
          stroke: ink,
          grid: { stroke: grid, width: 1 },
          ticks: { stroke: grid },
          space: 80,
          size: 52,
          values: (_u, ticks) => axisTimeLabels(ticks, timeZone),
        },
        {
          stroke: ink,
          grid: { stroke: grid, width: 1 },
          ticks: { stroke: grid },
          size: 64,
          values: (_u, ticks) => ticks.map((tick) => formatMs(tick)),
        },
      ],
      series: [
        {},
        ...SERIES.map((spec) => ({
          label: spec.label,
          stroke: accent,
          width: spec.width,
          dash: [...spec.dash],
          spanGaps: false,
          points: { show: false },
        })),
      ],
    };
    const plot = new uPlot(options, columns, element);
    const resize = new ResizeObserver(() => {
      plot.setSize({ width: element.clientWidth, height: 240 });
    });
    resize.observe(element);
    return () => {
      resize.disconnect();
      plot.destroy();
    };
  }, [columns, hasData, timeZone]);

  const rows = series.points.filter((point) => point.total > 0);

  return (
    <figure className="m-0">
      {hasData ? (
        <>
          <div ref={container} aria-hidden="true" className="w-full" />
          <figcaption className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-sm text-muted">
            {SERIES.map((spec) => (
              <span key={spec.key} className="inline-flex items-center gap-2">
                <svg width="28" height="6" aria-hidden="true">
                  <line
                    x1="0"
                    y1="3"
                    x2="28"
                    y2="3"
                    stroke="var(--accent)"
                    strokeWidth={spec.width}
                    strokeDasharray={spec.dash.join(" ")}
                  />
                </svg>
                {spec.label}
              </span>
            ))}
            <span>
              {series.source === "raw" ? "From individual checks" : `From ${series.source} rollups`}
            </span>
          </figcaption>
        </>
      ) : (
        <p className="py-10 text-center text-muted">
          No latency recorded in this range yet. Checks appear here as they run.
        </p>
      )}
      {rows.length > 0 && (
        <details className="mt-3">
          <summary className="cursor-pointer text-sm text-accent">Show latency as a table</summary>
          <div className="mt-2 max-h-72 overflow-auto">
            <table className="num w-full text-left text-sm">
              <caption className="sr-only">Latency percentiles per interval</caption>
              <thead className="text-muted">
                <tr>
                  <th scope="col" className="py-1 pr-4 font-medium">
                    Interval starting
                  </th>
                  <th scope="col" className="py-1 pr-4 font-medium">
                    Checks
                  </th>
                  <th scope="col" className="py-1 pr-4 font-medium">
                    Failed
                  </th>
                  <th scope="col" className="py-1 pr-4 font-medium">
                    p50
                  </th>
                  <th scope="col" className="py-1 pr-4 font-medium">
                    p95
                  </th>
                  <th scope="col" className="py-1 font-medium">
                    p99
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((point) => (
                  <tr key={point.bucket.getTime()} className="border-t border-line">
                    <td className="py-1 pr-4">{formatTime(point.bucket, timeZone)}</td>
                    <td className="py-1 pr-4">{point.total}</td>
                    <td className="py-1 pr-4">{point.failureCount}</td>
                    <td className="py-1 pr-4">{formatMs(point.p50Ms)}</td>
                    <td className="py-1 pr-4">{formatMs(point.p95Ms)}</td>
                    <td className="py-1">{formatMs(point.p99Ms)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </figure>
  );
}
