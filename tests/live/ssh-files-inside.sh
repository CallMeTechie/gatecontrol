#!/bin/bash
# Second half of ssh-files.sh, inside the namespaces of its own. Never by itself: it writes to /etc.
set -euo pipefail
[ "$(readlink /proc/self/ns/mnt)" != "$(readlink /proc/1/ns/mnt 2>/dev/null || true)" ] || [ "$$" = 1 ] || { echo "only through ssh-files.sh"; exit 2; }
W=$(mktemp -d); mount -t tmpfs -o mode=755 tmpfs "$W"
cp -a /etc "$W/etc"; mount --bind "$W/etc" /etc
mkdir "$W/home" "$W/run" "$W/data"; mount --bind "$W/home" /home; mount -t tmpfs -o mode=755 tmpfs /run; mkdir -p /run/sshd /run/sudo
# where a device has it: as root GateControl looks only in the usual places
mkdir -p "$W/openssh"; [ -d /usr/lib/openssh ] || { echo "/usr/lib/openssh missing"; exit 2; }
cp -a /usr/lib/openssh/. "$W/openssh/"; cp "$SFTP_SERVER" "$W/openssh/sftp-server"; chmod 755 "$W/openssh/sftp-server"
mount --bind "$W/openssh" /usr/lib/openssh
# a device and a gateway in the VPN: two addresses, one sshd
ip link set lo up; ip addr add 10.8.0.50/32 dev lo; ip addr add 10.8.0.9/32 dev lo; ip addr add 10.8.0.1/24 dev lo
id sshd >/dev/null 2>&1 || useradd -r -M -d /run/sshd -s /usr/sbin/nologin sshd
useradd -m -s /bin/bash demo; useradd -m -s /bin/bash gcadmin
export DEVICE_PASSWORD="Geraet-$RANDOM-7x"; printf 'demo:%s\ngcadmin:*\n' "$DEVICE_PASSWORD" | head -1 | chpasswd; usermod -p '*' gcadmin
printf 'demo ALL=(ALL:ALL) ALL\ngcadmin ALL=(ALL) NOPASSWD: ALL\n' > /etc/sudoers.d/gc-live; chmod 440 /etc/sudoers.d/gc-live
ssh-keygen -q -t ed25519 -N '' -f "$W/hostkey"
cat > "$W/sshd_config" <<C
Port 22
ListenAddress 10.8.0.50
ListenAddress 10.8.0.9
HostKey $W/hostkey
PasswordAuthentication yes
PubkeyAuthentication yes
UsePAM no
PidFile none
AuthorizedKeysFile .ssh/authorized_keys
Subsystem sftp /usr/lib/openssh/sftp-server
C
"$SSHD" -D -e -f "$W/sshd_config" 2> "$OUT/sshd.log" &
export WORK="$W" HOSTKEY="$W/hostkey.pub"
code=0; node tests/live/ssh-files.js || code=$?
kill %1 2>/dev/null || true
exit $code
