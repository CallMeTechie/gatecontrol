'use strict';

const clientUpdates = require('../services/clientUpdates');

/**
 * What a request with a device token tells about its app: the version, and what the agent can do (services/mcp/agents.js). Always both, so
 * that a new version is never known without what it can do. The VPN service of a PC (services/serviceKeys.js) tells nothing, and neither
 * does a browser. Never throws.
 */
function note(req) {
  if (!req.tokenAuth || !req.tokenPeerId || req.tokenService) return;
  const h = req.headers;
  clientUpdates.recordClientVersion(req.tokenPeerId, { version: h['x-client-version'], product: h['x-client-type'], platform: h['x-client-platform'] });
  require('../services/mcp/agents').note(req.tokenPeerId, h['x-client-platform'], h['x-client-features']);
}
/** On its way to every endpoint of the apps. */
function appSays(req, res, next) { note(req); next(); }

module.exports = { appSays, note };
