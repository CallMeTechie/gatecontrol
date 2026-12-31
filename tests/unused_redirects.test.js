'use strict';

// A stored redirect for blocked addresses that is not taken: said once in the log, in the settings and at the web address,
// never what it is (services/unusedRedirects.js). And a backup is looked at before anything of it is used.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown, getAgent, getCsrf } = require('./helpers/setup');

const NOT_TAKEN = 'https://example.org/?mark={x}';
let appOf; let agent; let csrf; let db; let settings; let unused;
before(async () => {
  ({ app: appOf } = await setup());
  [agent, csrf] = [getAgent(), getCsrf()];
  db = require('../src/db/connection').getDb();
  [settings, unused] = [require('../src/services/settings'), require('../src/services/unusedRedirects')];
});
after(teardown);
beforeEach(() => {
  db.prepare('DELETE FROM routes').run();
  db.prepare("DELETE FROM activity_log WHERE event_type = 'route_block_redirect_unused'").run();
  for (const k of ['route_external_block_action', 'route_external_block_redirect_url', unused.TOLD]) db.prepare('DELETE FROM settings WHERE key = ?').run(k);
});
const route = (domain, x = {}) => { const r = { domain, target_ip: '10.8.0.9', target_port: 80, enabled: 1, route_type: 'http', https_enabled: 1, external_enabled: 0, external_block_action: 'inherit', ...x }; return Number(db.prepare(`INSERT INTO routes (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(', ')})`).run(...Object.values(r)).lastInsertRowid); };
const BAD = { external_block_action: 'redirect', external_block_redirect_url: NOT_TAKEN };
const log = () => db.prepare("SELECT message, details, severity FROM activity_log WHERE event_type = 'route_block_redirect_unused' ORDER BY id").all();
const get = async (p) => (await agent.get(`/api/v1${p}`).expect(200)).body;

describe('a redirect that is not used', () => {
  it('only those that would be used', () => {
    const id = route('a.example.com', BAD);
    route('fest.example.com', { ...BAD, external_block_redirect_url: 'https://example.org/' });
    route('offen.example.com', { ...BAD, external_enabled: 1 });
    route('anders.example.com', { ...BAD, external_block_action: 'not_found' });
    assert.deepEqual(unused.list(), [{ route: id, domain: 'a.example.com' }]);
    settings.set('route_external_block_redirect_url', NOT_TAKEN);
    assert.equal(unused.list().length, 1, 'the default is not in use');
    route('ohne.example.com', { external_block_action: 'redirect' });
    assert.deepEqual(unused.list()[0], { route: null, domain: null }, 'now it is: this one has none of its own');
    db.prepare("DELETE FROM routes WHERE domain = 'ohne.example.com'").run();
    settings.set('route_external_block_action', 'redirect');
    assert.deepEqual(unused.list().map((x) => x.domain), [null, 'a.example.com']);
  });

  it('stands in the log once, without what is stored, and again when it comes back', () => {
    const id = route('a.example.com', BAD);
    unused.report();
    unused.report();
    assert.equal(log().length, 1);
    assert.deepEqual([JSON.parse(log()[0].details), log()[0].severity], [{ routeId: id, domain: 'a.example.com' }, 'warning']);
    db.prepare("UPDATE routes SET external_block_redirect_url = 'https://example.org/'").run();
    unused.report();
    db.prepare('UPDATE routes SET external_block_redirect_url = ?').run(NOT_TAKEN);
    unused.report();
    assert.equal(log().length, 2);
    assert.ok(!JSON.stringify(log()).includes('mark'));
    assert.ok(!settings.get(unused.TOLD).includes('mark'));
  });

  it('the settings and the web address say so, and do not show it', async () => {
    const id = route('a.example.com', BAD);
    settings.set('route_external_block_action', 'redirect');
    settings.set('route_external_block_redirect_url', NOT_TAKEN);
    const [one, all, preset] = [await get(`/routes/${id}`), await get('/routes'), await get('/settings/route-block-default')];
    assert.deepEqual([one.route.external_block_redirect_url, one.route.external_block_redirect_unused], [null, true]);
    assert.equal(all.routes.find((r) => r.id === id).external_block_redirect_unused, true);
    assert.deepEqual([preset.data.redirect_url, preset.data.redirect_unused], ['', true]);
    assert.ok(!JSON.stringify([one, all, preset]).includes('mark'));
    const other = await get(`/routes/${route('anders.example.com', { ...BAD, external_block_action: 'not_found' })}`);
    assert.deepEqual([other.route.external_block_redirect_url, other.route.external_block_redirect_unused], [null, undefined], 'not used anyway');
    const put = (p, body) => agent.put(`/api/v1${p}`).set('X-CSRF-Token', csrf).send(body).expect(200);
    await put(`/routes/${id}`, { external_block_action: 'redirect', external_block_redirect_url: 'https://example.org/neu' });
    await put('/settings/route-block-default', { action: 'redirect', redirect_url: 'https://example.org/neu' });
    assert.deepEqual([(await get(`/routes/${id}`)).route.external_block_redirect_unused, (await get('/settings/route-block-default')).data.redirect_unused, unused.list()], [undefined, undefined, []]);
    settings.set('route_external_block_redirect_url', NOT_TAKEN);
    const token = require('../src/services/tokens').create({ name: 'read', scopes: ['read-only'] }).rawToken;
    const asked = await require('supertest')(appOf).get('/api/v1/settings/app').set('Authorization', `Bearer ${token}`).expect(200);
    assert.ok(!JSON.stringify([asked.body, await get('/settings/app')]).includes('mark'));
    const bad = await agent.put(`/api/v1/routes/${id}`).set('X-CSRF-Token', csrf).set('Accept-Language', 'de').send({ external_block_action: 'redirect', external_block_redirect_url: NOT_TAKEN }).expect(400);
    assert.deepEqual([bad.body.code, bad.body.error], ['EXTERNAL_BLOCK_URL_INVALID', bad.body.fields.external_block_redirect_url]);
    assert.ok([require('../src/i18n/de.json'), require('../src/i18n/en.json')].some((d) => d['error.settings.block_redirect_invalid'] === bad.body.error));
    for (const l of ['de', 'en']) assert.ok(require(`../src/i18n/${l}.json`)['routes.block_redirect_unused']);
  });

  it('after a backup was put in as well', async () => {
    const backup = require('../src/services/backup');
    route('a.example.com', BAD);
    const file = JSON.parse(JSON.stringify(await backup.createBackup()));
    db.prepare('DELETE FROM routes').run();
    await backup.restoreBackup(file);
    assert.equal(log().length, 1);
  });
});

describe('a backup is looked at first', () => {
  it('addresses of devices and ports have to be some', async () => {
    const backup = require('../src/services/backup');
    const peers = require('../src/services/peers');
    await peers.create({ name: 'normal' });
    await peers.create({ name: 'gw', peerType: 'gateway' });
    route('a.example.com');
    route('b.example.com', { route_type: 'l4', l4_protocol: 'tcp', l4_listen_port: '7000-7010', l4_tls_mode: 'none' });
    const file = JSON.stringify(await backup.createBackup());
    const wrong = (change) => { const f = JSON.parse(file); change(f.data); return backup.validateBackup(f); };
    assert.deepEqual(wrong(() => {}), [], 'one of now');
    for (const ok of ['10.8.0.5', '10.8.0.5/32, fd00::5/128', '10.8.0.5/32,192.168.1.0/24']) assert.deepEqual(wrong((d) => { d.peers[0].allowed_ips = ok; }), [], ok);
    for (const v of ['{x}', '10.8.0.5/33', '10.8.0.5/32/1', '10.8.0.5/32 x', 'name', '10.8.0.5/32,', 5, ['10.8.0.5/32']]) assert.match(wrong((d) => { d.peers[0].allowed_ips = v; }).join(), /Peer #1: invalid allowed_ips/, String(v));
    const l4 = (v) => wrong((d) => { d.routes.find((r) => r.route_type === 'l4').l4_listen_port = v; });
    for (const ok of [null, 7000, '7000']) assert.deepEqual(l4(ok), [], String(ok));
    for (const v of ['7000{x}', 'x', '0', '70000', '7010-7000', '7000,7001']) assert.match(l4(v).join(), /invalid listen port/, v);
    assert.match(wrong((d) => { d.routes[0].target_port = '80{x}'; }).join(), /Port must be a number/);
  });
});
