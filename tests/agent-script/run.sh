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
set -euo pipefail
# shellcheck source=lib.sh source-path=SCRIPTDIR
. "$(dirname "$0")/lib.sh"
route=$(in_box ip route show default)

say 'a download that breaks off'
for n in 3000 9000 15000; do
  ! sh_box "$load $GC_BASE_URL/$script | head -c $n | GC_CODE=1111-1111-1111-1111 sh -s --" >"$work/out" 2>&1 || fail "cut at $n succeeded"
  absent
done

say 'an exchanged SHA256SUMS and an exchanged package'
for v in bad-sums.sh bad-package.sh; do
  ! paste root "$v" 1111-1111-1111-1111 || fail "$v succeeded"
  expect 'Die Prüfsumme stimmt nicht'
  absent
done

say 'systems it does not support: nothing is changed, the code stays good'
sh_box 'cp "$(readlink -f /etc/os-release)" /os-release.real; rm /etc/os-release'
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
! docker run --rm -e LANG=de_DE.UTF-8 --add-host gate.example.test:host-gateway -v "$work/cert.pem:/gate.crt:ro" -v "$root/src/services/remote/agentScript/agent.sh:/agent.sh:ro" -e GC_CODE=1111-1111-1111-1111 "$box" \
  sh /agent.sh >"$work/out" 2>&1 || fail 'without systemd succeeded'
expect 'kein systemd'
! paste root "$script" 1111-1111-1111-1111 --user niemand2 || fail 'an unknown account succeeded'
expect 'gibt es hier nicht'; absent
code_left 1111-1111-1111-1111 || fail 'the code was used'

say 'a wrong or expired code'
! paste root "$script" 9999-9999-9999-9999 || fail 'a wrong code succeeded'
cat "$work/out"
expect 'invalid_or_expired'; expect 'neuen Code'; expect 'jetzt an, nur mit Schlüssel'
in_box test ! -e /var/lib/gatecontrol-agent/token || fail 'enrolled with a wrong code'
! in_box systemctl is-active --quiet ssh.service ssh.socket sshd.service || fail 'SSH stayed on after a wrong code'
! sh_box 'id gcwartung' >/dev/null 2>&1 || fail 'an account without a sign-in'

say 'the good case'
paste root "$script" 1111-1111-1111-1111 "--name 'Kims Büro' --open" || fail 'the set-up failed'
cat "$work/out"
expect 'Fertig'
in_box systemctl is-active --quiet gatecontrol-agent.service || fail 'the service does not run'
for u in ssh.service ssh.socket sshd.service; do [ "$(in_box systemctl is-enabled $u 2>/dev/null || true)" != masked-runtime ] || fail "$u is still masked"; done
for p in sshd nft tmux; do sh_box "PATH=/usr/sbin:/usr/bin command -v $p" >/dev/null || fail "$p is missing"; done
in_box id gcwartung >/dev/null || fail 'no account'
! sh_box 'id -nG gcwartung' | grep -wE 'sudo|wheel|root' >/dev/null || fail 'the account has administrator rights'
[ "$(sh_box 'getent shadow gcwartung' | cut -d: -f2)" = '*' ] || fail 'the account has a password'
keys_of gcwartung | grep '^from="10.8.0.1".* ssh-ed25519 .*gatecontrol-agent:100001$' >/dev/null || fail 'no key line'
[ -z "$(keys_of root)" ] || fail 'a key for root'
sh_box 'mkdir -p /run/sshd; PATH=/usr/sbin:/usr/bin sshd -T' | grep -ix 'passwordauthentication no' >/dev/null || fail 'SSH takes passwords'
[ "$(in_box ip route show default)" = "$route" ] || fail 'the default route changed'
[ -n "${GC_TEST_NO_WG:-}" ] || in_box ip -4 addr show wg-gc | grep '10.8.0.41' >/dev/null || fail 'no tunnel interface'
asked
grep -qx 'device 100001 open' "$work/facts" || fail 'not open for permitted people'
grep -qx 'name arrived' "$work/facts" || fail 'the name got lost'
! grep -qx 'code in an address' "$work/facts" || fail 'the code is in an address'
in_box gatecontrol-agent status | grep 'gcwartung' >/dev/null || fail 'status without SSH'
[ -z "$(sh_box 'ls -d /tmp/tmp.* 2>/dev/null || true')" ] || fail 'temporary files are left'

say 'the same line once more: the code is used, nothing changes'
! paste root "$script" 1111-1111-1111-1111 --user kim || fail 'a used code ended well'
expect 'unverändert'
in_box systemctl is-active --quiet gatecontrol-agent.service || fail 'the service stopped'
[ -z "$(keys_of kim)" ] || fail 'a used code shared another account'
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
grep -qx 'device 100002 code' "$work/facts" || fail 'open after a sign-in without --open'

say '--open is not confirmed at first: it is said again'
paste root "$script" 4444-4444-4444-4444 '--user kim --open' || fail 'the run failed'
! grep -q 'gatecontrol-agent share open' "$work/out" || fail 'a hint although it got through'
asked
grep -qx 'device 100003 open' "$work/facts" || fail 'not said again'

say '--open is never confirmed: the line says so, nothing makes up for it later'
paste root "$script" 5555-5555-5555-5555 '--user kim --open' || fail 'the run failed'
expect 'gatecontrol-agent share open'
expect 'Fertig'
asked
grep -qx 'device 100004 code' "$work/facts" || fail 'open without a confirmation'

say 'connected to another GateControl'
sh_box "sed -i 's#\"server\": .*#\"server\": \"https://other.example.test\",#' /etc/gatecontrol-agent/agent.json"
! paste root "$script" 3333-3333-3333-3333 || fail 'took over from another server'
expect 'other.example.test'
code_left 3333-3333-3333-3333 || fail 'the code was used'

say "ok: $base ($packages)"
