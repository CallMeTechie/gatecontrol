'use strict';

// Home-network targets of a plugin (docs/plugins.md "Netzwerk").
//
// plugin.json declares WHAT it needs (permissions.network.homeTargets: id,
// label, protocols); the administrator assigns WHERE, per plugin, in
// Settings → Plugins → Einstellungen → Zugriffsziele:
//   { kind: 'route', routeId }                    a GateControl route
//   { kind: 'peer',  peerId, port?, scheme? }     a VPN peer
//   { kind: 'host',  host, port?, scheme? }       a host, domain (also an
//                                                 internal-only one) or IP
//   { kind: 'none',  routeId? }                   an empty place (since 1.351.0): what was
//                                                 here is gone (a deleted route, or removed
//                                                 from the middle of the list). The place
//                                                 stays so that the later assignments keep
//                                                 their index — plugins refer to an
//                                                 assignment by its index (the Smart Home
//                                                 plugin's gateways: target_index). It
//                                                 resolves like an unassigned index.
// The plugin only ever names the id (gc.net.fetchTarget('gateway', '/api'),
// gc.net.tcpTarget('ac', { index })) — it cannot reach any home or VPN address
// nobody assigned. Transport, as GateControl itself reaches these targets:
//   HTTP route via a gateway   companion proxy http://<gateway VPN IP>:8080
//                              + X-Gateway-Target-Domain: <route domain>
//                              (routes.resolveCompanionUrl)
//   HTTP route, peer/direct    its backend (peer VPN IP or target IP + port)
//   L4 route                   gateway listener / peer / target as Caddy dials it
//   peer, host                 direct (host names through the server's DNS,
//                              so internal-only domains of the VPN DNS work)
// Never, even when assigned: loopback, unspecified, multicast, cloud metadata,
// and GateControl's own admin API / Caddy admin ports on this server's
// addresses.

const { getDb } = require('../../db/connection');
const netPolicy = require('./netPolicy');

const DISCOVERY = '@discovery';
const HOST_RE = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,62})(?:\.[a-z0-9_](?:[a-z0-9_-]{0,62}))*$/i;

class TargetError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

function declared(plugin) {
  const n = plugin.manifest && plugin.manifest.permissions && plugin.manifest.permissions.network;
  return (n && n.homeTargets) || [];
}

function discoveryDecl(plugin) {
  const n = plugin.manifest && plugin.manifest.permissions && plugin.manifest.permissions.network;
  return (n && n.localDiscovery) || null;
}

// ─── Storage ────────────────────────────────────

function rows(pluginId) {
  return getDb().prepare('SELECT target_id, idx, assignment FROM plugin_targets WHERE plugin_id = ? ORDER BY target_id, idx').all(pluginId);
}

/** { targetId: [assignment, …] } */
function assignments(pluginId) {
  const out = {};
  for (const r of rows(pluginId)) {
    if (r.target_id === DISCOVERY) continue;
    let a;
    try { a = JSON.parse(r.assignment); } catch { continue; }
    (out[r.target_id] = out[r.target_id] || []).push(a);
  }
  return out;
}

function discoveryGranted(pluginId) {
  return !!getDb().prepare('SELECT 1 FROM plugin_targets WHERE plugin_id = ? AND target_id = ?').get(pluginId, DISCOVERY);
}

function setDiscovery(pluginId, on) {
  const db = getDb();
  db.prepare('DELETE FROM plugin_targets WHERE plugin_id = ? AND target_id = ?').run(pluginId, DISCOVERY);
  if (on) db.prepare('INSERT INTO plugin_targets (plugin_id, target_id, idx, assignment) VALUES (?, ?, 0, ?)').run(pluginId, DISCOVERY, '{}');
}

function removeAll(pluginId) {
  getDb().prepare('DELETE FROM plugin_targets WHERE plugin_id = ?').run(pluginId);
}

function intIn(v, lo, hi) {
  const n = Number(v);
  return Number.isInteger(n) && n >= lo && n <= hi ? n : null;
}

/** Validate one assignment from the admin UI → normalised object (throws TargetError). */
function normalise(a) {
  if (!a || typeof a !== 'object') throw new TargetError('invalid_target');
  const scheme = a.scheme === 'https' ? 'https' : 'http';
  if (a.kind === 'none') {
    const routeId = a.routeId == null ? null : intIn(a.routeId, 1, 2 ** 31);
    return routeId ? { kind: 'none', routeId } : { kind: 'none' };
  }
  if (a.kind === 'route') {
    const routeId = intIn(a.routeId, 1, 2 ** 31);
    if (!routeId) throw new TargetError('invalid_target');
    if (!getDb().prepare('SELECT 1 FROM routes WHERE id = ?').get(routeId)) throw new TargetError('unknown_route');
    return { kind: 'route', routeId };
  }
  if (a.kind === 'peer') {
    const peerId = intIn(a.peerId, 1, 2 ** 31);
    if (!peerId) throw new TargetError('invalid_target');
    if (!getDb().prepare('SELECT 1 FROM peers WHERE id = ?').get(peerId)) throw new TargetError('unknown_peer');
    const port = a.port == null || a.port === '' ? null : intIn(a.port, 1, 65535);
    if (a.port != null && a.port !== '' && !port) throw new TargetError('invalid_port');
    return { kind: 'peer', peerId, port, scheme };
  }
  if (a.kind === 'host') {
    const host = String(a.host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!(netPolicy.isIpLiteral(host) || HOST_RE.test(host))) throw new TargetError('invalid_host');
    if (netPolicy.isIpLiteral(host) && netPolicy.classify(host) === 'never') throw new TargetError('blocked_address');
    const port = a.port == null || a.port === '' ? null : intIn(a.port, 1, 65535);
    if (a.port != null && a.port !== '' && !port) throw new TargetError('invalid_port');
    return { kind: 'host', host, port, scheme };
  }
  throw new TargetError('invalid_target');
}

/** Is there a route with this id? */
function routeExists(routeId) {
  return !!getDb().prepare('SELECT 1 FROM routes WHERE id = ?').get(routeId);
}

/**
 * Replace the assignments of one declared target. A route assignment whose route is gone is kept
 * as an empty place ({ kind: 'none', routeId }) when it was assigned before — a list read back
 * and saved again (another entry added) then no longer fails with unknown_route; a NEW assignment
 * of a missing route still does.
 */
function assign(plugin, targetId, list) {
  const decl = declared(plugin).find((t) => t.id === targetId);
  if (!decl) throw new TargetError('unknown_target');
  if (!Array.isArray(list) || list.length > (decl.multiple ? 32 : 1)) throw new TargetError('too_many_targets');
  const before = new Set((assignments(plugin.id)[targetId] || [])
    .filter((a) => a && (a.kind === 'route' || a.kind === 'none') && a.routeId).map((a) => Number(a.routeId)));
  const norm = list.map((a) => {
    if (a && typeof a === 'object' && a.kind === 'route') {
      const routeId = intIn(a.routeId, 1, 2 ** 31);
      if (routeId && before.has(routeId) && !routeExists(routeId)) return { kind: 'none', routeId };
    }
    return normalise(a);
  });
  const db = getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM plugin_targets WHERE plugin_id = ? AND target_id = ?').run(plugin.id, targetId);
    const ins = db.prepare('INSERT INTO plugin_targets (plugin_id, target_id, idx, assignment) VALUES (?, ?, ?, ?)');
    norm.forEach((a, i) => ins.run(plugin.id, targetId, i, JSON.stringify(a)));
  })();
  return norm;
}

/**
 * A route is deleted (routes.remove): every assignment of it, of every plugin, becomes an empty
 * place { kind: 'none', routeId } — in place, so no other assignment changes its index.
 * @returns {Array<{pluginId, targetId, index}>} what was released
 */
function releaseRoute(routeId) {
  const id = Number(routeId);
  if (!Number.isInteger(id) || id < 1) return [];
  const db = getDb();
  const out = [];
  const upd = db.prepare('UPDATE plugin_targets SET assignment = ? WHERE plugin_id = ? AND target_id = ? AND idx = ?');
  db.transaction(() => {
    for (const r of db.prepare("SELECT plugin_id, target_id, idx, assignment FROM plugin_targets WHERE target_id != ? AND assignment LIKE '%route%'").all(DISCOVERY)) {
      let a;
      try { a = JSON.parse(r.assignment); } catch { continue; }
      if (!a || a.kind !== 'route' || Number(a.routeId) !== id) continue;
      upd.run(JSON.stringify({ kind: 'none', routeId: id }), r.plugin_id, r.target_id, r.idx);
      out.push({ pluginId: r.plugin_id, targetId: r.target_id, index: r.idx });
    }
  })();
  return out;
}

// ─── Display ────────────────────────────────────

function tr(lang, key, params, fallback) {
  let s;
  try {
    const i18n = require('../../middleware/i18n');
    let l = lang;
    if (!l) { try { l = require('../../../config/default').i18n.defaultLanguage; } catch { l = 'de'; } }
    s = i18n.translate(l, key, params);
  } catch { s = key; }
  if (s !== key) return s;
  let f = fallback;
  for (const [k, v] of Object.entries(params || {})) f = f.split(`{{${k}}}`).join(String(v));
  return f;
}

function peerIp(peerId) {
  const p = getDb().prepare('SELECT name, allowed_ips, enabled FROM peers WHERE id = ?').get(peerId);
  return p ? { name: p.name, ip: String(p.allowed_ips || '').split(',')[0].split('/')[0].trim(), enabled: p.enabled === 1 } : null;
}

/** Is this assignment an empty place or a route that is gone? (gc.net.targets: `missing`) */
function isMissing(a) {
  if (!a || a.kind === 'none') return true;
  return a.kind === 'route' && !routeExists(a.routeId);
}

/**
 * Short text of an assignment for the UI, in `lang` (default: the server's language):
 * a route "<description or gateway name> (<domain>)" ("Phoscon/deCONZ – Pi Keller (phoscon-pi.gc.internal)"),
 * only the domain without either; a deleted route "Route gelöscht (#105)"; an empty place "leer".
 */
function display(a, lang) {
  if (!a || a.kind === 'none') {
    return a && a.routeId
      ? tr(lang, 'plugins.tg.route_deleted', { id: a.routeId }, 'Route deleted (#{{id}})')
      : tr(lang, 'plugins.tg.slot_empty', null, 'empty');
  }
  if (a.kind === 'route') {
    const r = getDb().prepare(`SELECT r.domain, r.route_type, r.l4_listen_port, r.description, r.target_kind, p.name AS gw_name
      FROM routes r LEFT JOIN peers p ON p.id = r.target_peer_id WHERE r.id = ?`).get(a.routeId);
    if (!r) return tr(lang, 'plugins.tg.route_deleted', { id: a.routeId }, 'Route deleted (#{{id}})');
    const where = r.route_type === 'l4' ? `${r.domain || 'L4'}:${r.l4_listen_port}` : r.domain;
    const name = String(r.description || (r.target_kind === 'gateway' ? r.gw_name || '' : '')).replace(/\s+/g, ' ').trim().slice(0, 80);
    return name && where ? `${name} (${where})` : (name || where || `#${a.routeId}`);
  }
  if (a.kind === 'peer') {
    const p = peerIp(a.peerId);
    return p ? `${p.name} (${p.ip}${a.port ? ':' + a.port : ''})` : `#${a.peerId}`;
  }
  return a.host + (a.port ? ':' + a.port : '');
}

/** The first VPN address of a peer row (allowed_ips "10.8.0.20/32, …" → "10.8.0.20"). */
function firstIp(allowed) { return String(allowed || '').split(',')[0].split('/')[0].trim(); }

/**
 * Where an HTTP route's backend is, as the administrator set it up: { scheme, host, port, via } or null —
 * a gateway route its home address (target_lan_host:target_lan_port behind the gateway, via 'gateway'),
 * a peer route the peer's VPN address with the target port (via 'peer'), otherwise target_ip:target_port
 * (via 'direct').
 */
function routeBackend(r, peerIps) {
  const scheme = r.backend_https ? 'https' : 'http';
  const port = (v) => { const n = Number(v); return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null; };
  if (r.target_kind === 'gateway') return r.target_lan_host ? { scheme, host: String(r.target_lan_host), port: port(r.target_lan_port) || port(r.target_port), via: 'gateway' } : null;
  if (r.peer_id) { const ip = peerIps.get(r.peer_id); return ip ? { scheme, host: ip, port: port(r.target_port), via: 'peer' } : null; }
  return r.target_ip ? { scheme, host: String(r.target_ip), port: port(r.target_port), via: 'direct' } : null;
}

/**
 * Choices for the "Zugriffsziele" pickers: every route and every switched-on VPN peer. Each route also
 * carries what a plugin's page shows and suggests from it (since 1.324.0): `domain`, `https` (Caddy serves
 * the domain with a certificate), `backend` ({ scheme, host, port } — routeBackend; null for L4 routes),
 * `gateway` (it runs through a home gateway).
 */
function choices() {
  const db = getDb();
  const peerRows = db.prepare('SELECT id, name, allowed_ips, peer_type, enabled FROM peers ORDER BY name').all();
  const peerIps = new Map(peerRows.map((p) => [p.id, firstIp(p.allowed_ips)]));
  const routes = db.prepare('SELECT * FROM routes ORDER BY domain').all()
    .map((r) => {
      const l4 = r.route_type === 'l4';
      return { id: r.id, label: l4 ? `${r.domain || 'L4'}:${r.l4_listen_port}` : r.domain, type: l4 ? 'l4' : 'http',
        internal: !r.external_enabled, enabled: r.enabled === 1,
        domain: r.domain || null, https: !l4 && !!r.domain && r.https_enabled !== 0, gateway: r.target_kind === 'gateway',
        backend: l4 ? null : routeBackend(r, peerIps) };
    });
  const peers = peerRows.filter((p) => p.enabled === 1)
    .map((p) => ({ id: p.id, label: p.name, ip: String(p.allowed_ips || '').split('/')[0], gateway: p.peer_type === 'gateway' }));
  return { routes, peers };
}

// ─── Resolution ─────────────────────────────────

function blockedPorts() {
  let app = 3000;
  try { app = require('../../../config/default').app.port; } catch { /* default */ }
  return new Set([app, 2019]);
}

function lookupFn(opts) { return (opts && opts.lookup) || netPolicy.lookupAll; }

/** Final check of a resolved address (also for assigned targets). */
async function checkAddress(host, port, opts) {
  let addrs;
  if (netPolicy.isIpLiteral(host)) addrs = [{ address: netPolicy.toAddr(host).toString() }];
  else {
    try { addrs = await lookupFn(opts)(host); } catch { throw new TargetError('dns', 'name does not resolve'); }
    if (!addrs || !addrs.length) throw new TargetError('dns', 'name does not resolve');
  }
  for (const a of addrs) {
    if (netPolicy.classify(a.address) === 'never') throw new TargetError('blocked_address', 'address not reachable for plugins');
    if (blockedPorts().has(port) && netPolicy.isHostReserved(a.address, opts && opts.reserved)) throw new TargetError('blocked_port', 'GateControl’s own admin ports are never reachable');
  }
  const first = netPolicy.toAddr(addrs[0].address);
  return { address: first.toString(), family: first.kind() === 'ipv6' ? 6 : 4 };
}

/**
 * Where does target `id` (assignment `index`) go for protocol `proto`?
 * @returns {Promise<{scheme, host, port, address, family, headers}>}
 */
async function resolve(plugin, id, index, proto, opts = {}) {
  const decl = declared(plugin).find((t) => t.id === id);
  if (!decl) throw new TargetError('unknown_target', 'plugin.json declares no target ' + id);
  if (proto === 'http' && !decl.proto.http) throw new TargetError('protocol', 'target does not allow HTTP');
  if ((proto === 'tcp' || proto === 'udp') && !decl.proto[proto].length) throw new TargetError('protocol', `target does not allow ${proto.toUpperCase()}`);
  const list = assignments(plugin.id)[id] || [];
  const i = Number.isInteger(index) ? index : 0;
  const a = list[i];
  if (!a || a.kind === 'none') throw new TargetError('unassigned', `no target assigned for ${id} — an administrator assigns it in Settings → Plugins`);
  const declPorts = (decl.proto[proto] || []).length ? netPolicy.parsePorts(decl.proto[proto]) : null;
  const wantPort = (p) => {
    const port = intIn(p, 1, 65535) || (declPorts ? declPorts[0][0] : null);
    if (declPorts && !netPolicy.inRanges(declPorts, port)) throw new TargetError('port', `port ${port} is not declared for ${id}`);
    return port;
  };

  let host;
  let port;
  let scheme = 'http';
  const headers = {};
  if (a.kind === 'route') {
    const routes = require('../routes');
    const r = routes.getById(a.routeId);
    if (!r || !r.enabled) throw new TargetError('route_unavailable', 'assigned route is missing or switched off');
    const isL4 = r.route_type === 'l4';
    if (proto === 'http') {
      if (isL4) throw new TargetError('protocol', 'an L4 route cannot carry HTTP');
      const comp = r.target_kind === 'gateway' ? routes.resolveCompanionUrl(a.routeId) : null;
      if (comp) {
        const u = new URL(comp.baseUrl);
        host = u.hostname; port = Number(u.port) || 80; scheme = 'http';
        headers['x-gateway-target-domain'] = comp.domain;
      } else {
        host = r.peer_id ? (peerIp(r.peer_id) || {}).ip : r.target_ip;
        port = Number(r.target_port) || (r.backend_https ? 443 : 80);
        scheme = r.backend_https ? 'https' : 'http';
      }
    } else {
      if (!isL4) throw new TargetError('protocol', 'only an L4 route carries TCP/UDP');
      if (r.target_kind === 'gateway' && r.target_peer_ip) { host = String(r.target_peer_ip).split('/')[0]; port = Number(r.l4_listen_port); }
      else if (r.peer_id) { host = (peerIp(r.peer_id) || {}).ip; port = Number(r.target_port); }
      else { host = r.target_ip; port = Number(r.target_port); }
    }
  } else if (a.kind === 'peer') {
    const p = peerIp(a.peerId);
    if (!p || !p.enabled) throw new TargetError('peer_unavailable', 'assigned peer is missing or switched off');
    host = p.ip;
    scheme = a.scheme;
    port = proto === 'http' ? (a.port || (scheme === 'https' ? 443 : 80)) : wantPort(opts.port || a.port);
  } else {
    host = a.host;
    scheme = a.scheme;
    port = proto === 'http' ? (a.port || (scheme === 'https' ? 443 : 80)) : wantPort(opts.port || a.port);
  }
  if (!host || !port) throw new TargetError('route_unavailable', 'target has no address');
  const addr = await checkAddress(host, port, opts);
  return { scheme, host, port, headers, ...addr };
}

/**
 * Targets the plugin may use, for gc.net.targets(). `missing: true` (since 1.351.0): an empty place or a
 * deleted route — the index is kept, but nothing is reachable there (a page leaves it out of its choices).
 */
function listFor(plugin) {
  const as = assignments(plugin.id);
  return declared(plugin).map((t) => ({ id: t.id, protocols: t.protocols,
    assigned: (as[t.id] || []).map((a, index) => (isMissing(a) ? { index, label: display(a), missing: true } : { index, label: display(a) })) }));
}

module.exports = {
  DISCOVERY, TargetError, declared, discoveryDecl, assignments, assign, normalise, discoveryGranted, setDiscovery, removeAll,
  display, isMissing, releaseRoute, choices, resolve, listFor, checkAddress,
};
