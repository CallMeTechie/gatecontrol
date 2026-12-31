'use strict';

const crypto = require('node:crypto');
const { texts, ok, open, readable } = require('./common');
const { PlanError } = require('../errors');
const { getDb } = require('../../../../db/connection');
const hosts = require('./hosts');
const { parsePortRange } = require('../../../../utils/validate');

function row(id) {
  const r = getDb().prepare('SELECT r.*, b.aliases AS host_aliases FROM routes r LEFT JOIN service_bundles b ON b.id = r.bundle_id WHERE r.id = ?').get(id);
  if (!r) throw new PlanError('gone');
  return r;
}
// where a route leads and what stands in front of it: whoever approves "switch on" approves this as well
const TARGET = ['route_type', 'target_kind', 'target_ip', 'target_port', 'target_peer_id', 'target_pool_id', 'target_lan_host', 'target_lan_port', 'backend_https', 'backends', 'paths', 'l4_protocol', 'l4_listen_port', 'l4_tls_mode'];
const GUARD = ['acl_enabled', 'acl_people', 'user_ids', 'ip_filter_enabled', 'ip_filter_mode', 'ip_filter_rules', 'basic_auth_enabled', 'basic_auth_user', 'basic_auth_password_hash', 'https_enabled', 'mtls_enabled', 'mtls_mode', 'mtls_ca_pem', 'waf_enabled', 'waf_mode', 'bot_blocker_enabled', 'rate_limit_enabled', 'external_block_action'];
const pick = (r, keys) => Object.fromEntries(keys.map((k) => [k, r[k] ?? null]));
const all = (sql, id) => getDb().prepare(sql).all(id);
/** One value for a lot of settings, hashes of passwords among them: only whether it changed is kept. */
const print = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 32);

/** Does something really keep strangers out, the way the web server is told (caddyConfig, l4)? A switch alone does not, nor does a list of addresses to turn away. */
function keepsOut(r, login) {
  if (r.ip_filter_enabled && r.ip_filter_mode === 'whitelist') {
    try { if (Array.isArray(JSON.parse(r.ip_filter_rules || '[]'))) return true; } catch { /* unreadable rules let everybody in */ }
  }
  if (r.route_type === 'l4') return false;
  if (r.acl_enabled && require('../../../groupAccess').aclRanges(r).configured) return true;
  if (r.basic_auth_enabled ? r.basic_auth_user && r.basic_auth_password_hash : login) return true;
  return !!(r.https_enabled && r.mtls_enabled && r.mtls_ca_pem);
}
/** Its list of allowed devices is on and empty: switched on it lets nobody in. */
function nobody(r) { if (!r.acl_enabled || r.route_type === 'l4') return false; const { configured, ranges } = require('../../../groupAccess').aclRanges(r); return configured && !ranges.length; }
function guards(r) {
  const login = getDb().prepare('SELECT auth_type, two_factor_enabled, two_factor_method, email, password_hash FROM route_auth WHERE route_id = ?').get(r.id) || null;
  const rules = all("SELECT * FROM access_rules WHERE target_type = 'route' AND target_id = ? ORDER BY id", r.id);
  return {
    on: keepsOut(r, login),
    print: print([pick(r, GUARD), login, all('SELECT peer_id FROM route_peer_acl WHERE route_id = ? ORDER BY peer_id', r.id), all('SELECT group_id FROM route_group_acl WHERE route_id = ? ORDER BY group_id', r.id), rules]),
  };
}
function read({ route }) {
  const r = row(route);
  const g = guards(r);
  return { route: r.id, domain: r.domain, on: r.enabled === 1, external: r.external_enabled !== 0, target: pick(r, TARGET), guarded: g.on, guard: g.print };
}

/** Is GateControl, its portal or the address somebody works on right now behind this route? */
function carriesUs(r, env) {
  const zones = require('../../../domainZones');
  const names = [hosts.host(r.domain), ...zones.aliasFqdns(r.domain, zones.parseAliases(r.host_aliases)).map(hosts.host)];
  if (hosts.own(env).some((h) => names.includes(h))) return true;
  if (r.route_type !== 'l4' || (r.l4_tls_mode && r.l4_tls_mode !== 'none')) return false;
  const range = parsePortRange(String(r.l4_listen_port || ''));
  // a port nobody can read may be ours
  return !range || [...hosts.ownPorts()].some((p) => p >= range.start && p <= range.end);
}

function check(r, on, env) {
  if (require('../../../routeOwnership').isManaged(r)) throw new PlanError('route_managed');
  if (!on && carriesUs(r, env)) throw new PlanError('route_own');
  if (on && !r.enabled && !require('../../../routeLicense').mayEnable(r).ok) throw new PlanError('license');
}

/** "Zuhause, 192.0.2.10:80": the gateway or device and the address behind it. */
function targetOf(r) {
  const id = r.target_kind === 'gateway' ? r.target_peer_id : r.peer_id;
  const via = id ? getDb().prepare('SELECT name FROM peers WHERE id = ?').get(id) : null;
  const pool = r.target_kind === 'gateway' && r.target_pool_id ? getDb().prepare('SELECT name FROM gateway_pools WHERE id = ?').get(r.target_pool_id) : null;
  const [h, p] = r.target_kind === 'gateway' ? [r.target_lan_host, r.target_lan_port] : [r.target_ip, r.target_port];
  return [(pool || via || {}).name, h ? `${h}${p ? `:${p}` : ''}` : null].filter(Boolean).join(', ') || '–';
}

const action = (id, on, hint) => ({
  id, area: 'routes', risk: 'medium', reversible: 'yes', readArea: 'domains', hint, read,
  input: { route: { type: 'string', maxLength: 260 }, kind: { type: 'string', enum: ['web', 'tcp'] } },
  resolve: (a, t) => ({ route: t.route(a.route, a.kind).id }),
  prepare({ route }, env) {
    const r = row(route);
    if ((r.enabled === 1) === on) throw new PlanError('already');
    check(r, on, env);
    const p = { domain: r.domain, target: targetOf(r) };
    return { key: `route:${r.id}`, texts: texts(id, p, { warnings: [readable(r.domain), on && r.external_enabled !== 0 && (nobody(r) ? 'public_nobody' : (guards(r).on ? 'public_guarded' : 'public_open')), r.route_type === 'l4' && 'tcp'] }) };
  },
  async apply({ route }) { await require('../../../routes').setEnabled(route, on); return {}; },
  reached: (_p, s) => s.on === on,
  async verify({ route }) {
    const r = row(route);
    if ((r.enabled === 1) !== on) throw new PlanError('route_no_effect');
    if (r.route_type === 'l4') return open(on ? 'route_on_stored' : 'route_off_stored', { domain: r.domain });
    let live = null;
    try { live = await require('../../../caddyConfig').caddyApi('/config/'); } catch { live = null; }
    if (!live || !live.apps) return open(on ? 'route_on_stored' : 'route_off_stored', { domain: r.domain });
    if (require('../../../caddyReconciler').extractCaddyRouteIds(live).has(`gc_route_${r.id}`) !== on) throw new PlanError('route_no_effect');
    return ok(on ? 'route_on' : 'route_off', { domain: r.domain });
  },
  async undo({ route }, before, _applied, env) {
    check(row(route), before.on, env);
    await require('../../../routes').setEnabled(route, before.on);
  },
});

module.exports = [
  action('route_on', true, 'Route (Weiterleitung) einschalten. route: Domain, kind: web oder tcp, nur wenn es zu einer Domain beides gibt'),
  action('route_off', false, 'Route ausschalten. route, kind wie bei route_on'),
];
Object.assign(module.exports, { read, row, carriesUs });
