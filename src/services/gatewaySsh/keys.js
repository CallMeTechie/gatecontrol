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
// Settings rows (public data only — no secret): gateway_ssh.enabled ('true' | 'false', default off) and
// gateway_ssh.keys (JSON { current, next, rotatedAt } with handle, fingerprint, publicKey, createdAt, createdBy).

const settings = require('../settings');
const vault = require('../remote/vault');
const sshkeys = require('../remote/sshkeys');
const logger = require('../../utils/logger');

const OWNER = 'core:gateway-ssh';
const COMMENT = 'gatecontrol:server';
const K_ENABLED = 'gateway_ssh.enabled';
const K_KEYS = 'gateway_ssh.keys';
const REMIND_DAYS = 365;
const LABEL = 'GateControl-SSH-Schlüssel';

class GatewaySshError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

function activity(type, message, details, { ip = null, severity = 'info' } = {}) {
  try { require('../activity').log(type, message, { source: 'admin', severity, ipAddress: ip, details }); } catch (e) { logger.debug({ err: e.message }, 'gateway ssh activity not written'); }
}

function enabled() { return settings.get(K_ENABLED, 'false') === 'true'; }

function setEnabled(on, { user = null, ip = null } = {}) {
  if (typeof on !== 'boolean') throw new GatewaySshError('invalid', 'enabled: true or false');
  const was = enabled();
  settings.set(K_ENABLED, on ? 'true' : 'false');
  if (was !== on) {
    activity(on ? 'gateway_ssh_allowed' : 'gateway_ssh_disallowed', on ? 'SSH remote maintenance of gateways allowed' : 'SSH remote maintenance of gateways switched off', { user }, { ip });
    notifyAll();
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
  // open sessions with the key end now
  try { require('./access').endAll('key_revoked'); } catch (e) { logger.debug({ err: e.message }, 'gateway ssh sessions not ended'); }
  notifyAll();
  return view();
}

/** The public lines the gateways get (current, and next during a renewal). */
function publicLines() {
  const s = state();
  return [s.current, s.next].filter(Boolean).map((e) => e.publicKey);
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
  return { enabled: enabled(), key: entryView(s.current), next: entryView(s.next), rotatedAt: s.rotatedAt, remindDays: REMIND_DAYS };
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
  OWNER, COMMENT, GatewaySshError, enabled, setEnabled, state, generate, rotate, finishRotation, revoke, publicLines, privateKeyFor, view, readable, REMIND_DAYS,
};
