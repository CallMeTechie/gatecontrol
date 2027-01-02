#!/usr/bin/env bash
# agent.sh without a code: it installs the agent, and the agent's console does the rest (gatecontrol-agent setup <server>).
#
#   tests/agent-script/console.sh <base image> <packages …>
#
# Like run.sh. The packages have to bring sudo. Here: `script` (util-linux) for a terminal with keys, `wg` (wireguard-tools) and root
# or sudo for a WireGuard hub, because the console waits until the tunnel stands. With GC_TEST_NO_WG=1 there is none.
# shellcheck disable=SC2016,SC2086  # texts for the shell in the container; lists of arguments
set -euo pipefail
sudo=''; [ "$(id -u)" = 0 ] || sudo=sudo
end='Fertig, der Rechner ist verbunden' stop=''
if [ -z "${GC_TEST_NO_WG:-}" ]; then
  hub=$(wg genkey) client=$(wg genkey)
  GC_TEST_HUB_KEY=$(wg pubkey <<<"$hub") GC_TEST_CLIENT_KEY=$client GC_TEST_HUB_PORT=$((40000 + RANDOM % 9000))
  export GC_TEST_HUB_KEY GC_TEST_CLIENT_KEY GC_TEST_HUB_PORT
  $sudo ip link add gc-hub type wireguard
  # (Ubuntu's AppArmor profile lets wg read key files in /etc/wireguard only, not even its standard input)
  $sudo mkdir -p /etc/wireguard
  $sudo sh -c 'umask 077; cat >/etc/wireguard/gc-hub.key' <<<"$hub"
  $sudo wg set gc-hub listen-port "$GC_TEST_HUB_PORT" private-key /etc/wireguard/gc-hub.key peer "$(wg pubkey <<<"$client")" allowed-ips 10.8.0.0/24
  $sudo rm -f /etc/wireguard/gc-hub.key
  $sudo ip addr add 10.8.0.1/24 dev gc-hub
  $sudo ip link set gc-hub up
else
  end='Der Rechner bleibt angemeldet' stop='90:\003' # it never stands: Ctrl+C
fi
# shellcheck source=lib.sh source-path=SCRIPTDIR
. "$(dirname "$0")/lib.sh"

# typed <account> <seconds before each key, "s:key …"> <arguments>: the line in a terminal → $work/out
typed() {
  local who=$1 keys=$2 k; shift 2
  # (a terminal of its own; after the keys it stays open until the command ends, at most 10 minutes)
  rc=0
  { for k in $keys; do sleep "${k%%:*}"; printf '%b' "${k#*:}"; done; sleep 600 & echo $! >"$work/sleeper"; wait; } |
    { timeout 600 script -qec "docker exec -it -u $who -e LANG=de_DE.UTF-8 -e TERM=xterm $box sh -c \"$load $GC_BASE_URL/$script | sh -s -- $*\"" /dev/null >"$work/raw" 2>&1; echo $? >"$work/rc"; kill "$(cat "$work/sleeper")" 2>/dev/null || true; } || true
  rc=$(cat "$work/rc")
  sed 's/\x1b\[[0-9;]*m//g; s/\r$//' "$work/raw" >"$work/out"
  return "$rc"
}
install_old() { # an agent that cannot do it yet
  local f=gatecontrol-agent_x86_64.rpm
  if sh_box 'command -v dpkg' >/dev/null; then f=gatecontrol-agent_amd64.deb; elif sh_box 'command -v pacman' >/dev/null; then f=gatecontrol-agent_x86_64.pkg.tar.zst; fi
  curl -fsSL --retry 3 -o "$work/$f" "https://github.com/CallMeTechie/gatecontrol-linux-agent/releases/download/v1.4.0/$f"
  docker cp -q "$work/$f" "$box:/$f"
  sh_box "case $f in *.deb) apt-get update && apt-get install -y --allow-downgrades /$f ;; *.zst) pacman -Sy --noconfirm && pacman -U --noconfirm /$f ;; *) dnf ${1:-install} -y /$f ;; esac" >"$work/out" 2>&1 || { tail -n 20 "$work/out"; fail 'the old agent does not install'; }
}

say 'no terminal and no code: nothing is changed'
! docker exec -u root -e LANG=de_DE.UTF-8 "$box" sh -c "$load $GC_BASE_URL/$script | sh" >"$work/out" 2>&1 || fail 'without a terminal succeeded'
expect 'Der Code fehlt'; absent

say '--no-ssh and --open still ask for a code'
! typed root '4:nonsense\n' --no-ssh --desktop || fail 'a wrong code succeeded'
expect 'Code aus GateControl:'; expect 'Der Code fehlt oder ist unvollständig'; absent

say 'an installed agent that claims to be newer, but has no console: a clear sentence'
sh_box 'printf "%s\n" "#!/bin/sh" "case \$1 in version) echo gatecontrol-agent 99.0.0 ;; *) echo help ;; esac" >/usr/bin/gatecontrol-agent; chmod 755 /usr/bin/gatecontrol-agent'
! typed root '' || fail 'without a console succeeded'
expect "Der installierte gatecontrol-agent 99.0.0 kann das noch nicht, nötig ist $version"
sh_box 'rm /usr/bin/gatecontrol-agent'

say 'an older agent is updated; stopped while it waits, nothing else has changed'
install_old
! typed root '30:\003' --name wartet || fail 'stopped, and it ended well'
expect 'gatecontrol-agent 1.4.0 ist installiert und zu alt dafür'
expect 'K7QM-4RXD'
[ "$(in_box gatecontrol-agent version | sed 's/.* //')" = "$version" ] || fail 'not updated'
in_box test ! -e /var/lib/gatecontrol-agent/token || fail 'signed in without a confirmation'
! sh_box 'PATH=/usr/sbin:/usr/bin command -v sshd' >/dev/null || fail 'SSH was installed without a confirmation'

say 'through sudo, a code typed instead'
typed kim '15:3 3:1111-1111-1111-1111\n '"$stop" --name wartet --no-tmux || [ -n "$stop" ] || { cat "$work/out"; fail 'the set-up failed'; }
cat "$work/out"
expect 'K7QM-4RXD'; expect "$end"
asked
grep -qx 'pairing kim no-tmux' "$work/facts" || fail 'the account or --no-tmux got lost'
grep -qx 'used 1111-1111-1111-1111' "$work/facts" || fail 'the typed code did not arrive'
keys_of kim | grep 'gatecontrol-agent:100001$' >/dev/null || fail 'no key line for kim'

if [ -z "$stop" ]; then
  say 'connected already and up to date: it says so, asks nothing and changes nothing'
  mine() { sh_box 'sha256sum /var/lib/gatecontrol-agent/token /etc/gatecontrol-agent/agent.json'; }
  mine >"$work/mine"
  typed root '' || { cat "$work/out"; fail 'connected already is no error'; }
  cat "$work/out"
  grep -qE 'ist aktuell, der Rechner ist verbunden|Es gibt nichts Neues|Fertig' "$work/out" || fail 'it does not say that all is well'
  mine | diff "$work/mine" - || fail 'the sign-in or the shares changed'

  say 'connected already with an older agent: updated by the same line, without a code or a question'
  install_old downgrade
  typed root '' || { cat "$work/out"; fail 'the update failed'; }
  cat "$work/out"
  expect "gatecontrol-agent wurde von 1.4.0 auf $version aktualisiert"
  [ "$(in_box gatecontrol-agent version | sed 's/.* //')" = "$version" ] || fail 'not updated'
  in_box gatecontrol-agent status >/dev/null || fail 'the service does not run'
  mine | diff "$work/mine" - || fail 'the sign-in or the shares changed'
fi
[ "$(keys_of kim | grep -c gatecontrol-agent)" = 1 ] || fail 'the key line changed'

say 'confirmed in GateControl'
sh_box 'systemctl stop gatecontrol-agent.service; rm -rf /var/lib/gatecontrol-agent/token /etc/gatecontrol-agent/agent.json'
typed root "$stop" --name "'Kims Büro'" --user gcwartung || [ -n "$stop" ] || { cat "$work/out"; fail 'the set-up failed'; }
cat "$work/out"
expect 'K7QM-4RXD'; expect 'In GateControl bestätigt'; expect "$end"
asked
grep -qx 'pairing gcwartung tmux' "$work/facts" || fail 'the account got lost'
grep -qx 'name arrived' "$work/facts" || fail 'the name got lost'
in_box systemctl is-active --quiet gatecontrol-agent.service || fail 'the service does not run'
[ -z "$(sh_box 'ls -d /tmp/tmp.* 2>/dev/null || true')" ] || fail 'temporary files are left'

say "ok: $base ($packages)"
