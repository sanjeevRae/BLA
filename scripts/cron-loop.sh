#!/bin/sh
# BLA scheduled jobs — the cron sidecar entrypoint (docker-compose
# service `bla-cron`, Dockerfile stage `cron`).
#
# Schedules (docs/deployment-guide.md §8 + §10(d)), Asia/Kathmandu
# (compose sets TZ; the cron image ships tzdata):
#   - tracking maintenance: hourly, at :05 — abandoned-session
#     expiry + ping-retention prune (scripts/tracking-maintenance.ts;
#     both sweeps are idempotent, so the daily prune simply rides
#     the hourly run).
#   - daily operations summary: daily at 18:15, after close of
#     operations (scripts/daily-ops-summary.ts; dedupe-keyed per
#     day, so re-runs are no-ops).
#
# A plain shell loop instead of supercronic/crond: no extra binary
# to fetch or pin, jobs inherit the container env directly (crond
# would strip it), and output goes to the container log. A job that
# fails is logged and retried on its next slot — the loop never
# exits. Missed slots catch up: if the container starts after :05
# (or after 18:15), that slot runs once immediately.
set -u
cd "$(dirname "$0")/.." || exit 1

TSX="./node_modules/.bin/tsx --tsconfig scripts/tsconfig.json"

run_job() {
  name="$1"
  shift
  echo "[cron] $(date '+%Y-%m-%d %H:%M:%S %Z') starting $name"
  # shellcheck disable=SC2086
  if $TSX "$@"; then
    echo "[cron] $(date '+%Y-%m-%d %H:%M:%S %Z') $name done"
  else
    echo "[cron] $(date '+%Y-%m-%d %H:%M:%S %Z') $name FAILED (exit $?) — will retry on its next slot" >&2
  fi
}

last_tracking_hour=""
last_daily_date=""

echo "[cron] scheduler started (TZ=${TZ:-system})"
while true; do
  today="$(date '+%Y-%m-%d')"
  hour_key="$(date '+%Y-%m-%d-%H')"
  minute="$(date '+%M' | sed 's/^0//')"
  minute="${minute:-0}"
  hhmm="$(date '+%H%M' | sed 's/^0//')"
  hhmm="${hhmm:-0}"

  if [ "$minute" -ge 5 ] && [ "$last_tracking_hour" != "$hour_key" ]; then
    last_tracking_hour="$hour_key"
    run_job "tracking-maintenance" scripts/tracking-maintenance.ts
  fi

  if [ "$hhmm" -ge 1815 ] && [ "$last_daily_date" != "$today" ]; then
    last_daily_date="$today"
    run_job "daily-ops-summary" scripts/daily-ops-summary.ts
  fi

  sleep 30
done
