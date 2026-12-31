#!/bin/bash
# The files of SSH sessions as a whole: the real server, the real plugin „Fernzugriff“, a real sshd and sudo, clicked
# through in a real browser (ssh-files.js). By hand, as root, before a release:
#
#   GC_PLUGINS=<checkout of gatecontrol-plugins> tests/live/ssh-files.sh [folder for the pictures]
#
# Needs: sshd, sftp-server and sudo (SSHD, SFTP_SERVER name others), node with this repository's node_modules,
# playwright in NODE_PATH. Nothing of this computer is changed: /etc is a copy, mounts and network are of its own and
# gone at the end; the accounts exist only in the copy.
set -euo pipefail
cd "$(dirname "$0")/../.."
[ "$(id -u)" = 0 ] || { echo "as root"; exit 2; }
: "${GC_PLUGINS:?checkout of gatecontrol-plugins}"
export GC_PLUGINS OUT="${1:-$(mktemp -d)}"
export SSHD="${SSHD:-$(command -v sshd || echo /usr/sbin/sshd)}" SFTP_SERVER="${SFTP_SERVER:-/usr/lib/openssh/sftp-server}"
[ -x "$SSHD" ] && [ -x "$SFTP_SERVER" ] || { echo "sshd or sftp-server missing"; exit 2; }
mkdir -p "$OUT"
exec unshare -m -n -p -f --mount-proc --propagation private bash tests/live/ssh-files-inside.sh
