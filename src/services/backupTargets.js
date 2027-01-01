'use strict';

// Where an entry leads to, in a backup: the group of gateways, the gateway it runs over in place of its own, several targets and the
// mirrored ones. The rows name them by number, and a number means nothing on another server. So the backup has the names beside them,
// and the groups of gateways themselves. On the same server a group stays as it is today.
//
// An older backup has the numbers only. A number counts where the same entry has it today in the same place, else it may be anybody.
// A name that two devices of the file have is none. An entry whose target is not found is switched off and named, before and after.
//
//   pools(db)                         → `gateway_pools` of a backup
//   names(route, nameOf, poolNameOf)  → what a route has beside its numbers
//   validate(data)                    → [error]
//   look(data, known)                 → { off: [name], fewer: [name], standing_in: [name] }; known: backupKeep.js
//   today(db, data, known)            before anything is deleted: what the numbers of an older backup are checked against
//   restore(db, data, …)              → { route(fromFile, row), rdpPool(fromFile), poolId(name) }, in the transaction, after the devices

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const MODES = ['failover', 'load_balancing'];
const POLICIES = ['round_robin', 'least_conn', 'ip_hash'];
const json = (x) => { if (Array.isArray(x)) return x; try { const v = JSON.parse(x); return Array.isArray(v) ? v : null; } catch { return null; } };
const list = (x) => (Array.isArray(x) ? x.filter((r) => r && typeof r === 'object') : []);
const LISTS = [['backends', 'backend_peers'], ['mirror_targets', 'mirror_peers']];

function pools(db) {
  const members = db.prepare('SELECT p.name, m.priority FROM gateway_pool_members m JOIN peers p ON p.id = m.peer_id WHERE m.pool_id = ? ORDER BY m.priority, m.peer_id');
  return db.prepare('SELECT * FROM gateway_pools ORDER BY id').all().map(({ id, ...rest }) => ({ pool_ref: id, ...rest, members: members.all(id).map((m) => ({ peer_name: m.name, priority: m.priority })) }));
}
function names(r, nameOf, poolNameOf) {
  const out = { target_pool_name: poolNameOf(r.target_pool_id) || null, original_peer_name: nameOf(r.original_peer_id) || null };
  for (const [column, beside] of LISTS) { const l = json(r[column]); if (l) out[beside] = l.map((t) => (t && t.peer_id ? nameOf(Number(t.peer_id)) || null : null)); }
  return out;
}
function validate(data) {
  if (data.gateway_pools === undefined) return [];
  if (!Array.isArray(data.gateway_pools)) return ['Invalid backup: gateway_pools must be an array'];
  const errors = [];
  const seen = new Set();
  data.gateway_pools.forEach((p, i) => {
    const ok = p && typeof p === 'object' && typeof p.name === 'string' && p.name && !seen.has(p.name) && (p.mode === undefined || MODES.includes(p.mode)) && Number.isInteger(p.failback_cooldown_s) && p.failback_cooldown_s >= 0 && Array.isArray(p.members)
      && (p.lb_policy == null || POLICIES.includes(p.lb_policy)) && (p.outage_message == null || typeof p.outage_message === 'string') && [undefined, 0, 1].includes(p.enabled) && [undefined, 0, 1].includes(p.license_disabled);
    if (ok) seen.add(p.name); else errors.push(`Gateway group #${i + 1}: cannot be read`);
  });
  return errors;
}

/** Names that only one device of the file has */
function single(data) {
  const n = new Map();
  for (const p of list(data.peers)) n.set(p.name, (n.get(p.name) || 0) + 1);
  return (name) => typeof name === 'string' && n.get(name) === 1;
}
const label = (r) => r.domain || r.description || (r.l4_listen_port ? `:${r.l4_listen_port}` : '–');

/** Row of the file → the numbers the same entry has today in each place */
function today(db, data, known) {
  const byId = new Map(db.prepare('SELECT * FROM routes').all().map((r) => [r.id, r]));
  const routes = new Map([...known.route].map(([id, f]) => [f, byId.get(id)]));
  const rdp = db.prepare('SELECT name, gateway_pool_id FROM rdp_routes WHERE gateway_pool_id IS NOT NULL').all();
  return {
    has(r, column, id) {
      const t = routes.get(r);
      if (!t) return false;
      if (column === 'target_pool_id') return t.target_pool_id === id;
      if (column === 'original_peer_id') return t.original_peer_id === id || t.target_peer_id === id;
      return (json(t[column]) || []).some((x) => x && Number(x.peer_id) === id);
    },
    rdp: (r) => rdp.filter((x) => x.name === r.name).length === 1 && rdp.some((x) => x.name === r.name && x.gateway_pool_id === r.gateway_pool_id),
  };
}

/** One route of the backup, with what `of` finds → changes for its row; off: without a target, fewer: without one of several */
function solve(r, of) {
  const set = {};
  const out = { set, off: false, fewer: false, standingIn: false };
  const old = (column, id) => (of.today.has(r, column, Number(id)) ? Number(id) : null);
  // the device it leads to, or runs over
  for (const [name, column] of [['peer_name', 'peer_id'], ['target_peer_name', 'target_peer_id']]) if (r[name] && !of.peer(r[name])) { set[column] = null; out.off = true; }
  if (r.target_pool_id != null || r.target_pool_name) {
    set.target_pool_id = r.target_pool_name !== undefined ? of.pool(r.target_pool_name) : old('target_pool_id', r.target_pool_id);
    if (!set.target_pool_id) out.off = true;
  }
  if (r.original_peer_id != null || r.original_peer_name) {
    set.original_peer_id = r.original_peer_name !== undefined ? of.peer(r.original_peer_name) : old('original_peer_id', r.original_peer_id);
    if (!set.original_peer_id) out.standingIn = true;
  }
  for (const [column, beside] of LISTS) {
    const l = json(r[column]);
    if (!l) { if (r[column] != null) { set[column] = null; if (column === 'backends' && r[column] !== '' && r[column] !== 'null') out.off = true; } continue; }
    const named = r[beside] === undefined ? null : Array.isArray(r[beside]) ? r[beside] : [];
    const now = l.map((t, i) => { const id = t && t.peer_id ? (named ? of.peer(named[i]) : old(column, t.peer_id)) : null; return id ? { ...t, peer_id: id } : null; }).filter(Boolean);
    set[column] = JSON.stringify(now);
    if (now.length < l.length) { if (column === 'backends' && !now.length) out.off = true; else out.fewer = true; }
  }
  return out;
}

function look(data, known) {
  const d = data || {};
  const only = single(d);
  const groups = new Set(list(d.gateway_pools).map((p) => p.name));
  const of = { today: today(getDb(), d, known), peer: (name) => (only(name) ? 1 : null), pool: (name) => (groups.has(name) ? 1 : null) };
  const out = { off: [], fewer: [], standing_in: [] };
  for (const r of list(d.routes)) {
    const s = solve(r, of);
    if (s.off) out.off.push(label(r)); else if (s.fewer) out.fewer.push(label(r));
    if (s.standingIn) out.standing_in.push(label(r));
  }
  return out;
}

/** Groups of the file → those of today that are the same: number and the moment it was made, else the name; each only once */
function groupsOfToday(db, data) {
  const all = db.prepare('SELECT id, name, created_at FROM gateway_pools').all();
  const file = list(data.gateway_pools);
  const out = new Map();
  const free = (t) => t && ![...out.values()].includes(t);
  for (const p of file) { const t = all.find((x) => x.id === p.pool_ref && x.created_at === p.created_at); if (free(t)) out.set(p, t); }
  for (const p of file) if (!out.has(p)) { const t = all.find((x) => x.name === p.name); if (free(t)) out.set(p, t); }
  return out;
}

function restore(db, data, { peerIdMap, sameId, insert, before }) {
  const only = single(data);
  const peer = (name) => (only(name) && Number(peerIdMap.get(name))) || null;
  const same = groupsOfToday(db, data);
  const byName = new Map();
  const gateway = db.prepare("SELECT 1 FROM peers WHERE id = ? AND peer_type = 'gateway'");
  const member = db.prepare('INSERT OR IGNORE INTO gateway_pool_members (pool_id, peer_id, priority) VALUES (?, ?, ?)');
  const taken = db.prepare('SELECT 1 FROM gateway_pools WHERE name = ?');
  for (const p of list(data.gateway_pools)) {
    const t = same.get(p);
    let name = p.name;
    for (let i = 2; !t && taken.get(name); i++) name = `${p.name} (${i})`;
    const id = t ? t.id : Number(insert('gateway_pools', { ...p, name }).lastInsertRowid);
    byName.set(p.name, id);
    for (const m of list(p.members)) {
      const g = peer(m.peer_name);
      // who is in a group of today is a matter of today; only a gateway that came back with another number takes its place again
      if (g && gateway.get(g) && !(t && sameId(g))) member.run(id, g, Number.isInteger(m.priority) ? m.priority : 100);
    }
  }
  const pool = (name) => byName.get(name) || null;
  const of = { today: before, peer, pool };
  return {
    poolId: pool,
    rdpPool: (r) => (r.target_pool_name !== undefined ? pool(r.target_pool_name) : before.rdp(r) ? r.gateway_pool_id : null),
    route(r, row) {
      const { set, off } = solve(r, of);
      Object.assign(row, set);
      // without a target the web server would take the address of the entry itself
      if (off) { row.enabled = 0; row.target_pool_id = null; logger.warn({ entry: label(r) }, 'backup restore: target of an entry not found, it is switched off'); }
    },
  };
}

module.exports = { pools, names, validate, today, look, restore };
