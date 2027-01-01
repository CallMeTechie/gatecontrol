'use strict';

// Before a backup goes in through the page, a whole backup of today is made: with it one gets back on the page (autobackup.js
// runBeforeRestore, backup.js restoreBackup, POST /settings/restore).

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let agent, csrf, db, backup, auto;
const row = (sql, ...a) => db.prepare(sql).get(...a);
const copy = async () => JSON.parse(JSON.stringify(await backup.createBackup()));
const all = async () => (await auto.listBackupFilesWithInfo({ all: true })).map((f) => [f.filename, f.kind]);
const made = async () => (await all()).filter(([, k]) => k === 'before_restore').map(([n]) => n);
const send = async (file, { name = 'b.json', without, run } = {}) => {
  const token = await require('./helpers/confirm').confirmToken(agent, csrf, 'POST', '/api/v1/settings/restore');
  const r = agent.post('/api/v1/settings/restore').set('X-CSRF-Token', csrf).set('X-GC-Confirm', token);
  if (without) r.field('without_backup', '1');
  if (run) r.field('run', run);
  const res = await r.attach('backup', Buffer.from(JSON.stringify(file)), name);
  if (res.body.csrfToken) csrf = res.body.csrfToken; // a new one after every restore
  return res;
};
const put = (name, at) => { const p = path.join(auto.BACKUP_DIR, name); fs.writeFileSync(p, '{"version":5,"plugins_incomplete":[],"data":{}}'); fs.utimesSync(p, at, at); };

before(async () => {
  ({ agent } = await setup());
  csrf = getCsrf();
  db = require('../src/db/connection').getDb();
  backup = require('../src/services/backup');
  auto = require('../src/services/autobackup');
  require('../src/services/peers').rewriteWgConfig = async () => {};
  require('../src/services/routes').syncToCaddy = async () => {};
});
after(() => teardown());
beforeEach(async () => { for (const [n] of await all()) auto.deleteBackupFile(n); db.prepare('DELETE FROM tags').run(); });

describe('a whole backup before a restore', () => {
  it('is made, named and in the list; with it one is back where one was', async () => {
    const old = await copy();
    db.prepare("INSERT INTO tags (name) VALUES ('heute')").run();
    const r = await send(old);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(row('SELECT COUNT(*) AS n FROM tags').n, 0);
    assert.deepEqual(await made(), [r.body.restored.backup]);
    assert.equal(fs.statSync(path.join(auto.BACKUP_DIR, r.body.restored.backup)).mode & 0o777, 0o600);
    const back = await send(JSON.parse(fs.readFileSync(auto.getBackupFilePath(r.body.restored.backup), 'utf8')), { name: r.body.restored.backup });
    assert.equal(back.status, 200);
    assert.equal(row("SELECT COUNT(*) AS n FROM tags WHERE name = 'heute'").n, 1);
  });

  it('no scheduled one goes for it, it is not the last backup, and the file that is put in stays', async () => {
    auto.updateSettings({ retention: 2 });
    for (let i = 1; i < 3; i++) put(`gatecontrol-2026010${i}-000000.json`, new Date(`2026-01-0${i}T00:00:00Z`));
    for (let i = 1; i < 5; i++) put(`gatecontrol-before-restore-2026010${i}-000000.json`, new Date(`2026-01-0${i}T00:00:00Z`));
    const r = await send(await copy(), { name: 'gatecontrol-before-restore-20260101-000000.json' });
    assert.equal(r.status, 200);
    assert.deepEqual((await made()).sort(), ['gatecontrol-before-restore-20260101-000000.json', 'gatecontrol-before-restore-20260104-000000.json', r.body.restored.backup].sort());
    assert.equal(auto.listBackupFiles().length, 2);
    assert.equal((await auto.latestBackupInfo()).filename, 'gatecontrol-20260102-000000.json');
    // and a scheduled one afterwards only takes the place of a scheduled one
    await auto.runBackup({ offsite: false });
    assert.deepEqual([auto.listBackupFiles().length, (await made()).length], [2, 3]);
  });

  it('it fails, has no space or is not complete: nothing goes in, the page is told, and with a word it goes on without', async (t) => {
    const old = await copy();
    db.prepare("INSERT INTO tags (name) VALUES ('heute')").run();
    const cases = [['failed', async () => { throw new Error('probe'); }], ['space', async () => { throw Object.assign(new Error('x'), { code: 'NO_SPACE' }); }],
      ['incomplete', async (p) => { fs.writeFileSync(p, '{}'); return { incomplete: [{ id: 'gc:tags', name: 'tags', parts: [] }] }; }]];
    for (const [reason, run] of cases) {
      t.mock.method(backup, 'writeBackupFile', run);
      const r = await send(old);
      assert.deepEqual([r.status, r.body.code, r.body.reason], [409, 'backup_before', reason]);
      assert.match(r.body.error, /nichts geändert|Nothing was changed/);
      assert.deepEqual([row('SELECT COUNT(*) AS n FROM tags').n, (await made()).length], [1, 0]);
      t.mock.restoreAll();
      if (reason === 'incomplete') assert.equal(r.body.incomplete[0].id, 'gc:tags');
    }
    const r = await send(old, { without: true });
    assert.deepEqual([r.status, r.body.restored.backup, !!r.body.restored.copy, row('SELECT COUNT(*) AS n FROM tags').n], [200, null, true, 0]);
  });

  it('the restore fails without a change: its backup goes again', async (t) => {
    const m = t.mock.method(require('../src/services/caddySync'), 'release', () => { throw new Error('probe'); });
    const r = await send(await copy());
    m.mock.restore();
    assert.deepEqual([r.status, r.body.code, await made()], [500, 'failed', []]);
  });

  it('a file that is damaged needs none', async (t) => {
    const w = t.mock.method(backup, 'writeBackupFile', async () => { throw new Error('probe'); });
    const bad = await copy(); bad.data.peers = [null];
    assert.equal((await send(bad)).body.code, 'invalid');
    assert.equal(w.mock.callCount(), 0);
  });

  it('one that could not be put in again is none', async (t) => {
    const ok = await copy();
    t.mock.method(backup, 'writeBackupFile', backup.writeBackupFile);
    db.prepare("INSERT INTO webhooks (url, events) VALUES ('kein-url', '*')").run();
    const r = await send(ok);
    db.prepare('DELETE FROM webhooks').run();
    assert.deepEqual([r.status, r.body.code, r.body.reason, await made()], [409, 'backup_before', 'failed', []]);
  });

  describe('the connection is cut while it runs', () => {
    const ask = async (id) => (await agent.get(`/api/v1/settings/restore/run/${id}`)).body;
    const until = async (id, state) => { for (let i = 0; i < 200; i++) { const r = await ask(id); if (r.state === state) return r; await new Promise((ok) => { setTimeout(ok, 50); }); } return assert.fail(state); };
    it('also when it fails', async () => {
      const bad = await copy(); bad.data.peers = [null];
      const run = 'c'.repeat(32);
      await send(bad, { run });
      const r = await ask(run);
      assert.deepEqual([r.state, r.answer.ok, r.answer.code], ['done', false, 'invalid']);
    });
    it('the page has the words', () => {
      const js = fs.readFileSync(path.join(__dirname, '../public/js/settings.js'), 'utf8');
      const keys = [...new Set(js.match(/st\.bk\.cut_[a-z]+/g))];
      assert.equal(keys.length, 6);
      for (const l of ['de', 'en']) for (const k of keys) assert.ok(require(`../src/i18n/${l}.json`)[k], `${l} ${k}`);
    });
    // last: after it the key of this sign-in is a new one
    it('it goes on, and whoever started it hears what became of it; nobody else, and no key with it', async (t) => {
      const old = await copy();
      db.prepare("INSERT INTO tags (name) VALUES ('heute')").run();
      let go;
      const gate = new Promise((ok) => { go = ok; });
      const real = backup.writeBackupFile;
      t.mock.method(backup, 'writeBackupFile', async (...x) => { await gate; return real(...x); });
      const run = 'a'.repeat(32);
      assert.equal((await ask(run)).state, 'unknown');
      const sent = agent.post('/api/v1/settings/restore').set('X-CSRF-Token', csrf).set('X-GC-Confirm', await require('./helpers/confirm').confirmToken(agent, csrf, 'POST', '/api/v1/settings/restore'))
        .field('run', run).attach('backup', Buffer.from(JSON.stringify(old)), 'b.json');
      const cut = new Promise((ok) => { sent.end(() => ok()); });
      await until(run, 'running');
      sent.abort();
      await Promise.race([cut, new Promise((ok) => { setTimeout(ok, 200); })]);
      assert.equal(row('SELECT COUNT(*) AS n FROM tags').n, 1);
      go();
      const r = await until(run, 'done');
      assert.deepEqual([r.answer.ok, r.answer.restored.backup, 'csrfToken' in r.answer, row('SELECT COUNT(*) AS n FROM tags').n], [true, (await made())[0], false, 0]);
      assert.equal((await ask('b'.repeat(32))).state, 'unknown');
      if (sent._server) sent._server.close(); // supertest only closes it with an answer
    });
  });

  it('the page has the words', () => {
    for (const l of ['de', 'en']) for (const k of ['space', 'failed', 'incomplete', 'ask_title', 'ask', 'ask_ok', 'made', 'kind']) assert.ok(require(`../src/i18n/${l}.json`)[`st.bk.before_${k}`], `${l} ${k}`);
  });
});
