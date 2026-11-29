'use strict';

// Personal sign-in on household devices (services/householdSignin.js): the phone's QR approval and the person +
// portal PIN, the session bound to one TV (checked by the server on every request), idle and maximum, who may sign
// in (children only with the administrator's release), the PIN lock, signing out from the TV and from the phone,
// the core blocks that stay (profile, portal link, remote access) and no personal push on the TV.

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

let app, agent, csrf, runtime, plugins, household, signin, portalPin;

async function install(buf) {
  const r = await agent.post(API + '/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(buf).expect(200);
  assert.equal(r.body.canInstall, true, JSON.stringify(r.body.checks));
  await agent.post(API + '/install').set('X-CSRF-Token', csrf).send({ token: r.body.token, accept: true }).expect(200);
}

const as = (dev, method, p, session) => {
  const r = supertest(app)[method](CLIENT + p).set('X-API-Token', dev.raw);
  return session ? r.set('X-GC-Session', session) : r;
};

/** A household TV (paired by `setUpBy`) — converted like every TV. */
function householdTv(name, setUpBy) {
  const tv = H.makeDevice(setUpBy, { name, platform: 'android-tv', scopes: ['client', 'client:dns'] });
  household.convert(tv.tokenId, { reason: 'pairing' });
  return tv;
}

/** A person with a phone. */
function person(name) {
  const uid = H.makeUser(name);
  const phone = H.makeDevice(uid, { name: `${name}-phone`, scopes: ['client', 'client:services', 'client:traffic', 'client:dns', 'client:rdp'] });
  return { uid, phone };
}

function familyChild(uid) {
  const g = Number(H.db().prepare("INSERT INTO groups (kind, name) VALUES ('family', ?)").run(H.uniq('Familie')).lastInsertRowid);
  H.db().prepare("INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, 'child')").run(g, uid);
  return g;
}

/** The whole phone way: start on the TV, approve on the phone with the QR id, poll on the TV. → poll answer */
async function signInWithPhone(tv, phone) {
  const s = (await as(tv, 'post', '/household/signin/start').send({}).expect(201)).body;
  await as(phone, 'post', '/household/signin/approve').send({ signinId: s.signinId }).expect(200);
  return (await as(tv, 'post', '/household/signin/poll').send({ signinId: s.signinId, pollSecret: s.pollSecret }).expect(200)).body;
}

const sessionRow = (value) => H.db().prepare('SELECT * FROM household_sessions WHERE hash = ?').get(crypto.createHash('sha256').update(value).digest('hex'));

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  runtime = require('../src/services/plugins/runtime');
  plugins = require('../src/services/plugins');
  household = require('../src/services/household');
  signin = require('../src/services/householdSignin');
  portalPin = require('../src/services/portalPin');
  // "hello": a household plugin (only ping), "hello-np": a personal plugin (like Mail, Notizen, Drive)
  await install(helloPackage({ overrides: {
    permissions: { ...clone(helloManifest.permissions), app: true },
    ui: { ...clone(helloManifest.ui), app: { label: 'Hallo', icon: 'M4 12h16' } },
    app: { household: { api: [['GET', 'ping']] } },
  } }));
  await install(helloPackage({ overrides: { id: 'hello-np', name: 'Persönlich', permissions: { ...clone(helloManifest.permissions), app: true } } }));
  for (const id of ['hello', 'hello-np']) assert.equal(await runtime.waitRunning(id), true, id);
});
after(async () => { await plugins.stop(); teardown(); });
beforeEach(() => { signin._resetForTest(); require('../src/services/settings').set(household.SETTING_TV, '1'); });

describe('sign-in with the phone (QR code)', () => {
  it('start → pending → approve with the QR id → the TV gets the session once; the TV knows it is a household device', async () => {
    const { uid, phone } = person('qr-anna');
    const tv = householdTv('Wohnzimmer', uid);
    const perm = (await as(tv, 'get', '/permissions').expect(200)).body;
    assert.deepEqual(perm.device, { role: 'household', name: H.db().prepare('SELECT name FROM api_tokens WHERE id = ?').get(tv.tokenId).name });
    assert.deepEqual(perm.household.signin, ['phone', 'pin']);
    assert.equal(perm.household.idleS, 900);
    assert.equal(perm.household.maxS, 4 * 3600);
    assert.equal(perm.household.session, null);
    assert.deepEqual((await as(phone, 'get', '/permissions').expect(200)).body.device, { role: 'personal' });

    const s = (await as(tv, 'post', '/household/signin/start').send({}).expect(201)).body;
    assert.match(s.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.match(s.link, /^gatecontrol:\/\/tv-signin\?url=.+&id=[A-Za-z0-9_-]{22}$/);
    assert.ok(!s.link.includes(s.code.replace('-', '')) && !s.link.includes(s.pollSecret), 'the QR code carries neither code nor secret');
    assert.equal((await as(tv, 'post', '/household/signin/poll').send({ signinId: s.signinId, pollSecret: s.pollSecret }).expect(200)).body.status, 'pending');

    // the phone sees which TV it is, then approves
    const info = (await as(phone, 'post', '/household/signin/info').send({ signinId: s.signinId }).expect(200)).body;
    assert.equal(info.idleS, 900);
    assert.ok(info.device);
    await as(phone, 'post', '/household/signin/approve').send({ signinId: s.signinId }).expect(200);
    signin._signins.get(s.signinId).lastPollAt = 0;
    const r = (await as(tv, 'post', '/household/signin/poll').send({ signinId: s.signinId, pollSecret: s.pollSecret }).expect(200)).body;
    assert.equal(r.status, 'approved');
    assert.match(r.session, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(r.user.id, uid);
    assert.equal(r.user.name, 'qr-anna');
    assert.ok(r.user.initials && r.user.color);
    assert.equal(r.user.username, undefined);
    // only the hash is stored
    const row = sessionRow(r.session);
    assert.equal(row.token_id, tv.tokenId);
    assert.equal(row.via, 'phone');
    assert.equal(JSON.stringify(H.db().prepare('SELECT * FROM household_sessions').all()).includes(r.session), false);
    // spent: a second poll is refused
    assert.equal((await as(tv, 'post', '/household/signin/poll').send({ signinId: s.signinId, pollSecret: s.pollSecret }).expect(400)).body.code, 'invalid_or_expired');
    // the TV now tells who is signed in
    const now = (await as(tv, 'get', '/household/session', r.session).expect(200)).body.session;
    assert.equal(now.user.id, uid);
    assert.equal((await as(tv, 'get', '/permissions', r.session).expect(200)).body.household.session.user.id, uid);
  });

  it('the typed code works as well; a wrong code counts, the phone and the TV cannot swap roles', async () => {
    const { uid, phone } = person('code-ben');
    const tv = householdTv('Kinderzimmer', uid);
    const s = (await as(tv, 'post', '/household/signin/start').send({}).expect(201)).body;
    assert.equal((await as(phone, 'post', '/household/signin/approve').send({ code: 'AAAA-AAAA' }).expect(400)).body.code, 'invalid_code');
    await as(phone, 'post', '/household/signin/approve').send({ code: s.code.toLowerCase() }).expect(200);
    // a household device approves nothing, a phone starts nothing
    assert.equal((await as(tv, 'post', '/household/signin/approve').send({ code: s.code })).status, 403);
    assert.equal((await as(phone, 'post', '/household/signin/start').send({}).expect(403)).body.code, 'household_only');
    // another TV cannot collect the session with the poll secret
    const other = householdTv('Küche', uid);
    assert.equal((await as(other, 'post', '/household/signin/poll').send({ signinId: s.signinId, pollSecret: s.pollSecret }).expect(400)).body.code, 'invalid_or_expired');
  });

  it('a QR code with a wrong code five times is locked', async () => {
    const { uid, phone } = person('lock-cleo');
    const tv = householdTv('Flur', uid);
    const s = (await as(tv, 'post', '/household/signin/start').send({}).expect(201)).body;
    for (let i = 0; i < signin.MAX_ATTEMPTS; i++) await as(phone, 'post', '/household/signin/approve').send({ signinId: s.signinId, code: 'BBBB-BBBB' }).expect(400);
    assert.equal((await as(phone, 'post', '/household/signin/approve').send({ signinId: s.signinId, code: s.code }).expect(400)).body.code, 'invalid_code');
  });
});

describe('the session on the TV', () => {
  let uid, phone, tv, session;
  beforeEach(async () => {
    ({ uid, phone } = person(H.uniq('sess')));
    tv = householdTv(H.uniq('tv'), uid);
    session = (await signInWithPhone(tv, phone)).session;
  });

  it('personal plugins only with a valid session — as the person, on a shared device', async () => {
    assert.deepEqual((await as(tv, 'get', '/plugins').expect(200)).body.plugins.map((p) => p.id), ['hello']);
    assert.equal((await as(tv, 'get', '/plugins/hello-np/api/ping').expect(404)).body.reason, 'plugin_unavailable');
    const list = (await as(tv, 'get', '/plugins', session).expect(200)).body.plugins.map((p) => p.id).sort();
    assert.deepEqual(list, ['hello', 'hello-np']);
    const r = await as(tv, 'get', '/plugins/hello-np/api/ping', session).expect(200);
    assert.deepEqual(r.body.user, { id: uid, name: r.body.user.name, role: 'user', portal: true, loggedIn: true, app: true, shared: true });
    // every path of the household plugin too (as the person)
    await as(tv, 'get', '/plugins/hello/api/kv?key=x', session).expect(200);
  });

  it('profile, portal link, remote access, RDP, location stay closed; quick actions stay the household\'s', async () => {
    for (const [m, p] of [['get', '/me/profile'], ['post', '/portal-link'], ['post', '/remote/term-token'], ['get', '/rdp'], ['get', '/location'], ['get', '/services'], ['get', '/me/tv-sessions']]) {
      const r = await as(tv, m, p, session).send({});
      assert.equal(r.status, 403, `${m} ${p}: ${r.status}`);
    }
    const hh = household.accountId();
    const v = require('../src/routes/api/client/helpers').tokenViewer({ tokenAuth: true, tokenDeviceRole: 'household', tokenUserId: hh, tokenId: tv.tokenId, householdSession: { userId: uid } });
    assert.equal(v.user.household, true, 'without person: the household viewer (actions, tiles)');
  });

  it('bound to this TV: another TV or a phone with the same value gets nothing of the person', async () => {
    const other = householdTv(H.uniq('tv2'), uid);
    assert.equal((await as(other, 'get', '/plugins/hello-np/api/ping', session).expect(401)).body.code, 'session_expired');
    // a phone ignores the header: it is its own person anyway
    const { phone: strangerPhone, uid: stranger } = person('fremd');
    const r = await as(strangerPhone, 'get', '/plugins/hello-np/api/ping', session).expect(200);
    assert.equal(r.body.user.id, stranger);
    // nonsense value
    assert.equal((await as(tv, 'get', '/plugins', 'x'.repeat(43)).expect(401)).body.code, 'session_expired');
    // the session itself is untouched
    await as(tv, 'get', '/plugins/hello-np/api/ping', session).expect(200);
  });

  it('idle longer than the limit → 401 session_expired, ended in the database', async () => {
    H.db().prepare('UPDATE household_sessions SET last_used_at = ? WHERE id = ?').run(Date.now() - signin.IDLE_MS - signin.IDLE_GRACE_MS - 1000, sessionRow(session).id);
    assert.equal((await as(tv, 'get', '/plugins/hello-np/api/ping', session).expect(401)).body.code, 'session_expired');
    assert.equal(sessionRow(session).ended_reason, 'expired');
    // below /household the TV may still ask and sign in again
    assert.equal((await as(tv, 'get', '/household/session', session).expect(200)).body.session, null);
  });

  it('at most 4 hours after the sign-in', async () => {
    const row = sessionRow(session);
    assert.equal(row.expires_at - row.created_at, 4 * 3600 * 1000);
    H.db().prepare('UPDATE household_sessions SET expires_at = ? WHERE id = ?').run(Date.now() - 1, row.id);
    await as(tv, 'get', '/plugins', session).expect(401);
    assert.equal(sessionRow(session).ended_reason, 'max');
  });

  it('use keeps it alive: last_used_at rolls (at most once a minute)', async () => {
    const id = sessionRow(session).id;
    H.db().prepare('UPDATE household_sessions SET last_used_at = ? WHERE id = ?').run(Date.now() - 10 * 60 * 1000, id);
    await as(tv, 'get', '/household/session', session).expect(200);
    assert.ok(Date.now() - sessionRow(session).last_used_at < 5000);
  });

  it('the TV signs out; a new sign-in replaces the one before', async () => {
    assert.equal((await as(tv, 'delete', '/household/session', session).send({ reason: 'menu_key' }).expect(200)).body.ended, true);
    assert.equal(sessionRow(session).ended_reason, 'menu_key');
    await as(tv, 'get', '/plugins', session).expect(401);
    const first = (await signInWithPhone(tv, phone)).session;
    const second = (await signInWithPhone(tv, phone)).session;
    assert.equal(sessionRow(first).ended_reason, 'replaced');
    await as(tv, 'get', '/plugins', second).expect(200);
  });

  it('signing out from the phone: list, end one — the TV loses it at once', async () => {
    const list = (await as(phone, 'get', '/me/tv-sessions').expect(200)).body.sessions;
    assert.equal(list.length, 1);
    assert.equal(list[0].via, 'phone');
    assert.ok(list[0].device);
    // somebody else cannot end it
    const { phone: other } = person('andere');
    await as(other, 'delete', `/me/tv-sessions/${list[0].id}`).expect(404);
    await as(phone, 'delete', `/me/tv-sessions/${list[0].id}`).expect(200);
    assert.equal(sessionRow(session).ended_reason, 'phone');
    await as(tv, 'get', '/plugins/hello-np/api/ping', session).expect(401);
    assert.deepEqual((await as(phone, 'get', '/me/tv-sessions').expect(200)).body.sessions, []);
  });

  it('a disabled person, a TV made personal again: the session no longer counts', async () => {
    H.db().prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(uid);
    await as(tv, 'get', '/plugins', session).expect(401);
    H.db().prepare('UPDATE users SET enabled = 1 WHERE id = ?').run(uid);
    const again = (await signInWithPhone(tv, phone)).session;
    household.makePersonal(tv.tokenId, { userId: uid });
    // a personal device ignores the header, and the session can never come back
    assert.equal(signin.check(tv.tokenId, again), null);
  });

  it('no personal push reaches the TV while somebody is signed in', async () => {
    H.clearNotifications();
    const hub = require('../src/services/notify/hub');
    hub.publish({ eventId: 'x', eventType: null, topic: 'devices', source: 'test', priority: 'normal', title: 'Neue Mail', body: '', data: {}, collapseKey: null, target: { type: 'users', ids: [uid] } },
      { rule: null, route: { users: [uid] } });
    const n = H.lastNotification();
    const to = H.deliveries(n.id).map((d) => d.token_id);
    assert.ok(to.includes(phone.tokenId));
    assert.equal(to.includes(tv.tokenId), false);
  });
});

describe('person + portal PIN', () => {
  it('the tiles: people who may sign in and have a PIN; 5 wrong PINs lock the person on this TV for 15 minutes', async () => {
    const { uid } = person('pin-dora');
    const { uid: noPin } = person('pin-ohne');
    const tv = householdTv('PIN-TV', uid);
    await portalPin.setPin(uid, '4711');
    const people = (await as(tv, 'get', '/household/people').expect(200)).body.people;
    assert.ok(people.some((p) => p.id === uid && p.locked === false));
    assert.equal(people.some((p) => p.id === noPin), false);
    assert.equal(people.some((p) => p.id === household.accountId()), false);
    assert.equal(people.some((p) => 'username' in p), false);

    for (let i = 1; i < portalPin.MAX_FAILURES; i++) {
      const r = (await as(tv, 'post', '/household/signin/pin').send({ userId: uid, pin: '0000' }).expect(401)).body;
      assert.equal(r.code, 'wrong_pin');
      assert.equal(r.attemptsLeft, portalPin.MAX_FAILURES - i);
    }
    const locked = await as(tv, 'post', '/household/signin/pin').send({ userId: uid, pin: '0000' }).expect(429);
    assert.equal(locked.body.code, 'locked');
    assert.ok(locked.body.retryAfter > 14 * 60);
    // the right PIN does not help while locked
    assert.equal((await as(tv, 'post', '/household/signin/pin').send({ userId: uid, pin: '4711' }).expect(429)).body.code, 'locked');
    assert.equal((await as(tv, 'get', '/household/people').expect(200)).body.people.find((p) => p.id === uid).locked, true);
    // only on this TV
    const other = householdTv('PIN-TV-2', uid);
    const ok = (await as(other, 'post', '/household/signin/pin').send({ userId: uid, pin: '4711' }).expect(200)).body;
    assert.equal(ok.user.id, uid);
    assert.equal(sessionRow(ok.session).via, 'pin');
    // without a PIN
    assert.equal((await as(other, 'post', '/household/signin/pin').send({ userId: noPin, pin: '1234' }).expect(403)).body.code, 'no_pin');
    // the household account never
    assert.equal((await as(other, 'post', '/household/signin/pin').send({ userId: household.accountId(), pin: '1234' }).expect(403)).body.code, 'not_allowed');
  });
});

describe('children', () => {
  it('a child signs in only when an administrator allows it; revoking ends the session', async () => {
    const { uid: parent } = person('eltern');
    const { uid: kid, phone } = person('kind-emil');
    familyChild(kid);
    await portalPin.setPin(kid, '1357');
    const tv = householdTv('Familien-TV', parent);

    const s = (await as(tv, 'post', '/household/signin/start').send({}).expect(201)).body;
    assert.equal((await as(phone, 'post', '/household/signin/approve').send({ signinId: s.signinId }).expect(403)).body.code, 'child_not_allowed');
    assert.equal((await as(tv, 'get', '/household/people').expect(200)).body.people.some((p) => p.id === kid), false);
    assert.equal((await as(tv, 'post', '/household/signin/pin').send({ userId: kid, pin: '1357' }).expect(403)).body.code, 'child_not_allowed');

    // the administrator's card lists the child and allows it
    const card = (await agent.get('/api/v1/settings/household').expect(200)).body.data;
    assert.deepEqual(card.children.find((c) => c.id === kid), { id: kid, name: 'kind-emil', enabled: true, allowed: false });
    const after = (await agent.put(`/api/v1/settings/household/children/${kid}`).set('X-CSRF-Token', csrf).send({ allowed: true }).expect(200)).body.data;
    assert.equal(after.children.find((c) => c.id === kid).allowed, true);
    const session = (await signInWithPhone(tv, phone)).session;
    await as(tv, 'get', '/plugins/hello-np/api/ping', session).expect(200);
    assert.ok((await agent.get('/api/v1/settings/household').expect(200)).body.data.sessions.some((x) => x.person === 'kind-emil'));

    // revoked: the running session ends
    await agent.put(`/api/v1/settings/household/children/${kid}`).set('X-CSRF-Token', csrf).send({ allowed: false }).expect(200);
    await as(tv, 'get', '/plugins', session).expect(401);
    // a grown-up is no child: 404 for the release
    await agent.put(`/api/v1/settings/household/children/${parent}`).set('X-CSRF-Token', csrf).send({ allowed: true }).expect(404);
  });

  it('an administrator ends a session', async () => {
    const { uid, phone } = person('admin-ende');
    const tv = householdTv('Admin-TV', uid);
    const session = (await signInWithPhone(tv, phone)).session;
    const id = sessionRow(session).id;
    await agent.delete(`/api/v1/settings/household/sessions/${id}`).set('X-CSRF-Token', csrf).expect(200);
    assert.equal(sessionRow(session).ended_reason, 'admin');
    await as(tv, 'get', '/plugins', session).expect(401);
    await agent.delete(`/api/v1/settings/household/sessions/${id}`).set('X-CSRF-Token', csrf).expect(404);
  });
});
