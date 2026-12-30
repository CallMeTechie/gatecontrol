'use strict';

// Device codes for the Linux agent, issued by a plugin (gc.remote version 9, docs/plugins.md "Remote access"):
// „Linux-Gerät mit Agent“ of the plugin "Fernzugriff" shows the command with a code and follows it live.
//
//   enrollment.create({ actorId, userId, name }) → { ticket, code, expiresAt, url }
//   enrollment.status(ticket)                    → { state: waiting | redeemed | expired | revoked, peerId, peerName, vpnIp,
//                                                    handshakeAt, tokenDeviceId, platform, expiresAt }
//   enrollment.revoke(ticket)                    → { revoked, state }
//
// The code is a normal device code of services/clientEnrollment.js (10 minutes, once, the scopes of the app, the
// peer created on redeem for `userId`), redeemed by `gatecontrol-agent enroll <url> <code>` (POST /api/v1/client/enroll).
// Only an enabled administrator whose request to the plugin is in flight may have one made (like requireAdminSession
// for POST /api/v1/enrollment) — for himself or for another person. The plugin keeps the ticket, never the code.

const crypto = require('node:crypto');

class EnrollmentError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

const TICKET_RE = /^ce_[0-9a-f]{32}$/;
const PER_PLUGIN_OPEN_MAX = 50;
// a redeem that has begun may take this long; its code neither expires meanwhile nor is it free for another
const REDEEM_MS = 60000;

function db() { return require('../../db/connection').getDb(); }

function idOf(v, what) {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw new EnrollmentError('invalid', `${what}: a user id`);
  return n;
}

/** The address the agent enrolls at: the origin of GC_BASE_URL. */
function serverUrl() {
  const config = require('../../../config/default');
  try { return new URL(config.app.baseUrl).origin; } catch { return null; }
}

function ticketOf(v) {
  if (typeof v !== 'string' || !TICKET_RE.test(v)) throw new EnrollmentError('invalid', 'ticket: ce_<32 hex>');
  return v;
}

function rowOf(pluginId, ticket) {
  const r = db().prepare('SELECT * FROM client_enrollment_codes WHERE ticket = ? AND ticket_plugin = ?').get(ticketOf(ticket), pluginId);
  if (!r) throw new EnrollmentError('not_found', 'no such ticket of this plugin');
  return r;
}

const redeeming = (r, now = Date.now()) => r.consumed_at != null && r.token_id == null && r.revoked_at == null && now - Number(r.consumed_at) < REDEEM_MS;

function stateOf(r, now = Date.now()) {
  if (r.revoked_at != null) return 'revoked';
  if (r.consumed_at != null && r.token_id != null) return 'redeemed';
  if (Number(r.expires_at) <= now && !redeeming(r, now)) return 'expired';
  return 'waiting';
}

const CODE_ERRORS = {
  user_not_found: 'not_found', user_disabled: 'user_disabled', no_valid_scopes: 'no_client_access', name_too_long: 'invalid',
};

/** gc.remote.enrollment.create({ actorId, userId, name? }) → { ticket, code, expiresAt, url } */
function create(plugin, a) {
  const o = a && typeof a === 'object' ? a : {};
  const actorId = idOf(o.actorId, 'actorId');
  const userId = o.userId == null ? actorId : idOf(o.userId, 'userId');
  if (o.name != null && (typeof o.name !== 'string' || o.name.length > 100)) throw new EnrollmentError('invalid', 'name: at most 100 characters');
  const actor = db().prepare('SELECT role, enabled FROM users WHERE id = ?').get(actorId);
  if (!actor || actor.enabled !== 1 || actor.role !== 'admin' || !require('../plugins/personContext').has(plugin.id, actorId)) {
    throw new EnrollmentError('forbidden', 'only an administrator, in a request of his to this plugin');
  }
  const r = issue(plugin.id, { userId, name: o.name, actorId });
  return { ticket: r.ticket, code: r.code, expiresAt: r.expiresAt, url: serverUrl() };
}

/** Who stands in the log: a plugin, or the core itself (an issuer no plugin can be called: „#assistant“). */
const sourceOf = (id) => (id.startsWith('#') ? id.slice(1) : 'plugin:' + id);

/** The code itself, whoever may ask for it was checked before → { ticket, code, expiresAt } */
function issue(pluginId, { userId, name = null, scopes = undefined, machineBinding = false, actorId = null }) {
  const ce = require('../clientEnrollment');
  ce.purgeExpired(db());
  const open = db().prepare('SELECT COUNT(*) AS c FROM client_enrollment_codes WHERE ticket_plugin = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?')
    .get(pluginId, Date.now()).c;
  if (open >= PER_PLUGIN_OPEN_MAX) throw new EnrollmentError('limit', `at most ${PER_PLUGIN_OPEN_MAX} open codes per plugin`);
  const ticket = 'ce_' + crypto.randomBytes(16).toString('hex');
  let r;
  try {
    r = ce.createCode({ userId, name: name && name.trim() ? name.trim() : null, scopes, machineBinding, ticket: { id: ticket, pluginId }, logSource: sourceOf(pluginId), actorId });
  } catch (e) {
    const code = e && CODE_ERRORS[e.code];
    if (code) throw new EnrollmentError(code, e.code);
    throw e;
  }
  return { ticket, code: r.code, expiresAt: new Date(r.expiresAt).toISOString() };
}

/** gc.remote.enrollment.status(ticket) → { state, peerId, peerName, vpnIp, handshakeAt, tokenDeviceId, platform, expiresAt } */
function status(plugin, ticket) {
  const r = rowOf(plugin.id, ticket);
  const state = stateOf(r);
  const out = { state, peerId: null, peerName: null, vpnIp: null, handshakeAt: null, tokenDeviceId: null, platform: null, expiresAt: new Date(Number(r.expires_at)).toISOString() };
  if (state !== 'redeemed') return out;
  out.platform = r.redeemed_platform || null;
  return deviceOf(out, r.token_id, r.redeemed_peer_id, Number(r.consumed_at));
}

/** What a used code made, as it is now, into `out`. */
function deviceOf(out, tokenId, peerId, since) {
  // a revoked token is deleted (tokens.revoke)
  const tok = db().prepare('SELECT id FROM api_tokens WHERE id = ?').get(tokenId);
  out.tokenDeviceId = tok ? tok.id : null;
  if (peerId != null) {
    const p = db().prepare('SELECT id, name, allowed_ips, latest_handshake FROM peers WHERE id = ?').get(peerId);
    if (p) {
      out.peerId = p.id;
      out.peerName = p.name;
      const ip = String(p.allowed_ips || '').split(',')[0].split('/')[0].trim();
      out.vpnIp = require('node:net').isIP(ip) ? ip : null;
      const hs = Number(p.latest_handshake);
      // only a handshake after the redeem says the agent's tunnel is up
      out.handshakeAt = Number.isFinite(hs) && hs > 0 && hs * 1000 >= since - 5000 ? new Date(hs * 1000).toISOString() : null;
    }
  }
  return out;
}

/**
 * gc.remote.enrollment.revoke(ticket) → { revoked, state } — a waiting code dies; a redeemed one stays as it is. One that is
 * being redeemed this very moment dies as well: redeemCode() looks once more before it hands anything out.
 */
function revoke(plugin, ticket) {
  const r = rowOf(plugin.id, ticket);
  const state = stateOf(r);
  if (state !== 'waiting' && !(state === 'expired' && r.consumed_at != null)) return { revoked: false, state };
  const now = Date.now();
  const u = db().prepare('UPDATE client_enrollment_codes SET revoked_at = ?, expires_at = ? WHERE code_hash = ? AND token_id IS NULL AND revoked_at IS NULL')
    .run(now, now, r.code_hash);
  if (!u.changes) return { revoked: false, state: stateOf(db().prepare('SELECT * FROM client_enrollment_codes WHERE code_hash = ?').get(r.code_hash)) };
  try {
    require('../activity').log('client_enrollment_revoked', plugin.id.startsWith('#') ? 'Setup code withdrawn' : `Setup code withdrawn by plugin "${plugin.id}"`, {
      source: sourceOf(plugin.id), severity: 'info', details: { plugin: plugin.id, userId: r.user_id },
    });
  } catch { /* best-effort */ }
  return { revoked: true, state: 'revoked' };
}

// ─── For the core itself (services/assistant/plans/actions/plugin.js), not part of gc.remote ───

/** The plan notes what the code made: the row of a code goes after a day, the access stays. known: { ticket, token?, peer? } */
function look(pluginId, known) {
  try { return status({ id: pluginId }, known.ticket); } catch (e) { if (!(e instanceof EnrollmentError) || e.code !== 'not_found' || !known.peer) throw e; }
  const out = deviceOf({ state: 'redeemed', peerId: null, peerName: null, vpnIp: null, handshakeAt: null, tokenDeviceId: null, platform: null, expiresAt: null }, known.token, known.peer, 0);
  // the token only as long as it is the one of this device
  const t = out.tokenDeviceId ? db().prepare('SELECT peer_id FROM api_tokens WHERE id = ?').get(out.tokenDeviceId) : null;
  if (!t || t.peer_id !== known.peer) out.tokenDeviceId = null;
  return out;
}

/** Has somebody begun to redeem it, and it is not through? */
function busyRow(pluginId, ticket) {
  const r = db().prepare('SELECT consumed_at, token_id FROM client_enrollment_codes WHERE ticket = ? AND ticket_plugin = ?').get(String(ticket), pluginId);
  return !!r && r.consumed_at != null && r.token_id == null;
}

/** Is the code being redeemed this very moment? */
function busy(pluginId, ticket) {
  const r = db().prepare('SELECT consumed_at, token_id, revoked_at FROM client_enrollment_codes WHERE ticket = ? AND ticket_plugin = ?').get(String(ticket), pluginId);
  return !!r && redeeming(r);
}

/**
 * The access of a ticket closes: a waiting code dies; what a used one made is locked, not deleted — its token goes, its
 * VPN device is switched off. In the database at once; `closed` is for the running VPN interface. → { made, closed }
 */
function close(pluginId, known) {
  const nothing = { made: false, closed: Promise.resolve() };
  let st;
  try { st = look(pluginId, known); } catch { return nothing; }
  if (st.state !== 'redeemed') {
    // also in the middle of being redeemed, however long that takes: nothing comes of it any more
    const under = busyRow(pluginId, known.ticket);
    revoke({ id: pluginId }, known.ticket);
    return { made: under, closed: Promise.resolve() };
  }
  if (st.tokenDeviceId) require('../tokens').revoke(st.tokenDeviceId, null, { source: 'assistant' });
  const p = st.peerId ? db().prepare('SELECT enabled FROM peers WHERE id = ?').get(st.peerId) : null;
  return { made: true, closed: p && p.enabled === 1 ? Promise.resolve(require('../peers').toggle(st.peerId)) : Promise.resolve() };
}

module.exports = { create, status, revoke, issue, look, busy, close, EnrollmentError, TICKET_RE };
