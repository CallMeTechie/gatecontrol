'use strict';

// A restore never leaves something out silently: something important stops it, the rest is named in the result (services/backupParts.js).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, teardown, getCsrf } = require('./helpers/setup');
const { fill } = require('./helpers/full-backup');

let db, agent, csrf, backup, parts, whole;
const copy = (x) => JSON.parse(JSON.stringify(x));
const n = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
/** Every write into this table fails */
const block = (table, on, run) => { db.exec(`CREATE TEMP TRIGGER probe BEFORE ${on} ON main.${table} BEGIN SELECT RAISE(ABORT, 'probe'); END`); return run().finally(() => db.exec('DROP TRIGGER probe')); };
/** Another server: nothing of it is there */
const fresh = () => { for (const t of ['peers', 'api_tokens']) db.prepare(`DELETE FROM ${t}`).run(); };

before(async () => {
  ({ agent } = await setup());
  csrf = getCsrf();
  db = require('../src/db/connection').getDb();
  backup = require('../src/services/backup');
  parts = require('../src/services/backupParts');
  require('../src/services/peers').rewriteWgConfig = async () => {};
  require('../src/services/routes').syncToCaddy = async () => {};
  const admin = db.prepare("SELECT * FROM users WHERE username = 'admin'").get();
  fill(db);
  const cols = Object.keys(admin); // with its number, so the session of the test goes on
  db.prepare(`INSERT INTO users (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((k) => admin[k]));
  db.prepare("INSERT INTO ip_blocks (ip, manual, level, reason, created_at) VALUES ('192.0.2.77', 1, 0, 'manual', 1)").run();
  whole = copy(await backup.createBackup());
});
after(() => teardown());

describe('parts that do not come back', () => {
  it('a whole backup: nothing is missing', async () => {
    fresh();
    assert.deepEqual((await backup.restoreBackup(copy(whole))).missing, []);
    assert.equal(n('api_tokens'), 1);
  });

  for (const t of ['groups', 'group_members', 'directories', 'directory_links', 'api_tokens', 'gateway_meta', 'ip_blocks', 'storage_targets']) {
    it(`${t}: stops it, and everything is as it was`, async () => {
      fresh();
      const was = ['peers', 'users', 'groups', 'settings', t].map(n);
      await block(t, 'INSERT', () => assert.rejects(backup.restoreBackup(copy(whole)), (e) => e.code === 'part' && e.part === t && e.applied === false, t));
      assert.deepEqual(['peers', 'users', 'groups', 'settings', t].map(n), was);
      await backup.restoreBackup(copy(whole));
    });
  }

  it('a table that cannot be emptied stops it', async () => {
    for (const t of ['groups', 'directory_links', 'storage_targets', 'tags', 'service_bundles', 'rdp_routes']) await block(t, 'DELETE', () => assert.rejects(backup.restoreBackup(copy(whole)), (e) => e.code === 'part' && e.part === 'clear' && !e.applied, t));
  });

  for (const [t, what, name] of [['user_avatars', 'user_avatars', 'kim'], ['user_phones', 'user_phones', 'kim'], ['user_emails', 'user_emails', 'kim'], ['user_places', 'user_places', 'kim'], ['tags', 'tags', 'mobil'], ['service_bundles', 'service_bundles', 'paket'],
    ['rdp_routes', 'rdp_routes', 'pc'], ['gateway_locations', 'gateway_locations', 'Zuhause'], ['group_invites', 'group_invites'], ['directory_conflicts', 'directory_conflicts'], ['remote_vault', 'remote_vault'], ['remote_host_keys', 'remote_host_keys'], ['core_key_lines', 'core_key_lines']]) {
    it(`${t}: named in the result`, async () => {
      fresh();
      const r = await block(t, 'INSERT', () => backup.restoreBackup(copy(whole)));
      assert.deepEqual(r.missing, [{ what, names: name ? [name] : [], count: 1 }]);
      await backup.restoreBackup(copy(whole));
    });
  }

  it('an access of somebody who is not in the file is for nobody: left out and named', async () => {
    fresh();
    const b = copy(whole);
    b.data.api_tokens[0].user_name = 'weg';
    const r = await backup.restoreBackup(b);
    assert.deepEqual([r.missing, n('api_tokens')], [[{ what: 'api_tokens', names: ['App'], count: 1 }], 0]);
  });

  it('groups in a circle, and a setting without a valid name', async () => {
    const b = copy(whole);
    const g = b.data.groups[0];
    b.data.groups.push({ ...g, group_ref: 900, name: 'x', parent_ref: 901 }, { ...g, group_ref: 901, name: 'y', parent_ref: 900 });
    await assert.rejects(backup.restoreBackup(b), (e) => e.part === 'groups' && !e.applied);
    const c = copy(whole);
    c.data.settings.push({ key: 'a b', value: '1' });
    assert.deepEqual((await backup.restoreBackup(c)).missing, [{ what: 'settings', names: ['a b'], count: 1 }]);
  });

  it('the page hears what stopped it', async () => {
    db.prepare("UPDATE users SET enabled = 1 WHERE username = 'admin'").run();
    fresh();
    const token = await require('./helpers/confirm').confirmToken(agent, csrf, 'POST', '/api/v1/settings/restore');
    const r = await block('gateway_meta', 'INSERT', async () => agent.post('/api/v1/settings/restore').set('X-CSRF-Token', csrf).set('X-GC-Confirm', token).attach('backup', Buffer.from(JSON.stringify(whole)), 'b.json'));
    assert.deepEqual([r.status, r.body.code, r.body.part], [409, 'part', 'gateway_meta']);
    assert.match(r.body.error, /\(pi\).*(Nothing was changed|nichts geändert)/);
  });

  it('every kind is decided and has a word, and nothing is skipped past it', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/services/backup.js'), 'utf8');
    const used = { must: new Set(), lost: new Set() };
    for (const [, how, what] of src.matchAll(/parts\.(must|lost)\('(\w+)'/g)) used[how].add(what);
    for (const w of used.must) assert.ok(parts.MUST.includes(w), w);
    for (const w of used.lost) assert.ok([...parts.LOST, 'api_tokens', 'ip_blocks'].includes(w), w);
    for (const l of ['de', 'en']) for (const w of [...parts.MUST, ...parts.LOST]) assert.ok(require(`../src/i18n/${l}.json`)[`st.bk.part.${w}`], `${l} ${w}`);
    assert.doesNotMatch(src, /restore skipped'/);
  });
});
