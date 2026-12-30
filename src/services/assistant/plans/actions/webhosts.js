'use strict';

// „Webadresse anlegen, nur im VPN“ (docs/feature-ki-assistent-einrichten.md).
// Made only from a card a person filled in (assistant/setup/): the model can
// neither propose it nor see what is in it.
//
//   params: { zone (domains.id), sub, lan, port, name? }   name: for the remote access, only shown
//
// hosts.create() asks no licence and takes the zone's default for "from the
// internet": both are decided here, always external_enabled: false. What the step
// made is noted in the same go (env.note), so taking back never meets a host
// somebody else made.

const crypto = require('node:crypto');
const { TIMES, poll, texts, ok, open, readable, planError } = require('./common');
const { make } = require('../text');
const { PlanError } = require('../errors');
const { getDb } = require('../../../../db/connection');
const config = require('../../../../../config/default');
const place = require('./place');

const services = () => ({ hosts: require('../../../hosts'), zones: require('../../../domainZones'), tls: require('../../../tlsGuard') });
// these ports speak HTTPS by custom: Proxmox, Synology, routers
const TLS_PORTS = Object.freeze([443, 5001, 8006, 8443, 9443]);
const DNS_MS = 8000;
const RECHECK_CERT_MS = 8000;

const input = (p) => ({ subdomain: p.sub, lan_host: p.lan, entries: [{ type: 'http', target_port: p.port, backend_https: TLS_PORTS.includes(p.port) }], external_enabled: false });

function zoneOf(id) {
  const zone = getDb().prepare('SELECT * FROM domains WHERE id = ?').get(id);
  if (!zone) throw new PlanError('host_domain_missing');
  return zone;
}
/** The gateway or pool of the zone; a zone that leads to a VPN device has no home network. */
function targetOf(zone) {
  const target = services().zones.zoneTarget(zone);
  if (!target) throw new PlanError('host_zone_no_gateway', { zone: zone.domain });
  if (target.kind === 'peer') throw new PlanError('host_zone_peer', { zone: zone.domain });
  return target;
}
const fqdnOf = (p) => services().zones.fqdnOf(p.sub, zoneOf(p.zone).domain);

// what changes by itself is no change of a person
const VOLATILE = new Set(['updated_at', 'monitoring_status', 'monitoring_last_check', 'monitoring_last_change', 'monitoring_response_time', 'circuit_breaker_status', 'bot_blocker_count', 'waf_mode_changed_at']);
const settled = (row) => Object.fromEntries(Object.entries(row).filter(([k]) => !VOLATILE.has(k)));
function hostRow(p) { return getDb().prepare('SELECT * FROM service_bundles WHERE domain_id = ? AND subdomain = ? ORDER BY id LIMIT 1').get(p.zone, p.sub) || null; }

/** The host with everything that hangs on it, as its number and a check sum. */
function mark(p) {
  zoneOf(p.zone);
  const h = hostRow(p);
  if (!h) return { host: null };
  const db = getDb();
  const routes = db.prepare('SELECT * FROM routes WHERE bundle_id = ? ORDER BY id').all(h.id);
  const of = (sql) => routes.map((r) => db.prepare(sql).all(r.id));
  const all = [settled(h), routes.map(settled), of('SELECT * FROM route_auth WHERE route_id = ?'), of('SELECT peer_id FROM route_peer_acl WHERE route_id = ? ORDER BY peer_id'), of('SELECT group_id FROM route_group_acl WHERE route_id = ? ORDER BY group_id'),
    of("SELECT * FROM access_rules WHERE target_type = 'route' AND target_id = ? ORDER BY id")];
  return { host: h.id, print: crypto.createHash('sha256').update(JSON.stringify(all)).digest('hex').slice(0, 32) };
}

function read(p) {
  const zone = zoneOf(p.zone);
  const target = targetOf(zone);
  const h = hostRow(p);
  let host = null;
  if (h) {
    const routes = getDb().prepare('SELECT * FROM routes WHERE bundle_id = ?').all(h.id);
    const r = routes[0];
    host = { id: h.id, asWanted: routes.length === 1 && r.route_type !== 'l4' && r.enabled === 1 && r.external_enabled === 0 && r.target_lan_host === p.lan && Number(r.target_lan_port) === p.port };
  }
  return { domain: services().zones.fqdnOf(p.sub, zone.domain), target, gateway: place.nameOf(target), host };
}

/** Everything that needs no waiting: name, target, licence. → { zone, target, fqdn } */
function check(p, env) {
  const zone = zoneOf(p.zone);
  const target = targetOf(zone);
  let c;
  try { c = services().hosts.checkCreate(p.zone, input(p)); } catch (e) {
    const known = planError(e);
    throw known.code === 'service' && e.statusCode === 400 ? new PlanError('host_refused') : known;
  }
  place.check(target, p.lan, env);
  if (!require('../../../routeLicense').mayCreateHost(target)) throw new PlanError('host_limit');
  return { zone, target, fqdn: c.fqdn };
}

/** Which way the web server lets anybody in: 'missing' | 'open' | 'closed' (only from the VPN, on every way to the route). */
function gateOf(live, routeId) {
  const id = `gc_route_${routeId}`;
  const only = (m) => { const r = m && m.remote_ip && m.remote_ip.ranges; return Array.isArray(r) && r.length > 0 && r.every((x) => config.wireguard.internalOnlyRanges.includes(x)); };
  let found = 'missing';
  const walk = (routes, closed) => {
    for (const r of Array.isArray(routes) ? routes : []) {
      const here = closed || (Array.isArray(r.match) && r.match.length > 0 && r.match.every(only));
      if (r['@id'] === id && found !== 'open') found = here ? 'closed' : 'open';
      for (const h of Array.isArray(r.handle) ? r.handle : []) if (h && h.routes) walk(h.routes, here);
    }
  };
  for (const s of Object.values((((live || {}).apps || {}).http || {}).servers || {})) walk(s && s.routes, false);
  return found;
}

const byPreflight = (s) => !!s && s.state === 'paused' && String(s.last_error_code || '').startsWith('preflight');

async function verify(p, _applied, env) {
  const { tls } = services();
  const domain = fqdnOf(p);
  const h = hostRow(p);
  const r = h && getDb().prepare('SELECT id, enabled, external_enabled FROM routes WHERE bundle_id = ?').get(h.id);
  if (!r || r.enabled !== 1) throw new PlanError('route_no_effect');
  if (r.external_enabled !== 0) throw new PlanError('host_open');
  let live = null;
  try { live = await require('../../../caddyConfig').caddyApi('/config/'); } catch { live = null; }
  if (!live || !live.apps) return open('host_stored', { domain });
  const gate = gateOf(live, r.id);
  if (gate !== 'closed') throw new PlanError(gate === 'open' ? 'host_open' : 'route_no_effect');

  const answers = await place.probe(targetOf(zoneOf(p.zone)), p.lan, p.port, { again: !!(env && env.quick) });
  const status = () => tls.statusFor([domain])[0] || null;
  let s = status();
  // nobody could ask: that says nothing about the server
  if (answers === null) return open('host_gateway', { domain, port: p.port, gateway: place.nameOf(targetOf(zoneOf(p.zone))) });
  if (byPreflight(s)) return open(answers ? 'host_dns' : 'host_dns_port', { domain, port: p.port });
  if (!answers) return open('host_port', { domain, port: p.port });
  // a name of the home network has a certificate of GateControl itself
  if (!s || s.kind !== 'acme') return ok('host_local', { domain });
  s = await poll(() => { const x = status(); return x && x.state !== 'pending' ? x : null; }, env && env.quick ? Math.min(TIMES.certMs, RECHECK_CERT_MS) : TIMES.certMs);
  return s && s.state === 'issued' ? ok('host', { domain }) : open('host_cert', { domain });
}

module.exports = [{
  id: 'host_create', area: 'hosts', risk: 'low', reversible: 'yes', readArea: 'domains',
  // only from a card, always „Bist du es?“, and the step notes what it made
  card: true, confirm: 'always', notes: true,
  hint: '', input: {},
  resolve() { throw new PlanError('bad_input'); },
  async prepare(p, env) {
    const { target, fqdn } = check(p, env);
    const [own, port, dns] = await Promise.all([place.checkNames(p.lan, env), place.probe(target, p.lan, p.port), place.within(services().tls.preflight(fqdn).catch(() => null), DNS_MS, null)]);
    const v = { domain: fqdn, gateway: place.nameOf(target), lan: p.lan, port: p.port, how: { t: `assistant.plan.host.${TLS_PORTS.includes(p.port) ? 'https' : 'http'}` } };
    const t = texts('host_create', v, { warnings: [readable(fqdn), !own.known && ['host_own_unknown', v], port === false && ['host_port_silent', v], port === null && ['host_port_unknown', v], dns && !dns.ok && ['host_dns', v]] });
    if (dns && dns.code === 'not_public') t.note = make('assistant.plan.act.host_create.note_local');
    return { key: `host:${fqdn}`, texts: t };
  },
  read,
  mark,
  async apply(p, env) {
    let host = null;
    await services().hosts.create(p.zone, input(p), {
      // the DNS check of create() took a while: the plan, the switches, the person, the domain, its gateway, the name, the licence
      beforeWrite: () => { env.still(); check(p, env); },
      onCreated: (id) => { host = id; env.note({ host: id }); },
      plain: true,
    });
    return { host };
  },
  reached: (_p, s, { applied }) => !!s.host && s.host.asWanted && !!applied && applied.host === s.host.id,
  verify,
  /** „Erneut prüfen“ by a person. The certificate the plan was approved with is asked for once the DNS entry is right. */
  async recheck(p, applied, env) {
    const { tls } = services();
    const domain = fqdnOf(p);
    if (byPreflight(tls.statusFor([domain])[0])) { try { await tls.retryHost(domain); } catch (e) { if (!e || e.code !== 'PREFLIGHT_FAILED') throw e; } }
    return verify(p, applied, { ...env, quick: true });
  },
  link: (p) => `https://${fqdnOf(p)}/`,
  async undo(p, _before, applied) {
    const h = hostRow(p);
    // only what this step made itself
    if (!h || !applied || applied.host !== h.id) throw new PlanError('changed');
    await services().hosts.remove(h.id);
  },
}];

Object.assign(module.exports, { check, gateOf, TLS_PORTS, input, zoneOf, targetOf, fqdnOf, hostRow, mark, read });
