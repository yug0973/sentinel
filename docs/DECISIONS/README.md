# Decision records

One page per choice that shaped Sentinel: what was decided, what was turned
down, and what it costs. A record is not rewritten when a decision changes; a new
one replaces it.

| #                                                 | Decision                                           |
| ------------------------------------------------- | -------------------------------------------------- |
| [1](0001-schedule-with-row-locks.md)              | Schedule with Postgres row locks, not a leader     |
| [2](0002-redis-streams-by-hand.md)                | Build the queue directly on Redis Streams          |
| [3](0003-at-least-once-with-idempotent-writes.md) | Deliver at least once, and make writes idempotent  |
| [4](0004-outbox-for-incident-events.md)           | Publish incident events through an outbox          |
| [5](0005-confirm-before-alerting.md)              | Confirm an outage before alerting                  |
| [6](0006-guard-resolved-addresses.md)             | Guard resolved addresses, not hostnames            |
| [7](0007-status-page-without-javascript.md)       | Render the public status page without JavaScript   |
| [8](0008-session-cookies-on-one-origin.md)        | Use session cookies on a single origin, not JWTs   |
| [9](0009-roll-up-from-raw-results.md)             | Roll up days from raw results, not from hours      |
| [10](0010-one-container-on-free-hosting.md)       | Run the live demo in one container on free hosting |
| [11](0011-colour-only-for-status.md)              | Use colour only for status                         |
