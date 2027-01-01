'use strict';

// Restoring a backup and the settings of the home network, which are in no backup (services/backupKeep.js): a gateway that is there
// today and in the backup keeps them, for any other one the page says before that they are missing.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let app, agent, csrf, db, backup, gateways, keepLib, home, pi, nas, kid;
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
  keepLib = require('../src/services/backupKeep');
  home = { look: (d) => { const x = keepLib.look(d); return { ...x.home, locked: x.locked, people: x.people }; } };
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
    file.data.users.push({ ...mia, username: 'ben', created_at: '2020-01-01 00:00:00' });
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
      assert.deepEqual([phone().owner_user_id, profile(), await macs(pi), r.people], [null, 'Kinder', [MAC, MAC2], ['mia']]);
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
  const preview = async (file) => (await agent.post('/api/v1/settings/restore/preview').set('X-CSRF-Token', csrf).attach('backup', Buffer.from(JSON.stringify(file)), 'b.json').expect(200)).body.summary;

  it('the same name alone is not the same gateway: it comes back without, and the page says so before', async () => {
    const file = await copy();
    db.prepare("UPDATE peers SET public_key = 'anderer' WHERE id = ?").run(pi.peer.id);
    db.prepare("UPDATE gateway_meta SET api_token_hash = 'andere' WHERE peer_id = ?").run(pi.peer.id);
    db.prepare("UPDATE peers SET created_at = '2020-01-01 00:00:00' WHERE id = ?").run(pi.peer.id);
    assert.deepEqual((await preview(file)).home, { keeps: ['nas'], bare: ['pi'], gone: ['pi'], assigns: ['pi'] });
    const r = await backup.restoreBackup(file);
    assert.deepEqual(r.home.bare, ['pi']);
    assert.notEqual(idOf('pi'), pi.peer.id);
    // not its rows of today: its devices as they are in the file (backupHome.js)
    assert.equal(row('SELECT COUNT(*) AS n FROM netwatch_devices WHERE ip IS NOT NULL OR online = 1').n, 0);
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

describe('devices, people and entries that are the same today', () => {
  const rules = () => require('../src/services/accessRules');
  const night = new Date('2027-01-06T12:00:00');
  const enc = () => require('../src/utils/crypto').encrypt('x');
  let n = 10;
  const device = (name, key = `key-${name}`, more = {}) => { const e = enc(); const id = Number(db.prepare('INSERT INTO peers (name, public_key, private_key_encrypted, preshared_key_encrypted, allowed_ips, enabled, hostname) VALUES (?, ?, ?, ?, ?, 1, ?)').run(name, key, e, e, `10.8.0.${n++}/32`, more.hostname || null).lastInsertRowid); return id; };
  const entry = (domain, more = {}) => Number(db.prepare('INSERT INTO routes (domain, target_ip, target_port, enabled, route_type, l4_protocol, l4_listen_port) VALUES (?, ?, 80, 1, ?, ?, ?)').run(domain, '10.0.0.2', more.type || 'http', more.type === 'l4' ? 'tcp' : null, more.port || null).lastInsertRowid);
  /** One row with whatever has to be in it */
  const fill = (table, given) => { const cols = db.pragma(`table_info(${table})`).filter((c) => c.name in given || (c.notnull && c.dflt_value === null && !(c.pk && /INT/i.test(c.type)))); db.prepare(`INSERT INTO ${table} (${cols.map((c) => c.name).join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => (c.name in given ? given[c.name] : /INT/i.test(c.type) ? 1 : 'x'))); };
  const closed = (type, id) => rules().createRule({ target_type: type, target_id: id, mode: 'allow', schedule: 'Mo 00:00-00:01' });
  const denied = (type, id) => rules().isDenied(type, id, night);
  const vpn = () => require('../src/services/vpnDns');
  beforeEach(() => { for (const t of ['routes', 'access_rules', 'peer_groups', 'vpn_dns', 'admin_passkeys', 'api_tokens']) db.prepare(`DELETE FROM ${t}`).run(); });

  it('time rules and profiles go on, and the numbers stay', async () => {
    const [d, r, port] = [device('tablet'), entry('a.example.com'), entry(null, { type: 'l4', port: '7000' })];
    for (const [t, id] of [['peer', d], ['route', r], ['route', port]]) closed(t, id);
    const g = Number(db.prepare("INSERT INTO peer_groups (name) VALUES ('Kinder')").run().lastInsertRowid);
    vpn().set({ profiles: [vpn().get().profiles[0], { name: 'Streng', peers: [d], peerGroups: [g], users: [kid] }] });
    await backup.restoreBackup(await copy());
    assert.deepEqual([idOf('tablet'), row("SELECT id FROM routes WHERE domain = 'a.example.com'").id, row("SELECT id FROM routes WHERE route_type = 'l4'").id, row('SELECT id FROM peer_groups').id], [d, r, port, g]);
    assert.deepEqual([denied('peer', d), denied('route', r), denied('route', port), row('SELECT COUNT(*) AS n FROM access_rules').n], [true, true, true, 3]);
    const p = vpn().get().profiles[1];
    assert.deepEqual([p.peers, p.peerGroups, p.users], [[d], [g], [kid]]);
  });

  it('other keys since: the rule, the profile and the lock go to the device that could be it', async () => {
    const d = device('tablet');
    const file = await copy();
    closed('peer', d);
    vpn().set({ profiles: [vpn().get().profiles[0], { name: 'Streng', peers: [d] }] });
    db.prepare("UPDATE peers SET public_key = 'neu', enabled = 0, name = 'anders', created_at = '2020-01-01 00:00:00' WHERE id = ?").run(d); // its address in the VPN is the same
    await backup.restoreBackup(file);
    const now = idOf('tablet');
    assert.notEqual(now, d);
    assert.deepEqual([denied('peer', now), vpn().get().profiles[1].peers, row('SELECT enabled FROM peers WHERE id = ?', now).enabled, row('SELECT COUNT(*) AS n FROM access_rules').n], [true, [now], 0, 1]);
  });

  it('passkeys and connected accounts stay, sign-ins and codes end; role and password come from the file', async () => {
    const u = () => row("SELECT * FROM users WHERE username = 'mia'");
    db.prepare("UPDATE users SET webauthn_user_id = 'handle' WHERE id = ?").run(kid);
    const file = await copy();
    const cols = db.pragma('table_info(admin_passkeys)').filter((c) => c.notnull && c.dflt_value === null && !(c.pk && /INT/i.test(c.type)));
    db.prepare(`INSERT INTO admin_passkeys (${cols.map((c) => c.name).join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => (c.name === 'user_id' ? kid : /INT/i.test(c.type) ? 1 : 'x')));
    const k = db.pragma('table_info(kiosk_pair_codes)').filter((c) => c.notnull && c.dflt_value === null && !(c.pk && /INT/i.test(c.type)));
    db.prepare(`INSERT INTO kiosk_pair_codes (${k.map((c) => c.name).join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...k.map((c) => (c.name === 'user_id' ? kid : /INT/i.test(c.type) ? 1 : 'x')));
    db.prepare("UPDATE users SET role = 'admin', password_hash = 'heute' WHERE id = ?").run(kid);
    assert.equal(keepLib.look(file.data).accounts.passkeys, 1);
    fill('portal_tickets', { user_id: kid });
    await backup.restoreBackup(file);
    assert.deepEqual([u().id, u().role, u().password_hash === 'heute', u().webauthn_user_id], [kid, 'user', false, 'handle']);
    assert.deepEqual([row('SELECT COUNT(*) AS n FROM admin_passkeys WHERE user_id = ?', kid).n, row('SELECT COUNT(*) AS n FROM kiosk_pair_codes').n, row('SELECT COUNT(*) AS n FROM portal_tickets').n], [1, 0, 0]);
  });

  it('fewer rights today than in the backup: nothing to sign in with is taken along', async () => {
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(kid);
    const file = await copy();
    db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(kid);
    fill('admin_passkeys', { user_id: kid });
    await backup.restoreBackup(file);
    assert.deepEqual([row('SELECT role FROM users WHERE id = ?', kid).role, row('SELECT COUNT(*) AS n FROM admin_passkeys').n], ['admin', 0]);
  });

  it('who uses a device stays said, its access comes from the backup', async () => {
    const d = device('tablet');
    fill('api_tokens', { user_id: kid, peer_id: d, token_hash: 'hash-1', name: 'tablet', scopes: '["client"]' });
    const file = await copy();
    db.prepare('INSERT INTO device_users (token_id, user_id) VALUES (?, ?)').run(row('SELECT id FROM api_tokens').id, kid);
    await backup.restoreBackup(file);
    assert.deepEqual(row('SELECT t.token_hash AS h, d.user_id AS u FROM device_users d JOIN api_tokens t ON t.id = d.token_id'), { h: 'hash-1', u: kid });
  });

  it('she is not in the backup: her devices stay in the profile of the VPN, and she is named', async () => {
    const d = device('tablet');
    db.prepare('UPDATE peers SET user_id = ? WHERE id = ?').run(kid, d);
    vpn().set({ profiles: [vpn().get().profiles[0], { name: 'Streng', users: [kid] }] });
    const file = await copy();
    file.data.users = file.data.users.filter((u) => u.username !== 'mia');
    assert.deepEqual(keepLib.look(file.data).people, ['mia']);
    await backup.restoreBackup(file);
    const p = vpn().get().profiles[1];
    assert.deepEqual([p.users, p.peers], [[], [d]]);
  });

  describe('locks, rights and accesses', () => {
    beforeEach(() => { db.prepare("UPDATE users SET enabled = 1 WHERE username = 'admin'").run(); });
    const user = (name, more = {}) => { const u = { username: name, password_hash: 'x', role: 'user', enabled: 1, created_at: `2026-02-0${(n % 9) + 1} 10:00:00`, ...more }; n++; const c = Object.keys(u); return Number(db.prepare(`INSERT INTO users (${c.join(',')}) VALUES (${c.map(() => '?').join(',')})`).run(...c.map((k) => u[k])).lastInsertRowid); };
    const acc = (name) => row('SELECT * FROM users WHERE username = ?', name);
    const look = (f) => backup.getBackupSummary(f);
    const token = (hash, peer, scopes = '["client"]', u = null) => fill('api_tokens', { user_id: u, peer_id: peer, token_hash: hash, name: hash, scopes });
    const tokens = () => db.prepare('SELECT token_hash AS h, scopes AS s, peer_id AS p FROM api_tokens ORDER BY token_hash').all();

    it('nobody would be left who can sign in as administrator: refused before, nothing changes', async () => {
      const file = await copy();
      user('chef', { role: 'admin' });
      db.prepare("UPDATE users SET enabled = 0 WHERE username = 'admin'").run();
      assert.equal(look(file).no_admin, true);
      await assert.rejects(backup.restoreBackup(file), (e) => e.code === 'no_admin');
      assert.deepEqual([acc('admin').enabled, acc('chef').enabled], [0, 1]);
      db.prepare("UPDATE users SET enabled = 1 WHERE username = 'admin'").run();
      assert.equal(look(file).no_admin, false);
      file.data.users.forEach((u) => { if (u.username === 'admin') u.enabled = 0; });
      assert.equal(look(file).no_admin, true);
      const r = await agent.post('/api/v1/settings/restore/preview').set('X-CSRF-Token', csrf).attach('backup', Buffer.from(JSON.stringify(file)), 'b.json').expect(200);
      assert.equal(r.body.summary.no_admin, true);
    });

    it('a locked account stays locked: renamed, in a file without the day it was made, in other letters', async () => {
      const ids = ['eva', 'ute', 'pia'].map((x) => user(x));
      const file = await copy();
      db.prepare(`UPDATE users SET enabled = 0, disabled_reason = 'admin' WHERE id IN (${ids.join()})`).run();
      db.prepare("UPDATE users SET username = 'eva.neu' WHERE username = 'eva'").run();
      db.prepare("UPDATE users SET username = 'PIA' WHERE username = 'pia'").run();
      delete file.data.users.find((u) => u.username === 'ute').created_at;
      assert.deepEqual([look(file).locked.sort(), look(file).unlocked], [['PIA', 'eva.neu', 'ute'], []]);
      await backup.restoreBackup(file);
      assert.deepEqual(['eva', 'ute', 'pia'].map((x) => [acc(x).enabled, acc(x).disabled_reason]), [[0, 'admin'], [0, 'admin'], [0, 'admin']]);
    });

    it('who is locked and is nobody of the file is named', async () => {
      user('eva');
      const d = device('tablet');
      const file = await copy();
      db.prepare("UPDATE users SET enabled = 0, username = 'x', created_at = '2020-01-01' WHERE username = 'eva'").run();
      db.prepare("UPDATE peers SET enabled = 0, name = 'y', public_key = 'neu', allowed_ips = '10.8.0.240/32', created_at = '2020-01-01' WHERE id = ?").run(d);
      assert.deepEqual([look(file).unlocked.sort(), look(file).locked], [['x', 'y'], []]);
      // the file has nobody it could be: they just go
      file.data.users = file.data.users.filter((u) => u.username !== 'eva');
      file.data.peers = file.data.peers.filter((p) => p.name !== 'tablet');
      assert.deepEqual(look(file).unlocked, []);
    });

    it('a device with new keys, name and address since is known by the moment it was made; keys, lock, end and access are those of today', async () => {
      const d = device('tablet');
      db.prepare("UPDATE peers SET created_at = '2026-03-03 03:03:03' WHERE id = ?").run(d);
      token('alt', d, '["full-access"]');
      const file = await copy();
      db.prepare("UPDATE peers SET public_key = 'neu', name = 'anders', expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(d);
      db.prepare('DELETE FROM api_tokens').run();
      token('neu', d, '["client"]');
      await backup.restoreBackup(file);
      assert.deepEqual(row('SELECT id, public_key AS k, expires_at AS e FROM peers WHERE name = ?', 'tablet'), { id: d, k: 'neu', e: '2020-01-01T00:00:00.000Z' });
      assert.deepEqual(tokens(), [{ h: 'neu', s: '["client"]', p: d }]);
      // none today: none comes back
      db.prepare('DELETE FROM api_tokens').run();
      await backup.restoreBackup(file);
      assert.deepEqual(tokens(), []);
    });

    describe('new keys for devices that were all made in the same second', () => {
      const all = (sql) => db.prepare(`UPDATE peers SET ${sql} WHERE peer_type = 'regular'`).run();
      let a, b, file;
      const set = (id, sql) => db.prepare(`UPDATE peers SET ${sql} WHERE id = ?`).run(id);
      const same = async () => { await backup.restoreBackup(file); return [idOf('tablet') === a, idOf('handy') === b]; };
      beforeEach(async () => { [a, b] = [device('tablet'), device('handy')]; all("created_at = '2026-04-04 04:04:04'"); file = await copy(); all("public_key = 'neu' || id"); });
      it('by the name or the address', async () => {
        set(a, "name = 'anders'"); set(b, "allowed_ips = '10.8.0.241/32'");
        assert.deepEqual(await same(), [true, true]);
        assert.deepEqual([row('SELECT public_key AS k FROM peers WHERE id = ?', a).k, row('SELECT public_key AS k FROM peers WHERE id = ?', b).k], [`neu${a}`, `neu${b}`]);
      });
      it('the name of one and the address of another: neither', async () => {
        const [x, y] = [a, b].map((id) => row('SELECT allowed_ips AS i FROM peers WHERE id = ?', id).i);
        set(a, `allowed_ips = '${y}'`); set(b, `allowed_ips = '${x}'`);
        assert.deepEqual(await same(), [false, false]);
      });
      it('a name and address that are there twice, on either side', async () => {
        const e = device('tablet', 'dritt');
        set(e, `created_at = '2026-04-04 04:04:04', allowed_ips = (SELECT allowed_ips FROM peers WHERE id = ${a})`);
        assert.deepEqual(await same(), [false, true]);
      });
      it('two of the file for one of today: neither', async () => {
        set(a, `name = 'handy', allowed_ips = (SELECT allowed_ips FROM peers WHERE id = ${a})`);
        db.prepare('DELETE FROM peers WHERE id = ?').run(b);
        await backup.restoreBackup(file);
        assert.ok(![idOf('tablet'), idOf('handy')].includes(a));
      });
      it('another kind of device', async () => {
        file.data.peers.find((p) => p.name === 'tablet').peer_type = 'gateway';
        assert.deepEqual(await same(), [false, true]);
      });
    });

    it('an end stays the sooner one, and that of a file counts when it is sooner', async () => {
      const [a, b, c] = ['a1', 'b1', 'c1'].map((x) => device(x));
      const set = (id, x) => db.prepare('UPDATE peers SET expires_at = ? WHERE id = ?').run(x, id);
      set(b, '2030-01-01T00:00:00.000Z'); set(c, '2030-01-01T00:00:00.000Z');
      const file = await copy();
      set(a, '2029-01-01T00:00:00.000Z'); set(b, '2031-01-01T00:00:00.000Z'); set(c, null);
      await backup.restoreBackup(file);
      assert.deepEqual([a, b, c].map((id) => row('SELECT expires_at AS e FROM peers WHERE id = ?', id).e.slice(0, 4)), ['2029', '2030', '2030']);
    });

    it('an access without a device: as today, and one that is gone is named', async () => {
      token('werkzeug', null, '["full-access"]'); token('weg', null);
      const file = await copy();
      db.prepare("DELETE FROM api_tokens WHERE token_hash = 'weg'").run();
      db.prepare("UPDATE api_tokens SET scopes = '[\"client\"]'").run();
      assert.deepEqual(look(file).accesses, ['weg']);
      await backup.restoreBackup(file);
      assert.deepEqual(tokens().map((t) => [t.h, t.s]), [['weg', '["client"]'], ['werkzeug', '["client"]']]);
    });

    it('the access of a device whose person has another name today stays hers', async () => {
      const u = user('eva');
      const d = device('tablet');
      token('t', d, '["client"]', u);
      const file = await copy();
      db.prepare("UPDATE users SET username = 'eva.neu' WHERE id = ?").run(u);
      await backup.restoreBackup(file);
      assert.deepEqual(row('SELECT token_hash AS h, user_id AS u FROM api_tokens'), { h: 't', u });
    });

    it('who becomes administrator again, and what is reached from the internet again, is named', async () => {
      user('eva', { role: 'admin' }); user('ute', { role: 'admin' });
      const ids = ['a', 'b', 'c', 'd'].map((x) => entry(`${x}.example.com`));
      db.prepare('UPDATE routes SET external_enabled = 1').run();
      const file = await copy();
      db.prepare("UPDATE users SET role = 'user', username = 'eva.neu' WHERE username = 'eva'").run();
      db.prepare("DELETE FROM users WHERE username = 'ute'").run();
      db.prepare('UPDATE routes SET external_enabled = 0 WHERE id = ?').run(ids[0]);
      db.prepare('UPDATE routes SET enabled = 0 WHERE id = ?').run(ids[1]);
      db.prepare('DELETE FROM routes WHERE id = ?').run(ids[2]);
      const s = look(file);
      assert.deepEqual([s.admins.sort(), s.opens], [['eva', 'ute'], ['a.example.com', 'b.example.com', 'c.example.com']]);
    });

    it('an entry that asks for less than today is named', async () => {
      const ids = ['a', 'b', 'c', 'd', 'e'].map((x) => entry(`${x}.example.com`));
      db.prepare('UPDATE routes SET external_enabled = 1').run();
      db.prepare("INSERT INTO route_auth (route_id, auth_type, password_hash) VALUES (?, 'password', 'x')").run(ids[4]);
      const file = await copy();
      db.prepare("INSERT INTO route_auth (route_id, auth_type, password_hash) VALUES (?, 'password', 'x')").run(ids[0]);
      db.prepare('UPDATE routes SET acl_enabled = 1 WHERE id = ?').run(ids[1]);
      db.prepare('UPDATE routes SET basic_auth_enabled = 1 WHERE id = ?').run(ids[2]);
      assert.deepEqual([look(file).bares, look(file).opens], [['a.example.com', 'b.example.com', 'c.example.com'], []]);
      // not from the internet: nobody gets in by it
      file.data.routes.forEach((r) => { r.external_enabled = 0; });
      assert.deepEqual(look(file).bares, []);
    });

    it('an administrator counts who can sign in: a password, no account of the system, or the passkey that stays', async () => {
      const file = await copy();
      const with_ = (x) => { const f = JSON.parse(JSON.stringify(file)); f.data.users.forEach((u) => Object.assign(u, x)); return look(f).no_admin; };
      assert.deepEqual([with_({}), with_({ password_hash: '' }), with_({ password_hash: '!' }), with_({ system_account: 'household' })], [false, true, true, true]);
      const empty = JSON.parse(JSON.stringify(file)); empty.data.users.forEach((u) => { u.password_hash = ''; });
      await assert.rejects(backup.restoreBackup(empty), (e) => e.code === 'no_admin');
      fill('admin_passkeys', { user_id: acc('admin').id });
      assert.equal(with_({ password_hash: '!' }), false);
    });

    it('a device that is somebody else\'s today: by the file it goes back, but without what it may reach', async () => {
      const [eva, ute] = [user('eva'), user('ute')];
      const [d, other] = [device('tablet'), device('handy')];
      db.prepare('UPDATE peers SET user_id = ?, last_user_id = ?').run(eva, eva);
      const ip = (id) => row('SELECT allowed_ips AS i FROM peers WHERE id = ?', id).i.split('/')[0];
      const r = entry('a.example.com');
      const l = entry('b.example.com');
      db.prepare('UPDATE routes SET acl_enabled = 1 WHERE id = ?').run(r);
      for (const id of [d, other]) db.prepare('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)').run(r, id);
      db.prepare("UPDATE routes SET ip_filter_enabled = 1, ip_filter_mode = 'whitelist', ip_filter_rules = ? WHERE id = ?").run(JSON.stringify([d, other].map((id) => ({ type: 'ip', value: ip(id) }))), l);
      const file = await copy();
      require('../src/services/deviceGrants').assign([d], ute);
      assert.deepEqual(look(file).owners, ['tablet']);
      const reach = (id) => [row('SELECT COUNT(*) AS n FROM route_peer_acl WHERE peer_id = ?', id).n, JSON.parse(row('SELECT ip_filter_rules AS x FROM routes WHERE id = ?', l).x).some((x) => x.value === ip(id))];
      await backup.restoreBackup(file);
      assert.deepEqual([row('SELECT user_id AS u, last_user_id AS l FROM peers WHERE id = ?', d), reach(d), reach(other)], [{ u: eva, l: eva }, [0, false], [1, true]]);
      // nobody's by the file: with whom it was last is not forgotten, so the next person does not get it either
      file.data.peers.find((p) => p.name === 'handy').user_id = null;
      require('../src/services/deviceGrants').assign([other], ute);
      await backup.restoreBackup(file);
      assert.deepEqual([row('SELECT user_id AS u, last_user_id AS l FROM peers WHERE id = ?', other), reach(other)], [{ u: null, l: ute }, [0, false]]);
    });

    it('a number is nobody: what names a person by it goes, or belongs to nobody, when it is somebody else now', async () => {
      const ben = user('ben');
      const file = await copy();
      Object.assign(file.data.users.find((u) => u.username === 'ben'), { username: 'chefin', created_at: '2019-01-01 00:00:00' });
      db.prepare("INSERT INTO notify_user_prefs (user_id) VALUES (?)").run(ben);
      fill('remote_recordings', { user_id: ben });
      fill('plugin_media', { owner_user_id: ben });
      db.prepare("INSERT OR REPLACE INTO notify_rules (event_id, recipients) VALUES ('x', ?)").run(JSON.stringify({ admins: true, users: [ben, kid] }));
      db.prepare("INSERT INTO home_internet (user_id, kind, until_at, created_at) VALUES (?, 'extend', ?, 1)").run(ben, Date.now() + 3600000);
      await backup.restoreBackup(file);
      assert.equal(acc('chefin').id, ben);
      assert.deepEqual([row('SELECT COUNT(*) AS n FROM notify_user_prefs WHERE user_id = ?', ben).n, row('SELECT user_id AS u FROM remote_recordings').u, row('SELECT owner_user_id AS u FROM plugin_media').u, JSON.parse(row("SELECT recipients AS r FROM notify_rules WHERE event_id = 'x'").r).users, row('SELECT COUNT(*) AS n FROM home_internet').n], [0, null, null, [kid], 0]);
      for (const t of ['remote_recordings', 'plugin_media']) db.prepare(`DELETE FROM ${t}`).run();
    });

    it('more time goes to who is surely the same only, a pause by the name as well', async () => {
      user('ben');
      const file = await copy();
      db.prepare("DELETE FROM users WHERE username = 'ben'").run();
      const now = user('ben');
      for (const k of ['extend', 'pause']) db.prepare('INSERT INTO home_internet (user_id, kind, until_at, created_at) VALUES (?, ?, ?, 1)').run(now, k, Date.now() + 3600000);
      await backup.restoreBackup(file);
      assert.deepEqual(db.prepare('SELECT user_id AS u, kind AS k FROM home_internet').all(), [{ u: acc('ben').id, k: 'pause' }]);
    });
  });

  it('an account made anew under an old name is not the old one', async () => {
    const file = await copy();
    db.prepare('DELETE FROM users WHERE id = ?').run(kid);
    const other = (await require('../src/services/users').create({ username: 'mia', password: 'MiaPass123!y', role: 'user' })).id;
    const k = db.pragma('table_info(admin_passkeys)').filter((c) => c.notnull && c.dflt_value === null && !(c.pk && /INT/i.test(c.type)));
    db.prepare(`INSERT INTO admin_passkeys (${k.map((c) => c.name).join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...k.map((c) => (c.name === 'user_id' ? other : /INT/i.test(c.type) ? 1 : 'x')));
    await backup.restoreBackup(file);
    assert.deepEqual([row("SELECT id FROM users WHERE username = 'mia'").id, row('SELECT COUNT(*) AS n FROM admin_passkeys').n], [kid, 0]);
  });

  it('who is locked today stays locked', async () => {
    const d = device('tablet');
    const file = await copy();
    db.prepare("UPDATE peers SET enabled = 0, off_reason = 'admin' WHERE id = ?").run(d);
    db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(kid);
    assert.deepEqual(keepLib.look(file.data).locked.sort(), ['mia', 'tablet']);
    await backup.restoreBackup(file);
    assert.deepEqual([row('SELECT enabled, off_reason FROM peers WHERE id = ?', d), row('SELECT enabled FROM users WHERE id = ?', kid).enabled], [{ enabled: 0, off_reason: 'admin' }, 0]);
  });

  it('the links that share an entry stay with it', async () => {
    const r = entry('a.example.com');
    const k = db.pragma('table_info(route_auth_share_links)').filter((c) => c.notnull && c.dflt_value === null && !(c.pk && /INT/i.test(c.type)));
    db.prepare(`INSERT INTO route_auth_share_links (${k.map((c) => c.name).join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...k.map((c) => (c.name === 'route_id' ? r : /INT/i.test(c.type) ? 1 : 'x')));
    await backup.restoreBackup(await copy());
    assert.equal(row('SELECT COUNT(*) AS n FROM route_auth_share_links WHERE route_id = ?', r).n, 1);
  });

  it('a file without people: those of today are not touched', async () => {
    const file = await copy();
    delete file.data.users;
    await backup.restoreBackup(file);
    assert.equal(row("SELECT id FROM users WHERE username = 'mia'").id, kid);
  });
});

it('every table says what a restore does with it, and what hangs on somebody else cannot be forgotten', () => {
  const all = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((x) => x.name);
  const said = Object.values(keepLib.TABLES).flat();
  assert.deepEqual([...said].sort(), all.sort());
  // and whoever names a person by number
  const { file, goes, bridges } = keepLib.TABLES;
  const named = Object.values(keepLib.PEOPLE).flatMap((t) => Object.entries(t).flatMap(([name, cols]) => cols.map((c) => `${name}.${c}`)));
  for (const t of all.filter((x) => x === 'api_tokens' || ![...file, ...goes, ...bridges].includes(x))) {
    const keys = db.pragma(`foreign_key_list(${t})`).map((f) => f.from);
    for (const c of db.pragma(`table_info(${t})`)) if (/INT/i.test(c.type) && /(^|_)user_id$|_by$/.test(c.name) && !keys.includes(c.name) && !(t === 'mcp_requests' && c.name === 'replaced_by')) assert.ok(named.includes(`${t}.${c.name}`), `${t}.${c.name}`);
  }
  const hangs = all.filter((t) => db.pragma(`foreign_key_list(${t})`).some((f) => ['peers', 'users', 'routes', 'peer_groups'].includes(f.table) && f.on_delete === 'CASCADE'));
  for (const t of hangs) assert.ok(!keepLib.TABLES.alone.includes(t), t);
});

it('every sentence is there in both languages', () => {
  for (const l of ['de', 'en']) for (const k of ['keeps', 'bare', 'bare_dhcp', 'gone', 'gone_dhcp', 'done_bare', 'locked', 'people']) assert.ok(require(`../src/i18n/${l}.json`)[`st.bk.home_${k}`], `${l} ${k}`);
  for (const l of ['de', 'en']) for (const k of ['keeps_accounts', 'done_accounts']) assert.ok(require(`../src/i18n/${l}.json`)[`st.bk.${k}`], `${l} ${k}`);
});
