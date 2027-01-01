'use strict';

// The times in which a device or an entry may be reached (access_rules) name it by its number. In a backup they are part of its row
// (`access_rules`; not in older ones). A restore gives new numbers, and whoever has rules today keeps them, for they may be stricter:
//   surely the same   the same key of a device; kind and domain of an entry, without a domain protocol and port
//   else              whoever it could be: the same name, name in the network, address in the VPN, description. To each of them, a
//                     device that is surely another one left out
//   nobody            the rule goes
// Without rules of today: those of the backup. Whoever has rules today and is not surely the same is named before the restore, unless
// everything in the file is surely somebody of today.
//
//   rulesOf(db, type, id)   → the rules for the row in a backup
//   look(data)              → { lost: [name], without: bool }; without: an older backup, with devices or entries that come back new
//   keep(db)                at the beginning of the restore, in its transaction → { row(type, id, fromFile), done() }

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

/** Rows of before → the rows they are afterwards. { to: Map(before → [after]), sure: Set(before), open: rows of afterwards that are not surely somebody of before } */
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
  const sure = new Set(to.keys());
  const open = after.filter((r) => !taken.has(r));
  for (const k of kind.could) pass(k, false);
  return { to, sure, open };
}

const COLUMNS = ['mode', 'schedule', 'valid_from', 'valid_until', 'label', 'enabled', 'created_at', 'updated_at'];
function rulesOf(db, type, id) { return db.prepare(`SELECT ${COLUMNS.join(', ')} FROM access_rules WHERE target_type = ? AND target_id = ? ORDER BY id`).all(type, id); }

const today = () => { const d = new Date(); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-'); };
function look(data) {
  const db = getDb();
  const lost = [];
  let without = false;
  for (const [name, kind] of Object.entries(KINDS)) {
    // one that is over does nothing any more
    const ids = new Set(db.prepare("SELECT DISTINCT target_id AS id FROM access_rules WHERE target_type = ? AND enabled = 1 AND (valid_until IS NULL OR valid_until = '' OR valid_until >= ?)").all(name, today()).map((r) => r.id));
    const before = db.prepare(`SELECT * FROM ${kind.table}`).all();
    const { sure, open } = places(kind, before, (Array.isArray((data || {})[kind.table]) ? data[kind.table] : []).filter((r) => r && typeof r === 'object'));
    if (open.length) lost.push(...before.filter((r) => ids.has(r.id) && !sure.has(r)).map(kind.label));
    if (open.some((r) => !Array.isArray(r.access_rules))) without = true;
  }
  return { lost: [...new Set(lost)], without };
}

function keep(db) {
  const rules = db.prepare('SELECT * FROM access_rules ORDER BY id').all();
  const before = Object.fromEntries(Object.entries(KINDS).map(([name, kind]) => [name, db.prepare(`SELECT * FROM ${kind.table}`).all()]));
  const fromFile = [];
  return {
    row(name, id, list) { if (Array.isArray(list)) for (const r of list) fromFile.push({ name, id: Number(id), rule: r }); },
    done() {
      const add = db.prepare(`INSERT INTO access_rules (target_type, target_id, ${COLUMNS.join(', ')}) VALUES (?, ?, ${COLUMNS.map(() => '?').join(', ')})`);
      const stamp = new Date().toISOString();
      const has = new Set();
      db.prepare('DELETE FROM access_rules').run();
      for (const [name, kind] of Object.entries(KINDS)) {
        const { to } = places(kind, before[name], db.prepare(`SELECT * FROM ${kind.table}`).all());
        for (const r of rules.filter((x) => x.target_type === name)) {
          const was = before[name].find((x) => x.id === r.target_id);
          for (const row of (was && to.get(was)) || []) { add.run(name, row.id, ...COLUMNS.map((c) => r[c])); has.add(`${name} ${row.id}`); }
        }
      }
      for (const { name, id, rule } of fromFile) {
        if (has.has(`${name} ${id}`)) continue;
        // a rule nobody can read would not close anything: then the whole restore stops
        if (!rule || !['allow', 'block'].includes(rule.mode) || typeof rule.schedule !== 'string') throw new Error(`Backup validation failed: a time rule of a ${name} is damaged`);
        add.run(name, id, rule.mode, rule.schedule, rule.valid_from || null, rule.valid_until || null, rule.label || null, rule.enabled ? 1 : 0, rule.created_at || stamp, rule.updated_at || stamp);
      }
    },
  };
}

module.exports = { look, keep, places, rulesOf, KINDS };
