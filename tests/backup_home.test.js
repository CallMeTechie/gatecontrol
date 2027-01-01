'use strict';

// The settings of the home network in a backup (services/backupHome.js): by name and MAC address, without passwords and keys, and
// without what only is so right now. Put in, they are not used yet: everything at home stays as it is today.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, teardown } = require('./helpers/setup');

const TABLET = '3c:22:fb:20:00:01';
const PRINTER = '3c:22:fb:20:00:02';
const SEEN = '3c:22:fb:20:00:03';
const DOH = 'https://dns.example.com/kennung-abc123';
const AUTH = 'Geheim12';
const TIMES = { days: [1, 2, 3, 4, 5], from: '20:00', to: '07:00', block: 'all', categories: [], allowAlways: [] };
let db, backup, dns, features, trials, a, b, c, mia;

const copy = async () => JSON.parse(JSON.stringify(await backup.createBackup()));
const of = (file, name) => file.data.home.gateways.find((g) => g.gateway === name);
/** What is set up at home today, whatever the numbers of people */
const today = () => JSON.stringify(['gateway_dns', 'gateway_features', 'netwatch_devices'].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()));

before(async () => {
  await setup();
  db = require('../src/db/connection').getDb();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10, api_tokens: true, vpn_peers: -1, http_routes: -1 });
  const gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async () => {};
  require('../src/services/peers').rewriteWgConfig = async () => {};
  require('../src/services/routes').syncToCaddy = async () => {};
  backup = require('../src/services/backup');
  dns = require('../src/services/homeDns');
  features = require('../src/services/gatewayFeatures');
  trials = require('../src/services/netTrial');
  [a, b, c] = [(await gateways.createGateway({ name: 'pi-keller' })).peer.id, (await gateways.createGateway({ name: 'pi-dachboden' })).peer.id, (await gateways.createGateway({ name: 'pi-neu' })).peer.id];
  const pool = require('../src/services/gatewayPool');
  const p = pool.createPool({ name: 'Zuhause', mode: 'failover', failback_cooldown_s: 60, outage_message: null });
  [a, b].forEach((id, i) => pool.addMember(p, id, 100 + i));
  mia = (await require('../src/services/users').create({ username: 'mia', password: 'MiaPass123!x', role: 'user' })).id;
  const dev = db.prepare(`INSERT INTO netwatch_devices (peer_id, mac, ip, hostname, online, first_seen, last_seen, ports, name, owner_user_id, status, guest, decided_at, created_at, updated_at)
    VALUES (?, ?, '192.0.2.77', 'rechnername', 1, 1, 1, '[443]', ?, ?, ?, ?, ?, 1, 1)`);
  const tablet = Number(dev.run(a, TABLET, 'Tablet', mia, 'known', 0, 1000).lastInsertRowid);
  dev.run(a, PRINTER, 'Drucker', null, 'watch', 1, 2000);
  dev.run(a, SEEN, null, null, 'known', 0, null);
  dns.setGeneral(a, { enabled: true, allowAll: ['schule.example.com'], upstream: { provider: 'custom', url: DOH, fallbackRouter: true } });
  dns.createProfile(a, { name: 'Kinder', users: [mia], devices: [tablet], lists: ['ads', 'adult'], schedules: [TIMES] });
  const now = features.get(a);
  db.prepare('INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, 1) ON CONFLICT(peer_id) DO UPDATE SET settings = excluded.settings').run(a, JSON.stringify({ ...now,
    uplink: { enabled: true, router: '198.51.100.1', prefix: 24, address: '198.51.100.9', addressAuto: false, limitMb: 700, testAt: 5 },
    dhcp: { stage: 'on', rangeStart: '192.0.2.100', rangeEnd: '192.0.2.150', excludes: [], leaseKnownH: 48, leaseNewH: 6, dns: 'auto', reservations: [{ mac: PRINTER, ip: '192.0.2.20', name: 'Drucker' }],
      net: { subnet: '192.0.2.0/24', router: '192.0.2.1', self: '192.0.2.2' }, gen: 4, stageAt: 99, ha: { standby: { id: b, self: '192.0.2.3' }, at: 7 } },
    house: { stage: 'on', vip: '192.0.2.5', members: [a, b], devices: [{ mac: TABLET, ip: '192.0.2.30', name: 'Tablet' }], limitMb: 900, vrid: 77, auth: AUTH, gen: 3 } }));
});
after(() => { trials.stop(); teardown(); });

describe('settings of the home network in a backup', () => {
  it('filter, devices, address assignment, house failover and backup line, by name and MAC address', async () => {
    const file = await copy();
    assert.deepEqual(file.data.home.homes, [['pi-keller', 'pi-dachboden']]);
    const g = of(file, 'pi-keller');
    const kids = g.filter.profiles.find((p) => p.name === 'Kinder');
    assert.deepEqual([g.filter.on, g.filter.allowAll, kids.people, kids.macs, kids.lists, kids.schedules.length, 'users' in kids, 'devices' in kids], [true, ['schule.example.com'], ['mia'], [TABLET], ['ads', 'adult'], 1, false, false]);
    assert.equal(require('../src/utils/crypto').decrypt(g.filter.upstream.url_enc), DOH);
    assert.deepEqual(g.devices, [{ mac: TABLET, name: 'Tablet', person: 'mia', guest: false, watch: false, decided_at: 1000 }, { mac: PRINTER, name: 'Drucker', person: null, guest: true, watch: true, decided_at: 2000 }]);
    assert.deepEqual([g.dhcp.on, g.dhcp.subnet, g.dhcp.rangeStart, g.dhcp.leaseNewH, g.dhcp.reservations.map((r) => r.ip), g.dhcp.standby, g.dhcp.backup], [true, '192.0.2.0/24', '192.0.2.100', 6, ['192.0.2.20'], 'pi-dachboden', null]);
    assert.deepEqual([g.house.on, g.house.vip, g.house.members, g.house.devices.map((d) => d.mac), g.house.limitMb], [true, '192.0.2.5', ['pi-keller', 'pi-dachboden'], [TABLET], 900]);
    assert.deepEqual(g.uplink, { on: true, router: '198.51.100.1', prefix: 24, address: '198.51.100.9', addressAuto: false, testIntervalMin: 30, limitMb: 700 });
    assert.equal(of(file, 'pi-neu'), undefined, 'never set up: not there');
  });

  it('no password, no key, and nothing of what only is so right now', async () => {
    const text = JSON.stringify((await copy()).data.home);
    for (const x of [AUTH, 'kennung-abc123', 'rechnername', '192.0.2.77', 'vrid', 'auth', 'gen"', 'stageAt', 'testAt', 'online', 'ports', 'last_seen', 'lease"', SEEN, '"id":' + a]) assert.ok(!text.includes(x), x);
  });

  it('questions about the home that only hold here are not in it, nor the address of a DNS provider in the clear; those of a file are not taken', async () => {
    const settings = require('../src/services/settings');
    const keys = ['home_choice', 'dhcp_nobody', 'dhcp_twice'];
    for (const k of keys) settings.set(k, JSON.stringify({ x: DOH }));
    const file = await copy();
    assert.deepEqual(file.data.settings.filter((s) => keys.includes(s.key)), []);
    assert.ok(!JSON.stringify(file).includes('kennung-abc123'));
    for (const k of keys) file.data.settings.push({ key: k, value: 'aus der Datei' });
    await backup.restoreBackup(JSON.parse(JSON.stringify(file)));
    for (const k of keys) assert.equal(settings.get(k, null), JSON.stringify({ x: DOH }), k);
    db.prepare(`DELETE FROM settings WHERE key IN (${keys.map(() => '?').join(',')})`).run(...keys);
    await backup.restoreBackup(file);
    for (const k of keys) assert.equal(settings.get(k, null), null, k);
  });

  it('a change on trial: the value from before', async () => {
    await trials.run({ place: 'gateway_dns', gateway: a, userId: mia, change: async () => dns.setGeneral(a, { enabled: false }) });
    assert.equal(dns.get(a).enabled, false);
    assert.equal(of(await copy(), 'pi-keller').filter.on, true);
    trials.dropAll();
    assert.equal(dns.get(a).enabled, true);
  });

  it('it cannot be read: the backup is there without it, and says so', async (t) => {
    t.mock.method(require('../src/services/backupHome'), 'exportHome', () => { throw new Error('probe'); });
    const file = await copy();
    assert.deepEqual([file.data.home, file.plugins_incomplete.map((x) => x.id)], [null, ['gc:home']]);
    assert.deepEqual(backup.getBackupSummary(file).home_saved, []);
  });
});

describe('a restore', () => {
  it('does not use it: all stays as it is today, and the page can say that it is in the file', async () => {
    const file = await copy();
    dns.setGeneral(a, { enabled: false, allowAll: ['neu.example.com'] });
    db.prepare("UPDATE netwatch_devices SET name = 'Tablet neu' WHERE mac = ?").run(TABLET);
    const was = today();
    const s = backup.getBackupSummary(file);
    assert.deepEqual([s.home_saved.sort(), s.home.keeps.sort()], [['pi-dachboden', 'pi-keller'], ['pi-dachboden', 'pi-keller', 'pi-neu']]);
    const auto = require('../src/services/autobackup');
    const r = await backup.restoreBackup(file, { before: auto.runBeforeRestore });
    assert.equal(today(), was);
    // the backup made before it has it as well: the state of today
    const made = JSON.parse(fs.readFileSync(path.join(auto.BACKUP_DIR, r.backup), 'utf8'));
    assert.deepEqual([of(made, 'pi-keller').filter.on, of(made, 'pi-keller').devices[0].name], [false, 'Tablet neu']);
  });

  it('a file without it, or with something else there: as before', async () => {
    const was = today();
    for (const x of [undefined, null, 'x', [], { gateways: 'x' }, { version: 9, gateways: [null, { gateway: 5 }, {}] }]) {
      const file = await copy();
      if (x === undefined) delete file.data.home; else file.data.home = x;
      assert.deepEqual(backup.getBackupSummary(file).home_saved, []);
      await backup.restoreBackup(file);
      assert.equal(today(), was);
    }
  });

  it('the page has the words', () => {
    const js = fs.readFileSync(path.join(__dirname, '../public/js/settings.js'), 'utf8');
    for (const k of ['home_saved', 'home_keeps', 'home_keeps_now']) { assert.ok(js.includes(`'st.bk.${k}'`), k); for (const l of ['de', 'en']) assert.ok(require(`../src/i18n/${l}.json`)[`st.bk.${k}`], `${l} ${k}`); }
  });
});
