#!/bin/sh
# Caddy launcher for supervisord. Dispatches based on file extension:
# native JSON (no adapter) when entrypoint.sh pre-generated the final
# config from the DB, Caddyfile (--adapter caddyfile) as fallback.
#
# Replaces the previous inline supervisord command so the JSON/Caddyfile
# selection stays readable and doesn't need an escape-soup one-liner.
#
# stdout/stderr stream straight through supervisord, which forwards to
# the container's stdout where Docker's log driver applies rotation.
# We deliberately do NOT tee into a file under /data — that produced an
# unbounded duplicate of every log line (observed: 678 MB and growing
# in a 4-day-old container) without rotation.

CONFIG="${GC_CADDY_CONFIG_PATH:-/app/config/Caddyfile}"

if [ ! -f "$CONFIG" ]; then
  echo "caddy-start: config not found at $CONFIG, falling back to Caddyfile" >&2
  CONFIG=/app/config/Caddyfile
fi

# Again and again, for ever: supervisord alone gives up after a few tries, and GateControl would stay away because another program had port 443
# for a minute. A start that did not last 10 seconds makes the next one wait: 1, 2, 4 … seconds, at most 30 while a port is taken, else 5
# minutes (a broken configuration does not get better by itself, and must not fill the log). /health stays red meanwhile, so update.sh still
# goes back to the version before. The note („tries start ports“) is read by src/services/webServer.js.
NOTE="${GC_RUN_DIR:-/tmp}/caddy-start"
tries=0; last=0
[ -f "$NOTE" ] && read -r tries last _ < "$NOTE"
case "$tries" in ''|*[!0-9]*) tries=0 ;; esac
case "$last" in ''|*[!0-9]*) tries=0; last=0 ;; esac
now=$(date +%s)
taken=""
if [ "$last" -gt 0 ] && [ $((now - last)) -lt 10 ]; then
  tries=$((tries + 1))
  most=300
  taken="$(timeout 20 node /app/src/bin/caddy-taken.js "$CONFIG" 2>/dev/null)" || taken=""
  [ -n "$taken" ] && most=30
  wait=$most
  [ "$tries" -lt 10 ] && wait=$((1 << (tries - 1)))
  [ "$wait" -gt "$most" ] && wait=$most
  echo "$tries $last $taken" > "$NOTE"
  if [ -n "$taken" ]; then
    port="${taken%%,*}"
    flag=t; case "$port" in */udp) flag=u ;; esac
    echo "caddy-start: port $taken is taken by another program of this server. See which one, on the server: sudo ss -l${flag}np 'sport = :${port%/udp}'" >&2
  fi
  echo "caddy-start: Caddy ended right after its start (try $tries) — again in $wait s" >&2
  sleep "$wait"
else
  tries=0
fi
echo "$tries $(date +%s) $taken" > "$NOTE"

case "$CONFIG" in
  *.json)
    exec caddy run --config "$CONFIG"
    ;;
  *)
    exec caddy run --config "$CONFIG" --adapter caddyfile
    ;;
esac
