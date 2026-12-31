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
//   signOut(req)                 the same when the person signs out in this browser: other logins and the apps keep theirs
//   regenerate(req, userId, cb)  a new session id at a sign-in: another person ends them, the same one keeps them
//   token(tokenId, cause)        what this app device opened or shares (revoked, or another owner, role or rights)
//   peers(ids)                   → end(): the sessions to, through and from these VPN devices. Call it before the
//                                change (it reads addresses and links that are gone afterwards), end() after it.
//   everything(cause)            a restored backup with accounts
//   check()                      the net below all of it, every 30 s: whose person or device token is gone, and
//                                connections without a ticket
//
// A login that only ran out ends nothing. A failure never holds up
// the change itself: it is logged, and check() comes by.

const logger = require('../../utils/logger');
const marks = require('./accessMarks');

const CHECK_MS = 30000;

function db() { return require('../../db/connection').getDb(); }
function sessions() { return require('./sessions'); }
function originOf(sid) { return require('../userSessions').originOf(sid); }

function nameOf(userId) {
  try { const u = db().prepare('SELECT username FROM users WHERE id = ?').get(userId); return u ? u.username : null; } catch { return null; }
}

function log(ended, reason, cause, userIds, details) {
  try {
    const names = userIds.map((id) => nameOf(id) || `#${id}`).join(', ');
    require('../activity').log('remote_access_ended', `Open remote sessions ended (${ended}, ${cause})${names ? ': ' + names : ''}`, {
      source: 'system', severity: reason === 'signed_out' ? 'info' : 'warning', details: { cause, reason, sessions: ended, userIds, ...details },
    });
  } catch (err) { logger.warn({ err: err.message, cause, ended }, 'remote sessions ended, but not logged'); }
}

/** End the tickets `filter` picks; one entry in the activity log when something open was closed. → closed connections */
function endAll(filter, reason, cause, details = {}) {
  try {
    const people = new Set();
    const r = sessions().endWhere((t) => { const hit = filter(t); if (hit) people.add(t.userId); return hit; }, reason);
    if (r.ended > 0) log(r.ended, reason, cause, [...people], details);
    return r.ended;
  } catch (err) {
    logger.warn({ err: err.message, cause }, 'remote sessions could not be ended');
    return 0;
  }
}

function person(userId, cause) {
  const id = Number(userId);
  marks.mark(['user:' + id]);
  return endAll((t) => t.userId === id || !!(t.sender && t.sender.userId === id), 'access_revoked', cause, { userId: id });
}

function signedOut(userId, exceptSid = null) {
  const id = Number(userId);
  const own = exceptSid ? originOf(exceptSid) : null;
  // a ticket nobody opened yet and that came from nowhere known ends too: asking again makes a new one
  const stays = (from) => from.length > 0 && from.every((o) => o.startsWith('app:') || o === own);
  return endAll((t) => t.userId === id && !stays(sessions().belongsTo(t)), 'access_revoked', 'signed_out', { userId: id });
}

function browsers(sids, reason, cause) { return logins(sids.filter(Boolean).map(originOf), reason, cause); }

function logins(origins, reason = 'access_revoked', cause = 'signed_out') {
  const set = new Set(origins);
  marks.mark(origins);
  return set.size ? endAll((t) => sessions().belongsTo(t).some((o) => set.has(o)), reason, cause) : 0;
}

function signOut(req) {
  const before = loginOf(req);
  return before ? logins([before.origin], 'signed_out', 'own_sign_out') : 0;
}

/** The login of a request → { origin, userId }: its own, or the one before a sign-in that is not finished yet; or null. */
function loginOf(req) {
  const s = (req && req.session) || {};
  const userId = s.userId != null ? s.userId : s.portalUserId;
  if (userId != null) return { origin: originOf(req.sessionID), userId: Number(userId) };
  return s.remoteFrom && typeof s.remoteFrom.origin === 'string' ? s.remoteFrom : null;
}

/**
 * req.session.regenerate for a sign-in. `userId`: who is signed in from here on — the same person keeps the remote
 * sessions of the login before (they belong to the new one now), those of anybody else end; false: nobody is. Without `userId` (a step
 * on the way: passkey, second factor, the picker) the new session remembers the login before until somebody is.
 */
function regenerate(req, userId, done) {
  const before = loginOf(req);
  req.session.regenerate((err) => {
    if (!err && before) {
      if (userId == null) req.session.remoteFrom = before;
      else if (userId !== false && before.userId === Number(userId)) sessions().moveOrigin(before.origin, originOf(req.sessionID), before.userId);
      else logins([before.origin], 'signed_out', 'person_changed');
    }
    done(err);
  });
}

function token(tokenId, cause = 'token_revoked') {
  const id = String(tokenId);
  marks.mark(['app:' + id]);
  return endAll((t) => sessions().belongsTo(t).includes('app:' + id) || !!(t.sender && String(t.sender.deviceId) === id), 'access_revoked', cause, { tokenId: Number(tokenId) });
}

/** The own addresses of a peer row (allowed_ips '10.8.0.5/32'). */
function addressesOf(row) {
  return String(row.allowed_ips || '').split(',').map((s) => s.trim()).filter((s) => s && (!s.includes('/') || /\/(32|128)$/.test(s))).map((s) => s.split('/')[0]);
}

function peers(ids) {
  let hit = null;
  try {
    const list = [...new Set(ids.map(Number))];
    const marks = list.map(() => '?').join(',');
    const rows = db().prepare(`SELECT id, allowed_ips FROM peers WHERE id IN (${marks})`).all(...list);
    const peerIds = new Set(rows.map((r) => r.id));
    const ips = new Set(rows.flatMap(addressesOf));
    const tokens = new Set(db().prepare(`SELECT id FROM api_tokens WHERE peer_id IN (${marks})`).all(...list).map((r) => String(r.id)));
    hit = sessions().caught((x) => {
      const l = sessions().linksOf(x);
      return l.peerIds.some((id) => peerIds.has(id)) || l.addresses.some((a) => ips.has(a)) || l.tokenIds.some((id) => tokens.has(id));
    });
  } catch (err) { logger.warn({ err: err.message }, 'remote sessions of a VPN device not found'); }
  return (cause = 'device_disabled') => (hit && hit.any ? endAll(hit, 'device_blocked', cause, { peerIds: ids }) : 0);
}

/** The accounts were replaced (a restored backup): a number may be another person's now. */
function everything(cause) { return endAll(() => true, 'access_revoked', cause); }

function check() {
  let orphans = 0;
  try { orphans = sessions().endOrphans('access_revoked'); } catch (err) { logger.warn({ err: err.message }, 'remote sessions without a ticket could not be ended'); }
  if (orphans > 0) log(orphans, 'access_revoked', 'no_ticket', [], {});
  return orphans + endAll((t) => !sessions().stillAllowed(t), 'access_revoked', 'access_gone');
}

const timer = setInterval(check, CHECK_MS);
if (timer.unref) timer.unref();

module.exports = { person, signedOut, browsers, signOut, regenerate, token, peers, everything, check };
