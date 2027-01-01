'use strict';

// POST /api/v1/client/service-key — the app fetches the key for the VPN service on its PC (docs/feature-service-key.md).
// Only with the access of a device in the VPN, from the PC it is bound to. → { ok, key }, the key is shown this once.

const { Router } = require('express');
const tokens = require('../../../services/tokens');
const serviceKeys = require('../../../services/serviceKeys');
const logger = require('../../../utils/logger');
const { requireClientToken } = require('./helpers');
const { serviceKeyLimiter } = require('../../../middleware/rateLimit');

const router = Router();

router.post('/service-key', serviceKeyLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!requireClientToken(req, res)) return;
  // a device in the VPN with its app; the access of CON10ER is none
  const { installation_id: installation } = tokens.getById(req.tokenId) || {};
  if (req.tokenPeerId == null || installation) return res.status(403).json({ ok: false, error: 'no_device', code: 'no_device' });
  try {
    res.json({ ok: true, key: serviceKeys.issue(req.tokenId, req.ip) });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to issue a service key');
    res.status(500).json({ ok: false, error: 'service_key_failed' });
  }
});

module.exports = router;
