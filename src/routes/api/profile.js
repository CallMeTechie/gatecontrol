'use strict';

// Own-account two-factor management (docs/feature-admin-2fa.md), portal PIN
// and profile picture / favourite colour (docs/feature-avatars.md).
// Session-only (no API tokens), CSRF via the /api/v1 aggregator.

const { Router } = require('express');
const argon2 = require('argon2');
const { getDb } = require('../../db/connection');
const twoFactor = require('../../services/adminTwoFactor');
const { twoFactorSetupLimiter, confirmLimiter } = require('../../middleware/rateLimit');
const { isRequired } = require('../../middleware/twoFactorPolicy');
const { confirmIdentity, refuse, targetFrom } = require('../../middleware/confirmIdentity');
const reauth = require('../../services/reauth');
const logger = require('../../utils/logger');
const { personId } = require('../../utils/principal');

const router = Router();

router.use((req, res, next) => {
  if (personId(req) === null) {
    return res.status(403).json({ ok: false, error: req.t('two_fa.error_session_required') });
  }
  next();
});

async function passwordMatches(userId, password) {
  if (typeof password !== 'string' || !password) return false;
  const row = getDb().prepare('SELECT password_hash FROM users WHERE id = ?').get(userId);
  if (!row || !row.password_hash || row.password_hash === '!') return false;
  try { return await argon2.verify(row.password_hash, password); } catch { return false; }
}

function fail(res, err, req) {
  const map = { NOT_FOUND: 404, ALREADY_ENABLED: 409, NO_SETUP: 400, NOT_ENABLED: 409 };
  const status = map[err && err.code] || 500;
  if (status === 500) logger.error({ err: err.message }, 'Profile 2FA handler failed');
  return res.status(status).json({ ok: false, error: status === 500 ? req.t('common.error') : err.message, code: err.code || 'ERROR' });
}

// Passkeys (WebAuthn): own router, same session-only guard as above.
router.use('/passkeys', require('./profilePasskeys'));

// ─── „Bist du es?“ before a change of the sign-in (middleware/confirmIdentity.js) ───
// The request that follows carries the token in X-GC-Confirm.
const confirmPurpose = (req) => `account:${req.sessionID}`; // a ticket belongs to the session that began it
// A setup is finished in the browser session that began it (and confirmed for it).
const SETUP_TTL_MS = 30 * 60 * 1000;

/**
 * POST /api/v1/profile/confirm/begin { for: { method, path }, level? } — the request it is for and the level that request
 * asked for (REAUTH_REQUIRED) → { id, methods: { passkey, totp, password, waiting? }, passkeyOptions? }
 */
router.post('/confirm/begin', confirmLimiter, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const target = targetFrom(b.for);
    if (!target) return res.status(400).json({ ok: false, error: req.t('confirm.err.failed'), code: 'INVALID' });
    // the level only picks what the dialog offers; the request itself decides (confirmIdentity)
    const data = await reauth.begin(req.session.userId, confirmPurpose(req), { any: true, strong: b.level === 'strong', admin: b.level === 'admin', target });
    return res.json({ ok: true, data });
  } catch (err) {
    return fail(res, err, req);
  }
});

/** POST /api/v1/profile/confirm/finish { id, password | code | passkey } → { token } (one request, 2 minutes) */
router.post('/confirm/finish', confirmLimiter, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const r = await reauth.finish(b.id, req.session.userId, confirmPurpose(req),
      { password: b.password, code: b.code, passkey: b.passkey }, { sid: req.sessionID });
    if (!r.method) return refuse(req, res, r);
    return res.json({ ok: true, data: { token: reauth.grant(req.session.userId, req.sessionID, r.target, r.method) } });
  } catch (err) {
    return fail(res, err, req);
  }
});

/** GET /api/v1/profile/2fa — status for the profile card */
router.get('/2fa', (req, res) => {
  const status = twoFactor.getStatus(req.session.userId);
  if (!status) return res.status(404).json({ ok: false, error: req.t('error.settings.user_not_found') });
  res.json({ ok: true, data: { ...status, required: isRequired() } });
});

/** POST /api/v1/profile/2fa/setup (confirmed) → { secret, otpauth_url } (not active yet) */
router.post('/2fa/setup', twoFactorSetupLimiter, async (req, res) => {
  try {
    // an active 2FA: its own answer first (409), nothing to confirm
    if (!twoFactor.isEnabled(req.session.userId) && !(await confirmIdentity(req, res, { password: true }))) return;
    const data = twoFactor.beginSetup(req.session.userId);
    req.session.twoFactorSetup = { userId: req.session.userId, at: Date.now() };
    res.json({ ok: true, data });
  } catch (err) {
    fail(res, err, req);
  }
});

/** POST /api/v1/profile/2fa/confirm { code } → { recovery_codes } (shown once) */
router.post('/2fa/confirm', twoFactorSetupLimiter, async (req, res) => {
  try {
    const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
    if (!code) return res.status(400).json({ ok: false, error: req.t('two_fa.error_code_required') });
    const begun = req.session.twoFactorSetup;
    if (!twoFactor.isEnabled(req.session.userId)
      && !(begun && begun.userId === req.session.userId && Date.now() - begun.at <= SETUP_TTL_MS)) {
      return res.status(400).json({ ok: false, error: req.t('two_fa.error_setup_expired'), code: 'NO_SETUP' });
    }
    const result = await twoFactor.confirmSetup(req.session.userId, code, req.ip);
    if (!result.ok) return res.status(400).json({ ok: false, error: req.t('two_fa.error_code_invalid'), code: 'CODE_INVALID' });
    delete req.session.twoFactorSetup;
    res.json({ ok: true, data: { recovery_codes: result.recovery_codes } });
  } catch (err) {
    fail(res, err, req);
  }
});

/**
 * POST /api/v1/profile/2fa/recovery-codes (confirmed) → fresh codes. With a factor that counts only that confirms: such
 * a code switches 2FA off, so the password alone must not make new ones.
 */
router.post('/2fa/recovery-codes', twoFactorSetupLimiter, async (req, res) => {
  try {
    if (!(await confirmIdentity(req, res, { password: true, level: 'strong' }))) return;
    const recovery_codes = await twoFactor.regenerateRecoveryCodes(req.session.userId, req.ip);
    res.json({ ok: true, data: { recovery_codes } });
  } catch (err) {
    fail(res, err, req);
  }
});

/**
 * POST /api/v1/profile/2fa/disable { password, code } — 409 TWO_FA_REQUIRED under policy. `code`: of the app, or a
 * recovery code (a lost phone). An account without a password (company sign-in) sends the code only.
 */
router.post('/2fa/disable', twoFactorSetupLimiter, async (req, res) => {
  try {
    const userId = req.session.userId;
    if (isRequired()) {
      const me = getDb().prepare('SELECT role FROM users WHERE id = ?').get(userId);
      if (me && me.role === 'admin') {
        return res.status(409).json({ ok: false, error: req.t('two_fa.error_required_policy'), code: 'TWO_FA_REQUIRED' });
      }
    }
    if (!twoFactor.isEnabled(userId)) {
      return res.status(409).json({ ok: false, error: req.t('two_fa.error_not_enabled'), code: 'NOT_ENABLED' });
    }
    if (reauth.accountMethods(userId).password) {
      const r = await reauth.verifyDirect(userId, { password: req.body.password }, { sid: req.sessionID });
      if (!r.method && r.code === 'failed' && !r.reason) {
        return res.status(400).json({ ok: false, error: req.t('error.settings.password_incorrect'), code: 'PASSWORD_INVALID' });
      }
      if (!r.method) return refuse(req, res, r);
    }
    if (!reauth.mayTry(userId, req.sessionID)) return refuse(req, res, { code: 'locked', why: 'too many failed confirmations' });
    const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
    // each check refuses an empty or malformed input itself
    if (!twoFactor.verifyCode(userId, code) && !(await twoFactor.verifyRecoveryCode(userId, code))) {
      reauth.failed(userId, req.sessionID);
      return res.status(400).json({ ok: false, error: req.t('two_fa.error_code_invalid'), code: 'CODE_INVALID' });
    }
    twoFactor.disable(userId, req.ip);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err, req);
  }
});

// ─── Profile picture and favourite colour (docs/feature-avatars.md) ──────
// Own account only (admins and members with "Mein Bereich"):
//   GET    /api/v1/profile/avatar → { ok, user: { id, name, initials, color, colorHex, avatarUrl }, palette }
//   PUT    /api/v1/profile/avatar raw body → { ok, avatarUrl }
//   DELETE /api/v1/profile/avatar → { ok }
//   PUT    /api/v1/profile/color  { color: key | null } → { ok, color, colorHex }
const { avatarWriteLimiter } = require('../../middleware/rateLimit');
const { avatarUpload, handlers: avatarHandlers } = require('./avatarApi');
const ownAvatar = avatarHandlers((req) => req.session.userId, (req) => ({ actorId: req.session.userId, ip: req.ip, source: 'user' }));
router.get('/avatar', ownAvatar.profile);
router.put('/avatar', avatarWriteLimiter, avatarUpload, ownAvatar.putAvatar);
router.delete('/avatar', avatarWriteLimiter, ownAvatar.deleteAvatar);
router.put('/color', avatarWriteLimiter, ownAvatar.putColor);

// ─── Portal PIN (shared devices, "Wer bist du?") ──────────────────────────
// Own PIN only; setting or removing it needs the current password (it is a
// credential of its own). 4–6 digits, argon2 at rest (services/portalPin).
const { portalPinSetLimiter } = require('../../middleware/rateLimit');
const portalPin = require('../../services/portalPin');

/** GET /api/v1/profile/portal-pin → { has_pin } */
router.get('/portal-pin', (req, res) => {
  res.json({ ok: true, data: { has_pin: portalPin.hasPin(req.session.userId) } });
});

/** PUT /api/v1/profile/portal-pin { pin, password } */
router.put('/portal-pin', portalPinSetLimiter, async (req, res) => {
  try {
    const pin = typeof req.body.pin === 'string' ? req.body.pin.trim() : '';
    if (!portalPin.validPin(pin)) {
      return res.status(400).json({ ok: false, error: req.t('profile.pin.err_format'), code: 'INVALID_PIN' });
    }
    if (!(await passwordMatches(req.session.userId, req.body.password))) {
      return res.status(400).json({ ok: false, error: req.t('error.settings.password_incorrect'), code: 'PASSWORD_INVALID' });
    }
    await portalPin.setPin(req.session.userId, pin, { actorId: req.session.userId, ip: req.ip, source: 'user' });
    res.json({ ok: true, data: { has_pin: true } });
  } catch (err) {
    logger.error({ err: err.message }, 'Setting the portal PIN failed');
    res.status(500).json({ ok: false, error: req.t('common.error') });
  }
});

/** POST /api/v1/profile/portal-pin/remove { password } */
router.post('/portal-pin/remove', portalPinSetLimiter, async (req, res) => {
  try {
    if (!(await passwordMatches(req.session.userId, req.body && req.body.password))) {
      return res.status(400).json({ ok: false, error: req.t('error.settings.password_incorrect'), code: 'PASSWORD_INVALID' });
    }
    portalPin.clearPin(req.session.userId, { actorId: req.session.userId, ip: req.ip, source: 'user' });
    res.json({ ok: true, data: { has_pin: false } });
  } catch (err) {
    logger.error({ err: err.message }, 'Removing the portal PIN failed');
    res.status(500).json({ ok: false, error: req.t('common.error') });
  }
});

module.exports = router;
