'use strict';

// Restoring a backup and the settings of the home network, which are in no backup (services/backupHome.js): a gateway that is there
// today and in the backup keeps them, for any other one the page says before that they are missing.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let app, agent, csrf, db, backup, gateways, home, pi, nas, kid;
const MAC = '02:00:00:00:00:01';
const row = (sql, ...a) => db.prepare(sql).get(...a);
const copy = async () => JSON.parse(JSON.stringify(await backup.createBackup()));
const idOf = (name) => row('SELECT id FROM peers WHERE name = ?', name).id;
const config = async (g) => { const r = await supertest(app).get('/api/v1/gateway/config').set('Authorization', 'Bearer ' + g.apiToken); return r.status === 200 ? r.body.features : r.status; };
const DHCP = { stage: 'on', rangeStart: '192.0.2.100', rangeEnd: '192.0.2.120', gen: 1, net: { subnet: '192.0.2.0/24', router: '192.0.2.1', self: '192.0.2.5' }, reservations: [{ mac: MAC, ip: '192.0.2.50' }] };

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10 });
  db = require('../src/db/connection').getDb();
  backup = require('../src/services/backup');
  home = require('../src/services/backupHome');
  gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async () => {};
});
after(() => teardown());
beforeEach(async () => {
  db.prepare('DELETE FROM peers').run();
  db.prepare("DELETE FROM users WHERE username <> 'admin'").run();
  kid = (await require('../src/services/users').create({ username: 'mia', password: 'MiaPass123!x', role: 'user' })).id;
  pi = await gateways.createGateway({ name: 'pi' });
  nas = await gateways.createGateway({ name: 'nas' });
  const id = pi.peer.id;
  db.prepare("INSERT INTO netwatch_devices (peer_id, mac, name, status, owner_user_id, presence, first_seen, last_seen, created_at, decided_at) VALUES (?, ?, 'Tablet', 'known', ?, 1, 1, 1, 1, 1)").run(id, MAC, kid);
  const dns = require('../src/services/homeDns');
  dns.setGeneral(id, { enabled: true });
  dns.createProfile(id, { name: 'Kinder', users: [kid], devices: [row('SELECT id FROM netwatch_devices').id] });
  db.prepare('INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, 1) ON CONFLICT(peer_id) DO UPDATE SET settings = excluded.settings').run(id, JSON.stringify({ wlanguard: { enabled: true }, dhcp: DHCP }));
});
const macs = async (g) => (await config(g)).dns.profiles.find((p) => p.name === 'Kinder').macs;

describe('a backup of this server', () => {
  it('the gateways keep everything at home; what is in the backup counts for the rest', async () => {
    const file = await copy();
    const id = pi.peer.id;
    db.prepare("UPDATE peers SET name = 'anders', enabled = 0 WHERE id = ?").run(id);
    const before_ = row('SELECT * FROM netwatch_devices');
    assert.deepEqual(home.look(file.data), { keeps: ['pi', 'nas'], bare: [], gone: [], assigns: [] });
    const r = await backup.restoreBackup(file);
    assert.deepEqual(r.home.bare, []);
    assert.deepEqual([idOf('pi'), row('SELECT enabled FROM peers WHERE id = ?', id).enabled, row("SELECT COUNT(*) AS n FROM peers").n], [id, 1, 2]);
    assert.deepEqual(row('SELECT * FROM netwatch_devices'), before_);
    const c = await config(pi);
    assert.deepEqual([c.dns.enabled, c.dhcp.mode, c.dhcp.reservations.length, c.wlanguard.enabled, await macs(pi)], [true, 'on', 1, true, [MAC]]);
    assert.equal(db.pragma('foreign_key_check').length, 0);
    // once more: nothing adds up
    await backup.restoreBackup(await copy());
    assert.deepEqual([idOf('pi'), (await config(pi)).dhcp.mode], [id, 'on']);
  });

  it('swapped names and addresses in the VPN, a new key since: still the same gateways', async () => {
    const file = await copy();
    const [a, b] = [pi.peer.id, nas.peer.id];
    const was = [row('SELECT * FROM peers WHERE id = ?', a), row('SELECT * FROM peers WHERE id = ?', b)];
    db.prepare("UPDATE peers SET name = 'x', allowed_ips = 'y', hostname = NULL WHERE id = ?").run(a);
    db.prepare('UPDATE peers SET name = ?, allowed_ips = ?, hostname = ? WHERE id = ?').run('pi', was[0].allowed_ips, 'pi-alt', b);
    db.prepare("UPDATE peers SET name = 'nas', allowed_ips = ?, public_key = 'neu' WHERE id = ?").run(was[1].allowed_ips, a);
    await backup.restoreBackup(file);
    for (const [i, id] of [a, b].entries()) { const now = row('SELECT * FROM peers WHERE id = ?', id); assert.deepEqual([now.name, now.allowed_ips, now.public_key, now.hostname], [was[i].name, was[i].allowed_ips, was[i].public_key, was[i].hostname]); }
    assert.equal((await config(pi)).dhcp.mode, 'on');
  });

  it('accounts go by their name: nobody gets the devices or the profile of somebody else', async () => {
    const file = await copy();
    const mia = file.data.users.find((u) => u.username === 'mia');
    // in the backup the number belongs to somebody else, and Mia has another one
    file.data.users.push({ ...mia, username: 'ben', user_ref: mia.user_ref });
    mia.user_ref = mia.user_ref + 50;
    await backup.restoreBackup(file);
    const now = row("SELECT id FROM users WHERE username = 'mia'").id;
    assert.notEqual(now, kid);
    assert.deepEqual([row('SELECT owner_user_id AS u, presence AS p FROM netwatch_devices'), require('../src/services/homeDns').get(pi.peer.id).profiles[1].users], [{ u: now, p: 1 }, [now]]);
    // she is not in it at all
    const none = await copy();
    none.data.users = none.data.users.filter((u) => u.username !== 'mia');
    await backup.restoreBackup(none);
    assert.deepEqual([row('SELECT owner_user_id AS u, presence AS p FROM netwatch_devices'), require('../src/services/homeDns').get(pi.peer.id).profiles[1].users, await macs(pi)], [{ u: null, p: 0 }, [], [MAC]]);
  });

  it('codes that wait, and what people printed, go as ever', async () => {
    const id = pi.peer.id;
    db.prepare("INSERT INTO gateway_pairing_codes (code_hash, peer_id, expires_at, created_at) VALUES ('h', ?, ?, ?)").run(id, Date.now() + 60000, Date.now());
    await backup.restoreBackup(await copy());
    assert.equal(row('SELECT COUNT(*) AS n FROM gateway_pairing_codes').n, 0);
  });

  it('it fails on the way: everything is as it was', async (t) => {
    const file = await copy();
    const was = [db.prepare('SELECT * FROM peers ORDER BY id').all(), db.prepare('SELECT * FROM netwatch_devices').all()];
    t.mock.method(require('../src/services/caddySync'), 'release', () => { throw new Error('probe'); });
    await assert.rejects(backup.restoreBackup(file), /probe/);
    assert.deepEqual([db.prepare('SELECT * FROM peers ORDER BY id').all(), db.prepare('SELECT * FROM netwatch_devices').all()], was);
  });
});

describe('another server, or another gateway', () => {
  const preview = async (file) => (await agent.post('/api/v1/settings/restore/preview').set('X-CSRF-Token', csrf).attach('backup', Buffer.from(JSON.stringify(file)), 'b.json').expect(200)).body.summary.home;

  it('the same name alone is not the same gateway: it comes back without, and the page says so before', async () => {
    const file = await copy();
    db.prepare("UPDATE peers SET public_key = 'anderer' WHERE id = ?").run(pi.peer.id);
    db.prepare("UPDATE gateway_meta SET api_token_hash = 'andere' WHERE peer_id = ?").run(pi.peer.id);
    assert.deepEqual(await preview(file), { keeps: ['nas'], bare: ['pi'], gone: ['pi'], assigns: ['pi'] });
    const r = await backup.restoreBackup(file);
    assert.deepEqual(r.home.bare, ['pi']);
    assert.notEqual(idOf('pi'), pi.peer.id);
    assert.equal(row('SELECT COUNT(*) AS n FROM netwatch_devices').n, 0);
  });

  it('two with one name in the backup: neither is taken for the other', async () => {
    const file = await copy();
    file.data.peers.push({ ...file.data.peers.find((p) => p.name === 'pi'), public_key: 'zweiter', hostname: null });
    assert.deepEqual(home.look(file.data).keeps, ['nas']);
  });

  it('a device that is no gateway is never one', async () => {
    const file = await copy();
    file.data.peers.find((p) => p.name === 'pi').peer_type = 'regular';
    assert.deepEqual(home.look(file.data), { keeps: ['nas'], bare: [], gone: ['pi'], assigns: ['pi'] });
  });
});

it('every table that hangs on a device says whether it stays', () => {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((x) => x.name)
    .filter((t) => db.pragma(`foreign_key_list(${t})`).some((f) => f.table === 'peers' && f.on_delete === 'CASCADE'));
  assert.deepEqual(tables.sort(), [...home.STAYS, ...home.GOES].sort());
});

it('every sentence is there in both languages', () => {
  for (const l of ['de', 'en']) for (const k of ['keeps', 'bare', 'bare_dhcp', 'gone', 'gone_dhcp', 'done_bare']) assert.ok(require(`../src/i18n/${l}.json`)[`st.bk.home_${k}`], `${l} ${k}`);
});
