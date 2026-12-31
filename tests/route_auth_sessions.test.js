'use strict';

// The sign-in in front of a web address is changed: who came in another way than what holds now signs in again. Saved without
// such a change, or with a longer stay, nobody is signed out. Guests with a link of their own stay in either case.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./helpers/setup');

const HOUR = 3600000;
const BASE = { auth_type: 'email_code', email: 'kim@example.com', two_factor_enabled: false, two_factor_method: null, session_max_age: 24 * HOUR, app_login: true };
let app; let agent; let db; let auth; let share; let id; let sid;
before(async () => {
  ({ app, agent } = await setup());
  db = require('../src/db/connection').getDb();
  [auth, share] = [require('../src/services/routeAuth'), require('../src/services/shareLinks')];
  require('../src/services/license')._overrideForTest({ http_routes: -1, route_auth: true, share_links: true });
  for (const [k, v] of [['smtp_host', 'mail.example.com'], ['smtp_port', '25'], ['smtp_from', 'gc@example.com']]) require('../src/services/settings').set(k, v);
});
after(teardown);
beforeEach(async () => {
  for (const t of ['route_auth_sessions', 'route_auth_otp', 'route_auth_share_links', 'route_auth', 'routes']) db.prepare(`DELETE FROM ${t}`).run();
  const add = db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, route_type, https_enabled, external_enabled) VALUES (?, '10.8.0.9', 80, 1, 'http', 1, 1)");
  id = Number(add.run('a.example.com').lastInsertRowid);
  const other = Number(add.run('b.example.com').lastInsertRowid);
  await auth.createOrUpdateAuth(id, BASE);
  await auth.createOrUpdateAuth(other, BASE);
  const s = (route, who) => auth.createSession(route, who, '203.0.113.7', 24 * HOUR).id;
  sid = { mail: s(id, 'kim@example.com'), app: s(id, 'app:user:1'), other: s(other, 'kim@example.com'), guest: share.redeemShareLink(share.createShareLink(id, { expiresInHours: 5, oneTime: true }).token, '203.0.113.8').sessionId };
});
const inside = async (name, s) => (await supertest(app).get('/route-auth/verify').set('X-Route-Domain', name).set('X-Forwarded-For', '203.0.113.7').set('Cookie', `gc.route.sid=${s}`)).status === 200;
/** Who is still signed in: [by mail, by the app, at the other address, a guest] */
const still = async () => [await inside('a.example.com', sid.mail), await inside('a.example.com', sid.app), await inside('b.example.com', sid.other), await inside('a.example.com', sid.guest)];
const save = (x) => agent.post(`/api/v1/routes/${id}/auth`).set('X-CSRF-Token', getCsrf()).send({ ...BASE, ...x }).expect(200);
const OUT = [false, false, true, true];
const STAY = [true, true, true, true];

describe('who has to sign in again', () => {
  it('another address, kind, second factor, password, app key, or a shorter stay: everybody of this address', async () => {
    const changes = { email: { email: 'gast@example.com' }, kind: { auth_type: 'email_password', password: 'Neues-Passwort-1!' }, second: { auth_type: 'email_password', password: 'Neues-Passwort-1!', two_factor_enabled: true, two_factor_method: 'totp', totp_secret: 'JBSWY3DPEHPK3PXP' }, shorter: { session_max_age: HOUR } };
    for (const [name, x] of Object.entries(changes)) {
      db.prepare('DELETE FROM route_auth WHERE route_id = ?').run(id);
      await auth.createOrUpdateAuth(id, BASE);
      sid.mail = auth.createSession(id, 'kim@example.com', '203.0.113.7', 24 * HOUR).id;
      sid.app = auth.createSession(id, 'app:user:1', '203.0.113.7', 24 * HOUR).id;
      db.prepare("INSERT INTO route_auth_otp (route_id, email, code_hash, expires_at) VALUES (?, 'kim@example.com', 'x', datetime('now', '+5 minutes'))").run(id);
      assert.deepEqual(await still(), STAY, name);
      await save(x);
      assert.deepEqual(await still(), OUT, name);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM route_auth_otp WHERE route_id = ?').get(id).n, 0, 'a code on its way does not count either');
    }
  });

  it('a new password or app key of the same kind as well', async () => {
    await save({ auth_type: 'email_password', password: 'Erstes-Passwort-1!', two_factor_enabled: true, two_factor_method: 'totp', totp_secret: 'JBSWY3DPEHPK3PXP' });
    const now = { auth_type: 'email_password', two_factor_enabled: true, two_factor_method: 'totp' };
    for (const [x, want] of [[{}, true], [{ totp_secret: 'JBSWY3DPEHPK3PXP' }, true], [{ totp_secret: 'KRSXG5CTMVRXEZLU' }, false], [{ password: 'Zweites-Passwort-1!' }, false], [{ two_factor_enabled: false, two_factor_method: null }, false]]) {
      sid.mail = auth.createSession(id, 'kim@example.com', '203.0.113.7', 24 * HOUR).id;
      await save({ ...now, ...x });
      assert.equal(await inside('a.example.com', sid.mail), want, JSON.stringify(Object.keys(x)));
    }
  });

  it('the apps no longer sign in by themselves: only who came in that way', async () => {
    await save({ app_login: false });
    assert.deepEqual(await still(), [true, false, true, true]);
  });

  it('saved as it was, the address in other letters, or a longer stay: nobody', async () => {
    for (const x of [{}, { email: ' KIM@example.com ' }, { two_factor_method: 'totp' }, { session_max_age: 48 * HOUR }]) {
      await save(x);
      assert.deepEqual(await still(), STAY, JSON.stringify(x));
    }
    await auth.createOrUpdateAuth(id, { app_login: true });
    assert.deepEqual(await still(), STAY, 'only one field');
  });

  it('the log says how many, and nobody of before is inside when a sign-in is put in front anew', async () => {
    await save({ email: 'gast@example.com' });
    const last = db.prepare("SELECT details FROM activity_log WHERE event_type = 'route_auth_updated' ORDER BY id DESC LIMIT 1").get();
    assert.equal(JSON.parse(last.details).sessions_ended, 2);
    db.prepare('DELETE FROM route_auth WHERE route_id = ?').run(id);
    sid.mail = auth.createSession(id, 'kim@example.com', '203.0.113.7', 24 * HOUR).id;
    await save({});
    assert.equal(await inside('a.example.com', sid.mail), false);
  });
});

// The order is fixed here: the change comes in exactly between two steps of a sign-in.
describe('changed while somebody signs in', () => {
  const PW = 'Erstes-Passwort-1!';
  const HOST = { 'X-Forwarded-Host': 'a.example.com', 'X-Forwarded-For': '203.0.113.7' };
  const cookie = (r) => ((r.headers['set-cookie'] || []).join(';').match(/gc\.route\.sid=([^;]+)/) || [])[1];
  let token;
  const signed = async () => { if (token) return token; const r = await supertest(app).get('/route-auth/login?route=a.example.com').set(HOST); token = (/name="_csrf"[^>]*value="([^"]+)"/.exec(r.text) || /csrf[^"']{0,30}["']([0-9a-z.:]{30,})["']/i.exec(r.text))[1]; return token; };
  // these are not about how often somebody may try
  const { routeAuthLoginLimiter, routeAuthCodeLimiter } = require('../src/middleware/rateLimit');
  const post = async (path, body, sid_) => { for (const k of ['203.0.113.7', '127.0.0.1', '::ffff:127.0.0.1']) { await routeAuthLoginLimiter.resetKey(k); await routeAuthCodeLimiter.resetKey(k); } return supertest(app).post(`/route-auth/${path}`).set({ ...HOST, ...(sid_ ? { Cookie: `gc.route.sid=${sid_}` } : {}) }).send({ domain: 'a.example.com', _csrf: await signed(), ...body }); };
  const sessions = () => db.prepare('SELECT COUNT(*) AS n FROM route_auth_sessions WHERE route_id = ? AND share_link_id IS NULL').get(id).n;
  /** The password is right, and before the answer the sign-in is changed. */
  const between = async (t, change, first = {}) => {
    const argon2 = require('argon2');
    await auth.createOrUpdateAuth(id, { ...BASE, auth_type: 'email_password', password: PW, ...first });
    const body = { email: 'kim@example.com', password: PW, _csrf: await signed() };
    const real = argon2.verify;
    const m = t.mock.method(argon2, 'verify', async (...a) => { const ok = await real(...a); await change(); return ok; });
    const r = await post('login', body);
    assert.equal(m.mock.callCount(), 1);
    m.mock.restore();
    return r;
  };

  it('nobody gets in by the old password, address, second factor or longer stay', async (t) => {
    const set = (x) => () => auth.createOrUpdateAuth(id, x);
    const changes = { password: set({ password: 'Zweites-Passwort-1!' }), email: set({ email: 'gast@example.com' }), second: set({ two_factor_enabled: true, two_factor_method: 'email_code' }), kind: set({ auth_type: 'email_code' }), shorter: set({ session_max_age: HOUR }), gone: () => auth.deleteAuth(id) };
    for (const [name, change] of Object.entries(changes)) {
      const r = await between(t, change);
      assert.deepEqual([r.status, cookie(r), sessions()], [401, undefined, 0], name);
      // not even the first step of two
      const two = await between(t, change, { two_factor_enabled: true, two_factor_method: 'totp', totp_secret: 'JBSWY3DPEHPK3PXP' });
      assert.deepEqual([two.status, cookie(two), sessions()], [401, undefined, 0], `${name}, first of two`);
    }
  });

  it('a longer stay, the apps or another web address keep nobody out', async (t) => {
    for (const x of [{ session_max_age: 48 * HOUR }, { app_login: false }, { app_login: true }]) {
      const r = await between(t, () => auth.createOrUpdateAuth(id, x));
      assert.equal(r.status, 200);
      assert.equal(await inside('a.example.com', cookie(r)), true);
    }
  });

  it('between two steps: the second does not finish what the change ended', async () => {
    await auth.createOrUpdateAuth(id, { ...BASE, auth_type: 'email_password', password: PW, two_factor_enabled: true, two_factor_method: 'email_code' });
    const first = await post('login', { email: 'kim@example.com', password: PW });
    assert.equal(first.body.twoFactorRequired, true);
    const { code } = auth.issueOtp(id, 'kim@example.com');
    await auth.createOrUpdateAuth(id, { password: 'Zweites-Passwort-1!' });
    const second = await post('verify-code', { code }, cookie(first));
    assert.deepEqual([second.status, sessions()], [403, 0]);
    // one code alone, sent before the change
    await auth.createOrUpdateAuth(id, BASE);
    const old = auth.issueOtp(id, 'kim@example.com').code;
    await auth.createOrUpdateAuth(id, { session_max_age: HOUR });
    assert.deepEqual([(await post('verify-code', { code: old })).status, sessions()], [401, 0]);
  });

  it('each step takes only the kind that holds', async () => {
    const TOTP = { auth_type: 'totp', totp_secret: 'JBSWY3DPEHPK3PXP', two_factor_enabled: false, two_factor_method: null };
    const pw = { ...BASE, auth_type: 'email_password', password: PW };
    const body = { email: 'kim@example.com', password: PW };
    for (const kind of [BASE, TOTP]) {
      await auth.createOrUpdateAuth(id, pw);
      assert.equal((await post('login', body)).status, 200);
      await auth.createOrUpdateAuth(id, kind);
      const argon2 = require('argon2');
      const checked = argon2.verify;
      let n = 0;
      argon2.verify = async (...a) => { n++; return checked(...a); };
      const r = await post('login', body).finally(() => { argon2.verify = checked; });
      assert.deepEqual([r.status, cookie(r), sessions(), n], [401, undefined, 0, 1], `${kind.auth_type}: as long as any other wrong one`);
      const wrong = await post('login', { email: 'kim@example.com', password: 'x' });
      assert.deepEqual([wrong.status, wrong.body], [r.status, r.body], kind.auth_type);
    }
    // back again, the password holds as it was
    await auth.createOrUpdateAuth(id, { auth_type: 'email_password' });
    assert.equal((await post('login', body)).status, 200);
    // the kind CON10ER makes
    db.prepare("UPDATE route_auth SET auth_type = 'password' WHERE route_id = ?").run(id);
    assert.equal((await post('login', body)).status, 200);
    // a code is neither sent nor taken where the password is asked
    const { code } = auth.issueOtp(id, 'kim@example.com');
    for (const kind of ['password', 'email_password']) {
      db.prepare('UPDATE route_auth SET auth_type = ? WHERE route_id = ?').run(kind, id);
      assert.deepEqual([(await post('send-code', { email: 'kim@example.com' })).status, (await post('verify-code', { code })).status], [403, 403], kind);
    }
  });

  it('with a second factor one step alone is not enough, whatever the kind', async () => {
    const both = { two_factor_enabled: true, two_factor_method: 'totp', totp_secret: 'JBSWY3DPEHPK3PXP' };
    for (const kind of ['email_code', 'totp']) {
      const r = await agent.post(`/api/v1/routes/${id}/auth`).set('X-CSRF-Token', getCsrf()).send({ ...BASE, auth_type: kind, ...both });
      assert.equal(r.status, 400, kind);
      // stored before
      await auth.createOrUpdateAuth(id, { ...BASE, auth_type: kind, ...both });
      const { code } = auth.issueOtp(id, 'kim@example.com');
      assert.deepEqual([(await post('send-code', { email: 'kim@example.com' })).status, (await post('verify-code', { code })).status, sessions()], [403, 403, 0], kind);
    }
    // left out, the stored second factor stays: said instead of saved
    await auth.createOrUpdateAuth(id, { ...BASE, auth_type: 'email_password', password: PW, ...both });
    await agent.post(`/api/v1/routes/${id}/auth`).set('X-CSRF-Token', getCsrf()).send({ auth_type: 'email_code', email: 'kim@example.com' }).expect(400);
  });

  it('a ticket of the app counts only while the apps may sign in', async () => {
    const { ticket } = require('../src/services/routeAppTickets').create({ routeId: id, tokenId: null, userId: null });
    await auth.createOrUpdateAuth(id, { app_login: false });
    const r = await supertest(app).get(`/route-auth/app/${ticket}`).set(HOST);
    assert.equal(cookie(r), undefined);
  });
});

describe('guests', () => {
  const guest = (route) => share.redeemShareLink(share.createShareLink(route, { expiresInHours: 5 }).token, '203.0.113.8').sessionId;

  it('all links ended: the guests are out, whoever signed in stays', async () => {
    const two = guest(id);
    assert.equal(share.disableSharing(id), false);
    assert.deepEqual([await still(), await inside('a.example.com', two)], [[true, true, true, false], false]);
    assert.equal(share.listShareLinks(id).length, 0);
    // a page with links only
    db.prepare('DELETE FROM route_auth WHERE route_id = ?').run(id);
    share.ensureShareGate(id);
    guest(id);
    assert.equal(share.disableSharing(id), true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM route_auth_sessions WHERE route_id = ?').get(id).n, 0);
  });

  it('a guest whose link is gone already: out at the start, and with the links', async () => {
    db.prepare('DELETE FROM route_auth_share_links WHERE route_id = ?').run(id);
    assert.equal(await inside('a.example.com', sid.guest), true);
    auth.startSessionCleanup();
    auth.stopSessionCleanup();
    assert.deepEqual(await still(), [true, true, true, false]);
    const late = guest(id);
    db.prepare('DELETE FROM route_auth_share_links WHERE route_id = ?').run(id);
    share.disableSharing(id);
    assert.equal(await inside('a.example.com', late), false);
    const now = guest(id);
    auth._runCleanupForTest();
    assert.equal(await inside('a.example.com', now), true, 'one with a link stays');
  });
});

it('an address like the name of an app session is none', async () => {
  for (const email of ['app:user:1', ' APP:x@example.com', 'share']) {
    await agent.post(`/api/v1/routes/${id}/auth`).set('X-CSRF-Token', getCsrf()).send({ ...BASE, email }).expect(400);
    await assert.rejects(auth.createOrUpdateAuth(id, { email }), { code: 'EMAIL_INVALID' });
  }
  assert.equal(auth.getAuthForRoute(id).email, 'kim@example.com');
});
