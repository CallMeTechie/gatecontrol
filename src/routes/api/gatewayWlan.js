'use strict';

// Admin API of the tab "WLAN-Wächter" of a gateway (Hausalarm, services/wlanGuard.js,
// docs/feature-wlan-guard.md), mounted at /api/v1/gateways next to routes/api/gateways.js behind
// requireAuth + apiLimiter + CSRF + requireAdmin (routes/api/index.js). Admin SESSION only.
//
//   GET  /:id/wlan                                    state, watched devices, candidates, sensor, recipients
//   PUT  /:id/wlan        { enabled?, devices?, minDown?, sensor? }   the settings (stored as features.wlanguard)
//                         sensor: { enabled?, networks?: [key] | 'auto', channel?, sensitivity?, scan?: true, restart?: true }
//                         — the radio sensor (stage 2) of THIS gateway (the one with the stick); networks by
//                         name and band as GET …/wlan lists them, never by address
//   GET  /:id/wlan/events?filter=all|alarms|radio|outage&before=<id>&limit=50   the event log
//   POST /:id/wlan/ack    { kind?: 'attack'|'sensor' }  "Gesehen" for the running alarm
//   PUT  /:id/wlan/devices/:mac/name  { name }          "Umbenennen": the name in the network watch
//                         (as PUT …/netwatch/devices/:deviceId { name }); empty or null = the host name

const { Router } = require('express');
const { requireAdminSession } = require('../../middleware/auth');
const features = require('../../services/gatewayFeatures');
const wlan = require('../../services/wlanGuard');
const logger = require('../../utils/logger');

const router = Router();

const STATUS = { not_found: 404, invalid: 400, not_running: 409 };

function fail(res, err) {
  const code = (err && err.code) || 'internal';
  if (!STATUS[code]) logger.error({ err: err && err.message }, 'gateway wlan guard admin API failed');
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

router.get('/:id/wlan', requireAdminSession, handle((req) => ({ wlan: wlan.view(gw(req).id) })));

router.put('/:id/wlan', requireAdminSession, handle((req) => {
  const g = gw(req);
  const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const patch = {};
  for (const k of ['enabled', 'devices', 'minDown']) if (b[k] !== undefined) patch[k] = b[k];
  if (b.sensor !== undefined) patch.sensor = wlan.sensorRequest(g.id, b.sensor, wlan.gatewayTelemetry(g.id));
  if (!Object.keys(patch).length) throw Object.assign(new Error('nothing to change'), { code: 'invalid' });
  // the change itself is logged as gateway_features_changed (services/gatewayFeatures.js)
  features.set(g.id, { wlanguard: patch }, { ip: req.ip, user: who(req) });
  return { wlan: wlan.view(g.id) };
}));

router.get('/:id/wlan/events', requireAdminSession, handle((req) => {
  const g = gw(req);
  const filter = typeof req.query.filter === 'string' ? req.query.filter : 'all';
  const before = /^\d{1,15}$/.test(String(req.query.before || '')) ? Number(req.query.before) : null;
  const limit = /^\d{1,3}$/.test(String(req.query.limit || '')) ? Number(req.query.limit) : 50;
  return wlan.events(g.id, { filter, before, limit });
}));

router.post('/:id/wlan/ack', requireAdminSession, handle((req) => {
  const g = gw(req);
  const kind = req.body && req.body.kind === 'sensor' ? 'sensor' : 'attack';
  const inc = wlan.ack(kind === 'sensor' ? g.id : wlan.watcherOf(g.id), who(req), kind);
  if (!inc) throw Object.assign(new Error('no running alarm to acknowledge'), { code: 'not_running' });
  return { wlan: wlan.view(g.id) };
}));

router.put('/:id/wlan/devices/:mac/name', requireAdminSession, handle((req) => {
  const g = gw(req);
  const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  if (!Object.prototype.hasOwnProperty.call(b, 'name')) throw Object.assign(new Error('name: text or null'), { code: 'invalid' });
  // logged as netwatch_device_changed (services/netwatch.js)
  return { wlan: wlan.rename(g.id, req.params.mac, b.name, { ip: req.ip, user: who(req) }) };
}));

module.exports = router;
