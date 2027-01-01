'use strict';

// Which web addresses and ports lead to Phoscon (deCONZ) of a gateway. While it takes new apps for a minute, whoever gets
// there can keep the Zigbee devices for good: so every way counts, by what it leads to and not by how it was made, and one
// nobody can judge counts as well, but is called what it is. Not seen: a second address of the gateway (LAN and Wi-Fi at
// once), for it reports only one.

const ipaddr = require('ipaddr.js');
const { getDb } = require('../../../../db/connection');

const list = (v) => { try { const l = JSON.parse(v || '[]'); return Array.isArray(l) ? l : []; } catch { return []; } };
const first = (ranges) => String(ranges || '').split(',').map((x) => x.trim().split('/')[0]).filter(Boolean);
/** One spelling of an address; null for a name. */
function ip(v) {
  const s = String(v || '').trim().replace(/^\[(.*)\]$/, '$1');
  try { return ipaddr.process(s).toString(); } catch { return null; }
}
const LOOP = /^(?:127\.|0\.0\.0\.0$|::1?$)/;

/** '8090' or '8080-8100' → [from, to] */
function span(v) { const m = /^(\d+)(?:-(\d+))?$/.exec(String(v ?? '').trim()); return m ? [Number(m[1]), Number(m[2] || m[1])] : null; }

/** Everything a route leads to, also copies, further targets and paths → [{ via: gateways | null, host, ports: [from, to] }] */
function leads(r, members, addressOf) {
  const out = [];
  const listen = r.route_type === 'l4' ? span(r.l4_listen_port) : null;
  const add = (via, host, port) => {
    const at = span(port);
    if (!at) return;
    // a range leads to as many ports behind it; whether moved or the same does not matter here
    out.push({ via, host, ports: at });
    if (listen && listen[1] > listen[0]) out.push({ via, host, ports: [at[0], at[0] + listen[1] - listen[0]] }, { via, host, ports: listen });
  };
  if (r.target_kind === 'gateway') {
    // while another gateway stands in, it leads back to the first one as soon as that is there again
    const via = [...new Set([r.target_peer_id, r.original_peer_id, ...(r.target_pool_id ? members(r.target_pool_id) : [])].filter(Boolean))];
    add(via, r.target_lan_host, r.target_lan_port || r.target_port);
    for (const p of list(r.paths)) if (p) add(via, p.target_host, p.target_port);
  } else {
    for (const host of new Set([r.target_ip, ...(r.peer_id ? addressOf(r.peer_id) : [])].filter(Boolean))) add(null, host, r.target_port);
    for (const p of list(r.paths)) if (p) add(null, p.target_host, p.target_port);
  }
  for (const t of [...list(r.backends), ...list(r.mirror_targets)]) if (t) for (const host of t.peer_id ? addressOf(t.peer_id) : [t.host || t.ip]) add(null, host, t.port);
  return out;
}

/** → [{ row: of `routes`, unclear }] — unclear: null, it leads there | 'name', nobody can look it up | 'house', the same address, maybe in another one */
function waysTo(id) {
  const db = getDb();
  const radio = require('../../../homeRadio');
  const net = require('../../../homeNetwork');
  const ports = [...new Set([radio.DECONZ_PORT, radio.deconzPort(id)])];
  const gateway = (x) => db.prepare('SELECT gm.lan_ip, gm.last_health FROM gateway_meta gm WHERE gm.peer_id = ?').get(x) || {};
  const addressOf = (x) => { const p = db.prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(x); return p ? first(p.allowed_ips) : []; };
  const members = (x) => db.prepare('SELECT peer_id FROM gateway_pool_members WHERE pool_id = ?').all(x).map((m) => m.peer_id);
  const here = gateway(id);
  const home = net.homeOf(id).map(Number);
  let reported = null;
  try { reported = JSON.parse(here.last_health || '{}').telemetry.lan_ip; } catch { reported = null; }
  const lan = new Set([here.lan_ip, reported].map(ip).filter(Boolean));
  const vpn = new Set(addressOf(id).map(ip).filter(Boolean));
  // surely another house: both told their networks, and none is the same
  const nets = net.gatewaySubnets(here.last_health);
  const elsewhere = (x) => { if (home.includes(x)) return false; const other = net.gatewaySubnets(gateway(x).last_health); return nets.length > 0 && other.length > 0 && !net.overlaps(nets, other); };
  // → null: it does not · { unclear }
  const there = ({ via, host }) => {
    const name = String(host || '').trim().toLowerCase();
    const at = ip(name);
    if (name === 'localhost' || (at && LOOP.test(at))) return via !== null && via.includes(id) ? { unclear: null } : null;
    if (at && vpn.has(at)) return { unclear: null };
    if (at) {
      if (!lan.has(at)) return null;
      if (via === null || via.some((x) => home.includes(x))) return { unclear: null };
      // a gateway of its own at this address: another house
      return via.some((x) => ip(gateway(x).lan_ip) !== at) ? { unclear: 'house' } : null;
    }
    // nobody looks the name up here: it may be this gateway
    return via === null || via.some((x) => !elsewhere(x)) ? { unclear: 'name' } : null;
  };
  return db.prepare('SELECT * FROM routes ORDER BY id').all().flatMap((row) => {
    const hits = leads(row, members, addressOf).filter((l) => ports.some((p) => p >= l.ports[0] && p <= l.ports[1])).map(there).filter(Boolean);
    return hits.length ? [{ row, unclear: hits.some((h) => h.unclear === null) ? null : hits[0].unclear }] : [];
  });
}

module.exports = { waysTo };
