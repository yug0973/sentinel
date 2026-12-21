import { describe, expect, it } from "vitest";
import {
  evaluate,
  FLAP_SUPPRESSION_MS,
  FLAP_WINDOW_MS,
  INITIAL_MONITOR_STATE,
  isFlapping,
  isSlow,
  type CheckObservation,
  type Evaluation,
  type MonitorState,
  type MonitorThresholds,
  type SuccessObservation,
} from "../src/index.js";

const T0 = new Date("2026-12-21T00:00:00.000Z");
const THRESHOLDS: MonitorThresholds = {
  failureThreshold: 3,
  recoveryThreshold: 2,
  degradedLatencyMs: 500,
};

const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const ok = (latencyMs = 100, minute = 0, inMaintenance = false): SuccessObservation => ({
  kind: "success",
  latencyMs,
  at: at(minute),
  inMaintenance,
});
const slow = (minute = 0) => ok(900, minute);
const fail = (minute = 0, inMaintenance = false): CheckObservation => ({
  kind: "failure",
  errorClass: "timeout",
  message: "no response within 10000 ms",
  at: at(minute),
  inMaintenance,
});

function state(overrides: Partial<MonitorState> = {}): MonitorState {
  return { ...INITIAL_MONITOR_STATE, ...overrides };
}

/** Feeds observations in order and returns every evaluation. */
function run(
  observations: readonly CheckObservation[],
  initial: MonitorState = INITIAL_MONITOR_STATE,
  thresholds: MonitorThresholds = THRESHOLDS,
): Evaluation[] {
  const evaluations: Evaluation[] = [];
  let current = initial;
  for (const observation of observations) {
    const evaluation = evaluate(current, thresholds, observation);
    evaluations.push(evaluation);
    current = evaluation.state;
  }
  return evaluations;
}

const last = (evaluations: Evaluation[]): Evaluation => {
  const final = evaluations.at(-1);
  if (final === undefined) throw new Error("no evaluations");
  return final;
};

describe("transition table (§5.2)", () => {
  // [label, starting state, observation, expected status, expected incident effect type, notifications]
  const table: [
    string,
    MonitorState,
    CheckObservation,
    MonitorState["status"],
    "open" | "escalate" | "resolve" | null,
    string[],
  ][] = [
    ["UP stays UP on success", state(), ok(), "UP", null, []],
    [
      "UP stays UP below the failure threshold",
      state({ consecutiveFailures: 1 }),
      fail(),
      "UP",
      null,
      [],
    ],
    [
      "UP → DOWN at the failure threshold",
      state({ consecutiveFailures: 2 }),
      fail(),
      "DOWN",
      "open",
      ["opened"],
    ],
    ["UP stays UP below the slow threshold", state({ consecutiveSlow: 1 }), slow(), "UP", null, []],
    [
      "UP → DEGRADED at the slow threshold",
      state({ consecutiveSlow: 2 }),
      slow(),
      "DEGRADED",
      "open",
      ["opened"],
    ],
    [
      "UP → DOWN wins when both thresholds are met",
      state({ consecutiveFailures: 2, consecutiveSlow: 2 }),
      fail(),
      "DOWN",
      "open",
      ["opened"],
    ],
    [
      "DEGRADED stays on a slow success",
      state({ status: "DEGRADED", consecutiveSlow: 3 }),
      slow(),
      "DEGRADED",
      null,
      [],
    ],
    [
      "DEGRADED stays below the recovery threshold",
      state({ status: "DEGRADED" }),
      ok(),
      "DEGRADED",
      null,
      [],
    ],
    [
      "DEGRADED → UP at the recovery threshold",
      state({ status: "DEGRADED", consecutiveHealthy: 1 }),
      ok(),
      "UP",
      "resolve",
      ["resolved"],
    ],
    [
      "DEGRADED stays below the failure threshold",
      state({ status: "DEGRADED", consecutiveFailures: 1 }),
      fail(),
      "DEGRADED",
      null,
      [],
    ],
    [
      "DEGRADED → DOWN at the failure threshold",
      state({ status: "DEGRADED", consecutiveFailures: 2 }),
      fail(),
      "DOWN",
      "escalate",
      ["escalated"],
    ],
    [
      "DOWN stays DOWN on failure",
      state({ status: "DOWN", consecutiveFailures: 5 }),
      fail(),
      "DOWN",
      null,
      [],
    ],
    ["DOWN stays below the recovery threshold", state({ status: "DOWN" }), ok(), "DOWN", null, []],
    [
      "DOWN → UP at the recovery threshold",
      state({ status: "DOWN", consecutiveSuccesses: 1 }),
      ok(),
      "UP",
      "resolve",
      ["resolved"],
    ],
    [
      "DOWN → UP on slow successes too",
      state({ status: "DOWN", consecutiveSuccesses: 1 }),
      slow(),
      "UP",
      "resolve",
      ["resolved"],
    ],
    [
      "PAUSED ignores failures",
      state({ status: "PAUSED", consecutiveFailures: 9 }),
      fail(),
      "PAUSED",
      null,
      [],
    ],
    ["PAUSED ignores successes", state({ status: "PAUSED" }), ok(), "PAUSED", null, []],
  ];

  it.each(table)("%s", (_label, initial, observation, status, effect, notifications) => {
    const evaluation = evaluate(initial, THRESHOLDS, observation);
    expect(evaluation.state.status).toBe(status);
    expect(evaluation.incident?.type ?? null).toBe(effect);
    expect(evaluation.notifications).toEqual(notifications);
    expect(evaluation.transition).toEqual(
      status === initial.status ? null : { from: initial.status, to: status },
    );
  });

  it("covers every (status, observation kind) pair", () => {
    const covered = new Set(
      table.map(([, initial, observation]) => `${initial.status}:${observation.kind}`),
    );
    for (const status of ["UP", "DEGRADED", "DOWN", "PAUSED"]) {
      for (const kind of ["success", "failure"]) expect(covered).toContain(`${status}:${kind}`);
    }
  });
});

describe("counters", () => {
  it("a failure resets every success streak", () => {
    const { state: next } = evaluate(
      state({ consecutiveSuccesses: 4, consecutiveSlow: 2, consecutiveHealthy: 2 }),
      THRESHOLDS,
      fail(),
    );
    expect(next).toMatchObject({
      consecutiveFailures: 1,
      consecutiveSuccesses: 0,
      consecutiveSlow: 0,
      consecutiveHealthy: 0,
    });
  });

  it("a slow success resets the healthy streak and a healthy one resets the slow streak", () => {
    const [afterSlow, afterHealthy] = run([slow(), ok()], state({ consecutiveHealthy: 1 }));
    expect(afterSlow?.state).toMatchObject({
      consecutiveSlow: 1,
      consecutiveHealthy: 0,
      consecutiveSuccesses: 1,
    });
    expect(afterHealthy?.state).toMatchObject({
      consecutiveSlow: 0,
      consecutiveHealthy: 1,
      consecutiveSuccesses: 2,
    });
  });

  it("does not count PAUSED observations", () => {
    const paused = state({ status: "PAUSED", consecutiveFailures: 1 });
    expect(evaluate(paused, THRESHOLDS, fail()).state).toBe(paused);
  });

  it("isSlow needs a threshold and a latency", () => {
    expect(isSlow(900, THRESHOLDS)).toBe(true);
    expect(isSlow(500, THRESHOLDS)).toBe(false);
    expect(isSlow(null, THRESHOLDS)).toBe(false);
    expect(isSlow(900, { ...THRESHOLDS, degradedLatencyMs: null })).toBe(false);
  });

  it("counts a success without a latency as healthy", () => {
    const { state: next } = evaluate(state({ consecutiveSlow: 2 }), THRESHOLDS, {
      ...ok(),
      latencyMs: null,
    });
    expect(next).toMatchObject({ status: "UP", consecutiveSlow: 0, consecutiveHealthy: 1 });
  });

  it("never degrades without a latency threshold", () => {
    const evaluations = run([slow(), slow(), slow(), slow()], INITIAL_MONITOR_STATE, {
      ...THRESHOLDS,
      degradedLatencyMs: null,
    });
    expect(last(evaluations).state.status).toBe("UP");
  });
});

describe("incident causes", () => {
  it("a down incident carries the failing check's error class and message", () => {
    const { incident } = evaluate(state({ consecutiveFailures: 2 }), THRESHOLDS, fail());
    expect(incident).toEqual({
      type: "open",
      severity: "down",
      cause: { errorClass: "timeout", message: "no response within 10000 ms" },
    });
  });

  it("an escalation carries the failing check's cause", () => {
    const { incident } = evaluate(
      state({ status: "DEGRADED", consecutiveFailures: 2 }),
      THRESHOLDS,
      fail(),
    );
    expect(incident).toEqual({
      type: "escalate",
      cause: { errorClass: "timeout", message: "no response within 10000 ms" },
    });
  });

  it("a degraded incident states the latency and threshold", () => {
    const { incident } = evaluate(state({ consecutiveSlow: 2 }), THRESHOLDS, slow());
    expect(incident).toEqual({
      type: "open",
      severity: "degraded",
      cause: { errorClass: null, message: "latency 900 ms above 500 ms for 3 consecutive checks" },
    });
  });

  it("successes never open an incident", () => {
    const evaluations = run([ok(), ok(), ok(), ok()]);
    expect(evaluations.every((evaluation) => evaluation.incident === null)).toBe(true);
  });
});

describe("no false alarms (§11.4 test 3)", () => {
  it("failure, success, failure, success opens no incident and notifies nothing", () => {
    const evaluations = run([fail(0), ok(100, 1), fail(2), ok(100, 3)]);
    expect(evaluations.map((evaluation) => evaluation.incident)).toEqual([null, null, null, null]);
    expect(evaluations.flatMap((evaluation) => evaluation.notifications)).toEqual([]);
    expect(last(evaluations).state.status).toBe("UP");
  });

  it("a confirmed outage takes exactly failureThreshold consecutive failures", () => {
    const evaluations = run([fail(0), fail(1), fail(2)]);
    expect(evaluations.map((evaluation) => evaluation.state.status)).toEqual(["UP", "UP", "DOWN"]);
  });

  it("a single success during an outage does not resolve it", () => {
    const evaluations = run([ok(100, 0), fail(1), ok(100, 2)], state({ status: "DOWN" }));
    expect(evaluations.every((evaluation) => evaluation.state.status === "DOWN")).toBe(true);
  });
});

describe("full lifecycle", () => {
  it("UP → DEGRADED → DOWN → UP emits opened, escalated, resolved", () => {
    const evaluations = run([
      slow(0),
      slow(1),
      slow(2), // degraded
      fail(3),
      fail(4),
      fail(5), // down
      ok(100, 6),
      ok(100, 7), // recovered
    ]);
    expect(evaluations.flatMap((evaluation) => evaluation.notifications)).toEqual([
      "opened",
      "escalated",
      "resolved",
    ]);
    expect(evaluations.map((evaluation) => evaluation.state.status)).toEqual([
      "UP",
      "UP",
      "DEGRADED",
      "DEGRADED",
      "DEGRADED",
      "DOWN",
      "DOWN",
      "UP",
    ]);
  });
});

describe("maintenance windows (§5.5)", () => {
  it("counts checks but never transitions inside a window", () => {
    const evaluations = run([fail(0, true), fail(1, true), fail(2, true), fail(3, true)]);
    expect(evaluations.every((evaluation) => evaluation.transition === null)).toBe(true);
    expect(evaluations.every((evaluation) => evaluation.notifications.length === 0)).toBe(true);
    expect(last(evaluations).state).toMatchObject({ status: "UP", consecutiveFailures: 4 });
  });

  it("an outage that outlasts the window opens on the first check after it", () => {
    const evaluations = run([fail(0, true), fail(1, true), fail(2, true), fail(3)]);
    expect(last(evaluations)).toMatchObject({
      state: { status: "DOWN" },
      incident: { type: "open", severity: "down" },
      notifications: ["opened"],
    });
  });

  it("does not resolve an open incident during the window", () => {
    const evaluations = run([ok(100, 0, true), ok(100, 1, true)], state({ status: "DOWN" }));
    expect(last(evaluations).state.status).toBe("DOWN");
    expect(last(evaluations).incident).toBeNull();
  });
});

describe("flap suppression (§5.3)", () => {
  /** One flip per check: failure threshold and recovery threshold of 1. */
  const twitchy: MonitorThresholds = {
    failureThreshold: 1,
    recoveryThreshold: 1,
    degradedLatencyMs: null,
  };

  it("enters suppression on the fifth flip within 30 minutes, alerting once", () => {
    // UP→DOWN, DOWN→UP, UP→DOWN, DOWN→UP, UP→DOWN at minutes 0..4.
    const evaluations = run(
      [fail(0), ok(100, 1), fail(2), ok(100, 3), fail(4)],
      INITIAL_MONITOR_STATE,
      twitchy,
    );
    expect(evaluations.map((evaluation) => evaluation.notifications)).toEqual([
      ["opened"],
      ["resolved"],
      ["opened"],
      ["resolved"],
      ["flapping_detected"],
    ]);
    const final = last(evaluations);
    expect(final.state.flappingUntil).toEqual(new Date(at(4).getTime() + FLAP_SUPPRESSION_MS));
    expect(final.incident).toEqual(expect.objectContaining({ type: "open" }));
    expect(isFlapping(final.state, at(5))).toBe(true);
  });

  it("keeps recording incidents but notifies nothing while flapping", () => {
    const flapping = state({ flappingUntil: at(60) });
    const evaluations = run([fail(0), ok(100, 1), fail(2)], flapping, twitchy);
    expect(evaluations.map((evaluation) => evaluation.incident?.type)).toEqual([
      "open",
      "resolve",
      "open",
    ]);
    expect(evaluations.flatMap((evaluation) => evaluation.notifications)).toEqual([]);
  });

  it("notifies again once the suppression period has passed", () => {
    const expired = state({ flappingUntil: at(60) });
    expect(evaluate(expired, twitchy, fail(61)).notifications).toEqual(["opened"]);
    expect(isFlapping(expired, at(60))).toBe(false);
  });

  it("forgets flips older than the window", () => {
    const old = [at(0), at(1), at(2), at(3)];
    const later = new Date(at(0).getTime() + FLAP_WINDOW_MS + 60_000);
    const { state: next, notifications } = evaluate(state({ recentFlips: old }), twitchy, {
      ...fail(),
      at: later,
    });
    expect(notifications).toEqual(["opened"]);
    expect(next.recentFlips).toEqual([at(2), at(3), later]);
  });

  it("does not count UP ↔ DEGRADED as a flip", () => {
    const evaluations = run(
      [slow(0), ok(100, 1), slow(2), ok(100, 3), slow(4), ok(100, 5)],
      INITIAL_MONITOR_STATE,
      { ...twitchy, degradedLatencyMs: 500 },
    );
    expect(evaluations.filter((evaluation) => evaluation.transition !== null)).toHaveLength(6);
    expect(last(evaluations).state.recentFlips).toEqual([]);
    expect(evaluations.flatMap((evaluation) => evaluation.notifications)).not.toContain(
      "flapping_detected",
    );
  });

  it("four flips in the window is not flapping", () => {
    const evaluations = run(
      [fail(0), ok(100, 1), fail(2), ok(100, 3)],
      INITIAL_MONITOR_STATE,
      twitchy,
    );
    expect(last(evaluations).state.flappingUntil).toBeNull();
  });
});

describe("threshold validation", () => {
  it.each([
    [{ ...THRESHOLDS, failureThreshold: 0 }, "failureThreshold"],
    [{ ...THRESHOLDS, recoveryThreshold: 1.5 }, "recoveryThreshold"],
    [{ ...THRESHOLDS, degradedLatencyMs: 0 }, "degradedLatencyMs"],
    [{ ...THRESHOLDS, degradedLatencyMs: 2.5 }, "degradedLatencyMs"],
  ])("rejects invalid thresholds (%o)", (thresholds, name) => {
    expect(() => evaluate(INITIAL_MONITOR_STATE, thresholds, ok())).toThrow(name);
  });
});
