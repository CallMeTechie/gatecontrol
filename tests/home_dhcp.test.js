'use strict';

// „Adressvergabe (DHCP) durch GateControl“ (docs/feature-home-dhcp.md), server side: settings, the stages of the
// assistant (ready gateway, fixed address, one gateway per home network), features.dhcp only for the gateway
// with the role (no other hash changes), DNS = filter or home router (never both), suggestions from the network
// watch (guests, random MACs), reports of the gateway (idempotent, notifications without addresses, leases),
// the unreachable watch, the fallback and the admin API (admin session only). Addresses from RFC 5737 only.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let app, agent, csrf, db, gw, gw2, gw3, dhcp, homeNetwork, real;

const gwReq = (method, path, token) => supertest(app)[method]('/api/v1/gateway' + path).set('Authorization', 'Bearer ' + token);
const adminApi = (method, id, path) => agent[method]('/api/v1/gateways/' + id + path).set('X-CSRF-Token', csrf);

const NET = { lan_ip: '198.51.100.20', default_gateway_ip: '198.51.100.1', lan_subnets: [{ iface: 'eth0', cidr: '198.51.100.0/24', primary: true }] };
function tel(extra = {}) {
  return {
    gateway_version: '1.56.0', runtime: 'container', capabilities: ['netwatch', 'platform-check', 'dhcp'], ...NET,
    platformCheck: { dhcp: { ok: true, reason: null, hints: [], port67: 'free', kea: true }, address: { ok: true, reason: null, hints: [], mode: 'static', evidence: ['permanent'] } },
    dhcp: { service: 'ready', mode: 'off', gen: 0, applied: 0, problem: null, state: 'idle', address: { ok: true, mode: 'static', evidence: ['permanent'], at: Date.now() } },
    ...extra,
  };
}
function setTelemetry(g, t, alive = 1) {
  db.prepare('UPDATE gateway_meta SET last_health = ?, alive = ?, last_seen_at = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: t }), alive, Date.now(), g.peer.id);
}
const settings = (g) => require('../src/services/gatewayFeatures').get(g.peer.id).dhcp;
const config = async (g) => (await gwReq('get', '/config', g.apiToken).expect(200)).body;

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10 });
  const gateways = require('../src/services/gateways');
  gw = await gateways.createGateway({ name: 'Gateway NAS' });
  gw2 = await gateways.createGateway({ name: 'Gateway Pi' });
  gw3 = await gateways.createGateway({ name: 'Gateway alt' });
  gateways.notifyConfigChanged = async () => {};
  db = require('../src/db/connection').getDb();
  dhcp = require('../src/services/homeDhcp');
  homeNetwork = require('../src/services/homeNetwork');
  real = { homeOf: homeNetwork.homeOf, gatewayHomes: homeNetwork.gatewayHomes, homeMap: homeNetwork.homeMap };
  const home = [gw.peer.id, gw2.peer.id];
  homeNetwork.homeOf = (id) => (home.includes(Number(id)) ? home.slice() : [Number(id)]);
  homeNetwork.gatewayHomes = () => [home, [gw3.peer.id]];
  homeNetwork.homeMap = () => new Map([[gw.peer.id, home], [gw2.peer.id, home], [gw3.peer.id, [gw3.peer.id]]]);
  setTelemetry(gw, tel());
  setTelemetry(gw2, tel());
  setTelemetry(gw3, { gateway_version: '1.55.0', capabilities: ['platform-check'], ...NET });
  // network watch: a known device, a guest, a phone with a random MAC, a new device, one from another network
  const now = Date.now();
  const ins = db.prepare(`INSERT INTO netwatch_devices (peer_id, mac, ip, hostname, random_mac, online, first_seen, last_seen, name, status, guest, created_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`);
  ins.run(gw.peer.id, '02:00:00:00:00:51', '198.51.100.51', 'tv', 0, now, now, 'Fernseher', 'known', 0, now);
  ins.run(gw2.peer.id, '02:00:00:00:00:52', '198.51.100.52', null, 0, now, now, 'Besuch Tablet', 'known', 1, now);
  ins.run(gw.peer.id, '06:00:00:00:00:53', '198.51.100.53', 'phone', 1, now, now, 'Handy', 'known', 0, now);
  ins.run(gw.peer.id, '02:00:00:00:00:54', '198.51.100.54', 'new', 0, now, now, null, 'new', 0, now);
  ins.run(gw.peer.id, '02:00:00:00:00:55', '192.0.2.55', 'other', 0, now, now, 'Anderes Netz', 'known', 0, now);
});

after(() => { Object.assign(homeNetwork, real); teardown(); });

describe('settings and checks', () => {
  it('defaults: off; normalize drops junk; patchField validates', () => {
    const s = dhcp.normalizeSettings({ stage: 'on', reservations: [{ mac: 'x' }, { mac: '02:00:00:00:00:01', ip: '198.51.100.9', name: 'a' }, { mac: '02:00:00:00:00:01', ip: '198.51.100.10' }] });
    assert.equal(s.stage, 'off', 'on without a network → off');
    assert.equal(s.reservations.length, 1);
    assert.equal(s.leaseKnownH, 72);
    assert.equal(s.leaseNewH, 12);
    assert.throws(() => dhcp.patchField('leaseNewH', 0), /hours/);
    assert.throws(() => dhcp.patchField('reservations', [{ mac: '02:00:00:00:00:01', ip: '198.51.100.9' }, { mac: '02:00:00:00:00:01', ip: '198.51.100.8' }]), (e) => e.code === 'duplicate_mac');
    assert.throws(() => dhcp.patchField('excludes', [{ start: '198.51.100.9', end: '198.51.100.1' }]));
    assert.throws(() => dhcp.patchField('stage', 'maybe'));
  });

  it('problems against the network: own address / router in range, reservation on the gateway, nothing left', () => {
    const net = { subnet: '198.51.100.0/24', router: '198.51.100.1', self: '198.51.100.20' };
    const base = dhcp.normalizeSettings({ rangeStart: '198.51.100.100', rangeEnd: '198.51.100.199' });
    assert.deepEqual(dhcp.problemsOf(base, net), []);
    assert.equal(dhcp.problemsOf({ ...base, rangeStart: '198.51.100.10' }, net)[0].code, 'self_in_range');
    assert.equal(dhcp.problemsOf({ ...base, rangeStart: '192.0.2.10' }, net)[0].code, 'range_outside');
    assert.equal(dhcp.problemsOf({ ...base, reservations: [{ mac: '02:00:00:00:00:01', ip: '198.51.100.20' }] }, net)[0].code, 'reservation_taken');
    assert.equal(dhcp.problemsOf({ ...base, excludes: [{ start: '198.51.100.100', end: '198.51.100.199' }] }, net)[0].code, 'range_empty');
    assert.deepEqual(dhcp.pools({ ...base, excludes: [{ start: '198.51.100.150', end: '198.51.100.159' }] }, net), { list: [['198.51.100.100', '198.51.100.149'], ['198.51.100.160', '198.51.100.199']], size: 90 });
  });

  it('suggestions: range …100–…199; reservations of the home network with guests, random MACs not ticked, other nets left out', () => {
    const s = dhcp.suggest(gw.peer.id);
    assert.deepEqual(s.range, { start: '198.51.100.100', end: '198.51.100.199' });
    const by = Object.fromEntries(s.reservations.map((r) => [r.mac, r]));
    assert.equal(by['02:00:00:00:00:51'].suggested, true);
    assert.equal(by['02:00:00:00:00:51'].name, 'Fernseher');
    assert.equal(by['02:00:00:00:00:52'].guest, true, 'guest of the other gateway of the home network');
    assert.equal(by['02:00:00:00:00:52'].suggested, true);
    assert.equal(by['06:00:00:00:00:53'].suggested, false, 'random MAC');
    assert.equal(by['02:00:00:00:00:54'].suggested, false, 'new device');
    assert.equal(by['02:00:00:00:00:55'], undefined, 'other network');
  });
});

describe('assistant: stages and features.dhcp', () => {
  it('readiness: no fixed address → 409 no_static, nothing stored', async () => {
    setTelemetry(gw, tel({ platformCheck: { dhcp: { ok: true }, address: { ok: false, reason: 'dhcp_client', mode: 'dhcp_client' } }, dhcp: { service: 'ready', state: 'idle' } }));
    await adminApi('put', gw.peer.id, '/dhcp').send({ rangeStart: '198.51.100.100', rangeEnd: '198.51.100.199' }).expect(200);
    const r = await adminApi('post', gw.peer.id, '/dhcp/prepare');
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'no_static');
    assert.equal(settings(gw).stage, 'off');
    setTelemetry(gw, tel());
  });

  it('start before prepare → 409 prepare_first; a gateway without the capability → 409 not_capable', async () => {
    assert.equal((await adminApi('post', gw.peer.id, '/dhcp/start')).body.code, 'prepare_first');
    await adminApi('put', gw3.peer.id, '/dhcp').send({ rangeStart: '198.51.100.100', rangeEnd: '198.51.100.199' }).expect(200);
    assert.equal((await adminApi('post', gw3.peer.id, '/dhcp/prepare')).body.code, 'not_capable');
  });

  it('range with the gateway inside → 400 self_in_range', async () => {
    const r = await adminApi('put', gw.peer.id, '/dhcp').send({ rangeStart: '198.51.100.2', rangeEnd: '198.51.100.99' });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'self_in_range');
  });

  it('prepare: features.dhcp for this gateway only (mode prepare, DNS = home router while the filter is off)', async () => {
    const other0 = await config(gw2);
    const res = [{ mac: '02:00:00:00:00:51', ip: '198.51.100.51', name: 'Fernseher' }, { mac: '02:00:00:00:00:52', ip: '198.51.100.52', name: 'Besuch Tablet', guest: true }];
    await adminApi('put', gw.peer.id, '/dhcp').send({ reservations: res, reservationsChecked: true, excludes: [{ start: '198.51.100.150', end: '198.51.100.159' }] }).expect(200);
    const v = (await adminApi('post', gw.peer.id, '/dhcp/prepare').expect(200)).body.dhcp;
    assert.equal(v.settings.stage, 'prepare');
    assert.deepEqual(v.settings.net, { subnet: '198.51.100.0/24', router: '198.51.100.1', self: '198.51.100.20' });
    const f = (await config(gw)).features.dhcp;
    assert.equal(f.mode, 'prepare');
    assert.ok(f.gen > 0);
    assert.deepEqual(f.range, { start: '198.51.100.100', end: '198.51.100.199' });
    assert.equal(f.leaseKnownS, 259200);
    assert.equal(f.leaseNewS, 43200);
    assert.deepEqual(f.dns, { mode: 'router', servers: [] });
    assert.deepEqual(f.reservations.map((r) => r.ip), ['198.51.100.51', '198.51.100.52']);
    const other = await config(gw2);
    assert.equal(other.features.dhcp, undefined);
    assert.equal(JSON.stringify(other.features), JSON.stringify(other0.features), 'no other gateway changes');
  });

  it('DNS auto with the DNS filter on → only this gateway (never the router as a second)', async () => {
    const hd = require('../src/services/homeDns');
    const real0 = hd.get;
    hd.get = (id) => ({ ...real0(id), enabled: true });
    try {
      assert.deepEqual((await config(gw)).features.dhcp.dns, { mode: 'self', servers: [] });
    } finally { hd.get = real0; }
  });

  it('one gateway per home network: the second gets 409 role_taken', async () => {
    await adminApi('put', gw2.peer.id, '/dhcp').send({ rangeStart: '198.51.100.100', rangeEnd: '198.51.100.199' }).expect(200);
    const r = await adminApi('post', gw2.peer.id, '/dhcp/prepare');
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'role_taken');
    const v = (await adminApi('get', gw2.peer.id, '/dhcp').expect(200)).body.dhcp;
    assert.equal(v.readiness.role.id, gw.peer.id);
  });

  it('start: mode on, gen grows; a change of the lease time gives a new gen', async () => {
    const g0 = settings(gw).gen;
    await adminApi('post', gw.peer.id, '/dhcp/start').expect(200);
    assert.equal(settings(gw).stage, 'on');
    assert.ok(settings(gw).gen > g0);
    const g1 = settings(gw).gen;
    await adminApi('put', gw.peer.id, '/dhcp').send({ leaseNewH: 6 }).expect(200);
    assert.ok(settings(gw).gen > g1);
    const f = (await config(gw)).features.dhcp;
    assert.equal(f.mode, 'on');
    assert.equal(f.leaseNewS, 6 * 3600);
  });
});

describe('reports of the gateway', () => {
  it('events once, notifications without addresses, leases with names from reservations and the network watch', async () => {
    const now = Date.now();
    const ev = [
      { id: 'b1-1', kind: 'started', at: now - 5000, gen: 3 },
      { id: 'b1-2', kind: 'foreign', at: now - 4000, phase: 'running', count: 1, servers: [{ ip: '198.51.100.77', router: false }] },
      { id: 'b1-3', kind: 'bogus', at: now },
    ];
    const leases = { at: now, startedAt: now - 6000, list: [
      { ip: '198.51.100.51', mac: '02:00:00:00:00:51', hostname: 'tv', expires: now + 259000000, cltt: now - 1000 },
      { ip: '198.51.100.101', mac: '02:00:00:00:00:99', hostname: null, expires: now + 43000000, cltt: now - 7000000 },
      { ip: 'x', mac: 'y' },
    ] };
    const r = (await gwReq('post', '/dhcp', gw.apiToken).send({ events: ev, leases }).expect(200)).body;
    assert.deepEqual([r.accepted, r.ignored, r.leases], [2, 1, 2]);
    const again = (await gwReq('post', '/dhcp', gw.apiToken).send({ events: ev }).expect(200)).body;
    assert.equal(again.accepted, 0, 'a retried report is stored once');
    const rows = db.prepare("SELECT event_type, details FROM activity_log WHERE event_type LIKE 'dhcp_%' ORDER BY id").all();
    assert.deepEqual(rows.map((x) => x.event_type), ['dhcp_started', 'dhcp_foreign']);
    const push = JSON.parse(rows[1].details).push;
    assert.ok(!JSON.stringify(push).includes('198.51.100'), 'never an address in a notification');
    const v = (await adminApi('get', gw.peer.id, '/dhcp').expect(200)).body.dhcp;
    const l = Object.fromEntries(v.leases.list.map((x) => [x.ip, x]));
    assert.equal(l['198.51.100.51'].reserved, true);
    assert.equal(l['198.51.100.51'].name, 'Fernseher');
    assert.equal(l['198.51.100.51'].new, true);
    assert.equal(l['198.51.100.101'].new, false);
    const evs = (await adminApi('get', gw.peer.id, '/dhcp/events').expect(200)).body.events;
    assert.deepEqual(evs.map((e) => e.kind).sort(), ['foreign', 'started']);
  });

  it('bad body: 400; the notification rows exist in the catalogue', async () => {
    await gwReq('post', '/dhcp', gw.apiToken).send({ events: 'x' }).expect(400);
    const rules = require('../src/services/notify/rules');
    assert.deepEqual(rules.eventForType('dhcp_foreign'), { eventId: 'dhcp_alarm', group: 'network', topic: 'network' });
    assert.equal(rules.get('dhcp_alarm').priority, 'critical');
    assert.equal(rules.get('dhcp_warn').priority, 'high');
    assert.ok(rules.RECOVERY_TYPES.has('dhcp_ok'));
  });

  it('the DHCP gateway unreachable > 5 min → dhcp_down once; back → dhcp_ok', () => {
    db.prepare('UPDATE gateway_meta SET alive = 0, last_seen_at = ? WHERE peer_id = ?').run(Date.now() - 6 * 60 * 1000, gw.peer.id);
    assert.deepEqual(dhcp.tick().map((x) => x.type), ['dhcp_down']);
    assert.deepEqual(dhcp.tick(), [], 'once');
    db.prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ? WHERE peer_id = ?').run(Date.now(), gw.peer.id);
    assert.deepEqual(dhcp.tick().map((x) => x.type), ['dhcp_ok']);
  });
});

describe('fallback and access', () => {
  it('"Zurück an den Heimrouter": stage off, features.dhcp gone; the second gateway may take the role then', async () => {
    await adminApi('post', gw.peer.id, '/dhcp/stop').expect(200);
    assert.equal(settings(gw).stage, 'off');
    assert.equal((await config(gw)).features.dhcp, undefined);
    assert.equal((await adminApi('get', gw2.peer.id, '/dhcp').expect(200)).body.dhcp.readiness.role, null);
  });

  it('only admins: no session 401/403, a gateway token is no admin; unknown gateway 404', async () => {
    const n = await supertest(app).get('/api/v1/gateways/' + gw.peer.id + '/dhcp');
    assert.ok([401, 403].includes(n.status), String(n.status));
    const t = await supertest(app).post('/api/v1/gateways/' + gw.peer.id + '/dhcp/stop').set('Authorization', 'Bearer ' + gw.apiToken);
    assert.ok([401, 403].includes(t.status), String(t.status));
    await adminApi('get', 999999, '/dhcp').expect(404);
  });
});
