/**
 * One segment per hour (overview) or per day (detail). A segment with any
 * failure is hatched coral, any slow check hatched amber, all good solid
 * teal, no checks a short dim slot: pattern and colour together, and the whole
 * strip carries a sentence for screen readers.
 */
export interface StripBucket {
  readonly start: Date;
  readonly total: number;
  readonly successCount: number;
  readonly degradedCount: number;
  readonly failureCount: number;
}

type SegmentKind = "down" | "degraded" | "up" | "nodata";

export function segmentKind(bucket: StripBucket): SegmentKind {
  if (bucket.total === 0) return "nodata";
  if (bucket.failureCount > 0) return "down";
  if (bucket.degradedCount > 0) return "degraded";
  return "up";
}

const SEGMENT_CLASS: Record<SegmentKind, string> = {
  down: "hatch-down",
  degraded: "hatch-degraded",
  up: "bg-up",
  nodata: "h-1/4 self-end bg-nodata",
};

const SEGMENT_WORD: Record<SegmentKind, string> = {
  down: "with failures",
  degraded: "slow",
  up: "all checks passed",
  nodata: "no checks",
};

/** "24 hours: 21 all checks passed, 2 with failures, 1 no checks." */
export function describeStrip(buckets: readonly StripBucket[], unit: string): string {
  const counts = new Map<SegmentKind, number>();
  for (const bucket of buckets) {
    const kind = segmentKind(bucket);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const parts = (["up", "degraded", "down", "nodata"] as const)
    .filter((kind) => (counts.get(kind) ?? 0) > 0)
    .map((kind) => `${String(counts.get(kind))} ${SEGMENT_WORD[kind]}`);
  return `Last ${String(buckets.length)} ${unit}: ${parts.join(", ")}.`;
}

export function UptimeStrip({
  buckets,
  unit,
  labelFor,
  height = "h-6",
}: {
  buckets: readonly StripBucket[];
  /** Plural unit for the summary: "hours" or "days". */
  unit: string;
  /** Tooltip heading for one bucket, e.g. its hour. */
  labelFor: (bucket: StripBucket) => string;
  height?: string;
}) {
  return (
    <div
      role="img"
      aria-label={describeStrip(buckets, unit)}
      className={`flex ${height} items-stretch gap-px`}
    >
      {buckets.map((bucket) => {
        const kind = segmentKind(bucket);
        const detail =
          bucket.total === 0
            ? "no checks"
            : `${String(bucket.total)} checks, ${String(bucket.failureCount)} failed, ${String(bucket.degradedCount)} slow`;
        return (
          <span
            key={bucket.start.getTime()}
            title={`${labelFor(bucket)}: ${detail}`}
            className={`min-w-0.5 flex-1 rounded-[1px] ${SEGMENT_CLASS[kind]}`}
          />
        );
      })}
    </div>
  );
}
