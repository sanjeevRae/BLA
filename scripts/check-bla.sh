#!/usr/bin/env bash
# Read-only check for the existing BLA Docker deployment. Never print log
# lines or environment settings. Exit 1 for unhealthy services, 2 on warnings.
set -euo pipefail
status=0
warn() { if ((status == 0)); then status=2; fi; }
check_health() {
  local label=$1 url=$2 result
  if result=$(curl --silent --fail --max-time 8 --write-out ' %{time_total}' "$url") &&
      [[ $result =~ ^\{\"status\":\"ok\"\}[[:space:]]([0-9.]+)$ ]]; then
    printf '%s healthy in %ss\n' "$label" "${BASH_REMATCH[1]}"
  else
    printf '%s health failed\n' "$label" >&2
    status=1
  fi
}
check_health App http://127.0.0.1:3100/api/health
check_health HTTPS https://bla.chitratech.com.np/api/health
for app in bla bla-cron; do
  if ! info=$(docker inspect --type container --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.RestartCount}}' "$app" 2>/dev/null); then
    echo "Cannot inspect $app" >&2
    status=1
    continue
  fi
  read -r state health restarts <<<"$info"
  echo "$app state=$state health=$health restarts=$restarts"
  if [[ $state != running || ( $health != healthy && $health != none ) ]]; then status=1; fi
  if ! counts=$(docker logs --since 15m --tail 5000 "$app" 2>&1 | awk '
    /Booking request failed/ {booking++}
    /Slow booking request/ {slow++}
    /Database health check failed|Slow database health check|P2024|P2028/ {db++}
    /\[slow-actor\]/ {auth++}
    END {printf "%d %d %d %d", booking,slow,db,auth}'); then
    echo "Cannot read $app logs" >&2
    warn
    continue
  fi
  read -r booking slow db auth <<<"$counts"
  echo "$app recent log matches (15m, up to 5000 lines) booking_failures=$booking slow_bookings=$slow database=$db slow_auth=$auth"
  if ((booking + slow + db + auth > 0)); then warn; fi
done
exit "$status"
