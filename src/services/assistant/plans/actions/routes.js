'use strict';

const { texts, ok } = require('./common');
const { PlanError } = require('../errors');
const { getDb } = require('../../../../db/connection');
const hosts = require('./hosts');

function row(id) {
  const r = getDb().prepare('SELECT r.*, b.aliases AS host_aliases FROM routes r LEFT JOIN service_bundles b ON b.id = r.bundle_id WHERE r.id = ?').get(id);
  if (!r) throw new PlanError('gone');
  return r;
}
const read = ({ route }) => { const r = row(route); return { route: r.id, domain: r.domain, on: r.enabled === 1, external: r.external_enabled !== 0, target: [r.target_kind || 'peer', r.target_peer_id, r.target_pool_id] }; };

/** Is GateControl, its portal or the address somebody works on right now behind this route? */
function carriesUs(r, env) {
  const zones = require('../../../domainZones');
  const names = [hosts.host(r.domain), ...zones.aliasFqdns(r.domain, zones.parseAliases(r.host_aliases)).map(hosts.host)];
  if (hosts.own(env).some((h) => names.includes(h))) return true;
  return r.route_type === 'l4' && (!r.l4_tls_mode || r.l4_tls_mode === 'none') && String(r.l4_listen_port || '').split('-').some((p) => hosts.ownPorts().has(Number(p)));
}

function check(r, on, env) {
  if (require('../../../routeOwnership').isManaged(r)) throw new PlanError('route_managed');
  if (!on && carriesUs(r, env)) throw new PlanError('route_own');
  if (on && !r.enabled && !require('../../../routeLicense').mayEnable(r).ok) throw new PlanError('license');
}

function targetOf(r) {
  const g = r.target_kind === 'gateway' && r.target_peer_id ? getDb().prepare('SELECT name FROM peers WHERE id = ?').get(r.target_peer_id) : null;
  return g ? g.name : { t: `assistant.plan.target.${r.target_kind === 'gateway' ? 'pool' : 'vpn'}` };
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
    return { key: `route:${r.id}`, texts: texts(id, p, { warnings: [on && r.external_enabled !== 0 && 'public', r.route_type === 'l4' && 'tcp'] }) };
  },
  async apply({ route }) { await require('../../../routes').setEnabled(route, on); return {}; },
  reached: (_p, s) => s.on === on,
  async verify({ route }) {
    const r = row(route);
    if ((r.enabled === 1) !== on) throw new PlanError('route_no_effect');
    if (r.route_type === 'l4') return ok(on ? 'route_on_stored' : 'route_off_stored', { domain: r.domain });
    let live = null;
    try { live = await require('../../../caddyConfig').caddyApi('/config/'); } catch { live = null; }
    if (!live || !live.apps) return ok(on ? 'route_on_stored' : 'route_off_stored', { domain: r.domain });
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
