#!/bin/bash
# The whole container and update.sh, on a machine with Docker and WireGuard (CI: .github/workflows/security.yml). $1 = the image of this
# version, $2 = the commit of a version from before. GateControl runs in the network of a container made for that (gcnet), which is to it what
# the network of the host is at people's homes. That of the machine is not touched: others work there, and may have port 443 (on some
# runners GitHub's own proxy has it).
#   1. an installation of the version before, with the .env of its template
#   2. update.sh → this version: healthy, pages come, the administration of Caddy is not reachable on the host
#   3. update.sh → a version whose app Caddy does not reach: update.sh goes back, pages come again
#   4. update.sh → the version before on the same data, and this one again
#   5. port 443 is taken while it starts: it says so, and comes by itself once the port is free
set -euo pipefail
NEW_IMAGE="$1"; OLD_COMMIT="$2"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DIR="$(mktemp -d)"; REPO=localhost:5000/callmetechie/gatecontrol
IN() { sudo nsenter -n -t "$(docker inspect -f '{{.State.Pid}}' gcnet)" "$@"; } # in the network of GateControl
ports() { IN ss -atnpH '( sport = :80 or sport = :443 or sport = :2019 or sport = :3000 )' || true; }
failed() {
  echo "── who has the ports"; ports; echo "── all that listens"; IN ss -ltnp || true
  echo "── processes of the container"; docker top gatecontrol -eo pid,ppid,user,lstart,args 2>&1 | cut -c1-200 || true
  echo "── first time a port was taken"; docker logs -t gatecontrol 2>&1 | grep -m 3 'address already in use' | cut -c1-300 || true
  echo "── log of the container"; docker logs --tail 60 gatecontrol 2>&1 | cut -c1-300 || true
  echo "── update.sh"; tail -40 "$DIR/update.log" 2>/dev/null || true
}
trap failed ERR
say() { echo "── $*"; }

docker run -d --name registry -p 127.0.0.1:5000:5000 registry:2 >/dev/null
sudo modprobe wireguard || true
docker run -d --name gcnet --init --sysctl net.ipv4.ip_forward=1 --entrypoint sleep "$NEW_IMAGE" infinity >/dev/null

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
    network_mode: container:gcnet
    cap_add: [NET_ADMIN]
    volumes: ["./data:/data"]
    env_file: [.env]
    restart: unless-stopped
EOF
offer gc:old
(cd "$DIR" && docker compose up -d --wait --wait-timeout 150)
page() { IN curl -sk --max-time 15 --resolve gate.internal:443:127.0.0.1 -o /dev/null -w '%{http_code}' https://gate.internal/login; }
admin() { IN curl -s --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:2019/config/ || true; }
check() { # $1=what  $2=the administration on the host: 200 | 000
  for _ in $(seq 20); do [ "$(page)" = 200 ] && break; sleep 1; done
  [ "$(page)" = 200 ] || { echo "$1: no sign-in page"; false; }
  [ "$(admin)" = "$2" ] || { echo "$1: administration of Caddy on the host: $(admin), expected $2"; false; }
  [ "$(docker inspect -f '{{.State.Health.Status}}' gatecontrol)" = healthy ] || { echo "$1: not healthy"; false; }
  IN curl -sf --max-time 5 http://127.0.0.1:3000/health | grep -q '"caddy":true'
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
# only GateControl itself reaches guacd (src/services/localServices.js; the rules themselves: local-services.sh)
guarded() { IN iptables -S 2>/dev/null | grep -c 'GC_LOCAL' || true; }
[ "$(guarded)" -ge 4 ] || { echo "no rules for the local services"; IN iptables -S; docker logs gatecontrol 2>&1 | grep -a 'local services' | head -3; false; }
docker kill -s KILL gatecontrol >/dev/null; [ "$(guarded)" -ge 4 ]; docker start gatecontrol >/dev/null
for _ in $(seq 60); do [ "$(docker inspect -f '{{.State.Health.Status}}' gatecontrol)" = healthy ] && break; sleep 1; done
check "after it was killed" 000; [ "$(IN iptables -S OUTPUT | grep -c 'GC_LOCAL')" = 1 ]
say "3. update to one that cannot be opened"; update gc:broken rolled_back; check "after going back" 000
say "4. the version before on the same data, and this one again"; update gc:old updated; check old 200; [ "$(guarded)" = 0 ] || { echo "rules left for the version before"; false; }
update "$NEW_IMAGE" updated; check "new again" 000
say "5. another program has port 443 while it starts, longer than supervisord would try"
docker stop -t 20 gatecontrol >/dev/null
IN python3 -c 'import socket, time
s = socket.socket(socket.AF_INET6); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1) # connections of before may still be in TIME-WAIT
s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0); s.bind(("::", 443)); s.listen(); time.sleep(75)' &
sleep 2
IN ss -ltnpH 'sport = :443' | grep python || { echo "the other program did not get port 443"; false; }
docker start gatecontrol >/dev/null
# how often the log says it; read to its end: a grep that stops early ends `docker logs` with an error
says() { docker logs --since 120s gatecontrol 2>&1 | grep -c "$1" || true; }
for _ in $(seq 30); do [ "$(says 'port 443 is taken by another program')" -gt 0 ] && break; sleep 1; done
echo "the log says it: $(says 'port 443 is taken by another program')"
[ "$(says "sudo ss -ltnp 'sport = :443'")" -gt 0 ] || { echo "the log does not say that port 443 is taken, or not how to look"; false; }
[ "$(docker inspect -f '{{.State.Health.Status}}' gatecontrol)" != healthy ] || { echo "healthy without a web server"; false; }
[ "$(page)" != 200 ] || { echo "a page, although another program has port 443"; false; }
sleep 15 # longer than supervisord tried before
IN ss -ltnpH 'sport = :443' | grep python >/dev/null || { echo "the other program is gone too early"; false; }
[ "$(docker inspect -f '{{.State.Health.Status}} {{.RestartCount}}' gatecontrol)" != "healthy 0" ] || { echo "healthy without a web server"; false; }
tries="$(says 'Caddy ended right after its start')"; echo "tries so far: $tries"
[ "$tries" -ge 4 ] || { echo "it did not go on trying"; false; }
wait; freed=$SECONDS
# up to 30 s until the next try, and up to 30 s more until Docker looks at the health again
for _ in $(seq 120); do [ "$(page)" = 200 ] && [ "$(docker inspect -f '{{.State.Health.Status}}' gatecontrol)" = healthy ] && break; sleep 1; done
check "port free again" 000
echo "came by itself after $((SECONDS - freed)) s"
say "done"
