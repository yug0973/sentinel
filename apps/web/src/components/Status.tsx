/**
 * Status is never colour alone (§9.3): each state has its own shape and its
 * word. Up is a circle, degraded a triangle, down a square, paused two bars,
 * no data a hollow ring.
 */
import type { Monitor } from "@sentinel/contract";

export type Tone = "up" | "degraded" | "down" | "paused" | "nodata";

const TONE_CLASS: Record<Tone, string> = {
  up: "text-up",
  degraded: "text-degraded",
  down: "text-down",
  paused: "text-paused",
  nodata: "text-muted",
};

export function StatusGlyph({ tone, size = 12 }: { tone: Tone; size?: number }) {
  const common = { width: size, height: size, viewBox: "0 0 12 12", "aria-hidden": true } as const;
  switch (tone) {
    case "up":
      return (
        <svg {...common} className={TONE_CLASS.up}>
          <circle cx="6" cy="6" r="5" fill="currentColor" />
        </svg>
      );
    case "degraded":
      return (
        <svg {...common} className={TONE_CLASS.degraded}>
          <path d="M6 0.8 11.4 11H0.6Z" fill="currentColor" />
        </svg>
      );
    case "down":
      return (
        <svg {...common} className={TONE_CLASS.down}>
          <rect x="1" y="1" width="10" height="10" rx="1" fill="currentColor" />
        </svg>
      );
    case "paused":
      return (
        <svg {...common} className={TONE_CLASS.paused}>
          <rect x="2" y="1" width="3" height="10" rx="0.5" fill="currentColor" />
          <rect x="7" y="1" width="3" height="10" rx="0.5" fill="currentColor" />
        </svg>
      );
    case "nodata":
      return (
        <svg {...common} className={TONE_CLASS.nodata}>
          <circle cx="6" cy="6" r="4.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      );
  }
}

const MONITOR_STATUS: Record<Monitor["status"], { tone: Tone; label: string }> = {
  UP: { tone: "up", label: "Up" },
  DEGRADED: { tone: "degraded", label: "Degraded" },
  DOWN: { tone: "down", label: "Down" },
  PAUSED: { tone: "paused", label: "Paused" },
};

/** A monitor that has never been checked has no status yet, whatever its initial state. */
export function monitorTone(monitor: Pick<Monitor, "status" | "lastCheckedAt">): {
  tone: Tone;
  label: string;
} {
  if (monitor.status !== "PAUSED" && monitor.lastCheckedAt === null) {
    return { tone: "nodata", label: "Waiting for first check" };
  }
  return MONITOR_STATUS[monitor.status];
}

export function StatusBadge({
  tone,
  label,
  className = "",
}: {
  tone: Tone;
  label: string;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 font-medium whitespace-nowrap ${className}`}
    >
      <StatusGlyph tone={tone} />
      <span className={tone === "nodata" ? "text-muted" : "text-ink"}>{label}</span>
    </span>
  );
}

export function MonitorStatusBadge({
  monitor,
  className,
}: {
  monitor: Pick<Monitor, "status" | "lastCheckedAt">;
  className?: string;
}) {
  const { tone, label } = monitorTone(monitor);
  return (
    <StatusBadge tone={tone} label={label} {...(className === undefined ? {} : { className })} />
  );
}

const OUTCOME: Record<"success" | "degraded" | "failure", { tone: Tone; label: string }> = {
  success: { tone: "up", label: "Success" },
  degraded: { tone: "degraded", label: "Slow" },
  failure: { tone: "down", label: "Failed" },
};

export function OutcomeBadge({ outcome }: { outcome: "success" | "degraded" | "failure" }) {
  return <StatusBadge {...OUTCOME[outcome]} />;
}
