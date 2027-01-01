'use strict';

// What a backup would set up at a gateway and a person decides about (services/homeFromBackup.js), in the tab „Notleitung & DHCP“.
// Mounted at /api/v1/gateways next to routes/api/gateways.js (session + CSRF + requireAdmin). Administrator SESSION only.
//
//   GET    /:id/from-backup            { from: { at, parts } | null }
//   POST   /:id/from-backup/:kind { digest }   dhcp | house | uplink: take it over as shown → { from, trial: <id> | null }
//   DELETE /:id/from-backup/:kind { digest }   leave it
//        400 unknown_kind · 404 not_found · 409 shown_changed (look again), cannot, on_trial, trial_running, and what the settings themselves refuse

const { Router } = require('express');
const { requireAdminSession, requirePerson } = require('../../middleware/auth');
const { personId } = require('../../utils/principal');
const service = require('../../services/homeFromBackup');
const features = require('../../services/gatewayFeatures');
const logger = require('../../utils/logger');

const router = Router();
const nameOf = (id) => { try { return require('../../services/users').getById(id).username; } catch { return null; } };
const handle = (fn) => async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const g = features.needGateway(req.params.id);
    const more = await fn(g.id, req);
    res.json({ ok: true, from: service.view(g.id), ...more });
  } catch (e) {
    const code = e && e.code;
    if (code === 'not_found') return res.status(404).json({ ok: false, code, error: e.message });
    if (code === 'unknown_kind') return res.status(400).json({ ok: false, code, error: req.t('error.settings.invalid_input') });
    if (e instanceof service.ProposalError || (typeof code === 'string' && /^[a-z_0-9]+$/.test(code))) return res.status(409).json({ ok: false, code, ...(e.cannot ? { cannot: e.cannot } : {}), error: e.message });
    logger.error({ err: e && e.message }, 'settings from a backup: API failed');
    return res.status(500).json({ ok: false, code: 'internal', error: req.t('common.error') });
  }
};

router.get('/:id/from-backup', requireAdminSession, handle(() => ({})));
router.post('/:id/from-backup/:kind', requireAdminSession, requirePerson, handle(async (id, req) => { const userId = personId(req); return service.adopt(id, req.params.kind, (req.body || {}).digest, { userId, ip: req.ip, user: nameOf(userId) }); }));
router.delete('/:id/from-backup/:kind', requireAdminSession, requirePerson, handle((id, req) => { service.discard(id, req.params.kind, (req.body || {}).digest); return {}; }));

module.exports = router;
