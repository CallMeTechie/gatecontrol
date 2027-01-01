#!/bin/bash
# The whole container and update.sh, on a machine with Docker and WireGuard (CI: .github/workflows/security.yml; it takes ports 80, 443 and
# 3000 of the host). $1 = the image of this version, $2 = the commit of a version from before.
#   1. an installation of the version before, with the .env of its template
#   2. update.sh → this version: healthy, pages come, the administration of Caddy is not reachable on the host
#   3. update.sh → a version whose app Caddy does not reach: update.sh goes back, pages come again
#   4. update.sh → the version before on the same data, and this one again
#   5. port 443 is taken while it starts: it says so, and comes by itself once the port is free
set -euo pipefail
NEW_IMAGE="$1"; OLD_COMMIT="$2"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DIR="$(mktemp -d)"; REPO=localhost:5000/callmetechie/gatecontrol
ports() { sudo ss -atnpH '( sport = :80 or sport = :443 or sport = :2019 or sport = :3000 )' || true; }
failed() {
  echo "── who has the ports of the host"; ports; echo "── all that listens"; sudo ss -ltnp || true
  echo "── processes of the container"; docker top gatecontrol -eo pid,ppid,user,lstart,args 2>&1 | cut -c1-200 || true
  echo "── first time a port was taken"; docker logs -t gatecontrol 2>&1 | grep -m 3 'address already in use' | cut -c1-300 || true
  echo "── log of the container"; docker logs --tail 60 gatecontrol 2>&1 | cut -c1-300 || true
  echo "── update.sh"; tail -40 "$DIR/update.log" 2>/dev/null || true
}
trap failed ERR
say() { echo "── $*"; }

# The machine must not have the ports itself. Said who has one; in CI a service of the machine is stopped, anything else ends the test here:
# further down it would look like a fault of the container. (Two Caddys of the same account share a port, they never say „in use“.)
free() { # $@=ports
  local p who pid unit
  for p in "$@"; do
    for _ in $(seq 10); do
      who="$(sudo ss -atnpH "sport = :$p" | grep -v TIME-WAIT || true)"
      [ -z "$who" ] && continue 2
      echo "port $p is taken: $who"
      pid="$(grep -o 'pid=[0-9]*' <<<"$who" | head -1 | cut -d= -f2 || true)"
      if [ "$pid" = 1 ]; then unit="$(systemctl list-sockets --all --no-legend | awk -v p=":$p" '$1 ~ p"$" {print $2; exit}')"
      else unit="$([ -z "$pid" ] || ps -o unit= -p "$pid" | tr -d ' ')"; fi
      [ -z "$pid" ] || ps -o pid,ppid,user,lstart,args -p "$pid" || true
      case "$unit" in
        docker*|containerd*|ssh*|systemd*|dbus*|*runner*|*hosted*|*agent*|*provision*) echo "not stopped: $unit keeps the machine going" ;;
        *.service|*.socket) if [ "${CI:-}" = true ]; then sudo systemctl stop "$unit"; echo "stopped $unit"; else echo "not stopped outside of CI: $unit"; fi ;;
        *) echo "no service of this machine" ;;
      esac
      sleep 1
    done
    echo "::error::port $p of this machine is not free"; sudo ss -ltnp || true; exit 1
  done
}

docker run -d --name registry -p 127.0.0.1:5000:5000 registry:2 >/dev/null
sudo modprobe wireguard || true
sudo sysctl -qw net.ipv4.ip_forward=1

say "images"
mkdir "$DIR/old"; git -C "$ROOT" archive "$OLD_COMMIT" src config scripts entrypoint.sh update.sh deploy | tar x -C "$DIR/old"
docker build -q -t gc:old -f - "$DIR/old" >/dev/null <<EOF
FROM $NEW_IMAGE
RUN rm -rf /app/src /app/scripts
COPY src /app/src
COPY config /app/config
COPY scripts /app/scripts
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh /app/scripts/*.sh
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 CMD curl -f http://127.0.0.1:3000/health || exit 1
EOF
# as if Caddy could not reach the socket of the app
docker build -q -t gc:broken - >/dev/null <<EOF
FROM $NEW_IMAGE
RUN sed -i 's#unix/\${socket}#unix/\${socket}.nowhere#' /app/src/services/caddyAppUpstream.js && grep -q nowhere /app/src/services/caddyAppUpstream.js
EOF
offer() { docker tag "$1" "$REPO:latest"; docker push -q "$REPO:latest" >/dev/null; }

say "1. an installation from before"
cp "$DIR/old/deploy/.env.example" "$DIR/.env"
sed -i 's#^GC_BASE_URL=.*#GC_BASE_URL=https://gate.internal#; s#^GC_ADMIN_PASSWORD=.*#GC_ADMIN_PASSWORD=Live-Test-Pass-1!#; s#^GC_WG_HOST=.*#GC_WG_HOST=192.0.2.10#' "$DIR/.env"
cat > "$DIR/docker-compose.yml" <<EOF
services:
  gatecontrol:
    image: $REPO:latest
    container_name: gatecontrol
    network_mode: host
    cap_add: [NET_ADMIN]
    volumes: ["./data:/data"]
    env_file: [.env]
    restart: unless-stopped
EOF
offer gc:old
free 80 443 2019 3000
(cd "$DIR" && docker compose up -d --wait --wait-timeout 150)
page() { curl -sk --max-time 15 --resolve gate.internal:443:127.0.0.1 -o /dev/null -w '%{http_code}' https://gate.internal/login; }
admin() { curl -s --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:2019/config/ || true; }
check() { # $1=what  $2=the administration on the host: 200 | 000
  for _ in $(seq 20); do [ "$(page)" = 200 ] && break; sleep 1; done
  [ "$(page)" = 200 ] || { echo "$1: no sign-in page"; false; }
  [ "$(admin)" = "$2" ] || { echo "$1: administration of Caddy on the host: $(admin), expected $2"; false; }
  [ "$(docker inspect -f '{{.State.Health.Status}}' gatecontrol)" = healthy ] || { echo "$1: not healthy"; false; }
  curl -sf --max-time 5 http://127.0.0.1:3000/health | grep -q '"caddy":true'
  echo "$1: ok"
}
check before 200

update() { # $1=image  $2=the result that is expected
  offer "$1"
  sudo touch "$DIR/data/pending-update"
  sudo env COMPOSE_DIR="$DIR" GC_IMAGE="$REPO:latest" GC_UPDATE_LOG="$DIR/update.log" GC_UPDATE_SH_SELFUPDATE=0 bash "$ROOT/update.sh" || true
  sudo cat "$DIR/data/.auto-update-state.json"; echo
  sudo grep -q "\"$2\"" "$DIR/data/.auto-update-state.json"
}
say "2. update to this version"; update "$NEW_IMAGE" updated; check new 000
docker exec gatecontrol sh -c 'stat -c "%a %U" /run/gatecontrol' | grep -qx '700 root'
say "3. update to one that cannot be opened"; update gc:broken rolled_back; check "after going back" 000
say "4. the version before on the same data, and this one again"; update gc:old updated; check old 200
update "$NEW_IMAGE" updated; check "new again" 000
say "5. another program has port 443 while it starts, longer than supervisord would try"
docker stop -t 20 gatecontrol >/dev/null
sudo python3 -c 'import socket, time
s = socket.socket(socket.AF_INET6); s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0); s.bind(("::", 443)); s.listen(); time.sleep(40)' &
sleep 2; docker start gatecontrol >/dev/null
for _ in $(seq 30); do docker logs --since 60s gatecontrol 2>&1 | grep -q 'port 443 is taken by another program' && break; sleep 1; done
docker logs --since 60s gatecontrol 2>&1 | grep -m1 'port 443 is taken by another program'
[ "$(docker inspect -f '{{.State.Health.Status}}' gatecontrol)" != healthy ] || { echo "healthy without a web server"; false; }
wait
for _ in $(seq 60); do [ "$(page)" = 200 ] && [ "$(docker inspect -f '{{.State.Health.Status}}' gatecontrol)" = healthy ] && break; sleep 1; done
check "port free again" 000
say "done"
