'use strict';

// Admin API of „Was dieses Gateway kann“ (services/gatewayPlatform.js, docs/feature-platform-check.md),
// mounted at /api/v1/gateways next to routes/api/gateways.js behind requireAuth + apiLimiter + CSRF +
// requireAdmin (routes/api/index.js). Admin SESSION only. Shows only — no settings for DHCP, the floating
// address or routing in this step.
//
//   GET  /platform-check               all gateways grouped by home network (the basis of the later roles)
//   GET  /:id/platform-check           the self-test of one gateway: building blocks, reasons, the last run
//   POST /:id/platform-check/run       "Erneut prüfen": the gateway runs every probe again (also the backup line's)

const { Router } = require('express');
const { requireAdminSession } = require('../../middleware/auth');
const features = require('../../services/gatewayFeatures');
const platform = require('../../services/gatewayPlatform');
const logger = require('../../utils/logger');

const router = Router();

const STATUS = { not_found: 404, invalid: 400, not_capable: 409, too_soon: 429 };

function fail(res, err) {
  const code = (err && err.code) || 'internal';
  if (!STATUS[code]) logger.error({ err: err && err.message }, 'gateway platform check admin API failed');
  return res.status(STATUS[code] || 500).json({ ok: false, code, error: STATUS[code] ? err.message : 'internal error' });
}

const handle = (fn) => async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const out = await fn(req, res);
    if (!res.headersSent) res.json({ ok: true, ...out });
  } catch (e) { fail(res, e); }
};

function who(req) {
  try {
    const u = require('../../services/users').getById(req.session.userId);
    return u ? u.username : null;
  } catch { return null; }
}

router.get('/platform-check', requireAdminSession, handle(() => ({ overview: platform.overview() })));

router.get('/:id/platform-check', requireAdminSession, handle((req) => ({ platform: platform.view(features.needGateway(req.params.id).id) })));

router.post('/:id/platform-check/run', requireAdminSession, handle((req) => {
  const g = features.needGateway(req.params.id);
  // stored as features.platformCheck.runAt; the gateway gets it with its next config pull (pushed right away)
  features.set(g.id, { platformCheck: { run: true } }, { ip: req.ip, user: who(req) });
  return { platform: platform.view(g.id) };
}));

module.exports = router;
