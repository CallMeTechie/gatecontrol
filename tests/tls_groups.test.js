'use strict';
// TLS key exchange per client type (services/tlsGroups.js,
// caddy-plugins/mirror/tlsgroup.go, docs/feature-tls-guard.md
// "TLS-Schlüsselaustausch"): classification, bounded counters without
// addresses, the Express middleware, the Caddy handler in front of the
// management/portal proxy only, and key_exchange in GET /tls/status.
const crypto = require('crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, teardown } = require('./helpers/setup');

const GC_HOST = 'gc.example.com';
const ROUTE_HOST = 'app.example.com';

let tlsGroups;
before(async () => {
  await setup();
  process.env.GC_BASE_URL = `https://${GC_HOST}`;
  delete require.cache[require.resolve('../config/default')];
  delete require.cache[require.resolve('../src/services/caddyConfig')];
  tlsGroups = require('../src/services/tlsGroups');
});
after(async () => {
  if (tlsGroups) tlsGroups._resetForTest();
  await teardown();
});

const req = (p, headers = {}) => ({ path: p, headers });

describe('tlsGroups: client type', () => {
  it('gateway API by path, the apps by their headers, the rest is a browser', () => {
    assert.equal(tlsGroups.clientType(req('/api/v1/gateway/heartbeat', { 'x-client-platform': 'android' })), 'gateway');
    assert.equal(tlsGroups.clientType(req('/api/v1/client/ping', { 'x-client-platform': 'android' })), 'android');
    assert.equal(tlsGroups.clientType(req('/api/v1/client/ping', { 'x-client-platform': 'android-tv' })), 'android-tv');
    assert.equal(tlsGroups.clientType(req('/api/v1/client/ping', { 'x-client-type': 'gatecontrol-android-tv' })), 'android-tv');
    assert.equal(tlsGroups.clientType(req('/api/v1/client/ping', { 'x-client-platform': 'Windows' })), 'windows');
    assert.equal(tlsGroups.clientType(req('/api/v1/client/ping', { 'x-client-platform': 'win32' })), 'windows');
    assert.equal(tlsGroups.clientType(req('/api/v1/client/ping', { 'x-client-platform': 'linux' })), 'linux');
    assert.equal(tlsGroups.clientType(req('/api/v1/client/ping', { 'x-client-platform': 'darwin' })), 'macos');
    assert.equal(tlsGroups.clientType(req('/api/v1/client/ping', { 'x-client-type': 'android' })), 'android');
    assert.equal(tlsGroups.clientType(req('/api/v1/client/ping', { 'x-client-type': 'pro', 'x-client-platform': 'beos' })), 'other');
    assert.equal(tlsGroups.clientType(req('/dashboard', {})), 'browser');
  });

  it('a group outside the known list counts as "other"; an empty one not at all', () => {
    assert.equal(tlsGroups.normGroup('X25519MLKEM768'), 'X25519MLKEM768');
    assert.equal(tlsGroups.normGroup('X25519'), 'X25519');
    assert.equal(tlsGroups.normGroup('CurveID(4588)'), 'other');
    assert.equal(tlsGroups.normGroup('<script>'), 'other');
    assert.equal(tlsGroups.normGroup(''), null);
    assert.equal(tlsGroups.normGroup(undefined), null);
  });
});

describe('tlsGroups: counters', () => {
  beforeEach(() => tlsGroups._resetForTest({ engine: true }));

  it('summary groups per client type, most frequent group first, pq share', () => {
    for (let i = 0; i < 12; i++) tlsGroups.record('android', 'X25519MLKEM768');
    for (let i = 0; i < 3; i++) tlsGroups.record('android', 'X25519');
    tlsGroups.record('browser', 'X25519MLKEM768');
    tlsGroups.record('gateway', 'CurveP256');
    const s = tlsGroups.summary();
    assert.equal(s.available, true);
    assert.equal(s.total, 17);
    assert.deepEqual(s.clients.map((c) => c.client), ['android', 'gateway', 'browser']);
    const android = s.clients[0];
    assert.equal(android.total, 15);
    assert.equal(android.pq, 12);
    assert.deepEqual(android.groups, [
      { group: 'X25519MLKEM768', count: 12, pq: true },
      { group: 'X25519', count: 3, pq: false },
    ]);
  });

  it('the key space is bounded: unknown client types and groups collapse to "other"', () => {
    for (let i = 0; i < 500; i++) tlsGroups.record('client-' + i, 'Group' + i);
    const s = tlsGroups.summary();
    assert.deepEqual(s.clients.map((c) => c.client), ['other']);
    assert.deepEqual(s.clients[0].groups, [{ group: 'other', count: 500, pq: false }]);
  });

  it('the summary carries no address, host or peer field', () => {
    tlsGroups.record('android', 'X25519MLKEM768');
    const json = JSON.stringify(tlsGroups.summary());
    assert.doesNotMatch(json, /"(ip|ips|address|host|peer|peer_id|name|user)"/);
  });

  it('middleware counts the header, skips route-auth and requests without it, never blocks', () => {
    let calls = 0;
    const next = () => { calls++; };
    tlsGroups.middleware(req('/api/v1/client/ping', { 'x-gc-tls-group': 'X25519MLKEM768', 'x-client-platform': 'android' }), {}, next);
    tlsGroups.middleware(req('/api/v1/gateway/heartbeat', { 'x-gc-tls-group': 'X25519' }), {}, next);
    tlsGroups.middleware(req('/route-auth/login', { 'x-gc-tls-group': 'X25519' }), {}, next);
    tlsGroups.middleware(req('/dashboard', {}), {}, next);
    tlsGroups.middleware({}, {}, next);
    assert.equal(calls, 5);
    const s = tlsGroups.summary();
    assert.equal(s.total, 2);
    assert.deepEqual(s.clients.map((c) => [c.client, c.groups[0].group]), [['android', 'X25519MLKEM768'], ['gateway', 'X25519']]);
  });
});

describe('tlsGroups: Caddy config', () => {
  const handlersOf = (node, out = []) => {
    if (Array.isArray(node)) node.forEach((n) => handlersOf(n, out));
    else if (node && typeof node === 'object') {
      if (Array.isArray(node.handle)) out.push({ match: node.match, handlers: node.handle.map((h) => h.handler) });
      Object.values(node).forEach((v) => handlersOf(v, out));
    }
    return out;
  };
  // Route objects whose host matcher names `host` exactly (array element equality, no substring test).
  const routesForHost = (node, host, out = []) => {
    if (Array.isArray(node)) node.forEach((n) => routesForHost(n, host, out));
    else if (node && typeof node === 'object') {
      const hosts = (Array.isArray(node.match) ? node.match : []).flatMap((m) => (m && Array.isArray(m.host) ? m.host : []));
      if (hosts.some((h) => h === host)) out.push(node);
      Object.values(node).forEach((v) => routesForHost(v, host, out));
    }
    return out;
  };
  const usesTlsGroup = (route) => handlersOf([route]).some((r) => r.handlers.includes('gc_tls_group'));

  it('with the module: gc_tls_group directly in front of the management proxy, not on route hosts', async () => {
    tlsGroups._resetForTest({ engine: true });
    require('../src/db/connection').getDb()
      .prepare("INSERT INTO routes (description, domain, target_ip, target_port, enabled, route_type) VALUES ('r',?,'10.0.0.2','80',1,'http')")
      .run(ROUTE_HOST);
    const cfg = await require('../src/services/caddyConfig').buildCaddyConfig();
    const all = handlersOf(cfg);
    const withGroup = all.filter((r) => r.handlers.includes('gc_tls_group'));
    assert.ok(withGroup.length >= 1, 'handler present');
    for (const r of withGroup) {
      const i = r.handlers.indexOf('gc_tls_group');
      assert.equal(r.handlers[i + 1], 'reverse_proxy', 'directly in front of the reverse_proxy');
    }
    // the management host's route carries it …
    const mgmt = routesForHost(cfg, GC_HOST);
    assert.ok(mgmt.length >= 1, 'management host found');
    assert.ok(mgmt.some(usesTlsGroup), 'on the management host');
    // … the user route's handler chain (subroutes included) does not
    const routeChains = routesForHost(cfg, ROUTE_HOST);
    assert.ok(routeChains.length >= 1, 'route host found');
    assert.ok(!routeChains.some(usesTlsGroup), 'not on route hosts');
  });

  it('without the module the config has no gc_tls_group (unchanged)', async () => {
    tlsGroups._resetForTest({ engine: false });
    const cfg = await require('../src/services/caddyConfig').buildCaddyConfig();
    assert.ok(!JSON.stringify(cfg).includes('gc_tls_group'));
    assert.equal(tlsGroups.summary().available, false);
  });
});

describe('tlsGroups: plugin and UI wiring', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

  it('the Go handler sets the header the service reads', () => {
    const go = read('caddy-plugins/mirror/tlsgroup.go');
    assert.match(go, /ID:\s+"http\.handlers\.gc_tls_group"/);
    assert.match(go, /TLSGroupHeader = "X-Gc-Tls-Group"/);
    assert.equal(tlsGroups.HEADER, 'x-gc-tls-group');
    assert.equal(tlsGroups.MODULE, 'http.handlers.gc_tls_group');
  });

  it('certificates.js renders one line from key_exchange', () => {
    const js = read('public/js/certificates.js');
    assert.match(js, /res\.key_exchange/);
    assert.match(js, /\$\('tg-kex'\)/);
    assert.match(read('templates/aurora/pages/certificates.njk'), /id="tg-kex"[^>]*hidden/);
  });
});
