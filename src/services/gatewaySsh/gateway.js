'use strict';

// „Fernwartung per SSH“ of ONE gateway (docs/feature-gateway-ssh.md): the switch per gateway (stored in
// gateway_features.settings.ssh, off by default), `features.ssh` of its config pull (part of the config hash), the
// pinned host key from its heartbeat, and what the card on the gateway page shows.
//
//   mode   auto     the gateway applies GateControl's line itself (capability `ssh-remote`: the Pi image with
//                   gatecontrol-ssh.path, a Proxmox LXC running natively)
//          update   a Pi / Proxmox gateway that does not know it yet; updateReason() says why:
//                   gateway  the gateway version is older than MIN_VERSION → a gateway update brings it
//                   host     a Pi with the host updater (gatecontrol-host-update, services/gatewayHostParts.js) whose
//                            host parts are not there yet: they come with the next gateway update by themselves
//                   image    a Pi whose image is older than MIN_VERSION and has no host updater: the function needs host
//                            parts (gatecontrol-ssh.path + root script) that no update brings — the retrofit command
//                            once, or a newly flashed image; never promise "after the next update"
//          manual   Docker and Synology: the container must not touch the host's SSH — the admin copies the line
//                   (or lets GateControl put it in once with a password, manual.js); never automatic
//
// features.ssh = { enabled: true, keys: [public line(s)], from: [hub address] } — only while the remote maintenance is
// allowed (Einstellungen), a key exists and the switch of this gateway is on; absent otherwise, so no other
// gateway's hash changes. The gateway's script writes the line with options it sets itself (from="<hub>", no port/
// agent/X11 forwarding, no user rc); only the key and the address come from here.

const { getDb } = require('../../db/connection');
const keys = require('./keys');
const logger = require('../../utils/logger');

const OWNER = keys.OWNER;
const CAPABILITY = 'ssh-remote';
// the first gateway version and the first Pi image with the function (gatecontrol-ssh, hardware.json ssh_start)
const MIN_VERSION = '1.60.0';
const USER_RE = /^[a-z_][a-z0-9_.-]{0,31}\$?$/i;
const SHA_RE = /^[A-Za-z0-9+/]{43}$/;
const FP_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
const STATES = new Set(['off', 'pending', 'active', 'error']);
const ERRORS = new Set(['want_invalid', 'key_invalid', 'key_missing', 'from_invalid', 'listen_invalid', 'listen_missing', 'sshd_missing', 'user_failed',
  'authorized_keys_failed', 'sshd_config_failed', 'host_keys_failed', 'sshd_enable_failed', 'sshd_restart_failed', 'sshd_start_failed', 'sshd_stop_failed',
  'ssh_keygen_missing', 'script_failed']);

function db() { return getDb(); }

function targetId(peerId) { return 'gw-' + Number(peerId); }

function json(v) { try { return v ? JSON.parse(v) : null; } catch { return null; } }

/** The gateway row (enabled gateways only) or null. */
function gatewayRow(peerId) {
  const id = Number(peerId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return db().prepare(`SELECT p.id, p.name, p.allowed_ips, gm.last_health, gm.last_seen_at, gm.platform FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id
    WHERE p.id = ? AND p.peer_type = 'gateway' AND p.enabled = 1`).get(id) || null;
}

function telemetryOf(row) {
  const h = json(row && row.last_health) || {};
  return h.telemetry && typeof h.telemetry === 'object' ? h.telemetry : {};
}

/** The VPN address of the gateway (peers.allowed_ips without the mask). */
function vpnIp(row) {
  const ip = String((row && row.allowed_ips) || '').split(',')[0].split('/')[0].trim();
  return require('node:net').isIPv4(ip) ? ip : null;
}

/** telemetry.features.ssh of the gateway, checked → { state, platform, sshd, listen, ownKeys, applied, hostKey, error, at } | null */
function reported(tel) {
  const f = tel && tel.features && typeof tel.features === 'object' ? tel.features.ssh : null;
  if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
  const hk = f.hostKey && typeof f.hostKey === 'object' && f.hostKey.alg === 'ssh-ed25519' && SHA_RE.test(String(f.hostKey.sha256 || '')) ? { alg: 'ssh-ed25519', sha256: f.hostKey.sha256 } : null;
  return {
    enabled: f.enabled === true,
    state: STATES.has(f.state) ? f.state : 'off',
    platform: f.platform === 'rpi' || f.platform === 'lxc' ? f.platform : null,
    sshd: f.sshd === 'active' || f.sshd === 'inactive' ? f.sshd : null,
    listen: ['vpn', 'all', 'off'].includes(f.listen) ? f.listen : null,
    ownKeys: Number.isInteger(f.ownKeys) && f.ownKeys >= 0 && f.ownKeys < 10000 ? f.ownKeys : null,
    applied: Array.isArray(f.applied) ? f.applied.filter((x) => typeof x === 'string' && FP_RE.test(x)).slice(0, 2) : [],
    hostKey: hk,
    error: ERRORS.has(f.error) ? f.error : null,
    at: Number.isSafeInteger(f.at) ? f.at : null,
  };
}

function capable(tel) {
  return Array.isArray(tel.capabilities) && tel.capabilities.includes(CAPABILITY);
}

/** 'rpi' | 'proxmox' | 'synology' | 'linux' | null */
function platformOf(row, tel) {
  const hw = tel && tel.hardware && typeof tel.hardware === 'object' ? tel.hardware : {};
  if (hw.source === 'rpi-image' || hw.platform === 'rpi-image') return 'rpi';
  const p = row && row.platform;
  return ['rpi', 'proxmox', 'synology', 'linux'].includes(p) ? p : null;
}

function modeOf(row, tel) {
  if (capable(tel)) return 'auto';
  const p = platformOf(row, tel);
  // a Pi / Proxmox gateway that never reported yet (just made in the assistant): it comes with a current version
  if (p === 'rpi' || p === 'proxmox') return tel && tel.gateway_version ? 'update' : 'auto';
  return 'manual';
}

/**
 * Why a gateway in mode 'update' cannot do it yet: 'gateway' (its version is too old) | 'image' (a Pi whose image
 * misses the host parts — a gateway update does not renew them) | null (not in mode 'update').
 */
function updateReason(row, tel) {
  if (modeOf(row, tel) !== 'update') return null;
  return upgradeReason(platformOf(row, tel), tel, MIN_VERSION);
}

/**
 * What a gateway without a function that needs host parts from `minVersion` on is missing: 'gateway' (update the
 * gateway; Synology/Linux renew their compose file themselves) | 'host' (a Pi with the host updater: the host parts
 * come with the next gateway update) | 'image' (a Pi without the host updater whose image is older — the
 * auto-update does not renew its host parts: retrofit once or flash a new image). Also used by the Zigbee firmware
 * update (services/homeRadio.js).
 */
function upgradeReason(platform, tel, minVersion) {
  if (platform !== 'rpi') return 'gateway';
  const { compareSemver } = require('../../utils/version');
  const hostParts = require('../gatewayHostParts');
  // with the host updater the host parts follow the gateway: first the gateway, then they come along
  if (hostParts.hasUpdater(tel)) return hostParts.atLeast(tel && tel.gateway_version, minVersion) ? 'host' : 'gateway';
  const hw = tel && tel.hardware && typeof tel.hardware === 'object' ? tel.hardware : {};
  if (compareSemver(String(hw.image_version || ''), minVersion) === -1) return 'image';
  // gateway new enough and still no capability: the image lacks the host parts (whatever version it reports)
  if (compareSemver(String((tel && tel.gateway_version) || ''), minVersion) >= 0) return 'image';
  return 'gateway';
}

/** The image version a Pi reports (x.y.z) or null. */
function imageVersionOf(tel) {
  const v = tel && tel.hardware && typeof tel.hardware === 'object' ? tel.hardware.image_version : null;
  return typeof v === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v.trim()) ? v.trim() : null;
}

/** The stored switch of the gateway: { enabled, user } (user: the account on a manual host; gcadmin otherwise). */
function settingsOf(peerId) {
  return require('../gatewayFeatures').get(peerId).ssh;
}

function normalizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: r.enabled === true,
    user: typeof r.user === 'string' && USER_RE.test(r.user) ? r.user : null,
  };
}

/** features.ssh of the config pull, or null (absent). */
function configPayload(peerId, s) {
  const own = s || settingsOf(peerId);
  if (!own.enabled || !keys.enabled()) return null;
  const lines = keys.publicLines();
  if (!lines.length) return null;
  const hub = require('../remote/targets').hubIp();
  return { enabled: true, keys: lines, from: [hub] };
}

/** The account the terminal logs in as. */
function usernameOf(peerId, row, tel) {
  if (modeOf(row, tel) === 'manual') return settingsOf(peerId).user;
  return 'gcadmin';
}

/**
 * The lines for a manual host (Docker, Synology): the same options the Pi's script sets — one per key in force (during
 * a renewal both, so a copy made then keeps working after the end).
 */
function manualLines() {
  const hub = require('../remote/targets').hubIp();
  return keys.publicLines().map((pub) => {
    const f = pub.split(' ');
    return `from="${hub}",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-user-rc ${f[0]} ${f[1]} ${keys.COMMENT}`;
  });
}

/** The line(s) to copy for a manual host, one per row — or null without a key. */
function manualLine() {
  const l = manualLines();
  return l.length ? l.join('\n') : null;
}

/** Switch the remote maintenance of one gateway on or off (admin). manual hosts: `user` = the account to log in as. */
function set(peerId, patch, { user = null, ip = null } = {}) {
  const row = gatewayRow(peerId);
  if (!row) throw new keys.GatewaySshError('not_found', 'gateway not found');
  const p = patch && typeof patch === 'object' ? patch : {};
  const tel = telemetryOf(row);
  const mode = modeOf(row, tel);
  const cur = settingsOf(row.id);
  const next = { ...cur };
  if (p.enabled !== undefined) {
    if (typeof p.enabled !== 'boolean') throw new keys.GatewaySshError('invalid', 'enabled: true or false');
    next.enabled = p.enabled;
  }
  if (p.user !== undefined) {
    if (p.user !== null && (typeof p.user !== 'string' || !USER_RE.test(p.user))) throw new keys.GatewaySshError('invalid', 'user: an account name');
    next.user = p.user;
  }
  if (next.enabled && !cur.enabled) {
    if (!keys.enabled()) throw new keys.GatewaySshError('not_allowed', 'the SSH remote maintenance is switched off in the settings');
    if (!keys.state().current) throw new keys.GatewaySshError('no_key', 'create the GateControl SSH key first');
    if (mode === 'update') {
      if (updateReason(row, tel) === 'image') throw new keys.GatewaySshError('image_outdated', 'this Pi needs a newly flashed image first');
      throw new keys.GatewaySshError('not_capable', 'this gateway needs an update first');
    }
  }
  if (mode === 'manual' && next.enabled && !next.user) throw new keys.GatewaySshError('user_required', 'the account on this computer is needed');
  require('../gatewayFeatures').writeSsh(row.id, next, { ip, user });
  if (cur.enabled && !next.enabled) {
    // switched off: open sessions to it end now; the line leaves the gateway with the next pull (Docker/Synology: it
    // stays on the computer — the list says „Zeile noch vorhanden“ until it is removed or forgotten)
    try { require('./access').endFor(row.id, 'switched_off'); } catch (e) { logger.debug({ err: e.message }, 'gateway ssh sessions not ended'); }
    markManualLine(row.id, 'switched_off');
  }
  if (cur.enabled !== next.enabled) require('./hooks').gateway(row.id, next.enabled ? 'switched_on' : 'switched_off');
  else if (cur.user !== next.user) require('./hooks').gateway(row.id, 'line_changed');
  return view(row.id);
}

// ─── The host key from the heartbeat ───────────────────────────────────

function activity(type, message, details, severity = 'info') {
  try { require('../activity').log(type, message, { source: 'system', severity, details }); } catch (e) { logger.debug({ err: e.message }, 'gateway ssh activity not written'); }
}

/**
 * Store a pin of the core (source 'gateway': reported in the authenticated heartbeat through the tunnel;
 * 'trust': confirmed by an administrator in the terminal).
 */
function writePin(peerId, fp, { source, userId = null }) {
  db().prepare(`INSERT INTO remote_host_keys (plugin_id, target_id, alg, sha256, source, pinned_by, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(plugin_id, target_id) DO UPDATE SET alg = excluded.alg, sha256 = excluded.sha256, source = excluded.source, pinned_by = excluded.pinned_by, created_at = excluded.created_at`)
    .run(OWNER, targetId(peerId), fp.alg, fp.sha256, source === 'gateway' ? 'gateway' : 'trust', Number.isSafeInteger(userId) ? userId : null);
}

function pinOf(peerId) {
  try { return require('../remote/hostKeys').get(OWNER, targetId(peerId)); } catch { return null; }
}

/**
 * Heartbeat: the gateway reports its ed25519 host key → pinned (a new key after a reinstallation is taken only this
 * way, and logged); a running renewal finishes once every gateway confirmed the new key.
 */
function onHeartbeat(peerId, body) {
  const tel = body && typeof body === 'object' && body.telemetry && typeof body.telemetry === 'object' ? body.telemetry : {};
  const r = reported(tel);
  if (!r) return null;
  let pinned = null;
  if (r.hostKey) {
    const cur = pinOf(peerId);
    if (!cur || cur.alg !== r.hostKey.alg || cur.sha256 !== r.hostKey.sha256) {
      writePin(peerId, r.hostKey, { source: 'gateway' });
      const row = gatewayRow(peerId);
      const name = row ? row.name : `peer-${peerId}`;
      if (cur) {
        activity('gateway_ssh_host_key_changed', `SSH host key of gateway "${name}" changed (new SHA256:${r.hostKey.sha256}) — reported by the gateway, pinned`,
          { peer_id: Number(peerId), peer_name: name, old: { alg: cur.alg, sha256: cur.sha256 }, new: r.hostKey }, 'warning');
      } else {
        activity('gateway_ssh_host_key_pinned', `SSH host key of gateway "${name}" pinned (SHA256:${r.hostKey.sha256})`, { peer_id: Number(peerId), peer_name: name, new: r.hostKey });
      }
      pinned = r.hostKey;
    }
  }
  try { maybeFinishRotation(); } catch (e) { logger.debug({ err: e.message }, 'gateway ssh rotation not checked'); }
  return { pinned };
}

// ─── The key's use across the gateways (card „GateControl-SSH-Schlüssel“) ─────

function allGateways() {
  return db().prepare(`SELECT p.id, p.name, p.allowed_ips, gm.last_health, gm.last_seen_at, gm.platform FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id
    WHERE p.peer_type = 'gateway' AND p.enabled = 1 ORDER BY p.name COLLATE NOCASE, p.id`).all();
}

function online(peerId) {
  try {
    const l = require('../gatewayLiveState').all().get(Number(peerId));
    return !!(l && l.state === 'online');
  } catch { return false; }
}

/**
 * Per gateway whose switch is on (or that still has a line): confirmed (applied the newest key) | waiting (online,
 * not yet) | offline | old (has only the old key) | manual | update | line_present (switched off / revoked, the
 * gateway still reports a line).
 */
function usage() {
  const s = keys.state();
  const cur = s.current ? 'SHA256:' + s.current.fingerprint : null;
  const nxt = s.next ? 'SHA256:' + s.next.fingerprint : null;
  const want = nxt || cur;
  const out = [];
  for (const row of allGateways()) {
    const tel = telemetryOf(row);
    const st = settingsOf(row.id);
    const r = reported(tel);
    const mode = modeOf(row, tel);
    const on = st.enabled && keys.enabled() && !!want;
    let state;
    if (!on) {
      if (r && r.applied.length) state = 'line_present';
      else continue;
    } else if (mode === 'manual') state = 'manual';
    else if (mode === 'update') state = 'update';
    else if (r && want && r.applied.includes(want)) state = 'confirmed';
    else if (!online(row.id)) state = 'offline';
    else if (r && nxt && cur && r.applied.includes(cur)) state = 'old';
    else state = 'waiting';
    out.push({ peerId: row.id, name: row.name, mode, state, online: online(row.id) });
  }
  return out;
}

/**
 * A renewal is over once every switched-on gateway that applies the key itself confirmed the new one — and every
 * registered line (Docker/Synology, devices, agents) has it (rotation.js).
 */
function maybeFinishRotation() {
  return require('./rotation').maybeFinish();
}

/** The registered line of a Docker/Synology gateway is not wanted any more (switched off, gateway gone). */
function markManualLine(peerId, why) {
  try {
    const lines = require('./lines');
    const r = lines.get(lines.OWNER, targetId(peerId));
    if (r) lines.setState(r.id, 'line_present', { error: why });
  } catch (e) { logger.debug({ err: e.message }, 'gateway ssh manual line not marked'); }
}

/**
 * The gateway peer changed (services/peers.js): deleted → its sessions end, its pinned host key goes (a new gateway
 * under the same id must not inherit it), a registered line stays listed as „Zeile noch vorhanden“; disabled → its
 * sessions end; renamed / enabled → the plugin hears it. `before`: the row before (name, enabled), `after`: null when deleted.
 */
function peerChanged(before, after) {
  if (!before || before.peer_type !== 'gateway') return;
  const id = Number(before.id);
  const hooks = require('./hooks');
  try {
    if (!after) {
      try { require('./access').endFor(id, 'gateway_deleted'); } catch { /* none open */ }
      try { db().prepare('DELETE FROM remote_host_keys WHERE plugin_id = ? AND target_id = ?').run(OWNER, targetId(id)); } catch { /* table missing */ }
      markManualLine(id, 'gateway_gone');
      hooks.gateway(id, 'gateway_deleted', { name: before.name });
      return;
    }
    if ((before.enabled ? 1 : 0) !== (after.enabled ? 1 : 0)) {
      if (!after.enabled) { try { require('./access').endFor(id, 'gateway_disabled'); } catch { /* none open */ } }
      hooks.gateway(id, after.enabled ? 'gateway_enabled' : 'gateway_disabled', { name: after.name });
    }
    if (before.name !== after.name) hooks.gateway(id, 'renamed', { name: after.name });
  } catch (e) { logger.debug({ err: e.message }, 'gateway ssh: peer change not handled'); }
}

// ─── The card on the gateway page ──────────────────────────────────────

function lastSession(peerId) {
  try {
    const r = db().prepare(`SELECT s.id, s.user_id, s.started_at, s.ended_at, s.duration_seconds, s.status, s.recording_id, s.end_reason, u.username, u.display_name
      FROM remote_sessions s LEFT JOIN users u ON u.id = s.user_id WHERE s.plugin_id = ? AND s.target_id = ? AND s.engine != 'files' ORDER BY s.id DESC LIMIT 1`).get(OWNER, targetId(peerId));
    if (!r) return null;
    let rec = null;
    if (r.recording_id) {
      const rr = db().prepare("SELECT id, status FROM remote_recordings WHERE id = ? AND plugin_id = ?").get(r.recording_id, OWNER);
      rec = rr && rr.status === 'ready' ? rr.id : null;
    }
    const iso = (v) => (v ? new Date(String(v).replace(' ', 'T') + 'Z').toISOString() : null);
    return { id: r.id, startedAt: iso(r.started_at), endedAt: iso(r.ended_at), durationSeconds: r.duration_seconds, active: r.status === 'active',
      user: r.display_name || r.username || null, recordingId: rec, endReason: r.end_reason || null };
  } catch { return null; }
}

/** Everything the card „Fernwartung per SSH“ shows. No secret, no address. */
function view(peerId) {
  const row = gatewayRow(peerId);
  if (!row) throw new keys.GatewaySshError('not_found', 'gateway not found');
  const tel = telemetryOf(row);
  const st = settingsOf(row.id);
  const r = reported(tel);
  const s = keys.state();
  const mode = modeOf(row, tel);
  const pin = pinOf(row.id);
  const which = (fp) => (s.next && fp === 'SHA256:' + s.next.fingerprint ? 'next' : (s.current && fp === 'SHA256:' + s.current.fingerprint ? 'current' : 'old'));
  let rec = { available: false, reason: 'no_drive' };
  try { const a = require('../remote/recordings').available(); rec = { available: a.available, reason: a.reason }; } catch { /* no drive */ }
  return {
    peerId: row.id, name: row.name,
    allowed: keys.enabled(),
    key: s.current ? { fingerprint: 'SHA256:' + s.current.fingerprint, readable: keys.readable(s.current), rotating: !!s.next } : null,
    mode, platform: platformOf(row, tel),
    update: mode === 'update' ? { reason: updateReason(row, tel), minVersion: MIN_VERSION, imageVersion: imageVersionOf(tel),
      ...(platformOf(row, tel) === 'rpi' ? { hostParts: require('../gatewayHostParts').info(tel) } : {}) } : null,
    enabled: st.enabled, user: mode === 'manual' ? st.user : 'gcadmin',
    online: online(row.id),
    reported: r ? { state: r.state, sshd: r.sshd, listen: r.listen, ownKeys: r.ownKeys, error: r.error, at: r.at, applied: r.applied.map(which) } : null,
    linePresent: !!(r && r.applied.length && (!st.enabled || !keys.enabled() || !s.current)),
    hostKey: pin ? { alg: pin.alg, fingerprint: 'SHA256:' + pin.sha256, source: pin.source, pinnedAt: pin.pinnedAt } : null,
    line: mode === 'manual' ? manualLine() : null,
    lastSession: lastSession(row.id),
    recording: rec,
    files: keys.filesAllowed(),
    canOpen: !!(st.enabled && keys.enabled() && s.current && keys.readable(s.current) && mode !== 'update' && (mode === 'manual' ? !!st.user : true)),
  };
}

module.exports = {
  CAPABILITY, MIN_VERSION, targetId, gatewayRow, telemetryOf, vpnIp, reported, modeOf, updateReason, upgradeReason, imageVersionOf, platformOf, settingsOf, normalizeSettings, configPayload, usernameOf, manualLine,
  manualLines, set, onHeartbeat, writePin, pinOf, usage, maybeFinishRotation, markManualLine, peerChanged, view, lastSession, online,
};
