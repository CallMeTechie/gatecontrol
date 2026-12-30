'use strict';

// What the file area (services/remote/files, docs/feature-ssh-files.md) has to know about the computer of a gateway:
// its own folders, which go only with their name typed, and the files the next update replaces.

const gw = require('./gateway');

// GateControl's folders on a gateway; each of them, what lies directly in it and every folder above (paths.danger `also`)
const FOLDERS = ['/opt/gatecontrol-gateway', '/var/lib/gatecontrol', '/usr/local/lib/gatecontrol', '/usr/local/sbin', '/etc/systemd/system', '/boot/firmware', '/boot/firmware/gatecontrol', '/var/lib/docker'];

// what the host updater of the Pi image may write: ALLOWED in rpi/rootfs/usr/local/sbin/gatecontrol-host-update of the
// gateway's repository
const REPLACED = [
  /^\/etc\/systemd\/system\/gatecontrol-[a-z0-9-]{1,64}\.(?:service|path|timer)$/,
  /^\/usr\/local\/sbin\/gatecontrol-[a-z0-9-]{1,64}$/,
  /^\/usr\/local\/lib\/gatecontrol\/[a-z0-9-]{1,64}\.sh$/,
  /^\/etc\/udev\/rules\.d\/90-gatecontrol-[a-z0-9-]{1,64}\.rules$/,
  /^\/etc\/update-motd\.d\/60-gatecontrol$/,
  /^\/etc\/systemd\/journald\.conf\.d\/40-gatecontrol\.conf$/,
  /^\/opt\/gatecontrol-gateway\/update\.sh$/,
  /^\/opt\/gatecontrol-gateway\/docker-compose\.yml$/,
];

const replaced = (path) => REPLACED.some((r) => r.test(path));

/** → { system: [folders], replaced: (path) → boolean | null } — null: this gateway has no host updater, nothing to mark. */
function of(peerId, username) {
  const row = gw.gatewayRow(peerId);
  const tel = gw.telemetryOf(row);
  const updater = gw.platformOf(row, tel) === 'rpi' && require('../gatewayHostParts').hasUpdater(tel);
  // without the line in it GateControl does not get in any more
  const ssh = username === 'root' ? '/root/.ssh' : `/home/${username}/.ssh`;
  return { system: [...FOLDERS, ssh], replaced: updater ? replaced : null };
}

module.exports = { of, replaced, FOLDERS };
