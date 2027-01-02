'use strict';

// POST /api/v1/client/killswitch/freed { at: ["<ISO time>", …] } — somebody unblocked the internet on this PC by hand
// (docs/feature-client-policies.md "Notausgang"). Only for the own device. → { ok }

const { Router } = require('express');
const peers = require('../../../services/peers');
const clientPolicy = require('../../../services/clientPolicy');
const killswitchFreed = require('../../../services/killswitchFreed');
const logger = require('../../../utils/logger');
const { requireClientToken } = require('./helpers');
const { killswitchFreedLimiter } = require('../../../middleware/rateLimit');

const router = Router();

router.post('/killswitch/freed', killswitchFreedLimiter, (req, res) => {
  if (!requireClientToken(req, res)) return;
  const peer = req.tokenPeerId != null ? peers.getById(req.tokenPeerId) : null;
  if (!peer) return res.status(403).json({ ok: false, error: 'no_device', code: 'no_device' });
  const times = killswitchFreed.parse(req.body?.at);
  if (!times) return res.status(400).json({ ok: false, error: 'invalid_at', code: 'invalid_at' });
  try {
    const required = clientPolicy.forClient(peer, { tokenId: req.tokenId }).policy.killSwitch === 'required';
    killswitchFreed.report(peer, times, { required, ip: req.ip });
    res.json({ ok: true });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to note that the kill switch was lifted');
    res.status(500).json({ ok: false, error: 'not_noted' });
  }
});

module.exports = router;
