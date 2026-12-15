'use strict';

// CON10ER integration (docs/feature-con10er-integration.md): the API under
// /api/v1/integrations/con10er, ownership of managed routes in GateControl's
// own route API, container gateways (pairing, heartbeat, certificate) and
// the Caddy config of the three transports.

const crypto = require('node:crypto');
const fs = require('node:fs');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
process.env.GC_SECRET = process.env.GC_SECRET || crypto.randomBytes(32).toString('hex');

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const supertest = require('supertest');
const { setup, teardown, getAgent, getCsrf } = require('./helpers/setup');

const INST_A = '11111111-2222-4333-8444-555555555555';
const INST_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const BASE = '/api/v1/integrations/con10er';

let agent, csrf, http, db, tokens;
let tokA, tokB, tokFull, tokRoutes, tokUnbound;
let syncCount = 0;
let failNextSync = false;

function bearer(tok) { return { Authorization: 'Bearer ' + tok }; }
function call(method, tok, path, inst, body) {
  let r = http[method](BASE + path).set(bearer(tok));
  if (inst) r = r.set('X-Con10er-Installation', inst);
  return body !== undefined ? r.send(body) : r;
}

function makeToken(name, scopes) {
  return tokens.create({ name, scopes }, '127.0.0.1').rawToken;
}

function spec(ref, domain, gatewayId, extra = {}) {
  return {
    external_ref: ref, domain, type: 'http', gateway_id: gatewayId, enabled: true,
    http: {
      target: { host: 'shop-prod-web-1', port: 8080 }, paths: [],
      backend_https: false, https_redirect: true, hsts: false, max_body_mb: 0, route_login: false, ip_allow: [],
      ...(extra.http || {}),
    },
    l4: null,
    ...(extra.top || {}),
  };
}
function l4spec(ref, port, gatewayId, protocol = 'tcp') {
  return { external_ref: ref, domain: null, type: 'l4', gateway_id: gatewayId, enabled: true, http: null,
    l4: { protocol, listen_port: port, target: { host: 'git-ssh-1', port: 22 } } };
}

before(async () => {
  await setup();
  agent = getAgent();
  csrf = getCsrf();
  http = supertest(agent.app);
  db = require('../src/db/connection').getDb();
  tokens = require('../src/services/tokens');
  require('../src/services/license')._overrideForTest({
    gateway_peers: -1, gateway_http_targets: -1, gateway_tcp_routing: true, api_tokens: true, route_auth: true, ip_access_control: true,
  });
  require('../src/services/tlsGuard')._setEnabledForTest(false);
  const caddy = require('../src/services/caddyConfig');
  const orig = caddy.syncToCaddy;
  caddy.syncToCaddy = async () => {
    syncCount++;
    if (failNextSync) { failNextSync = false; throw new Error('sync boom'); }
    return orig();
  };
  tokA = makeToken('con10er-a', ['integration']);
  tokB = makeToken('con10er-b', ['integration']);
  tokUnbound = makeToken('con10er-unbound', ['integration']);
  tokFull = makeToken('full', ['full-access']);
  tokRoutes = makeToken('routes-only', ['routes']);
});

after(teardown);

describe('authentication, scope and binding', () => {
  test('no token → 401 unauthorized in the contract format', async () => {
    const r = await http.get(BASE + '/info');
    assert.equal(r.status, 401);
    assert.deepEqual(r.body, { ok: false, error: { code: 'unauthorized', message: 'API token missing' } });
  });

  test('a token without the scope integration → 403 forbidden_scope', async () => {
    const r = await call('get', tokRoutes, '/info');
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'forbidden_scope');
  });

  test('the integration scope reaches nothing else of the API', async () => {
    for (const p of ['/api/v1/routes', '/api/v1/peers', '/api/v1/gateways', '/api/v1/tls/status']) {
      const r = await http.get(p).set(bearer(tokA));
      assert.equal(r.status, 403, p);
    }
    assert.equal(tokens.checkScope(['integration'], '/api/v1/integrations/con10er/routes', 'PUT'), true);
    assert.equal(tokens.checkScope(['routes'], '/api/v1/integrations/con10er/routes', 'PUT'), false);
  });

  test('register binds the token; same id again is fine, another id is installation_mismatch', async () => {
    const r1 = await call('post', tokA, '/register', null, { installation_id: INST_A, name: 'con10er.example.de', con10er_version: '0.3.0' });
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.deepEqual(r1.body, { ok: true, installation_id: INST_A });
    const r2 = await call('post', tokA, '/register', null, { installation_id: INST_A });
    assert.equal(r2.status, 200);
    const r3 = await call('post', tokA, '/register', null, { installation_id: INST_B });
    assert.equal(r3.status, 403);
    assert.equal(r3.body.error.code, 'installation_mismatch');
    const bad = await call('post', tokB, '/register', null, { installation_id: 'nope' });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body.error, { code: 'invalid', message: 'installation_id must be a UUID', field: 'installation_id' });
    assert.equal((await call('post', tokB, '/register', null, { installation_id: INST_B })).status, 200);
    assert.equal(db.prepare('SELECT installation_id FROM api_tokens WHERE installation_id = ?').all(INST_A).length, 1);
    assert.equal(db.prepare('SELECT name FROM con10er_installations WHERE installation_id = ?').get(INST_A).name, 'con10er.example.de');
  });

  test('the header must name the bound installation; an unregistered token gets nothing', async () => {
    assert.equal((await call('get', tokA, '/gateways', INST_A)).status, 200);
    const wrong = await call('get', tokA, '/gateways', INST_B);
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.error.code, 'installation_mismatch');
    const none = await call('get', tokA, '/gateways');
    assert.equal(none.body.error.code, 'installation_mismatch');
    const unbound = await call('get', tokUnbound, '/gateways', INST_A);
    assert.equal(unbound.status, 403);
    assert.equal(unbound.body.error.code, 'installation_mismatch');
    // full-access: no binding, any installation (tests)
    assert.equal((await call('get', tokFull, '/gateways', INST_B)).status, 200);
  });

  test('GET /info carries the contract fields', async () => {
    require('../src/services/domains')._setServerIpsForTest({ v4: '203.0.113.5', v6: '2001:db8:5::5' });
    const r = await call('get', tokA, '/info');
    assert.equal(r.status, 200);
    const b = r.body;
    for (const k of ['gatecontrol_version', 'api_level', 'api_level_min', 'server_url', 'public_ipv4', 'public_ipv6',
      'wireguard_port', 'installation_id', 'license', 'capabilities', 'acme', 'ui_url']) assert.ok(k in b, k);
    assert.equal(b.api_level, 1);
    assert.equal(b.api_level_min, 1);
    assert.equal(b.installation_id, INST_A);
    assert.equal(b.public_ipv4, '203.0.113.5');
    assert.deepEqual(b.capabilities, ['transport-tunnel', 'transport-direct', 'transport-local', 'path-routes', 'con10er-v0.2']);
    // contract §10.1: the calling token
    assert.equal(b.token.scope, 'integration');
    assert.equal(b.token.created_by, 'admin');
    assert.match(b.token.created_at, /^\d{4}-\d\d-\d\dT/);
    assert.ok(b.token.last_used_at === null || /T/.test(b.token.last_used_at));
    assert.deepEqual(Object.keys(b.license.http_routes).sort(), ['limit', 'used']);
    assert.equal(b.license.gateway_peers.limit, -1);
  });
});

let gwTunnel, gwDirect, gwLocal, gwOther;

describe('gateways', () => {
  test('POST creates a container gateway with a pairing code; the same external_ref again → 200 + new code', async () => {
    const r = await call('post', tokA, '/gateways', INST_A, { external_ref: 'env-1', name: 'srv-home', transport: 'tunnel' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.match(r.body.pairing.code, /^[A-F0-9]{4}(-[A-F0-9]{4}){3}$/);
    assert.ok(Date.parse(r.body.pairing.expires_at) > Date.now());
    const g = r.body.gateway;
    for (const k of ['id', 'external_ref', 'name', 'transport', 'endpoint', 'paired', 'alive', 'last_seen', 'version',
      'capabilities', 'networks', 'local_address', 'tunnel_ip', 'route_count', 'config_hash']) assert.ok(k in g, k);
    assert.equal(g.transport, 'tunnel');
    assert.match(g.tunnel_ip, /^10\.8\.0\.\d+$/);
    assert.equal(g.paired, false);
    gwTunnel = g.id;
    const again = await call('post', tokA, '/gateways', INST_A, { external_ref: 'env-1', name: 'srv-home', transport: 'tunnel' });
    assert.equal(again.status, 200);
    assert.equal(again.body.gateway.id, gwTunnel);
    assert.notEqual(again.body.pairing.code, r.body.pairing.code);
    const meta = db.prepare('SELECT kind, managed_by, external_ref, transport FROM gateway_meta WHERE peer_id = ?').get(gwTunnel);
    assert.deepEqual({ ...meta }, { kind: 'container', managed_by: INST_A, external_ref: 'env-1', transport: 'tunnel' });
    assert.equal(db.prepare('SELECT platform FROM gateway_meta WHERE peer_id = ?').get(gwTunnel).platform, 'con10er');
  });

  test('direct needs an endpoint; direct and local gateways are no WireGuard peers', async () => {
    const miss = await call('post', tokA, '/gateways', INST_A, { external_ref: 'env-2', name: 'srv-vps', transport: 'direct' });
    assert.equal(miss.status, 400);
    assert.equal(miss.body.error.field, 'endpoint');
    const d = await call('post', tokA, '/gateways', INST_A, { external_ref: 'env-2', name: 'srv-vps', transport: 'direct', endpoint: { host: '198.51.100.44', port: 8443 } });
    assert.equal(d.status, 201, JSON.stringify(d.body));
    assert.deepEqual(d.body.gateway.endpoint, { host: '198.51.100.44', port: 8443 });
    assert.equal(d.body.gateway.tunnel_ip, null);
    gwDirect = d.body.gateway.id;
    const l = await call('post', tokA, '/gateways', INST_A, { external_ref: 'env-3', name: 'srv-local', transport: 'local' });
    assert.equal(l.status, 201);
    gwLocal = l.body.gateway.id;
    const o = await call('post', tokB, '/gateways', INST_B, { external_ref: 'env-1', name: 'srv-home', transport: 'tunnel' });
    assert.equal(o.status, 201);
    gwOther = o.body.gateway.id;
    assert.notEqual(o.body.gateway.name, 'srv-home', 'peer names stay unique');
    const peersSvc = require('../src/services/peers');
    // the WireGuard config holds the tunnel gateways only
    const conf = require('../config/default').wireguard.configPath;
    fs.mkdirSync(require('node:path').dirname(conf), { recursive: true });
    fs.writeFileSync(conf, '[Interface]\nPrivateKey = x\n');
    await peersSvc.rewriteWgConfig();
    const text = fs.readFileSync(conf, 'utf8');
    const keyOf = (id) => db.prepare('SELECT public_key FROM peers WHERE id = ?').get(id).public_key;
    assert.ok(text.includes(keyOf(gwTunnel)));
    assert.ok(!text.includes(keyOf(gwDirect)));
    assert.ok(!text.includes(keyOf(gwLocal)));
  });

  test('another installation sees, changes and deletes none of them', async () => {
    const list = (await call('get', tokA, '/gateways', INST_A)).body.gateways.map((g) => g.id);
    assert.deepEqual(list.sort(), [gwTunnel, gwDirect, gwLocal].sort());
    assert.equal((await call('patch', tokB, '/gateways/' + gwTunnel, INST_B, { name: 'x' })).status, 404);
    assert.equal((await call('delete', tokB, '/gateways/' + gwTunnel, INST_B)).status, 404);
    assert.equal((await call('patch', tokA, '/gateways/' + gwOther, INST_A, { name: 'x' })).status, 404);
  });

  test('pairing with profile container: the gateway.env of each transport', async () => {
    const codeOf = async (id) => (await call('post', tokA, '/gateways', INST_A, {
      external_ref: db.prepare('SELECT external_ref FROM gateway_meta WHERE peer_id = ?').get(id).external_ref,
    })).body.pairing.code;
    const pair = (code) => http.post('/api/v1/gateway/pair').send({ code, profile: 'container' });
    const direct = await pair(await codeOf(gwDirect));
    assert.equal(direct.status, 200, JSON.stringify(direct.body));
    const env = direct.body.envContent;
    assert.match(env, /^GC_PROFILE=container$/m);
    assert.match(env, /^GC_TRANSPORT=direct$/m);
    assert.match(env, /^GC_DIRECT_PORT=8443$/m);
    assert.match(env, /^GC_GATEWAY_NAME=srv-vps$/m);
    assert.match(env, /^GC_API_TOKEN=gc_gw_[0-9a-f]+$/m);
    assert.doesNotMatch(env, /WG_PRIVATE_KEY|GC_TUNNEL_IP/);
    const local = (await pair(await codeOf(gwLocal))).body.envContent;
    assert.match(local, /^GC_TRANSPORT=local$/m);
    assert.doesNotMatch(local, /WG_|GC_DIRECT_PORT/);
    const tunnel = (await pair(await codeOf(gwTunnel))).body.envContent;
    assert.match(tunnel, /^GC_TRANSPORT=tunnel$/m);
    assert.match(tunnel, /^WG_PRIVATE_KEY=.+$/m);
    assert.match(tunnel, /^GC_TUNNEL_IP=10\.8\.0\.\d+$/m);
    // a home gateway's code with profile container: refused, the code stays valid
    const home = await require('../src/services/gateways').createGateway({ name: 'home-gw' });
    const { code } = require('../src/services/gateways').createPairingCode(home.peer.id);
    const mismatch = await pair(code);
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.body.error, 'profile_mismatch');
    const ok = await http.post('/api/v1/gateway/pair').send({ code });
    assert.equal(ok.status, 200);
    assert.doesNotMatch(ok.body.envContent, /GC_PROFILE/);
  });
});

describe('gatewayEndpoint', () => {
  const { endpointOf, dialOf, isUsableLocalAddress } = require('../src/services/gatewayEndpoint');
  const row = { allowed_ips: '10.8.0.7/32', proxy_port: 8080, api_port: 9876, endpoint_host: '198.51.100.44', endpoint_port: 8443, local_address: '172.20.0.5' };
  test('tunnel: tunnel IP with proxy, API and listen port, plain', () => {
    assert.deepEqual(endpointOf({ ...row, transport: 'tunnel' }, 'http'), { transport: 'tunnel', scheme: 'http', host: '10.8.0.7', port: 8080, tls: null });
    assert.equal(endpointOf({ ...row, transport: null }, 'api').port, 9876);
    assert.equal(endpointOf({ ...row, transport: 'tunnel' }, 'l4', { listenPort: 2222 }).port, 2222);
  });
  test('direct: one port, mTLS, SNI per service', () => {
    const d = (p, o) => endpointOf({ ...row, transport: 'direct' }, p, o);
    assert.deepEqual(d('http'), { transport: 'direct', scheme: 'https', host: '198.51.100.44', port: 8443, tls: { server_name: 'http.gw.internal' } });
    assert.equal(d('api').tls.server_name, 'api.gw.internal');
    assert.equal(d('api').port, 8443);
    assert.deepEqual(d('l4', { routeId: 42, listenPort: 2222 }).tls, { server_name: 'l4-42.gw.internal' });
    assert.equal(d('l4', { routeId: 42, listenPort: 2222 }).port, 8443);
    assert.equal(endpointOf({ ...row, transport: 'direct', endpoint_host: null }, 'http'), null);
  });
  test('local: the reported private address, plain; nothing without one or with a public one', () => {
    assert.deepEqual(endpointOf({ ...row, transport: 'local' }, 'http'), { transport: 'local', scheme: 'http', host: '172.20.0.5', port: 8080, tls: null });
    assert.equal(endpointOf({ ...row, transport: 'local', local_address: null }, 'http'), null);
    assert.equal(endpointOf({ ...row, transport: 'local', local_address: '8.8.8.8' }, 'http'), null);
    assert.equal(isUsableLocalAddress('127.0.0.1'), false);
    assert.equal(isUsableLocalAddress('169.254.169.254'), false);
    assert.equal(isUsableLocalAddress('fd00::5'), true);
    assert.equal(dialOf({ host: 'fd00::5', port: 80 }), '[fd00::5]:80');
  });
});

describe('container heartbeat, certificate, self-update', () => {
  async function gwToken(peerId) {
    const r = require('../src/services/gateways').rotateGatewayTokens(peerId);
    return r.apiToken;
  }
  test('the heartbeat stores local_address (private only); a change syncs Caddy for a local gateway', async () => {
    const t = await gwToken(gwLocal);
    const hb = (body) => http.post('/api/v1/gateway/heartbeat').set('Authorization', 'Bearer ' + t).send(body);
    let r = await hb({ uptime_s: 1, profile: 'container', transport: 'local', local_address: '8.8.8.8', networks: ['shop_default', 'con10er-gc'], capabilities: ['profile-container', 'docker-dns'] });
    assert.equal(r.status, 200);
    assert.equal(db.prepare('SELECT local_address FROM gateway_meta WHERE peer_id = ?').get(gwLocal).local_address, null);
    r = await hb({ uptime_s: 2, profile: 'container', transport: 'local', local_address: '172.20.0.5', networks: ['shop_default', 'con10er-gc'], capabilities: ['profile-container', 'docker-dns', 'transport-local'], telemetry: { gateway_version: '1.60.0' } });
    assert.equal(r.status, 200);
    assert.equal(db.prepare('SELECT local_address FROM gateway_meta WHERE peer_id = ?').get(gwLocal).local_address, '172.20.0.5');
    const g = (await call('get', tokA, '/gateways', INST_A)).body.gateways.find((x) => x.id === gwLocal);
    assert.equal(g.local_address, '172.20.0.5');
    assert.deepEqual(g.networks, ['shop_default', 'con10er-gc']);
    assert.ok(g.capabilities.includes('transport-local'));
    assert.equal(g.version, '1.60.0');
    assert.equal(g.alive, true);
    assert.equal(g.paired, true);
  });

  test('POST /gateway/cert signs a CSR for a direct gateway only', async () => {
    const tmp = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'gc-csr-'));
    const keyFile = require('node:path').join(tmp, 'k.pem');
    execFileSync('openssl', ['ecparam', '-genkey', '-name', 'prime256v1', '-noout', '-out', keyFile]);
    const csr = execFileSync('openssl', ['req', '-new', '-key', keyFile, '-subj', '/CN=whatever']).toString();
    const t = await gwToken(gwDirect);
    const r = await http.post('/api/v1/gateway/cert').set('Authorization', 'Bearer ' + t).send({ csr });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const cert = new crypto.X509Certificate(r.body.cert);
    assert.match(cert.subject, /CN=gw-\d+/);
    assert.match(cert.subjectAltName, /DNS:\*\.gw\.internal/);
    assert.ok(cert.verify(new crypto.X509Certificate(r.body.ca).publicKey));
    assert.ok(Date.parse(r.body.not_after) > Date.now() + 80 * 86400000);
    assert.equal((await http.post('/api/v1/gateway/cert').set('Authorization', 'Bearer ' + t).send({ csr: 'nope' })).status, 400);
    const tt = await gwToken(gwTunnel);
    assert.equal((await http.post('/api/v1/gateway/cert').set('Authorization', 'Bearer ' + tt).send({ csr })).status, 409);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('rekey (WireGuard keys) only with the transport tunnel', async () => {
    await assert.rejects(require('../src/services/gateways').startRekey(gwDirect, { mode: 'pairing' }), (e) => e.code === 'not_tunnel');
  });

  test('a container gateway gets no self-update: "managed"', async () => {
    const r = await agent.post('/api/v1/gateways/' + gwTunnel + '/update').set('X-CSRF-Token', csrf).send({});
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'managed');
    assert.deepEqual(await require('../src/services/gateways').notifySelfUpdate(gwTunnel, {}), { ok: false, skipped: 'managed' });
  });
});

describe('PUT /routes — declarative', () => {
  let manualId;
  test('creates routes in one Caddy sync; the second identical PUT reports every route unchanged', async () => {
    const body = { routes: [
      spec('r-1', 'shop.example.de', gwTunnel, { http: { paths: [{ prefix: '/api', target: { host: 'api.shop-prod_default', port: 3000 }, strip_prefix: false }] } }),
      spec('r-2', 'blog.example.de', gwDirect, { http: { hsts: true, max_body_mb: 50 } }),
      l4spec('r-3', 2222, gwDirect),
    ] };
    const before = syncCount;
    const r = await call('put', tokFull, '/routes?skip_dns_check=1', INST_A, body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(syncCount - before, 1, 'one Caddy sync');
    assert.deepEqual(r.body.results.map((x) => x.status), ['applied', 'applied', 'applied'], JSON.stringify(r.body.results));
    for (const x of r.body.results) {
      assert.ok(Number.isInteger(x.id));
      assert.equal(x.error, null);
      assert.match(x.ui_url, /\/routes\/\d+$/);
      assert.ok(['pending', 'valid', 'error', 'paused', 'none'].includes(x.tls.status));
    }
    assert.match(r.body.config_hash, /^sha256:[0-9a-f]{64}$/);
    const row = db.prepare("SELECT * FROM routes WHERE external_ref = 'r-1'").get();
    assert.equal(row.managed_by, INST_A);
    assert.equal(row.target_kind, 'gateway');
    assert.equal(row.external_enabled, 1);
    assert.equal(row.bundle_id, null, 'no host, no zone');
    assert.deepEqual(JSON.parse(row.paths), [{ prefix: '/api', target_host: 'api.shop-prod_default', target_port: 3000, strip_prefix: false }]);
    const r2row = db.prepare("SELECT * FROM routes WHERE external_ref = 'r-2'").get();
    assert.equal(r2row.hsts_enabled, 1);
    assert.equal(r2row.max_body_mb, 50);

    const again = await call('put', tokFull, '/routes?skip_dns_check=1', INST_A, body);
    assert.deepEqual(again.body.results.map((x) => x.status), ['unchanged', 'unchanged', 'unchanged']);
    assert.equal(syncCount - before, 1, 'no sync for an unchanged set');
    assert.equal(again.body.config_hash, r.body.config_hash);

    const list = (await call('get', tokA, '/routes', INST_A)).body.routes;
    assert.equal(list.length, 3);
    const one = list.find((x) => x.external_ref === 'r-1');
    assert.deepEqual(one.http.paths, body.routes[0].http.paths);
    assert.deepEqual(Object.keys(one.protection).sort(), ['bot_blocker', 'ip_filter', 'rate_limit', 'route_auth', 'waf']);
    assert.equal((await call('get', tokB, '/routes', INST_B)).body.routes.length, 0);
  });

  test('skip_dns_check needs full-access', async () => {
    const r = await call('put', tokA, '/routes?skip_dns_check=1', INST_A, { routes: [] });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'forbidden_scope');
  });

  test('conflicts leave the route out, the others are applied all the same', async () => {
    const routesSvc = require('../src/services/routes');
    const manual = await routesSvc.create({ domain: 'manual.example.de', target_ip: '10.8.0.50', target_port: 80, https_enabled: true });
    manualId = manual.id;
    await routesSvc.create({ domain: 'tcp.example.de', route_type: 'l4', l4_protocol: 'tcp', l4_listen_port: '3333', l4_tls_mode: 'none', target_ip: '10.8.0.50', target_port: 22 });
    // INST_B owns other.example.de
    const rb = await call('put', tokFull, '/routes?skip_dns_check=1', INST_B, { routes: [spec('b-1', 'other.example.de', gwOther)] });
    assert.equal(rb.body.results[0].status, 'applied', JSON.stringify(rb.body));

    const cur = (await call('get', tokA, '/routes', INST_A)).body.routes.map(({ id, tls, ui_url, protection, ...s }) => s);
    const r = await call('put', tokFull, '/routes?skip_dns_check=1', INST_A, { routes: [
      ...cur,
      spec('r-4', 'manual.example.de', gwTunnel),
      spec('r-5', 'other.example.de', gwTunnel),
      l4spec('r-6', 3333, gwTunnel),
      spec('r-7', 'new.example.de', gwTunnel),
      spec('r-8', 'new.example.de', gwTunnel),
      l4spec('r-9', 2222, gwTunnel),
      spec('r-10', 'x.example.de', gwOther),
    ] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const st = Object.fromEntries(r.body.results.map((x) => [x.external_ref, x]));
    assert.equal(st['r-1'].status, 'unchanged');
    assert.equal(st['r-4'].status, 'conflict');
    assert.equal(st['r-4'].error.code, 'conflict_domain');
    assert.equal(st['r-5'].error.code, 'conflict_domain');
    assert.equal(st['r-6'].error.code, 'conflict_port');
    assert.equal(st['r-7'].status, 'applied');
    assert.equal(st['r-8'].error.code, 'conflict_domain');
    assert.equal(st['r-9'].error.code, 'conflict_port');
    assert.equal(st['r-10'].status, 'error');
    assert.equal(st['r-10'].error.code, 'invalid');
    assert.equal(st['r-10'].error.field, 'gateway_id');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM routes WHERE domain = 'manual.example.de'").get().n, 1);
    assert.equal(db.prepare('SELECT managed_by FROM routes WHERE id = ?').get(manualId).managed_by, null);
  });

  test('validation: paths, ports, udp only via tunnel', async () => {
    const cur = (await call('get', tokA, '/routes', INST_A)).body.routes.map(({ id, tls, ui_url, protection, ...s }) => s);
    const bad = [
      spec('v-1', 'v1.example.de', gwTunnel, { http: { paths: [{ prefix: '/a/../b', target: { host: 'x', port: 1 } }] } }),
      spec('v-2', 'v2.example.de', gwTunnel, { http: { paths: [{ prefix: '/a', target: { host: 'x', port: 1 } }, { prefix: '/a/', target: { host: 'y', port: 2 } }] } }),
      spec('v-3', 'v3.example.de', gwTunnel, { http: { paths: Array.from({ length: 33 }, (_, i) => ({ prefix: '/p' + i, target: { host: 'x', port: 1 } })) } }),
      l4spec('v-4', 443, gwTunnel),
      l4spec('v-5', 22, gwTunnel),
      l4spec('v-6', 5353, gwDirect, 'udp'),
      spec('v-7', 'v7.example.de', gwTunnel, { http: { target: { host: 'bad host', port: 80 } } }),
    ];
    const r = await call('put', tokFull, '/routes?skip_dns_check=1', INST_A, { routes: [...cur, ...bad] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const st = Object.fromEntries(r.body.results.map((x) => [x.external_ref, x]));
    assert.equal(st['v-1'].error.field, 'http.paths[0].prefix');
    assert.equal(st['v-2'].error.field, 'http.paths[1].prefix');
    assert.equal(st['v-3'].error.field, 'http.paths');
    assert.equal(st['v-4'].error.field, 'l4.listen_port');
    assert.equal(st['v-5'].error.field, 'l4.listen_port');
    assert.equal(st['v-6'].error.field, 'l4.protocol');
    assert.equal(st['v-7'].error.field, 'http.target.host');
    for (const k of Object.keys(st).filter((k) => k.startsWith('v-'))) assert.equal(st[k].status, 'error');
  });

  test('a changed spec is applied, a route no longer named is deleted; a failed sync rolls all of it back', async () => {
    const cur = (await call('get', tokA, '/routes', INST_A)).body.routes.map(({ id, tls, ui_url, protection, ...s }) => s);
    const next = cur.filter((s) => s.external_ref !== 'r-7').map((s) => (s.external_ref === 'r-1'
      ? { ...s, http: { ...s.http, target: { host: 'shop-prod-web-2', port: 8081 } } } : s));
    failNextSync = true;
    const failed = await call('put', tokFull, '/routes?skip_dns_check=1', INST_A, { routes: next });
    assert.equal(failed.status, 200);
    const fst = Object.fromEntries(failed.body.results.map((x) => [x.external_ref, x.status]));
    assert.equal(fst['r-1'], 'error');
    assert.equal(db.prepare("SELECT target_lan_host FROM routes WHERE external_ref = 'r-1'").get().target_lan_host, 'shop-prod-web-1');
    assert.ok(db.prepare("SELECT 1 FROM routes WHERE external_ref = 'r-7'").get(), 'deleted route is back');

    const ok = await call('put', tokFull, '/routes?skip_dns_check=1', INST_A, { routes: next });
    const st = Object.fromEntries(ok.body.results.map((x) => [x.external_ref, x.status]));
    assert.equal(st['r-1'], 'applied');
    assert.equal(st['r-2'], 'unchanged');
    assert.equal(db.prepare("SELECT target_lan_host, target_lan_port FROM routes WHERE external_ref = 'r-1'").get().target_lan_port, 8081);
    assert.equal(db.prepare("SELECT 1 FROM routes WHERE external_ref = 'r-7'").get(), undefined);
    // INST_B's route is untouched by INST_A's set
    assert.ok(db.prepare("SELECT 1 FROM routes WHERE external_ref = 'b-1' AND managed_by = ?").get(INST_B));
  });

  test('route_login and ip_allow are applied when CON10ER changes them, GateControl edits in between stay', async () => {
    const cur = (await call('get', tokA, '/routes', INST_A)).body.routes.map(({ id, tls, ui_url, protection, ...s }) => s);
    const next = cur.map((s) => (s.external_ref === 'r-2' ? { ...s, http: { ...s.http, route_login: true, ip_allow: ['198.51.100.0/24'] } } : s));
    await call('put', tokFull, '/routes?skip_dns_check=1', INST_A, { routes: next });
    const id = db.prepare("SELECT id FROM routes WHERE external_ref = 'r-2'").get().id;
    assert.equal(db.prepare('SELECT auth_type FROM route_auth WHERE route_id = ?').get(id).auth_type, 'password');
    const row = db.prepare('SELECT ip_filter_enabled, ip_filter_mode, ip_filter_rules FROM routes WHERE id = ?').get(id);
    assert.equal(row.ip_filter_enabled, 1);
    assert.deepEqual(JSON.parse(row.ip_filter_rules), [{ type: 'cidr', value: '198.51.100.0/24' }]);
    // an admin switches the IP filter off in GateControl; an unchanged PUT keeps that
    db.prepare('UPDATE routes SET ip_filter_enabled = 0 WHERE id = ?').run(id);
    const again = await call('put', tokFull, '/routes?skip_dns_check=1', INST_A, { routes: next });
    assert.ok(again.body.results.every((x) => x.status === 'unchanged'));
    assert.equal(db.prepare('SELECT ip_filter_enabled FROM routes WHERE id = ?').get(id).ip_filter_enabled, 0);
    const prot = (await call('get', tokA, '/routes', INST_A)).body.routes.find((x) => x.id === id).protection;
    assert.equal(prot.route_auth, 'password');
  });

  test('licence limits → license_limit with the licence key', async () => {
    const license = require('../src/services/license');
    license._overrideForTest({ gateway_tcp_routing: false });
    const cur = (await call('get', tokA, '/routes', INST_A)).body.routes.map(({ id, tls, ui_url, protection, ...s }) => s);
    const r = await call('put', tokFull, '/routes?skip_dns_check=1', INST_A, { routes: [...cur, l4spec('lic-1', 4444, gwTunnel)] });
    const x = r.body.results.find((y) => y.external_ref === 'lic-1');
    assert.equal(x.error.code, 'license_limit');
    assert.equal(x.error.field, 'gateway_tcp_routing');
    license._overrideForTest({ gateway_tcp_routing: true });
  });

  describe('ownership in GateControl', () => {
    let id;
    before(() => { id = db.prepare("SELECT id FROM routes WHERE external_ref = 'r-1'").get().id; });
    test('locked fields → 409 locked_field; unchanged values and the protection pass', async () => {
      const route = (await agent.get('/api/v1/routes/' + id)).body.route;
      const put = (body) => agent.put('/api/v1/routes/' + id).set('X-CSRF-Token', csrf).send(body);
      for (const [field, value] of [['domain', 'evil.example.de'], ['target_lan_host', 'other'], ['target_lan_port', 9999],
        ['enabled', false], ['external_enabled', false], ['route_type', 'l4'], ['target_peer_id', gwLocal]]) {
        const r = await put({ ...route, [field]: value });
        assert.equal(r.status, 409, field + ' ' + JSON.stringify(r.body));
        assert.equal(r.body.code, 'locked_field');
        assert.equal(r.body.field, field);
      }
      const ok = await put({ domain: route.domain.toUpperCase(), target_lan_host: route.target_lan_host, target_port: String(route.target_lan_port),
        enabled: 1, external_enabled: true, rate_limit_enabled: true, rate_limit_requests: 50, rate_limit_window: '1m' });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(db.prepare('SELECT rate_limit_enabled FROM routes WHERE id = ?').get(id).rate_limit_enabled, 1);
    });
    test('toggle, delete, batch, bulk and relocate refuse a managed route', async () => {
      assert.equal((await agent.put('/api/v1/routes/' + id + '/toggle').set('X-CSRF-Token', csrf).send({})).body.code, 'locked_field');
      assert.equal((await agent.delete('/api/v1/routes/' + id).set('X-CSRF-Token', csrf)).status, 409);
      const batch = await agent.post('/api/v1/routes/batch').set('X-CSRF-Token', csrf).send({ action: 'disable', ids: [id, manualId] });
      assert.equal(batch.status, 409);
      const bulk = await agent.post('/api/v1/routes/bulk').set('X-CSRF-Token', csrf).send({ ids: [id], set: { external_enabled: false } });
      assert.equal(bulk.status, 409);
      const bulkOk = await agent.post('/api/v1/routes/bulk').set('X-CSRF-Token', csrf).send({ ids: [id], set: { hsts_enabled: true } });
      assert.equal(bulkOk.status, 200, JSON.stringify(bulkOk.body));
      const reloc = await agent.post('/api/v1/routes/relocate').set('X-CSRF-Token', csrf).send({ target_peer_id: gwLocal, items: [{ id, target_lan_host: 'x', target_lan_port: 80 }] });
      assert.equal(reloc.status, 409);
      assert.equal(db.prepare('SELECT enabled FROM routes WHERE id = ?').get(id).enabled, 1);
    });
    test('hosts.assignRoute and a zone gateway leave managed routes alone; the zones page shows them as CON10ER cards', async () => {
      assert.equal(require('../src/services/hosts').assignRoute(id), null);
      const zoneId = db.prepare("INSERT INTO domains (domain, status) VALUES ('example.de', 'verified')").run().lastInsertRowid;
      await require('../src/services/domainZones').applyGateway(zoneId, { kind: 'gateway', peer_id: gwLocal });
      assert.equal(db.prepare('SELECT target_peer_id FROM routes WHERE id = ?').get(id).target_peer_id, gwTunnel);
      const zones = (await agent.get('/api/v1/zones')).body;
      const card = zones.unassigned.find((h) => h.entries.some((e) => e.id === id));
      assert.equal(card.template, 'con10er');
      assert.equal(card.managed_by, INST_A);
    });
  });
});

describe('Caddy config of the three transports', () => {
  test('tunnel plain, direct mTLS with SNI, local plain to the reported address', () => {
    const cfg = require('../src/services/caddyConfig').buildCaddyConfig();
    const routes = cfg.apps.http.servers.srv0.routes;
    const proxyOf = (domain) => {
      const found = [];
      const walk = (o) => {
        if (!o || typeof o !== 'object') return;
        // the reverse_proxy to the gateway (route login adds a forward_auth to GateControl itself)
        if (o.handler === 'reverse_proxy' && !JSON.stringify(o.upstreams || []).includes('127.0.0.1:3000')) found.push(o);
        for (const v of Object.values(o)) walk(v);
      };
      walk(routes.filter((r) => JSON.stringify(r.match || []).includes(domain)));
      return found[0];
    };
    const tunnelIp = db.prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(gwTunnel).allowed_ips.split('/')[0];
    const shop = proxyOf('shop.example.de');
    assert.deepEqual(shop.upstreams, [{ dial: tunnelIp + ':8080' }]);
    assert.equal(shop.transport, undefined);
    assert.deepEqual(shop.headers.request.set['X-Gateway-Target'], ['shop-prod-web-2:8081']);

    const blog = proxyOf('blog.example.de');
    assert.deepEqual(blog.upstreams, [{ dial: '198.51.100.44:8443' }]);
    assert.equal(blog.transport.protocol, 'http');
    assert.equal(blog.transport.tls.server_name, 'http.gw.internal');
    assert.ok(blog.transport.tls.client_certificate_file.endsWith('client.crt'));
    assert.ok(blog.transport.tls.client_certificate_key_file.endsWith('client.key'));
    assert.equal(blog.transport.tls.root_ca_pem_files.length, 1);
    assert.ok(fs.existsSync(blog.transport.tls.client_certificate_file));

    const l4 = Object.values(cfg.apps.layer4.servers).find((s) => s.listen.includes('tcp/:2222'));
    const up = l4.routes[l4.routes.length - 1].handle[0].upstreams[0];
    const r3 = db.prepare("SELECT id FROM routes WHERE external_ref = 'r-3'").get().id;
    assert.deepEqual(up.dial, ['198.51.100.44:8443']);
    assert.equal(up.tls.server_name, 'l4-' + r3 + '.gw.internal');
    assert.ok(up.tls.client_certificate_file);
  });

  test('local: dial the reported address; without one the offline page', async () => {
    const r = await call('put', tokFull, '/routes?skip_dns_check=1', INST_A, { routes: [
      ...(await call('get', tokA, '/routes', INST_A)).body.routes.map(({ id, tls, ui_url, protection, ...s }) => s),
      spec('loc-1', 'local.example.de', gwLocal),
    ] });
    assert.equal(r.body.results.find((x) => x.external_ref === 'loc-1').status, 'applied', JSON.stringify(r.body));
    const build = () => JSON.stringify(require('../src/services/caddyConfig').buildCaddyConfig().apps.http.servers.srv0.routes
      .filter((x) => JSON.stringify(x.match || []).includes('local.example.de')));
    assert.ok(build().includes('"dial":"172.20.0.5:8080"'));
    db.prepare('UPDATE gateway_meta SET local_address = NULL WHERE peer_id = ?').run(gwLocal);
    const off = build();
    assert.ok(!off.includes('172.20.0.5'));
    assert.ok(off.includes('"status_code":502'));
    db.prepare("UPDATE gateway_meta SET local_address = '172.20.0.5' WHERE peer_id = ?").run(gwLocal);
  });
});

describe('gateway config with paths and the container fields', () => {
  test('paths and transport travel in the config and change its hash', () => {
    const gateways = require('../src/services/gateways');
    const cfg = gateways.getGatewayConfig(gwTunnel);
    assert.equal(cfg.profile, 'container');
    assert.equal(cfg.transport, 'tunnel');
    const shop = cfg.routes.find((r) => r.domain === 'shop.example.de');
    assert.deepEqual(shop.paths, [{ prefix: '/api', target_host: 'api.shop-prod_default', target_port: 3000, strip_prefix: false }]);
    const direct = gateways.getGatewayConfig(gwDirect);
    assert.deepEqual(direct.direct, { port: 8443 });
    const h1 = gateways.hashOfConfig(cfg);
    const noPaths = { ...cfg, routes: cfg.routes.map(({ paths, ...r }) => r) };
    assert.notEqual(gateways.hashOfConfig(noPaths), h1, 'paths change the hash');
    assert.notEqual(gateways.hashOfConfig({ ...cfg, transport: 'local' }), h1, 'transport changes the hash');
    // a home gateway config without the new fields hashes exactly like the library
    const home = { config_hash_version: cfg.config_hash_version, peer_id: 1, routes: [], l4_routes: [], egress_routes: [] };
    assert.equal(gateways.hashOfConfig(home), require('@callmetechie/gatecontrol-config-hash').computeConfigHash(home));
  });

  test('routePaths: longest prefix at a segment boundary', () => {
    const rp = require('../src/services/routePaths');
    const paths = rp.normalizePaths([
      { prefix: '/api', target: { host: 'a', port: 1 } },
      { prefix: '/api/v2/', target: { host: 'b', port: 2 }, strip_prefix: true },
    ]);
    assert.equal(rp.match(paths, '/api').target_host, 'a');
    assert.equal(rp.match(paths, '/api/x').target_host, 'a');
    assert.equal(rp.match(paths, '/api/v2/users').target_host, 'b');
    assert.equal(rp.match(paths, '/apix'), null);
    assert.equal(rp.match(paths, '/'), null);
  });
});

describe('domain check of managed routes', () => {
  const domains = require('../src/services/domains');
  const policy = require('../src/services/routeDomainPolicy');
  before(() => {
    domains._setServerIpsForTest({ v4: '203.0.113.5', v6: null });
    domains._setResolverForTest(async (host, family) => {
      if (family !== 4) return [];
      if (host === 'ok.example.org') return ['203.0.113.5'];
      if (host === 'foreign.example.org') return ['198.51.100.99'];
      return [];
    });
    policy._setTxtResolverForTest(async (name) => {
      if (name === '_gatecontrol-challenge.txt.example.org') return [['gc-verify=' + INST_A]];
      return [];
    });
  });
  after(() => { policy._setTxtResolverForTest(null); });

  test('the hostname itself points here, or the TXT proof names the installation', async () => {
    assert.deepEqual(await policy.checkManagedDomain('ok.example.org', INST_A), { ok: true, via: 'address' });
    assert.deepEqual(await policy.checkManagedDomain('txt.example.org', INST_A), { ok: true, via: 'txt' });
    assert.equal((await policy.checkManagedDomain('txt.example.org', INST_B)).ok, false);
    const f = await policy.checkManagedDomain('foreign.example.org', INST_A);
    assert.equal(f.ok, false);
    assert.equal(f.code, 'domain_not_pointing');
    // no verified base domain needed (example.org is not in the registry)
    assert.equal(require('../src/services/domains').isVerified('example.org'), false);
  });

  test('PUT /routes without skip: a failing check is status error, field domain', async () => {
    const cur = (await call('get', tokA, '/routes', INST_A)).body.routes.map(({ id, tls, ui_url, protection, ...s }) => s);
    const r = await call('put', tokA, '/routes', INST_A, { routes: [...cur, spec('d-1', 'ok.example.org', gwTunnel), spec('d-2', 'foreign.example.org', gwTunnel)] });
    const st = Object.fromEntries(r.body.results.map((x) => [x.external_ref, x]));
    assert.equal(st['d-1'].status, 'applied', JSON.stringify(st['d-1']));
    assert.equal(st['d-2'].status, 'error');
    assert.equal(st['d-2'].error.code, 'invalid');
    assert.equal(st['d-2'].error.field, 'domain');
  });
});

describe('contract V0.2', () => {
  const routesOf = async () => (await call('get', tokA, '/routes', INST_A)).body.routes.map(({ id, tls, ui_url, protection, ...s }) => s);
  const put = async (routes) => (await call('put', tokFull, '/routes?skip_dns_check=1', INST_A, { routes })).body;

  test('requests_per_minute: null without access log, the 5-minute mean with one', async () => {
    const logFile = require('../src/services/accessLog').LOG_FILE;
    fs.rmSync(logFile, { force: true });
    let g = (await call('get', tokA, '/gateways', INST_A)).body.gateways.find((x) => x.id === gwTunnel);
    assert.equal(g.requests_per_minute, null);
    fs.mkdirSync(require('node:path').dirname(logFile), { recursive: true });
    const now = Date.now() / 1000;
    const line = (host, ts) => JSON.stringify({ ts, status: 200, duration: 0.01, request: { host, uri: '/', method: 'GET', remote_ip: '198.51.100.1' } });
    const lines = [line('shop.example.de', now - 3600)];  // older than 5 minutes (the log is in time order)
    for (let i = 0; i < 10; i++) lines.push(line('shop.example.de', now - 30));
    lines.push(line('blog.example.de', now - 10));       // another gateway
    lines.push(line('manual.example.de', now - 10));     // not managed
    fs.writeFileSync(logFile, lines.join('\n') + '\n');
    const gws = (await call('get', tokA, '/gateways', INST_A)).body.gateways;
    assert.equal(gws.find((x) => x.id === gwTunnel).requests_per_minute, 2);
    assert.equal(gws.find((x) => x.id === gwDirect).requests_per_minute, 0.2);
  });

  test('http.waf: set on create and when CON10ER changes it; without licence applied with a hint', async () => {
    const license = require('../src/services/license');
    license._overrideForTest({ waf: true });
    let cur = await routesOf();
    let out = await put([...cur, spec('w-1', 'waf.example.de', gwTunnel, { http: { waf: true } })]);
    const w1 = out.results.find((x) => x.external_ref === 'w-1');
    assert.equal(w1.status, 'applied', JSON.stringify(w1));
    assert.equal(w1.error, null);
    assert.equal(db.prepare('SELECT waf_enabled FROM routes WHERE id = ?').get(w1.id).waf_enabled, 1);
    // an admin switches it off in GateControl; the unchanged spec keeps that
    db.prepare('UPDATE routes SET waf_enabled = 0 WHERE id = ?').run(w1.id);
    cur = await routesOf();
    const sent = cur.map((x) => (x.external_ref === 'w-1' ? { ...x, http: { ...x.http, waf: true } } : x));
    out = await put(sent);
    assert.equal(out.results.find((x) => x.external_ref === 'w-1').status, 'unchanged');
    assert.equal(db.prepare('SELECT waf_enabled FROM routes WHERE id = ?').get(w1.id).waf_enabled, 0);
    // other specs without waf stay unchanged after the update
    assert.ok(out.results.filter((x) => x.external_ref !== 'w-1').every((x) => x.status === 'unchanged'));
    license._overrideForTest({ waf: false });
    out = await put([...sent, spec('w-2', 'waf2.example.de', gwTunnel, { http: { waf: true } })]);
    const w2 = out.results.find((x) => x.external_ref === 'w-2');
    assert.equal(w2.status, 'applied');
    assert.deepEqual({ code: w2.error.code, field: w2.error.field }, { code: 'license_limit', field: 'waf' });
    assert.equal(db.prepare('SELECT waf_enabled FROM routes WHERE id = ?').get(w2.id).waf_enabled, 0);
    license._overrideForTest({ waf: true });
  });

  test('l4.tls terminate: SNI shares a port, plain entry collides; Caddy terminates and dials the gateway', async () => {
    const cur = await routesOf();
    const t = (ref, domain, port, tls, gw = gwDirect) => ({ external_ref: ref, domain, type: 'l4', gateway_id: gw, enabled: true, http: null,
      l4: { protocol: 'tcp', listen_port: port, target: { host: 'db.shop-prod_default', port: 5432 }, ...(tls ? { tls } : {}) } });
    const out = await put([...cur, t('t-1', 'pg.example.de', 6543, 'terminate'), t('t-2', 'pg2.example.de', 6543, 'terminate'),
      t('t-3', null, 6543, null), t('t-4', null, 6544, 'terminate'), t('t-5', 'pg3.example.de', 6545, 'passthrough')]);
    const st = Object.fromEntries(out.results.map((x) => [x.external_ref, x]));
    assert.equal(st['t-1'].status, 'applied', JSON.stringify(st['t-1']));
    assert.equal(st['t-2'].status, 'applied', JSON.stringify(st['t-2']));
    assert.equal(st['t-3'].error.code, 'conflict_port');
    assert.equal(st['t-4'].error.field, 'domain');
    assert.equal(st['t-5'].error.field, 'l4.tls');
    assert.ok(['pending', 'valid', 'error', 'paused'].includes(st['t-1'].tls.status));
    assert.equal(db.prepare('SELECT l4_tls_mode FROM routes WHERE id = ?').get(st['t-1'].id).l4_tls_mode, 'terminate');
    const got = (await call('get', tokA, '/routes', INST_A)).body.routes.find((x) => x.external_ref === 't-1');
    assert.equal(got.l4.tls, 'terminate');
    const cfg = require('../src/services/caddyConfig').buildCaddyConfig();
    const srv = Object.values(cfg.apps.layer4.servers).find((x) => x.listen.includes('tcp/:6543'));
    const r = srv.routes.find((x) => JSON.stringify(x.match || []).includes('pg.example.de'));
    assert.equal(r.handle[0].handler, 'tls');
    assert.equal(r.handle[1].upstreams[0].tls.server_name, 'l4-' + st['t-1'].id + '.gw.internal');
    assert.ok(require('../src/services/con10er').certificates(INST_A).some((c) => c.domain === 'pg.example.de'));
  });

  test('https_redirect false: the name gets no HTTP→HTTPS redirect, true gets one', async () => {
    const cur = await routesOf();
    const out = await put([...cur, spec('h-1', 'plainhttp.example.de', gwTunnel, { http: { https_redirect: false } })]);
    assert.equal(out.results.find((x) => x.external_ref === 'h-1').status, 'applied');
    const cfg = require('../src/services/caddyConfig').buildCaddyConfig();
    const redirect = cfg.apps.http.servers.srv0.routes.find((r) => r['@id'] === 'gc_https_redirect');
    const hosts = redirect.match[0].host;
    assert.equal(hosts.filter((h) => h === 'plainhttp.example.de').length, 0);
    assert.equal(hosts.filter((h) => h === 'shop.example.de').length, 1);
    // the name is served on port 80 by its own route (Caddy's automatic redirects come after it)
    const own = cfg.apps.http.servers.srv0.routes.findIndex((r) => (r.match || []).some((m) => (m.host || []).some((h) => h === 'plainhttp.example.de')));
    assert.ok(own > cfg.apps.http.servers.srv0.routes.indexOf(redirect));
    // the TLS status shows the certificate Caddy holds, redirect or not
    require('../src/services/tlsGuard').writeRow('plainhttp.example.de', { state: 'issued', not_after: '2027-03-01T00:00:00.000Z', issuer: 'Pebble' });
    const got = (await call('get', tokA, '/routes', INST_A)).body.routes.find((x) => x.external_ref === 'h-1');
    assert.deepEqual(got.tls, { status: 'valid', not_after: '2027-03-01T00:00:00.000Z' });
    assert.ok(require('../src/services/con10er').certificates(INST_A).some((c) => c.domain === 'plainhttp.example.de' && c.status === 'valid'));
  });

  describe('POST /gateways/:id/check', () => {
    let server, pushToken, seenCn = null;
    before(async () => {
      const os = require('node:os');
      const tmp = fs.mkdtempSync(require('node:path').join(os.tmpdir(), 'gc-gwsrv-'));
      const keyFile = require('node:path').join(tmp, 'k.pem');
      execFileSync('openssl', ['ecparam', '-genkey', '-name', 'prime256v1', '-noout', '-out', keyFile]);
      const csr = execFileSync('openssl', ['req', '-new', '-key', keyFile, '-subj', '/CN=gw']).toString();
      const signed = require('../src/services/gatewayCa').signGatewayCsr(gwDirect, csr);
      pushToken = require('../src/services/gateways').rotateGatewayTokens(gwDirect).pushToken;
      server = require('node:https').createServer({
        key: fs.readFileSync(keyFile), cert: signed.cert, ca: signed.ca, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3',
      }, (req, res) => {
        seenCn = req.socket.getPeerCertificate().subject.CN;
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/status' && req.headers['x-gateway-token'] === pushToken) return res.end(JSON.stringify({ ok: true }));
        if (req.headers.host === 'probe.gw.internal') return res.end(JSON.stringify({ ok: true, gateway: 'srv-vps' }));
        res.statusCode = 404; res.end('{}');
      });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      db.prepare("UPDATE gateway_meta SET endpoint_host = '127.0.0.1', endpoint_port = ? WHERE peer_id = ?").run(server.address().port, gwDirect);
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    after(() => new Promise((r) => server.close(r)));

    test('direct: status, TLS handshake and probe over mTLS', async () => {
      const r = await call('post', tokA, '/gateways/' + gwDirect + '/check', INST_A);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.ok, true);
      assert.equal(r.body.gc_to_gateway.ok, true);
      assert.ok(Number.isInteger(r.body.gc_to_gateway.latency_ms));
      assert.deepEqual(r.body.port_reachable, { ok: true, error: null });
      assert.deepEqual(r.body.probe, { ok: true, status: 200, error: null });
      assert.equal(seenCn, 'gatecontrol');
    });

    test('offline: 503 gateway_offline with the object; another installation gets 404', async () => {
      db.prepare("UPDATE gateway_meta SET endpoint_port = 1 WHERE peer_id = ?").run(gwDirect);
      const r = await call('post', tokA, '/gateways/' + gwDirect + '/check', INST_A);
      assert.equal(r.status, 503);
      assert.equal(r.body.error.code, 'gateway_offline');
      assert.equal(r.body.gc_to_gateway.ok, false);
      assert.equal(r.body.port_reachable.ok, false);
      assert.equal(r.body.probe.ok, false);
      assert.equal((await call('post', tokB, '/gateways/' + gwDirect + '/check', INST_B)).status, 404);
      // tunnel: no port check
      const t = await call('post', tokA, '/gateways/' + gwTunnel + '/check', INST_A);
      assert.equal(t.body.port_reachable, null);
      db.prepare("UPDATE gateway_meta SET endpoint_host = '198.51.100.44', endpoint_port = 8443 WHERE peer_id = ?").run(gwDirect);
    });
  });
});

describe('deleting a gateway', () => {
  test('takes the gateway and the routes of this installation that target it', async () => {
    const ids = db.prepare('SELECT id FROM routes WHERE managed_by = ? AND target_peer_id = ?').all(INST_A, gwLocal).map((r) => r.id);
    assert.ok(ids.length >= 1);
    const r = await call('delete', tokA, '/gateways/' + gwLocal, INST_A);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.deleted_routes, ids.length);
    assert.equal(db.prepare('SELECT 1 FROM peers WHERE id = ?').get(gwLocal), undefined);
    for (const id of ids) assert.equal(db.prepare('SELECT 1 FROM routes WHERE id = ?').get(id), undefined);
  });

  test('PATCH changes transport and endpoint; a new transport comes with a pairing code', async () => {
    const r = await call('patch', tokA, '/gateways/' + gwTunnel, INST_A, { transport: 'local' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.gateway.transport, 'local');
    assert.ok(r.body.pairing.code);
    const e = await call('patch', tokA, '/gateways/' + gwDirect, INST_A, { endpoint: { host: '198.51.100.45', port: 9443 } });
    assert.deepEqual(e.body.gateway.endpoint, { host: '198.51.100.45', port: 9443 });
    assert.equal(e.body.pairing, undefined);
    const bad = await call('patch', tokA, '/gateways/' + gwDirect, INST_A, { transport: 'carrier-pigeon' });
    assert.equal(bad.body.error.field, 'transport');
  });
});
