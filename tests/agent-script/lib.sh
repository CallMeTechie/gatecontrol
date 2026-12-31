# shellcheck shell=bash disable=SC2016,SC2034,SC2086  # texts for the shell in the container; variables of the callers; lists
# The common part of run.sh and ssh.sh: the certificate, the release, the stand-in (mock.js) and the computer (a container
# with systemd as PID 1). Called with <base image> <packages …>; `missing`: what must not be there at the start.
set -euo pipefail # after a pipe: grep >/dev/null, never grep -q (it closes the pipe early, a failure for pipefail)
base=$1; shift
packages="$*"
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
box="gc-agent-script-$$"
mock=''
script=agent.sh; [ -z "${GC_TEST_MIRROR:-}" ] || script=mirror.sh

finish() {
  rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "--- FAILED ($base, $packages) ---"
    tail -n 40 "$work/out" 2>/dev/null || true
    docker exec "$box" journalctl --no-pager -n 40 -u gatecontrol-agent -u gatecontrol-agent-ssh -u ssh -u sshd 2>/dev/null || true
    tail -n 20 "$work/mock.log" 2>/dev/null || true
  fi
  docker rm -f "$box" >/dev/null 2>&1 || true
  [ -z "$mock" ] || kill "$mock" 2>/dev/null || true
  [ -z "${GC_TEST_HUB_PORT:-}" ] || ${sudo:-} ip link delete gc-hub 2>/dev/null || true
  rm -rf "$work"
  exit "$rc"
}
trap finish EXIT

say() { printf '\n### %s\n' "$*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
in_box() { docker exec "$box" "$@"; }
sh_box() { docker exec "$box" sh -c "$1"; }

# ── the certificate, the release, the stand-in ──
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=gate.example.test' -addext 'subjectAltName=DNS:gate.example.test' \
  -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
version=$(sed -n "s/^version='\(.*\)'$/\1/p" "$root/src/services/remote/agentScript/agent.sh")
mkdir "$work/release" "$work/build"
for f in SHA256SUMS gatecontrol-agent_amd64.deb gatecontrol-agent_x86_64.rpm gatecontrol-agent_x86_64.pkg.tar.zst; do
  curl -fsSL --retry 3 -o "$work/release/$f" "https://github.com/CallMeTechie/gatecontrol-linux-agent/releases/download/v$version/$f"
done
port=$((20000 + RANDOM % 20000))
export NODE_ENV=test GC_BASE_URL="https://gate.example.test:$port"
node "$here/mock.js" "$work/key.pem" "$work/cert.pem" "$work/release" >"$work/mock.log" 2>&1 &
mock=$!
for _ in $(seq 50); do grep -q 'mock ready' "$work/mock.log" && break; sleep 0.2; done
grep -q 'mock ready' "$work/mock.log" || fail 'the stand-in does not start'
# what the stand-in knows so far → $work/facts
asked() { curl -fsS --noproxy '*' --cacert "$work/cert.pem" --resolve "gate.example.test:$port:127.0.0.1" -o "$work/facts" "$GC_BASE_URL/facts"; }

# ── the computer ──
say "$base with: $packages"
cp "$here/Dockerfile" "$here/prepare.sh" "$work/build/"
cat ${GC_TEST_EXTRA_CA:+"$GC_TEST_EXTRA_CA"} >"$work/build/extra-ca.crt" </dev/null
[ -s "$work/build/extra-ca.crt" ] || cp "$work/cert.pem" "$work/build/extra-ca.crt"
docker build -q ${GC_TEST_DOCKER_BUILD:-} --build-arg "BASE=$base" --build-arg "PACKAGES=$packages" -t "$box" "$work/build" >/dev/null

docker run -d --name "$box" --hostname appserver --privileged --cgroupns=private --tmpfs /run --tmpfs /run/lock --tmpfs /tmp \
  --add-host gate.example.test:host-gateway ${GC_TEST_DOCKER_RUN:-} "$box" >/dev/null
for _ in $(seq 60); do s=$(in_box systemctl is-system-running 2>/dev/null || true); case $s in running | degraded) break ;; esac; sleep 1; done
case $s in running | degraded) ;; *) fail "systemd is $s" ;; esac
docker cp -q "$work/cert.pem" "$box:/gate.crt"
sh_box 'if [ -d /usr/local/share/ca-certificates ]; then cp /gate.crt /usr/local/share/ca-certificates/gate.crt; update-ca-certificates;
  elif [ -d /etc/pki/ca-trust/source/anchors ]; then cp /gate.crt /etc/pki/ca-trust/source/anchors/; update-ca-trust;
  else cp /gate.crt /etc/ca-certificates/trust-source/anchors/; update-ca-trust; fi' >/dev/null 2>&1
if [ -n "${GC_TEST_NO_WG:-}" ]; then
  sh_box 'ip=$(readlink -f "$(command -v ip)"); mv "$ip" /ip.real; printf "%s\n" "#!/bin/sh" "case \"\$*\" in *\"type wireguard\"*) exit 0 ;; esac" "exec /ip.real \"\$@\"" >"$ip"; chmod 755 "$ip"'
fi
# (Arch brings nft with its base)
for p in ${missing-sshd tmux gatecontrol-agent}; do ! sh_box "PATH=/usr/sbin:/usr/bin command -v $p" >/dev/null || fail "$p is there already"; done
if sh_box 'command -v wget' >/dev/null; then load='wget -qO-'; else load='curl -fsSL'; fi

# paste <user> <script> <code> <arguments>: what a person does. The line goes to the shell through its standard input, as from
# a terminal, so that it is in no process list of its own. The output goes to $work/out, the status is the result.
paste() {
  local who=$1 file=$2 code=$3 rc; shift 3
  for _ in 1 2; do
    rc=0
    docker exec -i -u "$who" -e LANG=de_DE.UTF-8 "$box" sh >"$work/out" 2>&1 <<<"$load $GC_BASE_URL/$file | $(line_of "$code" "$*")" || rc=$?
    # (GateControl gives the script to one address 30 times a minute)
    if ! grep -q 'zu viele Abrufe' "$work/out"; then
      grep -qE '^(==>|Abgebrochen)' "$work/out" || { cat "$work/out"; fail 'the script did not arrive'; }
      return "$rc"
    fi
    [ "$rc" -ne 0 ] || fail 'fetched too often, and it ended well'
    echo '(fetched too often, once more in a minute)'; sleep 61
  done
  fail 'the script does not arrive'
}
if [ -n "${GC_TEST_OLD_LINE:-}" ]; then line_of() { echo "sh -s -- $1 $2"; }; else line_of() { echo "GC_CODE=$1 sh -s -- $2"; }; fi
expect() { grep -q -- "$1" "$work/out" || { cat "$work/out"; fail "missing: $1"; }; }
absent() { in_box test ! -e /usr/bin/gatecontrol-agent || fail 'the agent was installed'; in_box test ! -e /etc/ssh/sshd_config.d/01-gatecontrol.conf || fail 'something was changed'; }
keys_of() { sh_box "cat ~$1/.ssh/authorized_keys 2>/dev/null || true"; }
code_left() { asked; ! grep -qx "used $1" "$work/facts"; }
