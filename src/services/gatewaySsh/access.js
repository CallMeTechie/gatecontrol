'use strict';

// The narrow core access of „Fernwartung per SSH“ (docs/feature-gateway-ssh.md) to the SSH terminal of the core
// (services/remote/term.js) — no plugin, no licence of „Fernzugriff“, nothing else of gc.remote:
//
//   * only the gateways of this server (their VPN address, port 22), only the GateControl SSH key, only the terminal;
//   * only enabled administrators, and before EVERY session a fresh confirmation: the person's passkey, else the code
//     of their 2FA app; only an account with neither confirms with its password;
//   * one session per gateway and administrator, 30 minutes idle, at most 8 hours (the ticket's end);
//   * every session in the activity log (gateway_ssh_started / _ended / _denied) and a notification to the
//     administrators; recorded when the recordings drive is there (on by default);
//   * the host key: pinned from the gateway's heartbeat (gateway.js) — another key blocks, there is no "connect
//     anyway"; only a gateway that never reported one asks the person once (trust on first use with a confirmation).
//
// Tickets are made by sessions.createCore (owner core:gateway-ssh); term.js asks connect() for endpoint, key and
// host key policy when the connection is made. The private key is resolved only there and never leaves the core.
//
// Version 11 — a gateway opened from the plugin „Fernzugriff“ (forPlugin.js, gc.remote.gatewaySsh.open): the same core
// ticket, made without the confirmation; the session page asks for it before the first token (beginTicket /
// confirmTicket, the same methods and lock-out), then the same rules hold — one session per gateway and person (counted
// over both pages), the pinned host key, the recording, the log (with the plugin as the way in). A person who is no
// administrator only while „Gateways im Fernzugriff freigeben“ is on (the plugin checked its own rights before).

const argon2 = require('argon2');
const keys = require('./keys');
const gw = require('./gateway');
const logger = require('../../utils/logger');

const OWNER = keys.OWNER;
const IDLE_MS = 30 * 60 * 1000;
const REAUTH_TTL_MS = 2 * 60 * 1000;
const FAIL_MAX = 5;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const fails = new Map(); // userId → [ms]
// the SSH port of a gateway (22; the tests set another one on their ssh2 server)
function sshPort() { return Number.isInteger(module.exports._sshPort) ? module.exports._sshPort : 22; }

class AccessError extends Error {
  constructor(code, message, extra = {}) { super(message || code); this.code = code; Object.assign(this, extra); }
}

function db() { return require('../../db/connection').getDb(); }

function userRow(userId) {
  return db().prepare('SELECT id, username, display_name, role, enabled, password_hash FROM users WHERE id = ?').get(userId) || null;
}

function isAdmin(u) { return !!(u && u.enabled === 1 && u.role === 'admin'); }

function activity(type, message, details, { ip = null, severity = 'info', source = 'admin' } = {}) {
  try { require('../activity').log(type, message, { source, severity, ipAddress: ip, details }); } catch (e) { logger.debug({ err: e.message }, 'gateway ssh activity not written'); }
}

// ─── Re-authentication ─────────────────────────────────────────────────

/** Which confirmation this person gives: passkey (if any) > 2FA code > password (only without both). */
function methodsFor(userId) {
  let passkeys = 0;
  let available = false;
  try {
    const pk = require('../adminPasskeys');
    available = pk.isAvailable();
    passkeys = available ? pk.count(userId) : 0;
  } catch { passkeys = 0; }
  let totp = false;
  try { totp = require('../adminTwoFactor').isEnabled(userId); } catch { totp = false; }
  return { passkey: passkeys > 0, totp, password: !(passkeys > 0) && !totp };
}

function failTake(userId, now = Date.now()) {
  const list = (fails.get(userId) || []).filter((t) => now - t < FAIL_WINDOW_MS);
  fails.set(userId, list);
  return list.length < FAIL_MAX;
}
function failAdd(userId) { const l = fails.get(userId) || []; l.push(Date.now()); fails.set(userId, l); }

/**
 * Step 1 of „Terminal öffnen“: what the person confirms with → { methods, passkeyOptions? }. A passkey challenge is
 * stored in the browser session (single use, 2 minutes, bound to the gateway).
 */
async function begin(session, peerId) {
  const u = userRow(session && session.userId);
  if (!isAdmin(u)) throw new AccessError('forbidden', 'administrators only');
  precheck(peerId);
  const methods = methodsFor(u.id);
  const out = { methods };
  if (methods.passkey) {
    const { options, challenge } = await require('../adminPasskeys').beginAuthentication();
    session.gatewaySshReauth = { challenge, at: Date.now(), peerId: Number(peerId), userId: u.id };
    out.passkeyOptions = options;
  } else {
    session.gatewaySshReauth = { challenge: null, at: Date.now(), peerId: Number(peerId), userId: u.id };
  }
  return out;
}

/** Step 2: the confirmation → true, or AccessError reauth_failed / reauth_expired / reauth_locked (logged as denied). */
async function confirm(session, peerId, body, { ip = null } = {}) {
  const pending = session && session.gatewaySshReauth;
  if (session) delete session.gatewaySshReauth; // single use, also on failure
  const u = userRow(session && session.userId);
  if (!isAdmin(u)) throw new AccessError('forbidden', 'administrators only');
  return verifyConfirmation(u, peerId, pending, body, { ip });
}

/** The check of a confirmation of person `u` (pending: { challenge, at, peerId, userId }) → the method or AccessError. */
async function verifyConfirmation(u, peerId, pending, body, { ip = null, via = null } = {}) {
  const deny = (code, why) => {
    failAdd(u.id);
    const row = gw.gatewayRow(peerId);
    activity('gateway_ssh_denied', `SSH session on gateway "${row ? row.name : peerId}" refused for "${u.username}": ${why}${via ? ` (via plugin "${via}")` : ''}`,
      { peer_id: Number(peerId), peer_name: row ? row.name : null, user: u.username, userId: u.id, reason: why, ...(via ? { via, source: 'remote' } : {}) }, { ip, severity: 'warning' });
    return new AccessError(code, 'the confirmation failed');
  };
  if (!failTake(u.id)) throw deny('reauth_locked', 'too many failed confirmations');
  if (!pending || pending.userId !== u.id || pending.peerId !== Number(peerId) || Date.now() - pending.at > REAUTH_TTL_MS) throw new AccessError('reauth_expired', 'confirm again');
  const b = body && typeof body === 'object' ? body : {};
  const methods = methodsFor(u.id);
  if (methods.passkey) {
    if (!b.passkey || typeof b.passkey !== 'object' || !pending.challenge) throw deny('reauth_failed', 'passkey missing');
    let res;
    try { res = await require('../adminPasskeys').finishAuthentication({ response: b.passkey, expectedChallenge: pending.challenge }); } catch { throw deny('reauth_failed', 'passkey not verified'); }
    if (!res || !res.user || res.user.id !== u.id) throw deny('reauth_failed', 'passkey of another account');
    return 'passkey';
  }
  if (methods.totp) {
    const code = typeof b.code === 'string' ? b.code : '';
    if (!require('../adminTwoFactor').verifyCode(u.id, code)) throw deny('reauth_failed', '2FA code wrong');
    return 'totp';
  }
  const pw = typeof b.password === 'string' ? b.password : '';
  let ok = false;
  // the stored hash decides, never the input: an empty password is simply verified (and fails)
  const hash = u.password_hash && u.password_hash !== '!' ? u.password_hash : null;
  if (hash) { try { ok = await argon2.verify(hash, pw); } catch { ok = false; } }
  if (!ok) throw deny('reauth_failed', 'password wrong');
  return 'password';
}

// ─── Tickets ───────────────────────────────────────────────────────────

/** Can a session to this gateway start now? → the gateway row, or AccessError. */
function precheck(peerId) {
  const row = gw.gatewayRow(peerId);
  if (!row) throw new AccessError('not_found', 'gateway not found');
  if (!keys.enabled()) throw new AccessError('not_allowed', 'the SSH remote maintenance is switched off in the settings');
  const s = keys.state();
  if (!s.current) throw new AccessError('no_key', 'there is no GateControl SSH key');
  if (!keys.readable(s.current)) throw new AccessError('key_unreadable', 'the key cannot be read with this server key — create a new one');
  const st = gw.settingsOf(row.id);
  if (!st.enabled) throw new AccessError('switched_off', 'the remote maintenance of this gateway is switched off');
  const tel = gw.telemetryOf(row);
  const mode = gw.modeOf(row, tel);
  if (mode === 'update') throw new AccessError('not_capable', 'this gateway needs an update first');
  if (!gw.usernameOf(row.id, row, tel)) throw new AccessError('user_required', 'the account on this computer is needed');
  if (!gw.vpnIp(row)) throw new AccessError('no_address', 'the gateway has no VPN address');
  return row;
}

function activeOf(peerId, userId) {
  try {
    return db().prepare("SELECT COUNT(*) AS c FROM remote_sessions WHERE plugin_id = ? AND target_id = ? AND user_id = ? AND status = 'active'")
      .get(OWNER, gw.targetId(peerId), userId).c;
  } catch { return 0; }
}

/**
 * „Bestätigen und öffnen“: the confirmation, then a ticket of the core → { url, record }. `record`: false only
 * when the person switched it off; without the drive there is no recording (the page says so).
 */
async function open(session, peerId, body, { ip = null } = {}) {
  const row = precheck(peerId);
  const method = await confirm(session, peerId, body, { ip });
  const u = userRow(session.userId);
  if (activeOf(row.id, u.id) > 0) throw new AccessError('session_open', 'you already have a session on this gateway');
  let recordOk = false;
  try { recordOk = require('../remote/recordings').available().available; } catch { recordOk = false; }
  const wantRecord = !(body && body.record === false);
  const tel = gw.telemetryOf(row);
  let t;
  try {
    t = require('../remote/sessions').createCore({
      owner: OWNER, user: u.id, target: { id: gw.targetId(row.id), name: row.name }, record: recordOk && wantRecord,
      core: { host: gw.vpnIp(row), port: sshPort(), username: gw.usernameOf(row.id, row, tel), peerId: row.id, idleMs: IDLE_MS },
    });
  } catch (e) {
    throw new AccessError(e && e.code === 'limit' ? 'limit' : 'failed', 'no session');
  }
  logger.info({ peerId: row.id, userId: u.id, method }, 'gateway ssh: session ticket made');
  return { url: t.url, record: t.record, recordAvailable: recordOk };
}

/** May person `u` open a gateway (from the plugin when `via`)? Administrators; others only while sharing is on. */
function mayOpen(u, via) {
  if (!u || u.enabled !== 1) return false;
  if (isAdmin(u)) return true;
  return !!via && keys.shareAllowed();
}

/** Before every token: still allowed? (sessions.mint / admitTerm) → null | the reason */
function admitTicket(t) {
  try {
    const peerId = t.core && t.core.peerId;
    precheck(peerId);
    const u = userRow(t.userId);
    if (!mayOpen(u, t.core && t.core.via)) return 'forbidden';
    // a ticket of the plugin: the session page asked for the confirmation first
    if (t.core && t.core.reauth === 'page' && !t.core.reauthedAt) return 'reauth_required';
    return null;
  } catch (e) { return (e && e.code) || 'not_allowed'; }
}

// ─── The confirmation on the session page (a ticket of the plugin, version 11) ─────────

/** Step 1 on the page: what the person confirms with → { methods, passkeyOptions?, gateway, user, record } */
async function beginTicket(t) {
  if (!t || !t.core || t.core.reauth !== 'page') throw new AccessError('not_found', 'no such ticket');
  const u = userRow(t.userId);
  if (!mayOpen(u, t.core.via)) throw new AccessError('forbidden', 'not allowed');
  const row = precheck(t.core.peerId);
  const methods = methodsFor(u.id);
  const out = { methods, gateway: row.name, user: t.core.username, record: { available: t.core.recordAvailable, on: !!t.record } };
  if (methods.passkey) {
    const { options, challenge } = await require('../adminPasskeys').beginAuthentication();
    t.core.pending = { challenge, at: Date.now(), peerId: row.id, userId: u.id };
    out.passkeyOptions = options;
  } else {
    t.core.pending = { challenge: null, at: Date.now(), peerId: row.id, userId: u.id };
  }
  return out;
}

/**
 * Step 2 on the page: the confirmation → { ok, record } — the ticket may mint tokens now. One session per gateway and
 * person (counted over the gateway page and the plugin), `record: false` only when the person switched it off.
 */
async function confirmTicket(t, body, { ip = null } = {}) {
  if (!t || !t.core || t.core.reauth !== 'page') throw new AccessError('not_found', 'no such ticket');
  const pending = t.core.pending;
  t.core.pending = null; // single use, also on failure
  const u = userRow(t.userId);
  if (!mayOpen(u, t.core.via)) throw new AccessError('forbidden', 'not allowed');
  const row = precheck(t.core.peerId);
  const method = await verifyConfirmation(u, row.id, pending, body, { ip, via: t.core.via });
  if (activeOf(row.id, u.id) > 0) throw new AccessError('session_open', 'you already have a session on this gateway');
  const wantRecord = !(body && body.record === false);
  t.record = !!(t.core.recordAvailable && wantRecord);
  t.core.reauthedAt = Date.now();
  logger.info({ peerId: row.id, userId: u.id, method, via: t.core.via }, 'gateway ssh: plugin ticket confirmed');
  return { ok: true, record: t.record };
}

/** „Gateways im Fernzugriff freigeben“ switched off: sessions of people who are no administrators end. */
function endShared(reason) {
  return require('../remote/sessions').endCore(OWNER, reason, null, (t) => !isAdmin(userRow(t.userId)));
}

/**
 * term.js, when the connection is made: endpoint, the key (resolved only now) and the host key policy.
 * → { host, port, secret: { username, privateKey }, algorithms, check(fp) → 'ok'|'unpinned'|'mismatch', pin(fp) }
 */
function connect(ticket) {
  const { TermError } = require('../remote/term');
  const peerId = ticket.core.peerId;
  const row = gw.gatewayRow(peerId);
  if (!row) throw new TermError('target_not_found');
  const r = gw.reported(gw.telemetryOf(row));
  const k = keys.privateKeyFor(r ? r.applied : null);
  if (!k) throw new TermError('credential_unreadable');
  const pin = gw.pinOf(peerId);
  return {
    host: ticket.core.host, port: ticket.core.port,
    secret: { username: ticket.core.username, privateKey: k.privateKey },
    algorithms: pin && pin.alg === 'ssh-ed25519' ? { serverHostKey: ['ssh-ed25519'] } : undefined,
    check(fp) {
      const p = gw.pinOf(peerId);
      if (!p) return 'unpinned';
      if (p.alg === fp.alg && p.sha256 === fp.sha256) return 'ok';
      const u = userRow(ticket.userId);
      activity('gateway_ssh_denied', `SSH session on gateway "${row.name}" blocked: the host key does not match the pinned one`,
        { peer_id: row.id, peer_name: row.name, user: u ? u.username : null, userId: ticket.userId, reason: 'host_key_mismatch', pinned: { alg: p.alg, sha256: p.sha256 }, presented: { alg: fp.alg, sha256: fp.sha256 } },
        { severity: 'warning' });
      return 'mismatch';
    },
    pin(fp) {
      gw.writePin(peerId, fp, { source: 'trust', userId: ticket.userId });
      const u = userRow(ticket.userId);
      activity('gateway_ssh_host_key_pinned', `SSH host key of gateway "${row.name}" confirmed by "${u ? u.username : ticket.userId}" (SHA256:${fp.sha256})`,
        { peer_id: row.id, peer_name: row.name, new: { alg: fp.alg, sha256: fp.sha256 }, by: 'person', userId: ticket.userId });
    },
  };
}

// ─── Log and notification (sessions.started / end) ─────────────────────

function peerOfTarget(targetId) {
  const m = /^gw-(\d+)$/.exec(String(targetId || ''));
  return m ? Number(m[1]) : null;
}

function sessionStarted(row, { hostKey = null, via = null } = {}) {
  const peerId = peerOfTarget(row.target_id);
  const u = userRow(row.user_id);
  const name = row.target_name || `peer-${peerId}`;
  // the way in: the gateway page, or the plugin „Fernzugriff“ (source remote)
  activity('gateway_ssh_started', `SSH session on gateway "${name}" started by "${u ? u.username : row.user_id}"${row.record === 1 ? ' (recorded)' : ' (not recorded)'}${via ? ` via plugin "${via}"` : ''}`,
    { peer_id: peerId, peer_name: name, user: u ? u.username : null, userId: row.user_id, sessionId: row.id, record: row.record === 1, hostKey, ...(via ? { via, source: 'remote' } : {}) }, { ip: row.client_ip || null });
}

function sessionEnded(row, { durationSeconds, reason }) {
  const peerId = peerOfTarget(row.target_id);
  const u = userRow(row.user_id);
  const name = row.target_name || `peer-${peerId}`;
  activity('gateway_ssh_ended', `SSH session on gateway "${name}" ended (${durationSeconds}s, ${reason})`,
    { peer_id: peerId, peer_name: name, user: u ? u.username : null, userId: row.user_id, sessionId: row.id, durationSeconds, reason }, { source: 'system' });
}

function endAll(reason) { return require('../remote/sessions').endCore(OWNER, reason); }
function endFor(peerId, reason) { return require('../remote/sessions').endCore(OWNER, reason, gw.targetId(peerId)); }

/** A recording of a session on this gateway → a playback ticket for this administrator ({ url }). */
function playback(session, peerId, recordingId) {
  const u = userRow(session && session.userId);
  if (!isAdmin(u)) throw new AccessError('forbidden', 'administrators only');
  const rec = require('../remote/recordings');
  if (!/^rr_[0-9a-f]{32}$/.test(String(recordingId))) throw new AccessError('not_found', 'no such recording');
  const r = db().prepare('SELECT * FROM remote_recordings WHERE id = ? AND plugin_id = ? AND target_id = ?').get(recordingId, OWNER, gw.targetId(peerId));
  if (!r) throw new AccessError('not_found', 'no such recording');
  try { return rec.stream({ id: OWNER }, recordingId, { user: u.id }); } catch (e) { throw new AccessError((e && e.code) || 'failed', 'no playback'); }
}

function _resetForTest() { if (process.env.NODE_ENV === 'test') fails.clear(); }

module.exports = {
  _sshPort: null, sshPort, OWNER, IDLE_MS, AccessError, methodsFor, begin, confirm, open, precheck, admitTicket, mayOpen, beginTicket, confirmTicket, endShared,
  activeOf, userRow, isAdmin, connect, sessionStarted, sessionEnded, endAll, endFor, playback, _resetForTest,
};
