#!/bin/sh
# Runs every Sentinel process in one container, for hosts whose free plan
# allows a single web service (render.yaml). Hosts with process groups run
# the processes separately instead (fly.toml).
#
# Migrations run first, because Render's free plan has no pre-deploy command.
# If any process exits, the rest are stopped and the container exits, so the
# host restarts all of them together rather than leaving Sentinel half alive.
set -eu

# Render sets RENDER_EXTERNAL_URL to the service's own https address.
export PUBLIC_BASE_URL="${PUBLIC_BASE_URL:-${RENDER_EXTERNAL_URL:-}}"
export STATUS_BASE_URL="${STATUS_BASE_URL:-${PUBLIC_BASE_URL}/s}"
public_port="${PORT:-3000}"

node packages/db/dist/cli/migrate.js

pids=""
stopping=""
stop() {
  stopping=1
  # shellcheck disable=SC2086 # one argument per pid
  kill -TERM $pids 2>/dev/null || true
}
trap stop TERM INT

# start <app> <port> <postgres connections>
start() {
  PORT="$2" DATABASE_POOL_SIZE="$3" node "apps/$1/dist/main.js" &
  pids="$pids $!"
}

# The internal ports serve health checks and metrics inside the container only.
start api "$public_port" 3
start dispatcher 3901 3
start worker 3902 2
start notifier 3903 1

all_running() {
  for pid in $pids; do
    kill -0 "$pid" 2>/dev/null || return 1
  done
}

# Checked by polling: BusyBox's `wait -n` misses processes killed by a signal.
# The sleep is waited on, not run in the foreground, so a TERM is acted on at once.
while [ -z "$stopping" ] && all_running; do
  sleep 3 &
  wait $! || true
done

if [ -z "$stopping" ]; then
  echo '{"level":"error","service":"launcher","msg":"a process exited; stopping the others"}' >&2
  stop
  wait || true
  exit 1
fi
wait || true
