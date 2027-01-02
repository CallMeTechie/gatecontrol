'use strict';

// IP-Sperre, source „scan“ (services/ipBlockScan.js) and the own devices of a blocked address (services/ipBlockPass.js):
// a scanner is banned, ordinary 404s are not; what was asked stands in the ban; gateways and apps with a valid token get through a ban
// and nothing else does; an administrator's address is announced at once.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
process.env.GC_SECRET = process.env.GC_SECRET || crypto.randomBytes(32).toString('hex');

const fs = require('node:fs');
const path = require('node:path');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getAgent } = require('./helpers/setup');

const IP = '185.220.100.40';
let app, db, ipBlock, scan, pass, tmp, gwToken, appToken;
const points = (ip = IP) => db.prepare('SELECT COALESCE(SUM(weight), 0) AS n FROM ip_block_failures WHERE ip = ?').get(ip).n;
const line = (host, uri, { ip = IP, status = 404, own = false } = {}) => JSON.stringify({ status, request: { client_ip: ip, host, uri }, ...(own ? { resp_headers: { 'X-Gc-App': ['1'] } } : {}) });
const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const from = (ip) => ({ get: (p) => supertest(app).get(p).set('X-Forwarded-For', ip), post: (p) => supertest(app).post(p).set('X-Forwarded-For', ip) });

before(async () => {
  ({ app } = await setup());
  db = require('../src/db/connection').getDb();
  ipBlock = require('../src/services/ipBlock');
  scan = require('../src/services/ipBlockScan');
  pass = require('../src/services/ipBlockPass');
  tmp = fs.mkdtempSync(path.join(process.env.GC_DATA_DIR, 'ipbs-'));
  const route = db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, route_type, external_enabled, basic_auth_enabled) VALUES (?, '10.8.0.9', 80, 1, 'http', ?, ?)");
  route.run('medien.example.com', 1, 0);
  route.run('intern.example.com', 0, 0);
  route.run('login.example.com', 1, 1);
  gwToken = 'gc_gw_' + crypto.randomBytes(32).toString('hex');
  const peer = db.prepare("INSERT INTO peers (name, public_key, allowed_ips, peer_type, enabled) VALUES ('gw', 'pk-gw', '10.8.0.5/32', 'gateway', 1)").run().lastInsertRowid;
  db.prepare("INSERT INTO gateway_meta (peer_id, api_token_hash, push_token_encrypted, created_at) VALUES (?, ?, 'x', ?)").run(peer, require('../src/middleware/gatewayAuth').hashToken(gwToken), Date.now());
  const tokens = require('../src/services/tokens');
  appToken = 'gc_' + crypto.randomBytes(48).toString('hex');
  db.prepare("INSERT INTO api_tokens (name, token_hash, scopes) VALUES ('app', ?, '[\"client\"]')").run(tokens.hashToken(appToken));
});
after(() => teardown());
beforeEach(() => {
  for (const t of ['ip_blocks', 'ip_block_failures', 'ip_block_strikes', 'activity_log']) db.prepare(`DELETE FROM ${t}`).run();
  db.prepare("DELETE FROM settings WHERE key LIKE 'ipblock.%'").run();
  ipBlock._resetForTest({ blockFile: path.join(tmp, 'ipblock.list'), dataDir: path.join(tmp, 'lists'), engine: true });
});

test('a scanner with 100 different paths is banned, on an unknown name and on one that is open in the VPN only', () => {
  for (const host of ['198.51.100.7', 'intern.example.com', 'server.example.com']) {
    ipBlock._resetForTest({ blockFile: path.join(tmp, 'ipblock.list'), dataDir: path.join(tmp, 'lists'), engine: true });
    db.prepare('DELETE FROM ip_blocks').run();
    ipBlock.noteAccessLines(many(100, (i) => line(host, `/seite-${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}?x=${i}`)));
    assert.ok(ipBlock.check(IP), host);
  }
});

test('an app that asks the same a thousand times is not banned, at the lowest threshold either', () => {
  ipBlock.setConfig({ threshold: 3 });
  ipBlock.noteAccessLines(many(1000, (i) => line('intern.example.com', `/api/status?t=${i}`)));
  ipBlock.noteAccessLines(many(1000, (i) => line('intern.example.com', `/Items/${100000 + i}/Info`)));
  assert.equal(ipBlock.check(IP), null);
  assert.equal(points(), 0);
});

test('a media server with 300 missing pictures: nothing counts, a probe path there does, once', () => {
  ipBlock.setConfig({ threshold: 3 });
  ipBlock.noteAccessLines(many(300, (i) => line('medien.example.com', `/Items/${i}/Images/Primary?tag=${i}`)));
  ipBlock.noteAccessLines(many(300, (i) => line('medien.example.com', `/seite${i}`)));
  ipBlock.noteAccessLines(many(50, (i) => line('intern.example.com', `/bilder/film${i}.jpg`)));
  assert.equal(points(), 0);
  ipBlock.noteAccessLines(many(20, () => line('medien.example.com', '/.env')));
  assert.equal(points(), 1);
  ipBlock.noteAccessLines([line('medien.example.com', '/wp-login.php'), line('medien.example.com', '/.git/config')]);
  assert.ok(ipBlock.check(IP));
});

test('behind a login, what mail programs and browsers ask by themselves, and what the app counts itself: nothing', () => {
  ipBlock.noteAccessLines([line('login.example.com', '/.env'), line('login.example.com', '/wp-admin/')]);
  for (const p of ['/autodiscover/autodiscover.xml', '/Autodiscover/Autodiscover.xml', '/favicon.ico', '/apple-touch-icon-120x120.png', '/.well-known/caldav', '/robots.txt']) ipBlock.noteAccessLines([line('example.com', p)]);
  ipBlock.noteAccessLines(many(40, (i) => line('example.com', `/w${i}x`, { own: true })));
  assert.equal(points(), 0);
  assert.equal(scan.top(IP).length, 0);
});

test('no way around: words in well-known folders, scripts among pictures, long paths, probe paths deeper down', () => {
  const w = (i) => String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + Math.floor(i / 26));
  const ways = { a: (i) => `/.well-known/${w(i)}`, b: (i) => `/icons/${w(i)}.php`, c: (i) => `/${'ordner/'.repeat(20)}${w(i)}`, d: (i) => `/autodiscover/${w(i)}` };
  for (const [k, f] of Object.entries(ways)) {
    const ip = `185.220.101.${k.charCodeAt(0)}`;
    ipBlock.noteAccessLines(many(100, (i) => line('example.com', f(i), { ip })));
    assert.ok(ipBlock.check(ip), k);
  }
  ipBlock.setConfig({ threshold: 3 });
  ipBlock.noteAccessLines(['/app/.env', '/x/.git/config', '/blog/wp-login.php'].map((p) => line('intern.example.com', p)));
  assert.ok(ipBlock.check(IP));
  // an own service: a folder with .git and .env on its way there by WebDAV, every file asked for before
  const ip = '185.220.100.46';
  ipBlock.noteAccessLines(many(200, (i) => line('medien.example.com', `/remote.php/dav/files/ich/projekt/${i % 2 ? '.git/objects/' + w(i) : 'p' + i + '/.env'}`, { ip })));
  assert.equal(points(ip), 0);
  ipBlock.noteAccessLines(many(200, (i) => line('medien.example.com', `/.git/objects/${w(i)}`, { ip })));
  assert.equal(points(ip), 1, 'at the top of a share: one kind, one point');
});

test('memory: many addresses with many long paths stay within one limit', () => {
  const at = Date.now();
  for (let a = 0; a < 800; a++) {
    for (let i = 0; i < 99; i++) scan.own404(`2a01:4f8::${a.toString(16)}`, 'example.com', `/${a}-${i}${'x/'.repeat(400)}`, { now: at, windowMs: 600e3 });
  }
  // full, and the one asking is the oldest: its path is still known the second time
  const oldest = '2a01:4f8::ffff:1';
  scan.reset();
  scan.own404(oldest, 'example.com', '/erster', { now: at, windowMs: 600e3 });
  for (let a = 0; a < 520; a++) for (let i = 0; i < 99; i++) scan.own404(`2a01:4f8::${a.toString(16)}`, 'example.com', `/${a}-${i}`, { now: at, windowMs: 600e3 });
  let got = 0;
  for (let i = 0; i < 100; i++) got += scan.own404(oldest, 'example.com', '/immer-dasselbe', { now: at, windowMs: 600e3 }).points;
  assert.equal(got, 0);
  const s = scan.size();
  assert.ok(s.paths <= scan.MAX_ALL && s.paths > scan.MAX_ALL / 2, String(s.paths));
  scan.sweep(at + 601e3, 600e3);
  assert.deepEqual(scan.size(), { ips: 0, paths: 0 });
});

test('different paths count within the window only', () => {
  const at = Date.now();
  ipBlock.noteAccessLines(many(9, (i) => line('example.com', `/a${i}`)), at);
  ipBlock.noteAccessLines([line('example.com', '/b')], at + 11 * 60e3);
  assert.equal(points(), 0);
});

test('the ban and the log say what was asked: five at most, without query and secrets', async () => {
  ipBlock.setConfig({ threshold: 3 });
  ipBlock.noteAccessLines(many(7, () => line('intern.example.com', '/api/ping?token=GEHEIM')));
  ipBlock.noteAccessLines([line('intern.example.com', '/s/Zx81kQpLm0aa91TTbcdEfGh/datei'), line('intern.example.com', '/wer@example.com/x')]);
  ipBlock.noteAccessLines(many(40, (i) => line('intern.example.com', `/p${i}`)));
  const b = ipBlock.listBans().find((x) => x.ip === IP);
  assert.equal(b.top.length, 5);
  assert.deepEqual(b.top[0], { where: 'intern.example.com/api/ping', n: 7 });
  const act = db.prepare("SELECT details FROM activity_log WHERE event_type = 'ip_blocked'").get();
  assert.deepEqual(JSON.parse(act.details).top, b.top);
  assert.equal(scan.shown('/s/Zx81kQpLm0aa91TTbcdEfGh/datei?k=1'), '/s/…/datei');
  assert.equal(scan.shown('/wer@example.com/x/4711'), '/…/x/…');
  for (const x of ['ABCD2345', 'K7P2-9QXM', 'token=abc', 'user:pass', 'qwertzuiopasdfgh', 'aBcDEfGhijKL', '12345678', '%41bc', 'a1b2c3']) assert.equal(scan.shown(`/wort/${x}`), '/wort/…', x);
  for (const x of ['/s/abc', '/share/kurz', '/reset/hallo']) assert.match(scan.shown(x), /\/…$/);
  for (const x of ['/api/v1/client/push', '/Sessions/Playing', '/PlaybackInfo', '/.env', '/.git/config', '/wp-login.php', '/remote.php/dav', '/index.html']) assert.equal(scan.shown(x), x);
  const all = JSON.stringify(db.prepare('SELECT * FROM ip_blocks').all()) + JSON.stringify(db.prepare('SELECT * FROM activity_log').all()) + JSON.stringify(db.prepare('SELECT * FROM ip_block_failures').all());
  assert.doesNotMatch(all, /GEHEIM|Zx81|wer@/);
  const r = await getAgent().get('/api/v1/settings/ip-block');
  assert.equal(r.body.bans[0].top.length, 5);
});

test('GateControl itself: unknown paths of a stranger count, known API answers and signed-in people do not', async () => {
  const r = await from(IP).get('/gibt-es-nicht');
  assert.equal(r.status, 404);
  assert.equal(r.headers['x-gc-app'], '1');
  for (let i = 0; i < 9; i++) await from(IP).get(`/nichts-${i}`);
  assert.equal(points(), 1);
  const res = { locals: {}, statusCode: 404 };
  const req = (uri, x = {}) => ({ ip: '185.220.100.41', originalUrl: uri, headers: { host: 'gc.example.com' }, ...x });
  for (let i = 0; i < 30; i++) {
    ipBlock.noteOwn404(req(`/api/v1/client/avatar/${i}`), res);
    ipBlock.noteOwn404(req(`/weg/${i}`, { session: { userId: 1 } }), res);
    ipBlock.noteOwn404(req(`/api/v1/neu/${i}`, { tokenAuth: true }), { locals: { unknownPath: true } });
  }
  assert.equal(points('185.220.100.41'), 0);
  for (let i = 0; i < 10; i++) ipBlock.noteOwn404(req(`/api/raten/${i}`), { locals: { unknownPath: true } });
  assert.equal(points('185.220.100.41'), 1);
});

test('blocked address: gateway and app with a valid token get through, everything else stays shut', async () => {
  ipBlock.banManual({ ip: IP, hours: 1 });
  const shut = async (r) => { const x = await r;
    assert.equal(x.headers['x-gc-block'], '1');
    if (!x.request.url.includes('/api/')) return assert.equal(x.status, 403);
    // no 401 or 403: the apps would take it for a refused access and stop for good
    assert.equal(x.status, 503);
    assert.equal(x.headers['retry-after'], '300');
    assert.deepEqual(x.body, { ok: false, error: 'address_blocked', code: 'address_blocked' });
  };
  const open = async (r) => { const x = await r; assert.equal(x.headers['x-gc-block'], undefined); };
  const c = from(IP);
  await open(c.post('/api/v1/gateway/heartbeat').set('Authorization', `Bearer ${gwToken}`).send({}));
  await open(c.get('/api/v1/gateway/config').set('Authorization', `Bearer ${gwToken}`));
  await open(c.get('/api/v1/client/permissions').set('X-API-Token', appToken));
  await shut(c.get('/api/v1/gateway/config'));
  await shut(c.get('/api/v1/gateway/config').set('Authorization', 'Bearer gc_gw_falsch'));
  await shut(c.get('/api/v1/client/permissions').set('X-API-Token', 'gc_falsch'));
  // a valid token opens nothing that works without one, and nothing elsewhere
  for (const p of ['gateway/pair', 'client/enroll', 'client/signin/password', 'client/signin/handoff', 'client/pair/start', 'client/pair/poll', 'client/linux-pair/start', 'client/household/signin/pin', 'client/Enroll/', 'client/%65nroll']) {
    await shut(c.post(`/api/v1/${p}`).set('X-API-Token', appToken).set('Authorization', `Bearer ${p.startsWith('gateway') ? gwToken : appToken}`).send({}));
  }
  for (const p of ['/login', '/', '/api/v1/peers', '/api/v1/client//enroll']) await shut(c.get(p).set('X-API-Token', appToken));
});

test('wrong tokens from a blocked address are braked, a device known before is not shut out by them', () => {
  const ask = (t, ip = IP, now = Date.now()) => pass.own({ url: '/api/v1/client/status', headers: { 'x-api-token': t } }, ip, now);
  const gw = (now) => pass.own({ url: '/api/v1/gateway/edge/ws', headers: { authorization: `Bearer ${gwToken}` } }, IP, now);
  const at = Date.now();
  assert.equal(gw(at), true);
  for (let i = 0; i < 100; i++) assert.equal(ask('gc_alt', IP, at), false); // an app with an old token is no guesser
  assert.equal(ask(appToken, IP, at), true);
  pass.reset();
  assert.equal(gw(at), true);
  for (let i = 0; i < pass.GUESSES; i++) ask(`gc_falsch${i}`, IP, at);
  assert.equal(ask(appToken, IP, at), false, 'braked');
  assert.equal(gw(at), true, 'known before');
  // a switched-off gateway is refused, and heard at once when it is back
  db.prepare("UPDATE peers SET enabled = 0 WHERE name = 'gw'").run();
  assert.equal(gw(at), false);
  db.prepare("UPDATE peers SET enabled = 1 WHERE name = 'gw'").run();
  assert.equal(gw(at), true, 'back');
  assert.equal(ask(appToken, '185.220.100.42', at), true, 'another address');
  assert.equal(ask(appToken, IP, at + 11 * 60e3), true);
});

test('WebSockets of a blocked address: only the one of an own device', () => {
  ipBlock.banManual({ ip: IP, hours: 1 });
  const ws = (url, headers = {}) => ipBlock.mayUpgrade({ url, headers: { 'x-forwarded-for': IP, ...headers }, socket: { remoteAddress: '127.0.0.1' } });
  assert.equal(ws('/api/v1/gateway/edge/ws', { authorization: `Bearer ${gwToken}` }), true);
  assert.equal(ws('/api/v1/gateway/edge/ws'), false);
  assert.equal(ws('/api/v1/remote/ssh-tunnel', { 'x-api-token': appToken }), false);
  assert.equal(ipBlock.mayUpgrade({ url: '/api/v1/remote/ssh-tunnel', headers: { 'x-forwarded-for': '185.220.100.43' }, socket: { remoteAddress: '127.0.0.1' } }), true);
});

test('a short ban of an address an administrator signed in from is announced, of any other it is not', () => {
  const admin = db.prepare("SELECT username FROM users WHERE role = 'admin'").get().username;
  const was = (ip, days, name = admin) => db.prepare("INSERT INTO activity_log (event_type, message, source, ip_address, severity, created_at) VALUES ('login', ?, 'system', ?, 'info', datetime('now', ?))").run(`User ${name} logged in`, ip, `-${days} days`);
  was(IP, 3); was('185.220.100.44', 9); was('185.220.100.45', 1, 'gast');
  ipBlock.setConfig({ threshold: 3 });
  for (const ip of [IP, '185.220.100.44', '185.220.100.45']) for (let i = 0; i < 3; i++) ipBlock.noteFailure(ip, 'login', 'x');
  const types = Object.fromEntries(db.prepare("SELECT event_type, details FROM activity_log WHERE event_type LIKE 'ip_blocked%'").all().map((r) => [JSON.parse(r.details).ip, r.event_type]));
  assert.deepEqual(types, { [IP]: 'ip_blocked_admin', '185.220.100.44': 'ip_blocked', '185.220.100.45': 'ip_blocked' });
  const types2 = require('../src/services/notifications').CATALOGUE.flatMap((g) => g.events).find((e) => e.id === 'ip_block').types;
  assert.ok(types2.includes('ip_blocked_admin'));
});
