'use strict';

/**
 * Personal sign-in on a household device (a GateControl TV that belongs to
 * nobody, services/household.js): a person signs in on purpose and gets a
 * short-lived session bound to exactly this TV. While it is valid the
 * plugins see that person (Mail, Chats, Notizen, Drive …); without it the TV
 * only gets what plugins declare for household devices.
 *
 * Two ways in (the TV dialog "Wer bist du?"):
 *   1. phone   The TV calls start(): a sign-in id, a poll secret and a short
 *              display code. It shows the code and a QR code with
 *                gatecontrol://tv-signin?url=<server>&id=<sign-in id>
 *              The person's phone app (its own device token) approves with the
 *              id from the QR code or with the typed code; the TV polls with
 *              id + poll secret and gets the session once.
 *   2. pin     The TV lists the people who may sign in and have a portal PIN
 *              (people()); the person picks a tile and types the portal PIN
 *              (services/portalPin.js: MAX_FAILURES wrong PINs lock that
 *              person on this TV for LOCK_MS).
 *
 * Who may sign in: every enabled account (never the household account); a
 * child of a family group only when an administrator allowed it
 * (users.household_signin = 1, Einstellungen › Client-Richtlinien).
 *
 * The session (household_sessions): only the SHA-256 of the value is kept,
 * never logged. Valid only together with the device token it was made for,
 * while that token is a household device, the person may still sign in, at
 * most MAX_MS after the sign-in and IDLE_MS + IDLE_GRACE_MS after its last
 * use (the TV itself signs out after IDLE_MS without a key and touches the
 * session while somebody uses it). One session per TV: a new sign-in ends
 * the one before. Ended by the TV (button, menu key, idle, standby, screen
 * saver, background, maximum), by the person's phone (GET/DELETE
 * /api/v1/client/me/tv-sessions) and by an administrator; the TV hears of an
 * ending at once through its push stream (control household_session) and at
 * the latest with its next request (401 session_expired).
 *
 * What a session never opens (core, services/household.js guardClient):
 * profile, portal link, remote access, RDP, location, services — and no
 * personal push is queued for the TV (notify/router.js); only the person's new
 * mails and chat messages appear live while the session runs
 * (notify/householdLive.js), never stored.
 */

const crypto = require('node:crypto');
const { getDb } = require('../db/connection');
const activity = require('./activity');
const logger = require('../utils/logger');

const SIGNIN_TTL_MS = 5 * 60 * 1000;
const POLL_INTERVAL_S = 3;
const POLL_MIN_MS = 1500;
const MAX_PENDING = 1000;
const MAX_ATTEMPTS = 5;
const USER_FAIL_LIMIT = 10;
const USER_FAIL_WINDOW_MS = 15 * 60 * 1000;
const USER_LOCK_MS = 15 * 60 * 1000;
/** Without a key on the remote the TV signs out after this (and warns 60 s before). */
const IDLE_MS = 15 * 60 * 1000;
/** The server's idle limit is a bit longer: the TV touches the session while somebody uses it. */
const IDLE_GRACE_MS = 5 * 60 * 1000;
/** A session ends at the latest this long after the sign-in. */
const MAX_MS = 4 * 60 * 60 * 1000;
/** last_used_at is written at most this often. */
const TOUCH_EVERY_MS = 60 * 1000;
/** Ended sessions are kept this long for the person's list, then removed. */
const KEEP_ENDED_MS = 30 * 24 * 60 * 60 * 1000;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LEN = 8;
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const SESSION_RE = /^[A-Za-z0-9_-]{43}$/;
const HEADER = 'x-gc-session';
/** Why a session ended (TV: what made it sign out). */
const END_REASONS = Object.freeze(['button', 'menu_key', 'idle', 'standby', 'screensaver', 'frame', 'background', 'max', 'app']);

/** id → { tokenId, secretHash, codeHash, createdAt, expiresAt, attempts, status, userId, via, lastPollAt } */
const signins = new Map();
/** userId → { times: [ms], lockedUntil } */
const userFailures = new Map();

function db() { return getDb(); }
function coded(code, extra = {}) { return Object.assign(new Error(code), { code }, extra); }
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function equalHex(a, b) {
  const x = Buffer.from(String(a), 'hex');
  const y = Buffer.from(String(b), 'hex');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

function generateCode() {
  let out = '';
  for (let i = 0; i < CODE_LEN; i++) out += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return out;
}

/** "abcd-efgh" / "ABCD EFGH" → "ABCDEFGH", or null. */
function normalizeCode(raw) {
  if (typeof raw !== 'string' || raw.length > 32) return null;
  const s = raw.toUpperCase().replace(/[\s-]/g, '');
  if (s.length !== CODE_LEN) return null;
  for (const ch of s) if (!ALPHABET.includes(ch)) return null;
  return s;
}

function log(type, message, { ip = null, severity = 'info', source = 'user', details = {} } = {}) {
  try { activity.log(type, message, { source, ipAddress: ip, severity, details }); } catch (err) {
    logger.warn({ err: err.message }, `activity log write failed (${type})`);
  }
}

function purge(now = Date.now()) {
  for (const [id, s] of signins) if (s.expiresAt <= now) signins.delete(id);
  for (const [uid, f] of userFailures) {
    f.times = f.times.filter((t) => now - t < USER_FAIL_WINDOW_MS);
    if (!f.times.length && f.lockedUntil <= now) userFailures.delete(uid);
  }
}

// ─── People ────────────────────────────────────────────────────────────

function userRow(userId) {
  if (userId == null) return null;
  return db().prepare('SELECT id, username, display_name, role, enabled, system_account, avatar_color, household_signin, portal_pin_hash FROM users WHERE id = ?').get(userId) || null;
}

function nameOf(u) { return (u && (u.display_name || u.username)) || ''; }

/** Is the person a child of a family group (group_members role 'child', group not archived)? */
function isChild(userId) {
  return !!db().prepare(`SELECT 1 FROM group_members gm JOIN groups g ON g.id = gm.group_id
    WHERE gm.user_id = ? AND gm.role = 'child' AND g.kind = 'family' AND g.archived_at IS NULL LIMIT 1`).get(userId);
}

/**
 * May this account sign in on a household device? Every enabled person; never
 * a system account; a child only with the administrator's release.
 * → null (yes) | 'user_disabled' | 'not_allowed' | 'child_not_allowed'
 */
function refusal(u) {
  if (!u) return 'not_allowed';
  if (u.system_account) return 'not_allowed';
  if (u.enabled !== 1) return 'user_disabled';
  if (u.household_signin !== 1 && isChild(u.id)) return 'child_not_allowed';
  return null;
}

function mayUse(userId) { return refusal(userRow(userId)) === null; }

/** The person as the TV shows it: no username, no mail address. */
function personOf(u) {
  const avatars = require('./avatars');
  const name = nameOf(u);
  return { id: u.id, name, initials: avatars.initialsOf(name), color: avatars.colorOf(u) };
}

/**
 * The tiles of "Person wählen und PIN eingeben" on a household device: the
 * people who may sign in and have a portal PIN, with their lock on this TV.
 */
function people(lockKey) {
  const portalPin = require('./portalPin');
  const rows = db().prepare(`SELECT id, username, display_name, role, enabled, system_account, avatar_color, household_signin, portal_pin_hash
    FROM users WHERE enabled = 1 AND system_account IS NULL AND portal_pin_hash IS NOT NULL
    ORDER BY lower(COALESCE(display_name, username)), id`).all();
  return rows.filter((u) => refusal(u) === null).map((u) => {
    const lock = portalPin.lockState(u.id, lockKey);
    return { ...personOf(u), locked: lock.locked, retryAfter: lock.retryAfter };
  });
}

/** Children of family groups and whether they may sign in on household devices (administration). */
function children() {
  const rows = db().prepare(`SELECT DISTINCT u.id, u.username, u.display_name, u.enabled, u.household_signin, u.avatar_color
    FROM users u JOIN group_members gm ON gm.user_id = u.id JOIN groups g ON g.id = gm.group_id
    WHERE gm.role = 'child' AND g.kind = 'family' AND g.archived_at IS NULL AND u.system_account IS NULL
    ORDER BY lower(COALESCE(u.display_name, u.username)), u.id`).all();
  return rows.map((u) => ({ id: u.id, name: nameOf(u), enabled: u.enabled === 1, allowed: u.household_signin === 1 }));
}

/** An administrator allows (or no longer allows) a child to sign in on household devices. */
function setChildAllowed(userId, allowed, { actorId = null, ip = null } = {}) {
  const u = userRow(userId);
  if (!u || u.system_account) throw coded('not_found');
  db().prepare("UPDATE users SET household_signin = ?, updated_at = datetime('now') WHERE id = ?").run(allowed ? 1 : 0, u.id);
  log('household_signin_child', `${allowed ? 'Allowed' : 'No longer allowed'}: "${u.username}" signs in on household devices`, {
    source: 'admin', ip, severity: 'warning', details: { userId: u.id, allowed: !!allowed, actorId },
  });
  if (!allowed && isChild(u.id)) endForUser(u.id, { reason: 'admin', actorId, ip });
  return children();
}

// ─── Sign-in with the phone ────────────────────────────────────────────

/**
 * The TV (household device token `tokenId`) starts a sign-in.
 * → { signinId, pollSecret, code ("ABCD-EFGH"), expiresAt (ms), interval (s) }
 * throws busy
 */
function start(tokenId, ip = null, now = Date.now()) {
  purge(now);
  // one pending sign-in per TV: a new one replaces it
  for (const [id, s] of signins) if (s.tokenId === tokenId) signins.delete(id);
  if (signins.size >= MAX_PENDING) throw coded('busy');
  const taken = new Set([...signins.values()].filter((s) => s.status === 'pending').map((s) => s.codeHash));
  let code = null;
  for (let i = 0; i < 10 && !code; i++) {
    const c = generateCode();
    if (!taken.has(sha(c))) code = c;
  }
  if (!code) throw coded('busy');
  const id = crypto.randomBytes(16).toString('base64url');
  const secret = crypto.randomBytes(32).toString('base64url');
  signins.set(id, {
    tokenId, secretHash: sha(secret), codeHash: sha(code), createdAt: now, expiresAt: now + SIGNIN_TTL_MS,
    attempts: 0, status: 'pending', userId: null, via: null, lastPollAt: 0, ip,
  });
  return { signinId: id, pollSecret: secret, code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt: now + SIGNIN_TTL_MS, interval: POLL_INTERVAL_S };
}

function userLocked(userId, now) {
  const f = userFailures.get(userId);
  return f && f.lockedUntil > now ? f.lockedUntil : 0;
}

function countUserFailure(u, ip, now) {
  const f = userFailures.get(u.id) || { times: [], lockedUntil: 0 };
  f.times = f.times.filter((t) => now - t < USER_FAIL_WINDOW_MS);
  f.times.push(now);
  if (f.times.length >= USER_FAIL_LIMIT) {
    f.lockedUntil = now + USER_LOCK_MS;
    f.times = [];
    log('household_signin_locked', `TV sign-in locked for user "${u.username}" for ${Math.round(USER_LOCK_MS / 60000)} minutes after ${USER_FAIL_LIMIT} wrong codes`, {
      ip, severity: 'warning', details: { userId: u.id, failures: USER_FAIL_LIMIT },
    });
  }
  userFailures.set(u.id, f);
}

function deviceName(tokenId) {
  const t = db().prepare('SELECT name, device_role FROM api_tokens WHERE id = ?').get(tokenId);
  return t && t.device_role === 'household' ? t.name : null;
}

/** The pending sign-in of a QR code (id) or a typed code; counts a wrong one. → [id, entry] | null */
function findPending(u, { signinId, code }, ip, now) {
  const norm = normalizeCode(code);
  const id = typeof signinId === 'string' && ID_RE.test(signinId) ? signinId : null;
  if (id) {
    const s = signins.get(id);
    if (s && s.status === 'pending' && s.expiresAt > now && (norm == null || equalHex(s.codeHash, sha(norm)))) return [id, s];
    if (s && s.status === 'pending' && norm != null) {
      s.attempts++;
      if (s.attempts >= MAX_ATTEMPTS) s.status = 'locked';
    }
  } else if (norm) {
    const h = sha(norm);
    for (const [k, s] of signins) if (s.status === 'pending' && s.expiresAt > now && equalHex(s.codeHash, h)) return [k, s];
  }
  countUserFailure(u, ip, now);
  log('household_signin_failed', `TV sign-in: wrong or expired code from user "${u.username}"`, {
    ip, severity: 'warning', details: { userId: u.id, withId: !!id },
  });
  return null;
}

function precheck(u, now) {
  const why = refusal(u);
  if (why) throw coded(why);
  const until = userLocked(u.id, now);
  if (until) throw coded('locked', { retryAfter: Math.max(1, Math.ceil((until - now) / 1000)) });
}

/**
 * Which TV a scanned QR code belongs to (the phone shows it before the
 * person confirms). → { device, idleS, maxS } — throws invalid_code | locked | …
 */
function info(user, { signinId } = {}, ip = null, now = Date.now()) {
  purge(now);
  const u = userRow(user && user.id);
  if (!u) throw coded('not_allowed');
  precheck(u, now);
  const found = findPending(u, { signinId, code: null }, ip, now);
  if (!found) throw coded('invalid_code');
  const device = deviceName(found[1].tokenId);
  if (!device) throw coded('invalid_code');
  return { device, idleS: IDLE_MS / 1000, maxS: MAX_MS / 1000 };
}

/**
 * The person's phone approves a sign-in (its own device token, never a
 * household device): the id from the QR code or the typed code.
 * → { device, idleS, maxS }
 * throws not_allowed | user_disabled | child_not_allowed | invalid_code | locked (+ retryAfter)
 */
function approve(user, { signinId, code } = {}, ip = null, now = Date.now()) {
  purge(now);
  const u = userRow(user && user.id);
  if (!u) throw coded('not_allowed');
  precheck(u, now);
  const found = findPending(u, { signinId, code }, ip, now);
  if (!found) throw coded('invalid_code');
  const [id, s] = found;
  const device = deviceName(s.tokenId);
  if (!device) { signins.delete(id); throw coded('invalid_code'); }
  s.status = 'approved';
  s.userId = u.id;
  s.via = 'phone';
  userFailures.delete(u.id);
  return { device, idleS: IDLE_MS / 1000, maxS: MAX_MS / 1000 };
}

/**
 * The TV asks for the result of its sign-in (only the TV that started it: same token, poll secret).
 * → { status: 'pending', interval, expiresAt } | { status: 'approved', ...session }
 * throws invalid_or_expired | slow_down | not_allowed | user_disabled | child_not_allowed
 */
function poll(tokenId, { signinId, pollSecret } = {}, ip = null, now = Date.now()) {
  purge(now);
  if (typeof signinId !== 'string' || !ID_RE.test(signinId) || typeof pollSecret !== 'string' || !SECRET_RE.test(pollSecret)) {
    throw coded('invalid_or_expired');
  }
  const s = signins.get(signinId);
  if (!s || s.tokenId !== tokenId || s.expiresAt <= now || !equalHex(s.secretHash, sha(pollSecret))) throw coded('invalid_or_expired');
  if (s.status === 'locked' || s.status === 'done') throw coded('invalid_or_expired');
  if (now - s.lastPollAt < POLL_MIN_MS) throw coded('slow_down', { interval: POLL_INTERVAL_S });
  s.lastPollAt = now;
  if (s.status === 'pending') return { status: 'pending', interval: POLL_INTERVAL_S, expiresAt: s.expiresAt };
  s.status = 'done';
  signins.delete(signinId);
  const u = userRow(s.userId);
  const why = refusal(u);
  if (why) throw coded(why);
  return { status: 'approved', ...create(tokenId, u, 'phone', ip, now) };
}

// ─── Sign-in with person + portal PIN ──────────────────────────────────

/**
 * The TV signs a person in with the portal PIN. `lockKey`: the TV's peer
 * (portal_pin_failures counts per person and device).
 * → session | throws not_allowed | user_disabled | child_not_allowed | no_pin | wrong_pin (+ attemptsLeft) | locked (+ retryAfter)
 */
async function signInWithPin(tokenId, lockKey, { userId, pin } = {}, ip = null, now = Date.now()) {
  const uid = Number(userId);
  const u = Number.isSafeInteger(uid) && uid > 0 ? userRow(uid) : null;
  const why = refusal(u);
  if (why) throw coded(why === 'user_disabled' ? 'not_allowed' : why);
  if (!u.portal_pin_hash) throw coded('no_pin');
  const r = await require('./portalPin').verify(u.id, lockKey, typeof pin === 'string' ? pin : '', { ip });
  if (!r.ok) {
    if (r.reason === 'locked') {
      log('household_signin_pin_locked', `TV sign-in with the PIN of "${u.username}" locked on "${deviceName(tokenId) || 'TV'}"`, {
        ip, severity: 'warning', source: 'system', details: { userId: u.id, tokenId, retryAfter: r.retryAfter },
      });
      throw coded('locked', { retryAfter: r.retryAfter });
    }
    if (r.reason === 'no_pin') throw coded('no_pin');
    log('household_signin_failed', `TV sign-in: wrong PIN for "${u.username}"`, { ip, severity: 'warning', source: 'system', details: { userId: u.id, tokenId } });
    throw coded('wrong_pin', { attemptsLeft: r.attemptsLeft });
  }
  return create(tokenId, u, 'pin', ip, now);
}

// ─── Sessions ──────────────────────────────────────────────────────────

/** A new session of person `u` on TV `tokenId` (the one before ends). → { session, user, idleS, maxS, expiresAt } */
function create(tokenId, u, via, ip, now = Date.now()) {
  const value = crypto.randomBytes(32).toString('base64url');
  const device = deviceName(tokenId) || 'TV';
  db().transaction(() => {
    const before = db().prepare('SELECT id FROM household_sessions WHERE token_id = ? AND ended_at IS NULL').all(tokenId);
    for (const b of before) end(b.id, 'replaced', { now, notify: false });
    db().prepare(`INSERT INTO household_sessions (token_id, user_id, hash, via, created_at, last_used_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(tokenId, u.id, sha(value), via, now, now, now + MAX_MS);
    db().prepare('DELETE FROM household_sessions WHERE ended_at IS NOT NULL AND ended_at < ?').run(now - KEEP_ENDED_MS);
  })();
  log('household_signin', `"${u.username}" signed in on the household device "${device}" (${via === 'pin' ? 'PIN' : 'phone'})`, {
    ip, details: { userId: u.id, tokenId, via },
  });
  return { session: value, user: personOf(u), idleS: IDLE_MS / 1000, maxS: MAX_MS / 1000, expiresAt: now + MAX_MS };
}

/** End one session (by its row id). Tells the TV through its push stream. */
function end(id, reason, { now = Date.now(), actorId = null, ip = null, notify = true } = {}) {
  const row = db().prepare('SELECT s.*, u.username, t.name AS device FROM household_sessions s LEFT JOIN users u ON u.id = s.user_id LEFT JOIN api_tokens t ON t.id = s.token_id WHERE s.id = ?').get(id);
  if (!row || row.ended_at != null) return false;
  const why = END_REASONS.includes(reason) || ['phone', 'admin', 'expired', 'replaced', 'user', 'device'].includes(reason) ? reason : 'app';
  db().prepare('UPDATE household_sessions SET ended_at = ?, ended_reason = ? WHERE id = ? AND ended_at IS NULL').run(now, why, id);
  log('household_signout', `"${row.username || '?'}" signed out of the household device "${row.device || 'TV'}" (${why})`, {
    ip, source: actorId != null ? 'admin' : 'user', details: { userId: row.user_id, tokenId: row.token_id, reason: why, actorId },
  });
  if (notify) {
    try { require('./notify/control').householdSession(row.token_id, { state: 'ended', reason: why }); } catch { /* best-effort */ }
  }
  return true;
}

/**
 * The session a household device sends (header X-GC-Session), if it is still
 * valid; rolls last_used_at. An invalid one is ended. → { id, userId } | null
 */
function check(tokenId, value, now = Date.now()) {
  if (typeof value !== 'string' || !SESSION_RE.test(value)) return null;
  const row = db().prepare('SELECT * FROM household_sessions WHERE hash = ?').get(sha(value));
  if (!row || row.ended_at != null || row.token_id !== tokenId) return null;
  const t = db().prepare('SELECT device_role FROM api_tokens WHERE id = ?').get(tokenId);
  if (!t || t.device_role !== 'household') { end(row.id, 'device', { now }); return null; }
  if (now >= row.expires_at) { end(row.id, 'max', { now }); return null; }
  if (now - row.last_used_at >= IDLE_MS + IDLE_GRACE_MS) { end(row.id, 'expired', { now }); return null; }
  if (!mayUse(row.user_id)) { end(row.id, 'user', { now }); return null; }
  if (now - row.last_used_at >= TOUCH_EVERY_MS) db().prepare('UPDATE household_sessions SET last_used_at = ? WHERE id = ?').run(now, row.id);
  return { id: row.id, userId: row.user_id, expiresAt: row.expires_at, createdAt: row.created_at, via: row.via };
}

/** What the TV shows about its current session. */
function describe(s) {
  const u = userRow(s.userId);
  return { user: personOf(u), via: s.via, expiresAt: s.expiresAt, idleS: IDLE_MS / 1000, maxS: MAX_MS / 1000 };
}

/** The TV signs out (its own session only). */
function signOut(tokenId, sessionId, reason, ip = null) {
  const row = db().prepare('SELECT id FROM household_sessions WHERE id = ? AND token_id = ? AND ended_at IS NULL').get(sessionId, tokenId);
  return row ? end(row.id, reason, { ip, notify: false }) : false;
}

/** The person's own sessions on household devices that still run (phone: "Am TV angemeldet"). */
function listForUser(userId, now = Date.now()) {
  return db().prepare(`SELECT s.id, s.via, s.created_at, s.last_used_at, s.expires_at, t.name AS device
      FROM household_sessions s JOIN api_tokens t ON t.id = s.token_id
    WHERE s.user_id = ? AND s.ended_at IS NULL AND t.device_role = 'household' AND s.expires_at > ? AND s.last_used_at > ?
    ORDER BY s.created_at DESC`).all(userId, now, now - IDLE_MS - IDLE_GRACE_MS)
    .map((r) => ({ id: r.id, device: r.device, via: r.via, createdAt: r.created_at, lastUsedAt: r.last_used_at, expiresAt: r.expires_at }));
}

/** The person ends one of their sessions (or all with id null) from the phone. → number ended */
function endForUser(userId, { id = null, reason = 'phone', actorId = null, ip = null } = {}) {
  const rows = id == null
    ? db().prepare('SELECT id FROM household_sessions WHERE user_id = ? AND ended_at IS NULL').all(userId)
    : db().prepare('SELECT id FROM household_sessions WHERE user_id = ? AND id = ? AND ended_at IS NULL').all(userId, id);
  let n = 0;
  for (const r of rows) if (end(r.id, reason, { actorId, ip })) n++;
  return n;
}

/** Every session that runs now (administration). */
function listActive(now = Date.now()) {
  return db().prepare(`SELECT s.id, s.via, s.created_at, s.expires_at, s.last_used_at, t.name AS device, u.display_name, u.username
      FROM household_sessions s JOIN api_tokens t ON t.id = s.token_id JOIN users u ON u.id = s.user_id
    WHERE s.ended_at IS NULL AND t.device_role = 'household' AND s.expires_at > ? AND s.last_used_at > ?
    ORDER BY s.created_at DESC`).all(now, now - IDLE_MS - IDLE_GRACE_MS)
    .map((r) => ({ id: r.id, device: r.device, person: r.display_name || r.username, via: r.via, createdAt: r.created_at, expiresAt: r.expires_at }));
}

/**
 * The running sessions of these people on household devices (notify/householdLive.js: their live notices on the TV):
 * not ended, within the maximum and the idle limit, on a token that is still a household device, the person may
 * still sign in. → [{ id, tokenId, userId, hash }] — the hash never leaves the server whole.
 */
function activeFor(userIds, now = Date.now()) {
  const ids = [...new Set((userIds || []).filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (!ids.length) return [];
  const rows = db().prepare(`SELECT s.id, s.token_id, s.user_id, s.hash FROM household_sessions s JOIN api_tokens t ON t.id = s.token_id
    WHERE s.user_id IN (${ids.map(() => '?').join(',')}) AND s.ended_at IS NULL AND t.device_role = 'household'
      AND s.expires_at > ? AND s.last_used_at > ?`).all(...ids, now, now - IDLE_MS - IDLE_GRACE_MS);
  const allowed = new Map();
  return rows.filter((r) => {
    if (!allowed.has(r.user_id)) allowed.set(r.user_id, mayUse(r.user_id));
    return allowed.get(r.user_id);
  }).map((r) => ({ id: r.id, tokenId: r.token_id, userId: r.user_id, hash: r.hash }));
}

/** An administrator ends a session. */
function endByAdmin(id, { actorId = null, ip = null } = {}) {
  if (!end(id, 'admin', { actorId, ip })) throw coded('not_found');
  return listActive();
}

// ─── Requests ──────────────────────────────────────────────────────────

const OPEN_PATHS = /^\/household(?:\/.*)?$/;

/**
 * Express middleware after requireAuth + household.adoptOnRequest on the
 * /api/v1/client mounts: a household device that sends X-GC-Session gets
 * req.householdSession = { id, userId, … } when the session is valid. An
 * invalid one: 401 session_expired (the TV goes back to the household
 * view), except below /household (sign in again, sign out, ask).
 */
function sessionOnRequest(req, res, next) {
  req.householdSession = null;
  const raw = req.headers && req.headers[HEADER];
  if (!req.tokenAuth || req.tokenDeviceRole !== 'household' || raw == null) return next();
  const s = check(req.tokenId, String(raw));
  if (s) {
    req.householdSession = s;
    return next();
  }
  if (OPEN_PATHS.test(String(req.path || '').toLowerCase())) return next();
  res.set('Cache-Control', 'no-store');
  return res.status(401).json({ ok: false, code: 'session_expired', error: 'session_expired' });
}

function _resetForTest() { signins.clear(); userFailures.clear(); }

module.exports = {
  start, info, approve, poll, signInWithPin, people, children, setChildAllowed, isChild, mayUse, refusal,
  check, describe, signOut, listForUser, endForUser, listActive, activeFor, endByAdmin, end, sessionOnRequest, normalizeCode,
  SIGNIN_TTL_MS, POLL_INTERVAL_S, POLL_MIN_MS, MAX_ATTEMPTS, USER_FAIL_LIMIT, IDLE_MS, IDLE_GRACE_MS, MAX_MS, END_REASONS, HEADER,
  _resetForTest, _signins: signins,
};
