'use strict';

// „Ausfallschutz“ of the address assignment (step 4, DHCP-HA, docs/feature-home-dhcp.md): roles per home network
// (primary = the gateway that hands out, standby, optional backup), only gateways with `dhcp-ha`, a passed
// self-test, a fixed address and the service dhcp; features.dhcp with `ha` for every member (certificates,
// pending until the primary runs with the hook); the transition from step 3; certificates (never a key); the
// notices (taken over, partner back, sync disturbed); the unreachable watch with two partners; the backup button
// (role swap); admin only. Addresses from RFC 5737 only; the certificates in fixtures are public test certificates.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./helpers/setup');
const CERTS = require('./fixtures/dhcp-ha-certs.json');

let app, agent, csrf, db, A, B, C, D, dhcp, homeNetwork, real;

const gwReq = (method, path, token) => supertest(app)[method]('/api/v1/gateway' + path).set('Authorization', 'Bearer ' + token);
const adminApi = (method, id, path) => agent[method]('/api/v1/gateways/' + id + path).set('X-CSRF-Token', csrf);
const IP = { A: '198.51.100.20', B: '198.51.100.21', C: '198.51.100.22', D: '198.51.100.23' };

function tel(ip, extra = {}, dhcpExtra = {}) {
  return {
    gateway_version: '1.57.0', runtime: 'container', capabilities: ['netwatch', 'platform-check', 'dhcp', 'dhcp-ha'],
    lan_ip: ip, default_gateway_ip: '198.51.100.1', lan_subnets: [{ iface: 'eth0', cidr: '198.51.100.0/24', primary: true }],
    platformCheck: {
      dhcp: { ok: true, reason: null, hints: [], port67: 'free', kea: true },
      address: { ok: true, reason: null, hints: [], mode: 'static', evidence: ['permanent'] },
      dhcpHa: { ok: true, reason: null, hints: [], hook: true, port: 'free', partner: 'none', clock: 'ok', clockSkewS: 0.3 },
    },
    dhcp: { service: 'ready', mode: 'off', gen: 0, applied: 0, serviceGen: 0, kea: { version: '2.6.5', running: false }, problem: null, state: 'idle', address: { ok: true, mode: 'static', evidence: ['permanent'], at: Date.now() }, ...dhcpExtra },
    ...extra,
  };
}
function setTelemetry(g, t, alive = 1, seen = Date.now()) {
  db.prepare('UPDATE gateway_meta SET last_health = ?, alive = ?, last_seen_at = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: t }), alive, seen, g.peer.id);
}
const settings = (g) => require('../src/services/gatewayFeatures').get(g.peer.id).dhcp;
const config = async (g) => (await gwReq('get', '/config', g.apiToken).expect(200)).body.features.dhcp;
const haState = (state, extra = {}) => ({ ha: { role: 'primary', pending: false, active: true, state, serving: true, ...extra } });
const activity = (type) => db.prepare('SELECT event_type, details FROM activity_log WHERE event_type = ? ORDER BY id').all(type);

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10 });
  const gateways = require('../src/services/gateways');
  A = await gateways.createGateway({ name: 'NAS eins' });
  B = await gateways.createGateway({ name: 'NAS zwei' });
  C = await gateways.createGateway({ name: 'Pi Wache' });
  D = await gateways.createGateway({ name: 'Anderes Haus' });
  gateways.notifyConfigChanged = async () => {};
  db = require('../src/db/connection').getDb();
  dhcp = require('../src/services/homeDhcp');
  homeNetwork = require('../src/services/homeNetwork');
  real = { homeOf: homeNetwork.homeOf, gatewayHomes: homeNetwork.gatewayHomes, homeMap: homeNetwork.homeMap };
  const home = [A.peer.id, B.peer.id, C.peer.id];
  homeNetwork.homeOf = (id) => (home.includes(Number(id)) ? home.slice() : [Number(id)]);
  homeNetwork.gatewayHomes = () => [home, [D.peer.id]];
  homeNetwork.homeMap = () => new Map([...home.map((x) => [x, home]), [D.peer.id, [D.peer.id]]]);
  setTelemetry(A, tel(IP.A));
  setTelemetry(B, tel(IP.B));
  setTelemetry(C, tel(IP.C));
  setTelemetry(D, tel(IP.D));
});

after(() => { Object.assign(homeNetwork, real); teardown(); });

describe('step 3 first, then the failover', () => {
  it('before the switch-over: 409 ha_needs_on; A hands out alone (step 3)', async () => {
    await adminApi('put', A.peer.id, '/dhcp').send({ rangeStart: '198.51.100.100', rangeEnd: '198.51.100.199', reservationsChecked: true }).expect(200);
    await adminApi('post', A.peer.id, '/dhcp/prepare').expect(200);
    const r = await adminApi('put', A.peer.id, '/dhcp/ha').send({ standby: B.peer.id });
    assert.deepEqual([r.status, r.body.code], [409, 'ha_needs_on']);
    await adminApi('post', A.peer.id, '/dhcp/start').expect(200);
    const f = await config(A);
    assert.equal(f.mode, 'on');
    assert.equal(f.ha, undefined, 'one gateway: exactly as in step 3');
    assert.equal(await config(B), undefined);
    const v = (await adminApi('get', A.peer.id, '/dhcp').expect(200)).body.dhcp;
    assert.deepEqual([v.ha.role, v.ha.configured, v.ha.protected], ['primary', false, false]);
    assert.deepEqual(v.ha.candidates.map((c) => [c.id, c.ok]), [[B.peer.id, true], [C.peer.id, true]]);
  });

  it('only suitable gateways: no dhcp-ha / self-test failed / no fixed address / other router / address in the range / other home', async () => {
    const tryStandby = async (id) => (await adminApi('put', A.peer.id, '/dhcp/ha').send({ standby: id })).body.code;
    setTelemetry(B, tel(IP.B, { capabilities: ['platform-check', 'dhcp'] }));
    assert.equal(await tryStandby(B.peer.id), 'ha_not_capable');
    const t = tel(IP.B);
    t.platformCheck.dhcpHa = { ok: false, reason: 'no_hook', hints: [] };
    setTelemetry(B, t);
    assert.equal(await tryStandby(B.peer.id), 'ha_platform');
    const v = (await adminApi('get', A.peer.id, '/dhcp').expect(200)).body.dhcp;
    assert.deepEqual(v.ha.candidates.find((c) => c.id === B.peer.id).reasons, ['ha_platform']);
    setTelemetry(B, tel(IP.B, {}, { address: { ok: false, mode: 'dhcp_client', evidence: [], at: Date.now() } }));
    assert.equal(await tryStandby(B.peer.id), 'no_static');
    setTelemetry(B, tel(IP.B, { default_gateway_ip: '198.51.100.2' }));
    assert.equal(await tryStandby(B.peer.id), 'ha_other_net');
    setTelemetry(B, tel('198.51.100.150'));
    assert.equal(await tryStandby(B.peer.id), 'ha_self_in_range');
    setTelemetry(B, tel(IP.B));
    assert.equal(await tryStandby(D.peer.id), 'ha_not_in_home');
    assert.equal(await tryStandby(A.peer.id), 'ha_same', 'not itself');
    const r = await adminApi('put', A.peer.id, '/dhcp/ha').send({ backup: C.peer.id });
    assert.deepEqual([r.status, r.body.code], [400, 'ha_backup_needs_standby']);
    assert.equal(settings(A).ha, null, 'nothing stored');
  });

  it('standby + backup: every member gets features.dhcp with ha (same range, own address, partners), pending without certificates', async () => {
    const gen0 = settings(A).gen;
    const v = (await adminApi('put', A.peer.id, '/dhcp/ha').send({ standby: B.peer.id, backup: C.peer.id }).expect(200)).body.dhcp;
    assert.equal(v.ha.configured, true);
    assert.deepEqual(settings(A).ha.standby, { id: B.peer.id, self: IP.B });
    assert.ok(settings(A).gen > gen0);
    const [fa, fb, fc] = [await config(A), await config(B), await config(C)];
    assert.deepEqual([fa.ha.role, fb.ha.role, fc.ha.role], ['primary', 'standby', 'backup']);
    assert.deepEqual([fa.self, fb.self, fc.self], [IP.A, IP.B, IP.C]);
    assert.deepEqual(fb.range, fa.range);
    assert.deepEqual(fb.reservations, fa.reservations);
    assert.equal(fa.ha.port, 8647);
    assert.deepEqual(fa.ha.peers.map((p) => [p.name, p.ip, p.role, p.cert]), [
      [`gc-${A.peer.id}`, IP.A, 'primary', null], [`gc-${B.peer.id}`, IP.B, 'standby', null], [`gc-${C.peer.id}`, IP.C, 'backup', null]]);
    assert.ok(fa.ha.pending && fb.ha.pending && fc.ha.pending);
    assert.equal(await config(D), undefined, 'another home network is not touched');
  });

  it('certificates: stored once per gateway, a key is refused; then the primary is complete, the standby waits for the live primary', async () => {
    const bad = await gwReq('post', '/dhcp', A.apiToken).send({ events: [], ha: { cert: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n' } });
    assert.equal(bad.status, 400);
    await gwReq('post', '/dhcp', A.apiToken).send({ events: [], ha: { cert: 'kein Zertifikat' } }).expect(400);
    for (const [g, k] of [[A, 'a'], [B, 'b'], [C, 'c']]) {
      const r = (await gwReq('post', '/dhcp', g.apiToken).send({ events: [], ha: { cert: CERTS[k] } }).expect(200)).body;
      assert.match(r.ha.certSha256, /^[0-9a-f]{64}$/);
    }
    const fa = await config(A);
    assert.equal(fa.ha.pending, false);
    assert.ok(fa.ha.peers.every((p) => p.cert && p.cert.includes('BEGIN CERTIFICATE')));
    assert.ok(!JSON.stringify(fa).includes('PRIVATE'));
    assert.equal((await config(B)).ha.pending, true, 'the primary does not run with the hook yet');
    // A runs with the hook (partner-down: B not there yet) → B and C may start
    setTelemetry(A, tel(IP.A, {}, { mode: 'on', state: 'running', ...haState('partner-down') }));
    assert.equal((await config(B)).ha.pending, false);
    assert.equal((await config(C)).ha.pending, false);
  });

  it('the ha_state event of the primary is enough (before its next heartbeat)', async () => {
    setTelemetry(A, tel(IP.A, {}, { mode: 'on', state: 'running' }));
    dhcp._lastHaState.clear();
    assert.equal((await config(B)).ha.pending, true);
    await gwReq('post', '/dhcp', A.apiToken).send({ events: [{ id: 'a-1', kind: 'ha_state', at: Date.now(), state: 'partner-down', prev: 'waiting', role: 'primary' }] }).expect(200);
    assert.equal((await config(B)).ha.pending, false);
    assert.equal(activity('dhcp_ha_takeover').length, 0, 'a primary starting alone is no takeover');
  });

  it('view: both hot-standby → protected, sync ok with time and clock difference', async () => {
    const now = Date.now();
    setTelemetry(A, tel(IP.A, {}, { mode: 'on', state: 'running', ...haState('hot-standby', { partner: { state: 'hot-standby', inTouch: true, age: 2 }, beat: { reachable: true, ok: true, skewS: 0.2, at: now } }) }));
    setTelemetry(B, tel(IP.B, {}, { mode: 'on', state: 'running', ...haState('hot-standby', { role: 'standby', serving: false, syncAt: now - 60_000, partner: { state: 'hot-standby', inTouch: true, age: 1 }, beat: { reachable: true, ok: true, skewS: -0.2, at: now } }) }));
    setTelemetry(C, tel(IP.C, {}, { mode: 'on', state: 'running', ...haState('backup', { role: 'backup', serving: false }) }));
    const v = (await adminApi('get', A.peer.id, '/dhcp').expect(200)).body.dhcp;
    assert.equal(v.ha.protected, true);
    assert.deepEqual([v.ha.sync.state, v.ha.sync.contactAgeS, v.ha.sync.skewS], ['ok', 1, -0.2]);
    assert.ok(v.ha.sync.at);
    assert.deepEqual(v.ha.members.map((m) => [m.role, m.state, m.certKnown]), [['primary', 'hot-standby', true], ['standby', 'hot-standby', true], ['backup', 'backup', true]]);
    assert.deepEqual(v.ha.serving, { id: A.peer.id, name: 'NAS eins', role: 'primary' });
    assert.equal(v.ha.backup.canActivate, false);
    assert.equal(v.ha.backup.why, 'partners_online');
    // a gateway back after an outage: the pool failback keeps `alive` 0 during its cooldown although the
    // heartbeats are fresh again — for the DHCP failover it is online (its Kea state is current)
    db.prepare('UPDATE gateway_meta SET alive = 0, went_down_at = ?, recovered_first_hb_at = ?, last_seen_at = ? WHERE peer_id = ?').run(now - 5 * 60_000, now - 10_000, now, B.peer.id);
    const vc = (await adminApi('get', A.peer.id, '/dhcp').expect(200)).body.dhcp;
    assert.deepEqual([vc.ha.protected, vc.ha.sync.state, vc.ha.members[1].online], [true, 'ok', true]);
    assert.equal(vc.ha.backup.why, 'partners_online', 'no backup button while the standby still sends heartbeats');
    db.prepare('UPDATE gateway_meta SET alive = 1, went_down_at = NULL, recovered_first_hb_at = NULL WHERE peer_id = ?').run(B.peer.id);
    const vb = (await adminApi('get', B.peer.id, '/dhcp').expect(200)).body.dhcp;
    assert.deepEqual([vb.ha.role, vb.ha.primaryId], ['standby', A.peer.id]);
    // DNS auto: the DNS filters of both active partners when on, else the home router
    assert.deepEqual((await config(B)).dns, { mode: 'router', servers: [] });
  });
});

describe('notices', () => {
  it('taken over (standby partner-down after hot-standby) / partner back / sync disturbed / fine again — never an address', async () => {
    const now = Date.now();
    const post = (g, events) => gwReq('post', '/dhcp', g.apiToken).send({ events }).expect(200);
    await post(B, [{ id: 'b-1', kind: 'ha_state', at: now - 3000, state: 'partner-down', prev: 'hot-standby', role: 'standby' }]);
    await post(B, [{ id: 'b-2', kind: 'ha_state', at: now - 2000, state: 'hot-standby', prev: 'partner-down', role: 'standby' }]);
    await post(A, [{ id: 'a-2', kind: 'ha_trouble', at: now - 1000, reason: 'clock', role: 'primary' }, { id: 'a-3', kind: 'ha_ok', at: now, was: 'clock' }]);
    await post(B, [{ id: 'b-3', kind: 'ha_split', at: now, role: 'standby' }]);
    const take = activity('dhcp_ha_takeover');
    assert.equal(take.length, 1);
    const push = JSON.parse(take[0].details).push;
    assert.match(push.body, /NAS zwei/);
    assert.match(push.body, /NAS eins/);
    assert.equal(activity('dhcp_ha_back').length, 1);
    assert.equal(activity('dhcp_ha_trouble').length, 2);
    assert.equal(activity('dhcp_ha_ok').length, 1);
    const all = db.prepare("SELECT details FROM activity_log WHERE event_type LIKE 'dhcp_ha_%'").all().map((r) => JSON.parse(r.details).push);
    assert.ok(!JSON.stringify(all).includes('198.51.100'));
    const rules = require('../src/services/notify/rules');
    assert.deepEqual(rules.eventForType('dhcp_ha_takeover'), { eventId: 'dhcp_ha', group: 'network', topic: 'network' });
    assert.equal(rules.get('dhcp_ha').priority, 'high');
    assert.ok(rules.RECOVERY_TYPES.has('dhcp_ha_back') && rules.RECOVERY_TYPES.has('dhcp_ha_ok'));
    const evs = (await adminApi('get', B.peer.id, '/dhcp/events').expect(200)).body.events;
    assert.ok(evs.some((e) => e.kind === 'ha_state' && e.data.state === 'partner-down' && e.data.prev === 'hot-standby'));
  });

  it('unreachable watch with two partners: primary gone alone → no "ohne Server"; both gone → once', () => {
    dhcp._down.clear();
    const old = Date.now() - 6 * 60 * 1000;
    db.prepare('UPDATE gateway_meta SET alive = 0, last_seen_at = ? WHERE peer_id = ?').run(old, A.peer.id);
    assert.deepEqual(dhcp.tick().filter((x) => x.type === 'dhcp_down'), [], 'the standby still hands out');
    db.prepare('UPDATE gateway_meta SET alive = 0, last_seen_at = ? WHERE peer_id = ?').run(old, B.peer.id);
    assert.deepEqual(dhcp.tick().map((x) => x.type), ['dhcp_down']);
    db.prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ? WHERE peer_id IN (?, ?)').run(Date.now(), A.peer.id, B.peer.id);
    assert.deepEqual(dhcp.tick().map((x) => x.type), ['dhcp_ok']);
  });

  it('both online but the channel is blocked for 2 minutes → "Abgleich gestört" (channel) once; fine → all-clear', () => {
    dhcp._channel.clear();
    const t0 = Date.now();
    setTelemetry(B, tel(IP.B, {}, { mode: 'on', state: 'running', ...haState('partner-down', { role: 'standby', beat: { reachable: false, ok: false, error: 'timeout', at: t0 } }) }));
    assert.deepEqual(dhcp.tick(t0).filter((x) => x.type.startsWith('dhcp_ha')), []);
    assert.deepEqual(dhcp.tick(t0 + dhcp.CHANNEL_TROUBLE_MS + 1000).map((x) => x.type), ['dhcp_ha_trouble']);
    assert.deepEqual(dhcp.tick(t0 + dhcp.CHANNEL_TROUBLE_MS + 2000), [], 'once');
    setTelemetry(B, tel(IP.B, {}, { mode: 'on', state: 'running', ...haState('hot-standby', { role: 'standby', beat: { reachable: true, ok: true, skewS: 0.1, at: t0 } }) }));
    assert.deepEqual(dhcp.tick(t0 + dhcp.CHANNEL_TROUBLE_MS + 3000).map((x) => x.type), ['dhcp_ha_ok']);
    const last = activity('dhcp_ha_trouble').pop();
    assert.match(JSON.parse(last.details).push.body, /8647/);
  });
});

describe('backup button and access', () => {
  it('backup only when primary AND standby are gone for 2 minutes and the backup is online; then the roles swap', async () => {
    let r = await adminApi('post', A.peer.id, '/dhcp/ha/activate-backup');
    assert.deepEqual([r.status, r.body.code], [409, 'ha_partners_online']);
    const now = Date.now();
    db.prepare('UPDATE gateway_meta SET alive = 0, last_seen_at = ? WHERE peer_id IN (?, ?)').run(now - 100_000, A.peer.id, B.peer.id);
    r = await adminApi('post', A.peer.id, '/dhcp/ha/activate-backup');
    assert.equal(r.body.code, 'ha_too_soon');
    const v0 = (await adminApi('get', A.peer.id, '/dhcp').expect(200)).body.dhcp;
    assert.deepEqual([v0.ha.backup.canActivate, v0.ha.backup.why], [false, 'too_soon']);
    db.prepare('UPDATE gateway_meta SET alive = 0, last_seen_at = ? WHERE peer_id IN (?, ?)').run(now - 3 * 60 * 1000, A.peer.id, B.peer.id);
    db.prepare('UPDATE gateway_meta SET alive = 0, last_seen_at = ? WHERE peer_id = ?').run(now - 3 * 60 * 1000, C.peer.id);
    assert.equal((await adminApi('post', A.peer.id, '/dhcp/ha/activate-backup')).body.code, 'ha_backup_offline');
    db.prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ? WHERE peer_id = ?').run(now, C.peer.id);
    const sw = (await adminApi('post', A.peer.id, '/dhcp/ha/activate-backup').expect(200)).body;
    assert.deepEqual(sw.swapped, { primary: C.peer.id, standby: A.peer.id, backup: B.peer.id });
    assert.equal(settings(C).stage, 'on');
    assert.equal(settings(C).net.self, IP.C);
    assert.deepEqual(settings(C).ha.standby, { id: A.peer.id, self: IP.A });
    assert.equal(settings(A).stage, 'off');
    const [fa, fc] = [await config(A), await config(C)];
    assert.deepEqual([fc.ha.role, fa.ha.role, (await config(B)).ha.role], ['primary', 'standby', 'backup']);
    assert.equal(fa.self, IP.A);
    assert.deepEqual(fc.range, fa.range, 'same settings');
    assert.equal(activity('dhcp_ha_backup').length, 1);
  });

  it('the gateway that hands out is away: its partners stay as they are, for one of them does it now', async () => {
    const was = settings(C).ha;
    db.prepare('UPDATE gateway_meta SET alive = 0, last_seen_at = ? WHERE peer_id = ?').run(Date.now() - 600000, C.peer.id);
    for (const body of [{ standby: null, backup: null }, { standby: was.standby.id, backup: null }, { standby: was.backup.id, backup: was.standby.id }]) {
      const r = await adminApi('put', C.peer.id, '/dhcp/ha').send(body);
      assert.deepEqual([r.status, r.body.code], [409, 'ha_first_offline'], JSON.stringify(body));
      const f = await adminApi('put', C.peer.id, '/features').send({ dhcp: { ha: body } });
      assert.deepEqual([f.status, f.body.code], [409, 'ha_first_offline']);
    }
    assert.deepEqual(settings(C).ha, was);
    await adminApi('put', C.peer.id, '/dhcp/ha').send({ standby: was.standby.id, backup: was.backup.id }).expect(200);
  });

  it('a partner whose address was left out of the range takes over: everything can still be changed', async () => {
    const put = async (body) => { const r = await adminApi('put', C.peer.id, '/dhcp').send(body); return r.status === 200 ? 'ok' : r.body.code; };
    const features = require('../src/services/gatewayFeatures');
    const was = settings(C);
    // as if it had been set up by the one before: C itself stands in the range, left out
    features.writeDhcp(C.peer.id, { ...was, rangeStart: '198.51.100.10', rangeEnd: '198.51.100.60', excludes: [{ start: IP.A, end: IP.C }] }, {});
    assert.equal(await put({ leaseNewH: 9 }), 'ok');
    assert.equal(await put({ reservations: [...was.reservations, { mac: '00:00:5e:00:53:71', ip: '198.51.100.45' }] }), 'ok');
    assert.equal(await put({ excludes: [{ start: IP.A, end: IP.B }] }), 'self_in_range');
    features.writeDhcp(C.peer.id, was, {});
  });

  it('switching the failover off: the partners get no features.dhcp any more; the primary hands out alone', async () => {
    db.prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ? WHERE peer_id IN (?, ?, ?)').run(Date.now(), A.peer.id, B.peer.id, C.peer.id);
    await adminApi('put', C.peer.id, '/dhcp/ha').send({ standby: null, backup: null }).expect(200);
    assert.equal(settings(C).ha, null);
    assert.equal(await config(A), undefined);
    assert.equal(await config(B), undefined);
    const fc = await config(C);
    assert.equal(fc.mode, 'on');
    assert.equal(fc.ha, undefined);
    // the weak point is back: one gateway
    const v = (await adminApi('get', C.peer.id, '/dhcp').expect(200)).body.dhcp;
    assert.deepEqual([v.ha.configured, v.ha.protected], [false, false]);
  });

  it('addresses somebody keeps are not handed out a second time: another gateway, and the house failover', async () => {
    db.prepare('UPDATE gateway_meta SET alive = 1, last_seen_at = ?').run(Date.now());
    const put = async (body) => { const r = await adminApi('put', C.peer.id, '/dhcp').send(body); return r.status === 200 ? 'ok' : r.body.code; };
    const { rangeStart, rangeEnd, reservations } = settings(C);
    assert.equal(await put({ rangeStart: '198.51.100.20', rangeEnd: '198.51.100.21' }), 'gateway_in_range');
    assert.equal(await put({ rangeStart: '198.51.100.10', rangeEnd: '198.51.100.21', excludes: [{ start: '198.51.100.20', end: '198.51.100.21' }] }), 'ok', 'left out is fine');
    // one that gets its address by DHCP may have it from there
    const was = db.prepare('SELECT last_health FROM gateway_meta WHERE peer_id = ?').get(A.peer.id).last_health;
    setTelemetry(A, tel(IP.A, { platformCheck: {}, dhcp: undefined }));
    assert.equal(await put({ rangeStart: '198.51.100.20', rangeEnd: '198.51.100.20', excludes: [] }), 'ok');
    db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(was, A.peer.id);
    assert.equal(await put({ leaseNewH: 7 }), 'ok', 'what is there already holds nobody up');
    assert.equal(await put({ rangeStart, rangeEnd }), 'ok');
    const mac = '00:00:5e:00:53:77';
    assert.equal(await put({ reservations: [...reservations, { mac, ip: IP.A }] }), 'reservation_gateway');
    const seen = (m, at) => db.prepare("INSERT INTO netwatch_devices (peer_id, mac, ip, status, first_seen, last_seen, created_at) VALUES (?, ?, ?, 'known', 1, ?, 1)").run(A.peer.id, m, IP.A, at);
    const now = Date.now();
    const mine = { reservations: [...reservations, { mac, ip: IP.A }] };
    const again = () => adminApi('put', C.peer.id, '/dhcp').send({ reservations }).expect(200);
    seen(mac, 1);
    assert.equal(await put(mine), 'reservation_gateway', 'seen there long ago');
    db.prepare('UPDATE netwatch_devices SET last_seen = ? WHERE mac = ?').run(now - 60000, mac);
    assert.equal(await put(mine), 'ok', 'the gateway itself');
    await again();
    seen('00:00:5e:00:53:78', now);
    assert.equal(await put(mine), 'reservation_gateway', 'somebody else was seen there since');
    db.prepare("DELETE FROM netwatch_devices WHERE mac LIKE '00:00:5e:00:53:7%'").run();
    // the network watch knows nothing: the lease says who has it
    const kept = db.prepare('SELECT data FROM dhcp_leases WHERE peer_id = ?').get(C.peer.id);
    const lease = (expires) => db.prepare('INSERT INTO dhcp_leases (peer_id, at, started_at, data, updated_at) VALUES (?, 1, 1, ?, 1) ON CONFLICT(peer_id) DO UPDATE SET data = excluded.data').run(C.peer.id, JSON.stringify([{ mac, ip: IP.A, expires }]));
    lease(now - 1000);
    assert.equal(await put(mine), 'reservation_gateway', 'run out');
    lease(now + 3600000);
    assert.equal(await put(mine), 'ok');
    await again();
    if (kept) db.prepare('UPDATE dhcp_leases SET data = ? WHERE peer_id = ?').run(kept.data, C.peer.id); else db.prepare('DELETE FROM dhcp_leases WHERE peer_id = ?').run(C.peer.id);
    const features = require('../src/services/gatewayFeatures');
    features.writeHouse(C.peer.id, { ...features.get(C.peer.id).house, stage: 'on', vip: '198.51.100.240', members: [C.peer.id] }, {});
    assert.equal(await put({ reservations: [...reservations, { mac, ip: '198.51.100.240' }] }), 'reservation_house');
    assert.equal(await put({ rangeEnd: '198.51.100.245' }), 'house_in_range');
    assert.equal(await put({ rangeEnd: '198.51.100.245', excludes: [{ start: '198.51.100.240', end: '198.51.100.240' }] }), 'ok');
    // left out as we advise: it can be saved on the page of the house as well
    const house = require('../src/services/homeFailover');
    assert.deepEqual(house.vipProblems('198.51.100.240', C.peer.id, house.homeNet(C.peer.id), now, '198.51.100.240'), []);
    assert.deepEqual(house.vipProblems('198.51.100.241', C.peer.id, house.homeNet(C.peer.id)), ['vip_in_range']);
    await adminApi('put', C.peer.id, '/dhcp').send({ rangeStart, rangeEnd, excludes: [] }).expect(200);
    features.writeHouse(C.peer.id, { ...features.get(C.peer.id).house, stage: 'off', vip: '', members: [] }, {});
    await adminApi('put', C.peer.id, '/dhcp').send({ reservations, leaseNewH: 12 }).expect(200);
  });

  it('a DNS server of its own keeps its place free: back to auto is refused when a gateway has it; the whole form may be sent', async () => {
    const put = async (body) => { const r = await adminApi('put', C.peer.id, '/dhcp').send(body); return r.status === 200 ? 'ok' : r.body.code; };
    const { rangeStart, rangeEnd, excludes, leaseKnownH, leaseNewH, dns } = settings(C);
    assert.equal(await put({ dns: 'custom', dnsServers: [IP.B], rangeStart: IP.B, rangeEnd: IP.B.replace(/\d+$/, '21') }), 'range_empty');
    assert.equal(await put({ dns: 'custom', dnsServers: [IP.B], rangeStart: '198.51.100.10', rangeEnd: '198.51.100.21', excludes: [{ start: IP.A, end: IP.A }] }), 'ok');
    assert.equal(await put({ dns: 'auto' }), 'gateway_in_range');
    await adminApi('put', C.peer.id, '/dhcp').send({ rangeStart, rangeEnd, excludes, dns }).expect(200);
    // it came into the range by itself: everything else can still be changed, also with the form that sends the range along
    const was = db.prepare('SELECT last_health FROM gateway_meta WHERE peer_id = ?').get(A.peer.id).last_health;
    setTelemetry(A, tel('198.51.100.150'));
    assert.equal(await put({ rangeStart, rangeEnd, excludes, leaseKnownH, leaseNewH: 8, dns }), 'ok');
    assert.equal(await put({ rangeStart, rangeEnd, excludes: [{ start: '198.51.100.150', end: '198.51.100.150' }] }), 'ok');
    assert.equal(await put({ rangeStart, rangeEnd, excludes: [] }), 'gateway_in_range');
    db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(was, A.peer.id);
    await adminApi('put', C.peer.id, '/dhcp').send({ rangeStart, rangeEnd, excludes, leaseNewH, dns }).expect(200);
  });

  it('only admins: PUT /dhcp/ha and the backup button need an admin session; a gateway token is refused', async () => {
    const n = await supertest(app).put('/api/v1/gateways/' + C.peer.id + '/dhcp/ha').send({ standby: A.peer.id });
    assert.ok([401, 403].includes(n.status), String(n.status));
    const t = await supertest(app).post('/api/v1/gateways/' + C.peer.id + '/dhcp/ha/activate-backup').set('Authorization', 'Bearer ' + C.apiToken);
    assert.ok([401, 403].includes(t.status), String(t.status));
  });

  it('"Zurück an den Heimrouter" with failover: everything off for all members', async () => {
    await adminApi('put', C.peer.id, '/dhcp/ha').send({ standby: A.peer.id }).expect(200);
    assert.equal((await config(A)).ha.role, 'standby');
    await adminApi('post', C.peer.id, '/dhcp/stop').expect(200);
    assert.equal(settings(C).ha, null);
    assert.equal(await config(A), undefined);
    assert.equal(await config(C), undefined);
  });
});

describe('two gateways of one home hand out addresses', () => {
  const range = { rangeStart: '198.51.100.100', rangeEnd: '198.51.100.199', excludes: [] };
  const step = (g, s) => adminApi('post', g.peer.id, `/dhcp/${s}`);
  const twice = async (g) => (await adminApi('get', g.peer.id, '/dhcp').expect(200)).body.dhcp.twice;
  const apart = () => { homeNetwork.homeOf = (id) => [Number(id)]; };
  const together = () => { const home = [A.peer.id, B.peer.id, C.peer.id]; homeNetwork.homeOf = (id) => (home.includes(Number(id)) ? home.slice() : [Number(id)]); };
  const told = () => db.prepare("SELECT event_type, details FROM activity_log WHERE event_type IN ('dhcp_twice', 'dhcp_ok') ORDER BY id").all().map((x) => [x.event_type, JSON.parse(x.details)]);

  it('prepared apart and then in one home: only one of them is switched on', async () => {
    for (const [g, ip] of [[A, IP.A], [B, IP.B], [C, IP.C]]) setTelemetry(g, tel(ip));
    apart();
    for (const g of [A, B]) { await adminApi('put', g.peer.id, '/dhcp').send(range).expect(200); await step(g, 'prepare').expect(200); }
    together();
    const no = await step(B, 'start');
    assert.deepEqual([no.status, no.body.code], [409, 'role_taken'], 'the other one is prepared');
    apart();
    await step(A, 'start').expect(200);
    together();
    assert.equal((await step(B, 'start')).status, 409, 'the other one is on');
    assert.deepEqual([settings(A).stage, settings(B).stage], ['on', 'prepare']);
    assert.deepEqual([await twice(A), await twice(B)], [[], []], 'one of them only');
    await adminApi('put', A.peer.id, '/dhcp').send({ leaseNewH: 5 }).expect(200);
  });

  it('both on already: each page names the other one, one notice, and the all-clear when one is off', async () => {
    db.prepare('DELETE FROM activity_log').run();
    apart();
    await step(B, 'start').expect(200);
    assert.deepEqual([dhcp.tick(), await twice(A)], [[], []], 'two homes');
    together();
    assert.deepEqual([await twice(A), await twice(B), await twice(C)], [[{ id: B.peer.id, name: 'NAS zwei', online: true, enabled: true, trouble: false }], [{ id: A.peer.id, name: 'NAS eins', online: true, enabled: true, trouble: false }], []]);
    setTelemetry(B, tel(IP.B), 0, Date.now() - 600000);
    assert.equal((await twice(A))[0].online, false);
    setTelemetry(B, tel(IP.B));
    assert.deepEqual(dhcp.tick(), [{ peerId: A.peer.id, type: 'dhcp_twice' }]);
    assert.deepEqual(dhcp.tick(), [], 'once');
    apart(); // not seen together for a moment
    assert.deepEqual(dhcp.tick(), []);
    together();
    assert.deepEqual(dhcp.tick(), []);
    const [[type, d]] = told();
    assert.deepEqual([type, d.dhcpKey], ['dhcp_twice', 'twice']);
    assert.match(d.push.body, /NAS eins.*NAS zwei/);
    assert.deepEqual(require('../src/services/notify/rules').eventForType('dhcp_twice').eventId, 'dhcp_alarm');
    // both can still be set up, and one switched off
    await adminApi('put', B.peer.id, '/dhcp').send({ leaseNewH: 6 }).expect(200);
    setTelemetry(B, tel(IP.B, {}, { mode: 'on', state: 'running' }));
    await step(B, 'stop').expect(200);
    assert.deepEqual(dhcp.tick(), [], 'it has not taken that over yet');
    setTelemetry(B, tel(IP.B, {}, { mode: 'off' }), 0, settings(B).stageAt - 1);
    assert.deepEqual(dhcp.tick(), [], 'what it said before counts for nothing');
    // what it was told, and no word of the service about what Kea does
    for (const x of [{ service: 'stale', state: null, kea: null, serviceGen: null }, { service: 'missing', kea: null }, { kea: { version: '2.6.5', running: true }, state: 'stopping' }, { state: 'stopping', serviceGen: 3 }]) {
      setTelemetry(B, tel(IP.B, {}, x), 1, settings(B).stageAt + 1);
      assert.deepEqual(dhcp.tick(), [], JSON.stringify(x));
    }
    setTelemetry(B, tel(IP.B), 1, settings(B).stageAt + 1);
    assert.deepEqual(dhcp.tick(), [{ peerId: A.peer.id, type: 'dhcp_ok' }]);
    assert.deepEqual([dhcp.tick(), told().length, await twice(A)], [[], 2, []]);
  });

  const TWO = { stage: 'on', rangeStart: '198.51.100.100', rangeEnd: '198.51.100.199', gen: 1, stageAt: 1, net: { subnet: '198.51.100.0/24', router: '198.51.100.1', self: '198.51.100.20' } };
  const stage = (g, v) => db.prepare("INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, 1) ON CONFLICT(peer_id) DO UPDATE SET settings = excluded.settings").run(g.peer.id, JSON.stringify({ dhcp: { ...TWO, stage: v, stageAt: Date.now() - 1000 } }));
  const kinds = () => dhcp.tick().filter((x) => /twice|ok/.test(x.type)).map((x) => x.type);
  const keysOf = () => db.prepare("SELECT details FROM activity_log WHERE event_type IN ('dhcp_twice', 'dhcp_ok') ORDER BY id").all().map((x) => JSON.parse(x.details).twice);
  const clear = () => { db.prepare("DELETE FROM settings WHERE key = 'dhcp_twice'").run(); db.prepare('DELETE FROM activity_log').run(); for (const [g, ip] of [[A, IP.A], [B, IP.B], [C, IP.C]]) { setTelemetry(g, tel(ip, {}, { mode: 'on', state: 'running' })); stage(g, 'off'); } together(); };

  it('one that is deleted goes on: over when the one that is left has looked and sees nobody; under the same notice', async () => {
    clear();
    const E = await require('../src/services/gateways').createGateway({ name: 'Bald weg' });
    const home = [E.peer.id, A.peer.id];
    homeNetwork.homeOf = (id) => (home.includes(Number(id)) ? home.slice() : [Number(id)]);
    stage(E, 'on'); stage(A, 'on');
    assert.deepEqual(kinds(), ['dhcp_twice']);
    db.prepare('DELETE FROM peers WHERE id = ?').run(E.peer.id);
    assert.deepEqual([kinds(), kinds()], [[], []], 'not over');
    const look = (at, seen) => setTelemetry(A, tel(IP.A, {}, { mode: 'on', state: 'running', foreign: { seen, alarm: seen, count: 0, at: null, checkedAt: at, servers: [] } }));
    for (const [at, seen, n] of [[Date.now() - 60000, false, 0], [Date.now() + 60000, true, 0], [Date.now() + 60000, false, 1]]) { look(at, seen); assert.equal(kinds().length, n); }
    const [first, last] = keysOf();
    assert.ok(first === last && first > 0);
    await new Promise((r) => { setTimeout(r, 100); });
    const notes = db.prepare("SELECT event_type, collapse_key FROM notifications WHERE collapse_key LIKE 'dhcp-twice:%' ORDER BY id").all();
    assert.ok(notes.length && notes.at(-1).collapse_key === `dhcp-twice:${first}`, JSON.stringify(notes));
    together();
  });

  it('all of them deleted: it ends, and says that nobody can tell', async () => {
    clear();
    const make = (name) => require('../src/services/gateways').createGateway({ name });
    const two = [await make('Weg eins'), await make('Weg zwei')];
    const home = two.map((g) => g.peer.id);
    homeNetwork.homeOf = (id) => (home.includes(Number(id)) ? home.slice() : [Number(id)]);
    two.forEach((g) => stage(g, 'on'));
    assert.deepEqual(kinds(), ['dhcp_twice']);
    for (const id of home) db.prepare('DELETE FROM peers WHERE id = ?').run(id);
    assert.deepEqual([kinds(), kinds()], [['dhcp_ok'], []]);
    const d = JSON.parse(db.prepare("SELECT details FROM activity_log WHERE event_type = 'dhcp_ok' ORDER BY id DESC").get().details);
    assert.deepEqual([d.twice, d.kind], [home[0], 'twice_gone']);
    together();
  });

  it('a third one, one for another, and two pairs that become one home: one notice goes on, one all-clear', () => {
    clear();
    stage(A, 'on'); stage(B, 'on');
    assert.deepEqual(kinds(), ['dhcp_twice']);
    stage(A, 'off'); stage(C, 'on'); // somebody else steps in, in the same minute
    assert.deepEqual(kinds(), ['dhcp_twice']);
    stage(A, 'on');
    assert.deepEqual(kinds(), ['dhcp_twice']);
    assert.match(JSON.parse(db.prepare("SELECT details FROM activity_log WHERE event_type = 'dhcp_twice' ORDER BY id DESC").get().details).push.title, /^3 /);
    const of = (...list) => { homeNetwork.homeOf = (id) => list.find((x) => x.includes(Number(id))) || [Number(id)]; };
    clear();
    for (const g of [A, B, C, D]) { setTelemetry(g, tel(IP.A, {}, { mode: 'on', state: 'running' })); stage(g, 'on'); }
    of([A.peer.id, B.peer.id], [C.peer.id, D.peer.id]);
    assert.deepEqual(kinds(), ['dhcp_twice', 'dhcp_twice']);
    of([A.peer.id, B.peer.id, C.peer.id, D.peer.id]);
    assert.deepEqual([kinds(), kinds()], [['dhcp_twice'], []]);
    for (const g of [B, C, D]) { stage(g, 'off'); setTelemetry(g, tel(IP.B)); }
    assert.deepEqual([kinds(), kinds()], [['dhcp_ok'], []]);
    clear();
    stage(D, 'off'); setTelemetry(D, tel(IP.D));
  });

  it('a deactivated one counts, and is said to be', async () => {
    clear();
    stage(A, 'on'); stage(B, 'on');
    db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(B.peer.id);
    setTelemetry(B, tel(IP.B, {}, { mode: 'on', state: 'failed' }));
    assert.deepEqual((await twice(A)).map((x) => [x.enabled, x.trouble]), [[false, true]]);
    db.prepare('UPDATE peers SET enabled = 1 WHERE id = ?').run(B.peer.id);
    clear();
    for (const [g, ip] of [[A, IP.A], [B, IP.B], [C, IP.C]]) { setTelemetry(g, tel(ip)); db.prepare('DELETE FROM gateway_features WHERE peer_id = ?').run(g.peer.id); }
    await adminApi('put', A.peer.id, '/dhcp').send(range).expect(200);
    for (const s of ['prepare', 'start']) await step(A, s).expect(200);
  });

  it('partners of the failover are meant to do it together', async () => {
    await adminApi('put', A.peer.id, '/dhcp/ha').send({ standby: B.peer.id, backup: C.peer.id }).expect(200);
    assert.deepEqual([await twice(A), await twice(B), dhcp.tick().filter((x) => x.type === 'dhcp_twice')], [[], [], []]);
    await step(A, 'stop').expect(200);
  });
});

describe('the partner becomes the first gateway', () => {
  const range = { rangeStart: '198.51.100.100', rangeEnd: '198.51.100.199', excludes: [], reservations: [{ mac: '00:00:5e:00:53:98', ip: '198.51.100.60', name: 'Drucker' }] };
  const view = async (g) => (await adminApi('get', g.peer.id, '/dhcp').expect(200)).body.dhcp;
  const take = (g, body) => adminApi('post', g.peer.id, '/dhcp/ha/take-over').send(body || {});
  const impact = async (g) => (await agent.get(`/api/v1/peers/${g.peer.id}/delete-impact`).expect(200)).body;
  const pair = (b) => setTelemetry(B, tel(IP.B, {}, { mode: 'on', state: 'running', ...haState(b, { role: 'standby', serving: b === 'partner-down' }) }));
  const gone = () => setTelemetry(A, tel(IP.A, {}, { mode: 'on', state: 'running', ...haState('hot-standby') }), 0, Date.now() - 900000);
  const start = async (backup = null) => {
    for (const [g, ip] of [[A, IP.A], [B, IP.B], [C, IP.C]]) { setTelemetry(g, tel(ip)); await adminApi('post', g.peer.id, '/dhcp/stop'); }
    await adminApi('put', A.peer.id, '/dhcp').send(range).expect(200);
    for (const s of ['prepare', 'start']) await adminApi('post', A.peer.id, `/dhcp/${s}`).expect(200);
    await adminApi('put', A.peer.id, '/dhcp/ha').send({ standby: B.peer.id, backup }).expect(200);
    setTelemetry(A, tel(IP.A, {}, { mode: 'on', state: 'running', ...haState('hot-standby') }));
    pair('hot-standby');
  };

  it('only while the first one is offline and the partner does it', async () => {
    await start(C.peer.id);
    assert.deepEqual([(await view(A)).ha.takeOver.can, (await view(A)).ha.takeOver.why], [false, 'first_online']);
    assert.deepEqual([(await take(A)).status, (await take(A)).body.code], [409, 'ha_first_online']);
    gone();
    // the server does not reach the first one, its partner still does: both would hand out
    assert.equal((await view(A)).ha.takeOver.why, 'partner_waits');
    assert.equal((await take(A)).body.code, 'ha_partner_waits');
    pair('partner-down');
    const t = (await view(A)).ha.takeOver;
    assert.deepEqual(t, { can: true, why: null, id: B.peer.id, name: 'NAS zwei', reservations: 1 });
    setTelemetry(B, tel(IP.B, {}, { mode: 'on', state: 'running', ...haState('partner-down', { role: 'standby', serving: true }) }), 0, Date.now() - 900000);
    assert.equal((await view(A)).ha.takeOver.why, 'partner_offline');
    assert.equal((await take(A)).body.code, 'ha_partner_offline');
  });

  it('range and fixed addresses move along; the old one stands by when it is back', async () => {
    pair('partner-down');
    db.prepare('DELETE FROM activity_log').run();
    const r = (await take(A).expect(200)).body;
    assert.deepEqual(r.swapped, { primary: B.peer.id, standby: A.peer.id, backup: C.peer.id });
    const [a, b] = [settings(A), settings(B)];
    assert.deepEqual([a.stage, a.ha, b.stage, b.net.self, b.rangeStart, b.reservations.length], ['off', null, 'on', IP.B, '198.51.100.100', 1]);
    assert.deepEqual([b.ha.standby, b.ha.backup], [{ id: A.peer.id, self: IP.A }, { id: C.peer.id, self: IP.C }]);
    const roles = async () => Promise.all([A, B, C].map(async (g) => { const c = await config(g); return c && [c.ha.role, c.ha.peers.find((p) => p.role === 'primary').name]; }));
    const [pa, pb] = [`gc-${A.peer.id}`, `gc-${B.peer.id}`];
    // the old one may come back at any moment with what it knew: until it says that it stopped, its partner stays its partner
    assert.deepEqual(await roles(), [['standby', pb], ['standby', pa], ['backup', pa]]);
    assert.equal((await config(A)).ha.pending, true, 'and the old one waits');
    assert.equal((await config(B)).reservations[0].ip, '198.51.100.60');
    await adminApi('put', B.peer.id, '/dhcp').send({ leaseNewH: 9 }).expect(200);
    assert.deepEqual([(await config(B)).leaseNewS, (await roles())[1]], [9 * 3600, ['standby', pa]], 'a change goes there all the same');
    setTelemetry(A, tel(IP.A, {}, { mode: 'on', state: 'running', kea: { version: '2.6.5', running: true }, ...haState('hot-standby') }));
    dhcp.tick();
    assert.deepEqual((await roles())[1], ['standby', pa], 'back with the old settings: it still does it');
    setTelemetry(A, tel(IP.A, {}, { mode: 'on', state: 'prepared', kea: { version: '2.6.5', running: false }, ...haState(null, { role: 'standby', pending: true, active: false, serving: false }) }));
    dhcp.tick();
    assert.deepEqual(await roles(), [['standby', pb], ['primary', pb], ['backup', pb]]);
    assert.equal(settings(B).hold, null);
    assert.deepEqual(dhcp.tick().filter((x) => x.type === 'dhcp_twice'), []);
    assert.equal((await take(A)).body.code, 'ha_off', 'not twice');
  });

  it('before deleting: the old one leaves, and has to say that it stopped', async () => {
    await start();
    assert.deepEqual((await impact(A)).takeOver, { can: true, why: null, id: B.peer.id, name: 'NAS zwei', reservations: 1, online: true });
    const r = (await take(A, { leave: true }).expect(200)).body;
    assert.deepEqual(r.swapped, { primary: B.peer.id, standby: null, backup: null });
    assert.deepEqual([settings(B).stage, settings(B).ha, settings(A).stage], ['on', null, 'off']);
    assert.equal(await config(A), undefined, 'it is told to stop');
    assert.deepEqual([(await config(B)).ha.role, (await config(B)).ha.peers[0].name], ['standby', `gc-${A.peer.id}`], 'its partner starts nothing on its own before');
    assert.deepEqual([(await impact(A)).dhcp, (await impact(A)).dhcpRuns], [null, true]);
    setTelemetry(A, tel(IP.A, {}, { mode: 'off', state: 'stopping', kea: { version: '2.6.5', running: true } }));
    assert.equal((await impact(A)).dhcpRuns, true);
    dhcp.tick();
    assert.ok((await config(B)).ha, 'still');
    db.prepare('DELETE FROM activity_log').run();
    await gwReq('post', '/dhcp', A.apiToken).send({ events: [{ id: 'old-stop', kind: 'stopped', at: settings(A).stageAt - 1000, why: 'off' }] }).expect(200);
    assert.ok((await config(B)).ha, 'one from before says nothing');
    await gwReq('post', '/dhcp', A.apiToken).send({ events: [{ id: 'new-stop', kind: 'stopped', at: Date.now(), why: 'off' }] }).expect(200);
    assert.equal((await config(B)).ha, undefined, 'it stopped: the other one goes on alone');
    assert.equal(activity('dhcp_stopped').length, 0, 'the home router is not asked for, whatever its clock says');
    // what the gateway was told, without a word of the service
    setTelemetry(A, tel(IP.A, {}, { service: 'stale', state: null, kea: null, serviceGen: null }));
    dhcp.tick();
    assert.equal((await impact(A)).dhcpRuns, true, 'perhaps it still runs');
    setTelemetry(A, tel(IP.A));
    assert.equal((await impact(A)).dhcpRuns, false);
    dhcp.tick();
    setTelemetry(A, tel(IP.A, {}, { service: 'stale', state: null, kea: null, serviceGen: null }));
    assert.equal((await impact(A)).dhcpRuns, false, 'it had said it');
    // who does it now, by its own word
    const by = async (x, alive = 1) => { setTelemetry(B, tel(IP.B, {}, x), alive, alive ? Date.now() : Date.now() - 900000); return (await impact(A)).dhcpBy; };
    const runs = { mode: 'on', state: 'running', kea: { version: '2.6.5', running: true } };
    assert.deepEqual([await by(runs), await by({ ...runs, ...haState('hot-standby', { role: 'standby', serving: false }) }), await by({ ...runs, ...haState('partner-down', { role: 'standby', serving: true }) })], [[B.peer.id], [], [B.peer.id]]);
    assert.deepEqual([await by(runs, 0), await by({ ...runs, service: 'stale' }), await by({ ...runs, state: 'blocked_foreign', kea: { running: false } })], [[], [], []]);
  });

  it('before deleting one that is offline: the third gateway stands by then', async () => {
    await start(C.peer.id);
    gone();
    assert.equal((await impact(A)).takeOver, null, 'the partner does not do it yet');
    pair('partner-down');
    assert.equal((await impact(A)).takeOver.online, false);
    assert.deepEqual((await take(A, { leave: true }).expect(200)).body.swapped, { primary: B.peer.id, standby: C.peer.id, backup: null });
    assert.deepEqual([settings(B).ha.standby.id, settings(B).ha.backup, (await config(C)).ha.role], [C.peer.id, null, 'backup']);
    setTelemetry(A, tel(IP.A, {}, { service: 'stale', state: null, kea: null, serviceGen: null }));
    dhcp.tick();
    assert.equal((await config(B)).ha.role, 'standby', 'back, and its service says nothing');
    gone();
    // the old one is silent for ever: over when it is deleted
    dhcp.tick();
    assert.equal((await config(B)).ha.role, 'standby');
    db.pragma('foreign_keys = OFF');
    db.prepare('UPDATE peers SET id = ? WHERE id = ?').run(999999, A.peer.id);
    dhcp.noteEnded([]);
    db.prepare('UPDATE peers SET id = ? WHERE id = ?').run(A.peer.id, 999999);
    db.pragma('foreign_keys = ON');
    assert.deepEqual([(await config(B)).ha.role, (await config(C)).ha.role], ['primary', 'standby']);
    await adminApi('post', B.peer.id, '/dhcp/stop').expect(200);
    setTelemetry(A, tel(IP.A));
  });

  it('another gateway of the home hands out addresses as well: the partner waits all the same', async () => {
    // B is the first one and C its partner; A, with a smaller number, hands out addresses too
    await start();
    await adminApi('post', A.peer.id, '/dhcp/stop').expect(200);
    await adminApi('put', B.peer.id, '/dhcp').send(range).expect(200);
    for (const s of ['prepare', 'start']) await adminApi('post', B.peer.id, `/dhcp/${s}`).expect(200);
    await adminApi('put', B.peer.id, '/dhcp/ha').send({ standby: C.peer.id, backup: null }).expect(200);
    const kept = db.prepare('SELECT settings FROM gateway_features WHERE peer_id = ?').get(A.peer.id).settings;
    const own = { ...settings(B), ha: null, net: { ...settings(B).net, self: IP.A } };
    db.prepare("UPDATE gateway_features SET settings = json_set(settings, '$.dhcp', json(?)) WHERE peer_id = ?").run(JSON.stringify(own), A.peer.id);
    assert.equal((await config(C)).ha.role, 'standby');
    setTelemetry(B, tel(IP.B, {}, { mode: 'on', state: 'running', ...haState('hot-standby') }), 0, Date.now() - 900000);
    setTelemetry(C, tel(IP.C, {}, { mode: 'on', state: 'running', ...haState('partner-down', { role: 'standby', serving: true, split: true }) }));
    assert.equal((await take(B)).body.code, 'ha_still_there', 'its partner sees it');
    setTelemetry(C, tel(IP.C, {}, { mode: 'on', state: 'running', ...haState('partner-down', { role: 'standby', serving: true }) }));
    await take(B).expect(200);
    assert.deepEqual([(await config(C)).ha.role, (await config(B)).ha.role, (await config(B)).ha.pending], ['standby', 'standby', true]);
    await adminApi('post', C.peer.id, '/dhcp/stop').expect(200);
    db.prepare('UPDATE gateway_features SET settings = ? WHERE peer_id = ?').run(kept, A.peer.id);
    for (const [g, ip] of [[A, IP.A], [B, IP.B], [C, IP.C]]) setTelemetry(g, tel(ip));
  });

  it('a partner that is not ready yet is not offered', async () => {
    await start();
    setTelemetry(B, tel(IP.B, {}, { mode: 'on', state: 'prepared', ...haState('waiting', { role: 'standby', pending: true, active: false, serving: false }) }));
    assert.equal((await impact(A)).takeOver, null);
    assert.equal((await take(A, { leave: true })).body.code, 'ha_partner_waits');
    await adminApi('post', A.peer.id, '/dhcp/stop').expect(200);
    assert.equal((await impact(A)).takeOver, null, 'nothing to take over');
  });
});

describe('the gateway that hands out the addresses is deleted', () => {
  const problems = async () => (await require('../src/services/dashboardProblems').list()).problems.filter((p) => p.kind === 'dhcp_nobody');
  const range = { rangeStart: '198.51.100.100', rangeEnd: '198.51.100.199' };
  const gateways = () => require('../src/services/gateways');
  const on = async (id, more = {}) => {
    await adminApi('put', id, '/dhcp').send({ ...range, excludes: [], ...more }).expect(200);
    for (const step of ['prepare', 'start']) await adminApi('post', id, `/dhcp/${step}`).expect(200);
  };
  const remove = (id) => agent.delete(`/api/v1/peers/${id}`).set('X-CSRF-Token', csrf).expect(200);
  const servers = (g, ip, at, list) => setTelemetry(g, tel(ip, { platformCheckRun: { at }, platformCheck: { ...tel(ip).platformCheck, dhcpServers: { ok: true, servers: list, count: list.length } } }));
  let home;
  const join = (...list) => { home = list; homeNetwork.homeOf = (id) => (home.includes(Number(id)) ? home.slice() : [Number(id)]); homeNetwork.gatewayHomes = () => [home]; homeNetwork.homeMap = () => new Map(home.map((x) => [x, home])); };

  it('said before, with what is lost; afterwards a warning until the self-test of another one finds the home router', async () => {
    join(A.peer.id, B.peer.id, C.peer.id);
    for (const [g, ip] of [[A, IP.A], [B, IP.B], [C, IP.C]]) setTelemetry(g, tel(ip));
    await on(A.peer.id, { reservations: [{ mac: '00:00:5e:00:53:99', ip: '198.51.100.60' }] });
    await adminApi('put', A.peer.id, '/dhcp/ha').send({ standby: B.peer.id, backup: null }).expect(200);
    const impact = async (id) => (await agent.get(`/api/v1/peers/${id}/delete-impact`).expect(200)).body.dhcp;
    const said = await impact(A.peer.id);
    assert.deepEqual([said.reservations, said.partners, said.house], [1, ['NAS zwei'], false]);
    assert.equal(await impact(B.peer.id), null);
    // one line for what is on there, and only for that
    const features = require('../src/services/gatewayFeatures');
    const goesOn = async (id) => (await agent.get(`/api/v1/peers/${id}/delete-impact`).expect(200)).body.goesOn;
    assert.deepEqual([await goesOn(A.peer.id), await goesOn(C.peer.id)], [['dhcp'], []]);
    features.set(C.peer.id, { wlanguard: { enabled: true } });
    require('../src/services/homeDns').setGeneral(C.peer.id, { enabled: true });
    features.writeHouse(A.peer.id, { ...features.get(A.peer.id).house, stage: 'on', vip: '198.51.100.240', members: [C.peer.id] }, {});
    assert.deepEqual([await goesOn(A.peer.id), await goesOn(C.peer.id)], [['dhcp', 'dns'], ['wlan', 'house', 'dns']]);
    setTelemetry(C, tel(IP.C, { features: { dns: { enabled: true, running: false, state: 'port_busy' } } }));
    assert.deepEqual(await goesOn(C.peer.id), ['wlan', 'house'], 'it says itself that it does not filter');
    setTelemetry(C, tel(IP.C));
    features.writeHouse(A.peer.id, { ...features.get(A.peer.id).house, stage: 'off', vip: '', members: [] }, {});
    require('../src/services/homeDns').setGeneral(C.peer.id, { enabled: false });
    // switched off it goes on with its old settings: said as well
    db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(A.peer.id);
    assert.ok(await impact(A.peer.id));
    db.prepare('UPDATE peers SET enabled = 1 WHERE id = ?').run(A.peer.id);
    assert.deepEqual(await problems(), []);
    assert.ok(await config(B), 'the partner has an order');
    await remove(A.peer.id);
    join(B.peer.id, C.peer.id);
    assert.equal(await config(B), undefined, 'and none any more');
    const [p] = await problems();
    assert.deepEqual([p.severity, p.gateway.name, p.href], ['warning', 'NAS eins', `/gateways#gw/${B.peer.id}/lte`]);
    // a self-test from before says nothing, one from after does; the server it finds may be the deleted gateway itself
    const router = [{ router: true, vendor: null }];
    for (const [at, list, n] of [[Date.now() - 1000, router, 1], [Date.now() + 3600000, [], 1], [Date.now() + 3600000, [{ router: false, vendor: null }], 1], [Date.now() + 3600000, router, 0]]) { servers(C, IP.C, at, list); assert.equal((await problems()).length, n); }
    setTelemetry(C, tel(IP.C));
    assert.equal(dhcp.nobody(Date.now() + 8 * 86400000).length, 0, 'not for ever');
  });

  it('over when somebody says so, and when a new device in its place does it, whatever number it has', async () => {
    const [p] = await problems();
    assert.equal((await agent.post('/api/v1/system/notices/dhcp-nobody/dismiss').set('X-CSRF-Token', csrf).send({ id: 1 })).status, 404);
    await agent.post('/api/v1/system/notices/dhcp-nobody/dismiss').set('X-CSRF-Token', csrf).send({ id: p.notice }).expect(200);
    assert.deepEqual(await problems(), []);
    const said = db.prepare("SELECT source, details FROM activity_log WHERE event_type = 'dhcp_nobody_done'").all().map((x) => [x.source, JSON.parse(x.details)]);
    assert.deepEqual(said, [['admin', { name: 'NAS eins', userId: db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id }]]);
    await on(B.peer.id);
    await remove(B.peer.id);
    join(C.peer.id);
    assert.deepEqual((await problems()).map((x) => x.gateway.name), ['NAS zwei']);
    const anew = await gateways().createGateway({ name: 'NAS neu' });
    setTelemetry(anew, tel(IP.B));
    // not known yet as one home with the other one: the same network and home router say it
    await on(anew.peer.id);
    assert.deepEqual(await problems(), []);
    await adminApi('post', anew.peer.id, '/dhcp/stop').expect(200);
    assert.equal((await problems()).length, 1);
    join(C.peer.id, anew.peer.id);
    db.prepare('UPDATE gateway_features SET settings = json_set(settings, ?, ?, ?, ?) WHERE peer_id = ?').run('$.dhcp.stage', 'on', '$.dhcp.stageAt', 1, anew.peer.id);
    assert.deepEqual(await problems(), [], 'it belongs to the home of today');
  });

  it('the home router does it already, or nobody is left who could tell: nothing stays in the list', async () => {
    const id = home[1];
    const g = { peer: { id } };
    db.prepare("DELETE FROM settings WHERE key = 'dhcp_nobody'").run();
    servers(g, IP.B, Date.now() + 1000, [{ router: true, vendor: null }]);
    await remove(id);
    join(C.peer.id);
    assert.deepEqual(await problems(), []);
    await on(C.peer.id);
    const batch = await agent.post('/api/v1/peers/batch').set('X-CSRF-Token', csrf).send({ action: 'delete', ids: [C.peer.id, D.peer.id] });
    assert.equal(batch.status, 200);
    assert.deepEqual(await problems(), []);
  });

  it('two homes at once: each has its own entry, and a newer look at the home counts more than an older self-test', async () => {
    db.prepare("DELETE FROM settings WHERE key = 'dhcp_nobody'").run();
    require('../src/services/license')._overrideForTest({ gateway_peers: 20 });
    const make = async (name, ip) => { const g = await gateways().createGateway({ name }); setTelemetry(g, tel(ip)); return g; };
    const [a, a2, b, b2] = [await make('Haus eins', '198.51.100.30'), await make('Haus eins Pi', '198.51.100.31'), await make('Haus zwei', '198.51.100.40'), await make('Haus zwei Pi', '198.51.100.41')];
    const homes = (...list) => { homeNetwork.homeOf = (id) => list.find((x) => x.includes(Number(id))) || [Number(id)]; homeNetwork.gatewayHomes = () => list; homeNetwork.homeMap = () => new Map(list.flatMap((h) => h.map((x) => [x, h]))); };
    homes([a.peer.id, a2.peer.id], [b.peer.id, b2.peer.id]);
    await on(a.peer.id);
    await on(b.peer.id);
    // the router was on at the self-test; looked at again since: nobody beside itself
    const at = Date.now() + 1000;
    setTelemetry(a, tel('198.51.100.30', { platformCheckRun: { at }, platformCheck: { ...tel('198.51.100.30').platformCheck, dhcpServers: { ok: true, servers: [{ router: true, vendor: null }], count: 1 } } },
      { mode: 'on', state: 'running', foreign: { seen: false, alarm: false, count: 0, at: null, checkedAt: at + 1000, servers: [] } }));
    await agent.post('/api/v1/peers/batch').set('X-CSRF-Token', csrf).send({ action: 'delete', ids: [a.peer.id, b.peer.id] }).expect(200);
    homes([a2.peer.id], [b2.peer.id]);
    const list = await problems();
    assert.deepEqual(list.map((x) => x.gateway.name).sort(), ['Haus eins', 'Haus zwei']);
    await agent.post('/api/v1/system/notices/dhcp-nobody/dismiss').set('X-CSRF-Token', csrf).send({ id: list.find((x) => x.gateway.name === 'Haus eins').notice }).expect(200);
    assert.deepEqual((await problems()).map((x) => x.gateway.name), ['Haus zwei']);
  });
});
