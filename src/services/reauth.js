'use strict';

// „Bist du es?“ — a fresh confirmation inside a signed-in session: the person's
// passkey, else the code of their 2FA app; only an account with neither confirms
// with its password. Used by „Fernwartung per SSH“ (gatewaySsh/access.js) and by
// the plans of the assistant (docs/feature-ki-assistent-plaene.md). Failures of
// both count together: 5 in 10 minutes.
//
//   check(u, challenge, body)         the confirmation itself → { method } | { code, why }
//   begin(user, purpose)              a ticket for one purpose: { id, methods, passkeyOptions? }, null without any way
//   finish(id, user, purpose, body)   → { method } | { code: 'expired' | 'failed' | 'locked', why }
//
// A ticket lives in this process, not in the session: taking it out of the map is
// one step, so two requests at once can never both use it. Gone after a restart.

const crypto = require('node:crypto');
const argon2 = require('argon2');
const logger = require('../utils/logger');

const TTL_MS = 2 * 60 * 1000;
const FAIL_MAX = 5;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const MAX_TICKETS = 500;
const fails = new Map();   // user id → [ms]
const tickets = new Map(); // id → { userId, purpose, challenge, at }

/** Which confirmation this person gives: passkey (if any) > 2FA code > password (only without both). */
function methodsFor(userId) {
  let passkeys = 0;
  try {
    const pk = require('./adminPasskeys');
    passkeys = pk.isAvailable() ? pk.count(userId) : 0;
  } catch { passkeys = 0; }
  let totp = false;
  try { totp = require('./adminTwoFactor').isEnabled(userId); } catch { totp = false; }
  return { passkey: passkeys > 0, totp, password: !(passkeys > 0) && !totp };
}

function mayTry(userId, now = Date.now()) {
  const list = (fails.get(userId) || []).filter((t) => now - t < FAIL_WINDOW_MS);
  fails.set(userId, list);
  return list.length < FAIL_MAX;
}
function failed(userId) { fails.set(userId, [...(fails.get(userId) || []), Date.now()]); }

/** The confirmation of person `u` ({ id, password_hash }); body: { passkey } | { code } | { password }. */
async function check(u, challenge, body) {
  const b = body && typeof body === 'object' ? body : {};
  const methods = methodsFor(u.id);
  if (methods.passkey) {
    if (!b.passkey || typeof b.passkey !== 'object' || !challenge) return { code: 'failed', why: 'passkey missing' };
    let res;
    try { res = await require('./adminPasskeys').finishAuthentication({ response: b.passkey, expectedChallenge: challenge }); } catch { return { code: 'failed', why: 'passkey not verified' }; }
    return res && res.user && res.user.id === u.id ? { method: 'passkey' } : { code: 'failed', why: 'passkey of another account' };
  }
  if (methods.totp) {
    return require('./adminTwoFactor').verifyCode(u.id, typeof b.code === 'string' ? b.code : '') ? { method: 'totp' } : { code: 'failed', why: '2FA code wrong' };
  }
  // the stored hash decides, never the input: an empty password is simply verified (and fails)
  const hash = u.password_hash && u.password_hash !== '!' ? u.password_hash : null;
  let ok = false;
  if (hash) { try { ok = await argon2.verify(hash, typeof b.password === 'string' ? b.password : ''); } catch { ok = false; } }
  return ok ? { method: 'password' } : { code: 'failed', why: 'password wrong' };
}

function account(userId) {
  return require('../db/connection').getDb().prepare('SELECT id, password_hash FROM users WHERE id = ? AND enabled = 1').get(userId) || null;
}

/** purpose: any string; finish() takes exactly the same one. null: this account has nothing to confirm with. */
async function begin(userId, purpose) {
  const m = methodsFor(userId);
  const methods = { ...m, totp: m.totp && !m.passkey }; // the one that is asked for
  if (methods.password) { const u = account(userId); if (!u || !u.password_hash || u.password_hash === '!') return null; }
  const c = methods.passkey ? await require('./adminPasskeys').beginAuthentication() : null;
  const now = Date.now();
  for (const [id, t] of tickets) if (now - t.at > TTL_MS || (t.userId === userId && t.purpose === purpose)) tickets.delete(id);
  while (tickets.size >= MAX_TICKETS) tickets.delete(tickets.keys().next().value);
  const id = crypto.randomBytes(24).toString('hex');
  tickets.set(id, { userId, purpose, challenge: c ? c.challenge : null, at: now });
  return { id, methods, ...(c ? { passkeyOptions: c.options } : {}) };
}

async function finish(id, userId, purpose, body) {
  const t = typeof id === 'string' ? tickets.get(id) : null;
  tickets.delete(id); // single use, also on failure
  if (!mayTry(userId)) return { code: 'locked', why: 'too many failed confirmations' };
  if (!t || t.userId !== userId || t.purpose !== purpose || Date.now() - t.at > TTL_MS) return { code: 'expired', why: 'no confirmation begun for this' };
  const u = account(userId);
  if (!u) return { code: 'failed', why: 'no such account' };
  // counted before it is known: tries at the same time cannot get past the limit
  failed(userId);
  const r = await check(u, t.challenge, body);
  if (r.method) fails.set(userId, (fails.get(userId) || []).slice(0, -1));
  else logger.warn({ userId, why: r.why }, 'confirmation failed');
  return r;
}

module.exports = { methodsFor, mayTry, failed, check, begin, finish, TTL_MS, FAIL_MAX, _resetForTest: () => { if (process.env.NODE_ENV === 'test') { fails.clear(); tickets.clear(); } } };
