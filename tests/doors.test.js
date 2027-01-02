'use strict';

// The ways into GateControl (src/utils/doors.js): the web server at a socket, everybody on this server at the port. Whatever gives something
// because of an address takes the one the web server names, never what a request says about itself.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const RUN = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-run-'));
process.env.GC_RUN_DIR = RUN; // before anything of src/
process.env.GC_BASE_URL = 'https://gate.example.com';
const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const WebSocket = require('ws');
const { setup, teardown } = require('./helpers/setup');

const SOCK = path.join(RUN, 'app.sock');
const PORTAL = 'home.gc.internal';
let doors, app, db, full, small, port, token;

/** At the socket (what Caddy would send) or at the port. → { status, headers, text, json } */
function ask(where, url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((ok, no) => {
    const data = body == null ? null : JSON.stringify(body);
    const r = http.request({ ...(where === 'port' ? { host: '127.0.0.1', port: port() } : { socketPath: where }), path: url, method, agent: false,
      headers: { ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* a page */ } ok({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    r.on('error', no);
    r.end(data);
  });
}
/** As Caddy sends it on for somebody at `from` who sent `h` themselves (trusted_proxies: what a private address says stays in X-Forwarded-For). */
const caddy = (from, h = {}, more = {}) => ({ ...h, 'x-forwarded-for': [h['x-forwarded-for'], from].filter(Boolean).join(', '), 'x-forwarded-proto': 'https', 'x-forwarded-host': h.host || 'gate.example.com', 'x-gc-sender': from, ...more });
const free = () => new Promise((ok) => { const s = require('node:net').createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

before(async () => {
  ({ app } = await setup());
  doors = require('../src/utils/doors');
  db = require('../src/db/connection').getDb();
  const add = (name, ip, type = 'regular') => Number(db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled, peer_type) VALUES (?, ?, ?, 1, ?)").run(name, name, `${ip}/32`, type).lastInsertRowid);
  const anna = add('anna', '10.8.0.5');
  add('marc', '10.8.0.9');
  token = require('../src/services/tokens').create({ name: 'agent', scopes: ['client'], peerId: anna }).rawToken;
  const p = await free();
  port = () => p;
  await new Promise((ok) => { full = doors.listen(app, { host: '127.0.0.1', port: p }, ok); });
  // the same, telling what it sees
  const mini = express();
  mini.set('trust proxy', 'loopback');
  mini.use(require('../src/middleware/portalIdentity'));
  mini.use((req, res) => res.json({ ip: req.ip, proto: req.protocol, host: req.hostname, sender: doors.sender(req), place: doors.place(req), peer: req.portalPeerName, here: doors.fromHere(req), route: req.headers['x-route-domain'] || null, session: req.headers['x-gc-session'] || null, cloud: req.headers['x-gc-cloud'] || null }));
  small = http.createServer(mini);
});
after(() => { full.close(); full.closeAllConnections(); teardown(); fs.rmSync(RUN, { recursive: true, force: true }); });

/** The little app in place of the whole one. */
async function see(where, headers) {
  const handlers = full.listeners('request');
  full.removeAllListeners('request');
  full.on('request', (req, res) => { if (req.socket.gcDoor === 'port') handlers.strip(req); small.emit('request', req, res); });
  handlers.strip = doors._strip;
  try { return (await ask(where, '/', { headers })).json; } finally { full.removeAllListeners('request'); for (const h of handlers) full.on('request', h); }
}

describe('who is asking', () => {
  it('over the web server: the address it names, whatever the request says itself', async () => {
    const plain = await see(SOCK, caddy('10.8.0.5'));
    assert.deepEqual([plain.ip, plain.proto, plain.host, plain.sender, plain.place, plain.here], ['10.8.0.5', 'https', 'gate.example.com', '10.8.0.5', '10.8.0.5', false]);
    for (const from of ['10.8.0.5', '192.168.77.9', '93.184.216.34', '2001:db8::7', '127.0.0.1']) {
      const r = await see(SOCK, caddy(from, { 'x-forwarded-for': '10.8.0.9' }));
      assert.equal(r.sender, from);
      assert.notEqual(r.place, '10.8.0.9', from);
    }
    // a tunnel on this server: for limits, logs and the home network the public address it names
    const tunnel = await see(SOCK, caddy('127.0.0.1', { 'x-forwarded-for': '93.184.216.34' }));
    assert.deepEqual([tunnel.ip, tunnel.sender, tunnel.place, tunnel.here], ['93.184.216.34', '127.0.0.1', '93.184.216.34', false]);
    for (const said of ['192.168.1.20', '172.17.0.2', 'fd00::5', '::ffff:10.8.0.9']) assert.equal((await see(SOCK, caddy('127.0.0.1', { 'x-forwarded-for': said }))).place, '127.0.0.1', said);
  });

  it('over the port: nobody can say; what only the web server says is taken away, what an app says stays', async () => {
    const r = await see('port', { ...caddy('10.8.0.9', {}, { 'x-gc-portal-peer-ip': '10.8.0.9', 'x-route-domain': 'x.example.com', 'x-gc-session': 's' }), host: 'gate.example.com', 'x-forwarded-host': PORTAL });
    assert.deepEqual([r.sender, r.place, r.peer, r.host, r.route, r.session, r.proto], [null, null, null, 'gate.example.com', null, 's', 'https']);
    assert.equal(r.ip, '10.8.0.9', 'for logs and limits only');
    assert.equal((await see('port', { host: 'gate.example.com', 'x-gc-cloud': '1' })).cloud, null);
    // … and of a WebSocket as well, which express does not see
    const ws = { socket: { gcDoor: 'port' }, headers: { 'x-gc-cloud': '1', 'x-gc-sender': '160.79.104.10', host: 'gate.example.com' } };
    doors._strip(ws);
    assert.deepEqual(ws.headers, { host: 'gate.example.com' });
    assert.equal((await see('port', {})).here, true);
    assert.equal((await see('port', { 'x-forwarded-for': '93.184.216.34' })).here, false);
  });

  it('only root gets to the socket', () => {
    assert.equal(fs.statSync(SOCK).mode & 0o777, 0o600);
  });
});

describe('the device the portal knows', () => {
  it('is the one connected to the web server, on the portal\'s own name', async () => {
    const at = (from, h, name = PORTAL) => see(SOCK, { ...caddy(from, h), 'x-forwarded-host': name });
    assert.equal((await at('10.8.0.5', { 'x-gc-portal-peer-ip': '10.8.0.5' })).peer, 'anna');
    assert.equal((await at('10.8.0.5', { 'x-gc-portal-peer-ip': '10.8.0.9' })).peer, null, 'another device');
    assert.equal((await at('10.8.0.5', { 'x-gc-portal-peer-ip': '10.8.0.5' }, 'gate.example.com')).peer, null, 'another name');
    assert.equal((await at('10.8.0.5', {})).peer, null);
    assert.equal((await at('127.0.0.1', { 'x-gc-portal-peer-ip': '10.8.0.5', 'x-forwarded-for': '10.8.0.5' })).peer, null);
  });
});

describe('what an address gives', () => {
  const key = (where, headers) => ask(where, '/api/v1/client/mcp/token', { method: 'POST', body: { account: 'demo' }, headers: { ...headers, authorization: `Bearer ${token}` } });

  it('a key for Claude Code only from the computer itself', async () => {
    assert.notEqual((await key(SOCK, caddy('10.8.0.5'))).json.code, 'not_vpn');
    assert.equal((await key(SOCK, caddy('10.8.0.9', { 'x-forwarded-for': '10.8.0.5' }))).json.code, 'not_vpn');
    assert.equal((await key(SOCK, caddy('127.0.0.1', { 'x-forwarded-for': '10.8.0.5' }))).json.code, 'not_vpn');
    assert.equal((await key('port', { 'x-forwarded-for': '10.8.0.5', 'x-gc-sender': '10.8.0.5' })).json.code, 'not_vpn');
  });

  it('the way in for Claude Code only in the VPN', async () => {
    const mcp = (where, headers) => ask(where, '/mcp', { method: 'POST', body: {}, headers });
    assert.notEqual((await mcp(SOCK, caddy('10.8.0.5'))).status, 404);
    assert.equal((await mcp(SOCK, caddy('127.0.0.1', { 'x-forwarded-for': '10.8.0.5' }))).status, 404);
    assert.equal((await mcp('port', { 'x-forwarded-for': '10.8.0.5', 'x-gc-sender': '10.8.0.5' })).status, 404);
  });

  it('the way in for Claude in the cloud: not there while it is off; on, only for Claude, over the web server and under its own name', async () => {
    const NAME = 'claude.example.com';
    const CLAUDE = '160.79.104.10';
    const user = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('kim', 'x', 'admin')").run().lastInsertRowid);
    const paths = (p) => ['/oauth/token', '/oauth/revoke', `/mcp/${p}`].map((x) => ['POST', x]).concat([['GET', `/.well-known/oauth-protected-resource/mcp/${p}`], ['GET', `/.well-known/oauth-authorization-server/mcp/${p}`]]);
    const all = async (where, headers) => Promise.all(paths('a'.repeat(26)).map(async ([method, url]) => (await ask(where, url, { method, headers, ...(method === 'POST' ? { body: {} } : {}) })).status));
    const way = { web: [SOCK, caddy(CLAUDE, { host: NAME }, { 'x-gc-cloud': '1' })], port: ['port', { host: NAME, 'x-gc-cloud': '1', 'x-forwarded-for': CLAUDE, 'x-gc-sender': CLAUDE, 'x-forwarded-host': NAME }] };
    db.prepare("INSERT INTO mcp_cloud_links (user_id, path, passkey_id, until) VALUES (?, ?, 1, ?)").run(user, 'a'.repeat(26), Date.now() + 60000);
    // somebody's address, but nobody has switched it on
    for (const [where, headers] of Object.values(way)) assert.ok((await all(where, headers)).every((s) => s >= 400 && s !== 401 || s === 302), JSON.stringify(await all(where, headers)));
    db.prepare("INSERT INTO mcp_cloud (id, domain, on_at) VALUES (1, ?, 1)").run(NAME);
    require('../src/services/license')._overrideForTest({ api_tokens: true });
    try {
      assert.deepEqual(await all(...way.web), [401, 200, 401, 200, 200]);
      assert.deepEqual(await all(...way.port), [404, 404, 404, 404, 404], 'over the port nobody can say who is connected');
      for (const from of ['203.0.113.9', '10.8.0.5', '127.0.0.1']) assert.deepEqual(await all(SOCK, caddy(from, { host: NAME, 'x-forwarded-for': CLAUDE }, { 'x-gc-cloud': '1' })), [404, 404, 404, 404, 404], from);
      assert.equal((await ask(SOCK, '/login', { headers: caddy(CLAUDE, { host: NAME }) })).status, 404);
      assert.deepEqual(await all(SOCK, caddy(CLAUDE, { host: NAME })), [404, 404, 404, 404, 404], 'the web server did not say that it came in there');
      assert.ok((await all(SOCK, caddy(CLAUDE))).every((s) => s !== 200), 'not under the name of GateControl');
    } finally { db.prepare('DELETE FROM mcp_cloud').run(); db.prepare('DELETE FROM mcp_cloud_links').run(); }
  });

  it('the home network: an address of the VPN only when it is one', async () => {
    const home = async (where, headers) => (await ask(where, '/api/v1/client/home-network', { headers: { ...headers, authorization: `Bearer ${token}` } })).json.via;
    assert.equal(await home(SOCK, caddy('10.8.0.5')), 'tunnel');
    assert.equal(await home(SOCK, caddy('127.0.0.1', { 'x-forwarded-for': '10.8.0.5' })), 'direct');
    assert.equal(await home('port', { 'x-forwarded-for': '10.8.0.5' }), 'direct');
  });

  it('the state of the server in detail only for somebody on it', async () => {
    assert.ok((await ask('port', '/health')).json.version);
    assert.ok((await ask(SOCK, '/health')).json.version, 'the check of the container');
    assert.equal((await ask('port', '/health', { headers: { 'x-forwarded-for': '93.184.216.34' } })).json.version, undefined);
    assert.equal((await ask(SOCK, '/health', { headers: caddy('93.184.216.34', { 'x-forwarded-for': '127.0.0.1' }) })).json.version, undefined);
  });
});

describe('the port', () => {
  it('wrong passwords count together, however many addresses are named; one address alone shuts nobody out, and nothing else counts', async () => {
    const config = require('../config/default');
    config.auth.rateLimitLogin = 1;
    const most = config.auth.rateLimitLogin * 60;
    const post = (where, url, ip, more = {}) => ask(where, url, { method: 'POST', body: { code: 'XXXX-XXXX' }, headers: { ...(where === 'port' ? { 'x-forwarded-for': ip } : caddy(ip)), ...more } });
    const PAIR = '/api/v1/gateway/pair';
    // nonsense, and one address that goes on and on
    for (let i = 0; i < most + 10; i++) { assert.equal((await post('port', '/gibt-es-nicht', '93.184.216.1')).status === 429, false); await post('port', PAIR, '93.184.216.2'); }
    assert.equal((await post('port', PAIR, '93.184.216.2')).status, 429, 'its own budget');
    assert.notEqual((await post('port', PAIR, '93.184.216.3')).status, 429);
    let last;
    let n = 0;
    for (; n <= most; n++) { last = (await post('port', PAIR, `93.184.217.${n}`)).status; if (last === 429) break; }
    assert.equal(last, 429);
    assert.ok(n > most / 2, String(n));
    // only guessing is held up, and only there
    assert.notEqual((await post('port', '/api/v1/client/mcp/token', '93.184.216.4', { authorization: `Bearer ${token}` })).status, 429);
    assert.notEqual((await ask('port', '/health')).status, 429);
    assert.notEqual((await post(SOCK, PAIR, '93.184.216.5')).status, 429);
  });

  it('WebSockets work on both ways', async () => {
    const wss = new WebSocket.Server({ noServer: true });
    const seen = [];
    const mine = (req, sock, head) => { if (req.url !== '/probe') return; seen.push([req.socket.gcDoor, req.headers['x-gc-sender'] || null, doors.sender(req), doors.claimed(req)]); wss.handleUpgrade(req, sock, head, (ws) => ws.send('da')); };
    full.on('upgrade', mine);
    try {
      for (const url of [`ws+unix://${SOCK}:/probe`, `ws://127.0.0.1:${port()}/probe`]) {
        const ws = new WebSocket(url, { headers: { 'x-gc-sender': '10.8.0.5', 'x-forwarded-for': '10.8.0.5' } });
        assert.equal(String(await new Promise((ok, no) => { ws.on('message', ok); ws.on('error', no); })), 'da');
        ws.terminate();
      }
      assert.deepEqual(seen, [['caddy', '10.8.0.5', '10.8.0.5', '10.8.0.5'], ['port', null, null, '10.8.0.5']]);
    } finally { full.off('upgrade', mine); }
  });

  it('taken by another program: GateControl runs all the same', async () => {
    const other = require('node:net').createServer();
    await new Promise((ok) => other.listen(0, '127.0.0.1', ok));
    const s = path.join(RUN, 'app.sock');
    fs.renameSync(s, `${s}.off`);
    const again = await new Promise((ok) => { const x = doors.listen(express().use((q, r) => r.send('da')), { host: '127.0.0.1', port: other.address().port }, () => ok(x)); });
    assert.equal((await ask(s, '/')).text, 'da');
    again.close(); again.closeAllConnections(); other.close();
    fs.rmSync(s, { force: true }); // gone with the server
    fs.renameSync(`${s}.off`, s);
  });
});

describe('what the web server is told', () => {
  /** Every handler of a config, with the routes it is in. */
  const handlers = (x, out = []) => { if (Array.isArray(x)) x.forEach((y) => handlers(y, out)); else if (x && typeof x === 'object') { if (x.handler) out.push(x); Object.values(x).forEach((y) => handlers(y, out)); } return out; };
  const REMOTE = ['{http.request.remote.host}'];

  it('every way to the app is the socket and names who is connected; only the portal names the device', () => {
    const add = (domain, extra = {}) => { const c = { domain, target_ip: '127.0.0.1', target_port: 8080, enabled: 1, https_enabled: 1, route_type: 'http', target_kind: 'peer', ...extra }; return db.prepare(`INSERT INTO routes (${Object.keys(c).join(', ')}) VALUES (${Object.keys(c).map(() => '?').join(', ')})`).run(...Object.values(c)).lastInsertRowid; };
    add('app.example.com');
    add('own.example.com', { target_port: require('../config/default').app.port });
    const login = add('login.example.com');
    db.prepare("INSERT INTO route_auth (route_id, auth_type) VALUES (?, 'local')").run(login);
    const c = require('../src/services/caddyConfig').buildCaddyConfig();
    const text = JSON.stringify(c);
    assert.ok(!/127\.0\.0\.1:(?:2019|3000)/.test(text));
    assert.equal(c.admin.listen, `unix/${RUN}/caddy.sock|0600`);
    const toApp = handlers(c).filter((h) => h.handler === 'reverse_proxy' && JSON.stringify(h.upstreams).includes('app.sock'));
    assert.ok(toApp.length >= 6, String(toApp.length)); // management, portal, its own address, sign-in page, check before a route, probe
    for (const h of toApp) {
      const { set, delete: gone = [] } = h.headers.request;
      assert.deepEqual([set['X-GC-Sender'], set['X-Forwarded-Host']], [REMOTE, ['{http.request.hostport}']]);
      assert.deepEqual(Object.keys(set).filter((k) => gone.some((g) => g.toLowerCase() === k.toLowerCase())), [], 'Caddy deletes after it has set');
      assert.ok(set['X-GC-Portal-Peer-IP'] || gone.includes('X-GC-Portal-Peer-IP'));
    }
    const names = toApp.filter((h) => h.headers.request.set['X-GC-Portal-Peer-IP']);
    assert.ok(names.length >= 1);
    for (const r of c.apps.http.servers.srv0.routes) {
      const portal = handlers(r).some((h) => h.headers && h.headers.request && h.headers.request.set && h.headers.request.set['X-GC-Portal-Peer-IP']);
      if (portal) assert.ok(r.match.every((m) => m.host.every((h) => require('../src/services/portalConfig').isPortalHost(h))), JSON.stringify(r.match));
    }
  });

  it('its administration: the socket, whatever an old .env says', () => {
    const { adminAt, adminListen } = require('../src/services/caddyAdminClient');
    for (const url of ['http://127.0.0.1:2019', 'http://localhost:2019/', 'http://127.0.0.1:2020', 'http://caddy:2019']) assert.deepEqual(adminAt(url), { socketPath: path.join(RUN, 'caddy.sock') });
    assert.deepEqual(adminAt('http://127.0.0.1:2019', null), { host: '127.0.0.1', port: 2019, protocol: 'http:' });
    assert.equal(adminListen({ host: 'x' }), '127.0.0.1:2019');
  });
});
