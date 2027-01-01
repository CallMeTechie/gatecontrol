'use strict';

// The times in which a device or an entry may be reached (access_rules) name it by its number, and are in no backup. A restore
// gives new numbers. So the rules go along to whoever it is now:
//   surely the same   the same key of a device; kind and domain of an entry, without a domain protocol and port
//   else              whoever it could be: the same name, name in the network, address in the VPN, description. To each of them, a
//                     device that is surely another one left out
//   nobody            the rule goes; who had one is named before the restore, unless the file has nobody it could be
//
//   look(data)   → names of devices and entries whose rules find nobody
//   keep(db)     at the beginning of the restore, in its transaction → () => void, once everything is back

const { getDb } = require('../db/connection');

const lower = (x) => String(x || '').trim().toLowerCase();
const type = (r) => r.route_type || 'http';
const port = (r) => (type(r) === 'l4' && r.l4_listen_port ? `${lower(r.l4_protocol) || 'tcp'} ${r.l4_listen_port}` : null);
const KINDS = Object.freeze({
  peer: {
    table: 'peers',
    sure: (r) => r.public_key,
    // the best first: one row takes the rules of one device only
    could: [(r) => lower(r.name), (r) => lower(r.hostname), (r) => String(r.allowed_ips || '').split(',')[0].split('/')[0].trim()],
    label: (r) => r.name,
  },
  route: {
    table: 'routes',
    sure: (r) => (lower(r.domain) ? `${type(r)} ${lower(r.domain)}` : port(r)),
    could: [(r) => lower(r.domain), (r) => (type(r) === 'l4' ? r.l4_listen_port : null), (r) => lower(r.description)],
    label: (r) => r.domain || r.description || (r.l4_listen_port ? `:${r.l4_listen_port}` : `#${r.id}`),
  },
});

const group = (rows, keyOf) => { const m = new Map(); for (const r of rows) { const k = keyOf(r); if (k) m.set(String(k), [...(m.get(String(k)) || []), r]); } return m; };

/** Rows of before → the rows they are afterwards. { to: Map(before → [after]), open: rows of afterwards that are nobody of before } */
function places(kind, before, after) {
  const to = new Map();
  const taken = new Set();
  const pass = (keyOf, sure) => {
    const then = group(after.filter((r) => !taken.has(r)), keyOf);
    const now = group(before.filter((r) => !to.has(r)), keyOf);
    for (const [k, mine] of now) {
      const rows = then.get(k);
      // two of before that look alike: what opens for one would open for the other
      if (!rows || mine.length > 1 || (sure && rows.length > 1)) continue;
      to.set(mine[0], rows);
      for (const r of rows) taken.add(r);
    }
  };
  pass(kind.sure, true);
  for (const k of kind.could) pass(k, false);
  return { to, open: after.filter((r) => !taken.has(r)) };
}

function look(data) {
  const db = getDb();
  const out = [];
  for (const [name, kind] of Object.entries(KINDS)) {
    const ids = new Set(db.prepare('SELECT DISTINCT target_id AS id FROM access_rules WHERE target_type = ? AND enabled = 1').all(name).map((r) => r.id));
    if (!ids.size) continue;
    const before = db.prepare(`SELECT * FROM ${kind.table}`).all();
    const { to, open } = places(kind, before, (Array.isArray((data || {})[kind.table]) ? data[kind.table] : []).filter((r) => r && typeof r === 'object'));
    if (open.length) out.push(...before.filter((r) => ids.has(r.id) && !to.has(r)).map(kind.label));
  }
  return [...new Set(out)];
}

function keep(db) {
  const rules = db.prepare('SELECT * FROM access_rules ORDER BY id').all();
  const before = Object.fromEntries(Object.entries(KINDS).map(([name, kind]) => [name, db.prepare(`SELECT * FROM ${kind.table}`).all()]));
  return () => {
    if (!rules.length) return;
    const now = Object.fromEntries(Object.entries(KINDS).map(([name, kind]) => [name, places(kind, before[name], db.prepare(`SELECT * FROM ${kind.table}`).all()).to]));
    const cols = Object.keys(rules[0]).filter((c) => c !== 'id');
    const add = db.prepare(`INSERT INTO access_rules (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
    db.prepare('DELETE FROM access_rules').run();
    for (const r of rules) {
      const was = (before[r.target_type] || []).find((x) => x.id === r.target_id);
      for (const row of (was && now[r.target_type].get(was)) || []) add.run(...cols.map((c) => (c === 'target_id' ? row.id : r[c])));
    }
  };
}

module.exports = { look, keep, places, KINDS };
