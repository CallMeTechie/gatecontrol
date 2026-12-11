'use strict';

// „Haus-Failover“ (step 5, docs/feature-house-failover.md): settings per home network, the router address checks
// (home network, outside the DHCP range, free), roles only for gateways with `house-failover`, routing + vip, a fixed
// address and the backup line, devices from the network watch (guests not by default), switching on only with DHCP by
// GateControl and a DNS filter; features.house / features.dhcp.house / features.dns.ipv4Only; the events with the
// backup line's report → „Haus-Failover aktiv über LTE“, „wieder normal“, „Router-Adresse gewechselt zu …“; status with
// the "online" rule of step 4 (fresh heartbeat counts); the fallback; admin only; the VRRP password never in the log.
// Addresses from RFC 5737 only.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let app, agent, csrf, db, A, B, C, house, homeNetwork, real, hd;

const gwReq = (method, path, token) => supertest(app)[method]('/api/v1/gateway' + path).set('Authorization', 'Bearer ' + token);
const adminApi = (method, id, path) => agent[method]('/api/v1/gateways/' + id + path).set('X-CSRF-Token', csrf);
const IP = { A: '198.51.100.20', B: '198.51.100.21', C: '198.51.100.22' };
const VIP = '198.51.100.10';
const DEV = { cam: '00:00:5e:00:53:01', gong: '00:00:5e:00:53:02', tv: '00:00:5e:00:53:03', guest: '00:00:5e:00:53:04' };

function tel(ip, extra = {}) {
  return {
    gateway_version: '1.58.0', runtime: 'container', capabilities: ['netwatch', 'failover-uplink', 'platform-check', 'dhcp', 'dhcp-ha', 'house-failover'],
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
const houseTel = (extra = {}) => ({ enabled: true, mode: 'on', gen: 1, state: 'active', role: 'backup', holds: false, path: 'lan', devices: 2, devBytes: [0, 0], bytes: { today: 0, month: 0 }, keepalived: { running: true, restarts: 0 }, hints: [], problem: null, ...extra });
const ev = (g, events) => gwReq('post', '/uplink', g.apiToken).send({ events });

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10 });
  const gateways = require('../src/services/gateways');
  A = await gateways.createGateway({ name: 'NAS eins' });
  B = await gateways.createGateway({ name: 'NAS zwei' });
  C = await gateways.createGateway({ name: 'Ferienwohnung' });
  gateways.notifyConfigChanged = async () => {};
  db = require('../src/db/connection').getDb();
  house = require('../src/services/homeFailover');
  homeNetwork = require('../src/services/homeNetwork');
  real = { homeOf: homeNetwork.homeOf, gatewayHomes: homeNetwork.gatewayHomes, homeMap: homeNetwork.homeMap };
  const home = [A.peer.id, B.peer.id];
  homeNetwork.homeOf = (id) => (home.includes(Number(id)) ? home.slice() : [Number(id)]);
  homeNetwork.gatewayHomes = () => [home, [C.peer.id]];
  homeNetwork.homeMap = () => new Map([...home.map((x) => [x, home]), [C.peer.id, [C.peer.id]]]);
  setTelemetry(A, tel(IP.A));
  setTelemetry(B, tel(IP.B));
  setTelemetry(C, tel(IP.C));
  // the DNS filter (it holds for the whole home network); texts in German (server language)
  hd = require('../src/services/homeDns');
  hd.setGeneral(A.peer.id, { enabled: true });
  await agent.post('/api/v1/settings/language').set('X-CSRF-Token', csrf).send({ language: 'de' });
  // network watch: camera, doorbell, TV, a guest's phone
  const now = Date.now();
  const add = (mac, ip, name, guest = 0) => db.prepare(`INSERT INTO netwatch_devices (peer_id, mac, ip, name, hostname, vendor, status, guest, online, first_seen, last_seen, created_at)
    VALUES (?, ?, ?, ?, NULL, NULL, 'known', ?, 1, ?, ?, ?)`).run(A.peer.id, mac, ip, name, guest, now - 86400000, now, now);
  add(DEV.cam, '198.51.100.50', 'Kamera Einfahrt');
  add(DEV.gong, '198.51.100.51', 'Türgong');
  add(DEV.tv, '198.51.100.52', 'Fernseher');
  add(DEV.guest, '198.51.100.120', 'Handy Besuch', 1);
});

after(() => { Object.assign(homeNetwork, real); teardown(); });

describe('before DHCP: the card says what is missing', () => {
  it('off by default; nothing in any config; checklist names DHCP, gateways, address, devices', async () => {
    const v = (await adminApi('get', A.peer.id, '/house').expect(200)).body.house;
    assert.equal(v.settings.stage, 'off');
    assert.equal(v.capable, true);
    assert.ok(v.ready.problems.includes('dhcp_needed'));
    assert.ok(v.ready.problems.includes('members_required'));
    assert.ok(v.ready.problems.includes('devices_required'));
    for (const g of [A, B, C]) assert.equal((await config(g)).house, undefined);
    const e = await adminApi('post', A.peer.id, '/house/enable');
    assert.equal(e.status, 409);
  });
});

describe('settings', () => {
  before(async () => {
    // DHCP by GateControl on A (step 3), with a reservation for the doorbell
    await adminApi('put', A.peer.id, '/dhcp').send({ rangeStart: '198.51.100.100', rangeEnd: '198.51.100.199', reservations: [{ mac: DEV.gong, ip: '198.51.100.51', name: 'Türgong' }], reservationsChecked: true }).expect(200);
    await adminApi('post', A.peer.id, '/dhcp/prepare').expect(200);
    await adminApi('post', A.peer.id, '/dhcp/start').expect(200);
  });

  it('router address: in the home network, outside the DHCP range, free — with a suggestion', async () => {
    const v = (await adminApi('get', A.peer.id, '/house').expect(200)).body.house;
    assert.ok(v.vip.suggestion, 'a suggestion');
    assert.ok(!['198.51.100.1', IP.A, IP.B].includes(v.vip.suggestion));
    const n = Number(v.vip.suggestion.split('.')[3]);
    assert.ok(n < 100 || n > 199, 'outside the DHCP range');
    for (const [vip, code, status] of [['198.51.100.150', 'vip_in_range', 400], ['192.0.2.10', 'vip_outside', 400], ['198.51.100.255', 'vip_outside', 400], ['198.51.100.51', 'vip_taken', 409], [IP.B, 'vip_taken', 409], ['198.51.100.52', 'vip_taken', 409], ['198.51.100.1', 'vip_taken', 409]]) {
      const r = await adminApi('put', A.peer.id, '/house').send({ vip });
      assert.deepEqual([r.status, r.body.code], [status, code], vip);
    }
    await adminApi('put', A.peer.id, '/house').send({ vip: VIP }).expect(200);
  });

  it('roles: only gateways of this home network; the reasons of the others are shown', async () => {
    const r = await adminApi('put', A.peer.id, '/house').send({ members: [A.peer.id, C.peer.id] });
    assert.deepEqual([r.status, r.body.code], [400, 'not_in_home']);
    setTelemetry(B, tel(IP.B, { platformCheck: { ...tel(IP.B).platformCheck, vip: { ok: false, reason: 'no_net_raw' } } }));
    const v = (await adminApi('put', A.peer.id, '/house').send({ members: [A.peer.id, B.peer.id] }).expect(200)).body.house;
    const b = v.candidates.find((c) => c.id === B.peer.id);
    assert.deepEqual([b.ok, b.reasons], [false, ['no_vip', 'no_uplink']]);
    assert.equal(v.candidates.find((c) => c.id === A.peer.id).reasons.includes('no_uplink'), true, 'the backup line is needed');
    setTelemetry(B, tel(IP.B));
  });

  it('devices: from the network watch; a guest only when allowed; unknown devices refused; addresses from the reservation', async () => {
    let r = await adminApi('put', A.peer.id, '/house').send({ devices: [DEV.cam, DEV.guest] });
    assert.deepEqual([r.status, r.body.code], [400, 'guest_device']);
    r = await adminApi('put', A.peer.id, '/house').send({ devices: ['00:00:5e:00:53:99'] });
    assert.deepEqual([r.status, r.body.code], [400, 'device_unknown']);
    r = await adminApi('put', A.peer.id, '/house').send({ devices: ['kaputt'] });
    assert.deepEqual([r.status, r.body.code], [400, 'invalid']);
    const v = (await adminApi('put', A.peer.id, '/house').send({ devices: [DEV.cam, DEV.gong] }).expect(200)).body.house;
    assert.deepEqual(v.settings.devices.map((d) => [d.mac, d.ip]), [[DEV.cam, '198.51.100.50'], [DEV.gong, '198.51.100.51']]);
    const tv = v.devices.find((d) => d.mac === DEV.tv);
    assert.equal(tv.hint, 'stream', 'TV: not recommended');
    assert.equal(v.devices.find((d) => d.mac === DEV.guest).guest, true);
    assert.equal(v.devices.find((d) => d.mac === DEV.guest).suggested, false, 'guests are never suggested');
    assert.equal(v.devices.find((d) => d.mac === DEV.cam).suggested, true, 'a camera suits');
    assert.equal(tv.suggested, false, 'a TV is never suggested');
  });

  it('limits: whole numbers in range; unknown fields refused', async () => {
    let r = await adminApi('put', A.peer.id, '/house').send({ limitMb: -1 });
    assert.equal(r.status, 400);
    r = await adminApi('put', A.peer.id, '/house').send({ auth: 'Abc12345' });
    assert.deepEqual([r.status, r.body.code], [400, 'invalid'], 'the password is never set from outside');
    await adminApi('put', A.peer.id, '/house').send({ limitMb: 1024, dayLimitMb: 200, rateKbit: 1024 }).expect(200);
  });
});

describe('switching on', () => {
  it('needs the backup line on the members and a DNS filter', async () => {
    const r = await adminApi('post', A.peer.id, '/house/enable');
    assert.deepEqual([r.status, r.body.code], [409, 'member_not_ready']);
    for (const g of [A, B]) await adminApi('put', g.peer.id, '/uplink').send({ enabled: true, router: '192.0.2.1' }).expect(200);
    hd.setGeneral(A.peer.id, { enabled: false });
    const d = await adminApi('post', A.peer.id, '/house/enable');
    assert.deepEqual([d.status, d.body.code], [409, 'dns_filter_needed']);
    hd.setGeneral(A.peer.id, { enabled: true });
  });

  it('on: features.house for both (priority, partner, password, VRID), dhcp.house on the DHCP gateway, dns.ipv4Only; nothing elsewhere', async () => {
    const otherBefore = JSON.stringify(await config(C));
    const v = (await adminApi('post', A.peer.id, '/house/enable').expect(200)).body.house;
    assert.equal(v.settings.stage, 'on');
    assert.equal(JSON.stringify(v).includes('auth'), false, 'never the password in the view');
    const fa = await config(A);
    const fb = await config(B);
    assert.equal(fa.house.priority, 150);
    assert.equal(fb.house.priority, 100);
    assert.deepEqual([fa.house.peers, fb.house.peers], [[IP.B], [IP.A]]);
    assert.match(fa.house.auth, /^[A-Za-z0-9]{8}$/);
    assert.equal(fa.house.auth, fb.house.auth);
    assert.ok(fa.house.vrid >= 10 && fa.house.vrid <= 49, 'outside the VRIDs of Scan-Egress');
    assert.deepEqual([fa.house.vip, fa.house.prefix, fa.house.router, fa.house.devices], [VIP, 24, '198.51.100.1', ['198.51.100.50', '198.51.100.51']]);
    assert.deepEqual([fa.house.limitMb, fa.house.dayLimitMb, fa.house.rateKbit], [1024, 200, 1024]);
    // the DNS filter holds for the whole home network: both gateways with the router address answer (never the home router)
    assert.deepEqual(fa.dhcp.house, { router: VIP, dns: [IP.A, IP.B], devices: [{ mac: DEV.cam, ip: '198.51.100.50' }, { mac: DEV.gong, ip: '198.51.100.51' }] });
    assert.deepEqual(fa.dns.ipv4Only, [DEV.cam, DEV.gong]);
    assert.equal(fb.dhcp, undefined, 'B is no DHCP gateway');
    assert.equal(JSON.stringify(await config(C)), otherBefore, 'no other gateway changes');
    const logged = activity('gateway_features_changed').map((r) => r.details).join('\n');
    assert.equal(logged.includes(fa.house.auth), false, 'the password never in the activity log');
  });

  it('while on: a reserve that cannot route is refused; the router address cannot move into the DHCP range', async () => {
    const r = await adminApi('put', A.peer.id, '/house').send({ vip: '198.51.100.150' });
    assert.deepEqual([r.status, r.body.code], [400, 'vip_in_range']);
    setTelemetry(C, tel(IP.C));
    const r2 = await adminApi('put', B.peer.id, '/house').send({ members: [A.peer.id, B.peer.id, C.peer.id] });
    assert.deepEqual([r2.status, r2.body.code], [400, 'not_in_home']);
  });
});

describe('status and notices', () => {
  it('who holds the address, which way: from the heartbeats; a fresh heartbeat counts as online (alive 0 in the cooldown)', async () => {
    setTelemetry(A, tel(IP.A, { house: houseTel({ role: 'master', holds: true, devBytes: [1000, 2000], bytes: { today: 3000, month: 3000 } }) }));
    setTelemetry(B, tel(IP.B, { house: houseTel() }), 0, Date.now() - 20_000);
    const v = (await adminApi('get', B.peer.id, '/house').expect(200)).body.house;
    assert.deepEqual(v.status.holder, { id: A.peer.id, name: 'NAS eins' });
    assert.equal(v.status.path, 'lan');
    const mb = v.status.members.find((m) => m.id === B.peer.id);
    assert.equal(mb.online, true, 'fresh heartbeat = online');
    assert.equal(v.devices.find((d) => d.mac === DEV.gong).bytesToday, 2000);
    assert.equal(v.owner.id, A.peer.id);
  });

  it('events: master → LTE notice once; another gateway takes over → „Router-Adresse gewechselt zu …“; back → wieder normal; volume', async () => {
    const t = Date.now();
    await ev(A, [{ id: 'h-1', kind: 'house_role', role: 'master', path: 'lan', at: t - 9000 }]).expect(200);
    assert.equal(activity('house_router').length, 0, 'the first holder is no change');
    await ev(A, [{ id: 'h-2', kind: 'house_path', path: 'lte', master: true, at: t - 8000 }]).expect(200);
    await ev(A, [{ id: 'h-2', kind: 'house_path', path: 'lte', master: true, at: t - 8000 }]).expect(200);
    const lte = activity('house_lte');
    assert.equal(lte.length, 1, 'once, idempotent');
    const push = JSON.parse(lte[0].details).push;
    assert.equal(push.title, 'Haus-Failover aktiv über LTE');
    assert.ok(!/198\.51\.100|192\.0\.2/.test(JSON.stringify(push)), 'never an address');
    // B (also on LTE) takes the address over
    await ev(B, [{ id: 'h-3', kind: 'house_role', role: 'master', path: 'lte', at: t - 5000 }]).expect(200);
    const rt = activity('house_router');
    assert.equal(rt.length, 1);
    assert.equal(JSON.parse(rt[0].details).push.title, 'Router-Adresse gewechselt zu NAS zwei');
    assert.equal(activity('house_lte').length, 1, 'still on LTE: no second LTE notice');
    // a reserve's own way does not count
    await ev(A, [{ id: 'h-4', kind: 'house_path', path: 'lan', master: false, at: t - 4000 }]).expect(200);
    assert.equal(activity('house_normal').length, 0);
    await ev(B, [{ id: 'h-5', kind: 'house_path', path: 'lan', master: true, at: t - 1000 }]).expect(200);
    assert.equal(activity('house_normal').length, 1);
    await ev(B, [{ id: 'h-6', kind: 'house_volume', level: 'exhausted', period: 'day', bytes: 300 * 1024 * 1024, limitBytes: 300 * 1024 * 1024, at: t }]).expect(200);
    assert.match(JSON.parse(activity('house_volume')[0].details).push.body, /Tagesvolumen/);
    const log = (await adminApi('get', A.peer.id, '/uplink/events').expect(200)).body.events;
    assert.ok(log.some((x) => x.kind === 'house_path'), 'in the log of the backup line');
  });

  it('notification rows exist (topic network) and „wieder normal“ is a recovery', () => {
    const n = require('../src/services/notifications');
    const ids = n.EVENTS.map((e) => e.id);
    for (const id of ['house_state', 'house_router', 'house_volume']) assert.ok(ids.includes(id), id);
    assert.ok(require('../src/services/notify/rules').RECOVERY_TYPES.has('house_normal'));
  });
});

describe('the fallback „Haus-Failover ausschalten“', () => {
  it('drain: DHCP gives the home router again, the gateways keep the address; done once every device renewed', async () => {
    const v = (await adminApi('post', B.peer.id, '/house/disable').send({}).expect(200)).body.house;
    assert.equal(v.settings.stage, 'drain');
    assert.deepEqual([v.drain.renewed, v.drain.total], [0, 2]);
    const fa = await config(A);
    assert.equal(fa.dhcp.house, undefined, 'DHCP names the home router again');
    assert.equal(fa.house.mode, 'drain', 'the router address stays');
    assert.equal(fa.dns.ipv4Only, undefined);
    assert.equal(house.tick().length, 0, 'not yet');
    const off = Date.parse(v.settings.offAt);
    db.prepare(`INSERT INTO dhcp_leases (peer_id, at, started_at, data, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(peer_id) DO UPDATE SET data = excluded.data`).run(A.peer.id, Date.now(), off - 3600e3,
      JSON.stringify([{ ip: '198.51.100.50', mac: DEV.cam, cltt: off + 1000, expires: Date.now() + 86400e3 }, { ip: '198.51.100.51', mac: DEV.gong, cltt: off + 2000, expires: Date.now() + 86400e3 }]), Date.now());
    assert.deepEqual(house.tick(), [A.peer.id]);
    assert.equal((await config(A)).house, undefined);
    assert.equal((await config(B)).house, undefined);
    assert.equal(house.view(A.peer.id).settings.stage, 'off');
  });

  it('switch on again (the network watch saw the router address on the holder – still free for itself), then „Jetzt ganz ausschalten“', async () => {
    const now = Date.now();
    db.prepare(`INSERT INTO netwatch_devices (peer_id, mac, ip, name, status, guest, online, first_seen, last_seen, created_at) VALUES (?, '00:00:5e:00:53:20', ?, NULL, 'new', 0, 1, ?, ?, ?)`).run(A.peer.id, VIP, now, now, now);
    const v0 = (await adminApi('get', A.peer.id, '/house').expect(200)).body.house;
    assert.deepEqual(v0.vip.problems, []);
    assert.equal(v0.devices.some((d) => d.ip === VIP), false, 'the router address is no device to choose');
    await adminApi('post', A.peer.id, '/house/enable').expect(200);
    assert.ok((await config(B)).house);
    const v = (await adminApi('post', A.peer.id, '/house/disable').send({ now: true }).expect(200)).body.house;
    assert.equal(v.settings.stage, 'off');
    assert.equal((await config(B)).house, undefined);
  });
});

describe('VRRP password', () => {
  it('8 characters from the alphabet, evenly drawn (crypto.randomInt, no modulo bias)', () => {
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/services/homeFailover.js'), 'utf8');
    assert.match(src, /crypto\.randomInt\(0, abc\.length\)/);
    const seen = new Set();
    for (let i = 0; i < 200; i++) {
      const a = house.newAuth();
      assert.match(a, /^[A-HJ-NP-Za-km-z2-9]{8}$/);
      for (const c of a) seen.add(c);
    }
    assert.ok(seen.size > 45, 'every part of the alphabet is used');
  });
});

describe('admin only', () => {
  it('no session 401/403, a gateway token is no admin; unknown gateway 404', async () => {
    const n = await supertest(app).get('/api/v1/gateways/' + A.peer.id + '/house');
    assert.ok([401, 403].includes(n.status), String(n.status));
    const t = await supertest(app).post('/api/v1/gateways/' + A.peer.id + '/house/enable').set('Authorization', 'Bearer ' + A.apiToken);
    assert.ok([401, 403].includes(t.status), String(t.status));
    await adminApi('get', 999999, '/house').expect(404);
  });
  it('a member account (role user) gets no access', async () => {
    const argon2 = require('argon2');
    const hash = await argon2.hash('Plain!Pass1234', require('../src/utils/argon2Options'));
    db.prepare("INSERT INTO users (username, password_hash, role, self_service_enabled) VALUES ('hausbewohner', ?, 'user', 1)").run(hash);
    const a = supertest.agent(app);
    const page = await a.get('/login').expect(200);
    const loginCsrf = page.text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
    await a.post('/login').type('form').send({ username: 'hausbewohner', password: 'Plain!Pass1234', _csrf: loginCsrf }).expect(302);
    const r = await a.get('/api/v1/gateways/' + A.peer.id + '/house');
    assert.ok([401, 403].includes(r.status), String(r.status));
  });
});
