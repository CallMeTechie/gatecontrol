'use strict';

const crypto = require('node:crypto');
const argon2 = require('argon2');
const OTPAuth = require('otpauth');
const { getDb } = require('../db/connection');
const { encrypt, decrypt } = require('../utils/crypto');
const argon2Options = require('../utils/argon2Options');
const activity = require('./activity');
// Looked up on the module at call time (not destructured) so tests can stub
// the mail transport.
const emailService = require('./email');
const logger = require('../utils/logger');

// ---------------------------------------------------------------------------
// Session cleanup
// ---------------------------------------------------------------------------

let cleanupInterval = null;
const SESSION_MS = 86400000; // how long somebody stays signed in unless it says otherwise

/**
 * Delete expired sessions, stale 2FA pending sessions (>5 min), and used/expired OTPs
 */
function runCleanup() {
  try {
    const db = getDb();

    // Expired sessions
    const expiredSessions = db.prepare(`
      DELETE FROM route_auth_sessions WHERE datetime(expires_at) <= datetime('now')
    `).run();

    // Stale 2FA pending sessions older than 5 minutes
    const stalePending = db.prepare(`
      DELETE FROM route_auth_sessions
      WHERE two_factor_pending = 1
        AND created_at <= datetime('now', '-5 minutes')
    `).run();

    // Used or expired OTPs
    const expiredOtps = db.prepare(`
      DELETE FROM route_auth_otp
      WHERE used = 1 OR datetime(expires_at) <= datetime('now')
    `).run();

    // Orphan guest sessions of expired/revoked share links, then the links
    const expiredShareSessions = db.prepare(`
      DELETE FROM route_auth_sessions
      WHERE share_link_id IN (
        SELECT id FROM route_auth_share_links
        WHERE revoked_at IS NOT NULL OR datetime(expires_at) <= datetime('now')
      )
    `).run();
    // Guests whose link is gone: nobody could end them any more
    const guestsWithoutLink = db.prepare("DELETE FROM route_auth_sessions WHERE email = 'share' AND share_link_id IS NULL").run();
    const expiredShareLinks = db.prepare(`
      DELETE FROM route_auth_share_links
      WHERE revoked_at IS NOT NULL OR datetime(expires_at) <= datetime('now')
    `).run();

    logger.debug(
      {
        expiredSessions: expiredSessions.changes,
        stalePending: stalePending.changes,
        expiredOtps: expiredOtps.changes,
        expiredShareSessions: expiredShareSessions.changes,
        expiredShareLinks: expiredShareLinks.changes,
        guestsWithoutLink: guestsWithoutLink.changes,
      },
      'Route auth session cleanup complete'
    );
  } catch (err) {
    logger.warn({ err: err.message }, 'Route auth session cleanup failed');
  }
}

/**
 * Start the periodic session cleanup (now and every 15 minutes)
 */
function startSessionCleanup() {
  if (cleanupInterval) return;
  runCleanup();
  cleanupInterval = setInterval(require('../utils/loopStall').task('routeAuth.cleanup', runCleanup), 15 * 60 * 1000);
  cleanupInterval.unref();
  logger.info('Route auth session cleanup started (15 min interval)');
}

/**
 * Stop the periodic session cleanup
 */
function stopSessionCleanup() {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
    logger.info('Route auth session cleanup stopped');
  }
}

// ---------------------------------------------------------------------------
// Route Auth CRUD
// ---------------------------------------------------------------------------

/**
 * Get auth config for a route
 */
function getAuthForRoute(routeId) {
  const db = getDb();
  return db.prepare('SELECT * FROM route_auth WHERE route_id = ?').get(routeId);
}

/**
 * Get auth config by domain (only enabled routes)
 */
function getAuthByDomain(domain) {
  const db = getDb();
  return db.prepare(`
    SELECT ra.*
    FROM route_auth ra
    JOIN routes r ON r.id = ra.route_id
    WHERE r.domain = ? AND r.enabled = 1
  `).get(domain);
}

/**
 * Boolean-ish → 0/1 (true, 1, '1', 'true', 'on' → 1; everything else → 0).
 * Used for app_login ("Anmeldung aus den GateControl-Apps erlauben").
 */
function toFlag(v) {
  if (v === true || v === 1) return 1;
  if (typeof v === 'string') return ['1', 'true', 'on', 'yes'].includes(v.trim().toLowerCase()) ? 1 : 0;
  return 0;
}

/**
 * Who has to sign in again after this change: 'all' when they came in another way than what holds now (address, kind, second
 * factor, a new password or app key, a shorter stay), 'apps' when only the automatic sign-in of the apps was switched off,
 * null when nothing of it changed. was: the stored row, undefined for none.
 */
function endedBy(was, data) {
  if (!was) return 'all';
  const has = (k) => data[k] !== undefined;
  const text = (v) => String(v == null ? '' : v).trim().toLowerCase();
  const second = (on, method) => (on ? method || '' : 'none');
  if (has('auth_type') && data.auth_type !== was.auth_type) return 'all';
  if (has('email') && text(data.email) !== text(was.email)) return 'all';
  if (data.password) return 'all';
  if (second(has('two_factor_enabled') ? data.two_factor_enabled : was.two_factor_enabled, has('two_factor_method') ? data.two_factor_method : was.two_factor_method) !== second(was.two_factor_enabled, was.two_factor_method)) return 'all';
  if (has('session_max_age') && (Number(data.session_max_age) || SESSION_MS) < (Number(was.session_max_age) || SESSION_MS)) return 'all';
  if (data.totp_secret) { let same = false; try { same = decrypt(was.totp_secret_encrypted) === data.totp_secret; } catch { same = false; } if (!same) return 'all'; }
  return has('app_login') && was.app_login === 1 && !toFlag(data.app_login) ? 'apps' : null;
}
/**
 * Does the sign-in read before still hold? Asked after every wait and right before a session is made: a session made after
 * endSessions() would otherwise stay. A longer stay changes nothing for who signs in now.
 */
function stillHolds(read) {
  const now = getAuthForRoute(read.route_id);
  const same = ['id', 'auth_type', 'email', 'password_hash', 'totp_secret_encrypted', 'two_factor_enabled', 'two_factor_method'];
  return !!now && same.every((k) => now[k] === read[k]) && (now.session_max_age || SESSION_MS) >= (read.session_max_age || SESSION_MS);
}
/** Sessions of the apps and of guests are named like this (routes/routeAuth.js, shareLinks.js): no person has such an address. */
const isAppName = (email) => /^\s*(app:|share\s*$)/i.test(String(email == null ? '' : email));
/** Guests stay: they came in with a link of their own, which ends by itself or with shareLinks.js. */
function endSessions(routeId, who) {
  const db = getDb();
  if (who === 'all') db.prepare('DELETE FROM route_auth_otp WHERE route_id = ?').run(routeId);
  return db.prepare(`DELETE FROM route_auth_sessions WHERE route_id = ? AND share_link_id IS NULL${who === 'apps' ? " AND email LIKE 'app:%'" : ''}`).run(routeId).changes;
}

/**
 * Create or update auth config for a route. Whoever is signed in under the old one has to do it again (endedBy).
 * Disables basic_auth on the route (mutual exclusivity).
 * Hashes password with argon2, encrypts TOTP secret.
 */
async function createOrUpdateAuth(routeId, data, ipAddress) {
  require('./routeHold').assertFree(routeId);
  const db = getDb();

  const {
    auth_type,
    two_factor_enabled,
    two_factor_method,
    email,
    password,
    totp_secret,
    session_max_age,
    app_login,
  } = data;

  if (isAppName(email)) throw Object.assign(new Error('This is no e-mail address'), { code: 'EMAIL_INVALID' });

  // Hash password if provided
  let passwordHash = undefined;
  if (password !== undefined && password !== null && password !== '') {
    passwordHash = await argon2.hash(password, argon2Options);
  }

  // Encrypt TOTP secret if provided
  let totpSecretEncrypted = undefined;
  if (totp_secret !== undefined && totp_secret !== null && totp_secret !== '') {
    totpSecretEncrypted = encrypt(totp_secret);
  }

  const existing = db.prepare('SELECT * FROM route_auth WHERE route_id = ?').get(routeId);
  const who = endedBy(existing, data);
  let ended = 0;
  db.transaction(() => {
    if (existing) {
      // Build dynamic UPDATE
      const fields = [];
      const values = [];

      if (auth_type !== undefined) { fields.push('auth_type = ?'); values.push(auth_type); }
      if (two_factor_enabled !== undefined) { fields.push('two_factor_enabled = ?'); values.push(two_factor_enabled ? 1 : 0); }
      if (two_factor_method !== undefined) { fields.push('two_factor_method = ?'); values.push(two_factor_method); }
      if (email !== undefined) { fields.push('email = ?'); values.push(email); }
      if (passwordHash !== undefined) { fields.push('password_hash = ?'); values.push(passwordHash); }
      if (totpSecretEncrypted !== undefined) { fields.push('totp_secret_encrypted = ?'); values.push(totpSecretEncrypted); }
      if (session_max_age !== undefined) { fields.push('session_max_age = ?'); values.push(session_max_age); }
      if (app_login !== undefined) { fields.push('app_login = ?'); values.push(toFlag(app_login)); }

      if (fields.length > 0) {
        fields.push("updated_at = datetime('now')");
        values.push(routeId);
        db.prepare(`UPDATE route_auth SET ${fields.join(', ')} WHERE route_id = ?`).run(...values);
      }
    } else {
      db.prepare(`
        INSERT INTO route_auth (route_id, auth_type, two_factor_enabled, two_factor_method, email, password_hash, totp_secret_encrypted, session_max_age, app_login)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        routeId,
        auth_type || 'password',
        two_factor_enabled ? 1 : 0,
        two_factor_method || null,
        email || null,
        passwordHash || null,
        totpSecretEncrypted || null,
        session_max_age !== undefined ? session_max_age : SESSION_MS,
        toFlag(app_login)
      );
    }

    // Disable basic_auth on the route (mutual exclusivity)
    db.prepare(`
      UPDATE routes SET basic_auth_enabled = 0, updated_at = datetime('now') WHERE id = ?
    `).run(routeId);
    if (who) ended = endSessions(routeId, who);
  })();

  activity.log('route_auth_updated', `Route auth configured for route ${routeId}`, {
    details: { routeId, auth_type, two_factor_enabled, two_factor_method, app_login: app_login === undefined ? undefined : !!toFlag(app_login), ...(ended ? { sessions_ended: ended } : {}) },
    source: 'admin',
    ipAddress,
    severity: 'success',
  });

  return getAuthForRoute(routeId);
}

/**
 * Delete auth config for a route (also removes sessions and OTPs)
 */
function deleteAuth(routeId, ipAddress) {
  require('./routeHold').assertFree(routeId);
  const db = getDb();

  db.prepare('DELETE FROM route_auth_otp WHERE route_id = ?').run(routeId);
  db.prepare('DELETE FROM route_auth_sessions WHERE route_id = ?').run(routeId);
  db.prepare('DELETE FROM route_auth WHERE route_id = ?').run(routeId);

  activity.log('route_auth_deleted', `Route auth removed for route ${routeId}`, {
    details: { routeId },
    source: 'admin',
    ipAddress,
    severity: 'warning',
  });
}

// ---------------------------------------------------------------------------
// Session management
// ---------------------------------------------------------------------------

/**
 * Create a new session for a route auth login
 */
/** tokenId: the access of the app that opened it — the session ends with the access and rests with its device */
function createSession(routeId, email, ip, maxAge, twoFactorPending = false, tokenId = null) {
  const db = getDb();
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + maxAge).toISOString();

  db.prepare(`
    INSERT INTO route_auth_sessions (id, route_id, email, ip_address, two_factor_pending, expires_at, token_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, routeId, email, ip || null, twoFactorPending ? 1 : 0, expiresAt, tokenId);

  return { id, expiresAt };
}

/**
 * Verify a session is valid and not pending 2FA
 */
function verifySession(sessionId, routeId) {
  const db = getDb();
  const s = db.prepare(`
    SELECT * FROM route_auth_sessions
    WHERE id = ?
      AND route_id = ?
      AND two_factor_pending = 0
      AND datetime(expires_at) > datetime('now')
  `).get(sessionId, routeId);
  if (!s || s.token_id == null) return s;
  const token = db.prepare('SELECT peer_id, installation_id FROM api_tokens WHERE id = ?').get(s.token_id);
  return token && !require('./deviceAccess').resting(token) ? s : undefined;
}

/**
 * Get a session by id (includes pending sessions)
 */
function getSession(sessionId) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM route_auth_sessions
    WHERE id = ? AND datetime(expires_at) > datetime('now')
  `).get(sessionId);
}

/**
 * Complete 2FA: clear the pending flag and extend session expiry
 */
function completeTwoFactor(sessionId) {
  const db = getDb();

  // Find a 2FA pending session created <5 minutes ago
  const session = db.prepare(`
    SELECT ras.*, ra.session_max_age
    FROM route_auth_sessions ras
    JOIN route_auth ra ON ra.route_id = ras.route_id
    WHERE ras.id = ?
      AND ras.two_factor_pending = 1
      AND ras.created_at > datetime('now', '-5 minutes')
      AND datetime(ras.expires_at) > datetime('now')
  `).get(sessionId);

  if (!session) return null;

  const newExpiresAt = new Date(Date.now() + session.session_max_age).toISOString();

  db.prepare(`
    UPDATE route_auth_sessions
    SET two_factor_pending = 0, expires_at = ?
    WHERE id = ?
  `).run(newExpiresAt, sessionId);

  return { ...session, two_factor_pending: 0, expires_at: newExpiresAt };
}

/**
 * Delete a session
 */
function deleteSession(sessionId) {
  const db = getDb();
  db.prepare('DELETE FROM route_auth_sessions WHERE id = ?').run(sessionId);
}

// ---------------------------------------------------------------------------
// Password verification
// ---------------------------------------------------------------------------

/**
 * Is a password the first step here? A stored hash alone says nothing: it stays when the kind is changed. 'password' is the
 * kind CON10ER makes; with a second factor the first step is always the password (pages/route-auth-login.njk).
 */
const usesPassword = (a) => !!a && (a.auth_type === 'email_password' || a.auth_type === 'password' || !!a.two_factor_enabled);

/**
 * Verify a user's email and password against the stored auth config.
 * Constant-time across existence: always runs argon2.verify against a
 * dummy hash when the config/email is missing, so a timing side-channel
 * cannot enumerate which emails are registered for a route.
 */
const ROUTE_AUTH_DUMMY_HASH = '$argon2id$v=19$m=19456,t=2,p=1$Wm10dWh5V1VmMFI0b3V0Yg$qQ9zSuE6kG5lcGDBPa4htcoOPRkMiPwCfvV1Cq3pCI0';
async function verifyPassword(authConfig, email, password) {
  const hash = (authConfig && authConfig.password_hash) ? authConfig.password_hash : ROUTE_AUTH_DUMMY_HASH;
  let pwOk = false;
  try { pwOk = await argon2.verify(hash, password); } catch { pwOk = false; }
  if (!usesPassword(authConfig) || !authConfig.email || !authConfig.password_hash) return false;
  if (authConfig.email !== email) return false;
  return pwOk;
}

// ---------------------------------------------------------------------------
// OTP
// ---------------------------------------------------------------------------

/**
 * Generate a 6-digit OTP code as a zero-padded string
 */
function generateOtp() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

/**
 * Hash an OTP code with SHA-256, returning hex
 */
function hashOtp(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

/**
 * Invalidate previous OTPs for this route+email and store a new one.
 * Synchronous, so a code verified right after the request finds it.
 * → { code, expiresAt }
 */
function issueOtp(routeId, email) {
  const db = getDb();

  // Invalidate previous OTPs
  db.prepare(`
    UPDATE route_auth_otp SET used = 1
    WHERE route_id = ? AND email = ? AND used = 0
  `).run(routeId, email);

  const code = generateOtp();
  const codeHash = hashOtp(code);
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString(); // 5 minutes

  db.prepare(`
    INSERT INTO route_auth_otp (route_id, code_hash, email, expires_at)
    VALUES (?, ?, ?, ?)
  `).run(routeId, codeHash, email, expiresAt);

  return { code, expiresAt };
}

function logOtpSent(routeId, email, domain, ip) {
  activity.log('route_auth_otp_sent', `OTP sent to ${maskEmail(email)} for route ${routeId}`, {
    details: { routeId, email: maskEmail(email), domain },
    source: 'system',
    ipAddress: ip || null,
    severity: 'info',
  });
}

/**
 * Invalidate previous OTPs for this route+email, insert a new one, send via email
 * (waits for the mail server).
 */
async function createAndSendOtp(routeId, email, domain, lang, { ip = null } = {}) {
  const { code, expiresAt } = issueOtp(routeId, email);
  await emailService.sendOtpEmail({ to: email, code, domain, lang });
  logOtpSent(routeId, email, domain, ip);
  return { expiresAt };
}

/**
 * Like createAndSendOtp, but the mail goes out in the background: the code is
 * stored at once, the answer of the login page does not wait for (and so
 * cannot reveal anything through) the mail server. A failed delivery is
 * logged (route_auth_otp_failed); never throws.
 */
function sendOtpInBackground(routeId, email, domain, lang, { ip = null } = {}) {
  const { code, expiresAt } = issueOtp(routeId, email);
  Promise.resolve()
    .then(() => emailService.sendOtpEmail({ to: email, code, domain, lang }))
    .then(() => logOtpSent(routeId, email, domain, ip))
    .catch((err) => {
      logger.warn({ routeId, domain, err: err && err.message }, 'route auth: code e-mail could not be sent');
      try {
        activity.log('route_auth_otp_failed', `OTP e-mail to ${maskEmail(email)} for route ${routeId} could not be sent`, {
          details: { routeId, email: maskEmail(email), domain, error: String((err && err.message) || err).slice(0, 200) },
          source: 'system',
          ipAddress: ip || null,
          severity: 'warning',
        });
      } catch { /* best-effort */ }
    });
  return { expiresAt };
}

/**
 * Verify an OTP: find latest unused non-expired, compare hash, mark used
 */
function verifyOtp(routeId, email, code) {
  const db = getDb();
  const inputHash = hashOtp(code);

  // Atomic fetch-and-mark-used to prevent TOCTOU race condition
  // Two concurrent requests with the same OTP can no longer both succeed
  const markUsed = db.transaction(() => {
    const otp = db.prepare(`
      SELECT * FROM route_auth_otp
      WHERE route_id = ?
        AND email = ?
        AND used = 0
        AND datetime(expires_at) > datetime('now')
      ORDER BY created_at DESC
      LIMIT 1
    `).get(routeId, email);

    if (!otp) return null;

    // Timing-safe comparison to prevent side-channel attacks
    let isValid = false;
    try {
      const a = Buffer.from(otp.code_hash, 'hex');
      const b = Buffer.from(inputHash, 'hex');
      isValid = a.length === b.length && crypto.timingSafeEqual(a, b);
    } catch {
      isValid = false;
    }

    if (isValid) {
      db.prepare('UPDATE route_auth_otp SET used = 1 WHERE id = ?').run(otp.id);
    }

    return isValid;
  });

  const result = markUsed();
  return result === true;
}

// ---------------------------------------------------------------------------
// TOTP — replay prevention
// ---------------------------------------------------------------------------

// 3 x 30s periods — matches verifyTotp's window:1. A code older than this can
// no longer validate, so replay records past it are safe to prune.
const TOTP_REPLAY_WINDOW_MS = 90000;

function _totpHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// Atomically record a consumed TOTP code. Returns true if THIS call claimed it
// (first use), false if it was already recorded (replay). The UNIQUE(route_id,
// token_hash) constraint makes the claim race-safe across concurrent requests,
// and persisting it in SQLite means the guard survives a process restart
// (the previous in-memory map did not).
function markTotpUsed(routeId, token) {
  const db = getDb();
  const now = Date.now();
  let claimed = true;
  try {
    const info = db.prepare(
      'INSERT OR IGNORE INTO route_auth_totp_used (route_id, token_hash, used_at) VALUES (?, ?, ?)'
    ).run(routeId, _totpHash(token), now);
    claimed = info.changes > 0;
  } catch (err) {
    // Fail open (treat as claimed) so a DB hiccup never blocks a valid login;
    // the isTotpUsed pre-check still guards the common single-process case.
    logger.warn({ err: err.message }, 'Failed to record used TOTP code');
  }
  try {
    db.prepare('DELETE FROM route_auth_totp_used WHERE used_at < ?').run(now - TOTP_REPLAY_WINDOW_MS);
  } catch { /* opportunistic cleanup — ignore errors */ }
  return claimed;
}

function isTotpUsed(routeId, token) {
  const cutoff = Date.now() - TOTP_REPLAY_WINDOW_MS;
  try {
    const row = getDb().prepare(
      'SELECT 1 FROM route_auth_totp_used WHERE route_id = ? AND token_hash = ? AND used_at >= ?'
    ).get(routeId, _totpHash(token), cutoff);
    return !!row;
  } catch (err) {
    // Fail open on a read error so valid logins still work.
    logger.warn({ err: err.message }, 'Failed to check TOTP replay state');
    return false;
  }
}

// ---------------------------------------------------------------------------
// TOTP
// ---------------------------------------------------------------------------

/**
 * Generate a new TOTP secret for the given domain
 * Returns { secret: base32String, uri: otpauthUri }
 */
function generateTotpSecret(domain) {
  const secret = new OTPAuth.Secret();
  const totp = new OTPAuth.TOTP({
    issuer: 'GateControl',
    label: domain,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret,
  });

  return {
    secret: secret.base32,
    uri: totp.toString(),
  };
}

/**
 * Verify a TOTP token against an encrypted secret
 */
/**
 * Pure check of a 6-digit code against an encrypted base32 secret
 * (SHA1 / 30 s / window ±1, constant-time compare inside otpauth).
 * No replay tracking — callers layer their own (route_auth_totp_used here,
 * admin_totp_used for the admin login). Returns true/false only.
 */
function checkTotpCode(encryptedSecret, token) {
  let secretBase32;
  try {
    secretBase32 = decrypt(encryptedSecret);
  } catch (err) {
    logger.warn({ err: err.message }, 'Failed to decrypt TOTP secret');
    return false;
  }
  if (!/^\d{6}$/.test(String(token || ''))) return false;

  const totp = new OTPAuth.TOTP({
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });

  return totp.validate({ token: String(token), window: 1 }) !== null;
}

function verifyTotp(encryptedSecret, token, routeId) {
  if (routeId && isTotpUsed(routeId, String(token))) {
    return false; // replay detected
  }

  if (!checkTotpCode(encryptedSecret, token)) return false;

  // Atomically claim the code. A lost claim means a concurrent request
  // consumed the same code first — treat that as a replay.
  if (routeId && !markTotpUsed(routeId, String(token))) {
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Mask an email address for safe logging: m***@example.com
 */
function maskEmail(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return '***';
  const [local, domain] = email.split('@');
  if (!local || local.length === 0) return `***@${domain}`;
  return `${local[0]}***@${domain}`;
}

module.exports = {
  endedBy,
  // Cleanup
  startSessionCleanup,
  stopSessionCleanup,
  _runCleanupForTest: runCleanup,
  // CRUD
  getAuthForRoute,
  getAuthByDomain,
  createOrUpdateAuth,
  deleteAuth,
  stillHolds,
  isAppName,
  // Sessions
  createSession,
  verifySession,
  getSession,
  completeTwoFactor,
  deleteSession,
  // Password
  verifyPassword,
  // OTP
  generateOtp,
  hashOtp,
  createAndSendOtp,
  sendOtpInBackground,
  issueOtp,
  verifyOtp,
  // TOTP
  generateTotpSecret,
  verifyTotp,
  checkTotpCode,
  totpHash: _totpHash,
  TOTP_REPLAY_WINDOW_MS,
  // Helpers
  maskEmail,
};
