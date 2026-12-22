# 1. Schedule with Postgres row locks, not a leader

**Status:** accepted

## Context

Several dispatchers run at once, so that losing one never stops checking. Each
due check must still be enqueued once, close to its time, without every monitor
firing at the top of the minute.

## Decision

Every monitor row carries `next_run_at`. A dispatcher claims due rows with
`FOR UPDATE SKIP LOCKED` and advances them in the same statement
([`dispatch.ts`](../../packages/db/src/repositories/dispatch.ts)). Rows locked by
one dispatcher are invisible to the others, so they split the work without
talking to each other.

The next run is counted from the scheduled time, which prevents drift. A monitor
more than three intervals behind skips its backlog.

## Rejected

- **Electing a leader** (Raft, a Redis lock, an advisory lock). Nothing is
  dispatched during failover, and one leader caps throughput.
- **`SELECT`, then `UPDATE`.** Two dispatchers can read the same row before
  either writes. It is a race, and it is wrong.
- **`FOR UPDATE` without `SKIP LOCKED`.** Correct, but dispatchers queue behind
  one another and N of them do the work of one.
- **A cron entry per monitor.** Cannot change at runtime and shows nothing.

## Consequences

- There is no coordinator to run, fail over or reason about.
- Postgres is on the hot path. If it is down nothing is dispatched, though
  nothing could be recorded either. A partial index keeps the claim cheap.
- Precision is bounded by the tick, one second by default.
