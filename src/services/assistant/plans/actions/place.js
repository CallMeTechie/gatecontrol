'use strict';

// Where a new web address may lead (docs/feature-ki-assistent-einrichten.md):
// only into the home network of the gateway its domain belongs to, never to
// GateControl itself and never to a gateway. Also the one look at a port, always
// through the gateway and only because a person pressed a button.

const os = require('node:os');
const net = require('node:net');
const ipaddr = require('ipaddr.js');
const config = require('../../../../../config/default');
const { getDb } = require('../../../../db/connection');
const { isPrivateIpv4 } = require('../../../../utils/validate');
const { PlanError } = require('../errors');
const hosts = require('./hosts');

const LOOK_MS = 3000; // for the addresses behind GateControl's own names

const json = (s) => { try { return JSON.parse(s || '{}') || {}; } catch { return {}; } };
const plain = (v) => (typeof v === 'string' && net.isIPv4(v.trim()) ? v.trim() : null);

/** A zone's gateways: the one, or the members of its pool by priority. → [{ id, name, alive, tel }] */
function gatewaysOf(target) {
  const sql = `SELECT p.id, p.name, m.alive, m.last_health FROM peers p JOIN gateway_meta m ON m.peer_id = p.id ${target.kind === 'pool' ? 'JOIN gateway_pool_members x ON x.peer_id = p.id AND x.pool_id = ?' : ''}
    WHERE p.peer_type = 'gateway' AND p.enabled = 1 ${target.kind === 'pool' ? 'ORDER BY x.priority, p.id' : 'AND p.id = ?'}`;
  return getDb().prepare(sql).all(target.kind === 'pool' ? target.pool_id : target.peer_id).map((r) => ({ id: r.id, name: r.name, alive: r.alive === 1, tel: json(r.last_health).telemetry || {} }));
}

/** The name people know: the gateway or the pool. */
function nameOf(target) {
  const r = target.kind === 'pool' ? getDb().prepare('SELECT name FROM gateway_pools WHERE id = ?').get(target.pool_id) : getDb().prepare('SELECT name FROM peers WHERE id = ?').get(target.peer_id);
  return r ? r.name : null;
}

/** The IPv4 networks a gateway reported. */
function netsOf(tel) {
  const out = [];
  for (const x of (Array.isArray(tel.lan_subnets) ? tel.lan_subnets : []).slice(0, 16)) {
    const c = x && typeof x === 'object' ? x.cidr : x;
    try { const [a, bits] = ipaddr.IPv4.parseCIDR(String(c).trim()); if (bits >= 8) out.push([a, bits]); } catch { /* no IPv4 network */ }
  }
  return out;
}
/** Inside, and neither the address of the network nor the one of everybody in it. */
function inside(ip, [a, bits]) {
  const x = ipaddr.IPv4.parse(ip);
  if (!x.match(a, bits)) return false;
  if (bits >= 31) return true;
  const c = `${a.toString()}/${bits}`;
  return ip !== ipaddr.IPv4.networkAddressFromCIDR(c).toString() && ip !== ipaddr.IPv4.broadcastAddressFromCIDR(c).toString();
}

/** Every address a gateway of this GateControl has, as far as it is known. */
function gatewayAddresses() {
  const out = new Set();
  const add = (v) => { const ip = plain(v); if (ip) out.add(ip); };
  for (const r of getDb().prepare('SELECT lan_ip, local_address, endpoint_host, last_health FROM gateway_meta').all()) {
    const tel = json(r.last_health).telemetry || {};
    [r.lan_ip, r.local_address, r.endpoint_host, tel.lan_ip].forEach(add);
    for (const s of Array.isArray(tel.lan_subnets) ? tel.lan_subnets.slice(0, 16) : []) if (s && typeof s === 'object') [s.address, s.ip].forEach(add);
  }
  for (const r of getDb().prepare('SELECT vip_ip FROM egress_routes').all()) add(r.vip_ip);
  return out;
}

/** What is GateControl's own without asking anybody: its interfaces, addresses it is reached under. */
function ownAddresses(env) {
  const out = new Set(hosts.own(env).filter((h) => net.isIPv4(h)));
  for (const list of Object.values(os.networkInterfaces())) for (const i of list || []) if (net.isIPv4(i.address)) out.add(i.address);
  return out;
}

/** Synchronous part. target: the zone's; ip: a checked IPv4 address. → { known }: did a gateway report its network? Throws PlanError. */
function check(target, ip, env) {
  if (ipaddr.IPv4.parse(ip).match(ipaddr.IPv4.parseCIDR(config.wireguard.subnet)) || ownAddresses(env).has(ip) || gatewayAddresses().has(ip)) throw new PlanError('host_own', { lan: ip });
  const wrong = () => new PlanError('host_net', { lan: ip, gateway: nameOf(target) });
  const range = ipaddr.IPv4.parse(ip).range();
  if (['unspecified', 'broadcast', 'multicast', 'linkLocal', 'loopback'].includes(range)) throw wrong();
  const reported = gatewaysOf(target).map((g) => netsOf(g.tel)).filter((l) => l.length);
  if (reported.length ? !reported.every((l) => l.some((n) => inside(ip, n))) : !isPrivateIpv4(ip)) throw wrong();
  return { known: reported.length > 0 };
}

function within(promise, ms, late) {
  let timer;
  return Promise.race([promise, new Promise((r) => { timer = setTimeout(() => r(late), ms); })]).finally(() => clearTimeout(timer));
}

/** The names GateControl is reached under may lead to an address in the same home network. */
async function checkNames(ip, env) {
  const domains = require('../../../domains');
  const look = async (name) => { try { return (await domains.resolveHost(name)).v4.includes(ip); } catch { return false; } };
  const names = hosts.own(env).filter((h) => !net.isIP(h) && h.includes('.'));
  const all = Promise.all([...names.map(look), domains.getServerPublicIps().then((r) => r.v4 === ip, () => false)]);
  if ((await within(all, LOOK_MS, [])).some(Boolean)) throw new PlanError('host_own', { lan: ip });
}

/** Does something answer there, asked through the gateway? true | false | null (nobody could say) */
async function probe(target, ip, port) {
  const g = gatewaysOf(target).find((x) => x.alive);
  if (!g) return null;
  let r = null;
  try { r = await require('../../../gateways').probeGatewayTarget(g.id, ip, port); } catch { r = null; }
  return r && r.probed_target ? !!r.probe_result : null;
}

module.exports = { gatewaysOf, nameOf, check, checkNames, probe, within };
