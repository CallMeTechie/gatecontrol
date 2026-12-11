'use strict';

// „Lastverteilung“ (step 6, docs/feature-house-failover.md §10): a second floating router address B. The switch only
// with two gateways that report routing + vip + house-lb and are online (a fresh heartbeat counts); address B checked
// like A and never A; the devices fixed on A or B (proposal alternating, per device changeable, new devices evenly);
// features.house.b with crossed priorities and preemptDelayS; features.dhcp.house.routerB + via; the status per
// address; „Adresse B übernommen von …“ / „wieder bei …“; the shared pot "Geräte" (block in the config pull, one notice);
// the fallback „Lastverteilung aus“ (DHCP: all on A, B stays until the devices on B renewed); admin only.
// Addresses from RFC 5737 only.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let app, agent, csrf, db, A, B, house, homeNetwork, real, hd;

const gwReq = (method, path, token) => supertest(app)[method]('/api/v1/gateway' + path).set('Authorization', 'Bearer ' + token);
const adminApi = (method, id, path) => agent[method]('/api/v1/gateways/' + id + path).set('X-CSRF-Token', csrf);
const IP = { A: '198.51.100.20', B: '198.51.100.21' };
const VIP = '198.51.100.10';
const VIPB = '198.51.100.11';
const DEV = { cam: '00:00:5e:00:53:01', gong: '00:00:5e:00:53:02', hub: '00:00:5e:00:53:03', alarm: '00:00:5e:00:53:05' };
const MB = 1024 * 1024;

function tel(ip, extra = {}, caps = ['house-failover', 'house-lb']) {
  return {
    gateway_version: '1.59.0', runtime: 'container', capabilities: ['netwatch', 'failover-uplink', 'platform-check', 'dhcp', 'dhcp-ha', ...caps],
    lan_ip: ip, default_gateway_ip: '198.51.100.1', lan_subnets: [{ iface: 'eth0', cidr: '198.51.100.0/24', primary: true }],
    platformCheck: {
      failoverUplink: { ok: true, reason: null, counter: 'iptables' },
      routing: { ok: true, reason: null, hints: [], backend: 'legacy', forward: 'on', policy: true },
      vip: { ok: true, reason: null, hints: [], keepalived: true, multicast: true },
      dhcp: { ok: true, reason: null, hints: [], port67: 'free', kea: true },
      address: { ok: true, reason: null, hints: [], mode: 'static', evidence: ['permanent'] },
    },
    dhcp: { service: 'ready', mode: 'off', gen: 0, applied: 0, problem: null, state: 'idle', address: { ok: true, mode: 'static', evidence: ['permanent'], at: Date.now() } },
    ...extra,
  };
}
function setTelemetry(g, t, alive = 1, seen = Date.now()) {
  db.prepare('UPDATE gateway_meta SET last_health = ?, alive = ?, last_seen_at = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: t }), alive, seen, g.peer.id);
}
const config = async (g) => (await gwReq('get', '/config', g.apiToken).expect(200)).body.features;
const activity = (type) => db.prepare('SELECT event_type, details FROM activity_log WHERE event_type = ? ORDER BY id').all(type);
const houseTel = (extra = {}) => ({ enabled: true, mode: 'on', gen: 1, state: 'active', role: 'backup', holds: false, path: 'lan', devices: 4, devBytes: [0, 0, 0, 0], bytes: { today: 0, month: 0 }, keepalived: { running: true, restarts: 0 }, hints: [], problem: null, lb: true, ...extra });
const vips = (a, b) => ({ vips: [{ name: 'A', role: a ? 'master' : 'backup', holds: a }, { name: 'B', role: b ? 'master' : 'backup', holds: b }] });
const ev = (g, events) => gwReq('post', '/uplink', g.apiToken).send({ events });
const view = async (id) => (await adminApi('get', id, '/house').expect(200)).body.house;

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10 });
  const gateways = require('../src/services/gateways');
  A = await gateways.createGateway({ name: 'NAS eins' });
  B = await gateways.createGateway({ name: 'NAS zwei' });
  gateways.notifyConfigChanged = async () => {};
  db = require('../src/db/connection').getDb();
  house = require('../src/services/homeFailover');
  homeNetwork = require('../src/services/homeNetwork');
  real = { homeOf: homeNetwork.homeOf, gatewayHomes: homeNetwork.gatewayHomes, homeMap: homeNetwork.homeMap };
  const home = [A.peer.id, B.peer.id];
  homeNetwork.homeOf = (id) => (home.includes(Number(id)) ? home.slice() : [Number(id)]);
  homeNetwork.gatewayHomes = () => [home];
  homeNetwork.homeMap = () => new Map(home.map((x) => [x, home]));
  setTelemetry(A, tel(IP.A));
  setTelemetry(B, tel(IP.B));
  hd = require('../src/services/homeDns');
  hd.setGeneral(A.peer.id, { enabled: true });
  await agent.post('/api/v1/settings/language').set('X-CSRF-Token', csrf).send({ language: 'de' });
  const now = Date.now();
  const add = (mac, ip, name) => db.prepare(`INSERT INTO netwatch_devices (peer_id, mac, ip, name, hostname, vendor, status, guest, online, first_seen, last_seen, created_at)
    VALUES (?, ?, ?, ?, NULL, NULL, 'known', 0, 1, ?, ?, ?)`).run(A.peer.id, mac, ip, name, now - 86400000, now, now);
  add(DEV.cam, '198.51.100.50', 'Kamera Einfahrt');
  add(DEV.gong, '198.51.100.51', 'Türgong');
  add(DEV.hub, '198.51.100.52', 'Smart-Home-Zentrale');
  add(DEV.alarm, '198.51.100.53', 'Alarmanlage');
  // step 3 (DHCP), the backup line on both, step 5 switched on with A main and B reserve
  await adminApi('put', A.peer.id, '/dhcp').send({ rangeStart: '198.51.100.100', rangeEnd: '198.51.100.199', reservations: [{ mac: DEV.gong, ip: '198.51.100.51', name: 'Türgong' }], reservationsChecked: true }).expect(200);
  await adminApi('post', A.peer.id, '/dhcp/prepare').expect(200);
  await adminApi('post', A.peer.id, '/dhcp/start').expect(200);
  for (const g of [A, B]) await adminApi('put', g.peer.id, '/uplink').send({ enabled: true, router: '192.0.2.1' }).expect(200);
});

after(() => { Object.assign(homeNetwork, real); teardown(); });

describe('the switch is only offered with two capable gateways online', () => {
  it('house failover off: not ready (house_needed); one gateway without house-lb → not offered', async () => {
    setTelemetry(B, tel(IP.B, {}, ['house-failover']));
    let v = await view(A.peer.id);
    assert.equal(v.lb.offered, false);
    assert.ok(v.lb.ready.problems.includes('lb_two_gateways'));
    assert.ok(v.lb.ready.problems.includes('house_needed'));
    setTelemetry(B, tel(IP.B));
    v = await view(A.peer.id);
    assert.equal(v.lb.offered, true);
  });
  it('online = alive OR a fresh heartbeat; a stale one (beyond the outage threshold) does not count', async () => {
    setTelemetry(B, tel(IP.B), 0, Date.now() - 20_000);
    assert.equal((await view(A.peer.id)).lb.offered, true, 'fresh heartbeat counts while alive is 0');
    setTelemetry(B, tel(IP.B), 0, Date.now() - 3600_000);
    assert.equal((await view(A.peer.id)).lb.offered, false, 'gone for an hour');
    setTelemetry(B, tel(IP.B));
    const r = await adminApi('post', A.peer.id, '/house/lb/enable');
    assert.deepEqual([r.status, r.body.code], [409, 'house_needed']);
  });
});

describe('address B: the same checks as A, never A', () => {
  before(async () => {
    await adminApi('put', A.peer.id, '/house').send({ vip: VIP, members: [A.peer.id, B.peer.id], devices: [DEV.cam, DEV.gong, DEV.hub] }).expect(200);
    await adminApi('post', A.peer.id, '/house/enable').expect(200);
  });
  it('in range / outside / taken / = A refused; the suggestion is free and not A', async () => {
    const v = await view(A.peer.id);
    assert.ok(v.lb.vip.suggestion && v.lb.vip.suggestion !== VIP);
    const n = Number(v.lb.vip.suggestion.split('.')[3]);
    assert.ok(n < 100 || n > 199);
    for (const [vipB, code, status] of [['198.51.100.150', 'vip_in_range', 400], ['192.0.2.11', 'vip_outside', 400], [VIP, 'vip_taken', 409], [IP.B, 'vip_taken', 409], ['198.51.100.51', 'vip_taken', 409], ['198.51.100.1', 'vip_taken', 409]]) {
      const r = await adminApi('put', A.peer.id, '/house').send({ vipB });
      assert.deepEqual([r.status, r.body.code], [status, code], vipB);
    }
    const r = await adminApi('put', A.peer.id, '/house').send({ vip: VIPB });
    assert.equal(r.status, 200, 'A may still move while B is not set');
    await adminApi('put', A.peer.id, '/house').send({ vip: VIP }).expect(200);
    await adminApi('put', A.peer.id, '/house').send({ vipB: VIPB }).expect(200);
    const a2 = await adminApi('put', A.peer.id, '/house').send({ vip: VIPB });
    assert.deepEqual([a2.status, a2.body.code], [409, 'vip_taken'], 'A never onto B');
  });
  it('nothing changes in the config before „Lastverteilung einschalten“', async () => {
    const fa = await config(A);
    assert.equal(fa.house.b, undefined);
    assert.equal(fa.house.preemptDelayS, undefined);
    assert.equal(fa.dhcp.house.routerB, undefined);
  });
});

describe('switching on: crossed priorities, the fixed distribution', () => {
  it('on → proposal alternating; features.house.b with crossed priorities; DHCP option 3 per device', async () => {
    const v = (await adminApi('post', A.peer.id, '/house/lb/enable').expect(200)).body.house;
    assert.equal(v.settings.lb, 'on');
    assert.deepEqual(v.settings.devices.map((d) => d.via), ['A', 'B', 'A']);
    const fa = await config(A);
    const fb = await config(B);
    assert.deepEqual([fa.house.priority, fa.house.b.priority], [150, 100], 'main gateway prefers A');
    assert.deepEqual([fb.house.priority, fb.house.b.priority], [100, 150], 'first reserve prefers B');
    assert.equal(fa.house.b.vip, VIPB);
    assert.equal(fa.house.b.vrid, fb.house.b.vrid);
    assert.notEqual(fa.house.b.vrid, fa.house.vrid);
    assert.ok(fa.house.b.vrid >= 10 && fa.house.b.vrid <= 49, 'outside the VRIDs of Scan-Egress');
    assert.deepEqual(fa.house.b.devices, ['198.51.100.51']);
    assert.equal(fa.house.preemptDelayS, 60);
    assert.equal(fa.house.auth, fb.house.auth);
    assert.deepEqual(fa.dhcp.house.routerB, VIPB);
    assert.deepEqual(fa.dhcp.house.devices.map((d) => d.via), ['A', 'B', 'A']);
    assert.equal(JSON.stringify(v).includes(fa.house.auth), false, 'never the password in the view');
  });
  it('change per device; „Vorschlag“ again; unknown device refused; a new device goes to the address with fewer', async () => {
    let v = (await adminApi('put', A.peer.id, '/house').send({ assign: { [DEV.cam]: 'B' } }).expect(200)).body.house;
    assert.deepEqual(v.settings.devices.map((d) => d.via), ['B', 'B', 'A']);
    assert.deepEqual((await config(A)).house.b.devices, ['198.51.100.50', '198.51.100.51']);
    const r = await adminApi('put', A.peer.id, '/house').send({ assign: { '00:00:5e:00:53:99': 'A' } });
    assert.deepEqual([r.status, r.body.code], [400, 'device_unknown']);
    const r2 = await adminApi('put', A.peer.id, '/house').send({ assign: { [DEV.cam]: 'C' } });
    assert.deepEqual([r2.status, r2.body.code], [400, 'invalid']);
    v = (await adminApi('put', A.peer.id, '/house').send({ assign: 'auto' }).expect(200)).body.house;
    assert.deepEqual(v.settings.devices.map((d) => d.via), ['A', 'B', 'A']);
    v = (await adminApi('put', A.peer.id, '/house').send({ devices: [DEV.cam, DEV.gong, DEV.hub, DEV.alarm] }).expect(200)).body.house;
    assert.deepEqual(v.settings.devices.map((d) => d.via), ['A', 'B', 'A', 'B'], 'kept, the new one evenly');
  });
  it('address B cannot be cleared while on; nothing moves by itself', async () => {
    const r = await adminApi('put', A.peer.id, '/house').send({ vipB: '' });
    assert.deepEqual([r.status, r.body.code], [409, 'lb_on']);
    house.tick();
    assert.deepEqual((await view(A.peer.id)).settings.devices.map((d) => d.via), ['A', 'B', 'A', 'B']);
  });
});

describe('status per address and notices', () => {
  it('who holds A, who holds B — from the heartbeats', async () => {
    setTelemetry(A, tel(IP.A, { house: houseTel({ role: 'master', holds: true, ...vips(true, false) }) }));
    setTelemetry(B, tel(IP.B, { house: houseTel({ ...vips(false, true) }) }), 0, Date.now() - 20_000);
    const st = (await view(A.peer.id)).status;
    assert.deepEqual([st.holder.id, st.holderB.id], [A.peer.id, B.peer.id]);
    assert.equal(st.lb, true);
    assert.equal(st.splitB, false);
    const mb = st.members.find((m) => m.id === B.peer.id);
    assert.deepEqual([mb.online, mb.holdsB, mb.priorityB], [true, true, 150]);
  });
  it('B gone → A holds both: „Adresse B übernommen von NAS eins“; B back → „Adresse B wieder bei NAS zwei“', async () => {
    const t = Date.now();
    await ev(A, [{ id: 'lb-1', kind: 'house_role', role: 'master', path: 'lan', vip: 'A', at: t - 9000 }]).expect(200);
    await ev(B, [{ id: 'lb-2', kind: 'house_role', role: 'master', path: 'lan', vip: 'B', at: t - 8000 }]).expect(200);
    assert.equal(activity('house_router').length, 0, 'the first holders are no change');
    await ev(A, [{ id: 'lb-3', kind: 'house_role', role: 'master', path: 'lan', vip: 'B', at: t - 6000 }]).expect(200);
    let rt = activity('house_router');
    assert.equal(rt.length, 1);
    const push = JSON.parse(rt[0].details).push;
    assert.equal(push.title, 'Adresse B übernommen von NAS eins');
    assert.ok(!/198\.51\.100|192\.0\.2/.test(JSON.stringify(push)), 'never an address');
    await ev(B, [{ id: 'lb-4', kind: 'house_role', role: 'master', path: 'lan', vip: 'B', at: t - 2000 }]).expect(200);
    rt = activity('house_router');
    assert.equal(JSON.parse(rt.at(-1).details).push.title, 'Adresse B wieder bei NAS zwei');
  });
  it('both over LTE: „wieder normal“ only when the last holder is back on the landline', async () => {
    const t = Date.now();
    await ev(A, [{ id: 'lb-5', kind: 'house_path', path: 'lte', master: true, at: t - 5000 }]).expect(200);
    await ev(B, [{ id: 'lb-6', kind: 'house_path', path: 'lte', master: true, at: t - 4900 }]).expect(200);
    assert.equal(activity('house_lte').length, 1);
    setTelemetry(B, tel(IP.B, { house: houseTel({ path: 'lte', ...vips(false, true) }) }));
    await ev(A, [{ id: 'lb-7', kind: 'house_path', path: 'lan', master: true, at: t - 3000 }]).expect(200);
    assert.equal(activity('house_normal').length, 0, 'B still over LTE');
    setTelemetry(B, tel(IP.B, { house: houseTel({ path: 'lan', ...vips(false, true) }) }));
    await ev(B, [{ id: 'lb-8', kind: 'house_path', path: 'lan', master: true, at: t - 1000 }]).expect(200);
    assert.equal(activity('house_normal').length, 1);
  });
});

describe('the shared pot "Geräte"', () => {
  it('the sum of both gateways reaches the limit → block in the config pull of both and one notice', async () => {
    await adminApi('put', A.peer.id, '/house').send({ limitMb: 100, dayLimitMb: 0 }).expect(200);
    const before = activity('house_volume').length;
    setTelemetry(A, tel(IP.A, { house: houseTel({ role: 'master', holds: true, ...vips(true, false), bytes: { today: 40 * MB, month: 40 * MB } }) }));
    setTelemetry(B, tel(IP.B, { house: houseTel({ ...vips(false, true), bytes: { today: 45 * MB, month: 45 * MB } }) }));
    house.tick();
    assert.equal((await config(A)).house.block, undefined, '85 %: no block yet');
    assert.equal(activity('house_volume').length, before + 1, 'the 80 % notice');
    // a single gateway's own notice does not count twice with the load balancing
    await ev(B, [{ id: 'lb-9', kind: 'house_volume', level: 'warn', period: 'month', bytes: 45 * MB, limitBytes: 100 * MB, at: Date.now() }]).expect(200);
    assert.equal(activity('house_volume').length, before + 1);
    setTelemetry(B, tel(IP.B, { house: houseTel({ ...vips(false, true), bytes: { today: 61 * MB, month: 61 * MB } }) }));
    house.tick();
    house.tick();
    assert.deepEqual([(await config(A)).house.block, (await config(B)).house.block], ['month', 'month']);
    assert.equal(activity('house_volume').length, before + 2, 'once „verbraucht“');
    assert.match(JSON.parse(activity('house_volume').at(-1).details).push.body, /gemeinsam für beide Router-Adressen/);
    assert.equal((await view(A.peer.id)).status.blocked, 'month');
    await adminApi('put', A.peer.id, '/house').send({ limitMb: 2048, dayLimitMb: 300 }).expect(200);
    assert.equal((await config(A)).house.block, undefined, 'a higher limit lifts it');
  });
});

describe('the fallback „Lastverteilung aus“', () => {
  it('drain: DHCP gives every device A, the gateways keep B until the devices on B renewed; then B is gone', async () => {
    const v = (await adminApi('post', B.peer.id, '/house/lb/disable').send({}).expect(200)).body.house;
    assert.equal(v.settings.lb, 'drain');
    assert.deepEqual([v.lb.drain.renewed, v.lb.drain.total], [0, 2]);
    const fa = await config(A);
    assert.equal(fa.dhcp.house.routerB, undefined, 'DHCP: all on A');
    assert.ok(fa.dhcp.house.devices.every((d) => d.via === undefined));
    assert.ok(fa.house.b, 'B stays for now');
    assert.equal(house.tick().length, 0);
    const off = Date.parse(v.settings.lbOffAt);
    db.prepare(`INSERT INTO dhcp_leases (peer_id, at, started_at, data, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(peer_id) DO UPDATE SET data = excluded.data`).run(A.peer.id, Date.now(), off - 3600e3,
      JSON.stringify([{ ip: '198.51.100.51', mac: DEV.gong, cltt: off + 1000, expires: Date.now() + 86400e3 }, { ip: '198.51.100.53', mac: DEV.alarm, cltt: off + 2000, expires: Date.now() + 86400e3 }]), Date.now());
    assert.deepEqual(house.tick(), [A.peer.id]);
    const fb = await config(B);
    assert.equal(fb.house.b, undefined);
    assert.equal(fb.house.preemptDelayS, undefined, 'back to nopreempt');
    assert.ok(fb.house.vip, 'the house failover itself stays on');
    assert.equal((await view(A.peer.id)).settings.lb, 'off');
  });
  it('on again, then „now“: B removed at once; switching the house failover off ends the load balancing too', async () => {
    await adminApi('post', A.peer.id, '/house/lb/enable').expect(200);
    assert.ok((await config(A)).house.b);
    const v = (await adminApi('post', A.peer.id, '/house/lb/disable').send({ now: true }).expect(200)).body.house;
    assert.equal(v.settings.lb, 'off');
    assert.equal((await config(A)).house.b, undefined);
    await adminApi('post', A.peer.id, '/house/lb/enable').expect(200);
    await adminApi('post', A.peer.id, '/house/disable').send({ now: true }).expect(200);
    assert.equal((await view(A.peer.id)).settings.lb, 'off');
    const r = await adminApi('post', A.peer.id, '/house/lb/disable').send({ now: 'ja' });
    assert.deepEqual([r.status, r.body.code], [400, 'invalid']);
  });
});

describe('admin only', () => {
  it('no session, a gateway token or a member account: no access to the load balancing', async () => {
    for (const p of ['/house/lb/enable', '/house/lb/disable']) {
      const n = await supertest(app).post('/api/v1/gateways/' + A.peer.id + p);
      assert.ok([401, 403].includes(n.status), p + ' ' + n.status);
      const t = await supertest(app).post('/api/v1/gateways/' + A.peer.id + p).set('Authorization', 'Bearer ' + A.apiToken);
      assert.ok([401, 403].includes(t.status), p + ' ' + t.status);
    }
    const argon2 = require('argon2');
    const hash = await argon2.hash('Plain!Pass1234', require('../src/utils/argon2Options'));
    db.prepare("INSERT INTO users (username, password_hash, role, self_service_enabled) VALUES ('hausbewohnerin', ?, 'user', 1)").run(hash);
    const a = supertest.agent(app);
    const page = await a.get('/login').expect(200);
    const loginCsrf = page.text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
    await a.post('/login').type('form').send({ username: 'hausbewohnerin', password: 'Plain!Pass1234', _csrf: loginCsrf }).expect(302);
    const r = await a.post('/api/v1/gateways/' + A.peer.id + '/house/lb/enable');
    assert.ok([401, 403].includes(r.status), String(r.status));
    await adminApi('post', 999999, '/house/lb/enable').expect(404);
  });
});
