'use strict';

/**
 * Personal sign-in on household devices (services/householdSignin.js). All
 * token-only, scope `client`, machine binding.
 *
 * The TV (household device token):
 *   POST   /household/signin/start             → 201 { ok, signinId, pollSecret, code, expiresAt, interval, link, idleS, maxS }
 *          link = gatecontrol://tv-signin?url=<server>&id=<signinId> (the QR code; never the code or the secret)
 *   POST   /household/signin/poll { signinId, pollSecret }
 *          → { ok, status: 'pending', interval, expiresAt } | { ok, status: 'approved', session, user, idleS, maxS, expiresAt }
 *          400 invalid_or_expired · 429 slow_down · 403 not_allowed | user_disabled | child_not_allowed
 *   GET    /household/people                   → { ok, people: [{ id, name, initials, color, locked, retryAfter }] }
 *   POST   /household/signin/pin { userId, pin } → { ok, session, user, idleS, maxS, expiresAt }
 *          401 wrong_pin (+ attemptsLeft) · 429 locked (+ retryAfter) · 403 not_allowed | child_not_allowed | no_pin
 *   GET    /household/session                  (X-GC-Session) → { ok, session: { user, via, expiresAt, idleS, maxS } | null }
 *          also keeps the session alive while somebody uses the TV
 *   DELETE /household/session { reason? }      (X-GC-Session) → { ok, ended }
 * The person's phone (own device token, not a household device):
 *   POST   /household/signin/info { signinId } → { ok, device, idleS, maxS } (the TV of a scanned QR code)
 *   POST   /household/signin/approve { signinId? | code? } → { ok, device, idleS, maxS }
 *          400 invalid_code · 403 not_allowed | user_disabled | child_not_allowed · 429 locked (+ retryAfter)
 *   GET    /me/tv-sessions                     → { ok, sessions: [{ id, device, via, createdAt, lastUsedAt, expiresAt }] }
 *   DELETE /me/tv-sessions[/:id]               → { ok, ended } (404 not_found for an unknown id)
 */

const { Router } = require('express');
const signin = require('../../../services/householdSignin');
const users = require('../../../services/users');
const logger = require('../../../utils/logger');
const { appBaseUrl } = require('../../../utils/appBaseUrl');
const { requireClientToken, isHousehold } = require('./helpers');
const {
  clientPairApproveLimiter, householdSigninStartLimiter, householdSigninPollLimiter, householdSigninPinLimiter,
} = require('../../../middleware/rateLimit');

const router = Router();

const STATUS = {
  busy: 503,
  invalid_or_expired: 400,
  invalid_code: 400,
  slow_down: 429,
  locked: 429,
  wrong_pin: 401,
  no_pin: 403,
  not_allowed: 403,
  user_disabled: 403,
  child_not_allowed: 403,
  household_only: 403,
  personal_only: 403,
  not_found: 404,
};

function failed(res, err, where) {
  const status = STATUS[err && err.code];
  if (!status) {
    logger.error({ err: err && err.message }, `household sign-in (${where}) failed`);
    return res.status(500).json({ ok: false, error: 'failed' });
  }
  const body = { ok: false, code: err.code, error: err.code };
  if (err.retryAfter != null) {
    body.retryAfter = err.retryAfter;
    res.set('Retry-After', String(err.retryAfter));
  }
  if (err.attemptsLeft != null) body.attemptsLeft = err.attemptsLeft;
  if (err.code === 'slow_down') body.interval = err.interval;
  return res.status(status).json(body);
}

const coded = (code) => Object.assign(new Error(code), { code });
const str = (v) => (typeof v === 'string' ? v : undefined);

/** Token, scope, binding, and a household device (the TV) or not (the phone). false = answered. */
function guard(req, res, { household }) {
  res.set('Cache-Control', 'no-store');
  if (!requireClientToken(req, res)) return false;
  if (household && !isHousehold(req)) { failed(res, coded('household_only'), 'guard'); return false; }
  if (!household && isHousehold(req)) { failed(res, coded('personal_only'), 'guard'); return false; }
  return true;
}

/** The person of a phone's token. */
function phoneUser(req) {
  return req.tokenUserId != null ? users.getById(req.tokenUserId) : null;
}

/** portal_pin_failures counts per person and device: the TV's peer (or, without one, its token). */
function lockKey(req) {
  return Number.isSafeInteger(req.tokenPeerId) ? req.tokenPeerId : -Number(req.tokenId);
}

// ─── The TV ────────────────────────────────────────────────────────────

router.post('/household/signin/start', householdSigninStartLimiter, (req, res) => {
  if (!guard(req, res, { household: true })) return undefined;
  try {
    const out = signin.start(req.tokenId, req.ip);
    const url = appBaseUrl(req);
    const link = `gatecontrol://tv-signin?url=${encodeURIComponent(url)}&id=${out.signinId}`;
    return res.status(201).json({ ok: true, ...out, link, idleS: signin.IDLE_MS / 1000, maxS: signin.MAX_MS / 1000 });
  } catch (err) { return failed(res, err, 'start'); }
});

router.post('/household/signin/poll', householdSigninPollLimiter, (req, res) => {
  if (!guard(req, res, { household: true })) return undefined;
  const b = req.body || {};
  try {
    return res.json({ ok: true, ...signin.poll(req.tokenId, { signinId: b.signinId, pollSecret: b.pollSecret }, req.ip) });
  } catch (err) { return failed(res, err, 'poll'); }
});

router.get('/household/people', (req, res) => {
  if (!guard(req, res, { household: true })) return undefined;
  try { return res.json({ ok: true, people: signin.people(lockKey(req)) }); } catch (err) { return failed(res, err, 'people'); }
});

router.post('/household/signin/pin', householdSigninPinLimiter, async (req, res) => {
  if (!guard(req, res, { household: true })) return undefined;
  const b = req.body || {};
  try {
    return res.json({ ok: true, ...(await signin.signInWithPin(req.tokenId, lockKey(req), { userId: b.userId, pin: str(b.pin) }, req.ip)) });
  } catch (err) { return failed(res, err, 'pin'); }
});

router.get('/household/session', (req, res) => {
  if (!guard(req, res, { household: true })) return undefined;
  const s = req.householdSession;
  try { return res.json({ ok: true, session: s ? signin.describe(s) : null }); } catch (err) { return failed(res, err, 'session'); }
});

router.delete('/household/session', (req, res) => {
  if (!guard(req, res, { household: true })) return undefined;
  const s = req.householdSession;
  const reason = str((req.body || {}).reason) || str(req.query.reason);
  const why = reason && signin.END_REASONS.includes(reason) ? reason : 'button';
  try { return res.json({ ok: true, ended: s ? signin.signOut(req.tokenId, s.id, why, req.ip) : false }); } catch (err) { return failed(res, err, 'signout'); }
});

// ─── The person's phone ────────────────────────────────────────────────

router.post('/household/signin/info', clientPairApproveLimiter, (req, res) => {
  if (!guard(req, res, { household: false })) return undefined;
  const u = phoneUser(req);
  if (!u) return failed(res, coded('not_allowed'), 'info');
  try { return res.json({ ok: true, ...signin.info(u, { signinId: str((req.body || {}).signinId) }, req.ip) }); } catch (err) { return failed(res, err, 'info'); }
});

router.post('/household/signin/approve', clientPairApproveLimiter, (req, res) => {
  if (!guard(req, res, { household: false })) return undefined;
  const u = phoneUser(req);
  if (!u) return failed(res, coded('not_allowed'), 'approve');
  const b = req.body || {};
  try {
    return res.json({ ok: true, ...signin.approve(u, { signinId: str(b.signinId), code: str(b.code) }, req.ip) });
  } catch (err) { return failed(res, err, 'approve'); }
});

router.get('/me/tv-sessions', (req, res) => {
  if (!guard(req, res, { household: false })) return undefined;
  if (req.tokenUserId == null) return res.json({ ok: true, sessions: [] });
  try { return res.json({ ok: true, sessions: signin.listForUser(req.tokenUserId) }); } catch (err) { return failed(res, err, 'list'); }
});

router.delete('/me/tv-sessions', (req, res) => {
  if (!guard(req, res, { household: false })) return undefined;
  if (req.tokenUserId == null) return res.json({ ok: true, ended: 0 });
  try { return res.json({ ok: true, ended: signin.endForUser(req.tokenUserId, { ip: req.ip }) }); } catch (err) { return failed(res, err, 'end'); }
});

router.delete('/me/tv-sessions/:id', (req, res) => {
  if (!guard(req, res, { household: false })) return undefined;
  const id = /^[1-9]\d{0,14}$/.test(String(req.params.id || '')) ? Number(req.params.id) : null;
  if (id == null || req.tokenUserId == null) return failed(res, coded('not_found'), 'end');
  try {
    const n = signin.endForUser(req.tokenUserId, { id, ip: req.ip });
    return n ? res.json({ ok: true, ended: n }) : failed(res, coded('not_found'), 'end');
  } catch (err) { return failed(res, err, 'end'); }
});

module.exports = router;
