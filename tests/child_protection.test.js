'use strict';

// Notices about VPN devices of children on which the rules of their home do not hold (services/childProtection.js): the
// dashboard, „Sicherheit“ and „Gerät hinzufügen“. Nothing is locked or changed. The measure itself: assistant_setup_phone.test.js.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getAgent, getCsrf } = require('./helpers/setup');
const H = require('./helpers/notify');

const config = require('../config/default');
const NIGHT = { days: [1, 2, 3, 4, 5, 6, 7], from: '20:00', to: '07:00', block: 'all' };
let app;
let agent;
let db;
let dns;
let vpn;
let child;
let home;
let kids;
let mia;
let tablet;
let was;

before(async () => {
  ({ app } = await setup());
  agent = getAgent();
  db = require('../src/db/connection').getDb();
  dns = require('../src/services/homeDns');
  vpn = require('../src/services/vpnDns');
  child = require('../src/services/childProtection');
  home = (await require('../src/services/gateways').createGateway({ name: 'Zuhause' })).peer.id;
  dns.setGeneral(home, { enabled: true });
  kids = dns.createProfile(home, { name: 'Kinder' }).id;
  mia = H.makeUser('mia', { role: 'user' });
  db.prepare("UPDATE users SET display_name = 'Mia Muster' WHERE id = ?").run(mia);
  const g = db.prepare("INSERT INTO groups (name, kind) VALUES ('Familie Muster', 'family')").run().lastInsertRowid;
  db.prepare("INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, 'child')").run(g, mia);
  was = [vpn.available, vpn.status, config.dns.enabled];
});
after(() => { [vpn.available, vpn.status, config.dns.enabled] = was; teardown(); });
const device = (name, x = {}) => Number(db.prepare("INSERT INTO peers (name, public_key, allowed_ips, dns, enabled, peer_type, user_id) VALUES (?, ?, ?, ?, ?, 'regular', ?)").run(name, `k-${name}`, `10.8.0.${100 + name.length}/32`, x.dns || '10.8.0.1', x.enabled ?? 1, x.user === undefined ? mia : x.user).lastInsertRowid);
const inVpn = (profile, all = {}) => {
  vpn.available = () => true;
  vpn.status = () => ({ state: 'filtering' });
  config.dns.enabled = true;
  db.prepare('DELETE FROM vpn_dns').run();
  db.prepare('INSERT INTO vpn_dns (id, settings, updated_at) VALUES (1, ?, 1)').run(JSON.stringify({ enabled: true, ...all, profiles: [{ id: 'default' }, { id: 'kinder', name: 'Kinder', users: [mia], ...profile }] }));
};
const pause = (scope, id, ago, until = null) => db.prepare('INSERT INTO vpn_dns_pauses (scope, target_id, until_at, automated, created_at) VALUES (?, ?, ?, 0, ?)').run(scope, id, until, Date.now() - ago);
beforeEach(() => {
  [vpn.available, vpn.status, config.dns.enabled] = was;
  for (const t of ['vpn_dns', 'vpn_dns_pauses', 'home_internet']) db.prepare(`DELETE FROM ${t}`).run();
  db.prepare("DELETE FROM peers WHERE peer_type = 'regular'").run();
  db.prepare('DELETE FROM settings WHERE key = ?').run(child.DISMISSED_KEY);
  db.prepare("UPDATE users SET enabled = 1").run();
  dns.updateProfile(home, kids, { users: [mia], schedules: [NIGHT] });
  tablet = device('Tablet');
});
const whys = () => child.notices().map((n) => `${n.why}:${n.devices}`);
const post = (url, body) => agent.post(url).set('X-CSRF-Token', getCsrf()).send(body);
const rows = async (a = agent) => (await a.get('/api/v1/dashboard/problems').expect(200)).body.problems.filter((p) => p.kind === 'child_vpn');
const check = async () => (await agent.get('/api/v1/security/check').expect(200)).body.checks.find((c) => c.id === 'child_vpn');

describe('what is a notice', () => {
  it('nothing filtered in the VPN, not the same rules, another DNS server, excluded', () => {
    assert.deepEqual(whys(), ['off:Tablet']);
    inVpn({ schedules: [] });
    assert.deepEqual(whys(), ['rules:Tablet']);
    inVpn({ schedules: [NIGHT] });
    assert.deepEqual(whys(), []);
    device('Fremd-DNS', { dns: '10.8.0.1,1.1.1.1' });
    assert.deepEqual(whys(), ['device:Fremd-DNS']);
    inVpn({ schedules: [NIGHT] }, { excluded: [tablet] });
    assert.deepEqual(whys(), ['device:Fremd-DNS,Tablet']);
    inVpn({ home: { gateway: home, profile: kids } });
    assert.deepEqual(whys(), ['device:Fremd-DNS'], 'linked it holds');
  });

  it('one device with a profile of its own counts by that', () => {
    inVpn({ schedules: [NIGHT] });
    const phone = device('Handy');
    db.prepare('UPDATE vpn_dns SET settings = json_insert(settings, \'$.profiles[#]\', json(?))').run(JSON.stringify({ id: 'frei', name: 'Frei', peers: [phone] }));
    assert.deepEqual(whys(), ['rules:Handy']);
  });

  it('no rules at home, no child, switched off, somebody else’s device: nothing', () => {
    dns.updateProfile(home, kids, { schedules: [] });
    assert.deepEqual(whys(), []);
    dns.updateProfile(home, kids, { schedules: [NIGHT] });
    db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(tablet);
    assert.deepEqual(whys(), []);
    db.prepare('UPDATE peers SET enabled = 1, user_id = NULL WHERE id = ?').run(tablet);
    assert.deepEqual(whys(), []);
    db.prepare('UPDATE peers SET user_id = ? WHERE id = ?').run(mia, tablet);
    db.prepare("UPDATE group_members SET role = 'parent'").run();
    try { assert.deepEqual(whys(), []); } finally { db.prepare("UPDATE group_members SET role = 'child'").run(); }
    db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(mia);
    assert.deepEqual(whys(), []);
  });

  it('does not flicker: an outage, a short suspension, a pause of the internet', () => {
    inVpn({ schedules: [NIGHT] });
    vpn.status = () => ({ state: 'fallback' });
    assert.deepEqual(whys(), []);
    pause('all', 0, 10 * 60000);
    assert.deepEqual(whys(), []);
    db.prepare('DELETE FROM vpn_dns_pauses').run();
    pause('user', mia, 61 * 60000);
    assert.deepEqual(whys(), ['paused:Tablet']);
    db.prepare('DELETE FROM vpn_dns_pauses').run();
    pause('peer', tablet, 61 * 60000);
    assert.deepEqual(whys(), ['paused:Tablet']);
    db.prepare('DELETE FROM vpn_dns_pauses').run();
    dns.updateProfile(home, kids, { schedules: [] });
    db.prepare("INSERT INTO home_internet (user_id, kind, until_at, created_at) VALUES (?, 'pause', ?, 1)").run(mia, Date.now() + 3600000);
    vpn.available = was[0];
    assert.deepEqual(whys(), []);
  });

  it('only looks: no device, profile or right changes', () => {
    const all = () => JSON.stringify(['peers', 'users', 'vpn_dns', 'gateway_dns', 'api_tokens'].map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
    const before = all();
    child.notices();
    assert.equal(all(), before);
  });
});

describe('where it shows', () => {
  it('the dashboard: who, which devices, why, where to put it right', async () => {
    const [p] = await rows();
    assert.deepEqual([p.severity, p.child.name, p.child.devices, p.child.why, p.child.home], ['warning', 'Mia Muster', ['Tablet'], 'off', 'Kinder']);
    assert.equal(p.href, '/settings/plugins/catalog/gatecontrol-dns');
  });

  it('hidden for everybody, back when something else holds, and after it was right once', async () => {
    const [p] = await rows();
    const url = '/api/v1/system/notices/child-vpn/dismiss';
    await post(url, { id: p.child.key, sig: 'x' }).expect(409);
    await post(url, { id: p.child.key, sig: p.child.sig }).expect(200);
    assert.deepEqual(await rows(), []);
    assert.equal((await check()).status, 'fail', '„Sicherheit“ goes on saying it');
    device('Handy');
    const [q] = await rows();
    assert.deepEqual(q.child.devices, ['Handy', 'Tablet']);
    await post(url, { id: q.child.key, sig: q.child.sig }).expect(200);
    dns.updateProfile(home, kids, { schedules: [{ ...NIGHT, from: '19:00' }] });
    const [r] = await rows();
    assert.ok(r, 'other times at home');
    await post(url, { id: r.child.key, sig: r.child.sig }).expect(200);
    inVpn({ schedules: [{ ...NIGHT, from: '19:00' }] });
    assert.deepEqual(await rows(), []);
    vpn.available = was[0];
    assert.equal((await rows()).length, 1);
  });

  it('only a notice that exists is kept, as a list; what is broken in there hides nothing', async () => {
    const settings = require('../src/services/settings');
    const url = '/api/v1/system/notices/child-vpn/dismiss';
    const [p] = await rows();
    for (const id of ['__proto__', 'constructor', 'toString']) {
      await post(url, { id, sig: p.child.sig }).expect(409);
      await agent.post(url).set('X-CSRF-Token', getCsrf()).set('Content-Type', 'application/json').send(`{"id":"${id}","sig":"${p.child.sig}","__proto__":{"x":1}}`).expect(409);
    }
    assert.equal(settings.get(child.DISMISSED_KEY, null), null, 'nothing stored');
    for (const v of ['{', 'null', '5', '{"__proto__":"x"}', '[null,1,"a",{},{"id":1,"sig":2},{"id":"__proto__","sig":"x"}]']) {
      settings.set(child.DISMISSED_KEY, v);
      assert.equal((await rows()).length, 1, v);
    }
    await post(url, { id: p.child.key, sig: p.child.sig }).expect(200);
    await post(url, { id: p.child.key, sig: p.child.sig }).expect(200);
    assert.deepEqual(JSON.parse(settings.get(child.DISMISSED_KEY)), [{ id: p.child.key, sig: p.child.sig }]);
    assert.deepEqual(await rows(), []);
  });

  it('„Sicherheit“: the check with person, devices and reason; right, and without children', async () => {
    const c = await check();
    assert.deepEqual([c.severity, c.status, c.items.map((i) => [i.kind, i.id, i.label, i.why])], ['warning', 'fail', [['user', mia, 'Mia Muster: Tablet', 'off']]]);
    assert.equal(c.fix.type, 'link');
    inVpn({ schedules: [NIGHT] });
    assert.equal((await check()).status, 'pass');
    db.prepare("UPDATE group_members SET role = 'parent'").run();
    try { assert.equal((await check()).status, 'na'); } finally { db.prepare("UPDATE group_members SET role = 'child'").run(); }
  });

  it('„Gerät hinzufügen“: only for a child, with what would hold', async () => {
    const of = async (id) => (await agent.get(`/api/v1/users/${id}`).expect(200)).body.child;
    assert.deepEqual([(await of(mia)).why, (await of(mia)).home], ['off', 'Kinder']);
    inVpn({ schedules: [NIGHT] });
    assert.deepEqual([(await of(mia)).why, (await of(mia)).profile], [null, 'Kinder']);
    assert.equal(await of(db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id), null);
  });

  it('for administrators alone: an API token and the KI-Assistent do not hear of it', async () => {
    const t = require('../src/services/tokens').create({ name: 'read', scopes: ['read-only', 'routes'] });
    const get = (u) => supertest(app).get(u).set('Authorization', `Bearer ${t.rawToken}`);
    const d = await get('/api/v1/dashboard/problems');
    assert.equal(d.status, 200);
    const s = await get('/api/v1/security/check');
    assert.equal(s.status, 200);
    for (const r of [d, s]) assert.ok(!JSON.stringify(r.body).includes('Mia'));
    await supertest(app).post('/api/v1/system/notices/child-vpn/dismiss').set('Authorization', `Bearer ${t.rawToken}`).send({}).expect((r) => assert.ok(r.status === 401 || r.status === 403));
    assert.ok(!JSON.stringify(await require('../src/services/dashboardProblems').list()).includes('Mia'));
  });
});
