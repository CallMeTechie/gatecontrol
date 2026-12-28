'use strict';

// „Bist du es?“ — a fresh confirmation inside a signed-in session. Two uses:
//
//   1. a strong action (a session of „Fernwartung per SSH“, gatewaySsh/access.js): the strongest factor the person
//      has — passkey, else the code of their 2FA app; the password only without both (methodsFor, check, begin, finish);
//   2. a change of the sign-in itself (2FA, passkeys, recovery codes, e-mail address, accounts of others —
//      middleware/confirmIdentity.js): ANY of password, passkey or code (accountMethods, `{ any: true }`), so that
//      a lost factor never locks anybody out.
//
// Waiting time: a passkey or 2FA that was set up less than FACTOR_WAIT_MS ago does not count here yet — until then
// the older factor or the password goes on counting. Signing in with it works at once; only this confirmation waits.
//
//   methodsFor(userId)                      { passkey, totp, password, waiting?, none? } for (1)
//   check(u, challenge, body)               → { method } | { code: 'failed', why, reason? } for (1)
//   begin(user, purpose, { any })           a ticket for one purpose: { id, methods, passkeyOptions? }
//   finish(id, user, purpose, body)         → { method } | { code: 'expired' | 'failed' | 'locked', why, reason? }
//   verifyDirect(user, body)                password or code without a ticket (2) → the same answer
//   verifyLocalPassword(user, password)      the stored password, before it is replaced
//   grant(user, sid) / takeGrant(...)       a single-use proof of a confirmation for one request of that session
//
// Failures count together: 5 in 10 minutes. Tickets and grants live in this process, not in the session: taking one
// out of the map is one step, so two requests at once can never both use it. Gone after a restart.

const crypto = require('node:crypto');
const argon2 = require('argon2');
const logger = require('../utils/logger');

const TTL_MS = 2 * 60 * 1000;
const FAIL_MAX = 5;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const MAX_TICKETS = 500;
const FACTOR_WAIT_MS = 24 * 60 * 60 * 1000;
const fails = new Map();   // user id → [ms]
const tickets = new Map(); // id → { userId, purpose, challenge, any, at }
const grants = new Map();  // token → { userId, sid, at }

// ─── Factors and their waiting time ───

/** datetime('now') of SQLite (UTC, without a zone) → ms; unreadable or missing → 0 (set up long ago). */
function sqlMs(s) {
  if (typeof s !== 'string' || !s) return 0;
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? ms : 0;
}
function counts(since) { return Date.now() - sqlMs(since) >= FACTOR_WAIT_MS; }

/** → { passkeys: [since], totp: since | null } — the raw set-up times. */
function factorsOf(userId) {
  let passkeys = [];
  try {
    const pk = require('./adminPasskeys');
    passkeys = pk.isAvailable() ? pk.list(userId).map((p) => p.created_at) : [];
  } catch { passkeys = []; }
  let totp = null;
  try {
    const st = require('./adminTwoFactor').getStatus(userId);
    totp = st && st.enabled ? (st.confirmed_at || '') : null;
  } catch { totp = null; }
  return { passkeys, totp };
}

function split(userId) {
  const f = factorsOf(userId);
  const passkey = f.passkeys.some(counts);
  const totp = f.totp !== null && counts(f.totp);
  // the factors that would be asked for first, but do not count yet
  const fresh = passkey ? [] : [...f.passkeys, ...(f.totp !== null && !totp ? [f.totp] : [])];
  const waiting = fresh.length ? new Date(Math.min(...fresh.map(sqlMs)) + FACTOR_WAIT_MS).toISOString() : null;
  return { passkey, totp, waiting };
}

// ─── The password: of this server, or of the company directory ───

function account(userId) {
  return require('../db/connection').getDb().prepare('SELECT * FROM users WHERE id = ? AND enabled = 1').get(userId) || null;
}

/** 'directory' (LDAP / Active Directory checks it) | 'local' | null (no password to ask for). */
function passwordKind(u) {
  let route = null;
  try { route = require('./directory/auth').loginRoute(u); } catch { route = null; }
  if (route && route.directory.kind !== 'entra') return 'directory';
  return u.password_hash && u.password_hash !== '!' ? 'local' : null;
}

/** → 'ok' | 'wrong' | 'unavailable' (the directory does not answer). The stored state decides, never the input. */
async function checkPassword(u, password) {
  const pw = typeof password === 'string' ? password : '';
  const kind = passwordKind(u);
  if (kind === 'directory') {
    const r = await require('./directory/auth').verifyPassword(u, pw);
    return r === 'ok' || r === 'unavailable' ? r : 'wrong';
  }
  if (kind === 'local') { try { return (await argon2.verify(u.password_hash, pw)) ? 'ok' : 'wrong'; } catch { return 'wrong'; } }
  return 'wrong';
}

// ─── Which confirmation ───

/**
 * (1) Which confirmation this person gives: passkey > 2FA code > password (only without both). `waiting` (ISO time):
 * a newer factor counts from then on. `none`: nothing to confirm with (a company account without a password here).
 */
function methodsFor(userId) {
  const s = split(userId);
  const out = { passkey: s.passkey, totp: s.totp, password: !s.passkey && !s.totp };
  if (s.waiting) out.waiting = s.waiting;
  if (out.password) { const u = account(userId); if (u && !passwordKind(u)) out.none = true; }
  return out;
}

/** (2) Everything this person can confirm a change of the sign-in with. */
function accountMethods(userId) {
  const s = split(userId);
  const u = account(userId);
  const out = { passkey: s.passkey, totp: s.totp, password: !!(u && passwordKind(u)) };
  if (s.waiting) out.waiting = s.waiting;
  if (!out.passkey && !out.totp && !out.password) out.none = true;
  return out;
}

function mayTry(userId, now = Date.now()) {
  const list = (fails.get(userId) || []).filter((t) => now - t < FAIL_WINDOW_MS);
  fails.set(userId, list);
  return list.length < FAIL_MAX;
}
function failed(userId) { fails.set(userId, [...(fails.get(userId) || []), Date.now()]); }

const no = (why, reason) => ({ code: 'failed', why, ...(reason ? { reason } : {}) });

async function byPasskey(u, challenge, b) {
  if (!b.passkey || typeof b.passkey !== 'object' || !challenge) return no('passkey missing');
  let res;
  try { res = await require('./adminPasskeys').finishAuthentication({ response: b.passkey, expectedChallenge: challenge }); } catch { return no('passkey not verified'); }
  if (!res || !res.user || res.user.id !== u.id) return no('passkey of another account');
  return counts(res.passkey.created_at) ? { method: 'passkey' } : no('passkey set up too recently', 'waiting');
}
function byCode(u, b) {
  if (!require('./adminTwoFactor').verifyCode(u.id, typeof b.code === 'string' ? b.code : '')) return no('2FA code wrong');
  return { method: 'totp' };
}
async function byPassword(u, b) {
  const r = await checkPassword(u, b.password);
  if (r === 'ok') return { method: 'password' };
  return r === 'unavailable' ? no('directory not reachable', 'unavailable') : no('password wrong');
}

/** (1) The confirmation of person `u` ({ id }); body: { passkey } | { code } | { password }. */
async function check(u, challenge, body) {
  const b = body && typeof body === 'object' ? body : {};
  const m = methodsFor(u.id);
  if (m.passkey) return byPasskey(u, challenge, b);
  if (m.totp) return byCode(u, b);
  if (m.none) return no('nothing to confirm with', 'no_method');
  const full = account(u.id);
  return full ? byPassword(full, b) : no('no such account');
}

/** (2) Any one of them: what was sent is checked, each only when it counts for this account. */
async function checkAny(u, challenge, body) {
  const b = body && typeof body === 'object' ? body : {};
  const m = accountMethods(u.id);
  if (m.none) return no('nothing to confirm with', 'no_method');
  if (b.passkey) return m.passkey ? byPasskey(u, challenge, b) : no('passkey does not count yet', 'waiting');
  if (b.code) return m.totp ? byCode(u, b) : no('2FA does not count yet', 'waiting');
  return m.password ? byPassword(u, b) : no('password not possible');
}

/** Counted before it is known: tries at the same time cannot get past the limit. */
async function counted(userId, fn) {
  if (!mayTry(userId)) return { code: 'locked', why: 'too many failed confirmations' };
  const u = account(userId);
  if (!u) return no('no such account');
  failed(userId);
  const r = await fn(u);
  // nothing typed is no try
  if (r.method || r.reason === 'empty') fails.set(userId, (fails.get(userId) || []).slice(0, -1));
  else logger.warn({ userId, why: r.why }, 'confirmation failed');
  return r;
}

// ─── Tickets ───

/** purpose: any string; finish() takes exactly the same one. any: (2) instead of (1). */
async function begin(userId, purpose, { any = false } = {}) {
  const m = any ? accountMethods(userId) : methodsFor(userId);
  const methods = any ? m : { ...m, totp: m.totp && !m.passkey }; // (1): the one that is asked for
  const c = methods.passkey ? await require('./adminPasskeys').beginAuthentication() : null;
  const now = Date.now();
  for (const [id, t] of tickets) if (now - t.at > TTL_MS || (t.userId === userId && t.purpose === purpose)) tickets.delete(id);
  while (tickets.size >= MAX_TICKETS) tickets.delete(tickets.keys().next().value);
  const id = crypto.randomBytes(24).toString('hex');
  tickets.set(id, { userId, purpose, challenge: c ? c.challenge : null, any, at: now });
  return { id, methods, ...(c ? { passkeyOptions: c.options } : {}) };
}

async function finish(id, userId, purpose, body) {
  const t = typeof id === 'string' ? tickets.get(id) : null;
  tickets.delete(id); // single use, also on failure
  if (!mayTry(userId)) return { code: 'locked', why: 'too many failed confirmations' };
  if (!t || t.userId !== userId || t.purpose !== purpose || Date.now() - t.at > TTL_MS) return { code: 'expired', why: 'no confirmation begun for this' };
  return counted(userId, (u) => (t.any ? checkAny(u, t.challenge, body) : check(u, t.challenge, body)));
}

/** (2) with a password or a code only; a passkey needs a ticket (its challenge). */
function verifyDirect(userId, body) {
  const b = body && typeof body === 'object' ? body : {};
  return counted(userId, (u) => checkAny(u, null, { password: b.password, code: b.code }));
}

/** The password stored on this server only (before it is replaced); an empty input fails, but does not count. */
function verifyLocalPassword(userId, password) {
  const pw = typeof password === 'string' ? password : '';
  return counted(userId, async (u) => {
    let ok = false;
    try { ok = await argon2.verify(u.password_hash, pw); } catch { ok = false; }
    if (ok) return { method: 'password' };
    return pw ? no('password wrong') : no('password missing', 'empty');
  });
}

// ─── Grants ───

/** After a confirmation: the proof for the one request it was given for, only in the same browser session. */
function grant(userId, sid) {
  const now = Date.now();
  for (const [k, g] of grants) if (now - g.at > TTL_MS) grants.delete(k);
  while (grants.size >= MAX_TICKETS) grants.delete(grants.keys().next().value);
  const token = crypto.randomBytes(24).toString('hex');
  grants.set(token, { userId, sid, at: now });
  return token;
}

function takeGrant(token, userId, sid) {
  const g = typeof token === 'string' ? grants.get(token) : null;
  if (!g) return false;
  grants.delete(token);
  return g.userId === userId && !!sid && g.sid === sid && Date.now() - g.at <= TTL_MS;
}

module.exports = {
  methodsFor, accountMethods, mayTry, failed, check, begin, finish, verifyDirect, verifyLocalPassword, grant, takeGrant,
  TTL_MS, FAIL_MAX, FACTOR_WAIT_MS,
  _resetForTest: () => { if (process.env.NODE_ENV === 'test') { fails.clear(); tickets.clear(); grants.clear(); } },
};
