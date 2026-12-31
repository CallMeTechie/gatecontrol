#!/bin/sh
# own-sshd.sh <kind>  in the container: no package openssh-server, but an sshd of the administrator's own at another place, started by
#   file       a unit below /etc/systemd/system        link      systemctl link
#   usrlocal   … /usr/local/lib/systemd/system         usrlib    … /usr/lib/systemd/system
#   socket     ssh.socket with ssh@.service            stopped   switched on, but not running now
#   deleted    … /etc/systemd/system, and the file is gone while it runs
#   othername  a unit with a name nobody knows
# own-sshd.sh off     takes it away again
# own-sshd.sh state   what answers on port 22 and what systemd says about the units
set -u
export DEBIAN_FRONTEND=noninteractive
units='ssh.socket ssh.service sshd.socket sshd.service'
if [ "$1" = state ]; then
  echo "port 22: $(timeout 5 bash -c 'exec 3<>/dev/tcp/127.0.0.1/22; head -c 7 <&3' 2>/dev/null | tr -d '\r\n')"
  for u in $units own-sshd.service; do echo "$u $(systemctl is-active "$u") $(systemctl show -p LoadState --value "$u") $(systemctl is-enabled "$u" 2>/dev/null)"; done
  exit
fi
for u in $units own-sshd.service; do systemctl disable --now "$u"; done >/dev/null 2>&1
rm -f /etc/systemd/system/ssh.socket /etc/systemd/system/ssh@.service /etc/systemd/system/sshd.service /etc/systemd/system/own-sshd.service /usr/local/lib/systemd/system/sshd.service
[ ! -e /opt/ssh/usrlib ] || rm -f /usr/lib/systemd/system/sshd.service /opt/ssh/usrlib
if [ -d /opt/ssh/helpers ] && ! PATH=/usr/sbin:/usr/bin command -v sshd >/dev/null; then # (pacman does not install over them)
  (cd /opt/ssh/helpers && find usr -type f) | while read -r f; do rm -f "/$f"; done
fi
systemctl daemon-reload
[ "$1" != off ] || exit 0

set -e
PATH=/usr/sbin:/usr/bin
if [ ! -e /opt/ssh/sshd ]; then
  if ! command -v sshd >/dev/null; then
    { apt-get update -q && apt-get install -y -q --no-install-recommends openssh-server; } || dnf install -y -q openssh-server || pacman -S --noconfirm openssh
  fi
  mkdir -p /opt/ssh /opt/units
  cp "$(command -v sshd)" /opt/ssh/sshd
  ssh-keygen -q -t ed25519 -N '' -f /opt/ssh/key
  printf 'HostKey /opt/ssh/key\nPasswordAuthentication yes\n' >/opt/ssh/sshd_config
  # (its helpers since OpenSSH 9.8 have a fixed place)
  mkdir /opt/ssh/helpers
  for f in /usr/lib/openssh/sshd-* /usr/libexec/openssh/sshd-* /usr/lib/ssh/sshd-*; do [ ! -e "$f" ] || cp -a --parents "$f" /opt/ssh/helpers/; done
fi
if command -v sshd >/dev/null; then
  apt-get purge -y -q openssh-server || dnf remove -y openssh-server || pacman -R --noconfirm openssh
fi
[ ! -d /opt/ssh/helpers/usr ] || cp -a /opt/ssh/helpers/usr/. /usr/
for u in $units; do systemctl stop "$u"; done 2>/dev/null || true
rm -f /etc/systemd/system/ssh.service /etc/systemd/system/ssh.socket /etc/systemd/system/sshd.service
getent passwd sshd >/dev/null || useradd --system --no-create-home --home-dir /run/sshd sshd
for d in /run/sshd /usr/share/empty.sshd /usr/local/lib/systemd/system; do install -d -m 755 $d; done
unit() { printf '[Unit]\nDescription=own\n[Service]\nExecStartPre=/bin/mkdir -p -m 755 /run/sshd\nExecStart=/opt/ssh/sshd -D -f /opt/ssh/sshd_config\nKillMode=process\n[Install]\nWantedBy=multi-user.target\n' >"$1"; }
name=sshd.service
case $1 in
  file | deleted) unit /etc/systemd/system/sshd.service ;;
  link) unit /opt/units/sshd.service; systemctl link /opt/units/sshd.service ;;
  usrlocal) unit /usr/local/lib/systemd/system/sshd.service ;;
  usrlib | stopped) unit /usr/lib/systemd/system/sshd.service; touch /opt/ssh/usrlib ;;
  othername) name=own-sshd.service; unit /etc/systemd/system/own-sshd.service ;;
  socket)
    name=ssh.socket
    printf '[Socket]\nListenStream=22\nAccept=yes\n[Install]\nWantedBy=sockets.target\n' >/etc/systemd/system/ssh.socket
    printf '[Service]\nExecStart=-/opt/ssh/sshd -i -f /opt/ssh/sshd_config\nStandardInput=socket\n' >/etc/systemd/system/ssh@.service ;;
esac
systemctl daemon-reload
if [ "$1" = stopped ]; then systemctl enable $name; else systemctl enable --now $name; fi
if [ "$1" = deleted ]; then rm /etc/systemd/system/sshd.service; systemctl daemon-reload; fi
sleep 1
