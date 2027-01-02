'use strict';

// Fernseher als Haushaltsgeräte (services/household.js, docs/feature-household-devices.md):
// a GateControl TV belongs to nobody. Conversion of the existing TVs (at the start and on the first request),
// the household account, the hard block in the core — also for a direct API call with the TV's token — the
// plugin contract app.household (plugin list, API paths, media, quick actions, tiles, pushes), the pairing,
// the administrator's switch and the way back for a single TV.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const supertest = require('supertest');
const { helloPackage, HELLO } = require('./helpers/plugins');
const { setup, teardown, getCsrf } = require('./helpers/setup');
const H = require('./helpers/notify');

const API = '/api/v1/plugins';
const CLIENT = '/api/v1/client';
const helloManifest = JSON.parse(fs.readFileSync(path.join(HELLO, 'plugin.json'), 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));
const MEDIA = { maxBytes: 512 * 1024, types: ['image/png'], quotaDefault: '10MB' };

let app, agent, csrf, runtime, plugins, manifest, registry, hostApi, household, users, adminId;

// "hello": app.household (ping, echo/<one>/done, everything below cams/), media for household devices;
// "hello-np": an app plugin without app.household (like Mail, Notizen, Drive): invisible to household devices
function householdOverrides() {
  return {
    permissions: { ...clone(helloManifest.permissions), app: true },
    ui: { ...clone(helloManifest.ui), app: { label: 'Hallo', icon: 'M4 12h16' } },
    media: MEDIA,
    app: { household: { api: [['GET', 'ping'], ['POST', 'echo/*/done'], ['GET', 'cams/**']], media: true } },
  };
}
function personalOverrides() {
  return { id: 'hello-np', name: 'Persönlich', permissions: { ...clone(helloManifest.permissions), app: true }, media: MEDIA };
}

async function install(buf) {
  const r = await agent.post(API + '/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(buf).expect(200);
  assert.equal(r.body.canInstall, true, JSON.stringify(r.body.checks));
  await agent.post(API + '/install').set('X-CSRF-Token', csrf).send({ token: r.body.token, accept: true }).expect(200);
}
const kv = (id, key, value) => agent.post(`${API}/${id}/api/kv`).set('X-CSRF-Token', csrf).send({ key, value }).expect(200);
const kvGet = async (id, key) => (await agent.get(`${API}/${id}/api/kv`).query({ key }).expect(200)).body.value;
const as = (dev, method, p) => supertest(app)[method](CLIENT + p).set('X-API-Token', dev.raw);
const tokenRow = (id) => H.db().prepare('SELECT * FROM api_tokens WHERE id = ?').get(id);
const peerOwner = (id) => H.db().prepare('SELECT user_id FROM peers WHERE id = ?').get(id).user_id;

/** A person with a phone and a GateControl TV (paired the old way: a device of that person). */
function personWithTv(name) {
  const uid = H.makeUser(name);
  const phone = H.makeDevice(uid, { name: `${name}-phone`, scopes: ['client', 'client:services', 'client:traffic', 'client:dns', 'client:rdp'] });
  const tv = H.makeDevice(uid, { name: `${name}-tv`, platform: 'android-tv', scopes: ['client', 'client:services', 'client:traffic', 'client:dns', 'client:rdp'] });
  return { uid, phone, tv };
}

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  runtime = require('../src/services/plugins/runtime');
  plugins = require('../src/services/plugins');
  manifest = require('../src/services/plugins/manifest');
  registry = require('../src/services/plugins/registry');
  hostApi = require('../src/services/plugins/hostApi');
  household = require('../src/services/household');
  users = require('../src/services/users');
  adminId = H.db().prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  await install(helloPackage({ overrides: householdOverrides() }));
  await install(helloPackage({ overrides: personalOverrides() }));
  for (const id of ['hello', 'hello-np']) assert.equal(await runtime.waitRunning(id), true, id);
});
after(async () => { await plugins.stop(); teardown(); });
beforeEach(() => { require('../src/services/settings').set(household.SETTING_TV, '1'); });

describe('plugin.json app.household', () => {
  const base = () => ({ ...clone(helloManifest), permissions: { ...clone(helloManifest.permissions), app: true }, media: MEDIA });
  const check = (app, mut) => { const m = base(); m.app = app; if (mut) mut(m); return manifest.validate(m); };

  it('normalizes api / media / push; a plugin without the key has none', () => {
    const r = check({ household: { api: [['get', 'wall'], ['POST', 'tasks/*/done'], ['GET', 'cams/**'], ['GET', 'wall']], media: true } });
    assert.equal(r.ok, true, r.errors.join(', '));
    assert.deepEqual(r.manifest.app, { household: { api: [['GET', 'wall'], ['POST', 'tasks/*/done'], ['GET', 'cams/**']], media: true, push: [], pushDevices: [] } });
    assert.equal('app' in manifest.validate(base()).manifest, false, 'an older plugin keeps its manifest shape');
    assert.deepEqual(check({}).manifest.app, { household: null });
    assert.deepEqual(check({ household: {} }).manifest.app, { household: { api: [], media: false, push: [], pushDevices: [] } });
  });

  it('refuses what is not clear', () => {
    const errs = (app, mut) => check(app, mut).errors;
    assert.deepEqual(errs('yes'), ['app: invalid']);
    assert.deepEqual(errs({ tv: true }), ['app: invalid']);
    assert.deepEqual(errs({ household: { api: [['GET', 'wall']], extra: 1 } }), ['app.household: invalid']);
    for (const bad of [[['HEAD', 'wall']], [['GET', '/wall']], [['GET', 'wall/']], [['GET', 'a//b']], [['GET', '**/x']], [['GET', 'a b']],
      [['GET', 'wall', 'x']], ['GET wall'], [['GET', 'x'.repeat(201)]], [['GET', Array(13).fill('a').join('/')]], [['GET', 'a?b']]]) {
      assert.deepEqual(errs({ household: { api: bad } }), ['app.household.api: invalid'], JSON.stringify(bad));
    }
    assert.deepEqual(errs({ household: { api: Array(65).fill(['GET', 'wall']) } }), ['app.household.api: invalid']);
    assert.deepEqual(errs({ household: { api: [['GET', 'wall']] } }, (m) => { m.permissions.app = false; }), ['app.household.api: needs permissions.app']);
    assert.deepEqual(errs({ household: { media: true } }, (m) => { delete m.media; }), ['app.household.media: needs media']);
    assert.deepEqual(errs({ household: { media: 'yes' } }), ['app.household.media: invalid']);
    assert.deepEqual(errs({ household: { push: ['bell'] } }), ['app.household.push: unknown topic bell']);
    const withTopics = (m) => { m.permissions.notify = true; m.notifyTopics = [{ id: 'bell', label: 'Klingel' }]; };
    assert.deepEqual(check({ household: { push: ['bell', 'bell'] } }, withTopics).manifest.app.household.push, ['bell']);
    assert.deepEqual(check({ household: { pushDevices: ['bell'] } }, withTopics).manifest.app.household.pushDevices, ['bell']);
    assert.deepEqual(errs({ household: { pushDevices: ['nope'] } }, withTopics), ['app.household.pushDevices: unknown topic nope']);
  });
});

describe('household account and the conversion of the existing TVs', () => {
  it('atStart: the TV of a person becomes a household device — token, peer, scopes, set_up_by, no pushes left; the phone stays', () => {
    const { uid, phone, tv } = personWithTv('conv-anna');
    // a personal push waiting for the TV
    H.db().prepare("INSERT INTO notifications (event_id, topic, source, priority, title, created_at) VALUES ('x', 'devices', 'test', 'normal', 'Mail von Ben', datetime('now'))").run();
    const nid = H.db().prepare('SELECT MAX(id) AS id FROM notifications').get().id;
    H.db().prepare("INSERT INTO notification_deliveries (notification_id, token_id, user_id, state, queued_at) VALUES (?, ?, ?, 'queued', datetime('now'))").run(nid, tv.tokenId, uid);

    assert.ok(household.atStart() >= 1);
    const hh = household.accountId();
    assert.ok(hh != null);
    const t = tokenRow(tv.tokenId);
    assert.equal(t.device_role, 'household');
    assert.equal(t.user_id, hh);
    assert.equal(t.set_up_by, uid);
    assert.deepEqual(JSON.parse(t.scopes), ['client', 'client:dns']);
    assert.equal(peerOwner(tv.peerId), hh, 'the VPN peer belongs to the household account (presence, location, traffic)');
    assert.equal(H.db().prepare('SELECT COUNT(*) AS n FROM notification_deliveries WHERE token_id = ?').get(tv.tokenId).n, 0);
    const p = tokenRow(phone.tokenId);
    assert.equal(p.device_role, 'personal');
    assert.equal(p.user_id, uid);
    assert.equal(peerOwner(phone.peerId), uid);
    // the former owner is told once, on their own devices — never on the TV
    const told = H.db().prepare("SELECT n.id FROM notifications n WHERE n.event_id = 'household' ORDER BY id DESC LIMIT 1").get();
    assert.ok(told);
    assert.deepEqual(H.deliveries(told.id).map((d) => d.token_id), [phone.tokenId]);
    // the activity log names it (and the access lists of routes follow: token_updated)
    assert.ok(H.db().prepare("SELECT 1 FROM activity_log WHERE event_type = 'token_updated' AND message LIKE '%is now a household device%'").get());
    // idempotent
    assert.equal(household.atStart(), 0);
  });

  it('the household account is no person: no login, no setup codes, no role, no password, not in the lists', async () => {
    personWithTv('conv-acc');
    household.atStart();
    const hh = household.accountId();
    const u = users.getById(hh);
    assert.equal(u.system_account, 'household');
    assert.equal(u.has_password, false);
    assert.equal(users.canWebLogin({ ...u, self_service_enabled: 1 }), false);
    assert.equal(users.mayEnroll({ ...u, self_enroll_enabled: 1 }), false);
    assert.ok(!users.list().some((x) => x.id === hh));
    assert.ok(!users.listForAdmin().some((x) => x.id === hh));
    await assert.rejects(users.changeRole(hh, 'admin', { password: 'Sup3r-Secret-Pass!' }), { code: 'SYSTEM_ACCOUNT' });
    await assert.rejects(users.setPassword(hh, 'Sup3r-Secret-Pass!'), { code: 'SYSTEM_ACCOUNT' });
    assert.throws(() => users.setSelfEnroll(hh, true), { code: 'SYSTEM_ACCOUNT' });
    assert.throws(() => users.remove(hh), { code: 'SYSTEM_ACCOUNT' });
    assert.throws(() => require('../src/services/userInvites').create(hh), { code: 'SYSTEM_ACCOUNT' });
    const r = await agent.delete(`/api/v1/users/${hh}`).set('X-CSRF-Token', csrf);
    assert.equal(r.body.ok, false);
    // the plugins' people list (gc.users.list) never has it
    const list = (await agent.get(`${API}/hello/api/users`).expect(200)).body.users;
    assert.ok(list.length > 0 && !list.some((x) => x.id === hh));
    // only one household account, whatever happens
    assert.equal(household.ensureAccount(), hh);
  });

  it('a personal TV token that shows up with the TV platform becomes a household device on that request', async () => {
    const uid = H.makeUser('lazy-ben');
    const dev = H.makeDevice(uid, { name: 'lazy-tv', app: false, scopes: ['client', 'client:rdp'] });
    assert.equal(tokenRow(dev.tokenId).device_role, 'personal');
    // a phone header changes nothing
    await supertest(app).get(CLIENT + '/ping').set('X-API-Token', dev.raw).set('X-Client-Platform', 'android').expect(200);
    assert.equal(tokenRow(dev.tokenId).device_role, 'personal');
    const r = await supertest(app).get(CLIENT + '/me/profile').set('X-API-Token', dev.raw).set('X-Client-Platform', 'android-tv');
    assert.equal(r.status, 403, 'blocked already on the request that converted it');
    assert.equal(r.body.code, 'household_not_allowed');
    assert.equal(tokenRow(dev.tokenId).device_role, 'household');
    assert.deepEqual(JSON.parse(tokenRow(dev.tokenId).scopes), ['client']);
  });

  it('setting off: no conversion; the administrator turns a single TV back (pinned) and again', async () => {
    require('../src/services/settings').set(household.SETTING_TV, '0');
    const { uid, tv } = personWithTv('off-cleo');
    assert.equal(household.atStart(), 0);
    await supertest(app).get(CLIENT + '/ping').set('X-API-Token', tv.raw).set('X-Client-Platform', 'android-tv').expect(200);
    assert.equal(tokenRow(tv.tokenId).device_role, 'personal');
    // on again: converts at once
    const on = await agent.put('/api/v1/settings/household').set('X-CSRF-Token', csrf).send({ enabled: true }).expect(200);
    assert.equal(on.body.data.enabled, true);
    assert.equal(tokenRow(tv.tokenId).device_role, 'household');
    assert.ok(on.body.data.devices.some((d) => d.id === tv.tokenId && d.setUpBy && d.setUpBy.id === uid));
    // back to the person who paired it: personal, the person's app scopes, pinned
    const back = await agent.post(`/api/v1/settings/household/devices/${tv.tokenId}/personal`).set('X-CSRF-Token', csrf).send({}).expect(200);
    const t = tokenRow(tv.tokenId);
    assert.deepEqual([t.device_role, t.user_id, t.device_role_pinned], ['personal', uid, 1]);
    assert.ok(JSON.parse(t.scopes).includes('client:rdp'));
    assert.equal(peerOwner(tv.peerId), uid);
    assert.ok(back.body.data.personal.some((d) => d.id === tv.tokenId && d.pinned));
    // pinned: neither the start nor a request takes it again
    household.atStart();
    await supertest(app).get(CLIENT + '/ping').set('X-API-Token', tv.raw).set('X-Client-Platform', 'android-tv').expect(200);
    assert.equal(tokenRow(tv.tokenId).device_role, 'personal');
    // and back to a household device by hand
    await agent.post(`/api/v1/settings/household/devices/${tv.tokenId}/household`).set('X-CSRF-Token', csrf).send({}).expect(200);
    assert.equal(tokenRow(tv.tokenId).device_role, 'household');
    // errors
    assert.equal((await agent.post('/api/v1/settings/household/devices/999999/personal').set('X-CSRF-Token', csrf).send({}).expect(404)).body.code, 'not_found');
    assert.equal((await agent.put('/api/v1/settings/household').set('X-CSRF-Token', csrf).send({ enabled: 'yes' }).expect(400)).body.ok, false);
  });

  it('the settings API is for an administrator session only', async () => {
    const adminTok = require('../src/services/tokens').create({ name: 'hh-admin-script', scopes: ['full-access'], userId: adminId }, '127.0.0.1').rawToken;
    await supertest(app).get('/api/v1/settings/household').set('X-API-Token', adminTok).expect(403);
    const { tv } = personWithTv('hh-api');
    household.atStart();
    await supertest(app).get('/api/v1/settings/household').set('X-API-Token', tv.raw).expect(403);
  });
});

describe('the hard block in the core (a direct API call with the TV token)', () => {
  let tv, phone;
  before(() => { ({ tv, phone } = personWithTv('block-dora')); household.atStart(); });

  it('profile, portal link, location, remote, services, RDP, traffic, VPN certificate, chat routes: 403', async () => {
    const calls = [
      ['get', '/me/profile'], ['put', '/me/color'], ['put', '/me/avatar'], ['post', '/portal-link'], ['get', '/location'], ['post', '/location'],
      ['post', '/remote/term-token'], ['post', '/remote/screen-token'], ['post', '/services/1/open'], ['get', '/rdp'], ['get', '/rdp/1/connect'],
      ['get', '/traffic'], ['get', '/services'], ['get', '/vpn-cert'], ['get', '/push/routes'], ['put', '/push/routes'],
      // spelling does not help
      ['get', '/ME/profile'], ['get', '/me//profile/'], ['get', '/Portal-Link'],
    ];
    for (const [m, p] of calls) {
      const r = await as(tv, m, p).send({});
      assert.equal(r.status, 403, `${m} ${p}: ${r.status}`);
      // its token has no scope for some of them (services, traffic, RDP): that is asked first, the rest stops at the household itself
      assert.ok(['household_not_allowed', 'scope_required'].includes(r.body.code), `${m} ${p}: ${JSON.stringify(r.body)}`);
    }
    // the phone of the same person still has them
    assert.equal((await as(phone, 'get', '/me/profile')).status, 200);
  });

  it('what a TV needs keeps working: ping, policy, permissions, push inbox and prefs, layout', async () => {
    for (const p of ['/ping', '/policy', '/permissions', '/push/inbox', '/push/prefs', '/layout']) {
      const r = await as(tv, 'get', p);
      assert.equal(r.status, 200, `${p}: ${r.status} ${JSON.stringify(r.body)}`);
    }
  });

  it('the TV cannot approve the pairing of another TV, and its address names nobody in the portal', async () => {
    const r = await supertest(app).post(CLIENT + '/pair/approve').set('Authorization', `Bearer ${tv.raw}`).send({ code: 'ABCD-EFGH' });
    assert.equal(r.body.error, 'enroll_not_allowed');
    assert.equal(require('../src/middleware/portalOwner').ownerOfPeer(tv.peerId), null);
    assert.ok(require('../src/middleware/portalOwner').ownerOfPeer(phone.peerId) != null);
  });
});

describe('plugins on a household device (app.household)', () => {
  let tv, phone, uid;
  before(() => { ({ tv, phone, uid } = personWithTv('plg-emil')); household.atStart(); });

  it('the plugin list only has plugins with app.household', async () => {
    const hhList = (await as(tv, 'get', '/plugins').expect(200)).body.plugins.map((p) => p.id);
    assert.deepEqual(hhList, ['hello']);
    const mine = (await as(phone, 'get', '/plugins').expect(200)).body.plugins.map((p) => p.id).sort();
    assert.deepEqual(mine, ['hello', 'hello-np']);
  });

  it('only the declared method and path reach the plugin — with the household viewer (kiosk, not signed in)', async () => {
    const r = await as(tv, 'get', '/plugins/hello/api/ping').expect(200);
    const hh = household.accountId();
    assert.deepEqual(r.body.user, { id: hh, name: tokenRow(tv.tokenId).name, role: 'user', portal: true, loggedIn: false, app: true, kiosk: true, household: true });
    // a path the plugin did not declare, another method, a plugin without app.household
    assert.equal((await as(tv, 'get', '/plugins/hello/api/kv?key=x').expect(403)).body.code, 'household_not_allowed');
    assert.equal((await as(tv, 'post', '/plugins/hello/api/ping').send({}).expect(403)).body.code, 'household_not_allowed');
    assert.equal((await as(tv, 'get', '/plugins/hello-np/api/ping').expect(404)).body.reason, 'plugin_unavailable');
    // patterns: one segment, the rest
    assert.equal((await as(tv, 'post', '/plugins/hello/api/echo/7/done').send({})).status !== 403, true);
    assert.equal((await as(tv, 'post', '/plugins/hello/api/echo/7/8/done').send({}).expect(403)).body.code, 'household_not_allowed');
    assert.equal((await as(tv, 'post', '/plugins/hello/api/echo/done').send({}).expect(403)).body.code, 'household_not_allowed');
    assert.notEqual((await as(tv, 'get', '/plugins/hello/api/cams/home/1/live')).status, 403);
    assert.equal((await as(tv, 'get', '/plugins/hello/api/cams').expect(403)).body.code, 'household_not_allowed');
    // tricks: encoded slashes and dots, case, trailing parts
    for (const p of ['/plugins/hello/api/ping%2F..%2Fkv', '/plugins/hello/api/PING', '/plugins/hello/api/ping/x', '/plugins/hello/api/./kv', '/plugins/hello/api/echo/%2e%2e/done']) {
      assert.equal((await as(tv, 'get', p)).status >= 400, true, p);
      assert.notEqual((await as(tv, 'get', p)).status, 200, p);
    }
    // the person's phone: the person, every path
    const me = await as(phone, 'get', '/plugins/hello/api/ping').expect(200);
    assert.equal(me.body.user.id, uid);
    assert.equal(me.body.user.loggedIn, true);
    await as(phone, 'get', '/plugins/hello/api/kv?key=x').expect(200);
    await as(phone, 'get', '/plugins/hello-np/api/ping').expect(200);
  });

  it('media: reading only with app.household.media, never an upload; a personal plugin not at all', async () => {
    assert.equal((await as(tv, 'put', '/plugins/hello/media').set('Content-Type', 'image/png').send(Buffer.from('x'))).body.code, 'household_not_allowed');
    assert.equal((await as(tv, 'get', '/plugins/hello/media/uploads/abc')).body.code, 'household_not_allowed');
    assert.equal((await as(tv, 'put', '/plugins/hello/media/abc/preview').set('Content-Type', 'image/png').send(Buffer.from('x'))).body.code, 'household_not_allowed');
    assert.equal((await as(tv, 'get', '/plugins/hello-np/media/abc')).body.reason, 'plugin_unavailable');
    // a read reaches the plugin's mediaAccess (an unknown id: 404 of the core, not a 403)
    assert.equal((await as(tv, 'get', '/plugins/hello/media/' + 'a'.repeat(32))).status, 404);
  });

  it('quick actions: only household: true of a plugin with app.household; a run of another one is not found', async () => {
    await kv('hello', 'quick-actions', [{ id: 'light', title: 'Licht', household: true }, { id: 'car', title: 'Auto' }]);
    await kv('hello-np', 'quick-actions', [{ id: 'mail', title: 'Mail', household: true }]);
    try {
      const hh = (await as(tv, 'get', '/actions').expect(200)).body.actions;
      assert.deepEqual(hh.map((a) => `${a.plugin}/${a.id}`), ['hello/light']);
      assert.equal('household' in hh[0], false, 'the flag stays inside the core');
      const mine = (await as(phone, 'get', '/actions').expect(200)).body.actions.map((a) => `${a.plugin}/${a.id}`).sort();
      assert.deepEqual(mine, ['hello-np/mail', 'hello/car', 'hello/light']);
      assert.equal((await as(tv, 'post', '/actions/hello/car').send({}).expect(404)).body.error, 'not_found');
      assert.equal((await as(tv, 'post', '/actions/hello-np/mail').send({}).expect(404)).body.error, 'not_found');
      const run = await as(tv, 'post', '/actions/hello/light').send({}).expect(200);
      assert.equal(run.body.ok, true);
      const last = await kvGet('hello', 'quick-last');
      assert.equal(last.user.household, true);
      assert.equal(last.user.id, household.accountId());
    } finally {
      await kv('hello', 'quick-actions', null);
      await kv('hello-np', 'quick-actions', null);
    }
  });

  it('start tiles: only household: true of a plugin with app.household', async () => {
    await kv('hello', 'portal-tiles', [{ title: 'Restmüll', value: 'morgen', household: true }, { title: 'Termine', value: 3 }]);
    await kv('hello-np', 'portal-tiles', [{ title: 'Mails', value: 12, household: true }]);
    try {
      const hh = (await as(tv, 'get', '/tiles').expect(200)).body.tiles.map((t) => `${t.plugin}/${t.title}`);
      assert.deepEqual(hh, ['hello/Restmüll']);
      const mine = (await as(phone, 'get', '/tiles').expect(200)).body.tiles.map((t) => `${t.plugin}/${t.title}`).sort();
      assert.ok(mine.includes('hello/Termine') && mine.includes('hello-np/Mails'));
    } finally {
      await kv('hello', 'portal-tiles', null);
      await kv('hello-np', 'portal-tiles', null);
    }
  });
});

describe('pushes and household devices', () => {
  let uid, phone, tv, bell, mail;
  function fakePlugin(id, decl) {
    const raw = {
      id, name: id, version: '1.0.0', publisher: 'Test', gatecontrol: '>=1.0.0', entry: 'server/index.js',
      permissions: { notify: true, app: true, devices: true }, notifyTopics: [{ id: 'bell', label: 'Klingel' }, { id: 'mail', label: 'Mail' }],
      ...(decl ? { app: { household: decl } } : {}),
    };
    const v = manifest.validate(raw);
    assert.ok(v.ok, JSON.stringify(v.errors));
    registry.upsert({ manifest: v.manifest, signature: 'trusted', enabled: true });
    return { id, name: id, manifest: v.manifest };
  }
  const send = (p, n) => hostApi.handle(p, 'notify', { notification: n });
  before(() => {
    ({ uid, phone, tv } = personWithTv('push-fritz'));
    household.atStart();
    bell = fakePlugin('hh-door', { push: ['bell'], pushDevices: ['mail'] });
    mail = fakePlugin('hh-mail', null);
  });
  beforeEach(() => { H.clearNotifications(); hostApi._resetBudgetsForTest(); });

  it('a push to a person reaches the household devices only for a topic in app.household.push', async () => {
    const r = await send(bell, { topic: 'bell', title: 'Es klingelt', users: [uid] });
    assert.equal(r.pushed, true);
    const to = H.deliveries(r.id).map((d) => d.token_id);
    // the person's phone and every household device (also those of other tests) — and nothing else
    const hhTokens = household.householdTokenIds();
    assert.ok(to.includes(phone.tokenId) && to.includes(tv.tokenId));
    assert.deepEqual(to.filter((id) => id !== phone.tokenId).filter((id) => !hhTokens.has(id)), []);
    // pushDevices: not with a push to people …
    const other = await send(bell, { topic: 'mail', title: 'Post', users: [uid] });
    assert.deepEqual(H.deliveries(other.id).map((d) => d.token_id), [phone.tokenId]);
    // … only when the push names the household device (its owner: the household account)
    const named = await send(bell, { topic: 'mail', title: 'Datei für den Fernseher', users: [household.accountId()], devices: [String(tv.tokenId)] });
    assert.deepEqual(H.deliveries(named.id).map((d) => d.token_id), [tv.tokenId]);
    const m = await send(mail, { topic: 'mail', title: 'Neue Mail', users: [uid] });
    assert.deepEqual(H.deliveries(m.id).map((d) => d.token_id), [phone.tokenId]);
  });

  it('naming the TV device does not help a personal topic; a manual message to everyone reaches it', async () => {
    // the TV is no device of the person any more: gc.notify refuses it outright
    await assert.rejects(send(mail, { topic: 'mail', title: 'Neue Mail', users: [uid], devices: [String(tv.tokenId)] }), /not an app device/);
    const r = await send(mail, { topic: 'mail', title: 'Neue Mail', users: [uid], devices: [String(phone.tokenId)] });
    assert.deepEqual(H.deliveries(r.id).map((d) => d.token_id), [phone.tokenId]);
    // and the router itself never queues a personal topic for a household device, whoever names it
    const router = require('../src/services/notify/router');
    assert.deepEqual(router.resolve({ tokenIds: [tv.tokenId, phone.tokenId], topic: 'plugin:hh-mail:mail', priority: 'normal', licensed: true }).map((x) => x.tokenId), [phone.tokenId]);
    assert.deepEqual(router.resolve({ tokenIds: [tv.tokenId], topic: 'plugin:hh-door:bell', priority: 'normal', licensed: true }).map((x) => x.tokenId), [tv.tokenId]);
    const hub = require('../src/services/notify/hub');
    const all = hub.sendManual({ userId: adminId, target: { type: 'all', ids: [] }, title: 'Wartung', body: 'Heute Abend', priority: 'normal', ttlS: 3600 });
    assert.ok(H.deliveries(all.id).some((d) => d.token_id === tv.tokenId));
    // to the person: their devices, not the TV
    const toPerson = hub.sendManual({ userId: adminId, target: { type: 'users', ids: [uid] }, title: 'Hallo', body: 'x', priority: 'normal', ttlS: 3600 });
    assert.deepEqual(H.deliveries(toPerson.id).map((d) => d.token_id), [phone.tokenId]);
  });
});

describe('pairing a new TV', () => {
  const pairing = () => require('../src/services/clientPairing');
  async function pairTv(owner) {
    const tok = require('../src/services/tokens').create({ name: `pair-phone-${owner}`, scopes: ['client'], userId: owner }, '127.0.0.1').rawToken;
    const s = (await supertest(app).post(CLIENT + '/pair/start').send({ name: 'Fire TV', platform: 'android-tv', clientVersion: '1.0.0' }).expect(201)).body;
    await supertest(app).post(CLIENT + '/pair/approve').set('Authorization', `Bearer ${tok}`).send({ code: s.code, name: 'Wohnzimmer' }).expect(200);
    pairing()._pairings.get(s.pairingId).lastPollAt = 0;
    const p = (await supertest(app).post(CLIENT + '/pair/poll').send({ pairingId: s.pairingId, pollSecret: s.pollSecret }).expect(200)).body;
    const e = (await supertest(app).post(CLIENT + '/enroll').send({ code: p.code, hostname: `tv-${owner}`, platform: 'android-tv', clientVersion: '1.0.0' }).expect(200)).body;
    return H.db().prepare('SELECT * FROM api_tokens WHERE peer_id = ?').get(e.peerId);
  }
  function enrollUser(name) {
    return Number(H.db().prepare("INSERT INTO users (username, password_hash, role, enabled, self_enroll_enabled) VALUES (?, '!', 'user', 1, 1)").run(H.uniq(name)).lastInsertRowid);
  }
  beforeEach(() => pairing()._resetForTest());

  it('setting on: a household device set up by the approving person; setting off: the person\'s own TV', async () => {
    const owner = enrollUser('pair-gina');
    const t = await pairTv(owner);
    assert.deepEqual([t.device_role, t.user_id, t.set_up_by], ['household', household.accountId(), owner]);
    require('../src/services/settings').set(household.SETTING_TV, '0');
    const t2 = await pairTv(owner);
    assert.deepEqual([t2.device_role, t2.user_id], ['personal', owner]);
  });
});
