#!/bin/sh
# prepare.sh <packages …>: runs once while the image is built (Dockerfile)
set -eu
# shellcheck source=/dev/null
. /etc/os-release
case $ID in
  debian | ubuntu)
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -q
    apt-get install -y -q --no-install-recommends systemd systemd-sysv dbus iproute2 kmod ca-certificates locales "$@"
    cp /usr/local/share/gc-extra-ca.crt /usr/local/share/ca-certificates/ && update-ca-certificates
    rm -rf /var/lib/apt/lists/* ;; # like a new installation: the script has to fetch the lists
  fedora)
    dnf install -y -q systemd iproute kmod procps-ng "$@"
    cp /usr/local/share/gc-extra-ca.crt /etc/pki/ca-trust/source/anchors/ && update-ca-trust ;;
  arch)
    pacman -Syu --noconfirm --needed systemd iproute2 kmod "$@"
    cp /usr/local/share/gc-extra-ca.crt /etc/ca-certificates/trust-source/anchors/ && update-ca-trust ;;
esac
# a normal person of this computer
useradd --create-home --shell /bin/sh kim
if [ -d /etc/sudoers.d ]; then
  echo 'kim ALL=(ALL:ALL) NOPASSWD: ALL' >/etc/sudoers.d/kim
  usermod --append --groups sudo kim 2>/dev/null || usermod --append --groups wheel kim
fi
# units a container cannot run
systemctl mask systemd-udevd.service systemd-modules-load.service getty.target console-getty.service >/dev/null 2>&1 || true
