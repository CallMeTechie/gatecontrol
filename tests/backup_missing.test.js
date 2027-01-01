'use strict';

// Making a backup: a part that cannot be read is never missing silently. Something important stops the backup, the rest makes it an
// incomplete one, like a part of a plugin (services/backup.js missingParts).

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, teardown } = require('./helpers/setup');
const { fill } = require('./helpers/full-backup');

let db, backup, auto;
const copy = async () => JSON.parse(JSON.stringify(await backup.createBackup()));
const ids = (b) => b.plugins_incomplete.map((x) => x.id);
/** Every read of this table fails, as with a damaged page */
const damaged = (t, table) => { const real = db.prepare.bind(db); t.mock.method(db, 'prepare', (sql) => { if (new RegExp(`\\b(FROM|JOIN) ${table}\\b`).test(sql) && !/PRAGMA/.test(sql)) throw new Error('database disk image is malformed'); return real(sql); }); };

before(async () => {
  await setup();
  db = require('../src/db/connection').getDb();
  backup = require('../src/services/backup');
  auto = require('../src/services/autobackup');
  require('../src/services/peers').rewriteWgConfig = async () => {};
  require('../src/services/routes').syncToCaddy = async () => {};
  fill(db);
});
after(() => teardown());
afterEach(() => { for (const f of auto.listBackupFiles()) auto.deleteBackupFile(f.filename); db.prepare('DELETE FROM activity_log').run(); });

describe('a part that cannot be read', () => {
  it('a whole database: nothing is missing', async () => { assert.deepEqual(ids(await copy()), []); });

  for (const [table, id] of [['user_avatars', 'user_avatars'], ['user_phones', 'user_profile'], ['user_places', 'user_places'], ['tags', 'tags'], ['service_bundles', 'service_bundles'], ['rdp_routes', 'rdp_routes'], ['route_guard_acks', 'route_guard_acks'],
    ['scan_exceptions', 'scan_exceptions'], ['ai_providers', 'ai'], ['remote_vault', 'remote_vault'], ['remote_host_keys', 'remote_host_keys'], ['core_key_lines', 'core_key_lines'], ['gateway_locations', 'gateway_locations']]) {
    it(`${table}: incomplete, in the file, its preview and the list`, async (t) => {
      damaged(t, table);
      const b = await copy();
      const file = await auto.runBackup({ offsite: false });
      t.mock.restoreAll();
      assert.deepEqual(ids(b), [`gc:${id}`]);
      const [p] = backup.getBackupSummary(b).plugins_incomplete;
      assert.deepEqual([p.id, p.parts, ['de', 'en'].some((l) => require(`../src/i18n/${l}.json`)[`st.bk.part.${id}`] === p.name)], [`gc:${id}`, [{ part: 'data', reason: 'read_error' }], true]);
      assert.deepEqual((await auto.listBackupFilesWithInfo()).find((f) => f.filename === file).incomplete.map((x) => x.id), [`gc:${id}`]);
      assert.ok(db.prepare("SELECT message FROM activity_log WHERE event_type = 'autobackup_incomplete'").get().message.includes(p.name));
    });
  }

  it('data of a former integration', async (t) => {
    t.mock.method(require('../src/services/builtinBackup'), 'exportAll', () => { throw new Error('malformed'); });
    assert.deepEqual(ids(await copy()), ['gc:builtin']);
  });

  for (const table of ['users', 'groups', 'group_members', 'directories', 'storage_targets', 'api_tokens', 'gateway_meta', 'peers', 'routes', 'settings', 'plugins']) {
    it(`${table}: no backup at all, and the older ones stay`, async (t) => {
      const old = await auto.runBackup({ offsite: false });
      damaged(t, table);
      await assert.rejects(backup.createBackup(), /could not be read|malformed/);
      await assert.rejects(auto.runBackup({ offsite: false }));
      t.mock.restoreAll();
      assert.deepEqual(auto.listBackupFiles().map((f) => f.filename), [old]);
    });
  }

  it('an incomplete one never pushes out the last complete one', () => {
    const f = (name, bad) => ({ filename: name, incomplete: bad ? [{ id: 'gc:tags' }] : [] });
    const gone = auto.surplus([f('5', true), f('4', true), f('3', true), f('2', false), f('1', false)], 2).map((x) => x.filename);
    assert.ok(!gone.includes('5') && !gone.includes('2'), gone.join());
  });

  it('bridges without their snapshot', async (t) => {
    const part = { version: 1, created_at: '2026-01-01', master_key_enc: require('../src/utils/crypto').encrypt('x'), rooms: [], snapshot: null };
    Object.defineProperty(part, 'without', { enumerable: false, value: 'there is no snapshot yet' });
    t.mock.method(require('../src/services/bridges/backup'), 'exportPart', async () => part);
    assert.deepEqual(ids(await copy()), ['gc:bridges']);
  });

  it('… and it is missing only once the first night with them is over, and while they are on', async (t) => {
    const bridges = require('../src/services/bridges');
    const sql = require('../src/db/connection').getDb();
    const user = sql.prepare('SELECT id FROM users LIMIT 1').get().id;
    let on = ['whatsapp'];
    t.mock.method(bridges, 'masterKey', () => 'k'.repeat(32));
    t.mock.method(bridges, 'wanted', () => on);
    const room = (at) => { sql.prepare('DELETE FROM bridge_rooms').run(); sql.prepare("INSERT INTO bridge_rooms (room_id, ref, user_id, network, created_at, updated_at) VALUES ('!a:x', 'r1', ?, 'whatsapp', ?, ?)").run(user, at, at); };
    room(new Date().toISOString());
    assert.deepEqual(ids(await copy()), []);
    room('2026-01-01 00:00:00');
    assert.deepEqual(ids(await copy()), ['gc:bridges']);
    on = [];
    assert.deepEqual(ids(await copy()), []);
    sql.prepare('DELETE FROM bridge_rooms').run();
  });

  it('what lies at the off-site targets stays as it is today', async () => {
    const settings = require('../src/services/settings');
    require('../src/services/peers').rewriteWgConfig = async () => {};
    require('../src/services/routes').syncToCaddy = async () => {};
    settings.set('backup.offsite.complete', '{"1":"gatecontrol-20260101-000000.gcbk"}');
    const b = JSON.parse(JSON.stringify(await copy()));
    settings.set('backup.offsite.complete', '{"1":"gatecontrol-20260202-000000.gcbk"}');
    await backup.restoreBackup(b);
    assert.equal(settings.get('backup.offsite.complete'), '{"1":"gatecontrol-20260202-000000.gcbk"}');
  });

  it('a file says what it likes: only what there is, in our words', async () => {
    const b = await copy();
    b.plugins_incomplete = [{ id: 'gc:tags', name: '<b>x</b>', parts: 'x' }, { id: 'gc:erfunden', name: 'y' }, null];
    const l = backup.getBackupSummary(b).plugins_incomplete;
    assert.deepEqual([l.map((x) => x.id), l[0].name.includes('<')], [['gc:tags'], false]);
  });

  it('the page has the words, also outside of the settings', () => {
    const layout = fs.readFileSync(path.join(__dirname, '../templates/aurora/layout.njk'), 'utf8');
    for (const k of ['part_data', 'help_own']) { assert.ok(layout.includes(`'backup_inc.${k}'`)); for (const l of ['de', 'en']) assert.ok(require(`../src/i18n/${l}.json`)[`backup_inc.${k}`]); }
  });
});
