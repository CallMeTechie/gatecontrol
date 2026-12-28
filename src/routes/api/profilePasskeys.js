'use strict';

// Own-account passkey management (docs/feature-admin-passkeys.md), mounted at
// /api/v1/profile/passkeys behind profile.js's session-only guard. CSRF is
// checked by the /api/v1 aggregator and once more on each POST here
// (idempotent; makes the protection visible at the route).
//
// Adding and removing a passkey needs a fresh confirmation (middleware/confirmIdentity.js): password, a passkey that
// counts already or a 2FA code — an open session, however young, is not enough.

const { Router } = require('express');
const passkeys = require('../../services/adminPasskeys');
const { passkeyManageLimiter } = require('../../middleware/rateLimit');
const { csrfProtection } = require('../../middleware/csrf');
const { confirmIdentity } = require('../../middleware/confirmIdentity');
const logger = require('../../utils/logger');

const router = Router();

function fail(res, err, req) {
  const map = { NOT_FOUND: 404, LIMIT: 409, DUPLICATE: 409, UNAVAILABLE: 503, NO_CHALLENGE: 400, VERIFY_FAILED: 400, INVALID: 400 };
  const keys = {
    NOT_FOUND: 'passkey.error_not_found',
    LIMIT: 'passkey.error_limit',
    DUPLICATE: 'passkey.error_duplicate',
    UNAVAILABLE: 'passkey.error_unavailable',
    NO_CHALLENGE: 'passkey.error_expired',
    VERIFY_FAILED: 'passkey.error_verify',
    INVALID: 'passkey.error_verify',
  };
  const status = map[err && err.code] || 500;
  if (status === 500) logger.error({ err: err && err.message }, 'Profile passkey handler failed');
  return res.status(status).json({ ok: false, error: req.t(keys[err && err.code] || 'common.error'), code: (err && err.code) || 'ERROR' });
}

/** GET /api/v1/profile/passkeys — list; reauth_required: add/remove ask for a confirmation (always) */
router.get('/', (req, res) => {
  const rp = passkeys.getRelyingParty();
  res.json({
    ok: true,
    data: {
      available: !!rp,
      origin: rp ? rp.origin : null,
      reauth_required: true,
      max: passkeys.MAX_PASSKEYS_PER_USER,
      passkeys: passkeys.list(req.session.userId),
    },
  });
});

/** POST /api/v1/profile/passkeys/register/options { password? } → PublicKeyCredentialCreationOptionsJSON */
router.post('/register/options', passkeyManageLimiter, csrfProtection, async (req, res) => {
  try {
    if (!(await confirmIdentity(req, res, { password: true }))) return;
    const { options, challenge } = await passkeys.beginRegistration(req.session.userId);
    req.session.passkeyRegistration = { challenge, at: Date.now(), userId: req.session.userId };
    res.json({ ok: true, data: options });
  } catch (err) {
    fail(res, err, req);
  }
});

/** POST /api/v1/profile/passkeys/register { name, response } → stored passkey */
router.post('/register', passkeyManageLimiter, csrfProtection, async (req, res) => {
  const pending = req.session.passkeyRegistration;
  delete req.session.passkeyRegistration; // single use, also on failure
  try {
    const valid = pending && pending.userId === req.session.userId && typeof pending.at === 'number'
      && Date.now() - pending.at <= passkeys.CHALLENGE_TTL_MS;
    if (!valid) return fail(res, { code: 'NO_CHALLENGE' }, req);
    const body = req.body || {};
    const passkey = await passkeys.finishRegistration(req.session.userId, {
      response: body.response,
      expectedChallenge: pending.challenge,
      name: body.name,
      ip: req.ip,
    });
    res.json({ ok: true, data: passkey });
  } catch (err) {
    fail(res, err, req);
  }
});

/** POST /api/v1/profile/passkeys/:id/delete { password? } */
router.post('/:id/delete', passkeyManageLimiter, csrfProtection, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return fail(res, { code: 'NOT_FOUND' }, req);
    if (!(await confirmIdentity(req, res, { password: true }))) return;
    passkeys.remove(req.session.userId, id, req.ip);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err, req);
  }
});

module.exports = router;
