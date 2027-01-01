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
let agent, csrf, db, backup, dns, features, trials, a, b, c, mia;

const copy = async () => JSON.parse(JSON.stringify(await backup.createBackup()));
const of = (file, name) => file.data.home.gateways.find((g) => g.gateway === name);
/** What is set up at home today, whatever the numbers of people */
const today = () => JSON.stringify(['gateway_dns', 'gateway_features', 'netwatch_devices'].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()));

before(async () => {
  ({ agent } = await setup());
  csrf = require('./helpers/setup').getCsrf();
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
  });
});

describe('a restore', () => {
  const home = () => require('../src/services/backupHome');
  const choice = () => require('../src/services/homeChoice');
  const t = (k, p = {}) => String(require('../src/i18n/de.json')[k] || k).replace(/\{\{(\w+)\}\}/g, (_, x) => p[x] ?? '');
  const say = (l) => l.map((x) => require('../src/services/homeChoiceText').sentence(x, t));
  const person = (name) => (db.prepare('SELECT id FROM users WHERE username = ?').get(name) || {}).id;
  const rowOf = (mac, gw = a) => db.prepare('SELECT * FROM netwatch_devices WHERE peer_id = ? AND mac = ?').get(gw, mac);
  const prof = (id, name) => dns.get(id).profiles.find((p) => p.name === name);
  const inProfile = (id, mac) => (dns.get(id).profiles.find((p) => p.id === dns.assignment(id, dns.get(id), dns.devicesOf(id)).get(mac)) || {}).name || null;
  const picks = (file) => home().look(file.data).homes.map((h) => ({ key: h.key, digest: h.digest }));
  let then; // the file of the first tests, before anything changed
  /** Somebody changed it since: the filter is off, other times and exceptions, the tablet belongs to anna */
  const change = () => {
    dns.setGeneral(a, { enabled: false, allowAll: ['neu.example.com'], upstream: { provider: 'quad9' } });
    dns.updateProfile(a, prof(a, 'Kinder').id, { schedules: [{ ...TIMES, from: '18:00' }], lists: ['ads', 'adult', 'gambling'] });
    dns.createProfile(a, { name: 'Gäste', lists: [] });
    require('../src/services/netwatch').update(a, rowOf(TABLET).id, { name: 'Tablet neu', ownerUserId: person('anna') });
  };
  before(async () => { await require('../src/services/users').create({ username: 'anna', password: 'AnnaPass123!x', role: 'user' }); dns.setGeneral(a, { enabled: true }); then = await copy(); });

  it('not chosen: all stays as it is today; the backup made before it has the state of today', async () => {
    change();
    const auto = require('../src/services/autobackup');
    const r = await backup.restoreBackup(then, { before: auto.runBeforeRestore });
    assert.deepEqual(r.home_put, { homes: [], fresh: [], left: [], decide: [], joined: [] });
    assert.deepEqual([dns.get(a).allowAll, dns.get(a).profiles.map((p) => p.name).slice(1), rowOf(TABLET).name], [['neu.example.com'], ['Kinder', 'Gäste'], 'Tablet neu']);
    const made = JSON.parse(fs.readFileSync(path.join(auto.BACKUP_DIR, r.backup), 'utf8'));
    assert.deepEqual([of(made, 'pi-keller').filter.on, of(made, 'pi-keller').devices[0].name], [false, 'Tablet neu']);
  });

  it('what changes is said before, also what opens by it and whose a device is', async () => {
    const c = home().look(then.data);
    assert.deepEqual([c.homes.map((h) => h.names), c.fresh, c.homes[0].same], [[['pi-keller', 'pi-dachboden']], [], false]);
    const lines = [...say(c.homes[0].filter), ...say(c.homes[0].devices)];
    for (const x of ['Ausnahme neu.example.com fällt weg', 'schule.example.com ist immer erlaubt']) assert.ok(lines.some((l) => l === x), `${x}\n${lines.join('\n')}`);
    for (const x of [/Profil „Gäste“ fällt weg/, /Kinder.*nicht mehr gesperrt/, /gehört nicht mehr anna, sondern mia/]) assert.ok(lines.some((l) => x.test(l)), `${x}\n${lines.join('\n')}`);
    assert.ok(!lines.some((l) => /geht an|geht aus|\{\{|gwh\./.test(l)), lines.join('\n'));
    assert.equal(c.homes[0].renamed, 1);
  });

  it('chosen: profiles and devices as in the file on every gateway of the home, on or off as today, and back for a week', async () => {
    const r = await backup.restoreBackup(then, { homes: picks(then) });
    assert.deepEqual([r.home_put.homes.sort(), r.home_put.left, r.missing.filter((m) => m.what === 'home')], [['pi-dachboden', 'pi-keller'], [], []]);
    for (const id of [a, b]) {
      assert.deepEqual([dns.get(id).enabled, dns.get(id).allowAll, dns.get(id).upstream.url, dns.get(id).profiles.slice(1).map((p) => p.name)], [false, ['schule.example.com'], DOH, ['Kinder']]);
      assert.deepEqual([prof(id, 'Kinder').schedules[0].from, prof(id, 'Kinder').users, inProfile(id, TABLET)], ['20:00', [person('mia')], 'Kinder']);
    }
    assert.deepEqual([rowOf(TABLET).name, rowOf(TABLET).owner_user_id, rowOf(SEEN) !== undefined], ['Tablet', person('mia'), true]);
    assert.ok(home().look(then.data).homes[0].same, 'nothing more to choose');
    // address assignment, house failover and backup line are as they were
    assert.deepEqual([features.get(a).dhcp.stage, features.get(a).house.stage, features.get(a).uplink.enabled], ['on', 'on', true]);
    const back = choice().replacedView(a);
    assert.deepEqual([back.sides.length, /Sicherung|backup/.test(back.by)], [1, true]);
    choice().restore(a, back.sides[0].id, back.at, {});
    assert.deepEqual([dns.get(b).allowAll, dns.get(b).profiles.slice(1).map((p) => p.name), rowOf(TABLET).owner_user_id], [['neu.example.com'], ['Kinder', 'Gäste'], person('anna')]);
  });

  it('whose it was is locked today: that device stays as it is, and is named', async () => {
    db.prepare("UPDATE users SET enabled = 0 WHERE username = 'mia'").run();
    const r = await backup.restoreBackup(then, { homes: picks(then) });
    assert.deepEqual([r.home_put.left, rowOf(TABLET).owner_user_id, db.prepare("SELECT enabled FROM users WHERE username = 'mia'").get().enabled], [['Tablet'], person('anna'), 0]);
    db.prepare("UPDATE users SET enabled = 1 WHERE username = 'mia'").run();
  });

  it('the home is not that of the preview any more: nothing goes in at all', async () => {
    const peers = db.prepare('SELECT COUNT(*) AS n FROM peers').get().n;
    const was = today();
    const file = JSON.parse(JSON.stringify(then)); file.data.peers = file.data.peers.filter((p) => p.name !== 'pi-neu');
    await assert.rejects(backup.restoreBackup(file, { homes: [{ key: 'pi-weg', digest: 'x' }] }), (e) => e.code === 'home_changed' && e.applied === false);
    assert.deepEqual([db.prepare('SELECT COUNT(*) AS n FROM peers').get().n, today()], [peers, was]);
  });

  it('two gateways that were set up differently then: each has its own again, and it is asked; an address sealed with another key: the provider stays', async () => {
    const file = JSON.parse(JSON.stringify(then));
    of(file, 'pi-dachboden').filter.allowAll = ['anders.example.com'];
    const h = home().look(file.data).homes[0];
    assert.ok(h.unclear && say(h.filter).includes('anders.example.com ist immer erlaubt'), say(h.filter).join('\n'));
    const on = [a, b].map((id) => dns.get(id).enabled);
    await backup.restoreBackup(file, { homes: picks(file) });
    assert.deepEqual([dns.get(a).allowAll, dns.get(b).allowAll, [a, b].map((id) => dns.get(id).enabled)], [['schule.example.com'], ['anders.example.com'], on]);
    require('../src/services/gatewayOps').reconcileHomes();
    assert.deepEqual([dns.get(a).allowAll, dns.get(b).allowAll, !!choice().open(a)], [['schule.example.com'], ['anders.example.com'], true]);
    assert.ok(home().look(file.data).homes[0].same);
    const other = JSON.parse(JSON.stringify(then));
    for (const g of other.data.home.gateways) if (g.filter) g.filter.upstream.url_enc = `${'0'.repeat(24)}:${'0'.repeat(32)}:00`;
    const provider = dns.get(a).upstream;
    assert.equal(home().look(other.data).homes[0].url_lost, true);
    await backup.restoreBackup(other, { homes: picks(other) });
    assert.deepEqual([dns.get(a).upstream, dns.get(a).allowAll], [provider, ['schule.example.com']]);
  });

  it('gateways that do not exist today get filter and devices, and the filter is off', async () => {
    db.prepare("DELETE FROM peers WHERE peer_type = 'gateway'").run();
    for (const x of ['netwatch_devices', 'gateway_dns']) db.prepare(`DELETE FROM ${x}`).run();
    db.prepare('DELETE FROM gateway_features').run();
    const c = home().look(then.data);
    assert.deepEqual([c.homes, c.fresh.sort(), c.on.sort()], [[], ['pi-dachboden', 'pi-keller'], ['pi-dachboden', 'pi-keller']]);
    const r = await backup.restoreBackup(then);
    assert.deepEqual([r.home_put.fresh.sort(), r.home_put.decide], [['pi-dachboden', 'pi-keller'], ['pi-keller']]);
    for (const name of ['pi-keller', 'pi-dachboden']) {
      const id = db.prepare('SELECT id FROM peers WHERE name = ?').get(name).id;
      assert.deepEqual([dns.get(id).enabled, dns.get(id).allowAll, prof(id, 'Kinder').users, features.get(id).dhcp.stage], [false, ['schule.example.com'], [person('mia')], 'off']);
    }
    a = db.prepare("SELECT id FROM peers WHERE name = 'pi-keller'").get().id;
    b = db.prepare("SELECT id FROM peers WHERE name = 'pi-dachboden'").get().id;
    assert.deepEqual([rowOf(TABLET).name, rowOf(TABLET).owner_user_id, rowOf(TABLET).online, rowOf(PRINTER).guest], ['Tablet', person('mia'), 0, 1]);
  });

  it('a file without it, or with something else there: as before', async () => {
    const was = today();
    for (const x of [undefined, null, 'x', [], { gateways: 'x' }, { version: 9, gateways: [{ gateway: 'pi-keller', filter: {} }] }, { version: 1, gateways: [null, { gateway: 5 }, { gateway: 'pi-keller', filter: 'x', devices: 'x' }] }]) {
      const file = await copy();
      if (x === undefined) delete file.data.home; else file.data.home = x;
      assert.deepEqual(home().look(file.data), { homes: [], fresh: [], joins: [], on: [] });
      await backup.restoreBackup(file);
      assert.equal(today().replace(/"owner_user_id":\d+|\\"users\\":\[\d+\]/g, ''), was.replace(/"owner_user_id":\d+|\\"users\\":\[\d+\]/g, ''));
    }
    const odd = await copy();
    odd.data.home = { version: 1, gateways: [{ gateway: 'pi-keller', filter: { profiles: [null, { name: 'x', people: 'x', macs: [{}] }], upstream: 5, allowAll: { a: 1 } }, devices: [null, { mac: 'x' }, { mac: TABLET, name: 7, person: {}, guest: 'x' }] }] };
    // names an ordinary object would answer to
    const proto = JSON.parse('{"__proto__":{"polluted":1},"gateway":"__proto__","filter":{"__proto__":{"enabled":true},"profiles":[{"id":"__proto__","name":"constructor","people":["__proto__","toString"],"macs":["__proto__"]}]},"devices":[{"mac":"__proto__","name":"x"}]}');
    odd.data.home.gateways.push(proto, { ...proto, gateway: 'constructor' }, { ...proto, gateway: 'pi-dachboden' });
    odd.data.home.homes = [['__proto__', 'pi-keller'], 'x', null];
    await backup.restoreBackup(odd, { homes: picks(odd) });
    assert.equal({}.polluted, undefined);
  });

  it('through the page: the preview in sentences, the choice, and a choice that cannot be read', async () => {
    dns.setGeneral(a, { allowAll: [] });
    const file = Buffer.from(JSON.stringify(then));
    const c = (await agent.post('/api/v1/settings/restore/preview').set('X-CSRF-Token', csrf).attach('backup', file, 'b.json').expect(200)).body.summary.home_choice;
    assert.ok(c.homes[0].filter.some((l) => l.text.split(' ')[0] === 'schule.example.com' && l.warn === true), JSON.stringify(c));
    const send = async (homes) => {
      const token = await require('./helpers/confirm').confirmToken(agent, csrf, 'POST', '/api/v1/settings/restore');
      const r = await agent.post('/api/v1/settings/restore').set('X-CSRF-Token', csrf).set('X-GC-Confirm', token).field('homes', homes).attach('backup', file, 'b.json');
      if (r.body.csrfToken) csrf = r.body.csrfToken;
      return r;
    };
    for (const x of ['kein json', '{"a":1}', '[5]', '["pi-keller"]', '[{"key":5,"digest":"x"}]', '[{"key":"x"}]']) assert.equal((await send(x)).status, 400, x);
    const gone = await send('[{"key":"pi-weg","digest":"x"}]');
    assert.deepEqual([gone.status, gone.body.code], [409, 'home_changed']);
    const r = await send(JSON.stringify([{ key: c.homes[0].key, digest: c.homes[0].digest }]));
    assert.deepEqual([r.status, r.body.restored.home_put.homes.sort()], [200, ['pi-dachboden', 'pi-keller']], JSON.stringify(r.body));
    assert.deepEqual(dns.get(a).allowAll, ['schule.example.com']);
  });

  it('the page has the words, and the server says the same as the gateway page', () => {
    const js = fs.readFileSync(path.join(__dirname, '../public/js/settings.js'), 'utf8');
    for (const l of ['de', 'en']) {
      const words = require(`../src/i18n/${l}.json`);
      for (const k of ['title', 'lead', 'same', 'keep', 'keep_d', 'take', 'take_d', 'filter', 'devices', 'rest', 'rest_d', 'filter_none', 'profiles', 'unclear', 'url_lost', 'renamed_1', 'renamed_n', 'added_1', 'added_n', 'devices_none', 'back', 'more', 'fresh', 'warn', 'done', 'done_fresh', 'left', 'changed', 'by', 'was']) assert.ok(words[`st.bk.hm.${k}`], `${l} ${k}`);
      for (const k of js.match(/st\.bk\.hm\.[a-z_]+(?=')/g)) assert.ok(words[k] || /[._]$/.test(k), `${l} ${k}`);
    }
  });
});
