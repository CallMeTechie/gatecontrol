'use strict';

// Files of earlier versions of GateControl (tests/fixtures/backups/<commit>.json, written by these versions themselves, test data only):
// each goes in on an empty server and once more on the one it is from then, without an error, and nobody loses an access.

process.env.GC_ENCRYPTION_KEY = 'a'.repeat(64); // theirs

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, teardown } = require('./helpers/setup');

const DIR = path.join(__dirname, 'fixtures', 'backups');
const read = (f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
const KINDS = ['peers', 'routes', 'users', 'groups', 'group_members', 'group_invites', 'directories', 'directory_links', 'storage_targets', 'api_tokens', 'gateway_meta', 'route_auth', 'rdp_routes', 'service_bundles', 'user_phones', 'user_emails', 'user_places', 'tags'];

let db, backup;
const count = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
const empty = () => {
  db.exec('UPDATE groups SET parent_id = NULL');
  for (const t of ['routes', 'peers', 'api_tokens', 'groups', 'directories', 'storage_targets', 'tags', 'gateway_pools', 'domains']) db.prepare(`DELETE FROM ${t}`).run();
  db.prepare("DELETE FROM users WHERE username <> 'admin'").run();
};
const accesses = () => db.prepare('SELECT p.name AS device, t.token_hash AS hash, t.scopes, u.username AS person, o.username AS owner FROM api_tokens t LEFT JOIN peers p ON p.id = t.peer_id LEFT JOIN users u ON u.id = t.user_id LEFT JOIN users o ON o.id = p.user_id ORDER BY t.token_hash').all();

before(async () => {
  await setup();
  db = require('../src/db/connection').getDb();
  backup = require('../src/services/backup');
  require('../src/services/peers').rewriteWgConfig = async () => {};
  require('../src/services/routes').syncToCaddy = async () => {};
});
after(() => teardown());

describe('files of earlier versions', () => {
  for (const f of fs.readdirSync(DIR).sort()) {
    it(`${f.slice(0, 8)}, format ${read(f).version}: on an empty server and twice on its own`, async () => {
      empty();
      const { data } = read(f);
      let was = null;
      for (const time of ['empty', 'again', 'once more']) {
        assert.deepEqual(backup.validateBackup(read(f)), [], time);
        await backup.restoreBackup(read(f));
        for (const k of KINDS) if (Array.isArray(data[k])) assert.ok(count(k) >= data[k].length, `${time}: ${k} ${data[k].length} → ${count(k)}`);
        assert.equal(db.pragma('foreign_key_check').length, 0, time);
        // from the second time on it is its own server: everybody has what they had
        if (was) { const now = accesses(); assert.deepEqual(now, was, time); }
        was = accesses();
      }
    });
  }
});

describe('a file without the numbers of its people', () => {
  const file = async () => { const b = JSON.parse(JSON.stringify(await backup.createBackup())); for (const u of b.data.users) delete u.user_ref; return b; };
  let kim, tim, phone;
  const row = (sql, ...a) => db.prepare(sql).get(...a);
  const user = async (n) => (await require('../src/services/users').create({ username: n, password: 'TestPass123!x', role: 'user' })).id;
  const world = async () => {
    empty();
    db.prepare("INSERT OR IGNORE INTO users (username, password_hash, role) VALUES ('admin', 'x', 'admin')").run();
    const enc = require('../src/utils/crypto').encrypt('x');
    [kim, tim] = [await user('kim'), await user('tim')];
    phone = Number(db.prepare("INSERT INTO peers (name, public_key, private_key_encrypted, preshared_key_encrypted, allowed_ips, enabled, user_id, last_user_id) VALUES ('handy', 'h', ?, ?, '10.8.0.20/32', 1, ?, ?)").run(enc, enc, kim, kim).lastInsertRowid);
    db.prepare("INSERT INTO api_tokens (name, token_hash, scopes, user_id, peer_id) VALUES ('App', 'heute', '[\"client\",\"full-access\"]', ?, ?)").run(kim, phone);
  };
  const now = () => row('SELECT t.token_hash AS hash, t.scopes, u.username AS person, o.username AS owner FROM api_tokens t JOIN peers p ON p.id = t.peer_id LEFT JOIN users u ON u.id = t.user_id LEFT JOIN users o ON o.id = p.user_id WHERE p.name = ?', 'handy');
  const all = { hash: 'heute', scopes: '["client","full-access"]', person: 'kim', owner: 'kim' };

  it('the device keeps its person and its access of today, twice', async () => {
    await world();
    const b = await file();
    b.data.api_tokens[0].token_hash = 'damals';
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(backup.getBackupSummary(b).owners, []);
      await backup.restoreBackup(JSON.parse(JSON.stringify(b)));
      assert.deepEqual(now(), all);
    }
  });

  it('no access in the file says whose it is: the first time by the number of today, then it is nobody\'s and named', async () => {
    await world();
    const b = await file();
    b.data.api_tokens = [];
    for (const named of [[], ['handy']]) {
      assert.deepEqual(backup.getBackupSummary(b).owners, named);
      await backup.restoreBackup(JSON.parse(JSON.stringify(b)));
      assert.deepEqual(now(), named.length ? { hash: 'heute', scopes: '["client"]', person: null, owner: null } : all);
    }
  });

  it('with the numbers, twice as well', async () => {
    await world();
    const b = JSON.parse(JSON.stringify(await backup.createBackup()));
    for (let i = 0; i < 2; i++) { assert.deepEqual(backup.getBackupSummary(b).owners, []); await backup.restoreBackup(JSON.parse(JSON.stringify(b))); assert.deepEqual(now(), all); }
  });

  it('what a file from before a column does not say stays as it is today', async () => {
    await world();
    const g = Number(db.prepare("INSERT INTO peer_groups (name, client_policy) VALUES ('Kinder', '{\"a\":1}')").run().lastInsertRowid);
    db.prepare('UPDATE peers SET client_policy = ?, group_id = ? WHERE id = ?').run('{"b":2}', g, phone);
    db.prepare("UPDATE users SET totp_enabled = 1, totp_secret_enc = 'geheim', recovery_codes = '[]', location_sharing = 0 WHERE id = ?").run(kim);
    const whole = JSON.parse(JSON.stringify(await backup.createBackup()));
    const old = (b, refs) => { for (const u of b.data.users) { for (const k of ['totp_enabled', 'totp_secret_enc', 'recovery_codes', 'location_sharing']) delete u[k]; if (!refs) delete u.user_ref; } for (const p of b.data.peers) for (const k of ['client_policy', 'user_id', 'last_user_id']) delete p[k]; for (const x of b.data.peer_groups) delete x.client_policy; return b; };
    const state = () => row("SELECT u.totp_enabled AS factor, u.totp_secret_enc AS secret, u.location_sharing AS place, p.client_policy AS policy, g.client_policy AS gpolicy, p.user_id = u.id AS hers FROM peers p JOIN peer_groups g ON g.id = p.group_id, users u WHERE p.name = 'handy' AND u.username = 'kim'");
    const now_ = { factor: 1, secret: 'geheim', place: 0, policy: '{"b":2}', gpolicy: '{"a":1}', hers: 1 };
    const b = old(JSON.parse(JSON.stringify(whole)), true);
    assert.deepEqual([backup.getBackupSummary(b).factors, backup.getBackupSummary(b).owners], [[], []]);
    await backup.restoreBackup(b);
    assert.deepEqual(state(), now_);
    // not surely the same: the place stays hidden; the factor is not handed on, but named
    const c = old(JSON.parse(JSON.stringify(whole)), false);
    assert.deepEqual(backup.getBackupSummary(c).factors, ['kim']);
    await backup.restoreBackup(c);
    assert.deepEqual([state().factor, state().place, state().policy], [0, 0, '{"b":2}']);
    // another server: the rules of a group are in the file now
    empty(); db.prepare('DELETE FROM peer_groups').run();
    db.prepare("INSERT OR IGNORE INTO users (username, password_hash, role) VALUES ('admin', 'x', 'admin')").run();
    await backup.restoreBackup(whole);
    assert.equal(state().gpolicy, '{"a":1}');
    db.prepare('DELETE FROM peer_groups').run();
  });

  it('a file from before it knew accesses: one without a device stays with its person, and ends with them, named before', async () => {
    await world();
    const sam = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('sam-loose', 'x', 'user')").run().lastInsertRowid);
    const add = (name, user) => db.prepare('INSERT INTO api_tokens (name, token_hash, scopes, user_id) VALUES (?, ?, ?, ?)').run(name, `hash-${name}`, '["read"]', user);
    add('loose-kim', kim); add('loose-sam', sam); add('loose-nobody', null);
    const have = () => db.prepare("SELECT t.name, u.username AS person FROM api_tokens t LEFT JOIN users u ON u.id = t.user_id WHERE t.name LIKE 'loose-%' ORDER BY t.name").all().map((t) => [t.name, t.person]);
    const b = JSON.parse(JSON.stringify(await backup.createBackup()));
    delete b.data.api_tokens;
    const nobody = JSON.parse(JSON.stringify(b)); delete nobody.data.users;
    assert.deepEqual(backup.getBackupSummary(nobody).ends, []);
    await backup.restoreBackup(nobody);
    assert.deepEqual(have(), [['loose-kim', 'kim'], ['loose-nobody', null], ['loose-sam', 'sam-loose']]);
    b.data.users = b.data.users.filter((u) => u.username !== 'sam-loose');
    assert.deepEqual(backup.getBackupSummary(b).ends, ['loose-sam']);
    await backup.restoreBackup(b);
    assert.deepEqual(have(), [['loose-kim', 'kim'], ['loose-nobody', null]]);
    // a file that knows accesses, and not these: gone as before
    await backup.restoreBackup({ ...b, data: { ...b.data, api_tokens: [] } });
    assert.deepEqual(have(), []);
  });
  it('two people on one device: whoever has its number today', async () => {
    await world();
    db.prepare("INSERT INTO api_tokens (name, token_hash, scopes, user_id, peer_id) VALUES ('Zweite', 'zwei', '[\"client\"]', ?, ?)").run(tim, phone);
    const b = await file();
    assert.deepEqual(backup.getBackupSummary(b).owners, []);
    await backup.restoreBackup(b);
    assert.deepEqual(db.prepare('SELECT t.token_hash AS h, u.username AS u, o.username AS o FROM api_tokens t JOIN users u ON u.id = t.user_id JOIN peers p ON p.id = t.peer_id JOIN users o ON o.id = p.user_id ORDER BY h').all(), [{ h: 'heute', u: 'kim', o: 'kim' }, { h: 'zwei', u: 'tim', o: 'kim' }]);
  });

  it('its person is not in the file, or it is somebody else\'s there: the app stays connected, for nobody and with no more than an app may; said before', async () => {
    for (const change of [(b) => { b.data.users = b.data.users.filter((u) => u.username !== 'kim'); }, (b) => { b.data.peers[0].user_id = tim; b.data.api_tokens[0].user_name = 'tim'; }]) {
      await world();
      const b = JSON.parse(JSON.stringify(await backup.createBackup()));
      change(b);
      b.data.users.forEach((u) => { if (u.username === 'kim') u.created_at = '2020-01-01 00:00:00'; });
      assert.deepEqual(backup.getBackupSummary(b).owners, ['handy']);
      await backup.restoreBackup(b);
      const t = now();
      assert.deepEqual([t.hash, t.scopes, t.person, t.owner === 'kim'], ['heute', '["client"]', null, false]);
    }
  });
});
