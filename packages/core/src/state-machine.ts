/**
 * The incident state machine (§5). A pure function: given a monitor's state,
 * its thresholds and one check observation, it returns the next state and the
 * side effects the caller must apply in the same transaction. No I/O, no clock.
 *
 * Transition table (§5.2), evaluated in this order:
 *
 *   UP        failures ≥ failureThreshold                      → DOWN      open incident (down)
 *   UP        slow successes ≥ failureThreshold                → DEGRADED  open incident (degraded)
 *   DEGRADED  failures ≥ failureThreshold                      → DOWN      escalate incident to down
 *   DEGRADED  healthy successes ≥ recoveryThreshold            → UP        resolve incident
 *   DOWN      successes ≥ recoveryThreshold                    → UP        resolve incident
 *   PAUSED    anything                                         → PAUSED    nothing (operator owns it)
 *
 * "Slow" is a success whose latency exceeds degradedLatencyMs; "healthy" is a
 * success that is not slow. Leaving DOWN needs successes of any latency: a
 * recovered-but-slow service then degrades through UP → DEGRADED.
 *
 * Maintenance windows (§5.5): counters keep counting but the status is frozen,
 * so no incident opens, changes or resolves and nothing is notified. If the
 * service is still failing when the window ends, the first check after it
 * transitions with the counters it already has.
 *
 * Flap suppression (§5.3): a transition into or out of DOWN is a flip. More
 * than FLAP_TRANSITION_LIMIT flips within FLAP_WINDOW_MS sets flappingUntil to
 * now + FLAP_SUPPRESSION_MS and emits one flapping_detected event. While
 * flapping, transitions and incidents still happen, but their notifications
 * are suppressed.
 */
import type {
  ErrorClass,
  IncidentSeverity,
  MonitorStatus,
  NotificationEventType,
} from "./domain.js";

export const FLAP_WINDOW_MS = 30 * 60_000;
/** Flips allowed inside the window; one more starts suppression. */
export const FLAP_TRANSITION_LIMIT = 4;
export const FLAP_SUPPRESSION_MS = 60 * 60_000;

export interface MonitorThresholds {
  /** Consecutive failures (or slow successes) that open an incident. ≥ 1. */
  readonly failureThreshold: number;
  /** Consecutive successes that resolve one. ≥ 1. */
  readonly recoveryThreshold: number;
  /** Latency above which a success counts as slow; null disables DEGRADED. */
  readonly degradedLatencyMs: number | null;
}

export interface MonitorState {
  readonly status: MonitorStatus;
  readonly consecutiveFailures: number;
  readonly consecutiveSuccesses: number;
  /** Consecutive successes slower than degradedLatencyMs. */
  readonly consecutiveSlow: number;
  /** Consecutive successes within degradedLatencyMs. */
  readonly consecutiveHealthy: number;
  readonly flappingUntil: Date | null;
  /** Flips within the last FLAP_WINDOW_MS, oldest first. */
  readonly recentFlips: readonly Date[];
}

interface ObservationBase {
  /** When the check executed. The machine's only notion of time. */
  readonly at: Date;
  /** True when `at` falls inside one of the monitor's maintenance windows. */
  readonly inMaintenance: boolean;
}

export interface SuccessObservation extends ObservationBase {
  readonly kind: "success";
  readonly latencyMs: number | null;
}

export interface FailureObservation extends ObservationBase {
  readonly kind: "failure";
  readonly errorClass: ErrorClass;
  readonly message: string;
}

export type CheckObservation = SuccessObservation | FailureObservation;

export interface IncidentCause {
  readonly errorClass: ErrorClass | null;
  readonly message: string;
}

export type IncidentEffect =
  | { readonly type: "open"; readonly severity: IncidentSeverity; readonly cause: IncidentCause }
  | { readonly type: "escalate"; readonly cause: IncidentCause }
  | { readonly type: "resolve" };

export interface Transition {
  readonly from: MonitorStatus;
  readonly to: MonitorStatus;
}

export interface Evaluation {
  readonly state: MonitorState;
  readonly transition: Transition | null;
  readonly incident: IncidentEffect | null;
  /** Events to notify about, already filtered by flap suppression. */
  readonly notifications: readonly NotificationEventType[];
}

export const INITIAL_MONITOR_STATE: MonitorState = {
  status: "UP",
  consecutiveFailures: 0,
  consecutiveSuccesses: 0,
  consecutiveSlow: 0,
  consecutiveHealthy: 0,
  flappingUntil: null,
  recentFlips: [],
};

/** True when a success's latency exceeds the monitor's degraded threshold. */
export function isSlow(latencyMs: number | null, thresholds: MonitorThresholds): boolean {
  return (
    thresholds.degradedLatencyMs !== null &&
    latencyMs !== null &&
    latencyMs > thresholds.degradedLatencyMs
  );
}

export function isFlapping(state: MonitorState, at: Date): boolean {
  return state.flappingUntil !== null && state.flappingUntil.getTime() > at.getTime();
}

function assertThresholds(thresholds: MonitorThresholds): void {
  for (const [name, value] of [
    ["failureThreshold", thresholds.failureThreshold],
    ["recoveryThreshold", thresholds.recoveryThreshold],
  ] as const) {
    if (!Number.isInteger(value) || value < 1) {
      throw new RangeError(`${name} must be a positive integer, got ${value}`);
    }
  }
  if (
    thresholds.degradedLatencyMs !== null &&
    (!Number.isInteger(thresholds.degradedLatencyMs) || thresholds.degradedLatencyMs < 1)
  ) {
    throw new RangeError(
      `degradedLatencyMs must be a positive integer or null, got ${thresholds.degradedLatencyMs}`,
    );
  }
}

function countObservation(
  state: MonitorState,
  observation: CheckObservation,
  thresholds: MonitorThresholds,
): MonitorState {
  if (observation.kind === "failure") {
    return {
      ...state,
      consecutiveFailures: state.consecutiveFailures + 1,
      consecutiveSuccesses: 0,
      consecutiveSlow: 0,
      consecutiveHealthy: 0,
    };
  }
  const slow = slowCheck(observation, thresholds) !== null;
  return {
    ...state,
    consecutiveFailures: 0,
    consecutiveSuccesses: state.consecutiveSuccesses + 1,
    consecutiveSlow: slow ? state.consecutiveSlow + 1 : 0,
    consecutiveHealthy: slow ? 0 : state.consecutiveHealthy + 1,
  };
}

interface SlowCheck {
  readonly latencyMs: number;
  readonly thresholdMs: number;
}

/** The slow success this observation is, if it is one. */
function slowCheck(observation: CheckObservation, thresholds: MonitorThresholds): SlowCheck | null {
  if (observation.kind === "failure") return null;
  const { latencyMs } = observation;
  const thresholdMs = thresholds.degradedLatencyMs;
  if (latencyMs === null || thresholdMs === null || latencyMs <= thresholdMs) return null;
  return { latencyMs, thresholdMs };
}

function downCause(failure: FailureObservation): IncidentCause {
  return { errorClass: failure.errorClass, message: failure.message };
}

interface Decision {
  readonly to: MonitorStatus;
  readonly incident: IncidentEffect;
}

function decide(
  status: Exclude<MonitorStatus, "PAUSED">,
  counted: MonitorState,
  observation: CheckObservation,
  thresholds: MonitorThresholds,
): Decision | null {
  // Failures and slow successes can only reach their thresholds on an
  // observation of their own kind, so the cause always comes from it.
  const failure =
    observation.kind === "failure" && counted.consecutiveFailures >= thresholds.failureThreshold
      ? observation
      : null;
  switch (status) {
    case "UP": {
      if (failure !== null) {
        return {
          to: "DOWN",
          incident: { type: "open", severity: "down", cause: downCause(failure) },
        };
      }
      const slow = slowCheck(observation, thresholds);
      if (slow !== null && counted.consecutiveSlow >= thresholds.failureThreshold) {
        return {
          to: "DEGRADED",
          incident: {
            type: "open",
            severity: "degraded",
            cause: {
              errorClass: null,
              message: `latency ${slow.latencyMs} ms above ${slow.thresholdMs} ms for ${counted.consecutiveSlow} consecutive checks`,
            },
          },
        };
      }
      return null;
    }
    case "DEGRADED":
      if (failure !== null)
        return { to: "DOWN", incident: { type: "escalate", cause: downCause(failure) } };
      if (counted.consecutiveHealthy >= thresholds.recoveryThreshold) {
        return { to: "UP", incident: { type: "resolve" } };
      }
      return null;
    case "DOWN":
      if (counted.consecutiveSuccesses >= thresholds.recoveryThreshold) {
        return { to: "UP", incident: { type: "resolve" } };
      }
      return null;
  }
}

const NOTIFICATION_FOR: Record<IncidentEffect["type"], NotificationEventType> = {
  open: "opened",
  escalate: "escalated",
  resolve: "resolved",
};

function isFlip(transition: Transition): boolean {
  return transition.from === "DOWN" || transition.to === "DOWN";
}

/** Applies one check observation. Pure and total over valid thresholds. */
export function evaluate(
  state: MonitorState,
  thresholds: MonitorThresholds,
  observation: CheckObservation,
): Evaluation {
  assertThresholds(thresholds);
  const unchanged = { transition: null, incident: null, notifications: [] } as const;

  // The operator owns a paused monitor; late results change nothing.
  if (state.status === "PAUSED") return { state, ...unchanged };

  const counted = countObservation(state, observation, thresholds);
  if (observation.inMaintenance) return { state: counted, ...unchanged };

  const decision = decide(state.status, counted, observation, thresholds);
  if (decision === null) return { state: counted, ...unchanged };

  const transition: Transition = { from: state.status, to: decision.to };
  const at = observation.at.getTime();
  const wasFlapping = isFlapping(counted, observation.at);

  let recentFlips = counted.recentFlips.filter((flip) => at - flip.getTime() < FLAP_WINDOW_MS);
  let flappingUntil = counted.flappingUntil;
  let flapDetected = false;
  if (isFlip(transition)) {
    recentFlips = [...recentFlips, observation.at];
    if (!wasFlapping && recentFlips.length > FLAP_TRANSITION_LIMIT) {
      flappingUntil = new Date(at + FLAP_SUPPRESSION_MS);
      flapDetected = true;
    }
  }

  const notifications: NotificationEventType[] = [];
  if (!wasFlapping && !flapDetected) notifications.push(NOTIFICATION_FOR[decision.incident.type]);
  if (flapDetected) notifications.push("flapping_detected");

  return {
    state: { ...counted, status: decision.to, recentFlips, flappingUntil },
    transition,
    incident: decision.incident,
    notifications,
  };
}
