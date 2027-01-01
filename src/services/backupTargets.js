'use strict';

// Where an entry leads to, in a backup: the group of gateways, the gateway it runs over in place of its own, several targets and the
// mirrored ones. The rows name them by number, and a number means nothing on another server. So the backup has the names beside them,
// and the groups of gateways themselves. On the same server a group stays as it is today.
//
// An older backup has the numbers only. They count where they surely mean the same: a gateway or device that keeps its row
// (backupKeep.js), a group with such a gateway in it. An entry whose target is not found is switched off and named, before and after.
//
//   pools(db)                         → `gateway_pools` of a backup
//   names(route, nameOf, poolNameOf)  → what a route has beside its numbers
//   validate(data)                    → [error]
//   look(data, sameId)                → { off: [name], standing_in: [name] }; sameId: number in an older backup → still the same?
//   restore(db, data, …)              → { route(fromFile, row), pool(fromFile), poolId(name) }, in the transaction, after the devices

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const MODES = ['failover', 'load_balancing'];
const json = (x) => { try { const v = JSON.parse(x); return Array.isArray(v) ? v : null; } catch { return null; } };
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
    const ok = p && typeof p === 'object' && typeof p.name === 'string' && p.name && !seen.has(p.name) && (p.mode === undefined || MODES.includes(p.mode)) && Number.isFinite(p.failback_cooldown_s) && Array.isArray(p.members);
    if (ok) seen.add(p.name); else errors.push(`Gateway group #${i + 1}: cannot be read`);
  });
  return errors;
}

/** The group of today that is the one of the backup: the same number and the moment it was made, else the same name */
const poolOf = (today, p) => today.find((t) => t.id === p.pool_ref && t.created_at === p.created_at) || today.find((t) => t.name === p.name) || null;

/** One route of the backup, with what `of` finds → changes for its row, `off` without a target, `standingIn` when its own gateway is unknown */
function solve(r, of) {
  const set = {};
  let off = false;
  let standingIn = false;
  if (r.target_pool_id != null || r.target_pool_name) { set.target_pool_id = of.pool(r); if (!set.target_pool_id) off = true; }
  if (r.original_peer_id != null || r.original_peer_name) { set.original_peer_id = r.original_peer_name !== undefined ? of.peer(r.original_peer_name) : of.same(r.original_peer_id); if (!set.original_peer_id) standingIn = true; }
  for (const [column, beside] of LISTS) {
    const l = json(r[column]);
    if (!l || !l.length) continue;
    const named = Array.isArray(r[beside]) ? r[beside] : null;
    const now = l.map((t, i) => { const id = t && t.peer_id ? (named ? of.peer(named[i]) : of.same(Number(t.peer_id))) : null; return id ? { ...t, peer_id: id } : null; }).filter(Boolean);
    set[column] = JSON.stringify(now);
    if (column === 'backends' && !now.length) off = true;
  }
  return { set, off, standingIn };
}
const label = (r) => r.domain || r.description || (r.l4_listen_port ? `:${r.l4_listen_port}` : '–');
/** A group by its number in an older backup: only with a gateway in it that is surely the same */
const oldPool = (db, id, same) => (db.prepare('SELECT peer_id FROM gateway_pool_members WHERE pool_id = ?').all(id).some((m) => same(m.peer_id)) ? id : null);

function look(data, sameId) {
  const db = getDb();
  const d = data || {};
  const peers = new Set(list(d.peers).map((p) => p.name));
  const today = new Set(db.prepare('SELECT name FROM gateway_pools').all().map((t) => t.name));
  const inFile = new Set(list(d.gateway_pools).map((p) => p.name));
  const same = (id) => (sameId(id) ? id : null);
  const of = { same, peer: (name) => (peers.has(name) ? 1 : null), pool: (r) => (r.target_pool_name !== undefined ? inFile.has(r.target_pool_name) || today.has(r.target_pool_name) : oldPool(db, r.target_pool_id, same)) || null };
  const out = { off: [], standing_in: [] };
  for (const r of list(d.routes)) { const s = solve(r, of); if (s.off) out.off.push(label(r)); if (s.standingIn) out.standing_in.push(label(r)); }
  return out;
}

function restore(db, data, { peerIdMap, sameId, insert }) {
  const today = db.prepare('SELECT id, name, created_at FROM gateway_pools').all();
  const byName = new Map(today.map((t) => [t.name, t.id]));
  const gateway = db.prepare("SELECT 1 FROM peers WHERE id = ? AND peer_type = 'gateway'");
  const member = db.prepare('INSERT OR IGNORE INTO gateway_pool_members (pool_id, peer_id, priority) VALUES (?, ?, ?)');
  for (const p of list(data.gateway_pools)) {
    const t = poolOf(today, p);
    const id = t ? t.id : Number(insert('gateway_pools', p).lastInsertRowid);
    byName.set(p.name, id);
    for (const m of list(p.members)) {
      const peer = Number(peerIdMap.get(m.peer_name)) || null;
      // who is in a group of today is a matter of today; only a gateway that came back with another number takes its place again
      if (peer && gateway.get(peer) && !(t && sameId(peer))) member.run(id, peer, Number.isFinite(m.priority) ? m.priority : 100);
    }
  }
  const same = (id) => (sameId(id) ? id : null);
  const pool = (r) => (r.target_pool_name !== undefined ? byName.get(r.target_pool_name) : oldPool(db, r.target_pool_id, same)) || null;
  const of = { same, peer: (name) => (name && Number(peerIdMap.get(name))) || null, pool };
  return {
    pool,
    poolId: (name) => byName.get(name) || null,
    route(r, row) {
      const { set, off } = solve(r, of);
      Object.assign(row, set);
      // without a target the web server would take the address of the entry itself
      if (off) { row.enabled = 0; row.target_pool_id = null; logger.warn({ entry: label(r) }, 'backup restore: target of an entry not found, it is switched off'); }
    },
  };
}

module.exports = { pools, names, validate, look, restore };
