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
    db.prepare("UPDATE peers SET name = 'anders' WHERE id = ?").run(id);
    const before_ = row('SELECT * FROM netwatch_devices');
    assert.deepEqual(home.look(file.data), { keeps: ['pi', 'nas'], bare: [], gone: [], assigns: [], locked: [], people: [] });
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
    db.prepare("UPDATE peers SET name = 'nas', allowed_ips = ?, public_key = 'neu' WHERE id = ?").run(was[1].allowed_ips, a); // renewed since: the device has the new one
    await backup.restoreBackup(file);
    for (const [i, id] of [a, b].entries()) { const now = row('SELECT * FROM peers WHERE id = ?', id); assert.deepEqual([now.name, now.allowed_ips, now.public_key, now.hostname], [was[i].name, was[i].allowed_ips, i ? was[i].public_key : 'neu', was[i].hostname]); }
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

  it('its access was renewed since: what the device has now goes on, the older one does not come back', async () => {
    const file = await copy();
    const old = pi.apiToken;
    const r = gateways.renewAccess(pi.peer.id);
    const got = JSON.stringify(await gateways.redeemPairingCode(r.code)).match(/gc_gw_[a-f0-9]+/)[0];
    assert.notEqual(got, old);
    assert.deepEqual([(await config({ apiToken: got })).dhcp.mode, await config({ apiToken: old })], ['on', 403]);
    await backup.restoreBackup(file);
    assert.deepEqual([(await config({ apiToken: got })).dhcp.mode, await config({ apiToken: old })], ['on', 403]);
  });

  it('locked today: it stays locked, and the page says so', async () => {
    const file = await copy();
    db.prepare("UPDATE peers SET enabled = 0, off_reason = 'admin' WHERE id = ?").run(pi.peer.id);
    assert.deepEqual(home.look(file.data).locked, ['pi']);
    await backup.restoreBackup(file);
    assert.deepEqual(row('SELECT enabled, off_reason FROM peers WHERE id = ?', pi.peer.id), { enabled: 0, off_reason: 'admin' });
  });

  it('the key of one and the sign-in of another in one row of the backup: neither', async () => {
    const file = await copy();
    const meta = (n) => file.data.gateway_meta.find((m) => m.peer_name === n);
    meta('pi').api_token_hash = meta('nas').api_token_hash;
    meta('nas').api_token_hash = 'fremd';
    assert.deepEqual([home.look(file.data).keeps, home.look(file.data).bare], [['nas'], ['pi']]);
  });

  it('a gateway and a device of one name in the backup: the gateway is not taken for the device', async () => {
    const file = await copy();
    file.data.peers.push({ ...file.data.peers.find((p) => p.name === 'pi'), peer_type: 'regular', public_key: 'handy', hostname: null, allowed_ips: '10.8.0.99/32' });
    assert.deepEqual(home.look(file.data).keeps, ['nas']);
    await backup.restoreBackup(file);
    assert.equal(row("SELECT COUNT(*) AS n FROM gateway_dns d JOIN peers p ON p.id = d.peer_id WHERE p.peer_type <> 'gateway'").n, 0);
  });

  describe('her phone is in the profile through her alone', () => {
    const MAC2 = '02:00:00:00:00:02';
    const dns = () => require('../src/services/homeDns');
    const phone = () => row('SELECT * FROM netwatch_devices WHERE mac = ?', MAC2);
    const profile = () => (dns().configPayload(pi.peer.id).profiles.find((p) => p.macs.includes(MAC2)) || {}).name;
    beforeEach(() => {
      db.prepare("INSERT INTO netwatch_devices (peer_id, mac, name, status, owner_user_id, presence, first_seen, last_seen, created_at, decided_at) VALUES (?, ?, 'Handy', 'known', ?, 1, 1, 1, 1, 1)").run(pi.peer.id, MAC2, kid);
      assert.equal(profile(), 'Kinder');
    });
    it('she has another user name since: still hers', async () => {
      const file = await copy();
      db.prepare("UPDATE users SET username = 'mia.neu' WHERE id = ?").run(kid);
      assert.deepEqual(home.look(file.data).people, []);
      await backup.restoreBackup(file);
      assert.deepEqual([phone().owner_user_id, phone().presence, profile()], [kid, 1, 'Kinder']);
    });
    it('she is not in the backup: it belongs to nobody and stays in the profile, and the page says so', async () => {
      const file = await copy();
      file.data.users = file.data.users.filter((u) => u.username !== 'mia');
      assert.deepEqual(home.look(file.data).people, ['mia']);
      const r = await backup.restoreBackup(file);
      assert.deepEqual([phone().owner_user_id, profile(), await macs(pi), r.home.people], [null, 'Kinder', [MAC, MAC2], ['mia']]);
    });
  });

  it('a pause of the internet goes on, and who agreed to being seen at home still does', async () => {
    const until = Date.now() + 3600000;
    db.prepare("INSERT INTO home_internet (user_id, kind, until_at, created_at) VALUES (?, 'pause', ?, 1)").run(kid, until);
    db.prepare('INSERT INTO presence_consent (user_id, enabled, updated_at) VALUES (?, 1, 1)').run(kid);
    await backup.restoreBackup(await copy());
    assert.deepEqual([row('SELECT user_id, until_at FROM home_internet'), row('SELECT user_id, enabled FROM presence_consent')], [{ user_id: kid, until_at: until }, { user_id: kid, enabled: 1 }]);
  });

  it('notes of today about the addresses stay, those of the backup do not come back', async () => {
    const settings = require('../src/services/settings');
    settings.set('dhcp_nobody', '["alt"]');
    const file = await copy();
    settings.set('dhcp_nobody', '["heute"]');
    await backup.restoreBackup(file);
    assert.equal(settings.get('dhcp_nobody', ''), '["heute"]');
    db.prepare("DELETE FROM settings WHERE key = 'dhcp_nobody'").run();
    await backup.restoreBackup(file);
    assert.equal(settings.get('dhcp_nobody', ''), '');
  });

  it('the time rules of a gateway stay with it', async () => {
    const rules = require('../src/services/accessRules');
    db.prepare('DELETE FROM access_rules').run();
    rules.createRule({ target_type: 'peer', target_id: pi.peer.id, mode: 'block', schedule: 'Mo-So 00:00-23:59' });
    const file = await copy();
    for (const today of [true, false]) {
      if (!today) db.prepare('DELETE FROM access_rules').run();
      await backup.restoreBackup(file);
      assert.deepEqual(db.prepare('SELECT target_id AS id, mode FROM access_rules').all(), [{ id: pi.peer.id, mode: 'block' }]);
    }
    db.prepare('DELETE FROM access_rules').run();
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
    assert.deepEqual(await preview(file), { keeps: ['nas'], bare: ['pi'], gone: ['pi'], assigns: ['pi'], locked: [], people: [] });
    const r = await backup.restoreBackup(file);
    assert.deepEqual(r.home.bare, ['pi']);
    assert.notEqual(idOf('pi'), pi.peer.id);
    assert.equal(row('SELECT COUNT(*) AS n FROM netwatch_devices').n, 0);
  });

  it('the one that handed out the addresses goes, another one of the home stays: it is noted that perhaps nobody does it', async (t) => {
    const file = await copy();
    file.data.peers = file.data.peers.filter((p) => p.name !== 'pi');
    file.data.gateway_meta = file.data.gateway_meta.filter((m) => m.peer_name !== 'pi');
    t.mock.method(require('../src/services/homeNetwork'), 'homeOf', () => [pi.peer.id, nas.peer.id]);
    await backup.restoreBackup(file);
    const noted = JSON.parse(require('../src/services/settings').get('dhcp_nobody', '[]'));
    assert.deepEqual(noted.map((x) => [x.name, x.rest]), [['pi', [nas.peer.id]]]);
    db.prepare("DELETE FROM settings WHERE key = 'dhcp_nobody'").run();
  });

  it('two with one name in the backup: neither is taken for the other', async () => {
    const file = await copy();
    file.data.peers.push({ ...file.data.peers.find((p) => p.name === 'pi'), public_key: 'zweiter', hostname: null });
    assert.deepEqual(home.look(file.data).keeps, ['nas']);
  });

  it('a device that is no gateway is never one', async () => {
    const file = await copy();
    file.data.peers.find((p) => p.name === 'pi').peer_type = 'regular';
    assert.deepEqual(home.look(file.data), { keeps: ['nas'], bare: [], gone: ['pi'], assigns: ['pi'], locked: [], people: [] });
  });
});

it('every table that hangs on a device says whether it stays', () => {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((x) => x.name)
    .filter((t) => db.pragma(`foreign_key_list(${t})`).some((f) => f.table === 'peers' && f.on_delete === 'CASCADE'));
  assert.deepEqual(tables.sort(), [...home.STAYS, ...home.GOES].sort());
});

it('every sentence is there in both languages', () => {
  for (const l of ['de', 'en']) for (const k of ['keeps', 'bare', 'bare_dhcp', 'gone', 'gone_dhcp', 'done_bare', 'locked', 'people']) assert.ok(require(`../src/i18n/${l}.json`)[`st.bk.home_${k}`], `${l} ${k}`);
});
