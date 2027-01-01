'use strict';

// A backup chosen for a home network (services/backupHome.js), in homes that are not as simple as one gateway and one filter: somebody
// who is locked, gateways that were apart, an open question which filter holds, devices that are only named in a profile, and a home
// that changed between the preview and the restore. What is shown is what happens, and where it was not chosen nothing changes.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown } = require('./helpers/setup');

const [TABLET, CONSOLE] = ['3c:22:fb:20:00:01', '3c:22:fb:20:00:02'];
const TIMES = { days: [1, 2, 3, 4, 5], from: '20:00', to: '07:00', block: 'all', categories: [], allowAlways: [] };
let db, backup, dns, pool, a, b, group;
const home = () => require('../src/services/backupHome');
const choice = () => require('../src/services/homeChoice');
const copy = async () => JSON.parse(JSON.stringify(await backup.createBackup()));
const picks = (file, name) => home().look(file.data).homes.filter((h) => !name || h.names.includes(name)).map((h) => ({ key: h.key, digest: h.digest }));
const restore = (file, homes = picks(file)) => backup.restoreBackup(JSON.parse(JSON.stringify(file)), { homes });
const t = (k, p = {}) => String(require('../src/i18n/de.json')[k] || k).replace(/\{\{(\w+)\}\}/g, (_, x) => p[x] ?? '');
const said = (file) => home().look(file.data).homes.flatMap((h) => [...h.filter, ...h.devices]).map((x) => require('../src/services/homeChoiceText').sentence(x, t));
const userId = (name) => (db.prepare('SELECT id FROM users WHERE username = ?').get(name) || {}).id;
const rowOf = (gw, mac) => db.prepare('SELECT * FROM netwatch_devices WHERE peer_id = ? AND mac = ?').get(gw, mac);
const prof = (gw, name) => dns.get(gw).profiles.find((p) => p.name === name);
const where = (gw, mac) => { const s = dns.get(gw); return (s.profiles.find((p) => p.id === dns.assignment(gw, s, dns.devicesOf(gw)).get(mac)) || s.profiles[0]).name; };
const together = (...ids) => { db.prepare('DELETE FROM gateway_pool_members').run(); ids.forEach((id, i) => pool.addMember(group, id, 100 + i)); };
const wait = () => new Promise((r) => { setTimeout(r, 5); });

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
  pool = require('../src/services/gatewayPool');
  for (const u of ['mia', 'anna']) await require('../src/services/users').create({ username: u, password: 'Probe-Pass-123', role: 'user' });
  [a, b] = [(await gateways.createGateway({ name: 'pi-keller' })).peer.id, (await gateways.createGateway({ name: 'pi-dachboden' })).peer.id];
});
after(() => teardown());
beforeEach(() => {
  for (const x of ['netwatch_devices', 'gateway_dns', 'gateway_pools']) db.prepare(`DELETE FROM ${x}`).run();
  db.prepare("DELETE FROM settings WHERE key IN ('home_choice', 'home_from_backup')").run();
  db.prepare('UPDATE users SET enabled = 1').run();
  group = pool.createPool({ name: 'Zuhause', mode: 'failover', failback_cooldown_s: 60, outage_message: null });
  together(a, b);
  const dev = db.prepare("INSERT INTO netwatch_devices (peer_id, mac, name, owner_user_id, status, decided_at, online, first_seen, last_seen, created_at, updated_at) VALUES (?, ?, ?, ?, 'known', ?, 1, 1, 1, 1, 1)");
  dev.run(a, TABLET, 'Tablet', userId('mia'), 1000);
  dev.run(a, CONSOLE, null, null, null);
  dns.setGeneral(a, { enabled: true, allowAll: ['schule.example.com'] });
  dns.createProfile(a, { name: 'Kinder', users: [userId('mia')], lists: ['ads', 'adult'], schedules: [TIMES] });
});

describe('a backup chosen for a home', () => {
  it('somebody who is locked today stays in the profile, and no device is given to or taken from them', async () => {
    const file = await copy();
    dns.setGeneral(a, { allowAll: [] });
    db.prepare("UPDATE users SET enabled = 0 WHERE username = 'mia'").run();
    assert.ok(!said(file).some((x) => /mia/.test(x)), said(file).join('\n'));
    const r = await restore(file);
    assert.deepEqual([prof(a, 'Kinder').users, where(a, TABLET), rowOf(a, TABLET).owner_user_id, dns.get(a).allowAll], [[userId('mia')], 'Kinder', userId('mia'), ['schule.example.com']]);
    assert.deepEqual(r.home_put.left, ['Tablet']);
  });

  it('two gateways that are apart today come together by the file: only the chosen one changes, and then it is asked which holds', async () => {
    const file = await copy();
    db.prepare('DELETE FROM gateway_pools').run();
    dns.updateProfile(b, prof(b, 'Kinder').id, { lists: ['ads', 'adult', 'gambling'] });
    dns.setGeneral(b, { allowAll: ['nurb.example.com'] });
    dns.setGeneral(a, { allowAll: ['nura.example.com'] });
    const was = JSON.stringify(dns.get(b));
    const r = await restore(file, picks(file, 'pi-keller'));
    require('../src/services/gatewayOps').reconcileHomes();
    assert.ok(require('../src/services/homeNetwork').homeOf(a).includes(b), 'one home again');
    assert.deepEqual([r.home_put.homes, dns.get(a).allowAll, JSON.stringify(dns.get(b)) === was], [['pi-keller'], ['schule.example.com'], true]);
    assert.ok(choice().open(b), 'asked');
  });

  it('… and when it was chosen for neither of them, neither changes', async () => {
    const file = await copy();
    db.prepare('DELETE FROM gateway_pools').run();
    dns.setGeneral(b, { allowAll: ['nurb.example.com'] });
    const was = [a, b].map((id) => JSON.stringify(dns.get(id)));
    await restore(file, []);
    require('../src/services/gatewayOps').reconcileHomes();
    assert.deepEqual([a, b].map((id) => JSON.stringify(dns.get(id))), was);
    assert.ok(choice().open(b));
  });

  /** Both set up differently, and nobody said yet which holds */
  const differ = async () => {
    db.prepare('DELETE FROM gateway_pool_members').run();
    db.prepare("DELETE FROM settings WHERE key = 'home_choice'").run();
    dns.createProfile(b, { name: 'Nur Dachboden', lists: ['gambling'] });
    dns.updateProfile(b, prof(b, 'Kinder').id, { lists: ['ads', 'adult', 'gambling'] });
    await wait();
    dns.setGeneral(a, { allowAll: ['nura.example.com'] });
    together(a, b);
    assert.ok(choice().open(a));
  };
  it('it is open which filter holds: what every one of them loses is said, and all of them are kept', async () => {
    const file = await copy();
    await differ();
    const lines = said(file);
    for (const x of ['Ausnahme nura.example.com fällt weg', 'Profil „Nur Dachboden“ fällt weg', 'Profil „Kinder“: Glücksspiel ist nicht mehr gesperrt']) assert.ok(lines.includes(x), `${x}\n${lines.join('\n')}`);
    const was = JSON.stringify(dns.get(b).profiles.map((p) => [p.name, p.lists]));
    await restore(file);
    for (const id of [a, b]) assert.deepEqual([dns.get(id).allowAll, dns.get(id).profiles.length], [['schule.example.com'], 2]);
    assert.equal(choice().open(a), null);
    const back = choice().replacedView(b);
    assert.equal(back.sides.length, 2);
    const mine = back.sides.find((s) => /pi-dachboden/.test(s.name));
    choice().restore(b, mine.id, back.at, {});
    assert.equal(JSON.stringify(dns.get(b).profiles.map((p) => [p.name, p.lists])), was);
  });

  it('… and it is on for one of them only: it stays on there and off on the other, and it is still asked', async () => {
    const file = await copy();
    await differ();
    db.prepare('DELETE FROM gateway_pool_members').run();
    dns.setGeneral(b, { enabled: false });
    together(a, b);
    assert.ok(choice().open(a));
    await restore(file);
    require('../src/services/gatewayOps').reconcileHomes();
    assert.deepEqual([a, b].map((id) => [dns.get(id).enabled, dns.get(id).allowAll, dns.get(id).profiles.length]), [[true, ['schule.example.com'], 2], [false, ['schule.example.com'], 2]]);
    assert.ok(choice().open(a));
    assert.ok(home().look(file.data).homes[0].same);
  });

  it('a device that is only named in a profile goes along, on a gateway that is new and on one of today', async () => {
    dns.updateProfile(a, prof(a, 'Kinder').id, { devices: [rowOf(a, CONSOLE).id] });
    const file = await copy();
    assert.ok(!file.data.home.gateways.find((g) => g.gateway === 'pi-keller').devices.some((d) => d.mac === CONSOLE));
    db.prepare('DELETE FROM netwatch_devices WHERE mac = ?').run(CONSOLE);
    dns.updateProfile(a, prof(a, 'Kinder').id, { devices: [] });
    await restore(file);
    assert.equal(where(a, CONSOLE), 'Kinder');
    db.prepare("DELETE FROM peers WHERE peer_type = 'gateway'").run();
    for (const x of ['netwatch_devices', 'gateway_dns']) db.prepare(`DELETE FROM ${x}`).run();
    await restore(file, []);
    a = db.prepare("SELECT id FROM peers WHERE name = 'pi-keller'").get().id;
    b = db.prepare("SELECT id FROM peers WHERE name = 'pi-dachboden'").get().id;
    assert.deepEqual([where(a, CONSOLE), where(a, TABLET), dns.get(a).enabled], ['Kinder', 'Kinder', false]);
  });

  it('gateways that come together by the file: whose a device is changes on the chosen one only', async () => {
    const netwatch = require('../src/services/netwatch');
    netwatch.takeOver(rowOf(a, TABLET), b);
    netwatch.update(a, rowOf(a, TABLET).id, { ownerUserId: userId('anna') });
    const file = await copy();
    db.prepare('DELETE FROM gateway_pools').run();
    for (const id of [a, b]) netwatch.update(id, rowOf(id, TABLET).id, { ownerUserId: userId('mia') });
    const was = JSON.stringify([rowOf(b, TABLET), where(b, TABLET), dns.get(b)]);
    await restore(file, picks(file, 'pi-keller'));
    assert.deepEqual([rowOf(a, TABLET).owner_user_id, where(a, TABLET)], [userId('anna'), 'Default']);
    assert.equal(JSON.stringify([rowOf(b, TABLET), where(b, TABLET), dns.get(b)]), was);
    require('../src/services/gatewayOps').reconcileHomes();
    assert.equal(rowOf(b, TABLET).owner_user_id, userId('mia'));
    assert.ok(choice().open(b), 'asked');
  });

  it('it is open whose a device is: as the preview says it, on every gateway it was chosen for', async () => {
    const netwatch = require('../src/services/netwatch');
    const file = await copy();
    db.prepare('DELETE FROM gateway_pool_members').run();
    db.prepare("DELETE FROM settings WHERE key = 'home_choice'").run();
    netwatch.takeOver(rowOf(a, TABLET), b);
    netwatch.update(b, rowOf(b, TABLET).id, { ownerUserId: userId('anna') });
    await wait();
    // decided last, and as in the file: the other one is still another's
    netwatch.update(a, rowOf(a, TABLET).id, { name: 'Tablet' });
    together(a, b);
    assert.ok(choice().open(a));
    assert.ok(said(file).includes('Tablet gehört nicht mehr anna, sondern mia'), said(file).join('\n'));
    assert.equal(home().look(file.data).homes[0].same, false);
    await restore(file);
    assert.deepEqual([a, b].map((id) => rowOf(id, TABLET).owner_user_id), [userId('mia'), userId('mia')]);
    assert.ok(home().look(file.data).homes[0].same);
  });

  it('something was changed since the preview: nothing goes in, and it is shown anew', async () => {
    const file = await copy();
    dns.setGeneral(a, { allowAll: ['neu.example.com'] });
    for (const change of [() => dns.updateProfile(a, prof(a, 'Kinder').id, { lists: ['ads', 'adult', 'gambling'] }), () => require('../src/services/netwatch').update(a, rowOf(a, TABLET).id, { ownerUserId: userId('anna') }), () => dns.setGeneral(b, { enabled: false })]) {
      const shown = picks(file);
      change();
      const was = JSON.stringify([dns.get(a), rowOf(a, TABLET)]);
      await assert.rejects(restore(file, shown), (e) => e.code === 'home_changed' && e.applied === false);
      assert.equal(JSON.stringify([dns.get(a), rowOf(a, TABLET)]), was);
      assert.notDeepEqual(picks(file), shown);
    }
    await restore(file);
  });

  it('another file than the one that was shown: nothing goes in', async () => {
    const file = await copy();
    dns.setGeneral(a, { allowAll: [] });
    const shown = picks(file);
    const other = JSON.parse(JSON.stringify(file));
    for (const g of other.data.home.gateways) g.filter.profiles[1].lists.push('gambling');
    await assert.rejects(restore(other, shown), (e) => e.code === 'home_changed');
    assert.deepEqual([dns.get(a).allowAll, prof(a, 'Kinder').lists], [[], ['ads', 'adult']]);
    await restore(file, shown);
  });

  it('set up differently in the file: it is not called the same, and the profiles and the provider of each of them are named', async () => {
    const file = await copy();
    const g = file.data.home.gateways.find((x) => x.gateway === 'pi-dachboden');
    g.filter.profiles.push({ ...g.filter.profiles[1], id: 'neu1', name: 'Nur damals', people: [], macs: [] });
    g.filter.upstream = { ...g.filter.upstream, provider: 'custom', url_enc: 'nicht:zu:lesen' };
    // (only one of them has seen the device; it is said once)
    require('../src/services/netwatch').update(a, rowOf(a, TABLET).id, { ownerUserId: userId('anna') });
    db.prepare('DELETE FROM netwatch_devices WHERE peer_id = ?').run(b);
    assert.deepEqual(said(file).filter((x) => /gehört/.test(x)), ['Tablet gehört nicht mehr anna, sondern mia']);
    const [h] = home().look(file.data).homes;
    assert.deepEqual([h.unclear, h.same, h.profiles, h.url_lost], [true, false, ['Nur damals'], true]);
    await restore(file);
    assert.deepEqual([!!prof(b, 'Nur damals'), !!prof(a, 'Nur damals')], [true, false]);
  });

  it('a file without people: whose a device is stays a matter of today, and the preview says it as it will be', async () => {
    const file = await copy();
    delete file.data.users;
    file.data.home.gateways.find((g) => g.gateway === 'pi-keller').devices[0].person = 'anna';
    assert.ok(said(file).includes('Tablet gehört nicht mehr mia, sondern anna') && !said(file).some((x) => /niemandem/.test(x)), said(file).join('\n'));
    await restore(file);
    assert.equal(rowOf(a, TABLET).owner_user_id, userId('anna'));
  });

  it('far too long lists and values that are none: quick, and the rest goes in', async () => {
    const mac = (i) => '02:00:' + [24, 16, 8, 0].map((x) => ((i >>> x) & 255).toString(16).padStart(2, '0')).join(':');
    const file = await copy();
    const g = file.data.home.gateways.find((x) => x.gateway === 'pi-keller');
    const kids = g.filter.profiles[1];
    const many = JSON.parse(JSON.stringify(file));
    const m = many.data.home.gateways.find((x) => x.gateway === 'pi-keller');
    m.filter.profiles = Array.from({ length: 2000 }, (_, i) => ({ ...kids, id: `p${i}`, name: `n${i}`, macs: Array.from({ length: 1000 }, (__, j) => mac(200000 + i * 1000 + j)) }));
    m.devices = Array.from({ length: 100000 }, (_, i) => ({ mac: mac(i), name: `x${i}`, decided_at: 1 }));
    many.data.home.homes = Array.from({ length: 100000 }, () => ['x', 'y']);
    const at = Date.now();
    home().look(many.data);
    assert.ok(Date.now() - at < 5000, `${Date.now() - at} ms`);
    home().apply(many.data, home().choose(many.data, picks(many)), null);
    const n = db.prepare('SELECT COUNT(*) AS n FROM netwatch_devices').get().n;
    assert.ok(n <= 2 + 2000 + 16 * 256, String(n));
    db.prepare('DELETE FROM netwatch_devices WHERE mac NOT IN (?, ?)').run(TABLET, CONSOLE);
    // whatever stands anywhere in a filter or at a device
    const places = (o, path = []) => (o && typeof o === 'object' ? Object.keys(o).flatMap((k) => [[...path, k], ...places(o[k], [...path, k])]) : []);
    for (const path of places({ filter: g.filter, devices: g.devices })) for (const x of [{ toString: 1, valueOf: 1 }, [{ toString: 1 }]]) {
      const odd = JSON.parse(JSON.stringify(file));
      path.slice(0, -1).reduce((o, k) => o[k], odd.data.home.gateways.find((y) => y.gateway === 'pi-keller'))[path.at(-1)] = x;
      assert.doesNotThrow(() => home().look(odd.data), path.join('.'));
    }
    for (const x of [{ toString: 1, valueOf: 1 }, [{ toString: 1 }], [[]], 5, null, '__proto__', 'x']) {
      for (const put of [(d) => { d.devices.push({ mac: x }); }, (d) => { d.devices[0].name = x; }, (d) => { d.filter.profiles.push(x); }, (d) => { d.filter.profiles[1].macs = [x]; }, (d) => { d.filter.upstream = x; }, (d) => { d.filter.upstream.url_enc = x; }, (d) => { d.filter.allowAll = [x]; }]) {
        const odd = JSON.parse(JSON.stringify(file));
        put(odd.data.home.gateways.find((y) => y.gateway === 'pi-keller'));
        odd.created_at = x;
        assert.equal(home().look(odd.data).homes.length, 1);
        const r = home().apply(odd.data, home().choose(odd.data, picks(odd)), odd.created_at);
        assert.deepEqual(r.homes, ['pi-keller', 'pi-dachboden']);
      }
    }
  });
});
