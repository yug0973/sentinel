/**
 * The overview's lead: the verdict in one sentence, over every check of the
 * last 24 hours. Each column is an hour across all monitors, split into passed,
 * slow and failed. The panel is lit by the colour of the current state, which
 * the sentence and its shape also carry.
 */
import type { OverviewMonitor } from "@sentinel/contract";
import { formatMs, formatTime, formatUptime } from "../lib/format.js";
import { StatusGlyph, type Tone } from "./Status.js";
import { describeStrip, type StripBucket } from "./UptimeStrip.js";

/** One bucket per hour, summed over the monitors. */
export function fleetHours(monitors: readonly Pick<OverviewMonitor, "hours">[]): StripBucket[] {
  const byHour = new Map<number, StripBucket>();
  for (const { hours } of monitors) {
    for (const hour of hours) {
      const at = hour.hour.getTime();
      const sum = byHour.get(at);
      byHour.set(at, {
        start: hour.hour,
        total: (sum?.total ?? 0) + hour.total,
        successCount: (sum?.successCount ?? 0) + hour.successCount,
        degradedCount: (sum?.degradedCount ?? 0) + hour.degradedCount,
        failureCount: (sum?.failureCount ?? 0) + hour.failureCount,
      });
    }
  }
  return [...byHour.values()].sort((a, b) => a.start.getTime() - b.start.getTime());
}

/** The smallest visible share: one failure in a thousand checks must still show. */
const MIN_SHARE = 10;

/** Percent of a column's height for slow and failed checks; the rest passed. */
export function columnShares(bucket: StripBucket): { slow: number; failed: number } {
  const share = (count: number) =>
    count === 0 ? 0 : Math.max(MIN_SHARE, (count / bucket.total) * 100);
  const failed = share(bucket.failureCount);
  return { failed, slow: Math.min(share(bucket.degradedCount), 100 - failed) };
}

function HourColumn({ bucket, timeZone }: { bucket: StripBucket; timeZone: string }) {
  if (bucket.total === 0) {
    return (
      <span
        title={`${formatTime(bucket.start, timeZone)}: no checks`}
        className="h-1.5 flex-1 self-end rounded-full bg-nodata"
      />
    );
  }
  const { slow, failed } = columnShares(bucket);
  return (
    <span
      title={`${formatTime(bucket.start, timeZone)}: ${String(bucket.total)} checks, ${String(bucket.failureCount)} failed, ${String(bucket.degradedCount)} slow`}
      className="flex min-w-0 flex-1 flex-col gap-0.5"
    >
      {failed > 0 && (
        <span className="hatch-down rounded-[3px]" style={{ height: `${String(failed)}%` }} />
      )}
      {slow > 0 && (
        <span className="hatch-degraded rounded-[3px]" style={{ height: `${String(slow)}%` }} />
      )}
      {failed + slow < 100 && <span className="fleet-passed flex-1 rounded-[3px]" />}
    </span>
  );
}

export function FleetPanel({
  monitors,
  tone,
  text,
  timeZone,
}: {
  monitors: readonly OverviewMonitor[];
  tone: Tone;
  text: string;
  timeZone: string;
}) {
  const buckets = fleetHours(monitors);
  const total = buckets.reduce((sum, bucket) => sum + bucket.total, 0);
  const failed = buckets.reduce((sum, bucket) => sum + bucket.failureCount, 0);
  const slowest = monitors.reduce<OverviewMonitor | null>(
    (worst, entry) => ((entry.p95Ms24h ?? -1) > (worst?.p95Ms24h ?? -1) ? entry : worst),
    null,
  );
  const [first] = buckets;
  return (
    <section aria-labelledby="fleet" data-tone={tone} className="fleet panel mb-8 p-5 sm:p-7">
      <h2
        id="fleet"
        className="flex items-start gap-3.5 text-[1.75rem] leading-tight font-semibold tracking-[-0.025em] text-balance sm:text-4xl"
      >
        <span className="mt-[0.28em] shrink-0 sm:mt-[0.24em]">
          <StatusGlyph tone={tone} size={22} />
        </span>
        {text}
      </h2>
      <p className="num mt-2 text-muted sm:ml-9">
        {total === 0 ? (
          "Results appear here as checks run."
        ) : (
          <>
            {formatUptime((total - failed) / total)} of {total.toLocaleString("en-GB")} checks
            passed in the last 24 hours.
            {monitors.length > 1 &&
              slowest !== null &&
              slowest.p95Ms24h !== null &&
              ` Slowest is ${slowest.monitor.name}, at ${formatMs(slowest.p95Ms24h)}.`}
          </>
        )}
      </p>
      <div
        role="img"
        aria-label={`All monitors. ${describeStrip(buckets, "hours")}`}
        className="fleet-columns mt-7 flex h-24 gap-1 sm:h-32 sm:gap-1.5"
      >
        {buckets.map((bucket) => (
          <HourColumn key={bucket.start.getTime()} bucket={bucket} timeZone={timeZone} />
        ))}
      </div>
      <div className="num mt-2.5 flex justify-between text-sm text-muted" aria-hidden="true">
        <span>{first === undefined ? "" : formatTime(first.start, timeZone)}</span>
        <span>Now</span>
      </div>
    </section>
  );
}
