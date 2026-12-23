# Runbook

What to do when Sentinel misbehaves. Start with the first section, which tells
you which of the others to read.

## Where to look

| Check                                     | Healthy                               | Otherwise                                                  |
| ----------------------------------------- | ------------------------------------- | ---------------------------------------------------------- |
| `GET /health`                             | 200                                   | [The site does not answer](#the-site-does-not-answer)      |
| `GET /ready`                              | 200, `postgres` and `redis` both `ok` | [A dependency is failing](#ready-says-a-dependency-failed) |
| `GET /health/pipeline`                    | `ok`, or `idle` with no monitors      | [Checks have stopped](#checks-have-stopped)                |
| **Channels**, then a channel's deliveries | No failures                           | [Alerts are not arriving](#alerts-are-not-arriving)        |

If everything is healthy but the site is an old version, see
[A merged change is not live](#a-merged-change-is-not-live).

`/health/pipeline` is the one to trust. Every process can look healthy while no
checks run, and only fresh results prove otherwise. It turns `stale` after twice
the shortest check interval plus two minutes.

Logs are JSON, one object per line. `error` means a person should look, `warn`
means handled. Follow one check by its `runId`, one monitor by `monitorId`, and
one API call by the `requestId` shown in its error response.

**Where to run the commands below.** Locally, use
`docker compose exec redis redis-cli` and
`docker compose exec postgres psql -U sentinel`. For the hosted demo, logs are on
the service's page in Render, and SQL runs in Supabase's SQL editor. Render's
free plan has no shell, so there you can restart the service but not open Redis.

## The site does not answer

1. **Is it waking up?** On Render's free plan the service sleeps after 15 minutes
   without a request, and takes about 90 seconds to start. Wait, then retry. No
   checks ran while it slept. If it sleeps often, make sure the monitor on
   Sentinel's own `/health` exists and is not paused.
2. **Did a deploy fail?** Look at the latest deploy and its logs. A process that
   dislikes its configuration names every bad variable and exits. A failed
   migration stops the start as well.
3. **Is it restarting in a loop?** Look for `a process exited; stopping the
others`. The line before it, from the process that died, is the cause.
4. **Still down?** Roll back to the last working deploy. Migrations only go
   forward, so first check that the older version can run on the newer schema.

Nothing inside Sentinel can report this. That is the job of the
[outer check](DEPLOY.md#6-continuous-deployment-and-the-outer-check).

## A merged change is not live

1. **Has CI finished on `main`?** A deploy waits for it. Tests take about 9
   minutes and Render about 3 more.
2. **Is the host following `main`?** On Render, open the service's **Settings**
   and look at **Branch**. A service on another branch rebuilds that branch after
   each merge, so its deploys succeed and the site stays old. Set it to `main`,
   then choose **Manual Deploy**.
3. **Is it only your browser?** Reload with Ctrl+Shift+R.

## Ready says a dependency failed

**Postgres.** Dispatch stops, since claims need the database, and so does the
dashboard. The log says `dispatch tick failed; retrying next tick`.

- Check that the Supabase project is running and not paused or out of space.
- `too many connections`, or `max clients reached`: the total of
  `DATABASE_POOL_SIZE` across processes is above the pooler's limit. See the
  [connection budget](DEPLOY.md#connection-budget).
- `password authentication failed`: the password was changed and `DATABASE_URL`
  was not.

When it returns, checks resume on the next tick. Monitors more than three
intervals behind run once and carry on from there, logged as `catch-up clamp
abandoned stale backlog`. The gap stays in the history as missing data.

**Redis.** Nothing can be enqueued, so claims roll back and the runs are retried.
The log says `redis connection error`.

- It reconnects by itself, and recreates its queues if the data is gone.
- Lost with the data: checks in the queue (the next interval replaces them), and
  alerts published but not yet picked up. After Redis loses its data, look at
  **Incidents** for anything that opened just before.
- `OOM command not allowed`: Redis is full. See
  [the queue is growing](#the-queue-is-growing).

## Checks have stopped

`/health/pipeline` says `stale` while `/ready` is fine. Find the half that
stopped by asking when monitors were last dispatched and last checked:

```sql
SELECT name, next_run_at, last_dispatched_at, last_checked_at
FROM monitors
WHERE enabled AND paused_until IS NULL
ORDER BY next_run_at
LIMIT 10;
```

- **`next_run_at` is in the past:** the dispatcher is not claiming. Look for its
  errors, then restart it.
- **`last_dispatched_at` is recent and `last_checked_at` is old:** jobs are
  enqueued but not finished, so the worker is the problem. Look for `consumer
loop error; backing off`, then restart it.

Restarting either is always safe. Unfinished work is picked up again within about
two minutes, and a check that runs twice is recorded once.

If the worker logs say `no partition of relation "check_results" found`, the daily
partitions are missing. The dispatcher creates them a week ahead, every hour and
when it starts, so restart it.

## Alerts are not arriving

Open **Channels** and look at the channel's deliveries. Every alert is listed
there, with its last error.

| What you see                     | Cause                                                                                               |
| -------------------------------- | --------------------------------------------------------------------------------------------------- |
| Nothing for this incident        | The channel is not linked to the monitor, is disabled, or only takes `down` and this was `degraded` |
| `failed`, 401 or 404             | The bot token or webhook URL is wrong or was revoked. Replace it, then use **Send test**            |
| `failed`, 400 or 403 on Telegram | The chat id is wrong, or the bot was blocked or never messaged. Send the bot a message first        |
| `failed`, email not configured   | `RESEND_API_KEY` and `EMAIL_FROM` are not set                                                       |
| `pending`                        | Held by quiet hours, or being retried                                                               |

Also check that the monitor was not marked **flapping** (one alert replaces the
rest for an hour) or inside a maintenance window (no incident opens). A failed
alert is not sent again after the channel is fixed, but the next event will be.

## The dead-letter queue is not empty

`sentinel_dlq_depth` should be zero. Each entry holds the message and why it was
given up on.

```
XRANGE notifications-dlq - + COUNT 10
XRANGE probe-jobs-dlq - + COUNT 10
```

- **`notifications-dlq`:** an alert failed five times. The reason is the
  channel's error; see [alerts](#alerts-are-not-arriving).
- **`probe-jobs-dlq`, `not acknowledged after 5 deliveries`:** the job kept
  killing its worker or failing to save. Search the logs for its `monitorId`.
- **Either, `invalid payload`:** the sender and receiver disagree about the
  format, usually because they are running different versions. Finish the deploy.

Old probe jobs are not worth replaying: the next interval has already checked the
monitor. Once the cause is fixed, clear the stream with
`XTRIM notifications-dlq MAXLEN 0`.

## The queue is growing

`sentinel_queue_depth` counts everything still in the stream, including finished
messages, and levels off near 100,000. Judge the backlog by
`sentinel_queue_pending` and by dispatch lag, or ask Redis:

```
XINFO GROUPS probe-jobs
```

`lag` is the number of jobs not yet handed to a worker.

- **`lag` is growing:** too little capacity. Many targets timing out at once does
  this. Raise `WORKER_CONCURRENCY`, or run another worker.
- **`pending` is growing:** workers are dying mid-check. Look for restarts and
  memory limits.

## Dispatch lag is high

`sentinel_dispatch_lag_seconds` should have a p99 under 2 seconds with the default
one-second tick. The hosted demo ticks every 5 seconds, so up to 5 is normal there.

1. A single spike after a restart or an outage is the backlog clearing.
2. If it stays high, look at the database first: the claim is one short query and
   slows down only when Postgres does.
3. If batches are always full (`sentinel_dispatch_batch_size` at
   `DISPATCH_BATCH_SIZE`), add a dispatcher. Any number can run at once.

## Uptime history has stopped updating

The rollups run in the dispatcher. See when they last worked:

```sql
SELECT name, next_run_at, watermark, last_completed_at, last_error
FROM scheduled_tasks;
```

A failed task retries every five minutes, and continues from its `watermark`, so
nothing is skipped. Raw results are not deleted until the daily rollup succeeds,
which gives you time, but the database grows meanwhile.

## A false alarm, or a missed outage

**False alarm.** Open the incident and read the checks around it. If the target
really failed three times in a row from here, Sentinel was right and the cause may
be between the two networks. For a service that is often slow, raise its timeout
or its "failures before an incident". For planned work, use a maintenance window.

**Missed outage.** Look at the checks for that time.

- They succeeded: the check is too shallow. A page can return 200 while broken;
  use a keyword check.
- They failed, but fewer than the threshold in a row: lower it, or check more often.
- There are none: Sentinel was not running. See
  [checks have stopped](#checks-have-stopped).

## Changing secrets

| Secret                     | Effect of changing it                                                                    |
| -------------------------- | ---------------------------------------------------------------------------------------- |
| `SESSION_SECRET`           | Everyone is signed out. Nothing else                                                     |
| Database password          | Change it in Supabase, then update `DATABASE_URL` at once. Checks stop in between        |
| `ENCRYPTION_KEY`           | **Saved channel credentials can no longer be read.** Every channel must be entered again |
| A bot token or webhook URL | Replace it on the channel, then use **Send test**                                        |

Keep a copy of `ENCRYPTION_KEY` in a password manager. It is not in the database
backup, and there is no way to recover it.
