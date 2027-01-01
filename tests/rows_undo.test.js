'use strict';

// What a change wrote is taken back when the web server refuses it (services/rowsUndo.js): everything that hangs on a web
// address, whatever table comes later, and nothing that somebody else has written since.

const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown } = require('./helpers/setup');

let db, undo, routes, caddy, sync, peer, peer2;
let refuses = false;
const real = {};
const q = (n) => `"${n}"`;
const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => t.name)
  .filter((t) => t !== 'mcp_freed_names'); // a memory of names that were free again, also for a moment: Claude Code asks then
const LOGS = ['activity_log', 'settings', 'tls_status']; // notes about what happened
const all = () => Object.fromEntries(tables().filter((t) => !LOGS.includes(t)).map((t) => [t, db.prepare(`SELECT * FROM ${q(t)}`).all().map((r) => JSON.stringify(r)).sort()]).filter(([, r]) => r.length));
const row = (id) => db.prepare('SELECT * FROM routes WHERE id = ?').get(id);
const listed = (id) => db.prepare('SELECT peer_id FROM route_peer_acl WHERE route_id = ? ORDER BY peer_id').all(id).map((x) => x.peer_id);
let n = 0;
const made = (x = {}) => routes.create({ domain: `u${++n}.example.com`, target_kind: 'peer', peer_id: peer, target_port: 5000, external_enabled: true, ...x });
const refused = async (fn) => { refuses = true; try { await assert.rejects(fn, /refused/); } finally { refuses = false; } };

/** One row in every table that names the address, with a foreign key or without, whatever it is, parents first. → the tables */
function fill(id) {
  const got = new Map([['routes', row(id)]]);
  const loose = tables().flatMap((t) => db.pragma(`table_info(${q(t)})`).filter((c) => /(?:^|_)route_id$/.test(c.name)).map((c) => ({ table: t, parent: 'routes', from: c.name, to: 'id' })));
  for (const l of [...undo.linksOf(db), ...loose].reverse()) if (l.table !== 'routes') db.prepare(`DELETE FROM ${q(l.table)}`).run();
  for (const l of [...undo.linksOf(db), ...loose]) {
    if (l.parent === 'service_bundles' || !got.has(l.parent) || got.has(l.table)) continue;
    const fks = db.pragma(`foreign_key_list(${q(l.table)})`);
    const sql = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(l.table).sql;
    const v = {};
    for (const c of db.pragma(`table_info(${q(l.table)})`)) {
      const fk = fks.find((f) => f.from === c.name);
      const one = new RegExp(`\\b${c.name}\\b\\s*(?:=\\s*|IN\\s*\\(\\s*)('?[^',)]+'?)`, 'i').exec(sql);
      if (c.name === l.from) v[c.name] = got.get(l.parent)[l.to];
      else if (fk) { const p = got.get(fk.table) || db.prepare(`SELECT * FROM ${q(fk.table)} LIMIT 1`).get(); if (p) v[c.name] = p[fk.to || 'id']; } else if (one) v[c.name] = one[1].replace(/'/g, '');
      else if (!(c.pk && /INT/i.test(c.type))) v[c.name] = /INT|REAL|NUM/i.test(c.type) ? 1 : `x${id}`;
    }
    db.prepare(`INSERT INTO ${q(l.table)} (${Object.keys(v).map(q).join(', ')}) VALUES (${Object.keys(v).map(() => '?').join(', ')})`).run(...Object.values(v));
    got.set(l.table, db.prepare(`SELECT * FROM ${q(l.table)} WHERE ${q(l.from)} IS ? LIMIT 1`).get(got.get(l.parent)[l.to]));
  }
  require('../src/services/accessRules').createRule({ target_type: 'route', target_id: id, mode: 'allow', schedule: 'Mo-Fr 08:00-18:00' });
  got.delete('routes');
  return [...got.keys()];
}

before(async () => {
  await setup();
  db = require('../src/db/connection').getDb();
  undo = require('../src/services/rowsUndo');
  caddy = require('../src/services/caddyConfig');
  sync = require('../src/services/caddySync');
  real.sync = caddy.syncToCaddy;
  caddy.syncToCaddy = async () => { if (refuses) throw new Error('refused'); return true; };
  routes = require('../src/services/routes');
  db.prepare("INSERT INTO domains (domain, status) VALUES ('example.com', 'verified')").run();
  const peers = require('../src/services/peers');
  require('../src/services/groups').create({ name: 'Team', kind: 'team' });
  [peer, peer2] = [(await peers.create({ name: 'nas' })).id, (await peers.create({ name: 'pc' })).id];
});
beforeEach(() => { sync._resetForTest({ firstMs: 60000, maxMs: 60000 }); });
after(() => { caddy.syncToCaddy = real.sync; sync._resetForTest(); teardown(); });

describe('begin, written, back', () => {
  it('a deleted address comes back with everything that hung on it, row by row', async () => {
    const { id } = await made({ acl_enabled: true, acl_peers: [peer, peer2] });
    db.prepare('DELETE FROM route_peer_acl WHERE route_id = ?').run(id);
    const filled = fill(id);
    for (const t of ['route_auth', 'route_peer_acl', 'route_auth_sessions', 'route_auth_share_links']) assert.ok(filled.includes(t), `${t}: ${filled}`);
    const was = all();
    const u = undo.begin(db, { routes: [id] });
    db.transaction(() => { db.prepare('DELETE FROM routes WHERE id = ?').run(id); require('../src/services/accessRules').deleteForTarget('route', id); })();
    u.written();
    assert.equal(row(id), undefined);
    u.back();
    assert.deepEqual(all(), was);
  });

  it('what somebody else wrote since stays, column by column and row by row', async () => {
    const { id } = await made({ acl_enabled: true, acl_peers: [peer] });
    const u = undo.begin(db, { routes: [id] });
    db.prepare("UPDATE routes SET description = 'mine', target_port = 1 WHERE id = ?").run(id);
    db.prepare('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)').run(id, peer2);
    u.written();
    db.prepare('UPDATE routes SET external_enabled = 0, target_port = 2 WHERE id = ?').run(id);
    db.prepare("INSERT INTO route_auth (route_id, auth_type) VALUES (?, 'email_code')").run(id);
    u.back();
    const r = row(id);
    assert.deepEqual([r.description, r.target_port, r.external_enabled, listed(id)], [null, 2, 0, [peer]]);
    assert.ok(db.prepare('SELECT 1 FROM route_auth WHERE route_id = ?').get(id));
  });

  it('switched off by the licence: the mark comes back as well', async () => {
    const { id } = await made();
    db.prepare('UPDATE routes SET enabled = 0, license_disabled = 1 WHERE id = ?').run(id);
    const u = undo.begin(db, { routes: [id] });
    db.prepare('UPDATE routes SET enabled = 1 WHERE id = ?').run(id);
    u.written();
    assert.equal(row(id).license_disabled, 0);
    u.back();
    assert.deepEqual([row(id).enabled, row(id).license_disabled], [0, 1]);
  });
});

describe('a refused deletion', () => {
  for (const [name, del] of [['one address', (id) => routes.remove(id)], ['several at once', (id) => routes.batch('delete', [id])], ['a host', (id) => require('../src/services/hosts').remove(row(id).bundle_id)]]) {
    it(`${name}: everything is there again, in every table that names it`, async () => {
      const { id } = await made();
      const filled = fill(id);
      assert.ok(filled.length > 10, String(filled));
      const was = all();
      await refused(() => del(id));
      assert.deepEqual(all(), was);
      await del(id);
      assert.equal(row(id), undefined);
    });
  }
});

describe('a refused change of a host or a domain', () => {
  it('leaves everything as it was', async () => {
    const hosts = require('../src/services/hosts');
    const zones = require('../src/services/domainZones');
    const zone = db.prepare("SELECT id FROM domains WHERE domain = 'example.com'").get().id;
    const { id } = await made();
    const host = row(id).bundle_id;
    fill(id);
    const was = all();
    await refused(() => hosts.update(host, { subdomain: 'neu' }));
    await refused(() => zones.updateDefaults(zone, { tls_min_version: '1.3' }));
    await refused(() => routes.bulkUpdate({ ids: [id], set: { external_enabled: false } }));
    await refused(() => zones.updateDefaults(zone, { hsts_default: { enabled: true, max_age: 31536000 }, apply_hsts_to_existing: true }));
    assert.deepEqual(all(), was);
  });
});

describe('something else happens while the web server is asked', () => {
  /** fn runs, the web server waits; between() happens; then it says no. */
  const during = async (fn, between, { first = null } = {}) => {
    const was = caddy.syncToCaddy;
    let n2 = 0;
    const gates = [];
    caddy.syncToCaddy = () => { const k = n2++; return new Promise((ok, no) => { gates.push(() => (first !== null && k === 0 ? ok(true) : no(new Error('refused')))); }); };
    try {
      const p = fn().then(() => null, (e) => e.message);
      await new Promise((r) => { setTimeout(r, 30); });
      const b = between();
      for (let i = 0; i < 20; i++) { await new Promise((r) => { setTimeout(r, 5); }); while (gates.length) gates.shift()(); }
      return [await p, await b];
    } finally { caddy.syncToCaddy = was; }
  };

  it('a device of the list goes to another person: it is not in the list of the address that comes back', async () => {
    const grants = require('../src/services/deviceGrants');
    const person = (name) => Number(db.prepare("INSERT INTO users (username, password_hash, role, enabled) VALUES (?, 'x', 'user', 1)").run(name).lastInsertRowid);
    const [a, b] = [person('a1'), person('b1')];
    const dev = (await require('../src/services/peers').create({ name: 'handy', userId: a })).id;
    const ip = db.prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(dev).allowed_ips.split('/')[0];
    grants.assign([dev], a);
    const { id } = await made({ acl_enabled: true, acl_peers: [dev, peer], ip_filter_enabled: true, ip_filter_mode: 'whitelist', ip_filter_rules: [{ type: 'ip', value: ip }, { type: 'ip', value: '203.0.113.5' }] });
    const [said] = await during(() => routes.remove(id), () => grants.assign([dev], b));
    assert.equal(said, 'refused');
    assert.deepEqual([listed(id), JSON.parse(row(id).ip_filter_rules).map((x) => x.value)], [[peer], ['203.0.113.5']]);
  });

  it('a change of a device that was not finished itself takes nothing from the list', async () => {
    const grants = require('../src/services/deviceGrants');
    const { id } = await made({ acl_enabled: true, acl_peers: [peer, peer2] });
    await during(() => routes.remove(id), async () => { assert.throws(() => db.transaction(() => { grants.drop([peer2]); throw new Error('no'); })(), /no/); });
    assert.deepEqual(listed(id), [peer, peer2]);
  });

  it('the other address of the host is deleted as well: the host comes back with the one that stays', async () => {
    const hosts = require('../src/services/hosts');
    const { id } = await made();
    const host = row(id).bundle_id;
    const other = (await hosts.addEntry(host, { type: 'tcp', target_port: 22, listen_port: '7022', tls_mode: 'none' })).id || db.prepare('SELECT id FROM routes WHERE bundle_id = ? AND id <> ?').get(host, id).id;
    const said = await during(() => routes.remove(id).then(() => 'ok'), () => routes.remove(other).then(() => 'ok', (e) => e.message), { first: true });
    assert.deepEqual([said, row(id), row(other).bundle_id], [[null, 'refused'], undefined, host]);
    assert.ok(db.prepare('SELECT 1 FROM service_bundles WHERE id = ?').get(host));
  });

  it('a ban and the addresses of your own: what somebody else changed meanwhile stays', async () => {
    const bans = require('../src/services/wafBans');
    const why = (ip) => (db.prepare('SELECT reason FROM waf_bans WHERE ip = ?').get(ip) || {}).reason;
    let [said] = await during(() => bans.addBan({ ip: '203.0.113.9' }), async () => { db.prepare("INSERT OR REPLACE INTO waf_bans (ip, reason, hits, banned_at, expires_at, manual) VALUES ('203.0.113.9', 'auto', 9, '2027-01-01', '2099-01-01', 0)").run(); });
    assert.deepEqual([said, why('203.0.113.9')], ['refused', 'auto']);
    await bans.updateSettings({ trusted_ips: ['198.51.100.1'], trusted_bypass: true });
    const settings = require('../src/services/settings');
    [said] = await during(() => bans.updateSettings({ trusted_ips: ['198.51.100.2'] }), async () => { settings.set('waf.trusted_bypass', 'false'); });
    assert.deepEqual([said, bans.getSettings().trusted_ips, bans.getSettings().trusted_bypass], ['refused', ['198.51.100.1'], false]);
  });
});

it('the start finds an address whose host is gone, and gives it one', async () => {
  const { id } = await made();
  db.prepare('UPDATE routes SET bundle_id = 99999 WHERE id = ?').run(id);
  require('../src/services/domainZones').reconcile();
  assert.ok(db.prepare('SELECT 1 FROM service_bundles WHERE id = ?').get(row(id).bundle_id));
});

describe('changes of one address', () => {
  it('run one after the other, others do not wait, and what one calls itself does not wait for it', async () => {
    const { inTurn } = require('../src/services/inTurn');
    const log = [];
    let open;
    const gate = new Promise((r) => { open = r; });
    const change = inTurn((id) => [id], async (id, name, wait) => { log.push(`${name}>`); if (wait) await wait; log.push(`<${name}`); return name; });
    const outer = inTurn((id) => [id], (id) => change(id, 'inner'));
    const a = change(1, 'a', gate);
    const b = change('1', 'b');
    assert.equal(await change(2, 'c'), 'c');
    assert.deepEqual(log, ['a>', 'c>', '<c']);
    open();
    await Promise.all([a, b]);
    assert.deepEqual(log.slice(3), ['<a', 'b>', '<b']);
    assert.equal(await outer(1), 'inner');
    const bad = inTurn((id) => [id], async () => { throw new Error('no'); });
    await assert.rejects(bad(1), /no/);
    assert.equal(await change(1, 'after'), 'after');
  });
});
