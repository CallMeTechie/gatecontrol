'use strict';

// Admin API of the card „Haus-Failover“ in the tab „Notleitung & DHCP“ (services/homeFailover.js,
// docs/feature-house-failover.md), mounted at /api/v1/gateways next to routes/api/gateways.js behind requireAuth +
// apiLimiter + CSRF + requireAdmin (routes/api/index.js). Admin SESSION only. The settings belong to the home network
// of the gateway (stored on one of its gateways); any gateway of it may be used in the address.
//
//   GET  /:id/house                   settings, readiness, candidates, devices of the network watch, status, fallback
//   PUT  /:id/house  { vip?, members?, devices?, allowGuests?, limitMb?, dayLimitMb?, rateKbit? }
//   POST /:id/house/enable            „Einschalten“ (DHCP by GateControl, address, members, devices, a DNS filter)
//   POST /:id/house/disable  { now? } „Haus-Failover ausschalten“: the devices get the home router again over DHCP
//                                     (at their next lease renewal); now: true ends the fallback at once
//   POST /:id/house/lb/enable         „Lastverteilung einschalten“ (step 6): address B, devices fixed on A or B
//   POST /:id/house/lb/disable { now? } „Lastverteilung aus“: every device gets address A again (at its next lease
//                                     renewal), B stays until then; now: true removes B at once
//   (PUT also takes { vipB?, assign? } — assign: 'auto' = the proposal, or { MAC: 'A' | 'B' })

const { Router } = require('express');
const { requireAdminSession } = require('../../middleware/auth');
const features = require('../../services/gatewayFeatures');
const house = require('../../services/homeFailover');
const logger = require('../../utils/logger');

const router = Router();

const STATUS = {
  not_found: 404, invalid: 400, device_unknown: 400, guest_device: 400, device_address: 400, not_in_home: 400,
  vip_required: 400, vip_outside: 400, vip_in_range: 400, vip_taken: 409, dhcp_needed: 409, members_required: 400,
  member_not_ready: 409, devices_required: 400, dns_filter_needed: 409,
  // step 6: load balancing
  lb_two_gateways: 409, house_needed: 409, lb_members_required: 400, lb_update: 409, lb_member_not_ready: 409, vip_b_required: 400, lb_on: 409,
};

function fail(res, err) {
  const code = (err && err.code) || 'internal';
  if (!STATUS[code]) logger.error({ err: err && err.message }, 'gateway house admin API failed');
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
const meta = (req) => ({ ip: req.ip, user: who(req) });

router.get('/:id/house', requireAdminSession, handle((req) => ({ house: house.view(gw(req).id) })));

router.put('/:id/house', requireAdminSession, handle((req) => {
  const g = gw(req);
  house.save(g.id, req.body, meta(req));
  return { house: house.view(g.id) };
}));

router.post('/:id/house/enable', requireAdminSession, handle((req) => {
  const g = gw(req);
  house.enable(g.id, meta(req));
  return { house: house.view(g.id) };
}));

router.post('/:id/house/disable', requireAdminSession, handle((req) => {
  const g = gw(req);
  const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  if (b.now !== undefined && typeof b.now !== 'boolean') throw Object.assign(new Error('now: true or false'), { code: 'invalid' });
  house.disable(g.id, { force: b.now === true }, meta(req));
  return { house: house.view(g.id) };
}));

function nowFlag(req) {
  const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  if (b.now !== undefined && typeof b.now !== 'boolean') throw Object.assign(new Error('now: true or false'), { code: 'invalid' });
  return b.now === true;
}

router.post('/:id/house/lb/enable', requireAdminSession, handle((req) => {
  const g = gw(req);
  house.lbEnable(g.id, meta(req));
  return { house: house.view(g.id) };
}));

router.post('/:id/house/lb/disable', requireAdminSession, handle((req) => {
  const g = gw(req);
  house.lbDisable(g.id, { force: nowFlag(req) }, meta(req));
  return { house: house.view(g.id) };
}));

module.exports = router;
