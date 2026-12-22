# Architecture

How Sentinel works and where each part lives. The reasons behind the larger
choices are in the [decision records](DECISIONS/README.md); what to do when
something breaks is in the [runbook](RUNBOOK.md).

## Processes

| Process                            | Does                                                                                     | At N > 1                                      |
| ---------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------- |
| [`dispatcher`](../apps/dispatcher) | Claims due monitors and enqueues a probe job for each. Runs rollups and the outbox relay | Safe: rows are claimed with `SKIP LOCKED`     |
| [`worker`](../apps/worker)         | Runs probes, records results, drives the incident state machine                          | Safe: a consumer group, and idempotent writes |
| [`notifier`](../apps/notifier)     | Plans and sends alerts, with retries, reminders and quiet hours                          | Safe: claimed rows, and a dedup key in Redis  |
| [`api`](../apps/api)               | REST API, public status pages, badges, RSS. Serves the dashboard's files in production   | Stateless                                     |
| [`web`](../apps/web)               | The dashboard, a React app                                                               | Static files                                  |

They share Postgres and Redis and nothing else. The dispatcher and worker are
separate so that a slow probe can never delay dispatch, and the notifier is
separate so that a Telegram outage can never slow probing.

Shared code is in `packages/`: `core` (the state machine and other pure domain
logic), `db`, `probe`, `queue`, `contract` (the Zod schemas the API and
dashboard share), `config` and `observability`. `probe` knows nothing about the
database or queue, and `core` does no I/O at all.

## One check, end to end

```mermaid
sequenceDiagram
    participant D as dispatcher
    participant P as Postgres
    participant R as Redis Streams
    participant W as worker
    participant T as target
    participant N as notifier

    D->>P: BEGIN, claim due monitors (SKIP LOCKED), advance next_run_at
    D->>R: XADD probe-jobs
    D->>P: COMMIT
    R->>W: XREADGROUP
    W->>T: probe, one hard deadline
    W->>P: one transaction: result, counters, incident, outbox event
    W->>R: XADD notifications (only if something changed)
    W->>R: XACK probe-jobs
    R->>N: XREADGROUP
    N->>P: plan one delivery per channel
    N->>R: XACK notifications
    N->>N: send, retrying with backoff
```

### Scheduling

The claim is one SQL statement in
[`dispatch.ts`](../packages/db/src/repositories/dispatch.ts). It locks due rows,
skips any another dispatcher holds, and moves `next_run_at` on by exactly one
interval, counted from the scheduled time rather than from now, so timing never
drifts. A monitor more than three intervals behind drops its backlog and resumes
from now, so an outage of the dispatcher is not followed by a burst of stale
checks. Each monitor's first run is offset by a hash of its id, which spreads
monitors with the same interval evenly across it.

Jobs are enqueued before the claim commits. If Redis refuses, the claim rolls
back and the next tick retries. If the commit fails after the enqueue, the run
is enqueued again under the same id and the second result is discarded.

### The queue

[`packages/queue`](../packages/queue) is a small layer over Redis Streams:

- A message is acknowledged only after its work is committed.
- Every 30 seconds each consumer reclaims messages left pending longer than
  `VISIBILITY_TIMEOUT_MS` (90 seconds), which is how work survives a crash.
- A message delivered `MAX_DELIVERY_ATTEMPTS` times (5) without success moves to
  a dead-letter stream with the reason.
- If Redis comes back empty, consumers recreate their group and carry on.

### Probes

Four types: `http`, `keyword`, `tcp` and `ssl`. One deadline covers the whole
probe, including DNS and up to five redirects. Every address is checked against
the [SSRF guard](../packages/probe/src/address-guard.ts) after DNS resolution
and again on each redirect, and the connection is pinned to the address that was
checked. A blocked probe is recorded as `ssrf_blocked`.

### Incidents

[`state-machine.ts`](../packages/core/src/state-machine.ts) is a pure function:
state, thresholds and one observation in; next state and side effects out.

```mermaid
stateDiagram-v2
    UP --> DOWN: 3 failures in a row
    UP --> DEGRADED: 3 slow checks in a row
    DEGRADED --> DOWN: 3 failures in a row
    DEGRADED --> UP: 2 healthy checks in a row
    DOWN --> UP: 2 successes in a row
```

The counts are defaults and set per monitor. More than four changes into or out
of `DOWN` within 30 minutes marks the monitor as flapping for an hour: incidents
are still recorded, but a single alert replaces the stream of them. During a
maintenance window checks are recorded and the status is frozen.

The result, counters, incident and an `incident_events` row are written in one
transaction. The worker then publishes the event. If it dies first, the
dispatcher finds the unpublished row after 30 seconds and publishes it.

### Alerts

The notifier turns each event into one `notification_deliveries` row per
interested channel, and sends from those rows. That makes every alert's fate
visible in the dashboard. A send is tried five times, with full-jitter
exponential backoff, then marked failed and copied to the dead-letter stream. An
open incident nobody acknowledged is repeated every 30 minutes, three times by
default. Quiet hours hold back everything but `down`, unless the channel says
otherwise.

## Data

The schema is the SQL in [`packages/db/migrations`](../packages/db/migrations).
Migrations only go forward, and are never edited once merged.

| Data                                   | Kept    | Used by                            |
| -------------------------------------- | ------- | ---------------------------------- |
| `check_results`, one partition per day | 7 days  | Dashboard charts and recent checks |
| `check_results_hourly`                 | 90 days | Status pages                       |
| `check_results_daily`                  | Forever | 90-day uptime bars                 |
| Incidents and their updates            | Forever | Dashboard, status pages, RSS       |

The dispatcher runs the hourly rollup at 10 minutes past and the daily one at
00:15 UTC. Old partitions are dropped only after a daily rollup succeeds, so a
failing rollup delays cleanup and never loses history. Public pages read only
rollups, so they stay fast however much raw data exists.

Checks inside a maintenance window are left out of uptime: planned downtime is
not an outage.

## Security

- **Sessions** are random tokens in an `HttpOnly`, `SameSite=Lax` cookie; the
  database holds only a keyed hash. Passwords use Argon2id.
- **Channel credentials** are encrypted with AES-256-GCM, each bound to its own
  row. Only the notifier decrypts them, and the API returns masked values.
- **Outbound requests** chosen by users, webhooks included, go through the SSRF
  guard. Its development exemption (`PROBE_ALLOW_CIDRS`) is refused in production.
- **Configuration** is parsed once at startup by
  [`packages/config`](../packages/config). Each process validates only what it
  needs, and refuses to start if any of it is wrong.
- **Rate limits** are per session, per IP, and tighter on sign-in, registration
  and anything that sends a request. They live in
  [`rate-limit.ts`](../apps/api/src/rate-limit.ts).

## Health and metrics

| Endpoint           | On            | Answers                                              |
| ------------------ | ------------- | ---------------------------------------------------- |
| `/health`          | every process | The process is alive                                 |
| `/ready`           | every process | It can reach Postgres and Redis; 503 if not          |
| `/health/pipeline` | api           | Checks are still finishing; 503 if they have stopped |
| `/metrics`         | every process | Prometheus metrics                                   |

`sentinel_dispatch_lag_seconds` is the primary indicator: the time between when
a check was due and when it was dispatched. If it grows, Sentinel is failing at
its one job whatever the dashboard shows. The target is a p99 under 2 seconds,
which allows for the default one-second tick.

## Tests

`pnpm test` runs the unit tests. `pnpm test:integration` runs against real
Postgres and Redis in throwaway containers, because the guarantees here are about
concurrency and mocks cannot show them. Three tests carry the design:

| Claim                 | Test                                                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| No double dispatch    | [Five dispatchers race over the same due monitors, 50 times](../apps/dispatcher/test/integration/dispatcher.test.ts)    |
| A crash loses nothing | [A worker is killed mid-probe; another records the result exactly once](../apps/worker/test/integration/worker.test.ts) |
| No false alarms       | [Alternating failures and successes open no incident and send nothing](../apps/worker/test/integration/worker.test.ts)  |

Playwright covers an outage from start to finish through the dashboard, plus
accessibility and Lighthouse checks.
