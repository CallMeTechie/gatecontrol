'use strict';

// „Diese Seite eine Stunde erlauben“ at home without the VPN (services/homeProof.js, homePages.js): which device somebody is
// on says the gateway, whose it is an administrator, and nothing the app sends about itself opens anything.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { setup, teardown } = require('./helpers/setup');
const H = require('./helpers/notify');

const MAC = { anna: 'aa:bb:cc:00:00:01', mia: 'aa:bb:cc:00:00:02', free: 'aa:bb:cc:00:00:03', boss: 'aa:bb:cc:00:00:04', router: 'aa:bb:cc:00:00:fe', moved: 'aa:bb:cc:00:00:05' };
const IP = { anna: '192.168.1.21', mia: '192.168.1.22', free: '192.168.1.23', boss: '192.168.1.24', router: '192.168.1.1', moved: '192.168.1.25' };
const PIN = 'a'.repeat(64);
const CAPS = ['netwatch', 'dns', 'dns-grants', 'home-proof'];
const WAN = '84.17.20.30';
let db, vd, proof, hp, dns, hn, gw, gw2, other, admin, anna, mia, clock, calls, answers, site, homes, family, gwToken;
const dev = {};

const meta = (id, caps = CAPS, more = {}) => db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: caps, default_gateway_ip: IP.router, ...more } }), id);
const device = (peer, key, owner, more = {}) => Number(db.prepare(`INSERT INTO netwatch_devices (peer_id, mac, ip, hostname, vendor, status, owner_user_id, first_seen, last_seen, created_at, decided_at)
  VALUES (?, ?, ?, ?, 'Beispiel Mobil', 'known', ?, 1, 1, 1, ?)`).run(peer, MAC[key], IP[key], more.hostname || `${key}-handy`, owner, more.decidedAt ?? 1).lastInsertRowid);
/** A request of an app at home: whose token, which addresses it claims. */
const req = (userId, key, more = {}) => ({ ip: WAN, peerId: null, tokenId: 1000 + userId, userId, local: IP[key], ...more });
const actorOf = (id) => { const u = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(id); return { id: u.id, name: u.username, role: u.role }; };
const hash = (n) => crypto.createHash('sha256').update(n).digest('hex');
/** The whole way: the number, and the gateway reporting what it has seen. */
async function prove(ctx, mac, { at = gw, ip = ctx.local } = {}) {
  const c = await hp.begin(ctx);
  assert.equal(proof.accept(at, { hash: hash(c.nonce), mac, ip }), true);
  return c;
}
const open = (userId, key, t = {}, ctx = req(userId, key)) => hp.grant({ homeDevice: dev[key], domain: 'shop.example', minutes: 60, ...t }, { actor: actorOf(userId), request: ctx });
const code = (c) => (e) => { assert.equal(e.code, c, e.stack); return true; };
const count = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
const config = (id) => dns.configPayload(id);
const minor = (id) => id === mia;

before(async () => {
  await setup();
  db = require('../src/db/connection').getDb();
  vd = require('../src/services/vpnDns');
  [proof, hp, dns, hn] = ['homeProof', 'homePages', 'homeDns', 'homeNetwork'].map((m) => require(`../src/services/${m}`));
  require('../src/services/license')._overrideForTest({ gateway_peers: 10, vpn_peers: -1, internal_dns: true });
  const gateways = require('../src/services/gateways');
  vd.allowedPlugins = () => [{ id: 'dns-demo', manifest: { permissions: { vpnDns: true, vpnDnsPages: true } } }];
  gateways.notifyConfigChanged = async () => {};
  require('../src/services/gatewayFeatures').notifyGateway = (id) => calls.push(['notify', id]);
  gateways.mgmtCall = async (id, path, body) => { calls.push([path, id, body]); const a = answers[path]; return typeof a === 'function' ? a(body, id) : a; };
  const make = async (name) => (await gateways.createGateway({ name })).peer.id;
  const g = await gateways.createGateway({ name: 'zuhause' });
  gw = g.peer.id; gwToken = g.apiToken; gw2 = await make('zweites'); other = await make('ferienhaus');
  hn.check = async (ip, _peer, { local }) => ({ same_lan: !!local, site: site && ip === WAN ? { type: 'gateway', gatewayId: site } : null });
  hn.homeOf = (id) => homes.find((h) => h.includes(Number(id))) || [Number(id)];
  admin = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  anna = H.makeUser('Anna'); mia = H.makeUser('Mia');
  family = Number(db.prepare("INSERT INTO groups (name, kind) VALUES ('Familie', 'family')").run().lastInsertRowid);
  for (const [u, role] of [[anna, 'parent'], [mia, 'child']]) db.prepare('INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, ?)').run(family, u, role);
});
after(() => teardown());
beforeEach(() => {
  clock = 1000;
  proof._resetForTest(() => clock);
  for (const t of ['home_page_grants', 'home_device_requests', 'netwatch_devices', 'gateway_dns', 'activity_log']) db.prepare(`DELETE FROM ${t}`).run();
  db.prepare('UPDATE users SET enabled = 1').run();
  calls = []; site = gw; homes = [[gw, gw2], [other]];
  for (const id of [gw, gw2, other]) meta(id);
  answers = {
    '/api/home-proof/open': { status: 200, body: { urls: ['https://192.168.1.5:8444/home-proof'], tlsSha256: PIN, seconds: 60 } },
    '/api/dns/test': { status: 200, body: { action: 'block', reason: 'list', list: 'ads', danger: false } },
  };
  dns.writeHome([gw, gw2, other], { enabled: true, profiles: [{ id: 'default', name: 'Standard', lists: ['ads'] },
    { id: 'kids', name: 'Kinder', lists: ['ads', 'adult'], users: [mia], deny: ['never.example'], schedules: [{ days: [1, 2, 3, 4, 5], from: '20:00', to: '07:00', block: 'all', categories: [], allowAlways: [] }] }] });
  dev.anna = device(gw, 'anna', anna); dev.mia = device(gw, 'mia', mia); dev.free = device(gw, 'free', null); dev.boss = device(gw, 'boss', admin);
  calls = [];
});

describe('which device: the word of the gateway', () => {
  it('proven and assigned: ready; the gateway gets only the hash, the app the number', async () => {
    const ctx = req(anna, 'anna');
    assert.deepEqual(await hp.where(ctx), { state: 'prove' });
    const c = await hp.begin(ctx);
    assert.deepEqual([c.urls, c.tlsSha256, c.seconds], [['https://192.168.1.5:8444/home-proof'], PIN, 60]);
    const sent = calls.find((x) => x[0] === '/api/home-proof/open');
    assert.deepEqual(sent, ['/api/home-proof/open', gw, { hash: hash(c.nonce) }]);
    assert.deepEqual(await hp.where(ctx), { state: 'prove' }, 'asked is not proven');
    assert.equal(proof.accept(gw, { hash: hash(c.nonce), mac: MAC.anna, ip: IP.anna }), true);
    assert.deepEqual(await hp.where(ctx), { state: 'ready', device: { id: dev.anna, name: 'anna-handy' } });
    const g = await open(anna, 'anna');
    assert.deepEqual([g.domain, g.userId, g.homeDevice], ['shop.example', anna, dev.anna]);
  });

  it('a child that names the address of a parent gets nothing of it', async () => {
    const ctx = req(mia, 'anna'); // claims Anna's address
    await assert.rejects(open(mia, 'anna', {}, ctx), code('ERR_NOT_FOUND'));
    // the gateway sees Mia's own device: her address is not among the claimed ones
    await prove(ctx, MAC.mia, { ip: IP.mia });
    assert.deepEqual(await hp.where(ctx), { state: 'behind_router' });
    await assert.rejects(open(mia, 'anna', {}, ctx), code('ERR_NOT_FOUND'));
    await assert.rejects(hp.recent({ actor: actorOf(mia), request: ctx }), code('ERR_FORBIDDEN'));
    // and standing at Anna's device with the own account: it is not hers, and nobody says whose
    const there = req(mia, 'anna', { tokenId: 77 });
    await prove(there, MAC.anna);
    assert.deepEqual(await hp.where(there), { state: 'unassigned' });
    assert.equal(count('home_page_grants'), 0);
  });

  it('a number counts once, 60 seconds, for its token, and only from the gateway that was asked', async () => {
    const ctx = req(anna, 'anna');
    const c = await hp.begin(ctx);
    const said = { hash: hash(c.nonce), mac: MAC.anna, ip: IP.anna };
    assert.equal(proof.accept(other, said), false, 'another home network');
    assert.equal(proof.accept(gw2, said), false, 'the other gateway of the same one was not asked');
    assert.equal(proof.accept(gw, { ...said, hash: hash('x') }), false);
    assert.equal(proof.accept(gw, said), true);
    assert.equal(proof.accept(gw, said), false, 'twice');
    const late = await hp.begin(ctx);
    clock += 60_000;
    assert.equal(proof.accept(gw, { ...said, hash: hash(late.nonce) }), false);
    // a newer number of the same token replaces the one before, at the gateway as well
    calls = [];
    const [a, b] = [await hp.begin(ctx), await hp.begin(ctx)];
    assert.deepEqual(calls.at(-1)[2], { hash: hash(b.nonce), drop: hash(a.nonce) });
    assert.equal(proof.accept(gw, { ...said, hash: hash(a.nonce) }), false);
    assert.equal(proof.accept(gw, { ...said, hash: hash(b.nonce) }), true);
    // somebody else with the same address, and the same person with another token
    for (const x of [req(mia, 'anna', { tokenId: 1000 + anna }), req(anna, 'anna', { tokenId: 5 })]) assert.deepEqual(await hp.where(x), { state: 'prove' });
    for (const bad of [null, {}, { hash: 7 }, { ...said, mac: 'x' }, { ...said, ip: 'x' }]) assert.equal(proof.accept(gw, bad), false);
  });

  it('the proof lasts ten minutes, and only in its own home network', async () => {
    const ctx = req(anna, 'anna');
    await prove(ctx, MAC.anna);
    site = other;
    assert.deepEqual(await hp.where(ctx), { state: 'prove' });
    site = null;
    assert.deepEqual(await hp.where(ctx), { state: 'away' });
    await assert.rejects(open(anna, 'anna'), code('ERR_NOT_FOUND'));
    site = gw2; // the second gateway of the same home
    assert.equal((await hp.where(ctx)).state, 'ready');
    clock += 10 * 60_000;
    assert.deepEqual(await hp.where(ctx), { state: 'prove' });
    await assert.rejects(open(anna, 'anna'), code('ERR_NOT_FOUND'));
  });

  it('a browser, an app in the VPN, one without an address of its own: not at home', async () => {
    for (const x of [{ tokenId: null }, { ip: '10.8.0.9', peerId: 9 }, { local: null }, { ip: '198.51.100.7' }]) {
      const ctx = req(anna, 'anna', x);
      assert.deepEqual(await hp.where(ctx), { state: 'away' }, JSON.stringify(x));
      await assert.rejects(hp.begin(ctx), code('ERR_NOT_HOME'));
    }
    assert.deepEqual(calls, []);
  });

  it('a device behind another router, and the MAC of the router of the home', async () => {
    const nat = req(anna, 'anna', { local: '192.168.77.5' });
    await prove(nat, MAC.moved, { ip: IP.moved });
    assert.deepEqual(await hp.where(nat), { state: 'behind_router' });
    device(gw, 'router', anna); // even when somebody gave the router to a person
    const r = req(anna, 'router');
    await prove(r, MAC.router);
    assert.deepEqual(await hp.where(r), { state: 'behind_router' });
    await assert.rejects(hp.request({ actor: actorOf(anna), request: r }), code('ERR_INVALID'));
  });

  it('a gateway that is too old, one of two, one that does not answer, no filter at home; not too often', async () => {
    const ctx = req(anna, 'anna');
    meta(gw, ['dns', 'dns-grants']);
    assert.deepEqual(await hp.where(ctx), { state: 'gateway_old' });
    await assert.rejects(hp.begin(ctx), code('ERR_GATEWAY_OLD'));
    meta(gw); meta(gw2, ['dns']);
    assert.deepEqual(await hp.where(ctx), { state: 'gateway_old' }, 'the second one would go on blocking');
    meta(gw2);
    for (const a of [null, { status: 503, body: { error: 'port_busy' } }, { status: 200, body: { urls: ['https://evil.example/home-proof'], tlsSha256: PIN } }, { status: 200, body: { urls: ['https://192.168.1.5:8444/home-proof'], tlsSha256: 'x' } }]) {
      answers['/api/home-proof/open'] = a;
      await assert.rejects(hp.begin(req(anna, 'anna', { tokenId: 50 })), code('ERR_UNAVAILABLE'));
    }
    dns.writeHome([gw, gw2], { enabled: false });
    assert.deepEqual(await hp.where(ctx), { state: 'filter_off' });
    answers['/api/home-proof/open'] = { status: 200, body: { urls: ['https://192.168.1.5:8444/home-proof'], tlsSha256: PIN } };
    const many = req(anna, 'anna', { tokenId: 51 });
    for (let i = 0; i < proof.LIMITS.perToken; i++) await hp.begin(many);
    await assert.rejects(hp.begin(many), code('ERR_LIMIT'));
  });
});

describe('grants', () => {
  it('go to every gateway of the home with the MAC, and end when the device belongs to somebody else', async () => {
    await prove(req(anna, 'anna'), MAC.anna);
    await open(anna, 'anna');
    for (const id of [gw, gw2]) {
      const c = config(id);
      assert.deepEqual(c.grants.map((g) => [g.macs, g.pattern, g.overDeny, g.overDanger, Date.parse(g.until) - Date.parse(g.from)]), [[[MAC.anna], 'shop.example', false, false, 3600_000]]);
      assert.deepEqual([c.danger, c.recent, !!c.lists.malware], [['malware'], true, true], 'the dangerous ones are loaded although no profile uses them');
    }
    assert.deepEqual(config(other).grants, []);
    assert.deepEqual(calls.filter((x) => x[0] === 'notify').map((x) => x[1]).sort(), [gw, gw2].sort());
    db.prepare('UPDATE netwatch_devices SET owner_user_id = ? WHERE mac = ?').run(mia, MAC.anna);
    assert.deepEqual(config(gw).grants, []);
    assert.equal(hp.sweep(), 1);
    assert.equal(count('home_page_grants'), 0);
  });

  it('the assignment changes during the ten minutes, or while the gateway is asked: nothing opens', async () => {
    const ctx = req(anna, 'anna');
    await prove(ctx, MAC.anna);
    answers['/api/dns/test'] = () => { db.prepare('UPDATE netwatch_devices SET owner_user_id = ? WHERE id = ?').run(mia, dev.anna); return { status: 200, body: { action: 'block', reason: 'list', danger: false } }; };
    await assert.rejects(open(anna, 'anna'), code('ERR_NOT_FOUND'));
    assert.deepEqual(await hp.where(ctx), { state: 'unassigned' });
    assert.equal(count('home_page_grants'), 0);
  });

  it('two gateways that know different owners: nobody\'s until it is settled', async () => {
    await prove(req(anna, 'anna'), MAC.anna);
    device(gw2, 'anna', mia);
    assert.deepEqual(await hp.where(req(anna, 'anna')), { state: 'unassigned' });
  });

  it('the device gets another MAC: the grant stays with the old one, the new one has to be proven and assigned', async () => {
    const ctx = req(anna, 'anna');
    await prove(ctx, MAC.anna);
    await open(anna, 'anna');
    await prove(ctx, MAC.moved);
    assert.deepEqual(await hp.where(ctx), { state: 'unassigned' });
    await assert.rejects(open(anna, 'anna'), code('ERR_NOT_FOUND'), 'the one before is not the one they are on');
    assert.deepEqual(config(gw).grants.map((g) => g.macs), [[MAC.anna]]);
  });

  it('dangerous, always blocked, whole endings, too long, too many; a role lost in between', async () => {
    await prove(req(anna, 'anna'), MAC.anna); await prove(req(admin, 'boss'), MAC.boss);
    const danger = { status: 200, body: { action: 'block', reason: 'list', danger: true } };
    await assert.rejects(open(anna, 'anna', { domain: 'co.uk' }), code('ERR_PAGE_SUFFIX'));
    await assert.rejects(open(anna, 'anna', { minutes: 36 * 60 + 1 }), code('ERR_INVALID'));
    answers['/api/dns/test'] = danger;
    await assert.rejects(open(anna, 'anna', { danger: true, minutes: 5 }), code('ERR_PAGE_DANGER'));
    await assert.rejects(open(admin, 'boss', { minutes: 5 }), code('ERR_PAGE_DANGER'));
    await assert.rejects(open(admin, 'boss', { danger: true }), code('ERR_INVALID'));
    await assert.rejects(open(admin, 'anna', { danger: true, minutes: 5 }, req(admin, 'boss')), code('ERR_PAGE_DANGER'), 'not for somebody else');
    assert.equal((await open(admin, 'boss', { danger: true, minutes: 15 })).danger, true);
    answers['/api/dns/test'] = { status: 200, body: { action: 'block', reason: 'list' } };
    await assert.rejects(open(anna, 'anna'), code('ERR_UNAVAILABLE'), 'not known whether it is dangerous');
    answers['/api/dns/test'] = { status: 200, body: { action: 'block', reason: 'deny', danger: false } };
    await prove(req(mia, 'mia'), MAC.mia);
    await assert.rejects(open(mia, 'mia', { domain: 'x.never.example' }), code('ERR_PAGE_DENIED'));
    assert.equal(config(gw).grants.find((g) => g.macs[0] === MAC.mia), undefined);
    for (let i = 0; i < 10; i++) await open(anna, 'anna', { domain: `s${i}.example` });
    await assert.rejects(open(anna, 'anna', { domain: 'one-more.example' }), code('ERR_PAGE_LIMIT'));
    await open(anna, 'anna', { domain: 's1.example' });
    answers['/api/dns/test'] = () => { db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(anna); return { status: 200, body: { action: 'block', danger: false } }; };
    await assert.rejects(open(anna, 'anna', { domain: 's2.example' }), code('ERR_FORBIDDEN'));
  });

  it('for somebody else by the number of the device (a parent\'s answer), never an administrator\'s; the log names no page', async () => {
    await assert.rejects(open(anna, 'mia', { userId: anna }, null), code('ERR_NOT_FOUND'), 'meant for somebody else');
    const g = await open(anna, 'mia', { userId: mia }, null);
    assert.equal(g.userId, mia);
    await assert.rejects(open(anna, 'boss', {}, null), code('ERR_NOT_FOUND'));
    await assert.rejects(open(mia, 'anna', {}, null), code('ERR_NOT_FOUND'), 'a child for a parent');
    db.prepare("UPDATE group_members SET role = 'member' WHERE user_id = ?").run(anna);
    try {
      await assert.rejects(open(anna, 'mia', {}, null), code('ERR_NOT_FOUND'), 'no parent');
      assert.equal(hp.end({ id: g.id }, { actor: actorOf(anna) }), 0);
    } finally { db.prepare("UPDATE group_members SET role = 'parent' WHERE user_id = ?").run(anna); }
    await assert.rejects(open(anna, 'free', {}, null), code('ERR_NOT_FOUND'));
    await assert.rejects(open(anna, 'anna', {}, null), code('ERR_NOT_FOUND'), 'the own one only with the proof');
    assert.equal(hp.end({ id: g.id }, { actor: actorOf(mia) }), 1);
    const log = JSON.stringify(db.prepare('SELECT * FROM activity_log').all());
    assert.ok(log.includes('home_page_allowed') && !log.includes('shop.example') && !log.includes(MAC.mia));
  });

  it('switched off: nothing in the config, what runs ends', async () => {
    await prove(req(anna, 'anna'), MAC.anna);
    await open(anna, 'anna');
    const was = vd.allowedPlugins;
    vd.allowedPlugins = () => [];
    try {
      assert.deepEqual(['grants', 'danger', 'recent'].map((k) => config(gw)[k]), [undefined, undefined, undefined]);
      assert.deepEqual(await hp.where(req(anna, 'anna')), { state: 'off' });
    } finally { vd.allowedPlugins = was; }
    vd.set({ pages: { allow: false } }, { actor: actorOf(admin) });
    assert.equal(count('home_page_grants'), 0);
    vd.set({ pages: { allow: true } }, { actor: actorOf(admin) });
  });
});

describe('recently blocked', () => {
  it('only for the person proven to be on it, from every gateway, and nothing from before it was theirs', async () => {
    const ctx = req(anna, 'anna');
    answers['/api/dns/recent'] = (_b, id) => ({ status: 200, body: { entries: id === gw ? [{ name: 'alt.example', agoMs: 300_000, list: 'ads', danger: false }, { name: 'neu.example', agoMs: 60_000, list: 'ads', danger: false }] : [{ name: 'neu.example', agoMs: 20_000, list: 'ads', danger: false }, { name: 'bad name', agoMs: 1 }] } });
    await assert.rejects(hp.recent({ actor: actorOf(anna), request: ctx }), code('ERR_FORBIDDEN'));
    await prove(ctx, MAC.anna);
    assert.deepEqual((await hp.recent({ actor: actorOf(anna), request: ctx })).map((e) => [e.domain, e.agoSeconds]), [['neu.example', 20], ['alt.example', 300]]);
    // an administrator gives it to themselves: what Anna was refused is not theirs to read
    db.prepare('UPDATE netwatch_devices SET owner_user_id = ?, decided_at = ? WHERE id = ?').run(admin, Date.now() - 120_000, dev.anna);
    const boss = req(admin, 'anna');
    await prove(boss, MAC.anna);
    assert.deepEqual((await hp.recent({ actor: actorOf(admin), request: boss })).map((e) => e.domain), ['neu.example']);
    await assert.rejects(hp.recent({ actor: actorOf(anna), request: ctx }), code('ERR_FORBIDDEN'));
  });
});

describe('„Um Zuordnung bitten“', () => {
  const ask = async (userId, key) => { const ctx = req(userId, key); await prove(ctx, MAC[key]); return hp.request({ actor: actorOf(userId), request: ctx }); };
  const first = () => hp.requests(minor)[0];

  it('the administrator sees what was seen, what is only claimed, and what would hold; then it is theirs', async () => {
    const r = await ask(anna, 'free');
    assert.deepEqual([r.fresh, (await ask(anna, 'free')).fresh], [true, false]);
    assert.deepEqual(await hp.where(req(anna, 'free')), { state: 'requested' });
    const p = first();
    assert.deepEqual([p.person.name, p.person.kind, p.seen.home, p.seen.mac, p.seen.owner, p.claimed], ['Anna', 'adult', 'zuhause', MAC.free, null, { name: 'free-handy', vendor: 'Beispiel Mobil' }]);
    assert.deepEqual([p.filter.before.name, p.filter.after.name, p.filter.same, p.freed], ['Standard', 'Standard', true, []]);
    assert.throws(() => hp.answer({ id: p.id, allow: true, digest: p.digest }, { actor: actorOf(anna) }, minor), code('ERR_NOT_ADMIN'));
    assert.deepEqual(hp.answer({ id: p.id, allow: true, digest: p.digest }, { actor: actorOf(admin) }, minor), { allowed: true, userId: anna });
    assert.deepEqual(await hp.where(req(anna, 'free')), { state: 'ready', device: { id: dev.free, name: 'free-handy' } });
    assert.throws(() => hp.answer({ id: p.id, allow: true, digest: p.digest }, { actor: actorOf(admin) }, minor), code('ERR_NOT_FOUND'));
  });

  it('a router or repeater is named as one', async () => {
    for (const [hostname, vendor, is] of [['fritz-repeater', null, true], ['gast', 'TP-Link Technologies', true], ['wohnzimmer-AP', null, true], ['handy', 'Beispiel Mobil', false], ['laptop-kaputt', null, false]]) {
      db.prepare('DELETE FROM home_device_requests').run();
      db.prepare('UPDATE netwatch_devices SET hostname = ?, vendor = ? WHERE id = ?').run(hostname, vendor, dev.free);
      await ask(anna, 'free');
      assert.equal(first().maybeRouter, is, hostname);
    }
  });

  it('the device of a child: whose it is, which times fall away, and what runs on it ends', async () => {
    await open(anna, 'mia', {}, null);
    await ask(anna, 'mia');
    const p = first();
    assert.deepEqual([p.seen.owner, p.filter.before.name, p.filter.after.name, p.filter.same, p.running], [{ id: mia, name: 'Mia', kind: 'child' }, 'Kinder', 'Standard', false, 1]);
    assert.ok(p.freed.length && p.freed.every((x) => x.what === 'all'), JSON.stringify(p.freed));
    hp.answer({ id: p.id, allow: true, digest: p.digest }, { actor: actorOf(admin) }, minor);
    assert.equal(count('home_page_grants'), 0);
  });

  it('something changed between seeing and saying yes: asked again', async () => {
    const say = (p) => hp.answer({ id: p.id, allow: true, digest: p.digest }, { actor: actorOf(admin) }, minor);
    const s = () => dns.get(gw);
    for (const change of [
      () => db.prepare('UPDATE netwatch_devices SET owner_user_id = ? WHERE id = ?').run(mia, dev.free),
      () => dns.writeHome([gw, gw2], { ...s(), profiles: s().profiles.map((x) => (x.id === 'kids' ? { ...x, schedules: [] } : x)) }),
      () => dns.writeHome([gw, gw2], { ...s(), profiles: s().profiles.map((x) => (x.id === 'kids' ? { ...x, users: [mia, anna] } : x)) }),
    ]) {
      db.prepare('DELETE FROM home_device_requests').run();
      await ask(anna, 'free');
      const p = first();
      change();
      if (first().digest !== p.digest) assert.throws(() => say(p), code('ERR_CHANGED')); else assert.ok(change.toString().includes('schedules: []'), 'the times of a profile it has nothing to do with');
    }
    db.prepare('DELETE FROM home_device_requests').run();
    await ask(anna, 'free');
    const p = first();
    assert.throws(() => hp.answer({ id: p.id, allow: true, digest: p.digest }, { actor: actorOf(admin) }, (id) => id === anna), code('ERR_CHANGED'), 'a child, not an adult');
    assert.throws(() => hp.answer({ id: p.id, allow: true }, { actor: actorOf(admin) }, minor), code('ERR_CHANGED'));
  });

  it('declined: not for the same device again that day; three a day; taken back', async () => {
    const r = await ask(anna, 'free');
    hp.answer({ id: r.id, allow: false }, { actor: actorOf(admin) }, minor);
    assert.equal(db.prepare('SELECT owner_user_id AS o FROM netwatch_devices WHERE id = ?').get(dev.free).o, null);
    await assert.rejects(ask(anna, 'free'), code('ERR_LIMIT'));
    await ask(anna, 'mia'); await ask(anna, 'moved');
    await assert.rejects(ask(anna, 'boss'), code('ERR_LIMIT'));
    await assert.rejects(ask(mia, 'mia'), code('ERR_INVALID'), 'it is hers already');
    await prove(req(anna, 'moved'), MAC.moved);
    assert.equal(await hp.withdraw({ actor: actorOf(anna), request: req(anna, 'moved') }), 1);
    assert.equal(await hp.withdraw({ actor: actorOf(mia), request: req(mia, 'mia') }), 0);
  });

  it('asking and taking back in turns is no way around three a day', async () => {
    db.prepare('DELETE FROM home_device_requests').run();
    const back = () => hp.withdraw({ actor: actorOf(anna), request: req(anna, 'free') });
    for (let i = 0; i < 3; i++) {
      assert.equal((await ask(anna, 'free')).fresh, true);
      assert.equal(await back(), 1);
      assert.equal(await back(), 0, 'once');
      assert.deepEqual(hp.requests(minor), [], 'nobody is asked any more');
      assert.equal((await hp.where(req(anna, 'free'))).state, 'unassigned');
    }
    await assert.rejects(ask(anna, 'free'), code('ERR_LIMIT'));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM home_device_requests').get().n, 3);
  });
});

describe('the plugin API (gc.vpnDns.home) and the endpoint of the gateway', () => {
  const plugin = { id: 'dns-demo', manifest: { permissions: { vpnDns: true, vpnDnsPages: true } } };
  const host = () => require('../src/services/plugins/hostApi');
  /** A plugin call while the request of this person is being answered. */
  const during = (userId, key, write, fn) => require('../src/services/plugins/requestRefs').run('dns-demo', req(userId, key), (ref) => require('../src/services/plugins/personContext').run('dns-demo', userId, write, () => fn(ref)));
  const call = (op, a) => host().handle(plugin, `vpnDns.${op}`, a);

  it('a person\'s own device only inside their own request, never with an invented or foreign reference', async () => {
    const c = await during(anna, 'anna', true, (ref) => call('homeProve', { ref }));
    proof.accept(gw, { hash: hash(c.nonce), mac: MAC.anna, ip: IP.anna });
    const target = { homeDevice: dev.anna, domain: 'shop.example', minutes: 15 };
    let old;
    const g = await during(anna, 'anna', true, async (ref) => { old = ref; assert.equal((await call('homeWhere', { ref })).state, 'ready'); return call('homeGrant', { ref, target }); });
    assert.equal(g.homeDevice, dev.anna);
    for (const ref of [undefined, 'x', 'f'.repeat(32), old]) await assert.rejects(call('homeWhere', { ref }), code('ERR_NOT_IN_REQUEST'));
    await assert.rejects(call('homeGrant', { target, actor: anna }), code('ERR_NOT_FOUND'), 'in the background, in her name');
    // Mia's request is in flight as well: her reference does not become Anna's
    await during(mia, 'mia', true, (ref) => assert.rejects(call('homeGrant', { ref, target, actor: anna }), code('ERR_NOT_FOUND')));
    await during(anna, 'anna', true, (ref) => assert.rejects(call('homeAnswer', { ref, target: { id: 1, allow: true } }), code('ERR_NOT_ADMIN')));
    await assert.rejects(call('homeAnswer', { target: { id: 1, allow: true }, actor: admin }), code('ERR_NOT_PERSON'), 'an administrator who is not there');
    await assert.rejects(call('homeRequests', { actor: anna }), code('ERR_NOT_ADMIN'));
    const without = { ...plugin, manifest: { permissions: { vpnDns: true } } };
    for (const op of ['homeWhere', 'homeGrants', 'homeRequests']) await assert.rejects(host().handle(without, `vpnDns.${op}`, {}), code('ERR_VPN_DNS_DENIED'));
  });

  it('POST /api/v1/gateway/home-proof: only with the token of the gateway; 404 for an unknown number', async () => {
    const app = require('supertest')(require('../src/app').createApp());
    const c = await hp.begin(req(anna, 'anna'));
    const body = { hash: hash(c.nonce), mac: MAC.anna, ip: IP.anna };
    await app.post('/api/v1/gateway/home-proof').send(body).expect(401);
    const send = () => app.post('/api/v1/gateway/home-proof').set('Authorization', `Bearer ${gwToken}`).send(body);
    await send().expect(200, { ok: true });
    await send().expect(404, { ok: false });
    assert.equal((await hp.where(req(anna, 'anna'))).state, 'ready');
  });
});
