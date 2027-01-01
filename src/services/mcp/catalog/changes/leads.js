'use strict';

// Where a web address may be led, for the functions that make one or point it elsewhere: a device of the VPN, or an
// address in the home network of a gateway or of a group of gateways.

const net = require('node:net');
const { getDb } = require('../../../../db/connection');
const config = require('../../../../../config/default');
const { McpError } = require('../../errors');
const names = require('../../names');

const PARAMS = Object.freeze({
  device: { type: 'id', optional: true, say: 'Leads to a device of the VPN: its number from peers.list. Either this, gateway or group' },
  gateway: { type: 'id', optional: true, say: 'Leads into the home network of a gateway: its number (peer_id) from gateways.list. Needs host' },
  group: { type: 'id', optional: true, say: 'The same through a group of gateways: its number from pools.list. Needs host' },
  host: { type: 'text', max: 253, optional: true, say: 'Only with gateway or group: IPv4 address of the device in the home network' },
  port: { type: 'int', min: 1, max: 65535, say: 'Port the service listens on' },
});
/** Ways onto a computer itself. */
const REMOTE = Object.freeze([22, 23, 135, 139, 445, 3389, 5900, 5985, 5986]);
/** At the computer Claude works on these are never led to: its SSH, its screen, WireGuard (as in web.js). */
const RESERVED = Object.freeze([22, 3389, 5900, config.wireguard.port]);

const no = (field, reason) => new McpError('params', { field, reason });
const peer = (id) => getDb().prepare('SELECT id, name, enabled, peer_type, allowed_ips FROM peers WHERE id = ?').get(id);
const canRead = (ctx) => require('../../accesses').areasOf(ctx.access).read !== 'off';

/** One of the three, and what belongs to it. */
function one(p) {
  const given = ['device', 'gateway', 'group'].filter((k) => p[k] !== undefined);
  if (given.length !== 1) throw no(given[1] || 'device', given.length ? 'only_one' : 'missing');
  if (given[0] === 'device' ? p.host !== undefined : !p.host) throw no('host', given[0] === 'device' ? 'only_home' : 'missing');
  return given[0];
}

/**
 * The address in the home network. GateControl itself, a gateway and what is no device never; a network the gateway did not
 * report is said. → words of mcp.warn.*
 */
function home(target, host, ctx) {
  // back to a name a person had written there
  if (ctx.undo) return [];
  if (!net.isIPv4(host)) throw no('host', 'only_ipv4');
  const range = require('ipaddr.js').IPv4.parse(host).range();
  if (['unspecified', 'broadcast', 'multicast', 'linkLocal', 'loopback'].includes(range)) throw no('host', 'invalid');
  try { require('../../../assistant/plans/actions/place').check(target, host, {}); } catch (e) {
    if (e.code === 'host_own') throw no('host', 'own');
    if (e.code !== 'host_net' && e.code !== 'host_net_missing') throw e;
    return [e.code === 'host_net' ? 'net_other' : 'net_not_known'];
  }
  return [];
}

/** → { target: { device, at }, group, body for the endpoint, warnings }. Throws McpError. */
function leadsTo(p, ctx) {
  const kind = one(p);
  if (kind === 'device') {
    const d = peer(p.device);
    if (!d) throw new McpError('not_found', { field: 'device' });
    if (d.enabled !== 1) throw no('device', 'off');
    // its own pages and the way into the home network behind it; back to where a person had led it is another matter
    if (d.peer_type === 'gateway' && !ctx.undo) throw no('device', 'is_gateway');
    if (d.id === ctx.access.peer_id && RESERVED.includes(p.port)) throw no('port', 'reserved');
    const ip = String(d.allowed_ips).split(',')[0].trim().split('/')[0];
    return { target: { device: d.id, at: `${ip}:${p.port}` }, group: null, body: { target_kind: 'peer', peer_id: d.id, target_port: p.port }, warnings: [] };
  }
  const lan = { target_kind: 'gateway', peer_id: null, target_ip: '127.0.0.1', target_lan_host: p.host, target_lan_port: p.port, target_port: p.port };
  if (kind === 'gateway') {
    const g = peer(p.gateway);
    if (!g || g.peer_type !== 'gateway') throw new McpError('not_found', { field: 'gateway' });
    if (g.enabled !== 1) throw no('gateway', 'off');
    return { target: { device: g.id, at: `${p.host}:${p.port}` }, group: null, body: { ...lan, target_peer_id: g.id }, warnings: home({ kind: 'gateway', peer_id: g.id }, p.host, ctx) };
  }
  const x = getDb().prepare('SELECT id, name FROM gateway_pools WHERE id = ?').get(p.group);
  if (!x) throw new McpError('not_found', { field: 'group' });
  const gateways = getDb().prepare('SELECT peer_id FROM gateway_pool_members WHERE pool_id = ? ORDER BY peer_id').all(x.id).map((m) => m.peer_id);
  if (!gateways.length) throw no('group', 'empty');
  return { target: { device: null, at: `${p.host}:${p.port}` }, group: { name: x.name, gateways }, body: { ...lan, target_pool_id: x.id }, warnings: home({ kind: 'pool', pool_id: x.id }, p.host, ctx) };
}

/**
 * The names of GateControl may lead to an address in that home network: asked right before anything is written.
 * → { own: it is GateControl itself, known: could it tell? }
 */
async function isOwn(host) {
  try { return { own: false, known: (await require('../../../assistant/plans/actions/place').checkNames(host, {})).known }; } catch (e) {
    if (e.code !== 'host_own') throw e;
    return { own: true, known: true };
  }
}
async function notOwn(host, ctx) { if (host && !ctx.undo && net.isIPv4(host) && (await isOwn(host)).own) throw new McpError('leads_to_gatecontrol'); }
/** Is one of them a device of another person? */
function somebodys(targets, ctx) { return targets.some((t) => { const d = t && t.device ? getDb().prepare('SELECT user_id FROM peers WHERE id = ?').get(t.device) : null; return !!d && d.user_id !== null && d.user_id !== ctx.userId; }); }
/**
 * May it lead there without a question, during access for a while? Only to a device of the VPN that is hers or nobody's, or to
 * an address at home that is surely neither GateControl nor the router. When nobody can say, the person is asked.
 */
async function everyday(p, x, ctx) {
  if (x.warnings.length) return false;
  if (x.target.device && !p.host) {
    return peer(x.target.device).peer_type !== 'gateway' && !somebodys([x.target], ctx);
  }
  if (!net.isIPv4(p.host)) return false;
  const of = x.group ? x.group.gateways : [x.target.device];
  const routers = of.map((id) => { const t = telemetry(id); return typeof t.default_gateway_ip === 'string' && net.isIPv4(t.default_gateway_ip.trim()) ? t.default_gateway_ip.trim() : null; });
  if (routers.some((r) => r === null || r === p.host) || backupRouters().has(p.host)) return false;
  const { own, known } = await isOwn(p.host);
  return !own && known;
}
function telemetry(id) { try { return JSON.parse((getDb().prepare('SELECT last_health FROM gateway_meta WHERE peer_id = ?').get(id) || {}).last_health || '{}').telemetry || {}; } catch { return {}; } }
/** Routers for the backup line, and the address a house moves to another gateway. */
function backupRouters() {
  const out = new Set();
  for (const r of getDb().prepare('SELECT settings FROM gateway_features').all()) { try { const s = JSON.parse(r.settings || '{}'); for (const ip of [s.uplink && s.uplink.router, s.uplink && s.uplink.address, s.house && s.house.vip, s.house && s.house.vipB]) if (ip) out.add(ip); } catch { /* nothing readable there */ } }
  return out;
}
/** GateControl listens on these itself: an address in the home network with one of them may be its own computer. */
const ownPorts = () => [80, 443, Number(config.app.port)];
/** For `notes` of whatever takes `host`. ports: where it leads to there, without them p.port */
async function ownNotes(p, _who, ports = [p.port]) {
  if (!p.host || !net.isIPv4(p.host)) return [];
  const { own, known } = await isOwn(p.host);
  return own ? ['own_target'] : (known || !ports.some((x) => ownPorts().includes(Number(x))) ? [] : [['own_not_known', { host: p.host }]]);
}

/** The same as parameters, from what is stored; null when it cannot be said with them. r: a row of routes */
function asParams(r) {
  if (r.target_kind !== 'gateway') return r.peer_id && r.target_port ? { device: r.peer_id, port: r.target_port } : null;
  const port = r.target_lan_port || r.target_port;
  if (!r.target_lan_host || !port || (!r.target_pool_id && !r.target_peer_id)) return null;
  return { ...(r.target_pool_id ? { group: r.target_pool_id } : { gateway: r.target_peer_id }), host: r.target_lan_host, port };
}

/** UDP through a gateway needs one that can. Said now, not after somebody confirmed it. */
function udpGoes(body) {
  if (body.target_kind !== 'gateway') return;
  if (!require('../../../gatewayUdp').targetSupportsUdp({ peerId: body.target_peer_id, poolId: body.target_pool_id })) throw no(body.target_pool_id ? 'group' : 'gateway', 'gateway_too_old');
}
const lines = (x) => [['leads_to', x.target.device ? { device: names.deviceOf(x.target.device), rest: x.target.at } : x.target.at], ...(x.group ? [['via_group', x.group.name], ...x.group.gateways.map((g) => ['via_gateway', { device: names.deviceOf(g) }])] : [])];

module.exports = { PARAMS, REMOTE, leadsTo, asParams, udpGoes, lines, canRead, no, notOwn, ownNotes, everyday, somebodys };
