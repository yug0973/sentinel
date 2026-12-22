/**
 * A card's latency over the last 24 hours, one p95 point per hour. Hours
 * without a reading break the line instead of being bridged. The exact numbers
 * are on the monitor's own page; here a sentence carries the range for screen
 * readers.
 */
import { formatMs } from "../lib/format.js";

const WIDTH = 240;
const HEIGHT = 48;
/** Room for the stroke at the top and bottom edges. */
const INSET = 3;

export interface Trace {
  readonly line: string;
  readonly area: string;
}

/** SVG paths for a series: the line, and the area under it. */
export function tracePaths(values: readonly (number | null)[]): Trace {
  const max = Math.max(1, ...values.filter((value) => value !== null));
  const step = WIDTH / Math.max(1, values.length - 1);
  const y = (value: number) => HEIGHT - INSET - (value / max) * (HEIGHT - 2 * INSET);
  const lines: string[] = [];
  const areas: string[] = [];
  let run: [number, number][] = [];
  const flush = () => {
    const [first] = run;
    if (first === undefined) return;
    // A lone reading becomes a short dash, or it would be invisible.
    const points: [number, number][] =
      run.length > 1
        ? run
        : [
            [Math.max(0, first[0] - step / 3), first[1]],
            [Math.min(WIDTH, first[0] + step / 3), first[1]],
          ];
    const drawn = points.map(([px, py]) => `${px.toFixed(1)} ${py.toFixed(1)}`).join("L");
    const [start = 0] = points[0] ?? [];
    const [end = 0] = points.at(-1) ?? [];
    lines.push(`M${drawn}`);
    areas.push(
      `M${start.toFixed(1)} ${String(HEIGHT)}L${drawn}L${end.toFixed(1)} ${String(HEIGHT)}Z`,
    );
    run = [];
  };
  values.forEach((value, index) => {
    if (value === null) flush();
    else run.push([index * step, y(value)]);
  });
  flush();
  return { line: lines.join(""), area: areas.join("") };
}

export function LatencyTrace({ values }: { values: readonly (number | null)[] }) {
  const readings = values.filter((value) => value !== null);
  if (readings.length === 0) {
    return <p className="flex h-14 items-center text-sm text-muted">No latency recorded yet</p>;
  }
  const { line, area } = tracePaths(values);
  const label = `Hourly p95 latency, last 24 hours: ${formatMs(Math.min(...readings))} to ${formatMs(Math.max(...readings))}.`;
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${String(WIDTH)} ${String(HEIGHT)}`}
      preserveAspectRatio="none"
      className="block h-14 w-full text-ink"
    >
      <path d={area} fill="currentColor" fillOpacity="0.07" />
      <path
        d={line}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
