'use strict';

// Admin API of the tab "Notleitung" of a gateway (services/uplinkFailover.js, docs/feature-uplink-failover.md),
// mounted at /api/v1/gateways next to routes/api/gateways.js behind requireAuth + apiLimiter + CSRF +
// requireAdmin (routes/api/index.js). Admin SESSION only.
//
//   GET  /:id/uplink                       settings (the only place with the addresses), status, self-test,
//                                          home network
//   PUT  /:id/uplink   { enabled?, router?, prefix?, address?, testIntervalMin?, limitMb? }
//                                          the settings (stored as features.uplink; address '' = automatic)
//   POST /:id/uplink/test                  "Jetzt testen": the gateway runs the test at once
//   GET  /:id/uplink/events?before=<id>&limit=50   the event log (never an address)

const { Router } = require('express');
const { requireAdminSession } = require('../../middleware/auth');
const features = require('../../services/gatewayFeatures');
const uplink = require('../../services/uplinkFailover');
const logger = require('../../utils/logger');

const router = Router();

const STATUS = { not_found: 404, invalid: 400, router_required: 400, address_taken: 409, not_capable: 409, not_enabled: 409 };

function fail(res, err) {
  const code = (err && err.code) || 'internal';
  if (!STATUS[code]) logger.error({ err: err && err.message }, 'gateway uplink admin API failed');
  return res.status(STATUS[code] || 500).json({ ok: false, code, error: STATUS[code] ? err.message : 'internal error' });
}

const handle = (fn) => async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const out = await fn(req, res);
    if (!res.headersSent) res.json({ ok: true, ...out });
  } catch (e) { fail(res, e); }
};

function gw(req) { return features.needGateway(req.params.id); }

function who(req) {
  try {
    const u = require('../../services/users').getById(req.session.userId);
    return u ? u.username : null;
  } catch { return null; }
}

router.get('/:id/uplink', requireAdminSession, handle((req) => ({ uplink: uplink.view(gw(req).id) })));

router.put('/:id/uplink', requireAdminSession, handle((req) => {
  const g = gw(req);
  const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const patch = {};
  for (const k of ['enabled', 'router', 'prefix', 'address', 'testIntervalMin', 'limitMb']) if (b[k] !== undefined) patch[k] = b[k];
  if (!Object.keys(patch).length) throw Object.assign(new Error('nothing to change'), { code: 'invalid' });
  // the change itself is logged as gateway_features_changed (services/gatewayFeatures.js)
  features.set(g.id, { uplink: patch }, { ip: req.ip, user: who(req) });
  return { uplink: uplink.view(g.id) };
}));

router.post('/:id/uplink/test', requireAdminSession, handle((req) => {
  const g = gw(req);
  features.set(g.id, { uplink: { test: true } }, { ip: req.ip, user: who(req) });
  return { uplink: uplink.view(g.id) };
}));

router.get('/:id/uplink/events', requireAdminSession, handle((req) => {
  const g = gw(req);
  const before = /^\d{1,15}$/.test(String(req.query.before || '')) ? Number(req.query.before) : null;
  const limit = /^\d{1,3}$/.test(String(req.query.limit || '')) ? Number(req.query.limit) : 50;
  return uplink.events(g.id, { before, limit });
}));

module.exports = router;
