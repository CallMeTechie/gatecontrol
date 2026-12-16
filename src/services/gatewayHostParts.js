'use strict';

// Host parts of the Raspberry Pi image (the gateway's docs/deployment/raspberry-pi.md „Host-Teile mit dem Update“,
// handbook 6.5): systemd units, the scripts under /usr/local/sbin, update.sh and the compose file live on the Pi
// itself. From gateway HOST_UPDATER_MIN on the gateway image carries them as a bundle and the host updater on the Pi
// (gatecontrol-host-update) installs them after every good update. A Pi flashed before that has no host updater:
// it needs the retrofit command once (or a newly flashed image).
//
// telemetry.hardware.host_bundle (reported by gatecontrol-hwdetect, clamped by the gateway; untrusted here as well):
//   { updater: true|false, version: 'x.y.z'|null, ok: true|false|null, at: ms|null, error: 'code: text'|null }

// the first gateway version whose image carries the host bundle (and the retrofit installer)
const HOST_UPDATER_MIN = '1.64.0';

// Run once on the Pi (keyboard or SSH in the home network, a user with sudo). It reads the installer from the image of
// the running gateway container (by image id, --pull never, no network) — nothing from the internet; the installer
// then checks the image's origin itself. Same text as the gateway's docs/deployment/raspberry-pi.md.
const RETROFIT_COMMAND = 'sudo docker run --rm --pull never --network none --entrypoint cat '
  + '"$(sudo docker inspect -f \'{{.Image}}\' gatecontrol-gateway-gateway-1)" /opt/rpi-host-bundle/nachruesten '
  + '> ~/gc-nachruesten && sudo python3 -I ~/gc-nachruesten --nachruesten; rm -f ~/gc-nachruesten';

const SEMVER_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
// error of the last run: "<code>: <text>" — only the code goes to the UI (the text may carry paths)
const ERROR_CODE_RE = /^([a-z_]{1,32}):/;

/** a >= b for x.y.z (false when either side is not a version) */
function atLeast(a, b) {
  const c = require('../utils/version').compareSemver(String(a || ''), b);
  return c === 0 || c === 1;
}

/** telemetry.hardware.host_bundle, checked → { updater, version, ok, at, error } | null (an older Pi image says nothing) */
function hostBundleOf(tel) {
  const hw = tel && tel.hardware && typeof tel.hardware === 'object' ? tel.hardware : null;
  const hb = hw && hw.host_bundle;
  if (!hb || typeof hb !== 'object' || Array.isArray(hb)) return null;
  const m = typeof hb.error === 'string' ? ERROR_CODE_RE.exec(hb.error) : null;
  return {
    updater: hb.updater === true,
    version: typeof hb.version === 'string' && SEMVER_RE.test(hb.version) ? hb.version : null,
    ok: typeof hb.ok === 'boolean' ? hb.ok : null,
    at: Number.isSafeInteger(hb.at) && hb.at > 0 ? hb.at : null,
    error: m ? m[1] : null,
  };
}

/** The Pi has the host updater: its host parts come with the next gateway update. */
function hasUpdater(tel) {
  const hb = hostBundleOf(tel);
  return !!(hb && hb.updater);
}

/**
 * What the UI shows about the host parts of a Pi: { updater, version, ok, error, retrofit, retrofitReady }.
 * retrofit: the command (only without the host updater); retrofitReady: the gateway is new enough for it
 * (its image carries the installer) — otherwise update the gateway first.
 */
function info(tel) {
  const hb = hostBundleOf(tel) || { updater: false, version: null, ok: null, at: null, error: null };
  return {
    updater: hb.updater, version: hb.version, ok: hb.ok, error: hb.error,
    retrofit: hb.updater ? null : RETROFIT_COMMAND,
    retrofitReady: !hb.updater && atLeast(tel && tel.gateway_version, HOST_UPDATER_MIN),
  };
}

module.exports = { HOST_UPDATER_MIN, RETROFIT_COMMAND, atLeast, hostBundleOf, hasUpdater, info };
