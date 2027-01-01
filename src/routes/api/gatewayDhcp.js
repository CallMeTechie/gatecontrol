'use strict';

// Admin API of the card „DHCP“ in the tab „Notleitung & DHCP“ (services/homeDhcp.js, docs/feature-home-dhcp.md),
// mounted at /api/v1/gateways next to routes/api/gateways.js behind requireAuth + apiLimiter + CSRF + requireAdmin
// (routes/api/index.js). Admin SESSION only. The only place with the addresses of the DHCP role.
//
//   GET  /:id/dhcp                    settings, status, readiness, pools, leases, the home network's role
//   GET  /:id/dhcp/suggest            assistant: a range and reservations from the network watch
//   PUT  /:id/dhcp  { rangeStart?, rangeEnd?, excludes?, leaseKnownH?, leaseNewH?, dns?, dnsServers?,
//                     reservations?, reservationsChecked? }
//   POST /:id/dhcp/prepare            assistant step 4: the gateway prepares (Kea stays off)
//   POST /:id/dhcp/start              assistant step 5/6: the home router's DHCP is off — the gateway starts
//   POST /:id/dhcp/stop               "Adressvergabe zurück an den Heimrouter"
//   GET  /:id/dhcp/events?before=<id>&limit=50
//   PUT  /:id/dhcp/ha  { standby: <gateway id> | null, backup: <gateway id> | null }   step 4: partners of the failover
//                                     (on the gateway that hands out the addresses; null/null switches it off)
//   POST /:id/dhcp/ha/activate-backup  primary AND standby gone for 2 min → the backup takes over (role swap)

const { Router } = require('express');
const { requireAdminSession } = require('../../middleware/auth');
const features = require('../../services/gatewayFeatures');
const dhcp = require('../../services/homeDhcp');
const logger = require('../../utils/logger');

const router = Router();

const STATUS = {
  not_found: 404, invalid: 400, duplicate_mac: 400, duplicate_ip: 400, range_required: 400, range_outside: 400, range_order: 400,
  self_in_range: 400, router_in_range: 400, exclude_outside: 400, reservation_outside: 400, reservation_taken: 400, dns_required: 400,
  range_empty: 400, gateway_in_range: 409, house_in_range: 409, reservation_gateway: 409, reservation_house: 409, ha_first_offline: 409, no_net: 409, not_capable: 409, role_taken: 409, no_static: 409, platform_no_dhcp: 409, no_service: 409, prepare_first: 409,
  // step 4: failover
  ha_backup_needs_standby: 400, ha_same: 400, ha_needs_on: 409, ha_not_capable: 409, ha_platform: 409, ha_not_in_home: 409, ha_other_net: 409,
  ha_self_in_range: 409, ha_self_reserved: 409, ha_off: 409, ha_no_backup: 409, ha_partners_online: 409, ha_too_soon: 409, ha_backup_offline: 409,
};

function fail(res, err) {
  const code = (err && err.code) || 'internal';
  if (!STATUS[code]) logger.error({ err: err && err.message }, 'gateway dhcp admin API failed');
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
const FIELDS = ['rangeStart', 'rangeEnd', 'excludes', 'leaseKnownH', 'leaseNewH', 'dns', 'dnsServers', 'reservations', 'reservationsChecked'];

router.get('/:id/dhcp', requireAdminSession, handle((req) => ({ dhcp: dhcp.view(gw(req).id) })));

router.get('/:id/dhcp/suggest', requireAdminSession, handle((req) => ({ suggest: dhcp.suggest(gw(req).id) })));

router.put('/:id/dhcp', requireAdminSession, handle((req) => {
  const g = gw(req);
  const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const patch = {};
  for (const k of FIELDS) if (b[k] !== undefined) patch[k] = b[k];
  if (!Object.keys(patch).length) throw Object.assign(new Error('nothing to change'), { code: 'invalid' });
  features.set(g.id, { dhcp: patch }, { ip: req.ip, user: who(req) });
  return { dhcp: dhcp.view(g.id) };
}));

for (const [path, stage] of [['prepare', 'prepare'], ['start', 'on'], ['stop', 'off']]) {
  router.post(`/:id/dhcp/${path}`, requireAdminSession, handle((req) => {
    const g = gw(req);
    // the change itself is logged as gateway_features_changed (services/gatewayFeatures.js)
    features.set(g.id, { dhcp: { stage } }, { ip: req.ip, user: who(req) });
    return { dhcp: dhcp.view(g.id) };
  }));
}

router.put('/:id/dhcp/ha', requireAdminSession, handle((req) => {
  const g = gw(req);
  const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const pick = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
  features.set(g.id, { dhcp: { ha: { standby: pick(b.standby), backup: pick(b.backup) } } }, { ip: req.ip, user: who(req) });
  return { dhcp: dhcp.view(g.id) };
}));

router.post('/:id/dhcp/ha/activate-backup', requireAdminSession, handle((req) => {
  const g = gw(req);
  const r = dhcp.activateBackup(g.id, { ip: req.ip, user: who(req) });
  return { swapped: r, dhcp: dhcp.view(r.primary) };
}));

router.get('/:id/dhcp/events', requireAdminSession, handle((req) => {
  const g = gw(req);
  const before = /^\d{1,15}$/.test(String(req.query.before || '')) ? Number(req.query.before) : null;
  const limit = /^\d{1,3}$/.test(String(req.query.limit || '')) ? Number(req.query.limit) : 50;
  return dhcp.events(g.id, { before, limit });
}));

module.exports = router;
