'use strict';

// Before a backup goes in a copy of the database is made, and a restore that fails says why and changes nothing
// (db/preMigrationBackup.js snapshotBeforeRestore, services/backup.js, routes/api/settings/backup.js).

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let agent, csrf, db, backup, copies, dir;
const row = (sql, ...a) => db.prepare(sql).get(...a);
const copy = async () => JSON.parse(JSON.stringify(await backup.createBackup()));
const files = () => copies.listSnapshots(db.name).filter((f) => f.kind === 'restore');
const all = () => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('sessions', 'activity_log', 'login_attempts')").all().map(({ name }) => [name, JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all().map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !/last_/.test(k)))))]));

before(async () => {
  ({ agent } = await setup());
  csrf = getCsrf();
  db = require('../src/db/connection').getDb();
  backup = require('../src/services/backup');
  copies = require('../src/db/preMigrationBackup');
  dir = copies.preMigrationDir(db.name);
});
after(() => teardown());
beforeEach(() => { fs.rmSync(dir, { recursive: true, force: true }); db.prepare("DELETE FROM tags WHERE name = 'heute'").run(); });

describe('the copy before a restore', () => {
  it('holds the database as it was, for the owner only, and is in the list', async () => {
    const file = await copy();
    db.prepare("INSERT INTO tags (name) VALUES ('heute')").run();
    db.prepare("INSERT INTO mcp_marks (kind, ref, rev) VALUES ('user', 999, 1)").run();
    const r = await backup.restoreBackup(file);
    assert.equal(row("SELECT COUNT(*) AS n FROM tags WHERE name = 'heute'").n, 0);
    const [f] = files();
    assert.deepEqual([f.name, f.kind], [r.copy, 'restore']);
    assert.equal(fs.statSync(path.join(dir, f.name)).mode & 0o777, 0o600);
    const was = new Database(path.join(dir, f.name), { readonly: true });
    assert.deepEqual([was.prepare("SELECT COUNT(*) AS n FROM tags WHERE name = 'heute'").get().n, was.prepare('SELECT COUNT(*) AS n FROM mcp_marks').get().n, was.pragma('integrity_check', { simple: true })], [1, 0, 'ok']);
    was.close();
    assert.ok(copies.snapshotPath(db.name, f.name));
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.partial')), []);
  });

  it('three are kept, and none of those before updates goes for them', async () => {
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 1; i < 4; i++) fs.writeFileSync(path.join(dir, `gatecontrol-v1-v2-2026010${i}-000000.db`), 'x');
    for (let i = 1; i < 6; i++) await copies.snapshotBeforeRestore(db, { now: new Date(`2026-02-0${i}T00:00:00Z`) });
    assert.deepEqual(files().map((f) => f.created_at.slice(0, 10)), ['2026-02-05', '2026-02-04', '2026-02-03']);
    assert.equal(copies.listSnapshots(db.name).filter((f) => f.kind === 'update').length, 3);
  });
});

describe('a restore that fails', () => {
  const send = async (file) => agent.post('/api/v1/settings/restore').set('X-CSRF-Token', csrf).set('X-GC-Confirm', await require('./helpers/confirm').confirmToken(agent, csrf, 'POST', '/api/v1/settings/restore')).attach('backup', Buffer.from(JSON.stringify(file)), 'b.json');
  const de = require('../src/i18n/de.json');
  const en = require('../src/i18n/en.json');

  it('without a copy nothing goes in', async (t) => {
    const file = await copy();
    db.prepare("INSERT INTO tags (name) VALUES ('heute')").run();
    const was = all();
    t.mock.method(db, 'backup', async () => { throw new Error('probe'); });
    await assert.rejects(backup.restoreBackup(file), (e) => e.code === 'copy_failed' && e.applied === false);
    t.mock.method(fs.promises, 'statfs', async () => ({ bavail: 1, bsize: 1 }));
    await assert.rejects(backup.restoreBackup(file), (e) => e.code === 'no_space' && e.applied === false);
    assert.deepEqual(all(), was);
    assert.deepEqual(files(), []);
  });

  it('a damaged file and one of another key are told apart; on the way everything is taken back', async (t) => {
    const was = all();
    const bad = await copy(); bad.data.peers = [{ name: 'x' }];
    await assert.rejects(backup.restoreBackup(bad), (e) => e.code === 'invalid' && e.errors.length > 0 && !e.applied);
    const other = await copy(); other.data.peers = [{ name: 'x', public_key: 'k', allowed_ips: '10.8.0.9/32', private_key_encrypted: 'aa:bb:cc' }];
    await assert.rejects(backup.restoreBackup(other), (e) => e.code === 'other_key' && !e.applied);
    const mock = t.mock.method(require('../src/services/caddySync'), 'release', () => { throw new Error('probe'); });
    await assert.rejects(backup.restoreBackup(await copy()), (e) => /probe/.test(e.message) && e.applied === false);
    mock.mock.restore();
    assert.deepEqual(all(), was);
    t.mock.method(require('../src/services/peerDns'), 'settle', () => { throw new Error('danach'); });
    await assert.rejects(backup.restoreBackup(await copy()), (e) => /danach/.test(e.message) && e.applied === true);
  });

  it('the page gets the sentence', async (t) => {
    const says = async (file, status, code, key) => { const r = await send(file); assert.deepEqual([r.status, r.body.code, [de, en].some((l) => l[`st.bk.${key}`] === r.body.error)], [status, code, true], JSON.stringify(r.body)); return r.body; };
    const bad = await copy(); bad.data.peers = [{ name: 'x' }];
    assert.ok((await says(bad, 400, 'invalid', 'fail_invalid')).errors.length > 0);
    const file = await copy();
    const m = t.mock.method(db, 'backup', async () => { throw new Error('probe'); });
    await says(file, 500, 'copy_failed', 'fail_copy');
    m.mock.restore();
    const late = t.mock.method(require('../src/services/caddySync'), 'release', () => { throw new Error('probe'); });
    await says(file, 500, 'failed', 'fail_other');
    late.mock.restore();
    const r = await send(file);
    assert.deepEqual([r.status, r.body.restored.copy], [200, files()[0].name]);
  });

  it('the page has a sentence for each, and only says nothing was changed when that is so', () => {
    for (const k of ['invalid', 'key', 'space', 'copy', 'other']) { assert.match(de[`st.bk.fail_${k}`], /nichts geändert/); assert.match(en[`st.bk.fail_${k}`], /Nothing was changed/); }
    for (const l of [de, en]) assert.doesNotMatch(l['st.bk.fail_half'], /nichts geändert|Nothing was changed/);
  });
});
