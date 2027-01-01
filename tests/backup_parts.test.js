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

  /** One row of each kind that cannot be taken over → [what, change, name] */
  const ODD = [
    ['user_phones', (d) => { d.user_phones[0].kind = 'x'; }, 'kim'], ['user_emails', (d) => { d.user_emails[0].state = 'x'; }, 'kim'], ['user_places', (d) => { d.user_places[0].lat = 900; d.user_place_usage = []; }, 'kim'],
    ['user_avatars', (d) => { d.user_avatars[0].avatar_id = 'x'; }, 'kim'], ['users', (d) => { d.users.push({ username: 'leer', password_hash: '' }); }, 'leer'],
    ['groups', (d) => { d.groups.push({ group_ref: 99, name: 'ohne Art' }); }, 'ohne Art'], ['group_members', (d) => { d.group_members.push({ group_ref: 1, user_name: 'weg' }); }, 'weg'], ['group_invites', (d) => { d.group_invites[0].token_hash = 'x'; }],
    ['directories', (d) => { d.directories.push({ directory_ref: 99, name: 'ohne Art' }); }, 'ohne Art'], ['directory_links', (d) => { Object.assign(d.directory_links[0], { user_ref: 9999, user_name: 'weg' }); }, 'weg'], ['directory_conflicts', (d) => { d.directory_conflicts[0].external_id = ''; }],
    ['storage_targets', (d) => { d.storage_targets[0].kind = 'x'; }, 'Platte'], ['gateway_meta', (d) => { d.gateway_meta.push({ ...d.gateway_meta[0], peer_name: 'weg' }); }, 'weg'], ['api_tokens', (d) => { d.api_tokens[0].peer_name = 'weg'; }, 'App'],
    ['gateway_locations', (d) => { d.gateway_locations.push({}); }], ['tags', (d) => { d.tags.push({}); }], ['peer_owner', (d) => { d.peers.find((p) => p.name === 'altes-handy').user_id = 9999; }, 'altes-handy'],
    ['route_auth', (d) => { d.route_auth.push({ ...d.route_auth[0], route_domain: 'weg.example.com' }); }, 'weg.example.com'], ['route_peer_acl', (d) => { d.routes[0].acl_peer_names = ['weg']; }, 'app.example.com'], ['route_group_acl', (d) => { d.routes[0].group_refs = [9999]; }, 'app.example.com'],
    ['remote_vault', (d) => { d.remote_vault[0].handle = 'x'; }], ['remote_host_keys', (d) => { d.remote_host_keys[0].sha256 = 'x'; }, 't1'], ['core_key_lines', (d) => { d.core_key_lines[0].kind = 'x'; }, 'gc'],
    ['ip_blocks', (d) => { d.security.ip_blocks_manual.push({ ip: 'quatsch' }); }, 'quatsch'], ['scan_exceptions', (d) => { d.security.scan_exceptions = [{ sha256: 'x', name: 'datei' }]; }, 'datei'], ['route_guard_acks', (d) => { d.security.route_guard_acks = [{ domain: 'weg.example.com', kind: 'x' }]; }, 'weg.example.com'],
    ['ai', (d) => { d.ai = { providers: [{ id: 'gibtsnicht' }], policy: [] }; }, 'gibtsnicht'], ['settings', (d) => { d.settings.push({ key: 'a b', value: '1' }); }, 'a b'],
    ['builtin', (d) => { d.builtin_integrations = { ...d.builtin_integrations, midea_device_owners: [{ midea_device_id: 1, user_name: 'weg' }] }; }, 'weg'],
  ];
  for (const [what, change, name] of ODD) {
    it(`${what}: a row that does not fit is named, the rest comes back`, async () => {
      fresh();
      const b = copy(whole);
      change(b.data);
      assert.deepEqual((await backup.restoreBackup(b)).missing, [{ what, names: name ? [name] : [], count: 1 }]);
      await backup.restoreBackup(copy(whole));
    });
  }

  it('names are short words, and not too many', () => {
    const c = parts.collector();
    c.lost('tags', 'x', 'a'.repeat(3000)); c.lost('tags', 'x', { a: 1 }); c.lost('tags', 'x', '  ');
    for (let i = 0; i < 30; i++) c.lost('settings', 'x', `n${i}`);
    const [t, s] = c.list();
    assert.deepEqual([t.names.map((x) => x.length), t.count, s.names.length, s.count], [[60], 3, 20, 30]);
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
    for (const [, how, what] of src.matchAll(/parts\.(must|lost|skip)\('(\w+)'/g)) used[how === 'must' ? 'must' : 'lost'].add(what);
    for (const w of used.must) assert.ok(parts.MUST.includes(w), w);
    for (const w of used.lost) assert.ok([...parts.LOST, ...parts.MUST].includes(w), w);
    for (const l of ['de', 'en']) for (const w of [...parts.MUST, ...parts.LOST]) assert.ok(require(`../src/i18n/${l}.json`)[`st.bk.part.${w}`], `${l} ${w}`);
    assert.doesNotMatch(src, /restore skipped'/);
    // a row that does not fit: one of each kind above, but for what has no rows of its own
    for (const w of used.lost) assert.ok([...ODD.map(([x]) => x), 'offsite', 'plugins', 'bridges', 'service_bundles', 'rdp_routes', 'domain_gateway', 'home'].includes(w), w);
  });
});
