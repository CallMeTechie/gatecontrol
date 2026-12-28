'use strict';

// The names GateControl itself is reached under. No plan switches a route off
// that carries one of them and none blocks one: whoever approved would lose the
// page they could take it back on.

const config = require('../../../../../config/default');

const host = (v) => String(v || '').trim().toLowerCase().replace(/\.$/, '');

/** env.hosts: the addresses the plan was asked for and approved under. */
function own(env = {}) {
  const out = new Set((env.hosts || []).map(host));
  try { out.add(host(new URL(config.app.baseUrl).hostname)); } catch { /* no base URL */ }
  try { for (const h of require('../../../portalConfig').effectivePortalHost().hosts) out.add(host(h)); } catch { /* no portal */ }
  out.add(host(config.wireguard.host));
  out.delete('');
  return [...out];
}

/** The ports GateControl itself is reached on. */
function ownPorts() {
  const out = new Set([22, 80, 443, Number(config.app.port)]);
  try { const u = new URL(config.app.baseUrl); if (u.port) out.add(Number(u.port)); } catch { /* no base URL */ }
  return out;
}

module.exports = { own, ownPorts, host };
