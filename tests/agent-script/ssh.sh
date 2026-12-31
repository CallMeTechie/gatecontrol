#!/usr/bin/env bash
# agent.sh on a computer where openssh-server is installed but switched off, with settings of somebody else:
#
#   tests/agent-script/ssh.sh <base image> <packages …>      e.g.  tests/agent-script/ssh.sh debian:12 wget openssh-server
#
# SSH may only go on when the settings in force let nobody in with a password — else it stays off and the script says why.
# Also here: what a wrong code leaves behind, the hint at accounts with administrator rights, and who can read the code.
# The variables of run.sh apply. GC_TEST_KEEP_GOING=1: count the failures instead of stopping at the first.
# shellcheck disable=SC2015,SC2016,SC2086  # texts for the shell in the container; lists of arguments
set -euo pipefail
missing='tmux gatecontrol-agent'
# shellcheck source=lib.sh source-path=SCRIPTDIR
. "$(dirname "$0")/lib.sh"
bad=0
[ -z "${GC_TEST_KEEP_GOING:-}" ] || fail() { echo "FAIL: $*" >&2; bad=$((bad + 1)); }
expect() { grep -q -- "$1" "$work/out" || { head -5 "$work/out"; fail "missing: $1"; return 0; }; }

ssh_on() { in_box systemctl is-active --quiet ssh.service ssh.socket sshd.service sshd.socket 2>/dev/null; }
ssh_enabled() { in_box systemctl is-enabled ssh.service ssh.socket sshd.service sshd.socket 2>/dev/null | grep -x enabled >/dev/null; }
# a real sign-in with the password, from this computer
password_works() {
  sh_box 'printf "#!/bin/sh\necho beispiel\n" >/ask; chmod 755 /ask
    DISPLAY=x SSH_ASKPASS=/ask SSH_ASKPASS_REQUIRE=force setsid -w ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o PubkeyAuthentication=no -o ConnectTimeout=5 kim@127.0.0.1 true' >/dev/null 2>&1
}
stays_off() { # <what>
  ! ssh_on || fail "$1: SSH is on"
  ! ssh_enabled || fail "$1: SSH goes on with the next restart"
  in_box test ! -e /etc/ssh/sshd_config.d/01-gatecontrol.conf || fail "$1: the settings file stayed"
  ! password_works || fail "$1: a sign-in with a password works"
}
# systemd lets a service start five times in ten seconds. This test pastes the line far more often than a person does (every
# wrong code is a start and a stop), so it sets the count back before each time that starts SSH.
fresh_count() { sh_box 'for u in ssh.socket ssh.service sshd.socket sshd.service; do systemctl reset-failed $u; done' >/dev/null 2>&1 || true; }
switch_off() { sh_box 'for u in ssh.socket ssh.service sshd.socket sshd.service; do systemctl disable --now $u; done; rm -f /etc/ssh/sshd_config.d/01-gatecontrol.conf' >/dev/null 2>&1 || true; fresh_count; }

sh_box 'echo kim:beispiel | chpasswd; useradd --create-home gast; ssh-keygen -A' >/dev/null
switch_off
sh_box 'rm -rf /ssh.good; cp -a /etc/ssh /ssh.good'
restore() { switch_off; sh_box 'rm -rf /etc/ssh; cp -a /ssh.good /etc/ssh'; }

say 'the check itself: with passwords allowed the sign-in of this test works'
sh_box 'printf "PasswordAuthentication yes\n" >/etc/ssh/sshd_config.d/00-a.conf; systemctl start ssh || systemctl start sshd'
password_works || { echo 'this test proves nothing: no sign-in with a password'; exit 1; }
restore

unsafe() { # <what> <commands that change /etc/ssh> [<what the script says>]
  say "passwords allowed: $1"
  restore
  sh_box "$2"
  ! paste root "$script" 1111-1111-1111-1111 || fail "$1: the set-up went through"
  expect 'bleibt aus'
  expect "${3:-lassen Anmeldungen mit Passwort zu}"
  stays_off "$1"
  code_left 1111-1111-1111-1111 || fail "$1: the code was used"
}
unsafe 'sshd_config without Include' 'sed -i "/^Include/d" /etc/ssh/sshd_config; printf "PasswordAuthentication yes\nPermitRootLogin yes\n" >>/etc/ssh/sshd_config'
unsafe 'a file that comes before ours' 'printf "PasswordAuthentication yes\n" >/etc/ssh/sshd_config.d/00-a.conf'
unclear='ließ sich nicht prüfen'
unsafe 'Match User' 'printf "Match User kim\n  PasswordAuthentication yes\n" >>/etc/ssh/sshd_config' "$unclear. Grund: Match"
unsafe 'a file name with a space' 'printf "Match Address 127.0.0.1\n  PasswordAuthentication yes\n" >"/etc/ssh/sshd_config.d/90 lokal.conf"' "$unclear"
unsafe 'the old name SkeyAuthentication' 'printf "UsePAM yes\nMatch User kim\n  SkeyAuthentication yes\n" >>/etc/ssh/sshd_config' "$unclear"
unsafe 'words in quotes' 'printf "\"Match\" User kim\n  \"PasswordAuthentication\" yes\n" >>/etc/ssh/sshd_config' "$unclear"
unsafe 'words in single quotes' "printf \"'Match' User kim\\n  PasswordAuthentication yes\\n\" >>/etc/ssh/sshd_config" "$unclear"
unit=$(sh_box 'systemctl cat ssh.service >/dev/null 2>&1 && echo ssh || echo sshd')
unsafe 'a unit of its own' "sed 's/^ExecStart=.*/ExecStart=\/usr\/sbin\/sshd -D -o PasswordAuthentication=yes/' /usr/lib/systemd/system/$unit.service >/etc/systemd/system/$unit.service; systemctl daemon-reload" "$unclear. Grund: .*ExecStart"
sh_box "rm -f /etc/systemd/system/$unit.service; systemctl daemon-reload"
unsafe 'options in a variable of the unit' "mkdir -p /etc/systemd/system/$unit.service.d; printf '[Service]\nEnvironment=\"SSHD_OPTS=-o PasswordAuthentication=yes\" \"OPTIONS=-o PasswordAuthentication=yes\"\nExecStart=\nExecStart=/usr/sbin/sshd -D \$SSHD_OPTS\n' >/etc/systemd/system/$unit.service.d/x.conf; systemctl daemon-reload" "$unclear"
sh_box "rm -rf /etc/systemd/system/$unit.service.d; systemctl daemon-reload"
unsafe 'Match Address' 'printf "Match Address 127.0.0.0/8\n  PasswordAuthentication yes\n" >>/etc/ssh/sshd_config' "$unclear"
unsafe 'Match Group in a file of its own' 'printf "Match Group kim\n\tPasswordAuthentication=yes\n" >/etc/ssh/sshd_config.d/90-b.conf' "$unclear"
unsafe 'keyboard-interactive' 'printf "KbdInteractiveAuthentication yes\nUsePAM yes\n" >/etc/ssh/sshd_config.d/00-a.conf'
unsafe 'Include from elsewhere' 'printf "Match Address 127.0.0.1\n  PasswordAuthentication yes\n" >/etc/fremd.conf; printf "Include /etc/fremd.conf\n" >>/etc/ssh/sshd_config' "$unclear"

unsafe 'an Include in an Include' 'mkdir -p /etc/fremd; printf "Match Address 127.0.0.1\n  PasswordAuthentication yes\n" >/etc/fremd/b.conf; printf "include=\"/etc/fremd/b.conf\"\n" >/etc/fremd/a.conf; printf "Include harmlos.conf /etc/fremd/a*.conf\n" >>/etc/ssh/sshd_config' "$unclear"
unsafe 'settings sshd does not understand' 'echo "Unsinn yes" >>/etc/ssh/sshd_config' 'ließ sich nicht prüfen. Grund: .*Unsinn'
unsafe 'options on the command line' 'mkdir -p /etc/default; echo "SSHD_OPTS=\"-o PasswordAuthentication=yes\"" >/etc/default/ssh; mkdir -p /etc/sysconfig; echo "OPTIONS=-oPasswordAuthentication=yes" >/etc/sysconfig/sshd' "$unclear"
sh_box 'rm -f /etc/default/ssh /etc/sysconfig/sshd'
if sh_box 'command -v apt-get' >/dev/null; then
  # the package starts the service by itself: it must not get to that before the check
  unsafe 'left over from a removed package' 'printf "Match User kim\n  PasswordAuthentication yes\n" >>/etc/ssh/sshd_config; apt-get remove -y -qq openssh-server >/dev/null 2>&1; journalctl --rotate -q; journalctl --vacuum-time=1s -q 2>/dev/null; sleep 2' "$unclear"
  in_box test -x /usr/sbin/sshd || fail 'the package was not installed again: this proves nothing'
  ! sh_box 'journalctl --no-pager -u ssh.service -u ssh.socket --since=-90s' | grep -E 'Server listening|Listening on' >/dev/null || fail 'SSH was on for a moment'

  # Ubuntu leaves ssh.socket active until the next start of the computer: with nothing behind it that is no SSH that runs
  removed='systemctl enable --now ssh.socket; apt-get remove -y -qq openssh-server; systemctl is-active ssh.socket >/socket'
  unsafe 'a removed package whose socket is still active' "printf 'PasswordAuthentication yes\n' >/etc/ssh/sshd_config.d/00-a.conf; ($removed) >/dev/null 2>&1"
  if [ "$(sh_box '. /etc/os-release; echo $ID$VERSION_ID')" = ubuntu24.04 ]; then [ "$(in_box cat /socket)" = active ] || fail 'the socket was not active: this proves nothing'; fi
  say 'the same without old settings: a wrong code leaves SSH off'
  restore; sh_box "($removed) >/dev/null 2>&1; true"
  ! paste root "$script" 9999-9999-9999-9999 || fail 'a wrong code succeeded'
  expect 'jetzt an, nur mit Schlüssel'
  stays_off 'a removed package, a wrong code'
fi

say 'an Include that allows no password does no harm; a wrong code switches SSH off again'
restore
sh_box 'printf "X11Forwarding no\n" >/etc/fremd/ok.conf; printf "Include /etc/fremd/ok.conf\n" >>/etc/ssh/sshd_config'
! paste root "$script" 9999-9999-9999-9999 || fail 'a wrong code succeeded'
expect 'neuen Code'
stays_off 'after a wrong code'

say 'accounts with administrator rights by another way'
for g in lxd disk docker; do
  sh_box "getent group $g >/dev/null || groupadd $g; id a$g >/dev/null 2>&1 || useradd --create-home --groups $g a$g"
  fresh_count
  paste root "$script" 9999-9999-9999-9999 --user "a$g" || true
  expect 'hat Administratorrechte'
done
if sh_box 'command -v sudo' >/dev/null; then
  sh_box 'useradd --create-home regel; echo "regel ALL=(ALL:ALL) NOPASSWD: ALL" >/etc/sudoers.d/regel; chmod 440 /etc/sudoers.d/regel'
  fresh_count
  paste root "$script" 9999-9999-9999-9999 --user regel || true
  expect 'hat Administratorrechte'
fi
fresh_count
paste root "$script" 9999-9999-9999-9999 --user gast || true
! grep -q 'hat Administratorrechte' "$work/out" || fail 'a hint without a reason'

say 'the good case, while another account reads the process list'
# (gatecontrol-agent up to 1.1.1 knows the code only as an argument, for the moment of signing in)
sh_box 'cat >/spy.sh <<"X"
while [ ! -e /tmp/stop ]; do
  for p in /proc/[0-9]*; do
    l=$(tr "\0" " " <$p/cmdline 2>/dev/null) || continue
    case $l in *1111-1111*) echo "cmdline: $l" ;; esac
    if [ "$(id -u)" = 0 ] && [ "$(cat $p/comm 2>/dev/null)" != sh ] && tr "\0" "\n" <$p/environ 2>/dev/null | grep -q 1111-1111; then echo "environment: $l"; fi
  done
done
X'
fresh_count
docker exec -d -u gast "$box" sh -c 'sh /spy.sh >/tmp/seen-gast 2>/dev/null'
docker exec -d "$box" sh -c 'sh /spy.sh >/tmp/seen-root 2>/dev/null'
paste root "$script" 1111-1111-1111-1111 || { cat "$work/out"; fail 'the set-up failed'; }
expect 'nur mit Schlüssel'
sh_box 'touch /tmp/stop; sleep 1; sort /tmp/seen-gast /tmp/seen-root | uniq -c' >"$work/seen" 2>/dev/null
case $version in 1.0.* | 1.1.*) sed -i '/cmdline: gatecontrol-agent enroll /d' "$work/seen" ;; esac
[ ! -s "$work/seen" ] || { head -5 "$work/seen"; fail 'somebody else can read the code'; }
! sh_box 'journalctl --no-pager; cat /var/log/*.log' 2>/dev/null | grep '1111-1111' >/dev/null || fail 'the code is in a log of the computer'
ssh_on || fail 'SSH is not on'
[ "$(in_box stat -c %a /etc/ssh/sshd_config.d/01-gatecontrol.conf)" = 644 ] || fail 'others may write the settings of SSH'
! password_works || fail 'a sign-in with a password works'

say 'a wrong code on a computer that is signed in: an error, and nothing changes'
! paste root "$script" 9999-9999-9999-9999 --user kim --open || fail 'a wrong code ended well'
expect 'unverändert'
! grep -q 'Fertig' "$work/out" || fail 'it says „Fertig“'
asked; grep -qx 'device 100001 code' "$work/facts" || fail 'a wrong code opened the device'
[ -z "$(keys_of kim)" ] || fail 'a wrong code shared another account'
ssh_on || fail 'SSH went off'

say 'SSH that somebody switched on is left as it is'
restore
sh_box 'printf "PasswordAuthentication yes\n" >/etc/ssh/sshd_config.d/00-a.conf; systemctl start ssh || systemctl start sshd'
! paste root "$script" 9999-9999-9999-9999 || fail 'a wrong code succeeded'
password_works || fail 'the SSH of somebody else was changed'

if [ -n "${removed:-}" ]; then
  say 'a removed package whose socket is still active, a good code: SSH goes on with keys only'
  sh_box 'gatecontrol-agent unenroll' >/dev/null 2>&1 || true
  restore; sh_box "($removed) >/dev/null 2>&1; true"
  paste root "$script" 2222-2222-2222-2222 --user kim || { cat "$work/out"; fail 'refused because of a socket that was left over'; }
  expect 'nur mit Schlüssel'
  ssh_on || fail 'SSH is not on'
  ! password_works || fail 'a sign-in with a password works'
fi

say 'an SSH server of its own from elsewhere: it goes on, nothing comes next to it'
sh_box 'gatecontrol-agent unenroll' >/dev/null 2>&1 || true
docker cp -q "$here/own-sshd.sh" "$box:/own-sshd.sh"
for kind in file link usrlocal usrlib socket deleted stopped othername; do
  in_box sh /own-sshd.sh $kind >"$work/out" 2>&1 || { tail -5 "$work/out"; fail "cannot make $kind"; }
  in_box sh /own-sshd.sh state >"$work/before"
  if [ $kind = stopped ]; then ! grep SSH-2.0 "$work/before" >/dev/null; else grep SSH-2.0 "$work/before" >/dev/null; fi || { cat "$work/before"; fail "$kind: not the state it should be"; }
  ! paste root "$script" 9999-9999-9999-9999 || fail "$kind: a wrong code succeeded"
  case $kind in stopped) expect 'ließ sich nicht prüfen. Grund: sshd.service' ;; othername) expect 'Port 22 ist schon belegt' ;; deleted) expect 'neuen Code'; expect 'nicht mehr installiert' ;; *) expect 'neuen Code' ;; esac
  in_box sh /own-sshd.sh state >"$work/after"
  diff "$work/before" "$work/after" || fail "$kind: not as before"
  ! sh_box 'PATH=/usr/sbin:/usr/bin command -v sshd' >/dev/null || fail "$kind: a second server was installed"
done

[ "$bad" = 0 ] || { echo "$bad failures"; exit 1; }
say "ok: $base ($packages)"
