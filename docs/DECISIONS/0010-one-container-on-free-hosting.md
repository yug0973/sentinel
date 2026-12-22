# 10. Run the live demo in one container on free hosting

**Status:** accepted for the demo. Not recommended for alerts you depend on.

## Context

The design is five units that scale separately, and `fly.toml` deploys them that
way. The live demo has to cost nothing and need no payment card, which Fly.io
does not allow.

## Decision

Run it on Render's free plan. One container starts the API, dispatcher, worker
and notifier as separate processes
([`start.sh`](../../deploy/render/start.sh)), and stops if any of them exits so
that the host restarts them together. Postgres is on Supabase's free plan. The
code is the same in both setups; only the launcher differs.

## Rejected

- **Merging the processes into one.** Fewer moving parts on this host, but the
  separation is the design.
- **Serverless functions.** The dispatcher and workers run continuously.

## Consequences

- One process failing restarts all four. The isolation described in the
  [architecture](../ARCHITECTURE.md) is not available here.
- The service sleeps after 15 minutes without a request, and checks nothing
  while it does. A monitor on Sentinel's own `/health` keeps it awake.
- Redis keeps nothing on disk. A restart drops queued work.
- The dispatcher ticks every 5 seconds instead of every second to stay within the
  plan, so the 2-second lag target does not apply to the demo.
