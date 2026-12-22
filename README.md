# Sentinel

Sentinel checks your websites and services, tells you when one goes down, and
publishes a status page for everyone else. It is built so that you hear about an
outage first, and are not woken by a false alarm.

**See it running:** [public status page](https://yug-sentinel.onrender.com/s/yug) ·
[dashboard](https://yug-sentinel.onrender.com) (free hosting: the first load can
take a minute or two)

![The Sentinel overview with sample data: one of six monitors down, one degraded, and the last 24 hours of checks](docs/images/overview.png)

- **Watch** websites, APIs, TCP ports, page content and TLS certificates, as often
  as every 30 seconds.
- **Get told** on Telegram, email, Slack, Discord or a webhook, with quiet hours and
  reminders until someone acknowledges.
- **Keep everyone informed** with a public status page, uptime badges and an RSS feed.

| A monitor: latency percentiles and 90 days of uptime                                                     | The public status page: no JavaScript, about 4 KB to download                                           |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| ![A monitor's page with a latency chart that jumps when the service slows down](docs/images/monitor.png) | ![A public status page showing a major outage and an update from the team](docs/images/status-page.png) |

The screenshots use sample data. The interface is deliberately neutral: colour only
ever means a status, and every status also has its own shape and word.

## Why the scheduler is the interesting part

Monitoring is easy until you run more than one copy of it. Two schedulers must
never run the same check twice, and losing one must not stop checking.

The usual answer is to elect a leader, but then nothing is checked while a new
leader takes over, and a single leader limits how far it scales. Sentinel lets
Postgres divide the work instead. Each scheduler claims monitors that are due with
one statement:

```sql
SELECT id FROM monitors
WHERE enabled AND paused_until IS NULL AND next_run_at <= now()
ORDER BY next_run_at
FOR UPDATE SKIP LOCKED
LIMIT 200
```

`SKIP LOCKED` makes each scheduler pass over rows another one is holding, so any
number of them share the work without knowing about each other. The same statement
moves `next_run_at` on by exactly one interval, so timing never drifts.

Every run also has a fixed identity: the monitor and its scheduled time. If a
worker crashes and its job is delivered again, the second result is discarded.
**At-least-once delivery plus an idempotent write is effectively once.**

| Considered                             | Why not                                                 |
| -------------------------------------- | ------------------------------------------------------- |
| Leader election, or a distributed lock | Checks stop during failover; one leader caps throughput |
| `SELECT`, then `UPDATE`                | A race: two schedulers claim the same monitor           |
| `FOR UPDATE` without `SKIP LOCKED`     | Correct, but schedulers wait in line behind each other  |
| One cron entry per monitor             | Cannot change while running, and shows nothing          |

The proof is a test:
[five schedulers race for the same 100 monitors, 50 times in a row](apps/dispatcher/test/integration/dispatcher.test.ts),
and each run is enqueued exactly once.

## How it fits together

```mermaid
flowchart LR
    D[dispatcher] -- "claims due monitors" --> P[(Postgres)]
    D -- "probe jobs" --> R[(Redis Streams)]
    R --> W[worker]
    W -- "HTTP, TCP, TLS" --> T([your services])
    W -- "results, incidents" --> P
    W -- "incident events" --> R
    R --> N[notifier]
    N --> C([Telegram, email, Slack, Discord, webhook])
    P --> A[api]
    A --> S([public status page])
    A --> B([dashboard])
```

- **An outage is confirmed before it is announced:** three failures in a row by
  default. A service that keeps going up and down sends one alert, not forty.
- **A crash loses nothing.** Unfinished jobs are picked up by another worker, and
  alerts are saved in the same transaction as the incident they describe.
- **The status page has no JavaScript** and is under 15 KB, because people read it
  during an outage.
- **Planned maintenance does not count against uptime.** It is not an outage.
- **Users choose the URLs, so every address is checked** before connecting, to
  keep Sentinel out of private networks.

## Run it locally

You need [Node.js](https://nodejs.org) 22.22 or newer,
[pnpm](https://pnpm.io/installation) 9, and [Docker](https://docs.docker.com/get-docker/)
running.

```sh
git clone https://github.com/yug0973/sentinel.git
cd sentinel
pnpm install
pnpm dev:setup
pnpm dev
```

`pnpm dev:setup` writes a `.env` with fresh secrets, starts Postgres and Redis in
Docker, and creates a demo account. **Copy the password it prints; it is shown
once.** Then open <http://localhost:5173> and sign in as `demo@sentinel.local`.

If port 5432, 6379 or 8080 is already in use, change it in `.env` and run
`pnpm dev:setup` again.

### Watch it catch an outage

Docker also starts a small test site on port 8080 that you can break on purpose.

1. In the dashboard, add a monitor for `http://127.0.0.1:8080/`, checked every
   30 seconds.
2. Break the site:

   ```sh
   curl -X PUT http://localhost:8080/__control -d '{"status":500}'
   ```

   In Windows PowerShell:

   ```powershell
   Invoke-RestMethod -Method Put http://localhost:8080/__control -Body '{"status":500}'
   ```

3. After three failed checks, about a minute and a half, an incident opens.
4. Repeat the command with `200`. After two good checks the incident closes with
   the length of the outage.

### Work on it

| Command                 | Does                                                     |
| ----------------------- | -------------------------------------------------------- |
| `pnpm test`             | Unit tests                                               |
| `pnpm test:integration` | Tests against real Postgres and Redis; needs Docker      |
| `pnpm lint`             | ESLint and Prettier                                      |
| `pnpm typecheck`        | TypeScript, every package                                |
| `docker compose down`   | Stop Postgres and Redis. Add `-v` to delete the data too |

## What it does not do

**It cannot report its own death.** If all of Sentinel stops, so do its alerts.
[A scheduled GitHub workflow](.github/workflows/outer-check.yml) can watch it from
outside, once [configured](docs/DEPLOY.md#6-continuous-deployment-and-the-outer-check).

**It checks from one place,** so a network problem near Sentinel can look like
yours. Checking from several regions is the next step.

**The live demo is a demo.** It runs every process in one free container that can
restart or fall asleep. [Why, and what that costs](docs/DECISIONS/0010-one-container-on-free-hosting.md).

## More

- [Architecture](docs/ARCHITECTURE.md): each part, and one check from start to finish
- [Decisions](docs/DECISIONS/README.md): what was chosen, what was rejected, and the cost
- [Runbook](docs/RUNBOOK.md): what to do when something breaks
- [Deploying](docs/DEPLOY.md): Fly.io, or Render for free

Built with TypeScript, Fastify, React, PostgreSQL 16 and Redis 7.
