'use strict';

// Access withdrawn → the open remote sessions end at once (docs/feature-remote-access.md "Access withdrawn").
// The places that take access away call this: users.js (disabled, deleted, role), the directory sync (through
// users.js, tokens.js, peers.js), middleware/sessionStore.js (signed out by somebody else, a new password),
// tokens.js (a revoked API / app token), peers.js (a device disabled, deleted or expired). sessions.endWhere closes
// what belongs to it — terminals, screen relays, guacd tunnels, gateway terminals — and takes the tickets, so nothing
// connects again. What a plugin decides itself (rights, shares, groups) it ends with gc.remote.end.
//
//   person(userId, cause)        everything of this person, also the screens they share
//   signedOut(userId, exceptSid) what was opened in a browser: a device that stays signed in keeps its sessions
//   browsers(sids)               what these login sessions opened
//   signOut(sid)                 the same when the person signs out in this browser: other logins and the apps keep theirs
//   token(tokenId)               what this app device opened or shares
//   peers(ids)                   → end(): the sessions to, through and from these VPN devices. Call it before the
//                                change (it reads addresses and links that are gone afterwards), end() after it.
//   everything(cause)            a restored backup with accounts
//   check()                      the net below all of it, every 30 s: whose person or device token is gone
//
// A login that only ran out ends nothing. A failure never holds up
// the change itself: it is logged, and check() comes by.

const logger = require('../../utils/logger');

const CHECK_MS = 30000;

function db() { return require('../../db/connection').getDb(); }
function sessions() { return require('./sessions'); }
function originOf(sid) { return require('../userSessions').originOf(sid); }

function nameOf(userId) {
  try { const u = db().prepare('SELECT username FROM users WHERE id = ?').get(userId); return u ? u.username : null; } catch { return null; }
}

/** End the tickets `filter` picks; one entry in the activity log when something open was closed. → closed connections */
function endAll(filter, reason, cause, details = {}) {
  try {
    const people = new Set();
    const r = sessions().endWhere((t) => { const hit = filter(t); if (hit) people.add(t.userId); return hit; }, reason);
    if (r.ended > 0) {
      const names = [...people].map((id) => nameOf(id) || `#${id}`).join(', ');
      require('../activity').log('remote_access_ended', `Open remote sessions ended (${r.ended}, ${cause}): ${names}`, {
        source: 'system', severity: reason === 'signed_out' ? 'info' : 'warning', details: { cause, reason, sessions: r.ended, userIds: [...people], ...details },
      });
    }
    return r.ended;
  } catch (err) {
    logger.warn({ err: err.message, cause }, 'remote sessions could not be ended');
    return 0;
  }
}

function person(userId, cause) {
  const id = Number(userId);
  return endAll((t) => t.userId === id || !!(t.sender && t.sender.userId === id), 'access_revoked', cause, { userId: id });
}

function signedOut(userId, exceptSid = null) {
  const id = Number(userId);
  const own = exceptSid ? originOf(exceptSid) : null;
  // a ticket nobody opened yet and that came from nowhere known ends too: asking again makes a new one
  const stays = (from) => from.length > 0 && from.every((o) => o.startsWith('app:') || o === own);
  return endAll((t) => t.userId === id && !stays(sessions().belongsTo(t)), 'access_revoked', 'signed_out', { userId: id });
}

function browsers(sids, reason = 'access_revoked', cause = 'signed_out') {
  const set = new Set(sids.filter(Boolean).map(originOf));
  return set.size ? endAll((t) => sessions().belongsTo(t).some((o) => set.has(o)), reason, cause) : 0;
}

function signOut(sid) { return browsers([sid], 'signed_out', 'own_sign_out'); }

function token(tokenId) {
  const id = String(tokenId);
  return endAll((t) => sessions().belongsTo(t).includes('app:' + id) || !!(t.sender && String(t.sender.deviceId) === id), 'access_revoked', 'token_revoked', { tokenId: Number(tokenId) });
}

/** The own addresses of a peer row (allowed_ips '10.8.0.5/32'). */
function addressesOf(row) {
  return String(row.allowed_ips || '').split(',').map((s) => s.trim()).filter((s) => s && (!s.includes('/') || /\/(32|128)$/.test(s))).map((s) => s.split('/')[0]);
}

function peers(ids) {
  const refs = new Set();
  try {
    const list = [...new Set(ids.map(Number))];
    const marks = list.map(() => '?').join(',');
    const rows = db().prepare(`SELECT id, allowed_ips FROM peers WHERE id IN (${marks})`).all(...list);
    const peerIds = new Set(rows.map((r) => r.id));
    const ips = new Set(rows.flatMap(addressesOf));
    const tokens = new Set(db().prepare(`SELECT id FROM api_tokens WHERE peer_id IN (${marks})`).all(...list).map((r) => String(r.id)));
    for (const t of sessions().refsWhere((x) => {
      const l = sessions().linksOf(x);
      return l.peerIds.some((id) => peerIds.has(id)) || l.addresses.some((a) => ips.has(a)) || l.tokenIds.some((id) => tokens.has(id));
    })) refs.add(t);
  } catch (err) { logger.warn({ err: err.message }, 'remote sessions of a VPN device not found'); }
  return (cause = 'device_disabled') => (refs.size ? endAll((t) => refs.has(t.ref), 'device_blocked', cause, { peerIds: ids }) : 0);
}

/** The accounts were replaced (a restored backup): a number may be another person's now. */
function everything(cause) { return endAll(() => true, 'access_revoked', cause); }

function check() {
  return endAll((t) => !sessions().stillAllowed(t), 'access_revoked', 'access_gone');
}

const timer = setInterval(check, CHECK_MS);
if (timer.unref) timer.unref();

module.exports = { person, signedOut, browsers, signOut, token, peers, everything, check };
