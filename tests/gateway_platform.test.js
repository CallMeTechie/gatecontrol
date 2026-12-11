'use strict';

// „Was dieses Gateway kann“ (docs/feature-platform-check.md), server side: the telemetry of the self-test
// (only known reasons and hints, never an address), the view of one gateway (capability, update hint,
// platform for the remedy, home network size, the last run), "Erneut prüfen" (capability, 10 s gap,
// features.platform_check only for the gateway it was asked for — no other hash changes), the overview of
// all gateways per home network, and the admin API (admin session only). Addresses from RFC 5737 only.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let app, agent, csrf, db, gw, gw2, gw3, platform, homeNetwork, realHomes, realHomeMap;

const gwReq = (method, path, token) => supertest(app)[method]('/api/v1/gateway' + path).set('Authorization', 'Bearer ' + token);
const adminApi = (method, id, path) => agent[method]('/api/v1/gateways/' + id + path).set('X-CSRF-Token', csrf);

const FULL = {
  failoverUplink: { ok: true, reason: null, counter: 'iptables' },
  routing: { ok: true, reason: null, hints: ['forward_policy_drop'], backend: 'legacy', forward: 'on', policy: true },
  vip: { ok: false, reason: 'no_keepalived', hints: [], keepalived: false, multicast: null },
  dhcp: { ok: false, reason: 'port_busy', hints: ['kea_later'], port67: 'busy', kea: false },
  dhcpServers: { ok: true, reason: null, method: 'inform', hints: ['several'], count: 2, servers: [{ router: true, vendor: null }, { router: false, vendor: 'Beispiel <b>GmbH</b>' }] },
};

function setTelemetry(g, tel) {
  db.prepare('UPDATE gateway_meta SET last_health = ?, alive = 1, last_seen_at = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: tel }), Date.now(), g.peer.id);
}
const capable = (extra = {}) => ({
  gateway_version: '1.55.0', runtime: 'container', capabilities: ['netwatch', 'failover-uplink', 'platform-check'],
  platformCheck: FULL, platformCheckRun: { at: 1700000000000, durationMs: 4200, trigger: 'start', handled: 0, running: false, skipped: [] }, ...extra,
});

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10 });
  const gateways = require('../src/services/gateways');
  gw = await gateways.createGateway({ name: 'Gateway Zuhause' });
  gw2 = await gateways.createGateway({ name: 'Gateway NAS' });
  gw3 = await gateways.createGateway({ name: 'Gateway Ferienwohnung' });
  gateways.notifyConfigChanged = async () => {};
  db = require('../src/db/connection').getDb();
  platform = require('../src/services/gatewayPlatform');
  homeNetwork = require('../src/services/homeNetwork');
  realHomes = homeNetwork.gatewayHomes;
  realHomeMap = homeNetwork.homeMap;
  homeNetwork.gatewayHomes = () => [[gw.peer.id, gw2.peer.id], [gw3.peer.id]];
  homeNetwork.homeMap = () => new Map([[gw.peer.id, [gw.peer.id, gw2.peer.id]], [gw2.peer.id, [gw.peer.id, gw2.peer.id]], [gw3.peer.id, [gw3.peer.id]]]);
  setTelemetry(gw, capable());
  setTelemetry(gw2, { gateway_version: '1.54.0', capabilities: ['failover-uplink'], platformCheck: { failoverUplink: { ok: true, reason: null, counter: 'wireguard' } } });
  setTelemetry(gw3, { gateway_version: '1.50.0', capabilities: ['netwatch'] });
});

after(() => { homeNetwork.gatewayHomes = realHomes; homeNetwork.homeMap = realHomeMap; teardown(); });

describe('telemetry of the self-test', () => {
  it('maps ok/false/null to geht / geht nicht / nicht prüfbar, keeps known details only', () => {
    assert.deepEqual(platform.entryOf('routing', FULL.routing), { status: 'ok', reason: null, hints: ['forward_policy_drop'], backend: 'legacy', forward: 'on' });
    assert.equal(platform.entryOf('vip', FULL.vip).status, 'no');
    assert.equal(platform.entryOf('vip', { ok: null, reason: 'timeout' }).status, 'untestable');
    assert.equal(platform.entryOf('vip', { ok: null, reason: 'not_tested' }).status, 'unknown');
    assert.equal(platform.entryOf('failoverUplink', { ok: false, reason: 'not_tested' }).status, 'unknown');
    assert.equal(platform.entryOf('dhcp', undefined).status, 'unknown');
  });

  it('unknown reasons become "other", unknown hints are dropped, bad values ignored', () => {
    const e = platform.entryOf('routing', { ok: false, reason: '<script>', hints: ['forward_policy_drop', 'rm -rf', 7], backend: 'iptables', forward: 'yes' });
    assert.deepEqual(e, { status: 'no', reason: 'other', hints: ['forward_policy_drop'], backend: null, forward: null });
  });

  it('dhcpServers: at most 4, plain maker name, never an address', () => {
    const s = platform.serversOf({ ...FULL.dhcpServers, servers: [...FULL.dhcpServers.servers, { router: false, vendor: 'x', ip: '198.51.100.77' }, {}, {}, {}] });
    assert.equal(s.servers.length, 4);
    assert.equal(s.servers[1].vendor, 'Beispiel bGmbH/b');
    assert.ok(!JSON.stringify(s).includes('198.51.100'));
  });
});

describe('view and admin API', () => {
  it('a gateway with the self-test: every building block, the platform, the run, the home network', async () => {
    db.prepare("UPDATE gateway_meta SET platform = 'synology' WHERE peer_id = ?").run(gw.peer.id);
    const v = (await adminApi('get', gw.peer.id, '/platform-check').expect(200)).body.platform;
    assert.equal(v.capable, true);
    assert.equal(v.gateway.platform, 'synology');
    assert.deepEqual(Object.keys(v.checks), ['failoverUplink', 'routing', 'vip', 'dhcp', 'address', 'dhcpHa']);
    assert.equal(v.checks.dhcp.reason, 'port_busy');
    assert.equal(v.dhcpServers.count, 2);
    assert.equal(v.run.at, 1700000000000);
    assert.equal(v.run.pending, false);
    assert.equal(v.home.size, 2);
  });

  it('an older gateway: not capable, the version hint; step 1 still shows', async () => {
    const v = (await adminApi('get', gw3.peer.id, '/platform-check').expect(200)).body.platform;
    assert.equal(v.capable, false);
    assert.equal(v.supported, false);
    assert.equal(v.minGateway, platform.MIN_GATEWAY);
    assert.equal(v.checks.routing.status, 'unknown');
    const v2 = (await adminApi('get', gw2.peer.id, '/platform-check').expect(200)).body.platform;
    assert.equal(v2.checks.failoverUplink.status, 'ok');
    assert.equal(v2.checks.failoverUplink.counter, 'wireguard');
  });

  it('runtime native without a chosen platform → proxmox (for the remedies)', () => {
    assert.equal(platform.platformKind(gw2.peer.id, { runtime: 'native' }), 'proxmox');
    assert.equal(platform.platformKind(gw2.peer.id, { hardware: { platform: 'rpi-image' } }), 'rpi');
  });

  it('the overview: all gateways per home network, never an address', async () => {
    const o = (await agent.get('/api/v1/gateways/platform-check').expect(200)).body.overview;
    assert.equal(o.homes.length, 2);
    assert.deepEqual(o.homes[0].gateways.map((g) => g.id), [gw.peer.id, gw2.peer.id]);
    const a = o.homes[0].gateways[0];
    assert.deepEqual(a.checks.vip, { status: 'no', reason: 'no_keepalived' });
    assert.deepEqual(a.dhcpServers, { status: 'ok', count: 2, foreign: true });
    assert.equal(o.homes[1].gateways[0].supported, false);
    assert.ok(!/(192\.0\.2|198\.51\.100|203\.0\.113)\./.test(JSON.stringify(o)));
  });

  it('"Erneut prüfen": features.platform_check for this gateway only, pending until handled', async () => {
    const before2 = (await gwReq('get', '/config', gw2.apiToken).expect(200)).body;
    const b0 = (await gwReq('get', '/config', gw.apiToken).expect(200)).body;
    assert.equal(b0.features && b0.features.platform_check, undefined, 'absent before the first press');
    const r = (await adminApi('post', gw.peer.id, '/platform-check/run').expect(200)).body.platform;
    assert.equal(r.run.pending, true);
    const runAt = r.run.requestedAt;
    assert.ok(runAt > 0);
    const b1 = (await gwReq('get', '/config', gw.apiToken).expect(200)).body;
    assert.deepEqual(b1.features.platform_check, { run: runAt });
    assert.notEqual(b1.config_hash || b1.hash, b0.config_hash || b0.hash);
    const after2 = (await gwReq('get', '/config', gw2.apiToken).expect(200)).body;
    assert.equal(after2.features.platform_check, undefined);
    assert.equal(JSON.stringify(after2.features), JSON.stringify(before2.features), 'no other gateway changes');
    // the gateway took it: pending is gone
    setTelemetry(gw, capable({ platformCheckRun: { at: runAt + 1000, durationMs: 3000, trigger: 'manual', handled: runAt, running: false, skipped: [] } }));
    const v = (await adminApi('get', gw.peer.id, '/platform-check').expect(200)).body.platform;
    assert.equal(v.run.pending, false);
    assert.equal(v.run.trigger, 'manual');
    // logged as a feature change
    assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE event_type = 'gateway_features_changed' AND message LIKE '%platformCheck%'").get());
  });

  it('a second press within 10 s: 429 too_soon', async () => {
    const r = await adminApi('post', gw.peer.id, '/platform-check/run');
    assert.equal(r.status, 429);
    assert.equal(r.body.code, 'too_soon');
  });

  it('a gateway without the capability: 409 not_capable, nothing stored', async () => {
    const r = await adminApi('post', gw3.peer.id, '/platform-check/run');
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'not_capable');
    assert.equal(require('../src/services/gatewayFeatures').get(gw3.peer.id).platformCheck.runAt, 0);
  });

  it('PUT …/features { platformCheck: { run } } validates', async () => {
    const r = await adminApi('put', gw2.peer.id, '/features').send({ platformCheck: { run: 'yes' } });
    assert.equal(r.status, 400);
    const r2 = await adminApi('put', gw2.peer.id, '/features').send({ platformCheck: { other: true } });
    assert.equal(r2.status, 400);
  });

  it('unknown gateway: 404; only admins: nobody 401/403', async () => {
    await adminApi('get', 999999, '/platform-check').expect(404);
    const n = await supertest(app).get('/api/v1/gateways/' + gw.peer.id + '/platform-check');
    assert.ok([401, 403].includes(n.status), String(n.status));
    const o = await supertest(app).get('/api/v1/gateways/platform-check');
    assert.ok([401, 403].includes(o.status), String(o.status));
  });
});

describe('settings helpers', () => {
  it('normalizeSettings / configPayload', () => {
    assert.deepEqual(platform.normalizeSettings({ runAt: 'x' }), { runAt: 0 });
    assert.equal(platform.configPayload({ platformCheck: { runAt: 0 } }), null);
    assert.deepEqual(platform.configPayload({ platformCheck: { runAt: 5 } }), { run: 5 });
  });
  it('finalize: needs the capability, keeps the time without a press', () => {
    assert.throws(() => platform.finalize({ runAt: 0 }, { runAt: 0 }, { run: true }, { capabilities: [] }), /cannot/);
    assert.deepEqual(platform.finalize({ runAt: 7 }, { runAt: 7 }, {}, {}), { runAt: 7 });
    assert.deepEqual(platform.finalize({ runAt: 0 }, { runAt: 0 }, { run: true }, { capabilities: ['platform-check'] }, 1000), { runAt: 1000 });
  });
});
