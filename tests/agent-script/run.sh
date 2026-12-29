#!/usr/bin/env bash
# agent.sh in a real, freshly installed system (a container with systemd as PID 1) against a stand-in for GateControl:
#
#   tests/agent-script/run.sh <base image> <packages …>      e.g.  tests/agent-script/run.sh debian:12 wget
#
# The computer has one of wget and curl, sudo or not, and no openssh-server, nftables or tmux. Needs docker, node with
# the repository's node_modules, openssl and a kernel with WireGuard. The packages of the agent are the published ones.
#
#   GC_TEST_EXTRA_CA   another CA for the containers (a proxy); GC_TEST_DOCKER_BUILD / GC_TEST_DOCKER_RUN more arguments
#   GC_TEST_MIRROR=1   fetch the release from the stand-in in the good cases too (no GitHub inside the container)
#   GC_TEST_NO_WG=1    a kernel without WireGuard: `ip link add type wireguard` is faked, the interface not checked
# shellcheck disable=SC2016,SC2086  # texts for the shell in the container; lists of arguments
set -euo pipefail # after a pipe: grep >/dev/null, never grep -q (it closes the pipe early, a failure for pipefail)
base=$1; shift
packages="$*"
here=$(cd "$(dirname "$0")" && pwd)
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
# what the stand-in was asked so far → $work/requests
asked() { curl -fsS --noproxy '*' --cacert "$work/cert.pem" --resolve "gate.example.test:$port:127.0.0.1" -o "$work/requests" "$GC_BASE_URL/requests"; }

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
for p in sshd tmux gatecontrol-agent; do ! sh_box "PATH=/usr/sbin:/usr/bin command -v $p" >/dev/null || fail "$p is there already"; done
if sh_box 'command -v wget' >/dev/null; then load='wget -qO-'; else load='curl -fsSL'; fi

# paste <user> <script> <arguments>: what a person does. The output goes to $work/out, the status is the result.
paste() {
  local who=$1 file=$2; shift 2
  docker exec -u "$who" -e LANG=de_DE.UTF-8 "$box" sh -c "$load $GC_BASE_URL/$file | sh -s -- $*" >"$work/out" 2>&1
}
expect() { grep -q -- "$1" "$work/out" || { cat "$work/out"; fail "missing: $1"; }; }
absent() { in_box test ! -e /usr/bin/gatecontrol-agent || fail 'the agent was installed'; in_box test ! -e /etc/ssh/sshd_config.d/01-gatecontrol.conf || fail 'something was changed'; }
keys_of() { sh_box "cat ~$1/.ssh/authorized_keys 2>/dev/null || true"; }
code_left() { asked; ! grep -q "\"code\":\"$1\"" "$work/requests"; }
route=$(in_box ip route show default)

say 'a download that breaks off'
for n in 3000 9000 15000; do
  ! sh_box "$load $GC_BASE_URL/$script | head -c $n | sh -s -- 1111-1111-1111-1111" >"$work/out" 2>&1 || fail "cut at $n succeeded"
  absent
done

say 'an exchanged SHA256SUMS and an exchanged package'
for v in bad-sums.sh bad-package.sh; do
  ! paste root "$v" 1111-1111-1111-1111 || fail "$v succeeded"
  expect 'Die Prüfsumme stimmt nicht'
  absent
done

say 'systems it does not support: nothing is changed, the code stays good'
sh_box 'cp --remove-destination "$(readlink -f /etc/os-release)" /etc/os-release'
sh_box 'cp /etc/os-release /os-release.real'
for os in 'debian 11 zu.alt' 'ubuntu 20.04 zu.alt' 'alpine 3.21 nicht.unterstützt'; do
  set -- $os
  sh_box "printf 'ID=$1\nVERSION_ID=\"$2\"\n' >/etc/os-release"
  ! paste root "$script" 1111-1111-1111-1111 || fail "$1 $2 succeeded"
  expect "$3"; absent
done
sh_box 'cp /os-release.real /etc/os-release'
sh_box 'mv "$(readlink -f "$(command -v uname)")" /uname.real; printf "%s\n" "#!/bin/sh" "echo mips" >/usr/bin/uname; chmod 755 /usr/bin/uname; [ ! -e /usr/bin/dpkg ] || { mv /usr/bin/dpkg /dpkg.real; cp /usr/bin/uname /usr/bin/dpkg; }'
! paste root "$script" 1111-1111-1111-1111 || fail 'mips succeeded'
expect 'kein Paket'; absent
sh_box 'mv /uname.real /usr/bin/uname; [ ! -e /dpkg.real ] || mv /dpkg.real /usr/bin/dpkg'
sh_box 'ip=$(readlink -f "$(command -v ip)"); cp "$ip" /ip.saved; mv "$ip" "$ip.gc"; printf "%s\n" "#!/bin/sh" "case \"\$*\" in *wireguard*) exit 2 ;; esac" "exec $ip.gc \"\$@\"" >"$ip"; chmod 755 "$ip"'
! paste root "$script" 1111-1111-1111-1111 || fail 'without WireGuard succeeded'
expect 'kein WireGuard'; absent
sh_box 'ip=$(readlink -f "$(command -v ip)"); mv "$ip.gc" "$ip"'
! docker run --rm -e LANG=de_DE.UTF-8 --add-host gate.example.test:host-gateway -v "$work/cert.pem:/gate.crt:ro" -v "$root/src/services/remote/agentScript/agent.sh:/agent.sh:ro" "$box" \
  sh /agent.sh 1111-1111-1111-1111 >"$work/out" 2>&1 || fail 'without systemd succeeded'
expect 'kein systemd'
! paste root "$script" 1111-1111-1111-1111 --user niemand2 || fail 'an unknown account succeeded'
expect 'gibt es hier nicht'; absent
code_left 1111-1111-1111-1111 || fail 'the code was used'

say 'a wrong or expired code'
! paste root "$script" 9999-9999-9999-9999 || fail 'a wrong code succeeded'
cat "$work/out"
expect 'invalid_or_expired'; expect 'neuen Code'; expect 'jetzt an, nur mit Schlüssel'
in_box test ! -e /var/lib/gatecontrol-agent/token || fail 'enrolled with a wrong code'
! sh_box 'id gcwartung' >/dev/null 2>&1 || fail 'an account without a sign-in'

say 'the good case'
paste root "$script" "1111-1111-1111-1111 --name 'Kims Büro' --open" || fail 'the set-up failed'
cat "$work/out"
expect 'Fertig'
in_box systemctl is-active --quiet gatecontrol-agent.service || fail 'the service does not run'
for p in sshd nft tmux; do sh_box "PATH=/usr/sbin:/usr/bin command -v $p" >/dev/null || fail "$p is missing"; done
in_box id gcwartung >/dev/null || fail 'no account'
! sh_box 'id -nG gcwartung' | grep -wE 'sudo|wheel|root' >/dev/null || fail 'the account has administrator rights'
[ "$(sh_box 'getent shadow gcwartung' | cut -d: -f2)" = '*' ] || fail 'the account has a password'
keys_of gcwartung | grep '^from="10.8.0.1".* ssh-ed25519 .*gatecontrol-agent:100001$' >/dev/null || fail 'no key line'
[ -z "$(keys_of root)" ] || fail 'a key for root'
sh_box 'mkdir -p /run/sshd; PATH=/usr/sbin:/usr/bin sshd -T' | grep -x 'passwordauthentication no' >/dev/null || fail 'SSH takes passwords'
[ "$(in_box ip route show default)" = "$route" ] || fail 'the default route changed'
[ -n "${GC_TEST_NO_WG:-}" ] || in_box ip -4 addr show wg-gc | grep '10.8.0.41' >/dev/null || fail 'no tunnel interface'
asked
grep -qx 'device 100001 open' "$work/requests" || fail 'not open for permitted people'
grep -q 'Kims Büro' "$work/requests" || fail 'the name got lost'
! grep '"url":"[^"]*1111' "$work/requests" || fail 'the code is in an address'
in_box gatecontrol-agent status | grep 'gcwartung' >/dev/null || fail 'status without SSH'
[ -z "$(sh_box 'ls -d /tmp/tmp.* 2>/dev/null || true')" ] || fail 'temporary files are left'

say 'the same line once more'
paste root "$script" 1111-1111-1111-1111 || fail 'the second run failed'
expect 'ist schon angemeldet'; expect 'Fertig'
[ "$(keys_of gcwartung | grep -c gatecontrol-agent)" = 1 ] || fail 'the key line is there twice'

if sh_box 'command -v sudo' >/dev/null; then
  say 'not root, sudo is there but not allowed'
  sh_box 'id gast >/dev/null 2>&1 || useradd --create-home gast'
  ! paste gast "$script" 2222-2222-2222-2222 --user kim || fail 'without the right to sudo succeeded'
  expect 'darf hier kein sudo'
  code_left 2222-2222-2222-2222 || fail 'the code was used'
  say 'a new code, an existing account, without being root (sudo)'
  paste kim "$script" 2222-2222-2222-2222 --user kim || fail 'the run through sudo failed'
  expect 'hat Administratorrechte'
else
  say 'not root and no sudo'
  ! paste kim "$script" 2222-2222-2222-2222 --user kim || fail 'without root succeeded'
  expect 'su -'
  code_left 2222-2222-2222-2222 || fail 'the code was used'
  say 'a new code, an existing account'
  paste root "$script" 2222-2222-2222-2222 --user kim || fail 'the run with a new code failed'
fi
expect 'Fertig'
keys_of kim | grep 'gatecontrol-agent:100002$' >/dev/null || fail 'no key line for kim'
! keys_of gcwartung | grep gatecontrol-agent >/dev/null || fail 'the key stayed at gcwartung'
! sh_box 'journalctl --no-pager 2>/dev/null; cat /var/log/auth.log 2>/dev/null' | grep '2222-2222' >/dev/null || fail 'the code is in a log of the computer'

asked
grep -qx 'device 100002 code' "$work/requests" || fail 'open after a sign-in without --open'

say 'connected to another GateControl'
sh_box "sed -i 's#\"server\": .*#\"server\": \"https://other.example.test\",#' /etc/gatecontrol-agent/agent.json"
! paste root "$script" 3333-3333-3333-3333 || fail 'took over from another server'
expect 'other.example.test'
code_left 3333-3333-3333-3333 || fail 'the code was used'

say "ok: $base ($packages)"
