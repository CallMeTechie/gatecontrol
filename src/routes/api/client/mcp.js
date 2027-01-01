'use strict';

/**
 * POST /api/v1/client/mcp/token { account } — a key for /mcp for the agent of this computer (docs/feature-mcp.md
 * „Agent und Server“). Device token only, machine binding as everywhere, only from the computer's VPN address.
 *   200 { ok, token, expiresAt, accessId, path }
 *   400 invalid · 403 no_access | stopped | license_required | not_vpn | token_required | scope_required | not_registered · 429
 */

const { Router } = require('express');
const { verifyMachineBinding } = require('./helpers');
const { mcpTokenLimiter } = require('../../../middleware/rateLimit');
const keys = require('../../../services/mcp/keys');
const { McpError } = require('../../../services/mcp/errors');

const router = Router();

router.post('/mcp/token', mcpTokenLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const no = (code) => res.status(403).json({ ok: false, code });
  if (!req.tokenAuth) return no('token_required');
  const scopes = req.tokenScopes || [];
  if (!scopes.includes('client') && !scopes.includes('full-access')) return no('scope_required');
  if (!verifyMachineBinding(req, res)) return undefined;
  if (req.tokenPeerId == null) return no('not_registered');
  try {
    return res.json({ ok: true, ...keys.issue(req.tokenPeerId, req.body && req.body.account, require('../../../utils/doors').sender(req)), path: '/mcp' });
  } catch (e) {
    if (!(e instanceof McpError)) throw e;
    return res.status(e.code === 'invalid' ? 400 : 403).json({ ok: false, code: e.code });
  }
});

module.exports = router;
