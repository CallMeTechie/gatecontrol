#!/usr/bin/env bash
# GateControl Gateway self-update. Triggered by the pending-update flag.
# Pulls + recreates the gateway container detached, health-gates, and on
# failure rolls back to the previously-running image (digest-pinned override,
# because compose pins :latest). Records the result in /state/last-pull,
# echoing the request_id so the server can match it skew-proof. After a good
# update the containers with an image of their own — office (:office,
# docs/print.md) and umwandeln (:umwandeln, docs/transcode.md) — are renewed
# as well, each only if it is in the compose file and in use on this host.
# The radio sensor wlanwache (docs/wlanguard.md) runs the gateway image like
# edge: if its container exists here it follows the update and the rollback.
# If the update fails, the reason and the last output of the failed container go to /state/update-report
# before the rollback; the gateway sends them to GateControl (src/update/, docs/auto-update.md).
# Raspberry-Pi-Image: after a good update gatecontrol-host-update.service is started
# (it runs once this script has finished) and renews the host parts — systemd units,
# scripts, this update.sh, the compose file — from the new image (docs/deployment/raspberry-pi.md).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]:-$0}")")" && pwd)"
COMPOSE_DIR="${GC_GW_COMPOSE_DIR:-$SCRIPT_DIR}"
STATE_DIR="${GATEWAY_STATE_DIR:-/state}"
SERVICE="${GC_GW_SERVICE:-gateway}"
HEALTH_CEILING="${GC_GW_HEALTH_CEILING:-300}"
LOG="${GC_GW_UPDATE_LOG:-$STATE_DIR/update.log}"
LOCK="$COMPOSE_DIR/.update.lock"
FLAG="$STATE_DIR/pending-update"
LASTPULL="$STATE_DIR/last-pull"
OVERRIDE="$COMPOSE_DIR/docker-compose.rollback.yml"
REPORT="$STATE_DIR/update-report"

OFFICE_SERVICE="${GC_GW_OFFICE_SERVICE:-office}"
UMW_SERVICE="${GC_GW_UMW_SERVICE:-umwandeln}"
WLAN_SERVICE="${GC_GW_WLAN_SERVICE:-wlanwache}"

log() { echo "[$(date -Iseconds)] $*" >>"$LOG"; }
dc() { docker compose -f "$COMPOSE_DIR/docker-compose.yml" "$@"; }
# Dienste mit eigenem Image (office, umwandeln): in docker-compose.example.yml stehen sie in einem
# Profil mit ihrem Namen – mit dem Profil sieht compose sie in jeder Fassung der Datei (ohne Profil:
# Datei aus GateControl, Pi-Image).
dcp() { local profile="$1"; shift; docker compose --profile "$profile" -f "$COMPOSE_DIR/docker-compose.yml" "$@"; }

# Eigenes Image eines Dienstes mit erneuern (ghcr.io/…:office „Office-Dateien drucken“,
# ghcr.io/…:umwandeln „Videos umwandeln“): nur wenn der Dienst in der Compose-Datei steht UND sein
# Container auf diesem Host angelegt ist (sonst lüde jedes Update einige hundert MB für eine
# Funktion, die hier niemand eingeschaltet hat). Läuft nach last-pull – das Ergebnis des
# Gateway-Updates wartet nicht auf den Download. Fehler hier ändern es nicht.
# Ein laufender Dienst umwandeln wird dabei neu angelegt: ein Auftrag mitten im Umwandeln beginnt
# danach von vorn (die Zwischendatei räumt der Wächter weg, das Original bleibt unberührt).
update_side() {
  local svc="$1" services cid old_img new_img running
  services="$(dcp "$svc" config --services 2>/dev/null || true)"
  grep -qx "$svc" <<<"$services" || return 0
  cid="$(dcp "$svc" ps -a -q "$svc" 2>/dev/null | head -1)"
  [ -n "$cid" ] || { log "$svc: in compose, no container on this host — image left alone"; return 0; }
  old_img="$(docker inspect --format '{{.Image}}' "$cid" 2>/dev/null || true)"
  running="$(docker inspect --format '{{.State.Running}}' "$cid" 2>/dev/null || echo false)"
  log "$svc: renewing image (container=$cid running=$running)"
  if ! dcp "$svc" pull "$svc" >>"$LOG" 2>&1; then log "$svc: pull failed — keeping the current image"; return 0; fi
  # nur ein laufender Dienst wird neu angelegt; ein gestoppter nimmt das neue Image beim nächsten Start
  if [ "$running" = true ]; then
    dcp "$svc" up -d --no-deps "$svc" >>"$LOG" 2>&1 || { log "$svc: recreate failed"; return 0; }
    cid="$(dcp "$svc" ps -a -q "$svc" 2>/dev/null | head -1)"
    new_img="$(docker inspect --format '{{.Image}}' "$cid" 2>/dev/null || true)"
    # das alte Image freigeben – ohne -f: bleibt, solange es noch jemand benutzt
    if [ -n "$old_img" ] && [ -n "$new_img" ] && [ "$old_img" != "$new_img" ]; then
      docker image rm "$old_img" >>"$LOG" 2>&1 || log "$svc: old image kept (still in use)"
    fi
  fi
  log "$svc: done"
}
# has_service <Dienst> [docker-compose-Aufruf]: steht der Dienst in der Compose-Datei? Erst alles lesen, dann
# suchen: `… | grep -q` beendet compose mit SIGPIPE, und mit pipefail hieße das ab und zu „nein“.
has_service() {
  local svc="$1" services; shift
  services="$("$@" config --services 2>/dev/null || true)"
  grep -qx "$svc" <<<"$services"
}
running_cid() { dc ps -q "$SERVICE" 2>/dev/null | head -1; }
# auch ein beendeter oder ständig neu startender Container (nur für die Ursache)
any_cid() { local c; c="$(dc ps -a -q "$SERVICE" 2>/dev/null | head -1 || true)"; [ -n "$c" ] || c="$(running_cid || true)"; echo "$c"; }
image_of() { docker inspect --format '{{.Image}}' "$1" 2>/dev/null || true; }

# Schlüssel, Tokens und Kennwörter aus dem Bericht entfernen (das Gateway schwärzt vor dem Senden
# noch einmal, dort auch Adressen und die Werte der eigenen gateway.env)
redact() {
  sed -E \
    -e 's/sha256:([0-9a-f]{12})[0-9a-f]{52}/sha256:\1/g' \
    -e 's/gc_gw_[A-Za-z0-9]+/***/g' \
    -e 's#[A-Za-z0-9+/]{42,43}=#***#g' \
    -e 's/[0-9a-fA-F]{32,}/***/g' \
    -e 's/eyJ[A-Za-z0-9_-]{8,}[A-Za-z0-9_.-]*/***/g' \
    -e 's/([Bb]earer|[Bb]asic) +[A-Za-z0-9._~+\/=-]+/\1 ***/g' \
    -e 's#(://)[^/@ ]+@#\1***@#g' \
    -e 's/((pass(word|wd|phrase)?|secret|token|api_?key|private_?key|preshared_?key|psk|credentials?)[A-Za-z0-9_]*\\?["'"'"']? *[=:] *\\?["'"'"']?)[^ "'"'"',;}\\]+/\1***/gI'
}
section() { printf '\n== %s\n' "$1"; }

# write_report <Phase> <Grund>: alles, was nach dem Rollback weg wäre. Höchstens 48 KB.
write_report() {
  local phase="$1" reason="$2" cid st="" tmp="$REPORT.tmp"
  cid="$(any_cid)"
  if [ -n "$cid" ]; then
    st="$(docker inspect --format 'status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} restarts={{.RestartCount}} error={{.State.Error}}' "$cid" 2>/dev/null || true)"
  fi
  {
    echo "request_id=$REQUEST_ID"
    echo "target_version=$TARGET_VERSION"
    echo "phase=$phase"
    echo "reason=$reason"
    echo "exit_code=${EXIT_CODE:-}"
    echo "oom=$OOM"
    echo "restarts=$RESTARTS"
    echo "started_at=$STARTED_AT"
    echo "failed_at=$(date +%s)"
    echo "---"
    section "Container"
    echo "${st:-kein Container}"
    if [ "$phase" != pull ] && [ -n "$cid" ]; then
      section "Protokoll des neuen Containers"
      docker logs --tail 80 "$cid" 2>&1 | cut -c1-2000 | tail -c 24000
      section "Healthcheck"
      docker inspect --format '{{if .State.Health}}{{range .State.Health.Log}}{{.ExitCode}} {{.Output}}{{println}}{{end}}{{end}}' "$cid" 2>/dev/null | tail -c 2000
    fi
    section "update.sh"
    # nur dieser Lauf, ohne die Fortschrittszeilen des Downloads
    tail -n +"$((LOG_START + 1))" "$LOG" | grep -vE ' (Extracting|Downloading|Waiting|Verifying Checksum|Download complete|Pull complete|Pulling fs layer)' | tail -c 6000
    section "Host"
    df -h "$STATE_DIR" 2>&1 | tail -n 1
    grep -E '^(MemTotal|MemAvailable|SwapFree):' /proc/meminfo 2>/dev/null
    echo "load $(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)"
    echo "kernel $(uname -rm), docker $(docker version --format '{{.Server.Version}}' 2>/dev/null)"
    if command -v journalctl >/dev/null 2>&1; then
      journalctl -k --since "@$STARTED_AT" --no-pager -q 2>/dev/null | grep -iE 'out of memory|oom-kill|under-?voltage|i/o error|no space' | tail -n 10
    fi
  } 2>/dev/null | redact | head -c 48000 >"$tmp" || true
  chmod 600 "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$REPORT" 2>/dev/null || true
  log "report: phase=$phase reason=$reason exit=${EXIT_CODE:-} oom=$OOM restarts=$RESTARTS"
}
# Resolve a container's image RepoDigest (repo@sha256:…). RepoDigests lives on the IMAGE,
# not the container, so resolve the container's image id first, then inspect the image.
repo_digest() {
  img=$(docker inspect --format '{{.Image}}' "$1" 2>/dev/null) || return 0
  [ -n "$img" ] || return 0
  docker inspect --format '{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}}' "$img" 2>/dev/null || true
}

[ -f "$COMPOSE_DIR/docker-compose.yml" ] || { echo "no docker-compose.yml in $COMPOSE_DIR" >&2; exit 2; }

exec 9>"$LOCK"
if ! flock -n 9; then log "another update running, exit"; exit 0; fi

# Nothing to do unless a flag is present. DSM polls this script on a timer, so
# without this guard every poll would pull+recreate the container.
if [ ! -f "$FLAG" ]; then exit 0; fi
REQUEST_ID="$(grep -o '"request_id":"[^"]*"' "$FLAG" | head -1 | cut -d'"' -f4 || true)"
TARGET_VERSION="$(grep -oE '"target_version":"[0-9A-Za-z.+-]{1,32}"' "$FLAG" | head -1 | cut -d'"' -f4 || true)"
rm -f "$FLAG"   # consume-on-lock: a later trigger writes a fresh flag
rm -f "$REPORT"
touch "$LOG"
# das Protokoll wächst sonst mit jedem Download um Tausende Zeilen
if [ "$(stat -c %s "$LOG" 2>/dev/null || echo 0)" -gt 1048576 ]; then
  tail -c 262144 "$LOG" >"$LOG.tmp" && mv -f "$LOG.tmp" "$LOG"
fi
STARTED_AT="$(date +%s)"
LOG_START="$(wc -l <"$LOG")"
EXIT_CODE=""; OOM=false; RESTARTS=0
# systemd beendet das Skript nach TimeoutStartSec (20 Min.) mit SIGTERM – auch die laufenden docker-Aufrufe.
# Dann nicht mitten im Update stehen bleiben, sondern Grund festhalten und zurückrollen.
INTERRUPTED=false
trap 'INTERRUPTED=true' TERM
log "update start request_id=${REQUEST_ID:-none}"

CID="$(running_cid)"
OLD_DIGEST=""
[ -n "$CID" ] && OLD_DIGEST="$(repo_digest "$CID")"
log "container=$CID old_digest=${OLD_DIGEST:-none}"

# Edge-Container im Stack? (gleiches Image, wird nach dem Gateway mitgezogen)
EDGE=""
if has_service "${GC_GW_EDGE_SERVICE:-edge}" dc; then EDGE="${GC_GW_EDGE_SERVICE:-edge}"; fi

# Funk-Sensor wlanwache (gleiches Image, docs/wlanguard.md; im Beispiel im Profil wlanwache): nur wenn
# sein Container auf diesem Host angelegt ist (Pi mit USB-WLAN-Stick)
WLAN=""
if has_service "$WLAN_SERVICE" dcp "$WLAN_SERVICE" \
  && [ -n "$(dcp "$WLAN_SERVICE" ps -a -q "$WLAN_SERVICE" 2>/dev/null | head -1)" ]; then
  WLAN="$WLAN_SERVICE"
fi

OLD_IMAGE=""
[ -n "$CID" ] && OLD_IMAGE="$(image_of "$CID")"
# das laufende Image unter eigenem Namen festhalten: für den Rollback, wenn die Registry nicht erreichbar ist
KEEP_TAG="gatecontrol-gateway:rollback"
[ -n "$OLD_IMAGE" ] && { docker tag "$OLD_IMAGE" "$KEEP_TAG" >>"$LOG" 2>&1 || log "old image not tagged"; }
pull_ok=true
dc pull "$SERVICE" >>"$LOG" 2>&1 || { log "pull reported error (continuing)"; pull_ok=false; }
# Guard against set -e: if recreate fails we must still reach the rollback +
# last-pull steps below (don't let a non-zero exit abort the script).
up_ok=true
ok=false
rolled_back=false
phase=""; reason=""
if [ "$INTERRUPTED" = true ]; then
  up_ok=false; phase=pull; reason=interrupted
else
  dc up -d --force-recreate "$SERVICE" >>"$LOG" 2>&1 || { log "compose up failed"; up_ok=false; phase=up; reason=up_failed; }
fi

deadline=$(( $(date +%s) + HEALTH_CEILING ))
while [ "$up_ok" = true ] && [ "$INTERRUPTED" = false ] && [ "$(date +%s)" -lt "$deadline" ]; do
  NCID="$(any_cid)"
  if [ -n "$NCID" ]; then
    # Docker meldet zwischen zwei Neustarts „unhealthy“ – Absturz und „wird nicht gesund“ unterscheiden
    read -r c_status c_exit c_oom c_restarts <<<"$(docker inspect --format '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}} {{.RestartCount}}' "$NCID" 2>/dev/null || true)" || true
    [[ "${c_restarts:-}" =~ ^[0-9]+$ ]] && RESTARTS="$c_restarts"
    [ "${c_oom:-}" = true ] && OOM=true
    if [[ "${c_exit:-}" =~ ^[0-9]+$ ]] && [ "$c_exit" != 0 ]; then EXIT_CODE="$c_exit"; fi
    hs="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$NCID" 2>/dev/null || echo starting)"
    case "$hs" in
      healthy|none) ok=true; break ;;
      unhealthy)
        phase=health
        case "${c_status:-running}" in
          running) if [ "$RESTARTS" -gt 0 ]; then reason=start_crash; else reason=unhealthy; fi ;;
          *) reason=start_crash ;;
        esac
        break ;;
      *) if [ "$RESTARTS" -ge 5 ]; then phase=health; reason=start_crash; break; fi ;;  # starting → keep waiting through start-period
    esac
  fi
  sleep 5 || true
done
if [ "$ok" != true ] && [ -z "$reason" ]; then
  phase=health
  if [ "$INTERRUPTED" = true ]; then reason=interrupted; elif [ "$RESTARTS" -gt 0 ]; then reason=start_crash; else reason=health_timeout; fi
fi
if [ "$OOM" = true ]; then reason=out_of_memory; fi
log "health ok=$ok"
# Download gescheitert und es läuft weiter das alte Image: nicht als gelungen melden (kein Rollback nötig)
pull_failed=false
if [ "$ok" = true ] && [ "$pull_ok" = false ] && [ -n "$OLD_IMAGE" ] && [ "$(image_of "$(any_cid)")" = "$OLD_IMAGE" ]; then
  pull_failed=true; phase=pull; reason=pull_failed
fi
if [ "$ok" != true ] || [ "$pull_failed" = true ]; then
  if tail -n +"$((LOG_START + 1))" "$LOG" | grep -i 'no space left on device' >/dev/null; then reason=no_space; fi
  write_report "$phase" "$reason" || true
fi

if [ "$ok" != true ]; then
  if [ "$phase" = pull ] && [ "$(image_of "$(any_cid)")" = "$OLD_IMAGE" ]; then
    log "container untouched, nothing to roll back"
  elif [ -n "$OLD_DIGEST" ]; then
    # roll_back <Image>: Edge-Container und Funk-Sensor wlanwache nutzen dasselbe Image → derselbe Stand
    roll_back() {
      local svc
      log "rolling back to $1"
      echo "services:" >"$OVERRIDE"
      for svc in "$SERVICE" $EDGE $WLAN; do printf '  %s:\n    image: %s\n' "$svc" "$1" >>"$OVERRIDE"; done
      docker compose ${WLAN:+--profile "$WLAN"} -f "$COMPOSE_DIR/docker-compose.yml" -f "$OVERRIDE" up -d --force-recreate "$SERVICE" $EDGE $WLAN >>"$LOG" 2>&1
    }
    if roll_back "$OLD_DIGEST"; then rolled_back=true
    elif log "rollback up failed, using the local image" && roll_back "$KEEP_TAG"; then rolled_back=true
    else log "rollback up failed"; fi
  else
    log "no old digest captured — cannot roll back (locally-built image?)"
  fi
else
  rm -f "$OVERRIDE"   # clear any stale rollback pin after a good update
  # Edge-Container (gleiches Image, docs/edge.md) auf das neue Image heben
  if [ -n "$EDGE" ]; then
    dc up -d --no-deps "$EDGE" >>"$LOG" 2>&1 || log "edge recreate failed"
  fi
  # Funk-Sensor wlanwache (gleiches Image) ebenso
  if [ -n "$WLAN" ]; then
    dcp "$WLAN" up -d --no-deps "$WLAN" >>"$LOG" 2>&1 || log "$WLAN recreate failed"
  fi
fi

if [ -f "$REPORT" ]; then
  sed -i "0,/^---\$/s//rolled_back=$rolled_back\n---/" "$REPORT" 2>/dev/null || true
fi
[ "$pull_failed" = true ] && ok=false

RUN_DIGEST="$(repo_digest "$(running_cid)")"
PULLED_AT=$(( $(date +%s) * 1000 ))
printf '{"request_id":"%s","pulled_at":%s,"image_digest":"%s","ok":%s}\n' \
  "$REQUEST_ID" "$PULLED_AT" "$RUN_DIGEST" "$ok" >"$LASTPULL"
log "wrote last-pull ok=$ok digest=${RUN_DIGEST:-none}"

# erst jetzt, nach einem gelungenen Update: die Images der Dienste office und umwandeln nachziehen
# (nach einem Rollback nicht)
if [ "$ok" = true ]; then
  update_side "$OFFICE_SERVICE" || log "$OFFICE_SERVICE: update step failed"
  update_side "$UMW_SERVICE" || log "$UMW_SERVICE: update step failed"
fi

# Raspberry-Pi-Image: Host-Teile aus dem neuen Image nachziehen. Eigener Dienst, der erst nach diesem
# Skript läuft (After=gatecontrol-gateway-update.service) und das Bundle selbst aus dem Image liest;
# ohne gatecontrol-host-update (Synology, Linux, Pi ohne Nachrüstung) passiert hier nichts.
HOST_UPDATER="${GC_GW_HOST_UPDATER:-/usr/local/sbin/gatecontrol-host-update}"
if [ "$ok" = true ] && [ -x "$HOST_UPDATER" ] && command -v systemctl >/dev/null 2>&1; then
  if systemctl start --no-block "${GC_GW_HOST_UPDATE_UNIT:-gatecontrol-host-update.service}" >>"$LOG" 2>&1; then
    log "host parts: gatecontrol-host-update queued"
  else
    log "host parts: could not start gatecontrol-host-update"
  fi
fi
