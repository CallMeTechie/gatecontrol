'use strict';

// „Notleitung“ (docs/feature-uplink-failover.md), server side: migration 169, the catalogue rows of the topic
// "network", the settings (off by default, capability, router, automatic own address, address taken),
// features.uplink of the config pull (absent while off — no other gateway's hash changes), the report
// endpoint (validation, idempotent ids), the notices "Internet ausgefallen – Notleitung aktiv" (one per home
// network, updated in place for a second gateway), "wieder normal" (silent, duration and volume of all
// gateways), "Notleitung ausgefallen", volume and unstable, the raise to "hoch" in the home alarm (landline
// with the router gone ± 2 min, never for the provider alone), the admin API, the badge, and that no address
// ever leaves the settings. Addresses from the documentation ranges (RFC 5737) only.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./helpers/setup');
const H = require('./helpers/notify');

let app, agent, csrf, db, gw, gw2, uplink, homeNetwork, realHomeMap, adminId;
const MIN = 60 * 1000;
const MB = 1024 * 1024;
const ROUTER = '192.0.2.1';
const CAM1 = 'aa:bb:cc:00:00:11';
const CAM2 = 'aa:bb:cc:00:00:12';
let uidSeq = 0;
const uid = (p) => `${p}-${++uidSeq}`;

const gwReq = (method, path, token = gw.apiToken) => supertest(app)[method]('/api/v1/gateway' + path).set('Authorization', 'Bearer ' + token);
const adminApi = (method, id, path) => agent[method]('/api/v1/gateways/' + id + path).set('X-CSRF-Token', csrf);
const report = (events, token) => gwReq('post', '/uplink', token).send({ events });

const CAPS = ['netwatch', 'wlanguard', 'failover-uplink'];
function setTelemetry(g, tel) {
  db.prepare('UPDATE gateway_meta SET last_health = ?, alive = 1, last_seen_at = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: tel }), Date.now(), g.peer.id);
}
function notifs(prefix) {
  return db.prepare('SELECT * FROM notifications WHERE collapse_key LIKE ? ORDER BY id').all(prefix + '%')
    .map((n) => ({ ...n, data: JSON.parse(n.data || 'null') }));
}
function bothHome() {
  homeNetwork.homeMap = () => new Map([[gw.peer.id, [gw.peer.id, gw2.peer.id]], [gw2.peer.id, [gw.peer.id, gw2.peer.id]]]);
}
function reset() {
  db.prepare('DELETE FROM uplink_events').run();
  db.prepare('DELETE FROM wlan_events').run();
  db.prepare('DELETE FROM wlan_incidents').run();
  H.clearNotifications();
  require('../src/services/notify/hub')._resetForTest();
  homeNetwork.homeMap = realHomeMap;
}
function enable(g, extra = {}) {
  return adminApi('put', g.peer.id, '/uplink').send({ router: ROUTER, prefix: 24, enabled: true, ...extra });
}

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10, email_alerts: true });
  const gateways = require('../src/services/gateways');
  gw = await gateways.createGateway({ name: 'Gateway Zuhause' });
  gw2 = await gateways.createGateway({ name: 'Gateway NAS' });
  gateways.notifyConfigChanged = async () => {};
  db = require('../src/db/connection').getDb();
  uplink = require('../src/services/uplinkFailover');
  homeNetwork = require('../src/services/homeNetwork');
  realHomeMap = homeNetwork.homeMap;
  adminId = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  db.prepare("UPDATE users SET language = 'de' WHERE id = ?").run(adminId);
  H.makeDevice(adminId, { name: 'admin-phone' });
  setTelemetry(gw, { gateway_version: '1.54.0', capabilities: CAPS });
  setTelemetry(gw2, { gateway_version: '1.54.0', capabilities: CAPS });
});

after(() => { homeNetwork.homeMap = realHomeMap; teardown(); });

describe('migration 169 and the catalogue', () => {
  it('creates the table', () => {
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'uplink_events'").get());
    const m = require('../src/db/migrationList').migrations.find((x) => x.version === 169);
    assert.equal(m.name, 'uplink_events');
    assert.equal(m.detect(db), true);
  });

  it('two rows in the topic "network": the landline (high, silent all-clear) and the backup line (normal)', () => {
    const rules = require('../src/services/notify/rules');
    assert.equal(rules.get('uplink_state').priority, 'high');
    assert.equal(rules.get('uplink_state').recovery, 'silent');
    assert.equal(rules.get('uplink_backup').priority, 'normal');
    assert.deepEqual(rules.eventForType('uplink_failover'), { eventId: 'uplink_state', group: 'network', topic: 'network' });
    assert.deepEqual(rules.eventForType('uplink_volume'), { eventId: 'uplink_backup', group: 'network', topic: 'network' });
    assert.ok(rules.RECOVERY_TYPES.has('uplink_restored') && rules.RECOVERY_TYPES.has('uplink_backup_up'));
  });
});

describe('settings and features.uplink', () => {
  beforeEach(reset);

  it('off by default: no features.uplink, no badge', async () => {
    const r = await gwReq('get', '/config').expect(200);
    assert.equal('uplink' in r.body.features, false);
    assert.equal(uplink.badge(gw.peer.id), null);
    const v = (await adminApi('get', gw.peer.id, '/uplink').expect(200)).body.uplink;
    assert.equal(v.settings.enabled, false);
    assert.equal(v.capable, true);
  });

  it('switching on needs the router address', async () => {
    const r = await adminApi('put', gw.peer.id, '/uplink').send({ enabled: true }).expect(400);
    assert.equal(r.body.code, 'router_required');
  });

  it('switching on needs the capability; the reason of the self-test is passed on', async () => {
    setTelemetry(gw2, { gateway_version: '1.54.0', capabilities: ['netwatch'], platformCheck: { failoverUplink: { ok: false, reason: 'no_policy_routing' } } });
    try {
      const r = await enable(gw2).expect(409);
      assert.equal(r.body.code, 'not_capable');
      assert.match(r.body.error, /no_policy_routing/);
      const v = (await adminApi('get', gw2.peer.id, '/uplink').expect(200)).body.uplink;
      assert.equal(v.capable, false);
      assert.deepEqual(v.platform, { ok: false, reason: 'no_policy_routing', counter: null });
    } finally { setTelemetry(gw2, { gateway_version: '1.54.0', capabilities: CAPS }); }
  });

  it('switched on: features.uplink with an automatic own address (highest free), interval and limit', async () => {
    const before0 = require('../src/services/gateways').computeConfigHash(gw2.peer.id);
    await enable(gw, { testIntervalMin: 15, limitMb: 200 }).expect(200);
    const r = await gwReq('get', '/config').expect(200);
    assert.deepEqual(r.body.features.uplink, { enabled: true, router: ROUTER, address: '192.0.2.254', prefix: 24, testIntervalMin: 15, limitMb: 200, test: 0 });
    assert.equal(r.body.config_hash, require('../src/services/gateways').computeConfigHash(gw.peer.id));
    // the other gateway's hash stays as it was
    assert.equal(require('../src/services/gateways').computeConfigHash(gw2.peer.id), before0);
    // the second gateway in the same backup network gets the next free address
    await enable(gw2).expect(200);
    assert.equal(require('../src/services/gatewayFeatures').get(gw2.peer.id).uplink.address, '192.0.2.253');
    await adminApi('put', gw2.peer.id, '/uplink').send({ enabled: false }).expect(200);
  });

  it('a manual own address is checked: in the network, not the router, not taken', async () => {
    await enable(gw).expect(200);
    assert.equal((await adminApi('put', gw2.peer.id, '/uplink').send({ router: ROUTER, address: '198.51.100.7' }).expect(400)).body.code, 'invalid');
    assert.equal((await adminApi('put', gw2.peer.id, '/uplink').send({ router: ROUTER, address: ROUTER }).expect(400)).body.code, 'invalid');
    const taken = require('../src/services/gatewayFeatures').get(gw.peer.id).uplink.address;
    assert.equal((await adminApi('put', gw2.peer.id, '/uplink').send({ router: ROUTER, address: taken }).expect(409)).body.code, 'address_taken');
    await adminApi('put', gw2.peer.id, '/uplink').send({ router: ROUTER, address: '192.0.2.200' }).expect(200);
    const s = require('../src/services/gatewayFeatures').get(gw2.peer.id).uplink;
    assert.equal(s.address, '192.0.2.200');
    assert.equal(s.addressAuto, false);
  });

  it('wrong values are refused with 400', async () => {
    for (const body of [{ router: 'kein-router' }, { router: '127.0.0.1' }, { prefix: 8 }, { testIntervalMin: 1 }, { limitMb: -1 }, { enabled: 'ja' }, {}]) {
      await adminApi('put', gw.peer.id, '/uplink').send(body).expect(400);
    }
  });

  it('"Jetzt testen" only while on; it sets a new test id in the config pull', async () => {
    await adminApi('put', gw.peer.id, '/uplink').send({ enabled: false }).expect(200);
    assert.equal((await adminApi('post', gw.peer.id, '/uplink/test').expect(409)).body.code, 'not_enabled');
    await enable(gw).expect(200);
    await adminApi('post', gw.peer.id, '/uplink/test').expect(200);
    const r = await gwReq('get', '/config').expect(200);
    assert.ok(r.body.features.uplink.test > Date.now() - MIN);
  });
});

describe('report endpoint and notices', () => {
  beforeEach(async () => { reset(); await enable(gw).expect(200); });

  it('GET /uplink/test is tiny and needs the gateway token', async () => {
    const r = await gwReq('get', '/uplink/test').expect(200);
    assert.ok(JSON.stringify(r.body).length <= 200);
    await supertest(app).get('/api/v1/gateway/uplink/test').expect(401);
  });

  it('a broken body is 400; unknown or malformed events count as ignored', async () => {
    await gwReq('post', '/uplink').send({ events: 'x' }).expect(400);
    await gwReq('post', '/uplink').send({ events: Array.from({ length: 51 }, (_, i) => ({ id: 'x' + i, kind: 'test', at: Date.now() })) }).expect(400);
    const r = await report([{ id: uid('a'), kind: 'nonsense', at: Date.now() }, { id: 'bad id!', kind: 'test', at: Date.now() }, { id: uid('v'), kind: 'volume', level: 'half', at: Date.now() }]).expect(200);
    assert.equal(r.body.accepted, 0);
    assert.equal(r.body.ignored, 3);
  });

  it('failover → "Internet ausgefallen – Notleitung aktiv" (high, network), once per id; no address', async () => {
    const id = uid('f');
    const t = Date.now();
    await report([{ id, kind: 'failover', cause: 'router', lostAt: t - 35000, at: t }]).expect(200);
    const again = await report([{ id, kind: 'failover', cause: 'router', lostAt: t - 35000, at: t }]).expect(200);
    assert.equal(again.body.ignored, 1);
    const n = notifs('uplink:');
    assert.equal(n.length, 1);
    assert.equal(n[0].event_id, 'uplink_state');
    assert.equal(n[0].topic, 'network');
    assert.equal(n[0].priority, 'high');
    assert.equal(n[0].title, 'Internet ausgefallen – Notleitung aktiv');
    assert.match(n[0].body, /Das Festnetz ist seit .* weg\. Das Gateway läuft über die Notleitung, Alarme kommen weiter an\./);
    assert.ok(n[0].data.facts.some((f) => f.label === 'Ursache' && /Heimrouter antwortet nicht/.test(f.value)));
    assert.ok(n[0].data.actions.some((a) => a.type === 'open_portal' && a.target === `/gateways#gw/${gw.peer.id}/lte`));
    assert.ok(n[0].data.actions.some((a) => a.type === 'ack'));
    const all = JSON.stringify(db.prepare('SELECT * FROM notifications').all()) + JSON.stringify(db.prepare('SELECT * FROM uplink_events').all())
      + JSON.stringify(db.prepare("SELECT * FROM activity_log WHERE event_type LIKE 'uplink_%'").all());
    assert.ok(!all.includes('192.0.2.'), 'no address in notices, log or activity');
    assert.equal(uplink.badge(gw.peer.id).state, 'backup');
    assert.equal(uplink.lineOf(gw.peer.id).active, 'backup');
  });

  it('a second gateway of the home network: the shown notice is updated, no second one', async () => {
    bothHome();
    await enable(gw2).expect(200);
    const t = Date.now();
    await report([{ id: uid('f'), kind: 'failover', cause: 'isp', lostAt: t - 40000, at: t - 5000 }]).expect(200);
    await report([{ id: uid('f'), kind: 'failover', cause: 'isp', lostAt: t - 38000, at: t }], gw2.apiToken).expect(200);
    const n = notifs('uplink:');
    assert.equal(n.length, 1);
    assert.match(n[0].body, /2 Gateways laufen über die Notleitung/);
    assert.ok(n[0].data.facts.some((f) => f.value === '2 von 2'));
    await adminApi('put', gw2.peer.id, '/uplink').send({ enabled: false }).expect(200);
  });

  it('restored of the last gateway → silent "Internet wieder normal" with duration and the volume of all gateways', async () => {
    bothHome();
    await enable(gw2).expect(200);
    const t = Date.now() - 50 * MIN;
    await report([{ id: uid('f'), kind: 'failover', cause: 'isp', lostAt: t - 35000, at: t }]).expect(200);
    await report([{ id: uid('f'), kind: 'failover', cause: 'isp', lostAt: t - 30000, at: t + 5000 }], gw2.apiToken).expect(200);
    await report([{ id: uid('r'), kind: 'restored', since: t, stableSince: t + 43 * MIN, durationMs: 46 * MIN, bytes: 70 * MB, at: t + 46 * MIN }]).expect(200);
    // one gateway still on the backup line: nothing yet
    assert.equal(notifs('uplink:').filter((x) => x.event_type === 'uplink_restored').length, 0);
    await report([{ id: uid('r'), kind: 'restored', since: t + 5000, stableSince: t + 43 * MIN, durationMs: 46 * MIN, bytes: 42 * MB, at: t + 46 * MIN }], gw2.apiToken).expect(200);
    const n = notifs('uplink:');
    const done = n.find((x) => x.event_type === 'uplink_restored');
    assert.ok(done, 'all-clear sent');
    assert.equal(done.silent, 1);
    assert.equal(done.priority, 'info');
    assert.match(done.body, /Die Notleitung war 46 Min\. aktiv und hat 112 MB verbraucht\./);
    assert.ok(n.find((x) => x.event_type === 'uplink_failover').revoked_at, 'the alarm is withdrawn');
    assert.equal(uplink.lineOf(gw.peer.id).active, 'lan');
    await adminApi('put', gw2.peer.id, '/uplink').send({ enabled: false }).expect(200);
  });

  it('backup_down → "Notleitung ausgefallen" (normal), backup_up ends it silently', async () => {
    await report([{ id: uid('d'), kind: 'backup_down', reason: 'router', at: Date.now() }]).expect(200);
    let n = notifs(`uplink-backup:${gw.peer.id}`);
    assert.equal(n.length, 1);
    assert.equal(n[0].title, 'Notleitung ausgefallen');
    assert.equal(n[0].priority, 'normal');
    assert.match(n[0].body, /Ersatzrouter antwortet nicht/);
    assert.equal(uplink.badge(gw.peer.id, { uplink: { enabled: true, state: 'standby', active: 'lan', backup: { state: 'down', reason: 'router' } } }).state, 'down');
    await report([{ id: uid('u'), kind: 'backup_up', at: Date.now() }]).expect(200);
    n = notifs(`uplink-backup:${gw.peer.id}`);
    assert.ok(n[0].revoked_at);
    assert.equal(n[1].event_type, 'uplink_backup_up');
    assert.equal(n[1].silent, 1);
  });

  it('volume 80 % / used up and unstable are notices; both_down and test only go to the log', async () => {
    await report([
      { id: uid('v'), kind: 'volume', level: 'warn', bytes: 410 * MB, limitBytes: 500 * MB, at: Date.now() },
      { id: uid('v'), kind: 'volume', level: 'exhausted', bytes: 501 * MB, limitBytes: 500 * MB, at: Date.now() + 1 },
      { id: uid('s'), kind: 'unstable', switches: 4, at: Date.now() + 2 },
      { id: uid('b'), kind: 'both_down', lostAt: Date.now() - 30000, at: Date.now() + 3 },
      { id: uid('t'), kind: 'test', ok: true, ms: 410, at: Date.now() + 4 },
    ]).expect(200);
    const vol = notifs(`uplink-volume:${gw.peer.id}`);
    assert.ok(vol.some((x) => x.title === 'Notleitung: Datenlimit erreicht'));
    assert.equal(notifs(`uplink-unstable:${gw.peer.id}`)[0].title, 'Leitung instabil');
    assert.equal(notifs('uplink:').length, 0);
    const ev = (await adminApi('get', gw.peer.id, '/uplink/events').expect(200)).body.events;
    assert.deepEqual(ev.map((e) => e.kind), ['test', 'both_down', 'unstable', 'volume', 'volume']);
    assert.deepEqual(ev[0].data, { ok: true, reason: null, ms: 410, active: false });
  });
});

describe('Hausalarm: raised to "hoch" with the landline (design question "Hochstufen im Hausalarm")', () => {
  let wlan;
  before(() => { wlan = require('../src/services/wlanGuard'); });
  beforeEach(async () => {
    reset();
    await enable(gw).expect(200);
    await adminApi('put', gw.peer.id, '/wlan').send({ enabled: true, devices: [{ mac: CAM1 }, { mac: CAM2 }], minDown: 2 }).expect(200);
  });
  const outage = (t) => gwReq('post', '/wlanguard').send({ events: [{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: false, startedAt: t, at: t + 1000 }] });

  it('landline gone with the router, then devices gone within 2 min → "hoch" at once', async () => {
    const t = Date.now() - 60000;
    await report([{ id: uid('f'), kind: 'failover', cause: 'router', lostAt: t, at: t + 35000 }]).expect(200);
    await outage(t + 45000).expect(200);
    const inc = db.prepare("SELECT * FROM wlan_incidents WHERE peer_id = ? AND kind = 'attack'").get(gw.peer.id);
    assert.equal(inc.level, 'high');
    const n = notifs(`wlan:${gw.peer.id}`);
    assert.equal(n[n.length - 1].event_id, 'wlan_attack');
    assert.equal(n[n.length - 1].title, 'Alarm: Internet weg und WLAN gestört');
    assert.match(n[n.length - 1].body, /Diese Meldung kam über die Notleitung\./);
    assert.ok(n[n.length - 1].data.facts.some((f) => f.value === 'hoch (hochgestuft)'));
    assert.ok(n[n.length - 1].data.facts.some((f) => f.value === '2 von 2'));
    assert.equal(n[n.length - 1].data.wlan.line.cause, 'router');
    // plugins see the kind "line"
    const ev = db.prepare("SELECT kind, level FROM home_alarm_events WHERE peer_id = ? ORDER BY id DESC LIMIT 1").get(gw.peer.id);
    assert.deepEqual({ ...ev }, { kind: 'line', level: 'high' });
  });

  it('devices gone first, the landline with the router a minute later → "mittel" is raised to "hoch"', async () => {
    const t = Date.now() - 90000;
    await outage(t).expect(200);
    assert.equal(db.prepare("SELECT level FROM wlan_incidents WHERE peer_id = ? AND kind = 'attack'").get(gw.peer.id).level, 'medium');
    await report([{ id: uid('f'), kind: 'failover', cause: 'router', lostAt: t + 60000, at: t + 90000 }]).expect(200);
    assert.equal(db.prepare("SELECT level FROM wlan_incidents WHERE peer_id = ? AND kind = 'attack'").get(gw.peer.id).level, 'high');
    const n = notifs(`wlan:${gw.peer.id}`);
    assert.ok(n.find((x) => x.event_id === 'wlan_outage').revoked_at, 'the "mittel" notice is withdrawn');
    assert.equal(n[n.length - 1].event_id, 'wlan_attack');
  });

  it('the provider alone (router answers) never raises', async () => {
    const t = Date.now() - 60000;
    await report([{ id: uid('f'), kind: 'failover', cause: 'isp', lostAt: t, at: t + 35000 }]).expect(200);
    await outage(t + 45000).expect(200);
    assert.equal(db.prepare("SELECT level FROM wlan_incidents WHERE peer_id = ? AND kind = 'attack'").get(gw.peer.id).level, 'medium');
  });

  it('more than 2 min apart: no raise', async () => {
    const t = Date.now() - 10 * MIN;
    await report([{ id: uid('f'), kind: 'failover', cause: 'router', lostAt: t, at: t + 35000 }]).expect(200);
    await outage(t + 5 * MIN).expect(200);
    assert.equal(db.prepare("SELECT level FROM wlan_incidents WHERE peer_id = ? AND kind = 'attack'").get(gw.peer.id).level, 'medium');
    assert.deepEqual(wlan.onLineLoss(gw.peer.id, t, 'router'), []);
  });
});

describe('the tab, the list and the addresses', () => {
  beforeEach(async () => { reset(); await enable(gw).expect(200); });

  it('GET …/uplink: addresses in settings only; status from the telemetry without any address', async () => {
    setTelemetry(gw, {
      gateway_version: '1.54.0', capabilities: CAPS, platformCheck: { failoverUplink: { ok: true, reason: null, counter: 'iptables' } },
      uplink: { enabled: true, state: 'standby', active: 'lan', backup: { state: 'ok', lastTestAt: Date.now(), lastTestOk: true, lastTestMs: 410 }, bytes: { gwToday: 1 * MB, gwMonth: 12 * MB }, limitBytes: 500 * MB, counter: 'iptables', router: ROUTER },
    });
    const v = (await adminApi('get', gw.peer.id, '/uplink').expect(200)).body.uplink;
    assert.equal(v.settings.router, ROUTER);
    assert.equal(v.status.bytes.month, 12 * MB);
    assert.equal(v.badge.state, 'ready');
    const { settings, ...rest } = v;
    assert.ok(!JSON.stringify(rest).includes('192.0.2.'), 'only the settings carry addresses (a stray telemetry field is dropped)');
    const list = (await agent.get('/api/v1/gateways').expect(200)).body;
    const g = (list.gateways || list).find((x) => x.peer_id === gw.peer.id);
    assert.equal(g.uplink.state, 'ready');
    assert.ok(!JSON.stringify(g.uplink).includes('192.0.2.'));
    setTelemetry(gw, { gateway_version: '1.54.0', capabilities: CAPS });
  });

  it('an older gateway: not supported, the version hint', async () => {
    setTelemetry(gw2, { gateway_version: '1.50.0', capabilities: ['netwatch'] });
    const v = (await adminApi('get', gw2.peer.id, '/uplink').expect(200)).body.uplink;
    assert.equal(v.supported, false);
    assert.equal(v.minGateway, uplink.MIN_GATEWAY);
    setTelemetry(gw2, { gateway_version: '1.54.0', capabilities: CAPS });
  });

  it('only admins: a member session 403, nobody 401', async () => {
    const argon2 = require('argon2');
    const hash = await argon2.hash('Plain!Pass1234', require('../src/utils/argon2Options'));
    db.prepare("INSERT INTO users (username, password_hash, role, self_service_enabled) VALUES ('uplink-member', ?, 'user', 1)").run(hash);
    const a = supertest.agent(app);
    const page = await a.get('/login');
    const c = page.text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
    await a.post('/login').type('form').send({ username: 'uplink-member', password: 'Plain!Pass1234', _csrf: c }).expect(302);
    const prof = await a.get('/profile').expect(200);
    const mc = prof.text.match(/csrfToken:\s*'([^']+)'/)[1];
    const r = await a.put('/api/v1/gateways/' + gw.peer.id + '/uplink').set('X-CSRF-Token', mc).send({ enabled: false });
    assert.equal(r.status, 403);
    const n = await supertest(app).get('/api/v1/gateways/' + gw.peer.id + '/uplink');
    assert.ok([401, 403].includes(n.status), String(n.status));
  });

  it('the log keeps 90 days and at most 1000 rows per gateway', () => {
    const now = Date.now();
    const ins = db.prepare("INSERT INTO uplink_events (peer_id, uid, kind, at, data, created_at) VALUES (?, ?, 'test', ?, '{}', ?)");
    ins.run(gw.peer.id, 'old-1', now - 91 * 24 * 60 * MIN, now);
    for (let i = 0; i < 1005; i++) ins.run(gw.peer.id, 'n-' + i, now - i, now);
    uplink.prune(gw.peer.id, now);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM uplink_events WHERE peer_id = ?').get(gw.peer.id).n, 1000);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM uplink_events WHERE uid = 'old-1'").get().n, 0);
  });
});
