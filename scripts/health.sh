#!/bin/sh
# HEALTHCHECK of the image: /health of the app over its socket (entrypoint.sh chooses the folder). It answers 200 only when the
# database, WireGuard and the way through Caddy to the app work — update.sh goes back to the version before when it does not.
for d in /run/gatecontrol /dev/shm/gatecontrol /tmp/gatecontrol; do
  [ -S "$d/app.sock" ] && exec curl -fsS --max-time 4 -o /dev/null --unix-socket "$d/app.sock" http://localhost/health
done
echo "the app is not there yet" >&2
exit 1
