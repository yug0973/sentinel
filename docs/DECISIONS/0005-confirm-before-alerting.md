# 5. Confirm an outage before alerting

**Status:** accepted

## Context

An operator should hear about an outage from Sentinel first, and should never be
woken by a false alarm. Those pull in opposite directions: a single failed check
is usually a dropped packet.

## Decision

Three consecutive failures open an incident and two consecutive successes close
it. Both numbers can be changed per monitor. A monitor that keeps changing state
is marked as flapping and sends one alert instead of dozens.

The rules are a pure function with no clock and no I/O
([`state-machine.ts`](../../packages/core/src/state-machine.ts)), so every
transition can be tested from a table.

## Rejected

- **Alert on the first failure.** Fast, and soon ignored.
- **A failure rate over a window.** Copes better with noise, but is harder to
  explain at 3 a.m. than "three checks in a row failed".
- **Confirming from several regions.** Better evidence, and planned, but it
  needs workers in several places.

## Consequences

- With a 60-second interval, an outage is confirmed two to three minutes in. A
  shorter interval or a lower threshold trades certainty for speed.
- A service that fails every second check never opens an incident. It still
  shows in the uptime figure.
