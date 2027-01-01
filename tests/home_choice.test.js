'use strict';

// Two gateways come together in one home and were set up differently (services/homeChoice.js): nothing is made alike until a person
// says which holds; what was replaced can be brought back for a week.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let app, agent, csrf, db, gateways, pool, dns, nw, ops, choice, seq = 0;
let a, b, c, mia, anna;
const TABLET = '3c:22:fb:20:00:01';
const CONSOLE = '3c:22:fb:20:00:02';
const admin = (method, g, path) => agent[method]('/api/v1/gateways/' + g.peer.id + path).set('X-CSRF-Token', csrf);
const view = async (g) => (await admin('get', g, '/dns').expect(200)).body;
const dev = (mac) => ({ mac, ip: '192.0.2.' + parseInt(mac.slice(-2), 16), vendor: null, hostname: null, randomMac: false, online: true, firstSeen: Date.now() - 60000, lastSeen: Date.now(), ports: null });
const report = (g, macs) => supertest(app).post('/api/v1/gateway/netwatch').set('Authorization', 'Bearer ' + g.apiToken).send({ full: true, devices: macs.map(dev) }).expect(200);
const rowOf = (g, mac) => db.prepare('SELECT * FROM netwatch_devices WHERE peer_id = ? AND mac = ?').get(g.peer.id, mac);
const own = (g, mac, body) => admin('put', g, '/netwatch/devices/' + rowOf(g, mac).id).send(body).expect(200);
const logged = (type) => db.prepare('SELECT details FROM activity_log WHERE event_type = ? ORDER BY id').all(type).map((r) => JSON.parse(r.details));
const mac = (g, m) => { const p = dns.configPayload(g.peer.id).profiles.find((x) => x.macs.includes(m)); return p ? p.name : null; };
/** One home from now on. */
const meet = (...list) => { const p = pool.createPool({ name: 'Zuhause' + (++seq), mode: 'failover', failback_cooldown_s: 60, outage_message: null }); list.forEach((g, i) => pool.addMember(p, g.peer.id, 100 + i)); ops.reconcileHomes(); };
const apart = () => { db.prepare('DELETE FROM gateway_pool_members').run(); };
const changes = (v, winner) => v.choice.sides.find((x) => x.id === winner.peer.id).changes[0].list;
const take = (g, v) => admin('post', g, '/dns/home-choice').send({ digest: v.choice.digest });

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10 });
  gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async () => {};
  a = await gateways.createGateway({ name: 'pi-keller' });
  b = await gateways.createGateway({ name: 'pi-dachboden' });
  c = await gateways.createGateway({ name: 'pi-garage' });
  db = require('../src/db/connection').getDb();
  pool = require('../src/services/gatewayPool');
  dns = require('../src/services/homeDns');
  nw = require('../src/services/netwatch');
  ops = require('../src/services/gatewayOps');
  choice = require('../src/services/homeChoice');
  const users = require('../src/services/users');
  mia = (await users.create({ username: 'mia', password: 'MiaPass123!x', role: 'user' })).id;
  anna = (await users.create({ username: 'anna', password: 'AnnaPass123!x', role: 'user' })).id;
  for (const [id, n] of [[mia, 'Mia Beispiel'], [anna, 'Anna Schmidt']]) db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(n, id);
});
after(() => { nw._resetForTest(); teardown(); });
beforeEach(() => {
  apart();
  for (const t of ['netwatch_devices', 'gateway_dns', 'activity_log']) db.prepare(`DELETE FROM ${t}`).run();
  db.prepare("DELETE FROM settings WHERE key = 'home_choice'").run();
});
const std = () => dns.get(a.peer.id).profiles[0].name;
const T = { days: [1, 2, 3, 4, 5], from: '20:00', to: '07:00', block: 'all', categories: [], allowAlways: [] };
const prof = (g, name) => dns.get(g.peer.id).profiles.find((p) => p.name === name);
const wait = () => new Promise((r) => { setTimeout(r, 5); });
/** Both set up, differently, before they come together. */
function two() {
  dns.setGeneral(a.peer.id, { enabled: true, allowAll: ['schule.example.com'] });
  dns.createProfile(a.peer.id, { name: 'Kinder', users: [mia], lists: ['ads', 'malware', 'adult'] });
  dns.setGeneral(b.peer.id, { enabled: true, allowAll: ['lernen.example.com'] });
  dns.updateProfile(b.peer.id, 'default', { lists: ['ads', 'malware', 'gambling'] });
  dns.createProfile(b.peer.id, { name: 'Gäste', lists: [] });
}

describe('the DNS filter', () => {
  it('both set up differently: each keeps its own, the page of both asks, one notice', async () => {
    two();
    const was = [dns.get(a.peer.id), dns.get(b.peer.id)];
    meet(a, b);
    ops.reconcileHomes();
    assert.deepEqual([dns.get(a.peer.id), dns.get(b.peer.id)], was);
    const v = await view(a);
    assert.deepEqual((await view(b)).choice, v.choice);
    assert.deepEqual([v.choice.kind, v.choice.sides.map((x) => x.name), v.choice.same], ['filter', ['pi-keller', 'pi-dachboden'], ['upstream', 'logQueries', 'vpnNames']]);
    assert.deepEqual(changes(v, a), [{ key: 'list', list: 'gambling' }, { key: 'allow', domain: 'lernen.example.com' }, { key: 'opens', domain: 'schule.example.com' }, { key: 'profile', profile: 'Gäste' }, { key: 'moves', who: 'Mia Beispiel', from: std(), to: 'Kinder' }]);
    const [x, y] = v.choice.sides;
    assert.deepEqual([x.profiles.map((p) => [p.name, p.members]), y.profiles.map((p) => p.name), x.allowAll, x.enabled], [[['Kinder', ['Mia Beispiel']]], ['Gäste'], ['schule.example.com'], undefined]);
    const n = logged('home_choice');
    assert.equal(n.length, 1);
    assert.match(n[0].push.body, /pi-keller (und|and) pi-dachboden/);
    assert.equal(logged('gateway_dns_home_synced').length, 0);
  });

  it('chosen: it holds for both, the other one is kept and can be brought back, and then the first one is kept', async () => {
    two();
    const [A, B] = [dns.get(a.peer.id), dns.get(b.peer.id)];
    meet(a, b);
    const v = await view(a);
    assert.equal((await admin('post', a, '/dns/home-choice').send({ digest: 'x' })).body.code, 'choice_changed');
    await take(a, v).expect(200);
    assert.deepEqual([dns.get(a.peer.id), dns.get(b.peer.id)], [A, A]);
    assert.equal((await take(b, v)).status, 409, 'answered once');
    const w = await view(b);
    assert.deepEqual([w.choice, w.replaced.by, w.replaced.sides.map((s) => s.name)], [null, 'pi-keller', ['pi-dachboden']]);
    assert.ok(w.replaced.sides[0].list.some((l) => l.key === 'profile' && l.profile === 'Kinder'), 'said before it is brought back');
    // from now on a change goes to both, as ever
    dns.setGeneral(b.peer.id, { logQueries: true });
    assert.equal(dns.get(a.peer.id).logQueries, true);
    await admin('post', a, '/dns/home-choice/restore').send({ side: b.peer.id, at: w.replaced.at + 1 }).expect(404);
    await admin('post', a, '/dns/home-choice/restore').send({ side: b.peer.id, at: w.replaced.at }).expect(200);
    assert.deepEqual([dns.get(a.peer.id), dns.get(b.peer.id)], [B, B]);
    const r = (await view(a)).replaced;
    assert.deepEqual([r.by, r.sides[0].name], ['pi-dachboden', 'pi-keller']);
    await admin('post', b, '/dns/home-choice/restore').send({ side: r.sides[0].id, at: r.at }).expect(200);
    assert.deepEqual(dns.get(b.peer.id), { ...A, logQueries: true }, 'with what was changed since');
    assert.equal(logged('home_choice_made').length + logged('home_choice_restored').length, 3);
  });

  it('kept for a week only', async () => {
    two();
    meet(a, b);
    await take(a, await view(a)).expect(200);
    const s = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'home_choice'").get().value);
    s.replaced[0].until = Date.now() - 1;
    require('../src/services/settings').set('home_choice', JSON.stringify(s));
    assert.equal((await view(a)).replaced, null);
    await admin('post', a, '/dns/home-choice/restore').send({ side: b.peer.id, at: s.replaced[0].at }).expect(404);
  });

  it('saving before the answer: first said what the other one loses, then it is the answer', async () => {
    two();
    const B = dns.get(b.peer.id);
    meet(a, b);
    const r = await admin('put', a, '/dns').send({ logQueries: true });
    assert.deepEqual([r.status, r.body.code, r.body.choice.name, r.body.choice.changes[0].name], [409, 'home_choice', 'pi-keller', 'pi-dachboden']);
    assert.deepEqual(r.body.choice.changes[0].list.map((x) => x.key), ['log_on', 'list', 'allow', 'opens', 'profile', 'moves']);
    assert.deepEqual([dns.get(a.peer.id).logQueries, dns.get(b.peer.id)], [false, B]);
    for (const [m, p, body] of [['post', '/dns/profiles', { name: 'Neu' }], ['put', '/dns/profiles/default', { safeSearch: true }], ['delete', '/dns/profiles/' + dns.get(a.peer.id).profiles[1].id, {}]]) assert.equal((await admin(m, a, p).send(body)).body.code, 'home_choice', m);
    await admin('put', a, '/dns').send({ logQueries: false }).expect(200);
    assert.ok((await view(a)).choice, 'nothing changed: no answer');
    await admin('put', a, '/dns?home=' + r.body.choice.digest).send({ logQueries: true }).expect(200);
    assert.deepEqual(dns.get(b.peer.id), dns.get(a.peer.id));
    assert.equal((await view(a)).replaced.sides[0].name, 'pi-dachboden');
  });

  it('never saved, or the same: no question; and no question again after they were apart', async () => {
    dns.setGeneral(a.peer.id, { enabled: true });
    meet(a, b);
    assert.deepEqual([(await view(a)).choice, dns.get(b.peer.id).enabled, logged('home_choice').length], [null, true, 0]);
    apart();
    dns.setGeneral(b.peer.id, { allowAll: ['spaeter.example.com'] });
    meet(a, b);
    assert.deepEqual([dns.get(a.peer.id).allowAll, (await view(a)).choice], [['spaeter.example.com'], null], 'as ever: the last change');
  });

  it('the same profiles made on each of them by hand are the same', async () => {
    for (const g of [a, b]) { dns.setGeneral(g.peer.id, { enabled: true }); dns.createProfile(g.peer.id, { name: 'Kinder', users: [mia], lists: ['ads'] }); }
    assert.notEqual(dns.get(a.peer.id).profiles[1].id, dns.get(b.peer.id).profiles[1].id);
    meet(a, b);
    assert.equal((await view(a)).choice, null);
    assert.deepEqual(dns.get(a.peer.id), dns.get(b.peer.id));
  });

  it('a third one comes: the two that were alike are one side and go on together', async () => {
    dns.setGeneral(a.peer.id, { enabled: true, allowAll: ['eins.example.com'] });
    meet(a, b);
    dns.setGeneral(c.peer.id, { enabled: true, allowAll: ['drei.example.com'] });
    apart();
    meet(a, b, c);
    const v = await view(c);
    assert.deepEqual(v.choice.sides.map((x) => x.name), ['pi-keller, pi-dachboden', 'pi-garage']);
    await take(c, v).expect(200);
    for (const g of [a, b, c]) assert.deepEqual(dns.get(g.peer.id).allowAll, ['drei.example.com']);
  });

  it('what opens in a profile both have is said with its name', async () => {
    dns.setGeneral(a.peer.id, { enabled: true });
    dns.setGeneral(b.peer.id, { enabled: true });
    const t = { days: [1, 2], from: '20:00', to: '07:00', block: 'all', categories: [], allowAlways: [] };
    dns.createProfile(a.peer.id, { name: 'Kinder', users: [mia], lists: ['ads'] });
    dns.createProfile(b.peer.id, { name: 'kinder', users: [mia, anna], lists: ['ads', 'adult'], schedules: [t], safeSearch: true, deny: ['x.example.com'] });
    meet(a, b);
    const gone = [{ key: 'list', list: 'adult' }, { key: 'safe' }, { key: 'deny', domain: 'x.example.com' }, { key: 'free', time: { days: [1, 2], from: '20:00', to: '07:00' }, category: 'all' }];
    assert.deepEqual(changes(await view(a), a), [...gone.map((x) => ({ ...x, profile: 'kinder' })), { key: 'moves', who: 'Anna Schmidt', from: 'kinder', to: std() }, { key: 'list', list: 'ads', who: 'x' }, ...gone.map((x) => ({ ...x, who: 'Anna Schmidt' }))].filter((x) => x.who !== 'x'));
  });
});

describe('nothing is lost unasked, and nothing that opens is left out', () => {
  const on = (g, more = {}) => dns.setGeneral(g.peer.id, { enabled: true, ...more });
  const only = async (winner) => changes(await view(winner), winner);

  it('apart, and both changed for themselves since: asked again; only one changed: the other follows', async () => {
    on(a);
    meet(a, b);
    apart();
    await wait();
    dns.createProfile(b.peer.id, { name: 'Kinder', users: [mia], schedules: [T] });
    meet(a, b);
    assert.deepEqual([(await view(a)).choice, !!prof(a, 'Kinder')], [null, true]);
    apart();
    await wait();
    dns.updateProfile(b.peer.id, prof(b, 'Kinder').id, { safeSearch: true });
    on(a, { logQueries: true });
    meet(a, b);
    assert.ok((await view(a)).choice);
    assert.deepEqual([prof(a, 'Kinder').safeSearch, prof(b, 'Kinder').safeSearch], [false, true]);
  });

  it('one brings along what another one changed while it was away: both changed, so it is asked', async () => {
    on(a);
    meet(a, b, c);
    apart(); meet(a, b); await wait();
    dns.setGeneral(c.peer.id, { allowAll: ['von-c.example.com'] }); await wait();
    ops.reconcileHomes(); await wait(); // a and b go on
    apart(); meet(a, c);
    assert.deepEqual([(await view(a)).choice, dns.get(a.peer.id).allowAll], [null, ['von-c.example.com']]);
    await wait();
    dns.setGeneral(b.peer.id, { allowAll: ['von-b.example.com'] });
    apart(); meet(a, b);
    assert.ok((await view(a)).choice);
    assert.deepEqual([dns.get(a.peer.id).allowAll, dns.get(b.peer.id).allowAll], [['von-c.example.com'], ['von-b.example.com']]);
  });

  it('one was made alike with somebody in another home: back again it is asked, and nothing at home is gone', async () => {
    const d = await gateways.createGateway({ name: 'pi-ferienhaus' });
    dns.setGeneral(a.peer.id, { enabled: true });
    dns.createProfile(a.peer.id, { name: 'Kinder', users: [mia], lists: ['adult'] });
    meet(a, b, c);
    await wait();
    dns.setGeneral(d.peer.id, { enabled: true, allowAll: ['ferien.example.com'] });
    apart(); meet(c, d);
    await take(d, await view(d)).expect(200);
    assert.equal(prof(c, 'Kinder'), undefined);
    // at home goes on by itself meanwhile
    apart(); meet(a, b); await wait(); ops.reconcileHomes();
    apart(); meet(a, b, c);
    const v = await view(a);
    assert.deepEqual(v.choice.sides.map((x) => x.name), ['pi-keller, pi-dachboden', 'pi-garage']);
    assert.ok(prof(a, 'Kinder') && prof(b, 'Kinder'));
    db.prepare('DELETE FROM peers WHERE id = ?').run(d.peer.id);
  });

  it('a third one was away and is as it was: it follows', async () => {
    on(a);
    meet(a, b, c);
    apart();
    meet(a, b);
    await wait();
    dns.setGeneral(a.peer.id, { allowAll: ['seither.example.com'] });
    ops.reconcileHomes();
    apart();
    meet(a, b, c);
    assert.deepEqual([(await view(c)).choice, dns.get(c.peer.id).allowAll], [null, ['seither.example.com']]);
    apart();
    await wait();
    dns.setGeneral(c.peer.id, { logQueries: true });
    meet(a, b);
    await wait();
    dns.setGeneral(b.peer.id, { allowAll: [] });
    apart();
    meet(a, b, c);
    assert.deepEqual((await view(c)).choice.sides.map((x) => x.name), ['pi-keller, pi-dachboden', 'pi-garage'], 'changed for itself: asked');
  });

  it('a person or a device that is only on the other side in a profile, one that is looser', async () => {
    await report(a, [TABLET]); await report(b, [TABLET]);
    on(a); dns.updateProfile(a.peer.id, 'default', { lists: ['ads', 'adult'] });
    on(b); dns.updateProfile(b.peer.id, 'default', { lists: ['ads', 'adult'] });
    dns.createProfile(b.peer.id, { name: 'Locker', users: [mia], devices: [rowOf(b, TABLET).id], lists: [] });
    meet(a, b);
    const list = await only(b);
    for (const who of ['Mia Beispiel', TABLET]) assert.deepEqual(list.filter((x) => x.who === who), [{ key: 'moves', who, from: std(), to: 'Locker' }, { key: 'list', list: 'ads', who }, { key: 'list', list: 'adult', who }]);
  });

  it('a time that is the same but lets something through', async () => {
    for (const [g, allowAlways] of [[a, []], [b, ['spiel.example.com']]]) { on(g); dns.createProfile(g.peer.id, { name: 'Kinder', users: [mia], schedules: [{ ...T, allowAlways }] }); }
    meet(a, b);
    assert.deepEqual(await only(b), [{ key: 'free_site', time: { days: T.days, from: '20:00', to: '07:00' }, domain: 'spiel.example.com', profile: 'Kinder' }]);
  });

  it('profiles in another order: a question only when somebody is in two of them, and then it says who', async () => {
    await report(a, [TABLET]); await report(b, [TABLET]);
    const make = (g, names, twice) => { on(g); for (const name of names) dns.createProfile(g.peer.id, { name, lists: name === 'Kinder' ? ['adult'] : [], devices: twice || name === 'Kinder' ? [rowOf(g, TABLET).id] : [] }); };
    make(a, ['Kinder', 'Familie'], false); make(b, ['Familie', 'Kinder'], false);
    meet(a, b);
    assert.equal((await view(a)).choice, null);
    apart();
    db.prepare('DELETE FROM gateway_dns').run(); db.prepare("DELETE FROM settings WHERE key = 'home_choice'").run();
    make(a, ['Kinder', 'Familie'], true); make(b, ['Familie', 'Kinder'], true);
    meet(a, b);
    const v = await view(a);
    assert.deepEqual(changes(v, b), [{ key: 'moves', who: TABLET, from: 'Kinder', to: 'Familie' }, { key: 'list', list: 'adult', who: TABLET }]);
    assert.deepEqual(v.choice.sides.map((x) => x.profiles.map((p) => [p.name, p.members])), [[['Kinder', [TABLET]], ['Familie', []]], [['Familie', [TABLET]], ['Kinder', []]]]);
  });

  it('bringing back while they are apart: refused, nothing is written', async () => {
    two(); meet(a, b);
    await take(a, await view(a)).expect(200);
    const r = (await view(a)).replaced;
    apart();
    dns.createProfile(b.peer.id, { name: 'Neu', users: [anna], schedules: [T] });
    assert.equal((await view(a)).replaced, null);
    assert.equal((await admin('post', a, '/dns/home-choice/restore').send({ side: r.sides[0].id, at: r.at })).body.code, 'choice_changed');
    assert.ok(prof(b, 'Neu'));
  });

  it('the replaced gateway is deleted: what it had can still be brought back', async () => {
    const old = await gateways.createGateway({ name: 'pi-alt' });
    on(old, { allowAll: ['alt.example.com'] }); on(a, { allowAll: ['neu.example.com'] });
    meet(a, old);
    await take(a, await view(a)).expect(200);
    db.prepare('DELETE FROM peers WHERE id = ?').run(old.peer.id);
    ops.reconcileHomes();
    const r = (await view(a)).replaced;
    assert.equal(r.sides[0].name, 'pi-alt');
    await admin('post', a, '/dns/home-choice/restore').send({ side: r.sides[0].id, at: r.at }).expect(200);
    assert.deepEqual(dns.get(a.peer.id).allowAll, ['alt.example.com']);
  });

  it('a profile the VPN devices follow is named, on whichever gateway it is', async () => {
    two();
    const vpn = require('../src/services/vpnDns');
    const was = vpn.get();
    vpn.set({ profiles: [was.profiles[0], { name: 'VPN Gäste', home: { gateway: b.peer.id, profile: prof(b, 'Gäste').id } }] });
    meet(a, b);
    assert.ok((await only(a)).some((x) => x.key === 'vpn' && x.profile === 'Gäste'));
    vpn.set({ profiles: [vpn.get().profiles[0]] });
  });

  it('a change of the filter on trial: that ends first', async (t) => {
    two(); meet(a, b);
    const v = await view(a);
    t.mock.method(require('../src/services/netTrial'), 'running', () => ({ id: 1, place: 'gateway_dns' }));
    assert.equal((await take(a, v)).body.code, 'choice_trial');
    assert.equal((await admin('put', a, '/dns?home=' + v.choice.digest).send({ logQueries: true })).body.code, 'choice_trial');
    assert.ok((await view(a)).choice);
  });

  it('the home is not known: nothing is saved', async (t) => {
    two(); meet(a, b);
    const was = dns.get(b.peer.id);
    t.mock.method(require('../src/services/homeNetwork'), 'homeOf', () => { throw new Error('locked'); });
    assert.equal((await admin('put', a, '/dns').send({ logQueries: true })).status, 409);
    assert.deepEqual([dns.get(a.peer.id).logQueries, dns.get(b.peer.id)], [false, was]);
  });
});

describe('a gateway is deleted', () => {
  const remove = (g, how) => (how === 'batch' ? agent.post('/api/v1/peers/batch').set('X-CSRF-Token', csrf).send({ action: 'delete', ids: [g.peer.id] }) : agent.delete('/api/v1/peers/' + g.peer.id).set('X-CSRF-Token', csrf)).expect(200);
  const kids = (g, macs) => { dns.setGeneral(g.peer.id, { enabled: true }); dns.createProfile(g.peer.id, { name: 'Kinder', devices: macs.map((m) => rowOf(g, m).id), lists: ['adult'], schedules: [T] }); };

  for (const how of ['alone', 'batch']) it(`devices put into a profile on it stay there on the others, also one only it has seen (${how})`, async () => {
    const old = await gateways.createGateway({ name: 'pi-alt' });
    await report(old, [TABLET, CONSOLE]); await report(b, [CONSOLE]); await report(c, [CONSOLE]);
    await own(old, TABLET, { name: 'Tablet Kind', ownerUserId: anna });
    meet(old, b, c);
    kids(old, [TABLET, CONSOLE]);
    for (const g of [b, c]) assert.deepEqual([mac(g, TABLET), mac(g, CONSOLE)], ['Kinder', 'Kinder']);
    const told = [];
    const real = gateways.notifyConfigChanged;
    gateways.notifyConfigChanged = async (id) => { told.push(id); };
    try { await remove(old, how); } finally { gateways.notifyConfigChanged = real; }
    for (const g of [b, c]) assert.deepEqual([mac(g, TABLET), mac(g, CONSOLE), told.includes(g.peer.id)], ['Kinder', 'Kinder', true]);
    assert.deepEqual(dns.get(b.peer.id), dns.get(c.peer.id), 'still alike');
    const row = rowOf(b, TABLET);
    assert.deepEqual([row.name, row.owner_user_id, row.online, row.status], ['Tablet Kind', anna, 0, 'known']);
    // it is seen there now: the same row, no new device
    const was = logged('netwatch_new_device').length;
    await report(b, [TABLET, CONSOLE]);
    assert.deepEqual([rowOf(b, TABLET).id, rowOf(b, TABLET).online, mac(b, TABLET), logged('netwatch_new_device').length], [row.id, 1, 'Kinder', was]);
  });

  it('only its person puts a device into the profile, and only the one that goes has seen it: it goes along', async () => {
    const old = await gateways.createGateway({ name: 'pi-alt' });
    dns.setGeneral(old.peer.id, { enabled: true });
    dns.createProfile(old.peer.id, { name: 'Kinder', users: [mia], lists: ['adult'] });
    await report(old, [TABLET, CONSOLE]);
    await own(old, TABLET, { ownerUserId: mia, name: 'Tablet' });
    meet(old, b);
    await wait();
    assert.equal(mac(b, TABLET), 'Kinder');
    await remove(old);
    assert.equal(mac(b, TABLET), 'Kinder');
    await report(b, [TABLET]);
    const r = rowOf(b, TABLET);
    assert.deepEqual([mac(b, TABLET), r.owner_user_id, r.name, r.ip !== null], ['Kinder', mia, 'Tablet', true]);
    // nobody decided about the other one: it is not taken along
    assert.equal(rowOf(b, CONSOLE), undefined);
  });

  it('one that never looked around: its first look is still the beginning, nothing is a new device', async () => {
    const [old, fresh] = [await gateways.createGateway({ name: 'pi-alt' }), await gateways.createGateway({ name: 'pi-neu' })];
    await report(old, [TABLET]);
    meet(old, fresh);
    kids(old, [TABLET]);
    await remove(old);
    await report(fresh, [TABLET, CONSOLE]);
    assert.deepEqual([rowOf(fresh, CONSOLE).status, mac(fresh, TABLET)], ['known', 'Kinder']);
    await remove(fresh);
  });

  it('brought back after the other one is deleted: with its devices', async () => {
    const old = await gateways.createGateway({ name: 'pi-alt' });
    await report(old, [TABLET]);
    kids(old, [TABLET]);
    dns.setGeneral(b.peer.id, { enabled: true, allowAll: ['neu.example.com'] });
    meet(old, b);
    await take(b, await view(b)).expect(200);
    await remove(old);
    const r = (await view(b)).replaced;
    await admin('post', b, '/dns/home-choice/restore').send({ side: r.sides[0].id, at: r.at }).expect(200);
    assert.equal(mac(b, TABLET), 'Kinder');
  });

  it('… or goes with a backup it is not in: the same, and whose device it is', async () => {
    require('../src/services/peers').rewriteWgConfig = async () => {};
    require('../src/services/routes').syncToCaddy = async () => {};
    const backup = require('../src/services/backup');
    const old = await gateways.createGateway({ name: 'pi-alt' });
    await report(old, [TABLET, CONSOLE]); await report(b, [CONSOLE]);
    await own(old, TABLET, { name: 'Tablet Kind', ownerUserId: anna });
    meet(old, b);
    kids(old, [TABLET, CONSOLE]);
    const file = JSON.parse(JSON.stringify(await backup.createBackup()));
    for (const k of ['peers', 'gateway_meta']) file.data[k] = file.data[k].filter((x) => (x.peer_name || x.name) !== 'pi-alt');
    await backup.restoreBackup(file);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM peers WHERE name = 'pi-alt'").get().n, 0);
    const r = rowOf(b, TABLET);
    assert.deepEqual([mac(b, TABLET), mac(b, CONSOLE), r.name, db.prepare('SELECT username FROM users WHERE id = ?').get(r.owner_user_id).username], ['Kinder', 'Kinder', 'Tablet Kind', 'anna']);
    for (const [n, set] of [['mia', (x) => { mia = x; }], ['anna', (x) => { anna = x; }]]) set(db.prepare('SELECT id FROM users WHERE username = ?').get(n).id);
  });

  it('the only one at home: nothing is left to keep', async () => {
    const old = await gateways.createGateway({ name: 'allein' });
    await report(old, [TABLET]);
    kids(old, [TABLET]);
    const was = dns.get(b.peer.id);
    await remove(old);
    assert.deepEqual([dns.get(b.peer.id), rowOf(b, TABLET)], [was, undefined]);
  });
});

describe('whose device it is', () => {
  const both = async () => { await report(a, [TABLET, CONSOLE]); await report(b, [TABLET, CONSOLE]); };

  it('another person or a guest on one side: asked as well, and each gateway goes by its own until then', async () => {
    two();
    await both();
    await own(a, TABLET, { name: 'Tablet Kind', ownerUserId: mia });
    await own(a, CONSOLE, { name: 'Spielkonsole', ownerUserId: mia });
    await own(b, TABLET, { guest: true });
    await own(b, CONSOLE, { ownerUserId: anna });
    meet(a, b);
    assert.deepEqual([rowOf(a, TABLET).owner_user_id, rowOf(b, TABLET).guest, rowOf(b, CONSOLE).owner_user_id], [mia, 1, anna]);
    assert.equal(mac(a, TABLET), 'Kinder');
    const v = await view(a);
    assert.equal(v.choice.kind, 'both');
    assert.deepEqual(changes(v, a).slice(-2), [{ key: 'dev_guest_to', device: 'Tablet Kind', to: 'Mia Beispiel' }, { key: 'dev_owner', device: 'Spielkonsole', from: 'Anna Schmidt', to: 'Mia Beispiel' }]);
    assert.deepEqual(v.choice.sides[1].devices, [{ device: 'Tablet Kind', guest: true, owner: null }, { device: 'Spielkonsole', guest: false, owner: 'Anna Schmidt' }]);
    await take(a, v).expect(200);
    assert.deepEqual([rowOf(b, TABLET).owner_user_id, rowOf(b, TABLET).guest, rowOf(b, CONSOLE).owner_user_id, mac(b, CONSOLE)], [mia, 0, mia, 'Kinder']);
    const r = (await view(b)).replaced;
    await admin('post', b, '/dns/home-choice/restore').send({ side: r.sides[0].id, at: r.at }).expect(200);
    for (const g of [a, b]) assert.deepEqual([rowOf(g, TABLET).guest, rowOf(g, CONSOLE).owner_user_id], [1, anna]);
  });

  it('only the devices differ: the filter is free to be changed, and it goes to both', async () => {
    await both();
    await own(a, TABLET, { ownerUserId: mia });
    await own(b, TABLET, { ownerUserId: anna });
    await own(b, CONSOLE, { name: 'Konsole', status: 'known' });
    meet(a, b);
    assert.equal(rowOf(a, CONSOLE).name, 'Konsole', 'what does not contradict is made alike');
    assert.equal((await view(a)).choice.kind, 'devices');
    await admin('put', a, '/dns').send({ enabled: true }).expect(200);
    assert.equal(dns.get(b.peer.id).enabled, true);
    await take(b, await view(a)).expect(200);
    assert.equal(rowOf(a, TABLET).owner_user_id, anna);
    assert.equal((await view(a)).choice, null);
  });

  it('only its name changed: no answer, and the other one keeps the person', async () => {
    await both();
    dns.setGeneral(b.peer.id, { enabled: true });
    dns.createProfile(b.peer.id, { name: 'Kinder', users: [mia] });
    await own(a, TABLET, { ownerUserId: anna });
    await own(b, TABLET, { ownerUserId: mia });
    meet(a, b);
    await own(a, TABLET, { name: 'Tablet' });
    assert.deepEqual([rowOf(b, TABLET).owner_user_id, rowOf(b, TABLET).name, mac(b, TABLET)], [mia, 'Tablet', 'Kinder']);
    assert.equal((await view(a)).choice.kind, 'devices');
    // on a third one nobody decided about it: a name does not say that it belongs to nobody
    await report(c, [TABLET]);
    db.prepare('UPDATE netwatch_devices SET decided_at = NULL, owner_user_id = NULL WHERE peer_id = ?').run(c.peer.id);
    apart(); meet(a, b, c);
    await own(c, TABLET, { name: 'Tablet Kind' });
    assert.deepEqual([rowOf(c, TABLET).decided_at, rowOf(b, TABLET).name], [null, 'Tablet Kind']);
    await own(a, TABLET, { status: 'watch' });
    assert.deepEqual([rowOf(b, TABLET).owner_user_id, rowOf(b, TABLET).status], [mia, 'watch']);
  });

  it('only the devices are open: one that never had a filter takes it over', async () => {
    await both();
    dns.setGeneral(a.peer.id, { enabled: true });
    await own(a, TABLET, { ownerUserId: mia });
    await own(b, TABLET, { ownerUserId: anna });
    meet(a, b);
    assert.deepEqual([(await view(b)).choice.kind, dns.get(b.peer.id).enabled], ['devices', true]);
  });

  it('three sides, and the chosen one does not know the device: what holds then is said, and holds', async () => {
    two();
    dns.setGeneral(c.peer.id, { enabled: true });
    await report(b, [TABLET]); await report(c, [TABLET]);
    await own(b, TABLET, { ownerUserId: mia });
    await wait();
    await own(c, TABLET, { guest: true });
    meet(a, b, c);
    const v = await view(a);
    const atB = v.choice.sides.find((x) => x.id === a.peer.id).changes.find((x) => x.id === b.peer.id).list;
    assert.ok(atB.some((x) => x.key === 'dev_guest' && x.device === TABLET), JSON.stringify(atB));
    await take(a, v).expect(200);
    assert.deepEqual([rowOf(b, TABLET).guest, rowOf(c, TABLET).guest, (await view(a)).choice], [1, 1, null]);
  });

  it('a name or a person only one of them has is no question', async () => {
    await both();
    await own(a, TABLET, { name: 'Tablet' });
    await own(b, TABLET, { ownerUserId: mia });
    meet(a, b);
    assert.equal((await view(a)).choice, null);
    assert.deepEqual([rowOf(a, TABLET).name, rowOf(a, TABLET).owner_user_id], ['Tablet', mia]);
  });

  it('decided by hand on the device page meanwhile: that question is over', async () => {
    await both();
    await own(a, TABLET, { ownerUserId: mia });
    await own(b, TABLET, { ownerUserId: anna });
    meet(a, b);
    await own(b, TABLET, { ownerUserId: mia });
    assert.equal((await view(a)).choice, null);
  });
});

describe('who may answer', () => {
  it('a person who is signed in, no token', async () => {
    two();
    meet(a, b);
    const v = await view(a);
    await supertest(app).post(`/api/v1/gateways/${a.peer.id}/dns/home-choice`).send({ digest: v.choice.digest }).expect(401);
    const t = require('../src/services/tokens').create({ name: 't', scopes: ['full-access'] });
    const r = await supertest(app).post(`/api/v1/gateways/${a.peer.id}/dns/home-choice`).set('Authorization', `Bearer ${t.token || t.rawToken}`).send({ digest: v.choice.digest });
    assert.ok([401, 403].includes(r.status), String(r.status));
    assert.ok((await view(a)).choice);
  });
});
