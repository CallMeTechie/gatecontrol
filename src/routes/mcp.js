'use strict';

// POST /mcp — the way in for Claude Code (docs/feature-mcp.md „Eingang“). Only from the VPN: Caddy answers everybody
// else 404 and so does this, and the key (services/mcp/keys.js) only works from the address its computer has now.
// No session, no cookie: whoever is signed in here with a browser is nobody at this address.

const { BlockList, isIPv4 } = require('node:net');
const express = require('express');
const { mcpLimiter } = require('../middleware/rateLimit');
const keys = require('../services/mcp/keys');
const protocol = require('../services/mcp/protocol');
const store = require('../services/mcp/store');
const config = require('../../config/default');
const logger = require('../utils/logger');

const router = express.Router();

/** The VPN as Caddy knows it, without exception for this server itself: whoever needs /mcp has an address there. */
function fromVpn(given) {
  const ip = String(given || '').replace(/^::ffff:/i, '');
  if (!isIPv4(ip)) return false;
  const list = new BlockList();
  for (const r of config.wireguard.internalOnlyRanges) { const [net, bits] = r.split('/'); if (isIPv4(net)) list.addSubnet(net, Number(bits), 'ipv4'); }
  return list.check(ip, 'ipv4');
}

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!fromVpn(req.ip)) return res.status(404).end();
  // a browser: there is no page that may talk to this
  if (req.headers.origin !== undefined) return res.status(403).json({ jsonrpc: '2.0', error: { code: -32600, message: 'Origin not allowed' } });
  return next();
});

router.post('/', mcpLimiter, express.json({ limit: '256kb' }), async (req, res) => {
  const m = /^Bearer (\S+)$/.exec(String(req.headers.authorization || ''));
  const access = m && keys.accessOf(m[1], req.ip);
  if (!access) return res.status(401).set('WWW-Authenticate', 'Bearer').json({ jsonrpc: '2.0', error: { code: -32600, message: 'Unauthorized' } });
  try {
    store.used(access.id);
    const lang = require('../services/notify/text').userLang(access.owner_user_id);
    // whoever closes the connection only stops waiting; what was laid out goes its way
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const r = await protocol.handle(req.body, req.headers, { accessId: access.id, ip: req.ip, lang, signal: gone.signal });
    if (gone.signal.aborted) return undefined;
    return r.body ? res.status(r.status).json(r.body) : res.status(r.status).end();
  } catch (e) {
    logger.error({ err: e.message, stack: e.stack }, 'mcp: request failed');
    return res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' } });
  }
});

// a body that is no JSON or too large
router.use((err, req, res, next) => {
  if (!err || !(err.status >= 400 && err.status < 500)) return next(err);
  return res.status(err.status).json({ jsonrpc: '2.0', error: err.status === 400 ? { code: -32700, message: 'Parse error' } : { code: -32600, message: 'Request too large' } });
});

router.all('/', (req, res) => res.status(405).set('Allow', 'POST').end());

module.exports = router;
