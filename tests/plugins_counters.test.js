'use strict';

// Numbers after a backup was put in (src/services/plugins/counters.js, restoreCounters.js): whatever an app, a widget or another plugin
// still knows never means another entry.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { helloPackage } = require('./helpers/plugins');
const { setup, teardown, getCsrf } = require('./helpers/setup');

const API = '/api/v1/plugins';
const KEY = 'plugins.counters.hello';
let app, agent, csrf, runtime, plugins, backup, storage, constants, settings, db;

const LOCKS = `CREATE TABLE locks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
CREATE TABLE unused (id INTEGER PRIMARY KEY AUTOINCREMENT, x TEXT);
CREATE TABLE own (id INTEGER PRIMARY KEY, x TEXT);
INSERT INTO own (id, x) VALUES (7, 'a');
CREATE TABLE feed (id INTEGER PRIMARY KEY AUTOINCREMENT, x TEXT);
CREATE TABLE feed_gaps (lo INTEGER NOT NULL, hi INTEGER NOT NULL);`;
// a plugin with locks and a button for each, as the cameras and door plugin has them
const SERVER = `'use strict';
module.exports = {
  async request(req, gc) {
    const b = req.body || {};
    if (req.path === '/add') return { status: 200, json: { id: Number((await gc.db.run('INSERT INTO ' + (b.table || 'locks') + ' (' + (b.table ? 'x' : 'name') + ') VALUES (?)', [b.name])).lastInsertRowid) } };
    return { status: 404, json: {} };
  },
  async quickActions(p, gc) { return (await gc.db.query('SELECT id, name FROM locks')).rows.map((l) => ({ id: 'lock:' + l.id, title: l.name })); },
  async runQuickAction(p, gc) {
    const l = (await gc.db.get('SELECT name FROM locks WHERE id = ?', [Number(String(p.id).slice(5))])).row;
    return l ? { ok: true, message: 'open: ' + l.name } : { ok: false, message: 'gone' };
  },
};`;
const pack = () => helloPackage({ extra: [['migrations/002_locks.sql', Buffer.from(LOCKS)], ['server/index.js', Buffer.from(SERVER)]] });

const add = async (name, table) => (await agent.post(`${API}/hello/api/add`).set('X-CSRF-Token', csrf).send({ name, ...(table ? { table } : {}) }).expect(200)).body.id;
const press = async (id) => (await runtime.get('hello').call('runQuickAction', { id: `lock:${id}`, user: { id: 1 }, lang: 'de', via: 'app' })).message;
const clock = () => Math.floor((Date.now() - Date.UTC(2020, 0, 1)) / 1000);
const high = (n) => assert.ok(n > clock() - 120 && n <= clock() + 120, String(n));
async function install() {
  const r = await agent.post(API + '/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(pack()).expect(200);
  assert.equal(r.body.canInstall, true, JSON.stringify(r.body.checks));
  await agent.post(API + '/install').set('X-CSRF-Token', csrf).send({ token: r.body.token, accept: true }).expect(200);
  assert.equal(await runtime.waitRunning('hello'), true);
}
async function relogin() {
  agent = require('supertest').agent(app);
  const c = (await agent.get('/login').expect(200)).text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
  await agent.post('/login').type('form').send({ username: 'admin', password: 'TestPass123!', _csrf: c }).expect(302);
  csrf = (await agent.get('/dashboard').expect(200)).text.match(/csrfToken:\s*'([^']+)'/)[1];
}
const copy = async () => JSON.parse(JSON.stringify(await backup.createBackup()));
const start = async () => { await plugins.reconcile(); assert.equal(await runtime.waitRunning('hello'), true); };
const stop = async () => { await runtime.ensureStopped('hello'); await storage.close('hello'); };
const restore = async (b) => { await backup.restoreBackup(b); await relogin(); await start(); };
const file = () => path.join(constants.dbDir('hello'), 'plugin.db');
/** As an installation from before: low numbers, nothing noted. */
async function asBefore() {
  await stop();
  const d = new Database(file());
  d.exec('DELETE FROM locks; DELETE FROM greetings; DELETE FROM sqlite_sequence; DROP TABLE _gc_state; DELETE FROM feed; DELETE FROM feed_gaps');
  d.close();
  db.prepare('DELETE FROM settings WHERE key = ?').run(KEY);
  await start();
}

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  runtime = require('../src/services/plugins/runtime');
  plugins = require('../src/services/plugins');
  storage = require('../src/services/plugins/storage');
  constants = require('../src/services/plugins/constants');
  settings = require('../src/services/settings');
  backup = require('../src/services/backup');
  db = require('../src/db/connection').getDb();
  require('../src/services/peers').rewriteWgConfig = async () => {};
  require('../src/services/routes').syncToCaddy = async () => {};
});
after(async () => { await plugins.stop(); teardown(); });

describe('the counters of a plugin', () => {
  it('a new database begins high, before its first start and only then', async () => {
    await install();
    const a = await add('A');
    high(a);
    await stop();
    await start();
    assert.equal(await add('B'), a + 1);
  });

  it('an installation from before keeps counting as it did', async () => {
    await asBefore();
    assert.deepEqual([await add('Haustür'), await add('Garage')], [1, 2]);
    await stop();
    await start();
    assert.equal(await add('Keller'), 3);
  });

  it('after an older backup the button of a lock that is not in it opens no other one', async () => {
    await asBefore();
    const door = await add('Haustür');
    const old = await copy();
    const shed = await add('Schuppen');
    assert.equal(await press(shed), 'open: Schuppen');
    await restore(old);
    const next = await add('Gartentor');
    high(next);
    assert.deepEqual([await press(shed), await press(door), await press(next)], ['gone', 'open: Haustür', 'open: Gartentor']);
    // also in a table nobody had used; one whose numbers the plugin gives itself is left alone
    high(await add('x', 'unused'));
    assert.equal(await add('x', 'own'), 8);
    // back and forth: never lower
    const later = await copy();
    await restore(old);
    await restore(later);
    assert.ok(await add('Tor 2') > next);
  });

  it('a list devices follow: what was skipped is noted; without a place for that the worker leaves it as it is', async () => {
    await asBefore();
    for (const x of ['a', 'b', 'c']) await add(x, 'feed');
    const old = await copy();
    await add('d', 'feed');
    await restore(old);
    const next = await add('e', 'feed');
    const gaps = async () => (await storage.forPlugin('hello').call('query', { sql: 'SELECT lo, hi FROM feed_gaps', mode: 'all' })).rows;
    assert.deepEqual(await gaps(), [{ lo: 3, hi: next - 1 }]);
    const again = (follow) => storage.forPlugin('hello').call('counters', { due: true, runs: 0, floor: next + 1000, follow });
    await storage.forPlugin('hello').call('exec', { sql: 'ALTER TABLE feed_gaps RENAME TO off' });
    await again(['feed']);
    assert.equal(await add('f', 'feed'), next + 1, 'as it was');
    assert.ok(await add('Schloss') > next, 'the others go on above');
    await again([]);
    assert.equal(await add('g', 'feed'), next + 1001);
    await storage.forPlugin('hello').call('exec', { sql: 'ALTER TABLE off RENAME TO feed_gaps' });
  });

  it('removed with its data and installed again: another number', async () => {
    await asBefore();
    const a = await add('Haustür');
    await agent.post(`${API}/hello/uninstall`).set('X-CSRF-Token', csrf).send({ mode: 'wipe', confirm: 'Hallo Welt' }).expect(200);
    assert.equal(settings.get(KEY), null);
    await install();
    high(await add('Garage'));
    assert.equal(await press(a), 'gone');
  });

  it('an older file somebody copied back is known by its starts', async () => {
    await asBefore();
    await add('Haustür');
    await stop();
    fs.copyFileSync(file(), `${file()}.kept`);
    await start();
    assert.equal(await add('Garage'), 2);
    await stop();
    fs.renameSync(`${file()}.kept`, file());
    await start();
    high(await add('Schuppen'));
  });

  it('not possible: the plugin does not start, its log says so, and the next start does it', async () => {
    await asBefore();
    const old = await copy();
    const real = storage.forPlugin;
    storage.forPlugin = (id) => { const s = real(id); return { call: (op, ...x) => (op === 'counters' ? Promise.reject(new Error('disk')) : s.call(op, ...x)) }; };
    try {
      await backup.restoreBackup(old);
      assert.notEqual(runtime.info('hello').state, 'running');
      assert.match(db.prepare("SELECT message FROM plugin_logs WHERE plugin_id = 'hello' AND level = 'error' ORDER BY id DESC LIMIT 1").get().message, /not started: .*disk/);
      assert.equal(JSON.parse(settings.get(KEY)).due, true);
    } finally { storage.forPlugin = real; }
    await relogin();
    await start();
    high(await add('Haustür'));
    assert.equal(JSON.parse(settings.get(KEY)).due, false);
  });

  it('never started since the update, the backup is put in first: as well', async () => {
    await asBefore();
    await add('Garage');
    const old = await copy();
    const lost = await add('Haustür');
    await stop();
    const d = new Database(file());
    d.exec('DROP TABLE _gc_state');
    d.close();
    db.prepare('DELETE FROM settings WHERE key = ?').run(KEY);
    await restore(old);
    high(await add('Keller'));
    assert.equal(await press(lost), 'gone');
  });

  it('tables that come, or are built anew, with a later update of the plugin go on there as well', async () => {
    await asBefore();
    const db2 = (op, x) => storage.forPlugin('hello').call(op, x);
    const migrate = (version, sql) => db2('migrate', { list: [{ version, name: 'x', sql }] });
    const again = (t) => `CREATE TABLE anew (id INTEGER PRIMARY KEY AUTOINCREMENT, x TEXT); INSERT INTO anew (id, x) SELECT id, x FROM ${t}; DROP TABLE ${t}; ALTER TABLE anew RENAME TO ${t};`;
    await migrate(70, 'CREATE TABLE early (id INTEGER PRIMARY KEY AUTOINCREMENT, x TEXT)');
    assert.equal(await add('a', 'early'), 1, 'no restore, nothing raised');
    await restore(await copy());
    await migrate(71, 'CREATE TABLE later (id INTEGER PRIMARY KEY AUTOINCREMENT, x TEXT)');
    high(await add('a', 'later'));
    let last = 0;
    for (const x of ['a', 'b', 'c']) last = await add(x, 'early');
    await db2('exec', { sql: `DELETE FROM early WHERE id = ${last}` });
    await migrate(72, again('early'));
    assert.equal(await add('d', 'early'), last + 1, 'not the number of the one that was removed');
  });

  it('a new file whose tables come only after its second start', async () => {
    const counters = require('../src/services/plugins/counters');
    await stop();
    db.prepare('DELETE FROM settings WHERE key = ?').run(KEY);
    const dir = constants.dbDir('hello');
    fs.renameSync(dir, `${dir}.off`);
    try {
      const call = (op, x) => storage.forPlugin('hello').call(op, x);
      await call('migrations', {});
      await counters.ready('hello');
      await counters.ready('hello');
      await call('migrate', { list: [{ version: 1, name: 'y', sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, x TEXT)' }] });
      await counters.ready('hello');
      await call('exec', { sql: "INSERT INTO t (x) VALUES ('a')" });
      high((await call('query', { sql: 'SELECT id FROM t', mode: 'all' })).rows[0].id);
    } finally {
      await storage.close('hello');
      fs.rmSync(dir, { recursive: true, force: true });
      fs.renameSync(`${dir}.off`, dir);
    }
    await start();
  });

  it('stopped while its counters are looked at: it stays off; not possible once: again by itself', async () => {
    const plugin = require('../src/services/plugins/registry').get('hello');
    const real = storage.forPlugin;
    const inCounters = (fn) => { storage.forPlugin = (id) => { const s = real(id); return { call: (op, ...x) => (op === 'counters' ? fn(() => s.call(op, ...x)) : s.call(op, ...x)) }; }; };
    try {
      await stop();
      let go;
      const wait = new Promise((ok) => { go = ok; });
      inCounters(async (then) => { await wait; return then(); });
      const starting = runtime.ensureRunning(plugin);
      await new Promise((ok) => setImmediate(ok));
      await runtime.ensureStopped('hello');
      go();
      assert.equal((await starting).child, null);
      assert.equal(runtime.get('hello'), null);

      let n = 0;
      inCounters((then) => (n++ === 0 ? Promise.reject(new Error('disk')) : then()));
      runtime._setCountersRetryForTest(50);
      await assert.rejects(runtime.ensureRunning(plugin), /disk/);
      assert.equal(await runtime.waitRunning('hello'), true);
      // stopped meanwhile: not again
      await stop();
      n = 0;
      await assert.rejects(runtime.ensureRunning(plugin), /disk/);
      await runtime.ensureStopped('hello');
      await new Promise((ok) => setTimeout(ok, 200));
      assert.deepEqual([n, runtime.get('hello')], [1, null]);
    } finally { storage.forPlugin = real; runtime._setCountersRetryForTest(null); }
    await start();
  });

  it('what is noted of the databases here is in no backup, and no backup changes it', async () => {
    const mine = JSON.stringify({ runs: 4, due: true });
    settings.set('plugins.counters.other', mine);
    const b = await copy();
    assert.deepEqual(b.data.settings.filter((s) => s.key.startsWith('plugins.counters.')), []);
    b.data.settings.push({ key: 'plugins.counters.other', value: '{"runs":99,"due":false}' }, { key: 'plugins.counters.third', value: '{"runs":99,"due":false}' });
    await restore(b);
    assert.equal(settings.get('plugins.counters.other'), mine);
    assert.equal(settings.get('plugins.counters.third', null), null);
    assert.equal(JSON.parse(settings.get(KEY)).due, false, 'raised');
  });
});

describe('the counters of GateControl', () => {
  it('an app that knows the last notification of another server gets the next one', async () => {
    const store = require('../src/services/notify/store');
    const token = Number(db.prepare("INSERT INTO api_tokens (name, token_hash, scopes) VALUES ('app', 'h1', '[]')").run().lastInsertRowid);
    const send = () => {
      const n = Number(db.prepare("INSERT INTO notifications (event_id, source, priority, title, body, created_at) VALUES ('x', 'system', 'normal', 't', 'b', ?)").run(new Date().toISOString()).lastInsertRowid);
      return Number(db.prepare('INSERT INTO notification_deliveries (notification_id, token_id) VALUES (?, ?)').run(n, token).lastInsertRowid);
    };
    const anew = () => {
      for (const t of ['notification_deliveries', 'notifications']) db.prepare(`DELETE FROM ${t}`).run();
      db.prepare("DELETE FROM sqlite_sequence WHERE name IN ('notification_deliveries', 'notifications')").run();
    };
    anew();
    for (let i = 0; i < 20; i++) send();
    const known = send();
    const old = await copy();
    // a server that begins anew
    anew();
    await backup.restoreBackup(old);
    const seq = send();
    assert.ok(seq > known, `${seq} ${known}`);
    high(seq);
    assert.ok(store.pendingForToken(token, known).some((r) => r.seq === seq), 'it is sent to the app');
    const at = (t) => db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(t).seq;
    const { TABLES, goOn } = require('../src/services/restoreCounters');
    for (const t of TABLES) high(at(t));
    goOn(db, Date.UTC(1990, 0, 1));
    assert.ok(at('notification_deliveries') >= seq, 'never lower');
    goOn(db, Date.UTC(2300, 0, 1));
    assert.equal(at('notification_deliveries'), 900000000, 'nine digits');
  });
});
