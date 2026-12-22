# 3. Deliver at least once, and make writes idempotent

**Status:** accepted

## Context

A worker can die after probing a target but before acknowledging the job. The
queue cannot tell that from dying before the probe, so it either risks losing
the check or risks running it twice.

## Decision

Run it twice. Every run has a deterministic identity, the monitor and its
scheduled time, and `check_results` is unique on monitor, scheduled time and
region. A repeated result is discarded, and so is its effect on the incident
state, because both are in one transaction.

Alerts follow the same idea with a dedup key in Redis, held for 24 hours.

## Rejected

- **At most once** (acknowledge first). A crash silently loses a check.
- **Exactly-once delivery.** Not available across a queue, a database and
  someone else's web server.

## Consequences

- A crash costs one extra request to the target, and no bad data.
- An alert can still repeat in one narrow case: the notifier dies after the
  channel accepted the message and before that was recorded. A duplicate alert
  is better than a missing one.
