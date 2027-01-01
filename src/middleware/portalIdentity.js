// src/middleware/portalIdentity.js
'use strict';
const { getDb } = require('../db/connection');
const { isPortalHost } = require('../services/portalConfig');
const { sender } = require('../utils/doors');

function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/** Find a direct, enabled peer whose allowed_ips contains the /32 `ip`. */
function peerFromIp(ip) {
  if (!ip || typeof ip !== 'string') return null;
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const db = getDb();
  // allowed_ips may be a comma-separated list; match any /32 entry robustly in JS.
  const rows = db.prepare(`
    SELECT id, name, allowed_ips FROM peers
    WHERE enabled = 1 AND peer_type != 'gateway'
  `).all();
  for (const r of rows) {
    const entries = String(r.allowed_ips || '').split(',').map(s => s.trim().split('/')[0]);
    if (entries.includes(v4)) return { id: r.id, name: r.name };
  }
  return null;
}

/**
 * Establish per-device identity ONLY when the request provably arrived via the
 * internal home-site Caddy vhost:
 *   (a) it came over the socket of the web server (utils/doors.js) — over the
 *       port of this server the header is taken away —,
 *   (b) the header X-GC-Portal-Peer-IP is present: Caddy sets it on the home
 *       vhost only and takes it away on every other way to the app
 *       (caddyAppUpstream.js appProxy),
 *   (c) it is the address really connected to Caddy (sender), AND
 *   (d) the request Host matches the configured portal host. Caddy sets
 *       X-Forwarded-Host itself, so a client cannot name another one.
 * Generic X-Forwarded-For is intentionally NOT used for identity.
 */
function portalIdentity(req, _res, next) {
  req.portalPeerId = null;
  req.portalPeerName = null;
  const headerIp = req.get && req.get('X-GC-Portal-Peer-IP');
  if (headerIp && own(req, headerIp) && isPortalHost(req.hostname)) {
    const peer = peerFromIp(headerIp);
    if (peer) { req.portalPeerId = peer.id; req.portalPeerName = peer.name; }
  }
  next();
}
/** Without the socket (development, tests) as before: a neighbour on this computer. */
function own(req, ip) {
  const s = req.socket || {};
  if (s.gcDoor) return s.gcDoor === 'caddy' && sender(req) === String(ip).replace(/^::ffff:(?=\d+\.)/i, '');
  return isLoopback(s.remoteAddress);
}

module.exports = portalIdentity;
module.exports.peerFromIp = peerFromIp;
