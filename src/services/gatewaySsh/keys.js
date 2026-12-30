'use strict';

// „GateControl-SSH-Schlüssel“ (docs/feature-gateway-ssh.md): ONE ed25519 key per server for the remote maintenance
// of the gateways — a core function, not part of the plugin "Fernzugriff".
//
//   * The private half lives in the core's key vault (remote_vault, AES-256-GCM with the server key) under the
//     reserved owner `core:gateway-ssh`. A plugin id can never be that (plugin ids have no ":"), so no plugin
//     lists, reads or deletes it through gc.remote.vault.*. It is never shown, exported, downloaded or logged;
//     privateKeyFor() hands it to the terminal of the core (term.js, ssh2) and to nothing else.
//   * Visible: the fingerprint and the public line ("ssh-ed25519 AAAA… gatecontrol:server").
//   * Erneuern (rotation): a second key `next`; the gateways get both lines; once every switched-on gateway that
//     applies the key itself reported the new fingerprint (heartbeat), `next` becomes `current` and the old private
//     key is deleted. "Jetzt abschließen" finishes it at once.
//   * Widerrufen: both private keys are deleted at once — nobody can log in with them any more; the lines leave the
//     gateways with their next config pull (worthless until then).
//
// Settings rows (public data only — no secret): gateway_ssh.enabled ('true' | 'false', default off),
// gateway_ssh.keys (JSON { current, next, rotatedAt } with handle, fingerprint, publicKey, createdAt, createdBy),
// gateway_ssh.remote („Auch im Fernzugriff verwenden“, default on — only in force while gateway_ssh.enabled) and
// gateway_ssh.share („Gateways im Fernzugriff freigeben“: non-administrators may open a gateway through the plugin,
// default off) and gateway_ssh.files („Dateien auf Gateways erlauben“: the file area beside the terminal of a gateway and
// by itself, docs/feature-ssh-files.md; default off, for administrators too).
//
// The key in the plugin „Fernzugriff“ (gc.remote version 11, coreKey.js): the plugin only ever holds the reserved
// reference `gc:server`; the terminal of the core puts the private key in when it connects, and only for a target the
// core registered (lines.js) whose host key is pinned. A renewal reaches every line (rotation.js).

const settings = require('../settings');
const vault = require('../remote/vault');
const sshkeys = require('../remote/sshkeys');
const logger = require('../../utils/logger');

const OWNER = 'core:gateway-ssh';
const COMMENT = 'gatecontrol:server';
const K_ENABLED = 'gateway_ssh.enabled';
const K_KEYS = 'gateway_ssh.keys';
const K_REMOTE = 'gateway_ssh.remote';
const K_SHARE = 'gateway_ssh.share';
const K_FILES = 'gateway_ssh.files';
// a renewal that runs longer than this gets a note on the card (most targets have the new key after minutes)
const ROTATION_NOTE_DAYS = 14;
const REMIND_DAYS = 365;
const LABEL = 'GateControl-SSH-Schlüssel';

class GatewaySshError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

function activity(type, message, details, { ip = null, severity = 'info' } = {}) {
  try { require('../activity').log(type, message, { source: 'admin', severity, ipAddress: ip, details }); } catch (e) { logger.debug({ err: e.message }, 'gateway ssh activity not written'); }
}

function enabled() { return settings.get(K_ENABLED, 'false') === 'true'; }

/** „Auch im Fernzugriff verwenden“ as set (default on). */
function remoteSetting() { return settings.get(K_REMOTE, 'true') !== 'false'; }

/** May the plugin „Fernzugriff“ use the key now? (remote maintenance allowed, the switch on, a key there) */
function remoteAllowed() { return enabled() && remoteSetting() && !!state().current; }

/** „Gateways im Fernzugriff freigeben“ (default off): non-administrators may open a gateway through the plugin. */
function shareAllowed() { return settings.get(K_SHARE, 'false') === 'true'; }

/** „Dateien auf Gateways erlauben“ (default off). */
function filesAllowed() { return settings.get(K_FILES, 'false') === 'true'; }

function setFiles(on, { user = null, ip = null } = {}) {
  if (typeof on !== 'boolean') throw new GatewaySshError('invalid', 'files: true or false');
  const was = filesAllowed();
  settings.set(K_FILES, on ? 'true' : 'false');
  if (was !== on) {
    activity(on ? 'gateway_ssh_files_allowed' : 'gateway_ssh_files_disallowed', on ? 'Files on gateways allowed' : 'Files on gateways switched off', { user }, { ip, severity: on ? 'warning' : 'info' });
    // transfers under way end now, a terminal stays
    if (!on) { try { require('./access').endFiles('not_allowed'); } catch (e) { logger.warn({ err: e.message }, 'file areas of gateways not ended'); } }
  }
  return on;
}

function hooks() { return require('./hooks'); }

/** Sessions of plugins that use the key end (key revoked, use in the plugin switched off). */
function endPluginSessions(reason) {
  try { require('../remote/sessions').endCoreKey(reason); } catch (e) { logger.debug({ err: e.message }, 'core key sessions not ended'); }
}

function setRemote(on, { user = null, ip = null } = {}) {
  if (typeof on !== 'boolean') throw new GatewaySshError('invalid', 'remote: true or false');
  const was = remoteSetting();
  settings.set(K_REMOTE, on ? 'true' : 'false');
  if (was !== on) {
    activity(on ? 'gateway_ssh_remote_allowed' : 'gateway_ssh_remote_disallowed', on ? 'GateControl SSH key may be used in the plugin "Fernzugriff"' : 'GateControl SSH key no longer used in the plugin "Fernzugriff"', { user }, { ip });
    if (!on) endPluginSessions('not_allowed');
    hooks().coreKey(on ? 'allowed' : 'not_allowed');
  }
  return on;
}

function setShare(on, { user = null, ip = null } = {}) {
  if (typeof on !== 'boolean') throw new GatewaySshError('invalid', 'share: true or false');
  const was = shareAllowed();
  settings.set(K_SHARE, on ? 'true' : 'false');
  if (was !== on) {
    activity(on ? 'gateway_ssh_share_allowed' : 'gateway_ssh_share_disallowed', on ? 'Gateways may be shared with people in the plugin "Fernzugriff"' : 'Gateways no longer shared in the plugin "Fernzugriff"', { user }, { ip, severity: on ? 'warning' : 'info' });
    // a person who is no administrator loses an open session now
    if (!on) { try { require('./access').endShared('share_off'); } catch (e) { logger.debug({ err: e.message }, 'shared gateway sessions not ended'); } }
    hooks().allGateways('share_changed');
  }
  return on;
}

function setEnabled(on, { user = null, ip = null } = {}) {
  if (typeof on !== 'boolean') throw new GatewaySshError('invalid', 'enabled: true or false');
  const was = enabled();
  settings.set(K_ENABLED, on ? 'true' : 'false');
  if (was !== on) {
    activity(on ? 'gateway_ssh_allowed' : 'gateway_ssh_disallowed', on ? 'SSH remote maintenance of gateways allowed' : 'SSH remote maintenance of gateways switched off', { user }, { ip });
    if (!on) {
      try { require('./access').endAll('not_allowed'); } catch (e) { logger.debug({ err: e.message }, 'gateway ssh sessions not ended'); }
      endPluginSessions('not_allowed');
    }
    notifyAll();
    hooks().allGateways(on ? 'allowed' : 'not_allowed');
    hooks().coreKey(on ? 'allowed' : 'not_allowed');
  }
  return on;
}

const SHA_RE = /^[A-Za-z0-9+/]{43}$/;
const PUB_RE = /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43} gatecontrol:server$/;

function cleanEntry(e) {
  if (!e || typeof e !== 'object' || !vault.isHandle(e.handle) || !SHA_RE.test(String(e.fingerprint || '')) || !PUB_RE.test(String(e.publicKey || ''))) return null;
  return {
    handle: e.handle, fingerprint: e.fingerprint, publicKey: e.publicKey,
    createdAt: typeof e.createdAt === 'string' ? e.createdAt.slice(0, 40) : null,
    createdBy: typeof e.createdBy === 'string' ? e.createdBy.slice(0, 120) : null,
  };
}

/** { current, next, rotatedAt } — public data only. */
function state() {
  let raw = null;
  try { raw = JSON.parse(settings.get(K_KEYS, 'null')); } catch { raw = null; }
  const o = raw && typeof raw === 'object' ? raw : {};
  return { current: cleanEntry(o.current), next: cleanEntry(o.next), rotatedAt: typeof o.rotatedAt === 'string' ? o.rotatedAt.slice(0, 40) : null };
}

function save(s) {
  settings.set(K_KEYS, JSON.stringify({ current: s.current || null, next: s.next || null, rotatedAt: s.rotatedAt || null }));
}

/** Can the server still read the private half? (another GC_ENCRYPTION_KEY after a restore: no) */
function readable(entry) {
  if (!entry) return false;
  const m = vault.info(OWNER, entry.handle);
  return !!(m && m.readable && m.has.privateKey);
}

function newKey(user) {
  const pair = sshkeys.generateEd25519(COMMENT);
  const meta = vault.storeKeyPair(OWNER, { label: LABEL, username: 'gcadmin', privateKey: pair.privateKey, publicKey: pair.publicKey, fingerprint: pair.fingerprint });
  return { handle: meta.handle, fingerprint: pair.fingerprint.sha256, publicKey: pair.publicKey, createdAt: new Date().toISOString(), createdBy: user || null };
}

/** „Jetzt erzeugen“ — only when there is no key (a second click is answered with the existing one). */
function generate({ user = null, ip = null } = {}) {
  const s = state();
  if (s.current && readable(s.current)) return view();
  // an unreadable key (restore with another server key): „Neu erzeugen“ replaces it
  if (s.current) dropEntries([s.current, s.next]);
  const current = newKey(user);
  save({ current, next: null, rotatedAt: null });
  activity('gateway_ssh_key_created', `GateControl SSH key created (SHA256:${current.fingerprint})`, { fingerprint: current.fingerprint, user }, { ip });
  notifyAll();
  hooks().allGateways('key_created');
  hooks().coreKey('created');
  return view();
}

/** „Erneuern …“ — a second key; the old one stays valid until every gateway confirmed the new one. */
function rotate({ user = null, ip = null } = {}) {
  const s = state();
  if (!s.current) throw new GatewaySshError('no_key', 'there is no key to renew');
  if (s.next) throw new GatewaySshError('rotation_running', 'a renewal is already running');
  if (!readable(s.current)) throw new GatewaySshError('unreadable', 'the key cannot be read with this server key — create a new one');
  const next = newKey(user);
  save({ ...s, next });
  activity('gateway_ssh_key_rotation_started', `GateControl SSH key renewal started (new SHA256:${next.fingerprint})`, { old: s.current.fingerprint, new: next.fingerprint, user }, { ip });
  notifyAll();
  hooks().coreKey('started');
  // the lines outside the gateways (Docker/Synology, devices, older agents): logged in with the old key, both put in
  try { require('./rotation').kick(); } catch (e) { logger.debug({ err: e.message }, 'gateway ssh rotation job not started'); }
  return view();
}

function dropEntries(list) {
  for (const e of list) { if (e) { try { vault.remove(OWNER, e.handle); } catch (err) { logger.warn({ err: err.message }, 'gateway ssh key not removed from the vault'); } } }
}

/** The renewal is over: next → current, the old private key is deleted at once. */
function finishRotation({ user = null, ip = null, forced = false } = {}) {
  const s = state();
  if (!s.next) throw new GatewaySshError('no_rotation', 'no renewal is running');
  dropEntries([s.current]);
  save({ current: s.next, next: null, rotatedAt: new Date().toISOString() });
  activity('gateway_ssh_key_rotated', `GateControl SSH key renewed (SHA256:${s.next.fingerprint})${forced ? ' — finished by hand' : ''}`,
    { old: s.current ? s.current.fingerprint : null, new: s.next.fingerprint, forced, user }, { ip });
  notifyAll();
  hooks().allGateways('key_rotated');
  hooks().coreKey('finished');
  // a second run takes the old line out everywhere (only the new one stays)
  try { require('./rotation').kick(); } catch (e) { logger.debug({ err: e.message }, 'gateway ssh rotation job not started'); }
  return view();
}

/** „Widerrufen …“: both private keys are deleted now — no login with them is possible any more. */
function revoke({ user = null, ip = null } = {}) {
  const s = state();
  if (!s.current && !s.next) throw new GatewaySshError('no_key', 'there is no key');
  dropEntries([s.current, s.next]);
  save({ current: null, next: null, rotatedAt: null });
  activity('gateway_ssh_key_revoked', `GateControl SSH key revoked (SHA256:${s.current ? s.current.fingerprint : s.next.fingerprint}) — the private key is deleted`,
    { fingerprints: [s.current, s.next].filter(Boolean).map((e) => e.fingerprint), user }, { ip, severity: 'warning' });
  // open sessions with the key end now — the core's and those of plugins that used it (gc:server)
  try { require('./access').endAll('key_revoked'); } catch (e) { logger.debug({ err: e.message }, 'gateway ssh sessions not ended'); }
  endPluginSessions('key_revoked');
  // every line that is still somewhere is worthless now: the list says so („Zeile noch vorhanden“)
  try { require('./lines').markAll('line_present'); } catch (e) { logger.debug({ err: e.message }, 'core key lines not marked'); }
  notifyAll();
  hooks().allGateways('key_revoked');
  hooks().coreKey('revoked');
  return view();
}

/** The public lines the gateways get (current, and next during a renewal). */
function publicLines() {
  const s = state();
  return [s.current, s.next].filter(Boolean).map((e) => e.publicKey);
}

/** The fingerprints (SHA256:…) of the keys in force: current, and next during a renewal. */
function fingerprints() {
  const s = state();
  return [s.current, s.next].filter(Boolean).map((e) => 'SHA256:' + e.fingerprint);
}

/**
 * CORE ONLY — the newest key a target holds (`applied`, its fingerprints), and only such a key: no fallback to a key
 * the target never got (the terminal of a plugin target, coreKey.js). → { privateKey, fingerprint } | null
 */
function privateKeyStrict(appliedFingerprints) {
  const applied = Array.isArray(appliedFingerprints) ? appliedFingerprints : [];
  const s = state();
  const entry = [s.next, s.current].filter(Boolean).find((e) => applied.includes('SHA256:' + e.fingerprint));
  if (!entry) return null;
  const sec = vault.resolve(OWNER, entry.handle);
  if (!sec || !sec.privateKey) return null;
  return { privateKey: sec.privateKey, fingerprint: entry.fingerprint };
}

/** CORE ONLY — the private key of one fingerprint (SHA256:…) or null (the renewal's test of the new key). */
function privateKeyOf(fp) {
  return privateKeyStrict([fp]);
}

/**
 * CORE ONLY — the private key for one gateway: the newest key the gateway confirmed (during a renewal the old one
 * until it applied the new one). Never through an API, never logged. → { privateKey, fingerprint } | null
 */
function privateKeyFor(appliedFingerprints) {
  const s = state();
  const applied = Array.isArray(appliedFingerprints) ? appliedFingerprints : null;
  const order = [s.next, s.current].filter(Boolean);
  const pick = applied ? order.find((e) => applied.includes('SHA256:' + e.fingerprint)) : s.current;
  const entry = pick || s.current;
  if (!entry) return null;
  const sec = vault.resolve(OWNER, entry.handle);
  if (!sec || !sec.privateKey) return null;
  return { privateKey: sec.privateKey, fingerprint: entry.fingerprint };
}

function entryView(e) {
  if (!e) return null;
  const age = e.createdAt ? Math.max(0, Math.floor((Date.now() - Date.parse(e.createdAt)) / 86400000)) : null;
  return {
    type: 'ed25519', fingerprint: 'SHA256:' + e.fingerprint, publicKey: e.publicKey, createdAt: e.createdAt, createdBy: e.createdBy,
    readable: readable(e), ageDays: age, remind: age !== null && age >= REMIND_DAYS,
  };
}

/** What the card „GateControl-SSH-Schlüssel“ shows. No secret. */
function view() {
  const s = state();
  const nextView = entryView(s.next);
  if (nextView) nextView.note = nextView.ageDays !== null && nextView.ageDays >= ROTATION_NOTE_DAYS;
  return {
    enabled: enabled(), remote: remoteSetting(), share: shareAllowed(), files: filesAllowed(), key: entryView(s.current), next: nextView, rotatedAt: s.rotatedAt,
    remindDays: REMIND_DAYS, rotationNoteDays: ROTATION_NOTE_DAYS,
  };
}

/** Every gateway pulls its config anew (the lines changed). */
function notifyAll() {
  try {
    const ids = require('../../db/connection').getDb().prepare("SELECT id FROM peers WHERE peer_type = 'gateway' AND enabled = 1").all().map((r) => r.id);
    const gw = require('../gateways');
    for (const id of ids) gw.notifyConfigChanged(id).catch(() => {});
  } catch (e) { logger.debug({ err: e.message }, 'gateway ssh: config push not sent'); }
}

module.exports = {
  OWNER, COMMENT, GatewaySshError, enabled, setEnabled, remoteSetting, remoteAllowed, setRemote, shareAllowed, setShare, filesAllowed, setFiles, state, generate, rotate, finishRotation, revoke,
  publicLines, fingerprints, privateKeyFor, privateKeyStrict, privateKeyOf, view, readable, REMIND_DAYS, ROTATION_NOTE_DAYS,
};
