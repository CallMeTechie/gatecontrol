'use strict';

// Whether a device of somebody else is in the VPN right now tells who is at home or at work (docs/feature-mcp.md „Lesen“). What
// Claude Code looks up without being allowed anything says it only of the person's own devices, of gateways and of devices that
// are nobody's. The same of a web address that leads to such a device: whether it answers is the same question.

const { getDb } = require('../../db/connection');

const NOT_SHOWN = 'not shown';
const parse = (s) => { try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch { return []; } };
const ipsOf = (s) => String(s || '').split(',').map((a) => a.trim().split('/')[0]).filter(Boolean);

/** → { peers, ips, routes, names }: of other people, by number, address in the VPN and name. userId null: of anybody */
function others(userId) {
  const db = getDb();
  const rows = db.prepare("SELECT id, allowed_ips FROM peers WHERE user_id IS NOT NULL AND user_id IS NOT ? AND COALESCE(peer_type, 'regular') <> 'gateway'").all(userId);
  const peers = new Set(rows.map((r) => r.id));
  const ips = new Set(rows.flatMap((r) => ipsOf(r.allowed_ips)));
  const home = new Set(db.prepare('SELECT ip FROM netwatch_devices WHERE owner_user_id IS NOT NULL AND owner_user_id IS NOT ? AND ip IS NOT NULL').all(userId).map((r) => r.ip));
  const leads = (r) => peers.has(r.peer_id) || ips.has(r.target_ip) || [...parse(r.backends), ...parse(r.mirror_targets)].some((t) => t && peers.has(t.peer_id)) || (r.target_kind === 'gateway' && home.has(r.target_lan_host));
  const all = db.prepare('SELECT id, domain, peer_id, target_ip, backends, mirror_targets, target_kind, target_lan_host FROM routes').all().filter(leads);
  return { peers, ips, routes: new Set(all.map((r) => r.id)), names: new Set(all.filter((r) => r.domain).map((r) => r.domain.toLowerCase())) };
}

const ONLINE = ['online', 'isOnline'];
const ANSWERS = ['monitoring_status', 'monitoring_last_check', 'monitoring_last_change', 'monitoring_response_time', 'circuit_breaker_status', 'health'];
/** Takes it out of an answer as the catalogue lets it through. */
function hide(value, o) {
  // → did something below it go?
  (function walk(x) {
    if (Array.isArray(x)) return x.map(walk).some(Boolean);
    if (x === null || typeof x !== 'object') return false;
    let gone = Object.values(x).map(walk).some(Boolean);
    const device = ONLINE.some((k) => k in x) && (o.peers.has(x.peer_id ?? x.id) || ipsOf(x.allowedIps ?? x.allowed_ips).some((ip) => o.ips.has(ip)));
    if (device) { for (const k of ONLINE) if (k in x) x[k] = NOT_SHOWN; gone = true; }
    const route = ('route_type' in x && o.routes.has(x.id)) || ('route_id' in x && ('reachable' in x || 'health' in x) && o.routes.has(x.route_id));
    if (route) { for (const k of [...ANSWERS, 'reachable', 'latency_ms']) if (k in x) x[k] = NOT_SHOWN; gone = true; }
    // the state of a host or a domain is the sum of its addresses
    if (gone && 'health' in x) x.health = NOT_SHOWN;
    return gone;
  }(value));
  return value;
}

/** Sums and lists that are made before: without the others, and it says so. body: of the endpoint */
const BODIES = Object.freeze({
  'status.figures': async (b, o) => {
    const db = getDb();
    const live = new Set((await require('../wireguard').getStatus()).peers.filter((p) => p.isOnline).map((p) => p.publicKey));
    const shown = db.prepare("SELECT id, public_key FROM peers WHERE COALESCE(peer_type, 'regular') <> 'gateway'").all().filter((r) => !o.peers.has(r.id) && live.has(r.public_key)).length;
    const watched = db.prepare('SELECT id, monitoring_status FROM routes WHERE monitoring_enabled = 1 AND enabled = 1').all().filter((r) => !o.routes.has(r.id));
    const gateways = b.peers && b.peers.gateways;
    // measured at whoever is there
    const { latency: _, ...rest } = b;
    return { ...rest, peers: { ...b.peers, online: (gateways ? gateways.online : 0) + shown, clients: { ...(b.peers && b.peers.clients), online: shown } },
      monitoring: { total: watched.length, up: watched.filter((r) => r.monitoring_status === 'up').length, down: watched.filter((r) => r.monitoring_status === 'down').length } };
  },
  'status.problems': (b, o) => {
    const keep = (l) => (l || []).filter((p) => !(p.entry && o.routes.has(p.entry.id)));
    const problems = keep(b.problems);
    const of = (s) => problems.filter((p) => p.severity === s).length;
    return { ...b, problems, summary: { ...b.summary, total: problems.length, error: of('error'), warning: of('warning'), on_demand: keep(b.on_demand).length } };
  },
});

module.exports = { NOT_SHOWN, others, hide, BODIES };
