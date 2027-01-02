'use strict';

// The way in for Claude in the cloud (docs/feature-mcp-cloud.md „Eingang“): off, nothing of it is there; on, it has a name of
// its own with a handful of paths and nothing of GateControl behind it. Switched on with a passkey only, off by everybody.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const B = '/api/v1/mcp';
const NAME = 'claude.example.com';
const V4 = '203.0.113.5';
const CLAUDE = '160.79.104.10';
const range = require('../src/services/mcp/cloudRange');
let w, kim, lisa, door, signIn, accesses, store, caddy, domains, dns, sync, keyOf;
const config = () => JSON.stringify(caddy.buildCaddyConfig());
/** Does this stand anywhere in there, as a value or a key of its own? x: an object or its JSON */
function holds(x, what) {
  const v = typeof x === 'string' ? JSON.parse(x) : x;
  return (function walk(y) { return y === what || (!!y && typeof y === 'object' && (Object.keys(y).some((k) => k === what) || Object.values(y).some(walk))); }(v));
}
const on = () => w.db.prepare('SELECT domain, on_at FROM mcp_cloud').get();
const open = (who, body) => who.confirmed('post', `${B}/cloud/open`, `${B}/cloud/open/confirm`, body);
/** Somebody is connected already. */
function connected(who) {
  signIn.open(who.id, keyOf(who));
  const id = accesses.addCloud(who.id, { passkeyId: keyOf(who), sees: ['state'] });
  w.db.prepare('UPDATE mcp_accesses SET cloud_path = ? WHERE id = ?').run(signIn.linkOf(who.id).path, id);
  return id;
}

before(async () => {
  w = await world();
  kim = await w.person('kim');
  lisa = await w.person('lisa');
  [door, signIn, accesses, store] = ['cloudDoor', 'cloudSignIn', 'accesses', 'store'].map((m) => require(`../src/services/mcp/${m}`));
  caddy = require('../src/services/caddyConfig');
  domains = require('../src/services/domains');
  domains._setServerIpsForTest({ v4: V4, v6: null });
  domains._setResolverForTest(async (host, family) => (dns[host] || dns[`*.${host.split('.').slice(1).join('.')}`] || {})[family] || []);
  domains._setCaaResolverForTest(async () => []);
  const real = caddy.syncToCaddy;
  caddy.syncToCaddy = (...a) => (sync ? sync() : real(...a));
  keyOf = (who) => w.db.prepare('SELECT id FROM admin_passkeys WHERE user_id = ? ORDER BY id').get(who.id).id;
});
after(() => { domains._setServerIpsForTest(null); w.teardown(); });
beforeEach(() => {
  w.reset();
  sync = null;
  dns = { [NAME]: { 4: [V4] } };
  if (accesses.stopped()) accesses.setStopped(null);
  signIn.clear();
  for (const t of ["mcp_accesses WHERE kind = 'cloud'", 'routes']) w.db.prepare(`DELETE FROM ${t}`).run();
  require('../src/services/reauth')._resetForTest();
});

describe('the web server', () => {
  it('off: not a word of it; on and off again: exactly as before', async () => {
    const was = config();
    assert.ok(!holds(was, range.RANGES[0]) && !holds(was, NAME));
    await open(kim, { passkey: keyOf(kim), domain: NAME });
    assert.notEqual(config(), was);
    await kim.del(`${B}/cloud`).expect(200);
    assert.equal(config(), was);
  });
  it('on: its own paths, over https, from the addresses of Claude; everything else is 404', async () => {
    await open(kim, { passkey: keyOf(kim), domain: NAME });
    const c = JSON.parse(config());
    const mine = Object.values(c.apps.http.servers).flatMap((s) => s.routes).filter((r) => holds(r.match || [], NAME));
    const routes = mine.flatMap((r) => (r.handle[0].handler === 'subroute' ? r.handle[0].routes.map((x) => ({ ...x, ends: true })) : [r]));
    const ways = routes.filter((r) => JSON.stringify(r).includes('reverse_proxy'));
    assert.equal(ways.length, 1);
    const [m] = ways[0].match;
    assert.deepEqual([ways[0].match.length, m.protocol, m.remote_ip.ranges, m.path, m.client_ip], [1, 'https', range.RANGES, door.PATHS, undefined]);
    assert.ok(!m.path.some((p) => ['/*', '/', '/login', '/api/*'].includes(p)));
    const set = JSON.stringify(ways[0]);
    assert.ok(set.includes('X-GC-Sender') && set.includes('{http.request.remote.host}'), 'it says who is connected');
    assert.ok(routes.some((r) => JSON.stringify(r).includes('"status_code":404')));
    const says = ways[0].handle[0].headers.request;
    assert.deepEqual([says.set['X-GC-Cloud'], says.set.Host, says.delete.includes('X-GC-Cloud')], [['1'], [NAME], false]);
    // nobody else can say so: every other way to the app takes it away
    let others = 0;
    (function walk(x) {
      if (!x || typeof x !== 'object') return;
      if (x.handler === 'reverse_proxy' && x !== ways[0].handle[0] && JSON.stringify(x.headers || {}).includes('X-GC-Sender')) { others += 1; assert.ok(x.headers.request.delete.includes('X-GC-Cloud') && !('X-GC-Cloud' in x.headers.request.set)); }
      Object.values(x).forEach(walk);
    }(c));
    assert.ok(others > 0);
    assert.ok(holds(c.apps.tls, NAME), 'with a certificate');
  });
  it('nobody else can take the name while it is on, and the other way round', async () => {
    const { checkDomainPolicy } = require('../src/services/routeDomainPolicy');
    const routes = require('../src/services/routes');
    const portal = require('../src/services/portalConfig');
    const db = w.db;
    db.prepare("INSERT OR REPLACE INTO domains (domain, status) VALUES ('example.com', 'verified')").run();
    const web = () => routes.assertDomainAvailable(db, { domain: 'Claude.example.com', routeType: 'http' });
    const port = () => routes.assertDomainAvailable(db, { domain: NAME, routeType: 'l4', tlsMode: 'passthrough', listenPort: '8443' });
    try {
      assert.notEqual(checkDomainPolicy(NAME, { skipBaseVerification: true }).error, 'domain_collision');
      for (const f of [web, port]) assert.doesNotThrow(f);
      assert.equal((await portal.validatePortalHost('example.com', 'claude')).ok, true);
      await open(kim, { passkey: keyOf(kim), domain: NAME });
      assert.equal(checkDomainPolicy(NAME, { skipBaseVerification: true }).error, 'domain_collision');
      for (const f of [web, port]) assert.throws(f, /already exists.*Claude/);
      const r = await kim.put('/api/v1/settings/portal', { base_domain: 'example.com', prefix: 'claude' });
      assert.deepEqual([r.status, /Claude/.test(r.body.error)], [400, true]);
      await kim.del(`${B}/cloud`).expect(200);
      assert.equal((await portal.validatePortalHost('example.com', 'claude')).ok, true, 'off: free again');
      // the portal has it already
      require('../src/services/settings').set('portal.base_domain', 'example.com');
      require('../src/services/settings').set('portal.prefix', 'claude');
      assert.equal((await door.check(NAME)).code, 'taken');
    } finally {
      for (const k of ['portal.base_domain', 'portal.prefix']) db.prepare('DELETE FROM settings WHERE key = ?').run(k);
      db.prepare("DELETE FROM domains WHERE domain = 'example.com'").run();
    }
  });
  it('is told at once, when it goes on and when it goes off; with another name there is nothing left of the one before', async () => {
    const OTHER = 'zugang.example.com';
    dns[OTHER] = { 4: [V4] };
    const told = []; // what the web server would load at that moment
    sync = async () => { const c = config(); told.push([holds(c, NAME), holds(c, OTHER)]); return true; };
    await open(kim, { passkey: keyOf(kim), domain: NAME });
    await open(lisa, { passkey: keyOf(lisa) });
    assert.deepEqual(told, [[true, false]], 'once; whoever joins changes nothing there');
    await lisa.del(`${B}/cloud`).expect(200);
    await open(kim, { passkey: keyOf(kim), domain: OTHER });
    assert.deepEqual(told.slice(1), [[false, false], [false, true]]);
  });
  it('its log holds nothing that lets somebody in: the name has the strict one while it is on (caddyOwnLogs.js)', async () => {
    const { NAME: LOGGER } = require('../src/services/caddyOwnLogs');
    const loggers = () => JSON.parse(config()).apps.http.servers.srv0.logs.logger_names || {};
    const was = loggers();
    assert.ok(!(NAME in was));
    const told = [];
    sync = async () => { told.push(loggers()[NAME] || null); return true; };
    await open(kim, { passkey: keyOf(kim), domain: NAME });
    await kim.del(`${B}/cloud`).expect(200);
    assert.deepEqual(told, [[LOGGER], null], 'from the first moment, and not longer');
    assert.deepEqual(loggers(), was);
  });
  it('did not take it: it stays off', async () => {
    for (const fails of [async () => false, async () => { throw new Error('x'); }]) {
      let n = 0;
      sync = async () => { n += 1; return n === 1 ? fails() : true; };
      const r = await open(kim, { passkey: keyOf(kim), domain: NAME });
      assert.deepEqual([r.status, r.body.code, on().on_at, n], [409, 'web_server', null, 2]);
      assert.equal((await kim.get(`${B}/cloud`)).body.waiting, null);
    }
  });
});

describe('who is connected', () => {
  it('only the addresses of Claude get an answer; nobody can claim one', async () => {
    for (const [ip, is] of [[CLAUDE, true], ['160.79.111.255', true], ['153.61.216.1', true], ['160.79.112.0', false], ['160.79.103.255', false], ['10.8.0.5', false], ['127.0.0.1', false], ['::1', false], [null, false], ['', false], ['x', false]]) assert.equal(range.fromClaude(ip), is, String(ip));
    await open(kim, { passkey: keyOf(kim), domain: NAME });
    const { path } = signIn.linkOf(kim.id);
    const ask = (ip, p = `/.well-known/oauth-protected-resource/mcp/${path}`) => supertest(w.app).get(p).set('Host', NAME).set('X-GC-Cloud', '1').set('X-Forwarded-For', ip);
    await ask(CLAUDE).expect(200);
    for (const ip of ['203.0.113.9', '10.8.0.5']) { await ask(ip).expect(404); await ask(ip, '/login').expect(404); }
  });
  it('over the port of the server nobody can say who is connected, so nobody is let in', () => {
    const { sender } = require('../src/utils/doors');
    assert.equal(range.fromClaude(sender({ socket: { gcDoor: 'port' }, ip: CLAUDE, headers: { 'x-forwarded-for': CLAUDE, 'x-gc-sender': CLAUDE } })), false);
    assert.equal(range.fromClaude(sender({ socket: { gcDoor: 'caddy' }, ip: '127.0.0.1', headers: { 'x-gc-sender': CLAUDE } })), true);
  });
  it('what somebody does wrong under its name shuts out nobody else who uses Claude; what an administrator blocked stays blocked', async () => {
    const block = require('../src/services/ipBlock');
    const points = (ip) => w.db.prepare('SELECT COUNT(*) AS n FROM ip_block_failures WHERE ip = ?').get(ip).n;
    const clean = () => { for (const t of ['ip_blocks', 'ip_block_failures', 'ip_block_strikes']) w.db.prepare(`DELETE FROM ${t}`).run(); block._resetForTest({}); };
    clean();
    await open(kim, { passkey: keyOf(kim), domain: NAME });
    const { path } = signIn.linkOf(kim.id);
    const ask = (p, ip = CLAUDE) => supertest(w.app).get(p).set('Host', NAME).set('X-GC-Cloud', '1').set('X-Forwarded-For', ip);
    const there = () => ask(`/.well-known/oauth-protected-resource/mcp/${path}`);
    try {
      for (let i = 0; i < 150; i += 1) assert.equal((await ask(`/mcp/wrong-${i}`)).status, 404);
      assert.equal((await ask('/.env')).status, 404);
      const line = (ip, uri) => JSON.stringify({ status: 404, request: { client_ip: ip, remote_ip: ip, host: NAME, uri } });
      block.noteAccessLines(Array.from({ length: 150 }, (_, i) => line(CLAUDE, `/.env${i}`)));
      assert.deepEqual([points(CLAUDE), block.check(CLAUDE)], [0, null]);
      block.noteAccessLines(Array.from({ length: 5 }, () => line('185.220.100.9', '/.env')));
      assert.ok(points('185.220.100.9') > 0, 'of everybody else it counts as anywhere');
      // shut out for something elsewhere: not here, and nowhere else either
      for (let i = 0; i < 30; i += 1) block.noteFailure(CLAUDE, 'login');
      assert.equal(block.check(CLAUDE).by, 'ban');
      await there().expect(200);
      assert.equal((await supertest(w.app).get('/login').set('X-Forwarded-For', CLAUDE)).status, 403);
      assert.equal((await supertest(w.app).get('/login').set('Host', NAME).set('X-Forwarded-For', CLAUDE)).status, 403, 'without the word of the web server it is nobody special');
      clean();
      block.banManual({ ip: '160.79.104.0/21', hours: 1 });
      await there().expect(403);
    } finally { clean(); }
  });
  it('the list of the web firewall neither: what came into it by itself does not count there, what an administrator put in does', async () => {
    const waf = require('../src/services/wafBans');
    const clean = () => w.db.prepare('DELETE FROM waf_bans').run();
    clean();
    await open(kim, { passkey: keyOf(kim), domain: NAME });
    const there = () => supertest(w.app).get(`/.well-known/oauth-protected-resource/mcp/${signIn.linkOf(kim.id).path}`).set('Host', NAME).set('X-GC-Cloud', '1').set('X-Forwarded-For', CLAUDE);
    const ban = (manual, ip = CLAUDE) => w.db.prepare("INSERT OR REPLACE INTO waf_bans (ip, reason, hits, first_seen, banned_at, expires_at, manual) VALUES (?, 'x', 1, '2026-01-01', '2026-01-01', '2999-01-01', ?)").run(ip, manual);
    const rule = () => JSON.parse(config()).apps.http.servers.srv0.routes.find((r) => r['@id'] === 'gc_waf_bans');
    try {
      assert.ok(waf.autoBan({ ip: CLAUDE, reason: 'scan' }));
      assert.deepEqual(rule().match[0].client_ip.ranges, [`${CLAUDE}/32`]);
      assert.ok(rule().match[0].not.some((x) => JSON.stringify(x) === JSON.stringify({ host: [NAME], remote_ip: { ranges: range.RANGES } })), 'there, and only for these addresses, the app decides');
      await there().expect(200);
      for (const ip of [CLAUDE, '160.79.104.0/21']) { clean(); ban(1, ip); await there().expect(403); }
      await kim.del(`${B}/cloud`).expect(200);
      assert.ok(!holds(rule(), NAME), 'off: as it was');
    } finally { clean(); }
  });
  it('says nothing about the app in an answer that there is nothing', async () => {
    await open(kim, { passkey: keyOf(kim), domain: NAME });
    for (const ip of [CLAUDE, '203.0.113.9']) assert.deepEqual(Object.keys((await supertest(w.app).get('/login').set('Host', NAME).set('X-GC-Cloud', '1').set('X-Forwarded-For', ip).expect(404)).headers).filter((h) => !['date', 'connection', 'keep-alive', 'content-length', 'transfer-encoding'].includes(h)), [], ip);
  });
  it('the web server leaves it to the app who of Claude is blocked there, and only there', async () => {
    const block = require('../src/services/ipBlock');
    block._resetForTest({ engine: true });
    const was = JSON.stringify(block.caddyRoute());
    await open(kim, { passkey: keyOf(kim), domain: NAME });
    const r = block.caddyRoute();
    block._resetForTest({});
    assert.ok(!holds(was, NAME));
    assert.deepEqual(r.match[0].not.at(-1), { host: [NAME], remote_ip: { ranges: range.RANGES } });
  });

});

describe('the name', () => {
  const check = async (domain) => (await kim.post(`${B}/cloud/name`, { domain }).expect(200)).body.name;
  it('a wildcard entry is enough, otherwise one sentence says what to do', async () => {
    dns = { '*.example.com': { 4: [V4] } };
    assert.deepEqual([(await check(' https://Claude.Example.com/ ')).domain, (await check(NAME)).ok], [NAME, true]);
    dns = {};
    const r = await check(NAME);
    assert.deepEqual([r.ok, r.code], [false, 'no_records']);
    assert.ok(r.text.split(' ').some((x) => x === NAME) && r.text.includes('CNAME') && !r.text.includes('{{'));
    dns = { [NAME]: { 4: ['198.51.100.1'] } };
    assert.equal((await check(NAME)).code, 'a_mismatch');
  });
  it('taken, only in the own network, no name at all', async () => {
    w.db.prepare("INSERT INTO routes (domain, target_ip, target_port, route_type, enabled) VALUES (?, '10.8.0.9', 80, 'http', 1)").run(NAME);
    assert.equal((await check(NAME)).code, 'taken');
    w.db.prepare('DELETE FROM routes').run();
    const zone = Number(w.db.prepare("INSERT INTO domains (domain, status) VALUES ('example.com', 'verified')").run().lastInsertRowid);
    w.db.prepare("INSERT INTO service_bundles (name, domain, domain_id, subdomain, aliases, alias_mode) VALUES ('x', 'com.example.com', ?, 'example', '[\"claude\"]', 'serve')").run(zone);
    const further = require('../src/services/hosts').usesName;
    assert.ok(further('example.example.com') && further('claude.example.example.com') && !further(NAME));
    assert.equal((await check('claude.example.example.com')).code, 'taken');
    w.db.prepare('DELETE FROM service_bundles').run();
    for (const [d, code] of [['claude.haus.lan', 'not_public'], ['', 'invalid'], ['claude', 'invalid'], ['a b.example.com', 'invalid'], ['*.example.com', 'invalid'], ['-x.example.com', 'invalid'], ['1.2.3.4', 'invalid'], [{ a: 1 }, 'invalid'], [`${NAME}","x":"`, 'invalid']]) { const r = await check(d); assert.deepEqual([r.ok, r.code], [false, code], JSON.stringify(d)); assert.ok(r.text); }
  });
  it('is checked again when it is switched on', async () => {
    const c = (await kim.post(`${B}/cloud/open/confirm`, { passkey: keyOf(kim), domain: NAME }).expect(200)).body;
    dns = {};
    const r = await kim.post(`${B}/cloud/open`, { passkey: keyOf(kim), domain: NAME, confirmation: { passkey: kim.key.get(c.passkeyOptions) } });
    assert.deepEqual([r.body.code, r.body.reason, on()], ['name', 'no_records', undefined]);
  });
});

describe('a person', () => {
  it('switches it on, gets an address of her own, and only she sees it', async () => {
    const before_ = (await kim.get(`${B}/cloud`).expect(200)).body;
    assert.deepEqual([before_.on, before_.waiting, before_.accesses, before_.passkeys.map((p) => [p.id, p.from])], [false, null, [], [[keyOf(kim), null]]]);
    const r = (await open(kim, { passkey: keyOf(kim), domain: NAME }));
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.match(r.body.waiting.address, /^https:\/\/claude\.example\.com\/mcp\/[a-z2-7]{26}$/);
    const hers = (await lisa.get(`${B}/cloud`)).body;
    assert.deepEqual([hers.on, hers.waiting], [true, null]);
    assert.ok(!JSON.stringify(hers).includes(signIn.linkOf(kim.id).path));
    const two = await open(lisa, { passkey: keyOf(lisa) });
    assert.notEqual(two.body.waiting.address, r.body.waiting.address, 'on already: no name asked for');
  });
  it('without a passkey, with one that is too new, or with one of somebody else: no, and it says which', async () => {
    const ina = await w.person('ina', { passkey: false });
    assert.deepEqual((await ina.get(`${B}/cloud`)).body.passkeys, []);
    assert.equal((await ina.post(`${B}/cloud/open/confirm`, { passkey: keyOf(kim), domain: NAME })).body.code, 'no_passkey');
    assert.equal((await kim.post(`${B}/cloud/open/confirm`, { passkey: keyOf(lisa), domain: NAME })).body.code, 'invalid');
    for (const passkey of [undefined, null, String(keyOf(kim)), [keyOf(kim)]]) assert.equal((await kim.post(`${B}/cloud/open/confirm`, { passkey, domain: NAME })).body.code, 'invalid');
    w.db.prepare("UPDATE admin_passkeys SET created_at = datetime('now') WHERE user_id = ?").run(lisa.id);
    try { assert.equal((await lisa.post(`${B}/cloud/open/confirm`, { passkey: keyOf(lisa), domain: NAME })).body.code, 'factor_new'); } finally { w.db.prepare("UPDATE admin_passkeys SET created_at = datetime('now', '-8 days') WHERE user_id = ?").run(lisa.id); }
    assert.equal(on(), undefined);
  });
  it('a confirmation counts for what it was given for: not for another name, not twice, not without one', async () => {
    dns['andere.example.com'] = { 4: [V4] };
    const body = { passkey: keyOf(kim), domain: NAME };
    assert.equal((await kim.post(`${B}/cloud/open`, body)).status, 403);
    const c = (await kim.post(`${B}/cloud/open/confirm`, body).expect(200)).body;
    const confirmation = { passkey: kim.key.get(c.passkeyOptions) };
    assert.notEqual((await kim.post(`${B}/cloud/open`, { ...body, domain: 'andere.example.com', confirmation })).status, 201);
    assert.equal(on(), undefined);
    await open(kim, body);
    assert.notEqual((await kim.post(`${B}/cloud/open`, { passkey: keyOf(kim), confirmation })).status, 201);
  });
  it('the access for Claude on a computer, and a token, never get here', async () => {
    const t = require('../src/services/tokens').create({ name: 'all', scopes: ['full-access'] });
    for (const [m, p] of [['get', '/cloud'], ['post', '/cloud/name'], ['post', '/cloud/open/confirm'], ['post', '/cloud/open'], ['delete', '/cloud']]) assert.ok([401, 403].includes((await supertest(w.app)[m](B + p).set('Authorization', `Bearer ${t.token || t.rawToken}`).send({})).status), p);
    for (const p of ['/cloud/open', '/cloud']) assert.equal((await supertest(w.app).delete(B + p)).status, 401);
  });
  it('not from a computer on which Claude works: the page says so, and the server refuses it at every step', async () => {
    const box = w.peer('werkstatt', '10.8.0.50');
    await w.access(kim, box);
    const from = '10.8.0.50';
    const body = { passkey: keyOf(kim), domain: NAME };
    try {
      assert.equal((await kim.get(`${B}/cloud`, from)).body.elsewhere, true);
      assert.equal((await kim.get(`${B}/cloud`)).body.elsewhere, false);
      assert.equal((await kim.post(`${B}/cloud/open/confirm`, body, from)).body.code, 'same_computer');
      const c = (await kim.post(`${B}/cloud/open/confirm`, body).expect(200)).body;
      assert.equal((await kim.post(`${B}/cloud/open`, { ...body, confirmation: { passkey: kim.key.get(c.passkeyOptions) } }, from)).body.code, 'same_computer');
      assert.equal(on(), undefined);
      await open(kim, body);
      assert.equal((await kim.confirmed('post', `${B}/cloud/open`, `${B}/cloud/open/confirm`, { passkey: keyOf(kim) }, from)).status, 201, 'on already, only her own window: her passkey is enough');
      await kim.del(`${B}/cloud`, {}, from).expect(200);
    } finally { w.db.prepare('DELETE FROM mcp_accesses WHERE peer_id = ?').run(box); }
  });
  it('changes her mind: the window closes; connected, the address stays', async () => {
    await open(kim, { passkey: keyOf(kim), domain: NAME });
    assert.equal((await kim.del(`${B}/cloud/open`).expect(200)).body.waiting, null);
    assert.equal(signIn.linkOf(kim.id), null);
    connected(kim);
    const { path } = signIn.linkOf(kim.id);
    await kim.del(`${B}/cloud/open`).expect(200);
    assert.equal(signIn.linkOf(kim.id).path, path);
  });
  it('switched off by somebody else: for everybody, at once, and on again means connecting anew', async () => {
    await open(kim, { passkey: keyOf(kim), domain: NAME });
    const id = connected(kim);
    const { path } = signIn.linkOf(kim.id);
    const r = (await lisa.del(`${B}/cloud`).expect(200)).body;
    assert.deepEqual([r.on, r.accesses.map((a) => [a.id, a.enabled]), store.access(id).enabled], [false, [[id, false]], 0]);
    await open(kim, { passkey: keyOf(kim), domain: NAME });
    assert.notEqual(signIn.linkOf(kim.id).path, path);
    assert.equal(store.access(id).enabled, 0);
  });
  it('stopped or without a licence it cannot be switched on', async () => {
    accesses.setStopped({ by: 'x', at: Date.now() });
    assert.equal((await kim.post(`${B}/cloud/open/confirm`, { passkey: keyOf(kim), domain: NAME })).body.code, 'stopped');
  });
  it('a restored backup shuts it', async () => {
    await open(kim, { passkey: keyOf(kim), domain: NAME });
    signIn.clear();
    assert.equal(door.name(), null);
    assert.ok(!holds(config(), NAME));
  });
  it('the page is there for administrators, and cannot be put into another one', async () => {
    const r = await kim.get('/settings/mcp/cloud').expect(200);
    assert.ok(r.text.includes('data-cloud="1"'));
    assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
    const other = await w.person('otto', { role: 'user', passkey: false });
    assert.equal((await other.get('/settings/mcp/cloud')).status, 302);
  });
});

it('every text is there in both languages', () => {
  const js = require('node:fs').readFileSync(require('node:path').join(__dirname, '../public/js/claude-code.js'), 'utf8');
  const keys = [...js.slice(js.indexOf('async function cloudPage')).matchAll(/\bP\('([a-z_0-9.]+)'/g)].map((m) => `mcp.cloud.page.${m[1]}`);
  for (const k of ['about.look', 'about.never', 'about.to']) keys.push(`mcp.cloud.page.${k}`, `mcp.cloud.page.${k}_what`);
  for (const k of ['off', 'stopped', 'over', 'identity', 'owner', 'license']) keys.push(`mcp.cloud.page.is.${k}`);
  for (const s of require('../src/services/mcp/cloud').NAMES) keys.push(`mcp.cloud.sees.${s}`, `mcp.cloud.sees.${s}.sub`);
  for (const k of ['name', 'no_passkey', 'web_server']) keys.push(`mcp.err.${k}`);
  assert.ok(keys.length > 50);
  for (const l of ['de', 'en']) { const d = require(`../src/i18n/${l}.json`); for (const k of keys) assert.ok(d[k], `${l} ${k}`); }
});
