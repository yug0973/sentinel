# 2. Build the queue directly on Redis Streams

**Status:** accepted

## Context

Probe jobs and alerts need a queue with acknowledgement, retry after a crash,
and somewhere for messages that can never succeed.

## Decision

Use Redis Streams with consumer groups, through a small package of our own
([`packages/queue`](../../packages/queue)). `XACK` marks completion,
`XAUTOCLAIM` recovers messages from dead workers, and messages that keep failing
move to a dead-letter stream.

## Rejected

- **BullMQ.** Quicker to adopt, but it hides the delivery semantics this project
  depends on and exists to show.
- **Postgres as the queue.** One less service, but every worker would poll the
  database that the scheduler needs to stay fast.
- **Kafka or RabbitMQ.** More to operate than this volume justifies.

## Consequences

- The delivery rules are visible in the repository and tested directly.
- So are the mistakes. Consumer groups were once created only at startup, so a
  Redis that restarted empty stopped every check until Sentinel itself was
  restarted. A library would have handled that; here it took a fix and a test.
- Consumers poll constantly, which rules out hosted Redis billed per command.
