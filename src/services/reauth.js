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
//   begin(user, purpose, { factor })        as (1), but never the password: the access for Claude Code (services/mcp),
//                                         where a password alone must not decide. true, or (kind, since) => boolean: a
//                                         factor that does not count there is passed over for one that does.
//                                         Without any: methods.none
//   begin(user, purpose, { factor, passkey })  nothing but this one passkey (its id), no code: the access of Claude in the cloud
//   verifyDirect(user, body)                password or code without a ticket (2) → the same answer
//   verifyLocalPassword(user, password)      the stored password, before it is replaced
//   grant(user, sid, target, method) / takeGrant(...)       a single-use proof of a confirmation for one request of that session
//
//   admin level ({ admin: true })           a change that can hand out an administrator (new administrator, role, password
//                                           of others, restore of a backup, directory, full-access token …): with a
//                                           factor that counts the password alone is not enough (2)
//
// Removing the own last factor that counts (noteRemoval, users.factor_removed_at) starts the waiting time for the
// password as well: strong actions (1) and the admin level take it alone only after FACTOR_WAIT_MS. The own account
// goes on, signing in too. A reset by ANOTHER administrator (clearRemoval) counts at once.
//
// Failures: 5 in 10 minutes per browser session (`sid`) and 20 per account — a session in wrong hands does not lock the
// person out of the others. Tickets and grants live in this process, not in the session: taking one
// out of the map is one step, so two requests at once can never both use it. Gone after a restart.

const crypto = require('node:crypto');
const argon2 = require('argon2');
const logger = require('../utils/logger');

const TTL_MS = 2 * 60 * 1000;
const FAIL_MAX = 5;            // per account and session
const FAIL_MAX_ACCOUNT = 20;   // per account, over all sessions
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const MAX_TICKETS = 500;
const FACTOR_WAIT_MS = 24 * 60 * 60 * 1000;
const fails = new Map();   // user id → [{ at, sid }]
const tickets = new Map(); // id → { userId, purpose, challenge, any, admin, target, at }
const grants = new Map();  // token → { userId, sid, target, method, at }

function db() { return require('../db/connection').getDb(); }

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
  return { passkey, totp, waiting, held: passkey || totp ? null : heldUntil(userId) };
}

/** Does this person have a factor that counts? */
function hasFactor(userId) { const s = split(userId); return s.passkey || s.totp; }

// ─── The own last factor removed ───

/** ISO time until which the password alone does not do for strong actions, or null. */
function heldUntil(userId) {
  const r = db().prepare('SELECT factor_removed_at FROM users WHERE id = ?').get(userId);
  const end = r && r.factor_removed_at ? sqlMs(r.factor_removed_at) + FACTOR_WAIT_MS : 0;
  return end > Date.now() ? new Date(end).toISOString() : null;
}

/** Run `remove` (a person removes an own factor); was it the last one that counted, the waiting time starts. */
function noteRemoval(userId, remove) {
  const before = hasFactor(userId);
  const r = remove();
  if (before && !hasFactor(userId)) db().prepare("UPDATE users SET factor_removed_at = datetime('now') WHERE id = ?").run(userId);
  return r;
}

/** Another administrator reset a factor: the password counts at once. */
function clearRemoval(userId) { db().prepare('UPDATE users SET factor_removed_at = NULL WHERE id = ?').run(userId); }

// ─── The password: of this server, or of the company directory ───

function account(userId) {
  return db().prepare('SELECT * FROM users WHERE id = ? AND enabled = 1').get(userId) || null;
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
 * `held`: the own last factor was removed a moment ago, the password counts again from `waiting` on (also `none`).
 */
function methodsFor(userId) {
  const s = split(userId);
  const out = { passkey: s.passkey, totp: s.totp, password: !s.passkey && !s.totp };
  if (s.waiting) out.waiting = s.waiting;
  if (s.held) return { ...out, password: false, none: true, held: true, waiting: s.held };
  if (out.password) { const u = account(userId); if (u && !passwordKind(u)) out.none = true; }
  return out;
}

/** (1) without the password, asked factor by factor. ok: true, or (kind, since) => boolean on top of the waiting time. */
function factorMethods(userId, ok) {
  const f = factorsOf(userId);
  const does = (kind, since) => counts(since) && (ok === true || ok(kind, sqlMs(since)));
  const passkey = f.passkeys.some((s) => does('passkey', s));
  const totp = !passkey && f.totp !== null && does('totp', f.totp);
  return { ...methodsFor(userId), passkey, totp, password: false, none: !passkey && !totp };
}

/**
 * (2) Everything this person can confirm a change of the sign-in with. strong: with a factor that counts, only that.
 * admin: the same, and the password alone not right after the own last factor was removed (`held`).
 */
function accountMethods(userId, { strong = false, admin = false } = {}) {
  const s = split(userId);
  const u = account(userId);
  const out = { passkey: s.passkey, totp: s.totp, password: !!(u && passwordKind(u)) };
  if ((strong || admin) && (s.passkey || s.totp)) out.password = false;
  if (s.waiting) out.waiting = s.waiting;
  if (admin && s.held) return { ...out, password: false, held: true, waiting: s.held };
  if (!out.passkey && !out.totp && !out.password) out.none = true;
  return out;
}

/** sid: the browser session that tries; without one all such tries count as one session. */
function mayTry(userId, sid = null, now = Date.now()) {
  const list = (fails.get(userId) || []).filter((f) => now - f.at < FAIL_WINDOW_MS);
  fails.set(userId, list);
  return list.length < FAIL_MAX_ACCOUNT && list.filter((f) => f.sid === sid).length < FAIL_MAX;
}
function failed(userId, sid = null) {
  const f = { at: Date.now(), sid };
  fails.set(userId, [...(fails.get(userId) || []), f]);
  return f;
}

const no = (why, reason) => ({ code: 'failed', why, ...(reason ? { reason } : {}) });

async function byPasskey(u, challenge, b, only = null) {
  if (!b.passkey || typeof b.passkey !== 'object' || !challenge) return no('passkey missing');
  let res;
  try { res = await require('./adminPasskeys').finishAuthentication({ response: b.passkey, expectedChallenge: challenge }); } catch { return no('passkey not verified'); }
  if (!res || !res.user || res.user.id !== u.id) return no('passkey of another account');
  if (only !== null && res.passkey.id !== only) return no('another passkey than the one asked for');
  return counts(res.passkey.created_at) ? { method: 'passkey', factorSince: sqlMs(res.passkey.created_at) } : no('passkey set up too recently', 'waiting');
}
function byCode(u, b) {
  if (!require('./adminTwoFactor').verifyCode(u.id, typeof b.code === 'string' ? b.code : '')) return no('2FA code wrong');
  return { method: 'totp', factorSince: sqlMs(factorsOf(u.id).totp) };
}
async function byPassword(u, b) {
  const r = await checkPassword(u, b.password);
  if (r === 'ok') return { method: 'password' };
  return r === 'unavailable' ? no('directory not reachable', 'unavailable') : no('password wrong');
}

/** (1) The confirmation of person `u` ({ id }); body: { passkey } | { code } | { password }. */
async function check(u, challenge, body, m = methodsFor(u.id)) {
  const b = body && typeof body === 'object' ? body : {};
  if (m.passkey) return byPasskey(u, challenge, b);
  if (m.totp) return byCode(u, b);
  if (m.held) return no('last factor removed too recently', 'held');
  if (m.none) return no('nothing to confirm with', 'no_method');
  const full = account(u.id);
  return full ? byPassword(full, b) : no('no such account');
}

/** (2) Any one of them: what was sent is checked, each only when it counts for this account. */
async function checkAny(u, challenge, body, level) {
  const b = body && typeof body === 'object' ? body : {};
  const m = accountMethods(u.id, level);
  if (m.none) return no('nothing to confirm with', 'no_method');
  if (b.passkey) return m.passkey ? byPasskey(u, challenge, b) : no('passkey does not count yet', 'waiting');
  if (b.code) return m.totp ? byCode(u, b) : no('2FA does not count yet', 'waiting');
  if (m.held) return no('last factor removed too recently', 'held');
  return m.password ? byPassword(u, b) : no('password not enough', 'factor_needed');
}

/** Counted before it is known: tries at the same time cannot get past the limit. */
async function counted(userId, sid, fn) {
  if (!mayTry(userId, sid)) return { code: 'locked', why: 'too many failed confirmations' };
  const u = account(userId);
  if (!u) return no('no such account');
  const f = failed(userId, sid);
  const r = await fn(u);
  // nothing typed is no try
  if (r.method || r.reason === 'empty') fails.set(userId, (fails.get(userId) || []).filter((x) => x !== f));
  else logger.warn({ userId, why: r.why }, 'confirmation failed');
  return r;
}

/** Nothing but this one passkey of the person, while `factor` says that it counts. */
function onePasskey(userId, id, factor) {
  const f = factorList(userId).find((x) => x.kind === 'passkey' && x.ref === id);
  const ok = !!f && (typeof factor !== 'function' || factor('passkey', f.since));
  return { passkey: ok, totp: false, password: false, ...(ok ? {} : { none: true }) };
}

// ─── Tickets ───

/**
 * purpose: any string; finish() takes exactly the same one. any: (2) instead of (1), with its level (strong / admin);
 * target: what a grant of it is for (handed back by finish).
 */
async function begin(userId, purpose, { any = false, strong = false, admin = false, factor = false, passkey = null, target = null } = {}) {
  const m = passkey !== null ? onePasskey(userId, passkey, factor) : factor ? factorMethods(userId, factor) : (any ? accountMethods(userId, { strong, admin }) : methodsFor(userId));
  const methods = any ? m : { ...m, totp: m.totp && !m.passkey }; // (1): the one that is asked for
  const c = methods.passkey ? await require('./adminPasskeys').beginAuthentication(passkey) : null;
  const now = Date.now();
  for (const [id, t] of tickets) if (now - t.at > TTL_MS || (t.userId === userId && t.purpose === purpose)) tickets.delete(id);
  while (tickets.size >= MAX_TICKETS) tickets.delete(tickets.keys().next().value);
  const id = crypto.randomBytes(24).toString('hex');
  tickets.set(id, { userId, purpose, challenge: c ? c.challenge : null, any, strong, admin, factor, passkey, target, at: now });
  return { id, methods, ...(c ? { passkeyOptions: c.options } : {}) };
}

async function finish(id, userId, purpose, body, { sid = null } = {}) {
  const t = typeof id === 'string' ? tickets.get(id) : null;
  tickets.delete(id); // single use, also on failure
  if (!mayTry(userId, sid)) return { code: 'locked', why: 'too many failed confirmations' };
  if (!t || t.userId !== userId || t.purpose !== purpose || Date.now() - t.at > TTL_MS) return { code: 'expired', why: 'no confirmation begun for this' };
  const r = await counted(userId, sid, (u) => {
    if (t.passkey !== null) return onePasskey(u.id, t.passkey, t.factor).none ? no('the passkey does not count', 'no_method') : byPasskey(u, t.challenge, body && typeof body === 'object' ? body : {}, t.passkey);
    // asked again: the factor may be gone since begin(), and check() would take the password then
    if (t.factor) {
      const m = factorMethods(u.id, t.factor);
      return m.none ? no('no factor that counts', 'no_method') : check(u, t.challenge, body, m);
    }
    return t.any ? checkAny(u, t.challenge, body, t) : check(u, t.challenge, body);
  });
  return r.method && t.target ? { ...r, target: t.target } : r;
}

/** (2) with a password or a code only; a passkey needs a ticket (its challenge). */
function verifyDirect(userId, body, { sid = null, strong = false, admin = false } = {}) {
  const b = body && typeof body === 'object' ? body : {};
  return counted(userId, sid, (u) => checkAny(u, null, { password: b.password, code: b.code }, { strong, admin }));
}

/** The password stored on this server only (before it is replaced); an empty input fails, but does not count. */
function verifyLocalPassword(userId, password, { sid = null } = {}) {
  const pw = typeof password === 'string' ? password : '';
  return counted(userId, sid, async (u) => {
    let ok = false;
    try { ok = await argon2.verify(u.password_hash, pw); } catch { ok = false; }
    if (ok) return { method: 'password' };
    return pw ? no('password wrong') : no('password missing', 'empty');
  });
}

// ─── Grants ───

/** After a confirmation: the proof for the one request (`target`) it was given for, only in the same browser session. */
function grant(userId, sid, target, method) {
  const now = Date.now();
  for (const [k, g] of grants) if (now - g.at > TTL_MS) grants.delete(k);
  while (grants.size >= MAX_TICKETS) grants.delete(grants.keys().next().value);
  const token = crypto.randomBytes(24).toString('hex');
  grants.set(token, { userId, sid, target, method, at: now });
  return token;
}

/** → the method it was confirmed with, or null. Used up by the first try, also a wrong one. */
function takeGrant(token, userId, sid, target) {
  const g = typeof token === 'string' ? grants.get(token) : null;
  if (!g) return null;
  grants.delete(token);
  return g.userId === userId && !!sid && g.sid === sid && !!target && g.target === target && Date.now() - g.at <= TTL_MS ? g.method : null;
}

/** Every factor of a person: [{ kind, ref, name, since }] — ref: the id of the passkey, or when the 2FA was set up (ms). */
function factorList(userId) {
  const out = [];
  try { const pk = require('./adminPasskeys'); if (pk.isAvailable()) for (const p of pk.list(userId)) out.push({ kind: 'passkey', ref: p.id, name: p.name, since: sqlMs(p.created_at) }); } catch { /* none */ }
  const { totp } = factorsOf(userId);
  if (totp !== null) out.push({ kind: 'totp', ref: sqlMs(totp), name: null, since: sqlMs(totp) });
  return out;
}

/** When the factors of a person that count were set up (ms), the oldest first. */
function factorTimes(userId) {
  const f = factorsOf(userId);
  return [...f.passkeys, ...(f.totp !== null ? [f.totp] : [])].filter(counts).map(sqlMs).sort((a, b) => a - b);
}

module.exports = {
  factorTimes, factorList, methodsFor, accountMethods, hasFactor, noteRemoval, clearRemoval, mayTry, failed, check, begin, finish, verifyDirect, verifyLocalPassword, grant, takeGrant,
  TTL_MS, FAIL_MAX, FAIL_MAX_ACCOUNT, FACTOR_WAIT_MS,
  _resetForTest: () => { if (process.env.NODE_ENV === 'test') { fails.clear(); tickets.clear(); grants.clear(); } },
};
