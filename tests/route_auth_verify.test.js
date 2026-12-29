'use strict';

// GET /route-auth/verify and the configuration that asks it. The web server runs the configuration of its last reload, the
// database may be ahead of it: a question about a name that has no login (any more) is only let through when the route is
// asked for its IP filter alone. Every kind of route that asks at all is here, so that none of them is locked out, and every
// way by hand that takes a login away.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let app;
let agent;
let db;
let auth;
let caddy;
const INSIDE = '203.0.113.7';
const ELSEWHERE = '198.51.100.9';
const ONLY = JSON.stringify([{ type: 'ip', value: INSIDE }]);

before(async () => {
  ({ app, agent } = await setup());
  db = require('../src/db/connection').getDb();
  auth = require('../src/services/routeAuth');
  caddy = require('../src/services/caddyConfig');
  require('../src/services/license')._overrideForTest({ http_routes: -1, l4_routes: -1, vpn_peers: -1, gateway_http_targets: -1, route_auth: true, ip_access_control: true, share_links: true });
});
after(() => teardown());
beforeEach(() => { for (const t of ['route_auth_sessions', 'route_auth_share_links', 'route_auth', 'routes', 'service_bundles']) db.prepare(`DELETE FROM ${t}`).run(); });

const route = (domain, x = {}) => {
  const r = { domain, target_ip: '10.8.0.9', target_port: 80, enabled: 1, route_type: 'http', https_enabled: 1, external_enabled: 1, target_kind: 'peer', ...x };
  return Number(db.prepare(`INSERT INTO routes (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(', ')})`).run(...Object.values(r)).lastInsertRowid);
};
const FILTER = { ip_filter_enabled: 1, ip_filter_mode: 'whitelist', ip_filter_rules: ONLY };
const login = (id, x = {}) => auth.createOrUpdateAuth(id, { auth_type: 'email_code', email: 'kim@example.com', ...x });
/** The names the web server asks about after a reload now. */
const collect = (key) => { const out = new Set(); JSON.stringify(caddy.buildCaddyConfig(), (k, v) => { if (k === key) [].concat(v).forEach((x) => out.add(x)); return v; }); return [...out].sort(); };
const asked = () => collect('X-Route-Domain');
/** Every name and every target the web server serves then. */
const names = () => collect('host');
const targets = () => collect('dial');
const verify = async (name, { ip = INSIDE, sid } = {}) => { const q = supertest(app).get('/route-auth/verify').set('X-Route-Domain', name).set('X-Forwarded-For', ip); if (sid) q.set('Cookie', `gc.route.sid=${sid}`); return (await q).status; };
const session = (id, who = 'kim@example.com') => auth.createSession(id, who, INSIDE, 3600000, false).id;
const api = (method, url, body) => agent[method](url).set('X-CSRF-Token', getCsrf()).send(body);

describe('every kind of route that asks: whom it lets in stays the same', () => {
  it('an IP filter alone', async () => {
    route('a.example.com', FILTER);
    assert.deepEqual(asked(), ['a.example.com']);
    assert.deepEqual([await verify('a.example.com'), await verify('a.example.com', { ip: ELSEWHERE })], [200, 403]);
  });
  it('an IP filter beside a port of the same name, whichever was made first', async () => {
    route('a.example.com', { route_type: 'l4', l4_protocol: 'tcp', l4_listen_port: '2222', l4_tls_mode: 'none' });
    route('a.example.com', FILTER);
    route('b.example.com', FILTER);
    route('b.example.com', { route_type: 'l4', l4_protocol: 'tcp', l4_listen_port: '2223', l4_tls_mode: 'none' });
    for (const d of ['a.example.com', 'b.example.com']) assert.deepEqual([await verify(d), await verify(d, { ip: ELSEWHERE })], [200, 403], d);
  });
  it('the filter of a port is none of the web address', async () => {
    const id = route('a.example.com');
    route('a.example.com', { route_type: 'l4', l4_protocol: 'tcp', l4_listen_port: '2222', l4_tls_mode: 'none', ...FILTER });
    await login(id);
    const sid = session(id);
    assert.deepEqual([await verify('a.example.com', { ip: ELSEWHERE, sid }), await verify('a.example.com', { ip: ELSEWHERE })], [200, 401]);
  });
  it('an IP filter with a password of the web server (Basic Auth)', async () => {
    route('a.example.com', { ...FILTER, basic_auth_enabled: 1, basic_auth_user: 'kim', basic_auth_password_hash: 'x' });
    assert.deepEqual(asked(), ['a.example.com']);
    assert.equal(await verify('a.example.com'), 200);
  });
  it('a login, alone and with an IP filter', async () => {
    for (const [d, x] of [['a.example.com', {}], ['b.example.com', FILTER]]) {
      const id = route(d, x);
      await login(id);
      assert.deepEqual(asked().filter((x) => x === d), [d]);
      assert.deepEqual([await verify(d), await verify(d, { sid: session(id) })], [401, 200], d);
      assert.equal(await verify(d, { sid: 'x'.repeat(64) }), 401);
    }
    assert.equal(await verify('b.example.com', { ip: ELSEWHERE, sid: session(db.prepare("SELECT id FROM routes WHERE domain = 'b.example.com'").get().id) }), 403);
  });
  it('a guest link', async () => {
    const share = require('../src/services/shareLinks');
    const id = route('a.example.com');
    share.ensureShareGate(id);
    assert.deepEqual(asked(), ['a.example.com']);
    const { token } = share.createShareLink(id, { expiresInHours: 1 });
    const s = share.redeemShareLink(token, INSIDE);
    assert.deepEqual([await verify('a.example.com'), await verify('a.example.com', { sid: s.sessionId })], [401, 200]);
  });
  it('people and groups: the session of a person counts, a list alone asks nothing', async () => {
    const id = route('a.example.com');
    const uid = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
    await login(id, { app_login: true });
    assert.equal(await verify('a.example.com', { sid: session(id, `app:user:${uid}`) }), 200);
    route('b.example.com', { acl_enabled: 1, user_ids: JSON.stringify([uid]) });
    assert.deepEqual(asked(), ['a.example.com']);
  });
  it('further names of a host: the question always names the first one', async () => {
    const hid = Number(db.prepare("INSERT INTO service_bundles (name, domain, aliases, alias_mode) VALUES ('x', 'a.example.com', '[\"zwei\"]', 'serve')").run().lastInsertRowid);
    route('a.example.com', { ...FILTER, bundle_id: hid });
    assert.deepEqual(names().filter((x) => x === 'zwei.a.example.com'), ['zwei.a.example.com']);
    assert.deepEqual(asked(), ['a.example.com']);
    assert.equal(await verify('a.example.com'), 200);
  });
  it('a wildcard and capital letters: the question carries the name as it is stored', async () => {
    for (const d of ['*.example.com', 'Gross.Example.com']) {
      const id = route(d, FILTER);
      assert.deepEqual(asked().filter((x) => x === d), [d]);
      assert.equal(await verify(d), 200, d);
      await login(id);
      assert.deepEqual([await verify(d), await verify(d, { sid: session(id) })], [401, 200], d);
    }
  });
  it('only in the VPN, with a filter or a login', async () => {
    route('a.example.com', { ...FILTER, external_enabled: 0 });
    const id = route('b.example.com', { external_enabled: 0 });
    await login(id);
    assert.deepEqual([await verify('a.example.com'), await verify('b.example.com'), await verify('b.example.com', { sid: session(id) })], [200, 401, 200]);
  });
});

describe('the web server still asks, the database has moved on: nobody gets in', () => {
  /** A route with a login that the web server knows, then something is done to it by hand. */
  const known = async (x) => { const id = route('a.example.com', x); await login(id); assert.deepEqual(asked(), ['a.example.com']); return id; };
  it('a name nobody knows, no name', async () => {
    assert.equal(await verify('fremd.example.com'), 401);
    assert.equal((await supertest(app).get('/route-auth/verify')).status, 401);
  });
  it('switched off, and on again', async () => {
    const id = await known();
    const sid = session(id);
    await api('put', `/api/v1/routes/${id}/toggle`).expect(200);
    assert.equal(await verify('a.example.com'), 401);
    assert.deepEqual(asked(), []);
    await api('put', `/api/v1/routes/${id}/toggle`).expect(200);
    assert.deepEqual([asked(), await verify('a.example.com', { sid })], [['a.example.com'], 200]);
  });
  it('switched off with an IP filter alone', async () => {
    const id = route('a.example.com', FILTER);
    db.prepare('UPDATE routes SET enabled = 0 WHERE id = ?').run(id);
    assert.equal(await verify('a.example.com'), 401);
  });
  it('deleted', async () => {
    const id = await known();
    const sid = session(id);
    await api('delete', `/api/v1/routes/${id}`).expect(200);
    assert.deepEqual([await verify('a.example.com'), await verify('a.example.com', { sid }), asked()], [401, 401, []]);
  });
  it('renamed: the old name is closed, the new one asks for the same login', async () => {
    const id = await known();
    db.prepare("UPDATE routes SET domain = 'neu.example.com' WHERE id = ?").run(id);
    const sid = session(id);
    assert.deepEqual([await verify('a.example.com'), asked(), await verify('neu.example.com'), await verify('neu.example.com', { sid })], [401, ['neu.example.com'], 401, 200]);
  });
  it('the login taken away on purpose: closed until the reload, open as before after it', async () => {
    const id = await known();
    await api('delete', `/api/v1/routes/${id}/auth`).expect(200);
    assert.equal(await verify('a.example.com'), 401);
    assert.deepEqual(asked(), [], 'after the reload nobody is asked any more');
    assert.deepEqual([names().filter((x) => x === 'a.example.com'), targets().filter((x) => x === '10.8.0.9:80')], [['a.example.com'], ['10.8.0.9:80']], 'and the address is served');
  });
  it('the login taken away, the IP filter stays', async () => {
    const id = await known(FILTER);
    await api('delete', `/api/v1/routes/${id}/auth`).expect(200);
    assert.deepEqual([asked(), await verify('a.example.com'), await verify('a.example.com', { ip: ELSEWHERE })], [['a.example.com'], 200, 403]);
  });
  it('guest links switched off', async () => {
    const share = require('../src/services/shareLinks');
    const id = route('a.example.com');
    share.ensureShareGate(id);
    share.disableSharing(id);
    assert.deepEqual([await verify('a.example.com'), asked()], [401, []]);
  });
  it('a restored backup: the login is there again; one the backup does not know is closed', async () => {
    const backup = require('../src/services/backup');
    const id = await known();
    assert.ok(id);
    const file = await backup.createBackup();
    const other = route('b.example.com');
    await login(other);
    await backup.restoreBackup(file);
    assert.deepEqual([asked(), await verify('a.example.com'), await verify('b.example.com')], [['a.example.com'], 401, 401]);
  });
});
