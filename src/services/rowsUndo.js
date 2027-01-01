'use strict';

// Takes back what one change wrote in the database when the web server refuses it (routesSync.js withCaddySync), and only
// that: a column or a row somebody else has written since then stays as they left it.
//
// Looked at are the rows of the change (web addresses, hosts, domains) and everything that hangs on a web address or a host.
// That comes from the schema (PRAGMA foreign_key_list, over several steps), so a new table takes part by itself. What is
// deleted with a web address without a foreign key is listed here; tests/rows_undo.test.js goes red when one is missing.

const logger = require('../utils/logger');

const ROOTS = { routes: 'routes', hosts: 'service_bundles', domains: 'domains' };
const PARENTS = ['domains', 'service_bundles', 'routes']; // in this order
const grants = () => require('./deviceGrants');
/** Without a foreign key: table → the rows of these web addresses. */
const LOOSE = Object.freeze({ access_rules: { column: 'target_id', where: "target_type = 'route'" } });

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;
const same = (a, b) => (Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b) : a === b);

// every table is asked for its foreign keys: once per schema, not at every change
const known = new WeakMap(); // database → { version, links }
/** → [{ table, parent, from, to }], parents before their children. A table can hang on several. */
function linksOf(db) {
  const version = db.pragma('schema_version', { simple: true });
  const has = known.get(db);
  if (has && has.version === version) return has.links;
  const links = readLinks(db);
  known.set(db, { version, links });
  return links;
}
function readLinks(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => t.name);
  const all = tables.flatMap((table) => db.pragma(`foreign_key_list(${q(table)})`).map((f) => ({ table, parent: f.table, from: f.from, to: f.to || 'id' })));
  const out = [];
  const reached = new Set(['routes', 'service_bundles']);
  for (let more = true; more;) {
    more = false;
    for (const l of all) {
      // the addresses of a host are named by the change itself: not everything of a host is part of every change
      if (!reached.has(l.parent) || out.includes(l) || l.parent === l.table || Object.values(ROOTS).includes(l.table)) continue;
      out.push(l);
      reached.add(l.table);
      more = true;
    }
  }
  return out;
}

/** What makes a row this row: its primary key, else its rowid. */
function keyOf(db, table) {
  const pk = db.pragma(`table_info(${q(table)})`).filter((c) => c.pk).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  return pk.length ? pk : ['rowid'];
}

/**
 * Right before the first write: → { written, back }.
 *   what     { routes, hosts, domains }: the numbers of the rows that are changed or deleted
 *            rows: { table: [column, values] }: others, which nothing hangs on
 *   written(made)  right after the last write, before anything is waited for; made: the same for rows that are new
 *   back()   takes it back, all of it or nothing
 */
function begin(db, what = {}) {
  const links = linksOf(db);
  const others = Object.entries(what.rows || {});
  const since = grants().mark();
  const order = [...new Set([...PARENTS, ...links.map((l) => l.table), ...Object.keys(LOOSE), ...others.map(([t]) => t)])];
  const keys = new Map(order.map((t) => [t, keyOf(db, t)]));
  const select = (t) => (keys.get(t)[0] === 'rowid' ? `SELECT rowid AS rowid, * FROM ${q(t)}` : `SELECT * FROM ${q(t)}`);
  const nameOf = (t, row) => JSON.stringify(keys.get(t).map((k) => row[k]));
  const byKey = (t, row) => db.prepare(`${select(t)} WHERE ${keys.get(t).map((k) => `${q(k)} IS ?`).join(' AND ')}`).get(...keys.get(t).map((k) => row[k]));
  const by = (t, column, values, where = '1') => {
    const list = [...new Set(values)].filter((v) => v !== null && v !== undefined);
    const out = [];
    for (let i = 0; i < list.length; i += 500) { const part = list.slice(i, i + 500); out.push(...db.prepare(`${select(t)} WHERE ${where} AND ${q(column)} IN (${part.map(() => '?').join(',')})`).all(...part)); }
    return out;
  };
  const look = (roots, old = null) => {
    const found = new Map(order.map((t) => [t, new Map()]));
    const add = (t, rows) => { for (const r of rows) found.get(t).set(nameOf(t, r), r); };
    for (const [k, t] of Object.entries(ROOTS)) add(t, by(t, 'id', roots[k] || []));
    for (const l of links) add(l.table, by(l.table, l.from, [...found.get(l.parent).values()].map((r) => r[l.to])));
    for (const [t, [column, values]] of others) add(t, by(t, column, values));
    for (const [t, x] of Object.entries(LOOSE)) add(t, by(t, x.column, roots.routes || [], x.where));
    // what was there before may hang on nothing now
    if (old) for (const [t, rows] of old) for (const [name, r] of rows) if (!found.get(t).has(name)) { const now = byKey(t, r); if (now) found.get(t).set(name, now); }
    return found;
  };

  const roots = Object.fromEntries(Object.keys(ROOTS).map((k) => [k, (what[k] || []).map(Number)]));
  const before = look(roots);
  let after = null;
  // the hosts of the addresses, in case one goes meanwhile: its last other address may be deleted at the same time
  const homes = by('service_bundles', 'id', [...before.get('routes').values()].map((r) => r.bundle_id));

  function insert(t, row) {
    const cols = Object.keys(row);
    db.prepare(`INSERT INTO ${q(t)} (${cols.map(q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
  }
  /** Its host comes back before the address, without its domain when that is gone. */
  function home(route) {
    const host = homes.find((h) => h.id === route.bundle_id);
    if (!host || byKey('service_bundles', host)) return;
    const zone = host.domain_id !== null && db.prepare('SELECT 1 FROM domains WHERE id = ?').get(host.domain_id);
    insert('service_bundles', zone ? host : { ...host, domain_id: null });
  }

  function put(t, row, changed) {
    const cols = Object.keys(changed);
    db.prepare(`UPDATE ${q(t)} SET ${cols.map((c) => `${q(c)} = ?`).join(', ')} WHERE ${keys.get(t).map((k) => `${q(k)} IS ?`).join(' AND ')}`).run(...cols.map((c) => changed[c]), ...keys.get(t).map((k) => row[k]));
  }
  return {
    written(made = {}) {
      after = look(Object.fromEntries(Object.keys(ROOTS).map((k) => [k, [...roots[k], ...(made[k] || []).map(Number)]])), before);
    },
    back() {
      if (!after) throw new Error('rowsUndo: written() was not called');
      db.transaction(() => {
        // new rows go, children first
        for (const t of [...order].reverse()) {
          for (const [name, r] of after.get(t)) {
            if (before.get(t).has(name)) continue;
            const now = byKey(t, r);
            if (now && (Object.values(ROOTS).includes(t) || Object.keys(r).every((c) => same(now[c], r[c])))) db.prepare(`DELETE FROM ${q(t)} WHERE ${keys.get(t).map((k) => `${q(k)} IS ?`).join(' AND ')}`).run(...keys.get(t).map((k) => r[k]));
          }
        }
        for (const t of order) {
          for (const [name, was] of before.get(t)) {
            const did = after.get(t).get(name);
            const now = byKey(t, was);
            if (!did) {
              if (now) continue; // somebody made it anew
              if (t === 'routes') home(was);
              try { insert(t, was); } catch (e) {
                // what it hangs on is gone meanwhile (a deleted device); the address itself has to come back
                if (Object.values(ROOTS).includes(t)) throw e;
                logger.warn({ err: e.message, table: t }, 'a row of a refused change cannot be put back');
              }
              continue;
            }
            if (!now) continue;
            const mine = Object.keys(was).filter((c) => !same(was[c], did[c]) && same(now[c], did[c]));
            if (!mine.length) continue;
            put(t, was, Object.fromEntries(mine.map((c) => [c, was[c]])));
            // a trigger of the table may have answered with a column of its own
            const again = byKey(t, was) || {};
            const left = mine.filter((c) => !same(again[c], was[c]));
            if (left.length) put(t, was, Object.fromEntries(left.map((c) => [c, was[c]])));
          }
        }
        // a device that went to somebody else meanwhile does not get back what it lost with that
        grants().again(since, [...before.get('routes').values()].map((r) => r.id));
      })();
    },
  };
}

module.exports = { begin, linksOf };
