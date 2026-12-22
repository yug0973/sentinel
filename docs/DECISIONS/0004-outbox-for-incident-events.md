# 4. Publish incident events through an outbox

**Status:** accepted

## Context

When an incident opens, a row is written to Postgres and an event goes to Redis.
A crash between the two would leave an incident that nobody is told about, which
is the worst failure a monitoring tool can have.

## Decision

The event is written to `incident_events` in the same transaction as the
incident. The worker publishes it straight after the commit and marks it sent.
The dispatcher republishes any event still unsent after 30 seconds.

## Rejected

- **Publish, then commit.** If the commit fails, an alert goes out for an
  incident that does not exist.
- **Commit, then publish, and hope.** The crash described above.
- **Change data capture.** Another moving part, for one table.

## Consequences

- Alerts normally leave at once. After a crash they are about 30 seconds late.
- An event may be published twice, which the notifier already tolerates
  ([decision 3](0003-at-least-once-with-idempotent-writes.md)).
- An event that was published and then lost by Redis is not sent again. That
  needs Redis to lose its data in the moment before the notifier reads it.
