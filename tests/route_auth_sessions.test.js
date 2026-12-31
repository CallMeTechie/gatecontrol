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
    const changes = { email: { email: 'gast@example.com' }, kind: { auth_type: 'email_password', password: 'Neues-Passwort-1!' }, second: { two_factor_enabled: true, two_factor_method: 'totp', totp_secret: 'JBSWY3DPEHPK3PXP' }, shorter: { session_max_age: HOUR } };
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
