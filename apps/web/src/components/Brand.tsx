/** Sentinel's mark: a steady trace with one spike in it. */
export const TRACE_PATH = "M5 17h6l3-8 4 14 3-6h6";

export function Wordmark({ size = 26 }: { size?: number }) {
  return (
    <span className="flex items-center gap-2.5 text-lg font-semibold tracking-[-0.02em]">
      <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
        <rect width="32" height="32" rx="9" fill="var(--accent)" />
        <path
          d={TRACE_PATH}
          fill="none"
          stroke="var(--accent-ink)"
          strokeWidth="2.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      Sentinel
    </span>
  );
}
