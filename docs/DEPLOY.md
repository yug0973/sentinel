# Deploying Sentinel

Sentinel is four processes and a dashboard, sharing one Postgres and one Redis.
This guide deploys them separately on Fly.io, which needs a payment card. The
live demo uses the [free alternative](#free-alternative-render) instead, and
follows `main` there. The Fly.io setup:

| Piece                                                  | Where                                                                         | Why                                                                                            |
| ------------------------------------------------------ | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| api (with the dashboard), dispatcher, worker, notifier | Fly.io, one app, four process groups, one `shared-cpu-1x` 256 MB machine each | One image, separate commands; the API also serves the dashboard on its own origin              |
| Redis 7                                                | Fly.io, its own app with a 1 GB volume, private network only                  | Sentinel's consumers poll streams constantly, which exceeds hosted free tiers' command quotas  |
| Postgres 16                                            | Supabase Free, through the session pooler                                     | Always on with constant activity, so it never pauses; 500 MB is ample with 7-day raw retention |

The app is called `sentinel-example` below; use your own name throughout.

## 1. Prerequisites

- [flyctl](https://fly.io/docs/flyctl/install/), signed in with `fly auth login`.
- A Supabase project in the same place as the Fly region. Both configs use
  Singapore: `sin` on Fly, `ap-southeast-1` on Supabase. Change `primary_region`
  in both `fly.toml` files to move. `fly platform regions` lists what is offered.
- A Telegram bot from [@BotFather](https://t.me/BotFather), and your chat id
  (send the bot a message, then open `https://api.telegram.org/bot<token>/getUpdates`).

## 2. Postgres on Supabase

In the Supabase dashboard, open **Connect** and copy the **Session pooler**
connection string (port 5432). Not the transaction pooler: migrations hold a
session-level advisory lock. It looks like:

```
postgresql://postgres.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres
```

Append these parameters. Without them the driver connects in plain text; with
them it requires TLS and verifies Supabase's certificate against the root CA
shipped in the image (`deploy/certs`):

```
?sslmode=verify-full&sslrootcert=/app/certs/supabase-root-2021.crt
```

Percent-encode any symbols in the password. Sentinel never uses Supabase's Data
API, so turn it off under **Project Settings → Data API**: it would otherwise
expose the public schema over HTTP.

## 3. Redis on Fly

```sh
fly apps create sentinel-example-redis
fly volumes create redis_data --size 1 --region sin --app sentinel-example-redis
fly secrets set REDIS_PASSWORD="$(openssl rand -hex 32)" --app sentinel-example-redis --stage
fly deploy --config deploy/redis/fly.toml --app sentinel-example-redis --ha=false --no-public-ips
```

It gets no public address. Sentinel reaches it at
`redis://default:<REDIS_PASSWORD>@sentinel-example-redis.internal:6379`.

## 4. The Sentinel app

```sh
fly apps create sentinel-example
fly secrets set --app sentinel-example --stage \
  DATABASE_URL="<session pooler string from step 2, with the TLS parameters>" \
  REDIS_URL="redis://default:<REDIS_PASSWORD>@sentinel-example-redis.internal:6379" \
  SESSION_SECRET="$(openssl rand -base64 48)" \
  ENCRYPTION_KEY="$(openssl rand -base64 32)" \
  PUBLIC_BASE_URL="https://sentinel-example.fly.dev" \
  STATUS_BASE_URL="https://sentinel-example.fly.dev/s"
fly deploy --app sentinel-example --ha=false
```

`fly deploy` builds the image, runs migrations as the release command, then
starts one machine per process group. Keep `ENCRYPTION_KEY` safe: channel
configs are encrypted with it, and losing it means re-entering every channel.

Email is optional. To enable it, set `RESEND_API_KEY` and `EMAIL_FROM` together.

## 5. Check it

```sh
fly status --app sentinel-example            # four machines, all checks passing
curl https://sentinel-example.fly.dev/ready
curl https://sentinel-example.fly.dev/health/pipeline
```

Then in the dashboard: create an account, a project, monitors for your real
projects, a Telegram channel, and a published status page.

## 6. Continuous deployment and the outer check

In the GitHub repository settings:

| Kind     | Name                 | Value                                             |
| -------- | -------------------- | ------------------------------------------------- |
| Variable | `FLY_APP`            | `sentinel-example`                                |
| Secret   | `FLY_API_TOKEN`      | `fly tokens create deploy --app sentinel-example` |
| Variable | `SENTINEL_URL`       | `https://sentinel-example.fly.dev`                |
| Secret   | `TELEGRAM_BOT_TOKEN` | the bot's token                                   |
| Secret   | `TELEGRAM_CHAT_ID`   | your chat id                                      |

With `FLY_APP` set, every push to `main` deploys after all CI jobs pass. With
`SENTINEL_URL` set, the outer check probes `/ready` and `/health/pipeline`
every five minutes and alerts on Telegram if either fails three times.

## Connection budget

Supabase Free's session pooler allows about 15 connections. `fly.toml` gives
each process a budget through `DATABASE_POOL_SIZE` (api 3, dispatcher 3,
worker 2, notifier 1), which leaves room for one extra machine during a
rolling deploy and the release command's 2. Raising the machine count means
lowering these, or moving to a larger plan.

## Free alternative: Render

`render.yaml` runs all of Sentinel on Render's free plan, for a demo or a
portfolio rather than alerts you depend on. One web service runs every process
(`deploy/render/start.sh`), and a free Key Value instance is Redis.

1. Set up Postgres on Supabase as in step 2.
2. In Render, choose **New → Blueprint** and pick this repository.
3. Paste the session pooler string, with its TLS parameters, as `DATABASE_URL`.
   Render generates the other secrets.
4. Check that the Blueprint and the service both follow `main`, in each one's
   **Settings**. A merge deploys once its CI jobs pass, about 12 minutes later.

What the free plan costs you:

- **It sleeps after 15 minutes without a request**, and nothing is checked while
  it sleeps. A monitor on Sentinel's own `/health` keeps requests arriving, and
  the outer check wakes it if it does stop.
- **Redis keeps nothing on disk.** A restart loses queued checks and alerts that
  were not yet sent. Monitors, incidents and history are in Postgres.
- **A start takes about 90 seconds** on a tenth of a CPU.
- **Render may suspend a free service** that sends unusually heavy traffic to
  the internet, which includes an external database. `DISPATCH_TICK_MS` is set
  to 5 seconds to keep that down.
