'use strict';

// Domains with their defaults and the ways out of a home network (egress_routes) in a backup. Both name gateways, groups and entries by
// number; the backup has the names instead. On the same server they stay as they are today and go along to the numbers of now; what is
// in the backup only is added. A domain has the gateway of the file when that is there, and a way out that leads nowhere today is as in the file. A domain added so is checked anew, for another server has another address.
//
//   domains(db, nameOf, poolNameOf), ways(db, nameOf, poolNameOf)   → `domains`, `egress_routes` of a backup
//   validate(data)     → [error]
//   look(data, known)  → [name] of ways out that find their gateway or entry no more: off afterwards
//   start(db, data)    at the beginning of the restore, in its transaction →
//     .domains({ peerIdMap, poolId })   after the devices and groups; .zoneOf(host) for the rows of hosts
//     .ways({ peerIdMap, poolId })      after the entries
//     .changed()                        are there domains or hosts the zones have to be looked through for?

const { getDb } = require('../db/connection');
const { KINDS, places } = require('./backupRules');
const logger = require('../utils/logger');

const list = (x) => (Array.isArray(x) ? x.filter((r) => r && typeof r === 'object') : []);
const lower = (x) => String(x || '').trim().toLowerCase();
const SETTINGS = ['default_external_enabled', 'hsts_default', 'tls_min_version', 'waf_default'];

function domains(db, nameOf, poolNameOf) {
  return db.prepare('SELECT * FROM domains ORDER BY id').all().map((d) => ({ domain: d.domain, created_at: d.created_at, gateway_kind: d.gateway_kind, gateway_peer_name: nameOf(d.gateway_peer_id) || null, gateway_pool_name: poolNameOf(d.gateway_pool_id) || null, ...Object.fromEntries(SETTINGS.map((k) => [k, d[k]])) }));
}
function ways(db, nameOf, poolNameOf) {
  const target = db.prepare('SELECT * FROM routes WHERE id = ?');
  return db.prepare('SELECT * FROM egress_routes ORDER BY id').all().map((e) => {
    const r = target.get(e.target_route_id);
    return { way_ref: e.id, name: e.name, near_peer_name: nameOf(e.near_peer_id) || null, near_pool_name: poolNameOf(e.near_pool_id) || null, vip_ip: e.vip_ip, vip_prefix: e.vip_prefix, lan_listen_port: e.lan_listen_port,
      target: (r && KINDS.route.sure(r)) || null, allowed_source_ips: e.allowed_source_ips, enabled: e.enabled, created_at: e.created_at };
  });
}
function validate(data) {
  const errors = [];
  for (const key of ['domains', 'egress_routes']) if (data[key] !== undefined && !Array.isArray(data[key])) errors.push(`Invalid backup: ${key} must be an array`);
  if (errors.length) return errors;
  const { validateDomain } = require('../utils/validate');
  const object = (x) => { if (x == null) return true; try { const v = typeof x === 'string' ? JSON.parse(x) : null; return !!v && typeof v === 'object' && !Array.isArray(v); } catch { return false; } };
  const fits = (d) => (d.gateway_kind == null || ['gateway', 'pool', 'peer'].includes(d.gateway_kind)) && (d.tls_min_version == null || ['1.2', '1.3'].includes(d.tls_min_version)) && [undefined, null, 0, 1].includes(d.default_external_enabled)
    && object(d.hsts_default) && object(d.waf_default) && (d.created_at == null || typeof d.created_at === 'string');
  (data.domains || []).forEach((d, i) => { if (!d || typeof d.domain !== 'string' || validateDomain(d.domain) || !fits(d)) errors.push(`Domain #${i + 1}: cannot be read`); });
  const sources = (x) => { try { return Array.isArray(JSON.parse(x)); } catch { return false; } };
  (data.egress_routes || []).forEach((e, i) => { if (!e || typeof e.name !== 'string' || !require('node:net').isIPv4(String(e.vip_ip)) || !Number.isInteger(e.lan_listen_port) || ![undefined, 0, 1].includes(e.enabled) || !(e.created_at == null || typeof e.created_at === 'string') || !(e.vip_prefix === undefined || Number.isInteger(e.vip_prefix)) || !(e.allowed_source_ips === undefined || sources(e.allowed_source_ips))) errors.push(`Way out #${i + 1}: cannot be read`); });
  return errors;
}

/** The only row that has this key */
const only = (rows, key) => { const l = key ? rows.filter((r) => KINDS.route.sure(r) === key) : []; return l.length === 1 ? l[0] : null; };
const alike = (t, e) => (t.id === e.way_ref && t.created_at === e.created_at) || (t.name === e.name && t.vip_ip === e.vip_ip && t.lan_listen_port === e.lan_listen_port);
const isToday = (today, e) => today.some((t) => alike(t, e));
/** The row of the file for a way out of today, null when there is none or more than one */
const inFile = (data, t) => { const l = list(data.egress_routes).filter((e) => alike(t, e)); return l.length === 1 ? l[0] : null; };
/** Where a row of today went, only when it is surely the same: this opens a way. A gateway also by a name only one has on both sides. */
function went(kind, before, after, known) {
  const { to, sure } = places(kind, before, after, known);
  const taken = new Set([...sure].map((r) => to.get(r)[0]));
  const named = (rows, name) => { const l = rows.filter((x) => x.peer_type === 'gateway' && x.name === name); return l.length === 1 ? l[0] : null; };
  return (id) => {
    const r = before.find((x) => x.id === id);
    if (!r) return null;
    if (sure.has(r)) return to.get(r)[0];
    const a = kind === KINDS.peer && named(before, r.name) === r ? named(after, r.name) : null;
    return a && !taken.has(a) ? a : null;
  };
}

function look(data, known = {}) {
  const db = getDb();
  const d = data || {};
  const all = (t) => db.prepare(`SELECT * FROM ${t}`).all();
  const [peers, routes, today] = [all('peers'), all('routes'), all('egress_routes')];
  const [peer, route] = [went(KINDS.peer, peers, list(d.peers), known.peer), went(KINDS.route, routes, list(d.routes), known.route)];
  const names = new Set(list(d.peers).filter((p) => p.peer_type === 'gateway' && list(d.peers).filter((x) => x.name === p.name).length === 1).map((p) => p.name));
  const pools = new Set(list(d.gateway_pools).map((p) => p.name));
  const there = (e) => (names.has(e.near_peer_name) || pools.has(e.near_pool_name)) && !!only(list(d.routes), e.target);
  const poolNow = new Set(all('gateway_pools').map((p) => p.id));
  const leads = (e) => (e.near_peer_id ? !!peer(e.near_peer_id) : poolNow.has(e.near_pool_id)) && !!route(e.target_route_id);
  const out = today.filter((e) => { const f = inFile(d, e); return !leads(e) && (f ? f.enabled !== 0 && !there(f) : e.enabled); }).map((e) => e.name);
  for (const e of list(d.egress_routes)) if (!isToday(today, e) && e.enabled !== 0 && !there(e)) out.push(e.name);
  return [...new Set(out)];
}

function start(db, data) {
  const [peers, routes] = ['peers', 'routes'].map((t) => db.prepare(`SELECT * FROM ${t}`).all());
  const before = db.prepare('SELECT id, domain FROM domains').all();
  const exists = (t, id) => id != null && !!db.prepare(`SELECT 1 FROM ${t} WHERE id = ?`).get(id);
  const peerNow = () => { const to = went(KINDS.peer, peers, db.prepare('SELECT * FROM peers').all()); return (id) => { const r = to(id); return r ? r.id : null; }; };
  const single = (name) => list(data.peers).filter((p) => p.name === name).length === 1;
  let fresh = false;
  return {
    changed: () => fresh,
    domains({ peerIdMap, poolId, lost = () => {} }) {
      const now = peerNow();
      const given = (d) => ({ peer: (d.gateway_peer_name && single(d.gateway_peer_name) && Number(peerIdMap.get(d.gateway_peer_name))) || null, pool: (d.gateway_pool_name && poolId(d.gateway_pool_name)) || null });
      for (const d of db.prepare('SELECT id, domain, gateway_kind, gateway_peer_id FROM domains').all()) {
        const l = list(data.domains).filter((x) => lower(x.domain) === lower(d.domain));
        const f = l.length === 1 && l[0].gateway_kind ? given(l[0]) : {};
        if (f.peer || f.pool) { db.prepare('UPDATE domains SET gateway_kind = ?, gateway_peer_id = ?, gateway_pool_id = ? WHERE id = ?').run(String(l[0].gateway_kind), f.peer, f.pool, d.id); continue; }
        if (d.gateway_peer_id == null) continue;
        const id = now(d.gateway_peer_id);
        if (id === d.gateway_peer_id) continue;
        if (!id) lost('its gateway is not there', d.domain);
        // without one the zones are looked through, and the one of most entries becomes the default again
        db.prepare('UPDATE domains SET gateway_kind = ?, gateway_peer_id = ? WHERE id = ?').run(id ? d.gateway_kind : null, id, d.id);
        if (!id) fresh = true;
      }
      const has = new Set(before.map((d) => lower(d.domain)));
      for (const d of list(data.domains)) {
        if (has.has(lower(d.domain))) continue;
        const { peer, pool } = given(d);
        if (d.gateway_kind && (d.gateway_peer_name || d.gateway_pool_name) && !peer && !pool) lost('its gateway is not there', d.domain);
        const kind = d.gateway_kind && (d.gateway_peer_name ? peer : d.gateway_pool_name ? pool : true) ? String(d.gateway_kind) : null;
        const cols = SETTINGS.filter((k) => d[k] !== undefined && d[k] !== null);
        db.prepare(`INSERT INTO domains (domain, status, created_at, gateway_kind, gateway_peer_id, gateway_pool_id${cols.map((c) => `, ${c}`).join('')}) VALUES (?, 'pending', COALESCE(?, datetime('now')), ?, ?, ?${cols.map(() => ', ?').join('')})`)
          .run(lower(d.domain), d.created_at || null, kind, peer, pool, ...cols.map((k) => d[k]));
        has.add(lower(d.domain));
        fresh = true;
      }
    },
    /** host: a row of `service_bundles` in the backup → the domain it is under, by number */
    zoneOf(host) {
      if (host.domain_id == null) return null;
      const row = host.zone !== undefined ? db.prepare('SELECT id FROM domains WHERE domain = ?').get(lower(host.zone)) : before.find((d) => d.id === host.domain_id && (lower(host.domain) === lower(d.domain) || lower(host.domain).endsWith(`.${lower(d.domain)}`)));
      if (!row) fresh = true;
      return row ? row.id : null;
    },
    ways({ peerIdMap, poolId }) {
      const now = peerNow();
      const rows = db.prepare('SELECT * FROM routes').all();
      const routeNow = went(KINDS.route, routes, rows);
      const today = db.prepare('SELECT * FROM egress_routes').all();
      const gateway = db.prepare("SELECT 1 FROM peers WHERE id = ? AND peer_type = 'gateway'");
      const taken = db.prepare('SELECT 1 FROM egress_routes WHERE enabled = 1 AND near_peer_id = ? AND lan_listen_port = ?');
      /** Gateway or group, and entry of a row of the file → null unless both are there */
      const found = (e) => {
        const given = (e.near_peer_name && single(e.near_peer_name) && Number(peerIdMap.get(e.near_peer_name))) || null;
        const peer = given && gateway.get(given) ? given : null;
        const pool = (e.near_pool_name && poolId(e.near_pool_name)) || null;
        const route = only(rows, e.target);
        return route && (peer || pool) ? { peer, pool, route } : null;
      };
      const off = (name) => logger.warn({ name }, 'backup restore: a way out finds its gateway or entry no more, it is off');
      for (const e of today) {
        const peer = e.near_peer_id == null ? null : now(e.near_peer_id);
        const route = routeNow(e.target_route_id);
        const ok = (peer || exists('gateway_pools', e.near_pool_id)) && route;
        const f = ok ? null : inFile(data, e);
        const g = f && found(f);
        if (g) {
          // it leads nowhere today: as in the file, all of it
          db.prepare('UPDATE egress_routes SET near_peer_id = ?, near_pool_id = ?, target_route_id = ?, allowed_source_ips = ?, enabled = 0 WHERE id = ?').run(g.peer, g.pool, g.route.id, f.allowed_source_ips || '[]', e.id);
          if (f.enabled !== 0 && !(g.peer && taken.get(g.peer, e.lan_listen_port))) db.prepare('UPDATE egress_routes SET enabled = 1 WHERE id = ?').run(e.id);
          continue;
        }
        if (!ok && (e.enabled || (f && f.enabled !== 0))) off(e.name);
        db.prepare('UPDATE egress_routes SET near_peer_id = ?, target_route_id = ?, enabled = ? WHERE id = ?').run(peer, route ? route.id : e.target_route_id, ok ? e.enabled : 0, e.id);
      }
      for (const e of list(data.egress_routes)) {
        if (isToday(today, e)) continue;
        const g = found(e);
        if (!g) { off(e.name); continue; }
        const { peer, pool, route } = g;
        db.prepare("INSERT INTO egress_routes (name, near_peer_id, near_pool_id, vip_ip, vip_prefix, lan_listen_port, target_route_id, allowed_source_ips, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))")
          .run(e.name, peer, pool, e.vip_ip, e.vip_prefix === undefined ? 24 : e.vip_prefix, e.lan_listen_port, route.id, e.allowed_source_ips || '[]', e.enabled !== 0 && !(peer && taken.get(peer, e.lan_listen_port)) ? 1 : 0, e.created_at || null);
      }
    },
  };
}

module.exports = { domains, ways, validate, look, start };
