'use strict';

/**
 * The computer's side of „Rechner verbinden“ (services/linuxPairing.js, docs/feature-linux-pairing.md). Public and mounted before
 * requireAuth like the redeem of a setup code: the computer has nothing yet. JSON only, no session, no cookie. The side of the
 * administrator is routes/api/linuxPairing.js.
 *
 *   POST /api/v1/client/linux-pair/start { name, account, tmux, desktop, system?, newAccount?, admin? }
 *        → 201 { ok, pairingId, pollSecret, code, expiresAt, interval, link }   link: the page to type the code in; nothing of
 *          the request is in it
 *        400 invalid (+ field) · 503 busy · 429 rate_limited
 *   POST /api/v1/client/linux-pair/poll { pairingId, pollSecret }
 *        → { ok, status: 'pending', interval, expiresAt } | { ok, status: 'declined' }
 *        → { ok, status: 'approved', code, expiresAt, order: { name, account, tmux, desktop }, open } — once
 *        400 invalid_or_expired · 403 forbidden | limit_reached · 429 slow_down | rate_limited · 503 busy
 */

const { Router } = require('express');
const { place } = require('../../../utils/doors');
const pairing = require('../../../services/linuxPairing');
const logger = require('../../../utils/logger');
const { appBaseUrl } = require('../../../utils/appBaseUrl');
const { linuxPairStartLimiter, linuxPairPollLimiter } = require('../../../middleware/rateLimit');

const router = Router();
const PAGE = '/rechner-verbinden';
// every answer of a failed step: words of this list, nothing of the error itself
const ANSWERS = Object.freeze([
  ['invalid', 400], ['invalid_or_expired', 400], ['invalid_code', 400], ['forbidden', 403], ['limit_reached', 403],
  ['slow_down', 429], ['locked', 429], ['busy', 503],
]);
const FIELDS = Object.freeze(['name', 'account', 'tmux', 'desktop']);
const seconds = (v) => { const n = Number.parseInt(v, 10); return Number.isSafeInteger(n) && n > 0 && n <= 86400 ? n : null; };

/** The answer of a failed step (also of routes/api/linuxPairing.js). */
function failed(res, err) {
  const e = err || {};
  const known = ANSWERS.find(([code]) => code === e.code);
  if (!known) {
    logger.error({ err: e.message }, 'Linux pairing failed');
    return res.status(500).json({ ok: false, error: 'failed' });
  }
  const [error, status] = known;
  const body = { ok: false, error };
  const field = error === 'invalid' ? FIELDS.find((f) => f === e.field) : null;
  const interval = error === 'slow_down' ? seconds(e.interval) : null;
  const retryAfter = error === 'locked' ? seconds(e.retryAfter) : null;
  if (field) body.field = field;
  if (interval) body.interval = interval;
  if (retryAfter) { body.retryAfter = retryAfter; res.set('Retry-After', String(retryAfter)); }
  return res.status(status).json(body);
}

router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

router.post('/start', linuxPairStartLimiter, (req, res) => {
  try {
    return res.status(201).json({ ok: true, ...pairing.start(req.body, place(req)), link: `${appBaseUrl(req).replace(/\/+$/, '')}/login?returnTo=${encodeURIComponent(PAGE)}` });
  } catch (err) { return failed(res, err); }
});

router.post('/poll', linuxPairPollLimiter, async (req, res) => {
  const b = req.body || {};
  try { return res.json({ ok: true, ...(await pairing.poll({ pairingId: b.pairingId, pollSecret: b.pollSecret }, place(req))) }); } catch (err) { return failed(res, err); }
});

module.exports = router;
module.exports.failed = failed;
