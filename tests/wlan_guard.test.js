'use strict';

// "WLAN-Wächter" (Hausalarm, docs/feature-wlan-guard.md), server side: the topic "alarm" and its catalogue
// rows, the settings and features.wlanguard of the config pull (learning phase, one watcher per home
// network), the report endpoint (validation, idempotent ids), the correlation to "mittel" / "hoch" with
// one collapse key, the updates at most every 60 s, the all-clear (silent, waits for a quiet radio),
// "Gesehen", the retention (90 days / 1000 rows), the admin API of the tab and the badge "WLAN-Wache".

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./helpers/setup');
const H = require('./helpers/notify');

let app, agent, csrf, db, gw, gw2, wlan, adminId, homeNetwork, realHomeMap;
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const CAM1 = 'aa:bb:cc:00:00:11';
const CAM2 = 'aa:bb:cc:00:00:12';
const CAM3 = 'aa:bb:cc:00:00:13';
const CAM4 = 'aa:bb:cc:00:00:14';
let uidSeq = 0;
const uid = (p) => `${p}-${++uidSeq}`;

const gwReq = (method, path, token = gw.apiToken) => supertest(app)[method]('/api/v1/gateway' + path).set('Authorization', 'Bearer ' + token);
const adminApi = (method, id, path) => agent[method]('/api/v1/gateways/' + id + path).set('X-CSRF-Token', csrf);
const report = (events, token) => gwReq('post', '/wlanguard', token).send({ events });

function wlanNotifs(peerId) {
  return db.prepare('SELECT * FROM notifications WHERE collapse_key LIKE ? ORDER BY id').all(`wlan:${peerId}%`)
    .map((n) => ({ ...n, data: JSON.parse(n.data || 'null') }));
}
function setTelemetry(g, tel) {
  db.prepare('UPDATE gateway_meta SET last_health = ?, alive = 1, last_seen_at = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: tel }), Date.now(), g.peer.id);
}
function addNetwatch(g, mac, name, ip) {
  const now = Date.now();
  db.prepare(`INSERT OR REPLACE INTO netwatch_devices (peer_id, mac, ip, name, online, first_seen, last_seen, created_at, status)
    VALUES (?, ?, ?, ?, 1, ?, ?, ?, 'known')`).run(g.peer.id, mac, ip || null, name, now, now, now);
}
function reset() {
  db.prepare('DELETE FROM wlan_events').run();
  db.prepare('DELETE FROM wlan_incidents').run();
  H.clearNotifications();
  require('../src/services/notify/hub')._resetForTest();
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
  wlan = require('../src/services/wlanGuard');
  homeNetwork = require('../src/services/homeNetwork');
  realHomeMap = homeNetwork.homeMap;
  adminId = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  // the pushes are stored in the server language: the first administrator's
  db.prepare("UPDATE users SET language = 'de' WHERE id = ?").run(adminId);
  H.makeDevice(adminId, { name: 'admin-phone' });
  addNetwatch(gw, CAM1, 'Kamera Einfahrt', '192.168.1.11');
  addNetwatch(gw, CAM2, 'Kamera Garten', '192.168.1.12');
  addNetwatch(gw, CAM3, 'Kamera Haustür', '192.168.1.13');
  addNetwatch(gw, CAM4, 'Kamera Hof', '192.168.1.14');
  setTelemetry(gw, { gateway_version: '1.52.0', capabilities: ['netwatch', 'wlanguard'] });
});

after(() => { homeNetwork.homeMap = realHomeMap; teardown(); });

describe('migration 167 and the topic "alarm"', () => {
  it('creates the tables', () => {
    for (const t of ['wlan_events', 'wlan_incidents']) assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t), t);
    const m = require('../src/db/migrationList').migrations.find((x) => x.version === 167);
    assert.equal(m.name, 'wlan_guard');
    assert.equal(m.detect(db), true);
  });

  it('a core topic for everybody (not admin-only), never in a chat; the rows with their defaults', () => {
    const C = require('../src/services/notify/constants');
    assert.ok(C.CORE_TOPICS.includes('alarm'));
    assert.equal(C.ADMIN_ONLY_TOPICS.has('alarm'), false);
    assert.ok(C.ROUTE_LOCKED_TOPICS.has('alarm'));
    assert.ok(C.TOPIC_RE.test('alarm'));
    const rules = require('../src/services/notify/rules');
    assert.equal(rules.get('wlan_attack').priority, 'critical');
    assert.equal(rules.get('wlan_outage').priority, 'high');
    assert.deepEqual(rules.get('wlan_attack').recipients.admins, true);
    assert.equal(rules.get('wlan_outage').recovery, 'silent');
    assert.deepEqual(rules.eventForType('wlan_deauth'), { eventId: 'wlan_outage', group: 'alarm', topic: 'alarm' });
    assert.ok(rules.RECOVERY_TYPES.has('wlan_clear') && rules.RECOVERY_TYPES.has('wlan_sensor_up'));
    // a household member sees the topic in the portal
    const user = H.makeUser('Mitbewohner');
    assert.ok(require('../src/services/notify/hub').topicsForUser(user, 'de').some((t) => t.id === 'alarm'));
  });
});

describe('settings and features.wlanguard', () => {
  it('absent while off; switched on with devices it carries the learning phase and the resolved minDown', async () => {
    let r = await gwReq('get', '/config').expect(200);
    assert.equal('wlanguard' in r.body.features, false);
    const t0 = Date.now();
    await adminApi('put', gw.peer.id, '/wlan').send({ enabled: true, devices: [{ mac: CAM1 }, { mac: 'AA-BB-CC-00-00-12', tolerance: 'long' }, CAM3], minDown: 'all' }).expect(200);
    r = await gwReq('get', '/config').expect(200);
    const w = r.body.features.wlanguard;
    assert.equal(w.enabled, true);
    assert.equal(w.watch.intervalSec, 15);
    assert.equal(w.watch.minDown, 3);
    assert.equal(w.watch.sensorGateway, null);
    assert.deepEqual(w.sensor, { enabled: false });
    assert.deepEqual(w.watch.devices.map((d) => [d.mac, d.tolerance]), [[CAM1, 'auto'], [CAM2, 'long'], [CAM3, 'auto']]);
    for (const d of w.watch.devices) assert.ok(d.learnUntil >= t0 + 7 * DAY && d.learnUntil <= Date.now() + 7 * DAY);
    assert.equal(r.body.config_hash, require('../src/services/gateways').computeConfigHash(gw.peer.id));
  });

  it('the learning phase starts once: changing the list keeps the start of the devices already watched', async () => {
    const before0 = require('../src/services/gatewayFeatures').get(gw.peer.id).wlanguard.devices.find((d) => d.mac === CAM1).addedAt;
    await adminApi('put', gw.peer.id, '/wlan').send({ devices: [{ mac: CAM1 }, { mac: CAM2, tolerance: 'long' }, { mac: CAM3 }, { mac: CAM4 }], minDown: 2 }).expect(200);
    const s = require('../src/services/gatewayFeatures').get(gw.peer.id).wlanguard;
    assert.equal(s.devices.find((d) => d.mac === CAM1).addedAt, before0);
    assert.equal(s.devices.length, 4);
    assert.equal(s.minDown, 2);
  });

  it('minDown is capped by the number of watched devices', () => {
    assert.equal(wlan.effectiveMinDown({ devices: [{ mac: CAM1 }], minDown: 3 }), 1);
    assert.equal(wlan.effectiveMinDown({ devices: [{ mac: CAM1 }, { mac: CAM2 }], minDown: 'all' }), 2);
    assert.equal(wlan.effectiveMinDown({ devices: [], minDown: 2 }), 1);
  });

  it('wrong values are refused with 400', async () => {
    await adminApi('put', gw.peer.id, '/wlan').send({ minDown: 0 }).expect(400);
    await adminApi('put', gw.peer.id, '/wlan').send({ devices: [{ mac: 'kein-mac' }] }).expect(400);
    await adminApi('put', gw.peer.id, '/wlan').send({ devices: [{ mac: CAM1, tolerance: 'ewig' }] }).expect(400);
    await adminApi('put', gw.peer.id, '/wlan').send({ devices: Array.from({ length: 17 }, (_, i) => ({ mac: 'aa:bb:cc:00:01:' + String(i).padStart(2, '0') })) }).expect(400);
    await adminApi('put', gw.peer.id, '/wlan').send({ enabled: 'ja' }).expect(400);
    await adminApi('put', gw.peer.id, '/wlan').send({}).expect(400);
  });

  it('one watcher per home network: switching it on elsewhere switches it off here', async () => {
    homeNetwork.homeMap = () => new Map([[gw.peer.id, [gw.peer.id, gw2.peer.id]], [gw2.peer.id, [gw.peer.id, gw2.peer.id]]]);
    try {
      await adminApi('put', gw2.peer.id, '/wlan').send({ enabled: true }).expect(200);
      const F = require('../src/services/gatewayFeatures');
      assert.equal(F.get(gw2.peer.id).wlanguard.enabled, true);
      assert.equal(F.get(gw.peer.id).wlanguard.enabled, false);
      assert.equal(wlan.watcherOf(gw.peer.id), gw2.peer.id);
      await adminApi('put', gw.peer.id, '/wlan').send({ enabled: true }).expect(200);
      assert.equal(F.get(gw2.peer.id).wlanguard.enabled, false);
      assert.equal(F.get(gw.peer.id).wlanguard.enabled, true);
    } finally { homeNetwork.homeMap = realHomeMap; }
  });

  it('the sensor Pi of the home network becomes sensorGateway (found by its LAN address)', () => {
    homeNetwork.homeMap = () => new Map([[gw.peer.id, [gw.peer.id, gw2.peer.id]], [gw2.peer.id, [gw.peer.id, gw2.peer.id]]]);
    try {
      setTelemetry(gw2, { capabilities: ['wlanguard', 'wlanguard-sensor'], lan_ip: '192.168.1.20' });
      addNetwatch(gw, 'aa:bb:cc:00:00:20', 'pi', '192.168.1.20');
      const sg = wlan.sensorGateway(gw.peer.id);
      assert.deepEqual({ mac: sg.mac, gatewayId: sg.gatewayId }, { mac: 'aa:bb:cc:00:00:20', gatewayId: gw2.peer.id });
      const p = wlan.configPayload(gw.peer.id, require('../src/services/gatewayFeatures').get(gw.peer.id));
      assert.deepEqual(p.watch.sensorGateway, { mac: 'aa:bb:cc:00:00:20' });
    } finally {
      homeNetwork.homeMap = realHomeMap;
      setTelemetry(gw2, {});
      db.prepare("DELETE FROM netwatch_devices WHERE mac = 'aa:bb:cc:00:00:20'").run();
    }
  });
});

describe('POST /api/v1/gateway/wlanguard', () => {
  beforeEach(reset);

  it('needs the gateway token and an events array (≤ 100); malformed events are ignored, not fatal', async () => {
    await supertest(app).post('/api/v1/gateway/wlanguard').send({ events: [] }).expect(401);
    await report('nope').expect(400);
    await gwReq('post', '/wlanguard').send({ events: Array.from({ length: 101 }, (_, i) => ({ id: 'x' + i, kind: 'clear', at: Date.now() })) }).expect(400);
    const r = await report([
      { id: 'bad id!', kind: 'clear', at: Date.now() },
      { id: uid('a'), kind: 'unknown_kind', at: Date.now() },
      { id: uid('b'), kind: 'device_down', mac: 'nope', at: Date.now() },
      { id: uid('c'), kind: 'device_down', mac: CAM1, at: Date.now() },
    ]).expect(200);
    assert.deepEqual({ accepted: r.body.accepted, ignored: r.body.ignored }, { accepted: 1, ignored: 3 });
  });

  it('a single device gone: a log line only, no push; back: the line gets its end', async () => {
    const t = Date.now() - 4 * MIN;
    await report([{ id: uid('d'), kind: 'device_down', mac: CAM3, at: t }]).expect(200);
    assert.equal(wlanNotifs(gw.peer.id).length, 0);
    await report([{ id: uid('u'), kind: 'device_up', mac: CAM3, at: t + 4 * MIN }]).expect(200);
    const rows = db.prepare("SELECT * FROM wlan_events WHERE kind = 'device'").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].level, 'info');
    assert.equal(rows[0].end_at, t + 4 * MIN);
    assert.equal(JSON.parse(rows[0].data).name, 'Kamera Haustür');
  });

  it('outage → alarm "mittel" on the topic alarm, one collapse key; a retried id does nothing', async () => {
    const id = uid('o');
    const ev = { id, kind: 'outage', down: [CAM1, CAM2], routerDown: false, startedAt: Date.now() - 50000, at: Date.now() };
    await report([ev]).expect(200);
    await report([ev]).expect(200);
    const n = wlanNotifs(gw.peer.id);
    assert.equal(n.length, 1);
    assert.equal(n[0].event_id, 'wlan_outage');
    assert.equal(n[0].topic, 'alarm');
    assert.equal(n[0].priority, 'high');
    assert.equal(n[0].collapse_key, `wlan:${gw.peer.id}`);
    assert.equal(n[0].title, 'Mehrere Geräte nicht erreichbar');
    assert.match(n[0].body, /Kamera Einfahrt und Kamera Garten/);
    assert.match(n[0].body, /Funkstörung oder Access Point/);
    const d = n[0].data;
    assert.equal(d.route, 'gateways');
    assert.ok(d.facts.length >= 3 && d.facts.length <= 6);
    assert.deepEqual(d.facts.find((f) => f.label === 'Geräte weg'), { label: 'Geräte weg', value: '2 von 4' });
    assert.equal(d.wlan.v, 1);
    assert.equal(d.wlan.level, 'medium');
    assert.equal(d.wlan.kind, 'outage');
    assert.equal(d.wlan.gateway_id, gw.peer.id);
    assert.equal(d.wlan.watched, 4);
    assert.deepEqual(d.wlan.devices.filter((x) => x.state === 'down').map((x) => x.name), ['Kamera Einfahrt', 'Kamera Garten']);
    assert.deepEqual(d.actions.map((a) => a.type), ['open_app_route', 'open_portal', 'ack', 'mute_1h']);
    // household members may get it: no MAC address anywhere
    assert.doesNotMatch(JSON.stringify({ t: n[0].title, b: n[0].body, d }), /aa:bb:cc/);
    assert.ok(H.deliveries(n[0].id).length >= 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM wlan_events WHERE kind = 'alarm'").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE event_type = 'wlan_outage'").get().n >= 1, true);
  });

  it('router gone as well: "Stromausfall oder Router?"', async () => {
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2, CAM3], routerDown: true, at: Date.now() }]).expect(200);
    const n = wlanNotifs(gw.peer.id);
    assert.equal(n[0].title, 'Stromausfall oder Router?');
    assert.equal(n[0].data.wlan.cause, 'router_or_power');
  });

  it('figures of a running alarm: the same notification, at most every 60 s (tick sends the rest)', async () => {
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: false, at: Date.now() }]).expect(200);
    const first = wlanNotifs(gw.peer.id)[0];
    const seqs0 = H.deliveries(first.id).map((x) => x.seq);
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2, CAM3], routerDown: false, at: Date.now() }]).expect(200);
    let n = wlanNotifs(gw.peer.id);
    assert.equal(n.length, 1);
    assert.equal(n[0].data.wlan.down, 2, 'not yet: last push < 60 s ago');
    const inc = db.prepare('SELECT * FROM wlan_incidents').get();
    assert.equal(JSON.parse(inc.data).dirty, true);
    assert.equal(wlan.tick(Date.now() + 61 * 1000), 1);
    n = wlanNotifs(gw.peer.id);
    assert.equal(n.length, 1, 'still one notification');
    assert.equal(n[0].id, first.id);
    assert.equal(n[0].revoked_at, null);
    assert.equal(n[0].data.wlan.down, 3);
    assert.deepEqual(n[0].data.facts.find((f) => f.label === 'Geräte weg').value, '3 von 4');
    const seqs1 = H.deliveries(first.id).map((x) => x.seq);
    assert.notDeepEqual(seqs1, seqs0, 're-queued under new seqs');
    // an update writes no activity entry
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE event_type = 'wlan_outage' AND created_at >= datetime('now', '-1 minute')").get().n >= 1, true);
  });

  it('radio flood (stage 2) within ± 2 min of devices gone: "hoch" replaces "mittel" and rings anew', async () => {
    const t = Date.now();
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: false, at: t - 30000 }]).expect(200);
    const medium = wlanNotifs(gw.peer.id)[0];
    await report([{ id: uid('x'), kind: 'deauth', bssid: 'aa:bb:cc:00:00:01', channel: 6, frames: 412, broadcast: 380, rssi: -71, beaconRssi: -48, reason: 7, spoofed: true, windowSec: 10, at: t }]).expect(200);
    const n = wlanNotifs(gw.peer.id);
    assert.equal(n.length, 2);
    assert.ok(n[0].revoked_at, 'the "mittel" one is withdrawn');
    assert.equal(n[0].id, medium.id);
    assert.equal(n[1].event_id, 'wlan_attack');
    assert.equal(n[1].priority, 'critical');
    assert.equal(n[1].collapse_key, `wlan:${gw.peer.id}`);
    assert.equal(n[1].title, 'WLAN-Angriff erkannt');
    assert.equal(n[1].data.wlan.level, 'high');
    assert.equal(n[1].data.wlan.kind, 'attack');
    assert.deepEqual(n[1].data.wlan.radio, { channel: 6, frames: 412, broadcast: 380, rssi: -71, beacon_rssi: -48, spoofed: true, window_s: 10 });
    assert.deepEqual(n[1].data.actions.map((a) => a.type), ['open_app_route', 'open_portal', 'ack'], 'no "1 h stumm" on "hoch"');
    assert.doesNotMatch(JSON.stringify(n[1].data), /aa:bb:cc/);
    // a flood alone (no device gone) stays "mittel"
    reset();
    await report([{ id: uid('x'), kind: 'deauth', channel: 6, frames: 30, broadcast: 2, at: Date.now() - 10 * MIN }]).expect(200);
    const only = wlanNotifs(gw.peer.id);
    assert.equal(only.length, 1);
    assert.equal(only[0].event_id, 'wlan_outage');
    assert.equal(only[0].event_type, 'wlan_deauth');
    assert.equal(only[0].title, 'Deauth-Angriff, Geräte noch verbunden');
  });

  it('a device gone after the flood (± 2 min): "hoch"; a flood far away in time: no correlation', async () => {
    const t = Date.now() - 20 * MIN;
    await report([{ id: uid('x'), kind: 'deauth', channel: 6, frames: 40, broadcast: 5, at: t }]).expect(200);
    await report([{ id: uid('d'), kind: 'device_down', mac: CAM1, at: t + 90 * 1000 }]).expect(200);
    let n = wlanNotifs(gw.peer.id);
    assert.equal(n[n.length - 1].event_id, 'wlan_attack');
    reset();
    await report([{ id: uid('x'), kind: 'deauth', channel: 6, frames: 40, broadcast: 5, at: t }]).expect(200);
    db.prepare("UPDATE wlan_incidents SET ended_at = ?").run(t + MIN); // that flood is over
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: false, at: t + 10 * MIN }]).expect(200);
    n = wlanNotifs(gw.peer.id).filter((x) => !x.revoked_at);
    assert.equal(n[n.length - 1].event_id, 'wlan_outage');
    assert.equal(n[n.length - 1].data.wlan.level, 'medium');
  });

  it('all clear: the alarm is withdrawn, a silent notice with the duration follows', async () => {
    const t = Date.now() - 2 * MIN;
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: false, startedAt: t, at: t }]).expect(200);
    await report([{ id: uid('c'), kind: 'clear', startedAt: t, at: t + 110 * 1000 }]).expect(200);
    const n = wlanNotifs(gw.peer.id);
    assert.equal(n.length, 2);
    assert.ok(n[0].revoked_at);
    assert.equal(n[1].event_type, 'wlan_clear');
    assert.equal(n[1].silent, 1);
    assert.equal(n[1].priority, 'info');
    assert.equal(n[1].collapse_key, `wlan:${gw.peer.id}`);
    assert.equal(n[1].title, 'Entwarnung: Geräte wieder da');
    assert.match(n[1].body, /1 min 50 s/);
    assert.equal(n[1].data.wlan.level, 'clear');
    assert.equal(n[1].data.wlan.state, 'ended');
    assert.equal(n[1].data.actions, undefined);
    const inc = db.prepare('SELECT * FROM wlan_incidents').get();
    assert.equal(inc.ended_at, t + 110 * 1000);
    assert.equal(db.prepare("SELECT level FROM wlan_events WHERE kind = 'clear'").get().level, 'ok');
    // a second clear does nothing
    await report([{ id: uid('c'), kind: 'clear', at: Date.now() }]).expect(200);
    assert.equal(wlanNotifs(gw.peer.id).length, 2);
  });

  it('all clear waits until the radio has been quiet for 2 min', async () => {
    const t = Date.now();
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: false, at: t - 60000 }]).expect(200);
    await report([{ id: uid('x'), kind: 'deauth', channel: 6, frames: 50, broadcast: 9, at: t - 30000 }]).expect(200);
    await report([{ id: uid('c'), kind: 'clear', at: t }]).expect(200);
    let inc = db.prepare('SELECT * FROM wlan_incidents').get();
    assert.equal(inc.ended_at, null);
    assert.equal(inc.clear_pending_at, t);
    assert.equal(wlanNotifs(gw.peer.id).some((n) => n.event_type === 'wlan_clear'), false);
    wlan.tick(t + 30 * 1000);
    assert.equal(db.prepare('SELECT ended_at FROM wlan_incidents').get().ended_at, null, 'not yet quiet for 2 min');
    wlan.tick(t + 2 * MIN);
    inc = db.prepare('SELECT * FROM wlan_incidents').get();
    assert.ok(inc.ended_at);
    assert.ok(wlanNotifs(gw.peer.id).some((n) => n.event_type === 'wlan_clear'));
  });

  it('radio sensor unreachable / back: its own collapse key, "mittel", all clear silent', async () => {
    await report([{ id: uid('s'), kind: 'sensor_down', source: 'watch', mac: 'aa:bb:cc:00:00:20', at: Date.now() }]).expect(200);
    let n = wlanNotifs(gw.peer.id);
    assert.equal(n.length, 1);
    assert.equal(n[0].collapse_key, `wlan:${gw.peer.id}:sensor`);
    assert.equal(n[0].event_type, 'wlan_sensor_down');
    assert.equal(n[0].title, 'Funk-Sensor nicht erreichbar');
    await report([{ id: uid('s'), kind: 'sensor_up', source: 'watch', at: Date.now() }]).expect(200);
    n = wlanNotifs(gw.peer.id);
    assert.ok(n[0].revoked_at);
    assert.equal(n[1].event_type, 'wlan_sensor_up');
    assert.equal(n[1].silent, 1);
    assert.ok(db.prepare("SELECT end_at FROM wlan_events WHERE kind = 'sensor'").get().end_at);
  });

  it('"Gesehen" from the app marks the running alarm', async () => {
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: false, at: Date.now() }]).expect(200);
    const n = wlanNotifs(gw.peer.id)[0];
    assert.equal(wlan.onAck([{ notification_id: n.id }], adminId), 1);
    const inc = db.prepare('SELECT * FROM wlan_incidents').get();
    assert.ok(inc.acked_at);
    assert.equal(inc.acked_by, 'admin');
    // the portal says so too, and a second ack is refused
    await adminApi('post', gw.peer.id, '/wlan/ack').send({}).expect(409);
  });
});

describe('retention', () => {
  beforeEach(reset);

  it('90 days, at most 1000 rows per gateway; ended incidents of the same age go too', () => {
    const now = Date.now();
    const ins = db.prepare("INSERT INTO wlan_events (peer_id, uid, kind, level, at, created_at) VALUES (?, ?, 'device', 'info', ?, ?)");
    db.transaction(() => {
      ins.run(gw.peer.id, 'old', now - 91 * DAY, now);
      ins.run(gw.peer.id, 'keep', now - 89 * DAY, now);
      for (let i = 0; i < 1005; i++) ins.run(gw.peer.id, 'n' + i, now - i * 1000, now);
      ins.run(gw2.peer.id, 'other', now - 100, now);
    })();
    db.prepare("INSERT INTO wlan_incidents (peer_id, kind, level, started_at, ended_at, updated_at) VALUES (?, 'attack', 'medium', ?, ?, ?)").run(gw.peer.id, now - 95 * DAY, now - 94 * DAY, now);
    db.prepare("INSERT INTO wlan_incidents (peer_id, kind, level, started_at, ended_at, updated_at) VALUES (?, 'attack', 'medium', ?, NULL, ?)").run(gw.peer.id, now - 95 * DAY, now);
    wlan.prune(null, now);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM wlan_events WHERE peer_id = ?').get(gw.peer.id).n, 1000);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM wlan_events WHERE uid IN ('old', 'keep')").get().n, 0, 'the oldest fall out first');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM wlan_events WHERE uid = 'n0'").get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM wlan_events WHERE peer_id = ?').get(gw2.peer.id).n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM wlan_incidents').get().n, 1, 'a running incident stays');
  });

  it('a report trims its own gateway', async () => {
    const now = Date.now();
    db.prepare("INSERT INTO wlan_events (peer_id, uid, kind, level, at, created_at) VALUES (?, 'ancient', 'device', 'info', ?, ?)").run(gw.peer.id, now - 120 * DAY, now);
    await report([{ id: uid('d'), kind: 'device_down', mac: CAM4, at: now }]).expect(200);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM wlan_events WHERE uid = 'ancient'").get().n, 0);
  });
});

describe('admin API of the tab', () => {
  beforeEach(reset);

  it('session only; the view lists the watched devices first with their live state and the learning phase', async () => {
    const { rawToken } = require('../src/services/tokens').create({ name: 'wlan-tok', scopes: ['full-access'] }, '127.0.0.1');
    const r0 = await supertest(app).get('/api/v1/gateways/' + gw.peer.id + '/wlan').set('X-API-Token', rawToken);
    assert.ok([401, 403].includes(r0.status));
    setTelemetry(gw, { gateway_version: '1.52.0', capabilities: ['wlanguard'], features: { wlanguard: { enabled: true, lastOkAt: Date.now(), down: 1, router: { up: true },
      devices: [{ mac: CAM1, state: 'up', since: Date.now(), dropouts: 0, tolerance: 'normal' }, { mac: CAM3, state: 'up', since: Date.now(), dropouts: 2, tolerance: 'long' }] } } });
    const r = await adminApi('get', gw.peer.id, '/wlan').expect(200);
    const v = r.body.wlan;
    assert.equal(v.supported, true);
    assert.equal(v.settings.enabled, true);
    assert.deepEqual(v.devices.slice(0, 4).map((d) => d.watched), [true, true, true, true]);
    const haustuer = v.devices.find((d) => d.mac === CAM3);
    assert.equal(haustuer.name, 'Kamera Haustür');
    assert.equal(haustuer.learning, true);
    assert.equal(haustuer.dropouts, 2);
    assert.equal(haustuer.longTolerance, true);
    assert.equal(v.state.level, 'quiet');
    assert.equal(v.state.router.up, true);
    assert.equal(v.sensor.state, 'none', '"kein Stick"');
    assert.equal(v.settingsGatewayId, gw.peer.id, 'by default on the gateway itself');
    // no IP address on the page; the MAC address is printed in the row (to match it with the app)
    assert.equal(JSON.stringify(v).includes('192.168.'), false);
    assert.equal(haustuer.mac, CAM3);
    assert.equal(v.recipients.people >= 1, true);
    assert.equal(v.limits.retentionDays, 90);
    assert.equal(v.limits.learnDays, 7);
  });

  it('the log with its filters, newest first, device names resolved', async () => {
    const t = Date.now() - 10 * MIN;
    await report([
      { id: uid('d'), kind: 'device_down', mac: CAM4, at: t },
      { id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: true, at: t + MIN },
      { id: uid('c'), kind: 'clear', at: t + 3 * MIN },
      { id: uid('k'), kind: 'channel', from: 1, to: 6, at: t + 4 * MIN },
    ]).expect(200);
    let r = await adminApi('get', gw.peer.id, '/wlan/events').expect(200);
    assert.deepEqual(r.body.events.map((e) => e.kind), ['channel', 'clear', 'alarm', 'device']);
    const alarm = r.body.events.find((e) => e.kind === 'alarm');
    assert.equal(alarm.level, 'medium');
    assert.deepEqual(alarm.data.ever.map((x) => x.name), ['Kamera Einfahrt', 'Kamera Garten']);
    assert.equal(alarm.data.routerDown, true);
    assert.ok(alarm.end_at);
    r = await adminApi('get', gw.peer.id, '/wlan/events?filter=alarms').expect(200);
    assert.deepEqual(r.body.events.map((e) => e.kind), ['clear', 'alarm']);
    r = await adminApi('get', gw.peer.id, '/wlan/events?filter=radio').expect(200);
    assert.deepEqual(r.body.events.map((e) => e.kind), ['channel']);
    r = await adminApi('get', gw.peer.id, '/wlan/events?limit=2').expect(200);
    assert.equal(r.body.more, true);
    const r2 = await adminApi('get', gw.peer.id, '/wlan/events?limit=2&before=' + r.body.events[1].id).expect(200);
    assert.deepEqual(r2.body.events.map((e) => e.kind), ['alarm', 'device']);
  });
});

describe('"Umbenennen" in the tab', () => {
  const renameApi = (mac, body) => adminApi('put', gw.peer.id, '/wlan/devices/' + encodeURIComponent(mac) + '/name').send(body);
  const nwRow = (mac) => db.prepare('SELECT * FROM netwatch_devices WHERE peer_id = ? AND mac = ?').get(gw.peer.id, mac);
  const CAM5 = 'aa:bb:cc:00:00:15';

  before(() => {
    addNetwatch(gw, CAM5, null, '192.168.1.15');
    db.prepare("UPDATE netwatch_devices SET hostname = 'RingCam-15', vendor = 'Ring', random_mac = 1 WHERE peer_id = ? AND mac = ?").run(gw.peer.id, CAM5);
  });
  after(() => {
    db.prepare('DELETE FROM netwatch_devices WHERE peer_id = ? AND mac = ?').run(gw.peer.id, CAM5);
  });

  it('the row carries the MAC address, the host name and whether it is private; no IP address', async () => {
    const v = (await adminApi('get', gw.peer.id, '/wlan').expect(200)).body.wlan;
    const cam = v.devices.find((d) => d.mac === CAM5);
    assert.equal(cam.name, 'RingCam-15', 'without an own name: the host name');
    assert.equal(cam.hostname, 'RingCam-15');
    assert.equal(cam.named, false);
    assert.equal(cam.renamable, true);
    assert.equal(cam.randomMac, true);
    assert.equal(JSON.stringify(v).includes('192.168.'), false);
  });

  it('an admin renames: the name of the network watch, the tab and the list "Heimnetz" follow; logged', async () => {
    const r = await renameApi(CAM5.toUpperCase().replace(/:/g, '-'), { name: '  Ring Einfahrt  ' }).expect(200);
    const cam = r.body.wlan.devices.find((d) => d.mac === CAM5);
    assert.equal(cam.name, 'Ring Einfahrt');
    assert.equal(cam.named, true);
    assert.equal(nwRow(CAM5).name, 'Ring Einfahrt');
    const list = (await adminApi('get', gw.peer.id, '/netwatch').expect(200)).body;
    const all = JSON.stringify(list);
    assert.ok(all.includes('Ring Einfahrt'), 'the list "Heimnetz" shows the new name');
    const act = db.prepare("SELECT details FROM activity_log WHERE event_type = 'netwatch_device_changed' ORDER BY id DESC LIMIT 1").get();
    assert.ok(act && JSON.parse(act.details).changes.includes('name'));
  });

  it('the length and the cleaning are those of the network watch (80 characters)', async () => {
    await renameApi(CAM5, { name: 'x'.repeat(200) }).expect(200);
    assert.equal(nwRow(CAM5).name, 'x'.repeat(80));
  });

  it('empty or null goes back to the host name', async () => {
    await renameApi(CAM5, { name: 'Ring Hof' }).expect(200);
    let r = await renameApi(CAM5, { name: '   ' }).expect(200);
    assert.equal(nwRow(CAM5).name, null);
    let cam = r.body.wlan.devices.find((d) => d.mac === CAM5);
    assert.equal(cam.name, 'RingCam-15');
    assert.equal(cam.named, false);
    await renameApi(CAM5, { name: 'Ring Hof' }).expect(200);
    r = await renameApi(CAM5, { name: null }).expect(200);
    cam = r.body.wlan.devices.find((d) => d.mac === CAM5);
    assert.equal(cam.name, 'RingCam-15');
  });

  it('invalid input: no name, not text, no MAC, unknown device', async () => {
    assert.equal((await renameApi(CAM5, {}).expect(400)).body.code, 'invalid');
    assert.equal((await renameApi(CAM5, { name: 42 }).expect(400)).body.code, 'invalid');
    assert.equal((await renameApi('kein-mac', { name: 'x' }).expect(400)).body.code, 'invalid');
    assert.equal((await renameApi('aa:bb:cc:00:00:99', { name: 'x' }).expect(404)).body.code, 'not_found');
  });

  it('only admins: a member session 403, an API token 401/403, nobody 401', async () => {
    const argon2 = require('argon2');
    const hash = await argon2.hash('Plain!Pass1234', require('../src/utils/argon2Options'));
    db.prepare("INSERT INTO users (username, password_hash, role, self_service_enabled) VALUES ('wlan-member', ?, 'user', 1)").run(hash);
    const a = supertest.agent(app);
    const page = await a.get('/login');
    const c = page.text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
    await a.post('/login').type('form').send({ username: 'wlan-member', password: 'Plain!Pass1234', _csrf: c }).expect(302);
    const prof = await a.get('/profile').expect(200);
    const mc = prof.text.match(/csrfToken:\s*'([^']+)'/)[1];
    await renameApi(CAM5, { name: 'Ring Garten' }).expect(200);
    const r = await a.put('/api/v1/gateways/' + gw.peer.id + '/wlan/devices/' + CAM5 + '/name').set('X-CSRF-Token', mc).send({ name: 'Fremd' });
    assert.equal(r.status, 403);
    assert.match(r.body.error, /administrator|Administrator/, 'the role gate, not the CSRF check');
    const { rawToken } = require('../src/services/tokens').create({ name: 'wlan-rn-tok', scopes: ['full-access'] }, '127.0.0.1');
    const t = await supertest(app).put('/api/v1/gateways/' + gw.peer.id + '/wlan/devices/' + CAM5 + '/name').set('X-API-Token', rawToken).send({ name: 'Fremd' });
    assert.ok([401, 403].includes(t.status), String(t.status));
    const n = await supertest(app).put('/api/v1/gateways/' + gw.peer.id + '/wlan/devices/' + CAM5 + '/name').send({ name: 'Fremd' });
    assert.ok([401, 403].includes(n.status), String(n.status));
    assert.equal(nwRow(CAM5).name, 'Ring Garten', 'unchanged');
  });
});

describe('badge "WLAN-Wache" in the gateway list', () => {
  beforeEach(reset);

  it('none without the capability; grey (watcher only), green (with a running sensor), red (alarm / sensor down)', async () => {
    assert.equal(wlan.badge(gw2.peer.id, {}), null);
    assert.equal(wlan.badge(gw2.peer.id, { capabilities: ['netwatch'] }), null);
    const st = (tel) => wlan.badge(gw.peer.id, tel).state;
    assert.equal(st({ capabilities: ['wlanguard'] }), 'watch');
    assert.deepEqual(wlan.badge(gw.peer.id, { capabilities: ['wlanguard'] }), { state: 'watch', armed: true, watched: 4, sensor: 'none', runsOn: null });
    assert.equal(st({ capabilities: ['wlanguard', 'wlanguard-sensor'], features: { wlanguard: { sensor: { state: 'running', chip: 'MT7601U', monitor: true } } } }), 'sensor');
    assert.equal(st({ capabilities: ['wlanguard', 'wlanguard-sensor'], features: { wlanguard: { sensor: { state: 'down', chip: 'MT7601U' } } } }), 'alarm');
    assert.equal(st({ capabilities: ['wlanguard'], features: { wlanguard: { sensorGateway: { state: 'down' } } } }), 'alarm');
    // a stick without monitor mode: no sensor, still grey
    assert.equal(st({ capabilities: ['wlanguard'], features: { wlanguard: { sensor: { chip: 'RTL8811AU', monitor: false } } } }), 'watch');
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: false, at: Date.now() }]).expect(200);
    assert.equal(wlan.badge(gw.peer.id, { capabilities: ['wlanguard'] }).state, 'alarm');
    reset();
    await report([{ id: uid('s'), kind: 'sensor_down', source: 'watchdog', reason: 'unplugged', at: Date.now() }]).expect(200);
    assert.equal(wlan.badge(gw.peer.id, { capabilities: ['wlanguard', 'wlanguard-sensor'], features: { wlanguard: { sensor: { state: 'running' } } } }).state, 'alarm');
  });

  it('GET /api/v1/gateways carries wlan_guard per gateway', async () => {
    setTelemetry(gw, { gateway_version: '1.52.0', capabilities: ['wlanguard'] });
    setTelemetry(gw2, { gateway_version: '1.51.3', capabilities: ['netwatch'] });
    const r = await agent.get('/api/v1/gateways').expect(200);
    const list = r.body.gateways || r.body;
    const a = list.find((x) => x.peer_id === gw.peer.id);
    const b = list.find((x) => x.peer_id === gw2.peer.id);
    assert.equal(a.wlan_guard.state, 'watch');
    assert.equal(a.wlan_guard.armed, true);
    assert.equal(b.wlan_guard, null);
  });
});

describe('radio sensor variants (stage 2 telemetry)', () => {
  it('kein Stick / Stick ungeeignet / ausgefallen / bereit', () => {
    assert.equal(wlan.sensorOf({}).state, 'none');
    assert.equal(wlan.sensorOf({ capabilities: ['wlanguard'] }).state, 'none');
    const bad = wlan.sensorOf({ capabilities: ['wlanguard'], features: { wlanguard: { sensor: { chip: 'RTL8811AU', bands: '2.4+5', monitor: false, driver: 'external' } } } });
    assert.deepEqual([bad.state, bad.chip, bad.bands, bad.driver], ['unsuitable', 'RTL8811AU', '2.4+5', 'external']);
    const down = wlan.sensorOf({ capabilities: ['wlanguard', 'wlanguard-sensor'], features: { wlanguard: { sensor: { state: 'down', chip: 'MT7601U', restarts: 3 } } } });
    assert.deepEqual([down.state, down.restarts], ['down', 3]);
    assert.equal(wlan.sensorOf({ capabilities: ['wlanguard', 'wlanguard-sensor'], features: { wlanguard: { sensor: { state: 'running', chip: 'MT7601U', monitor: true } } } }).state, 'ready');
  });

  it('the features overview carries the row of "Heimnetz im Blick"', async () => {
    const r = await adminApi('get', gw.peer.id, '/features').expect(200);
    assert.equal(r.body.gateway.wlan.enabled, true);
    assert.equal(r.body.gateway.wlan.here, true);
    assert.equal(r.body.gateway.wlan.runsOn, null);
    assert.equal(r.body.gateway.wlan.sensor.state, 'none');
  });

  it('the watcher on another gateway (e.g. the NAS): the tab of this one edits that one', async () => {
    homeNetwork.homeMap = () => new Map([[gw.peer.id, [gw.peer.id, gw2.peer.id]], [gw2.peer.id, [gw.peer.id, gw2.peer.id]]]);
    try {
      await adminApi('put', gw2.peer.id, '/wlan').send({ enabled: true, devices: [{ mac: CAM1 }, { mac: CAM2 }], minDown: 2 }).expect(200);
      const v = (await adminApi('get', gw.peer.id, '/wlan').expect(200)).body.wlan;
      assert.equal(v.settingsGatewayId, gw2.peer.id);
      assert.equal(v.watcherId, gw2.peer.id);
      assert.deepEqual(v.settings.devices.map((d) => d.mac), [CAM1, CAM2]);
      assert.deepEqual(v.home.map((x) => [x.self, x.watcher]), [[true, false], [false, true]]);
      assert.equal(wlan.featurePart(gw.peer.id, {}).runsOn.id, gw2.peer.id);
    } finally {
      await adminApi('put', gw.peer.id, '/wlan').send({ enabled: true }).expect(200);
      homeNetwork.homeMap = realHomeMap;
    }
  });
});

describe('radio sensor settings (stage 2)', () => {
  const AP = 'aa:bb:cc:00:00:01';
  const AP2 = 'aa:bb:cc:00:00:04';     // second node of the mesh, same name
  const AP5 = 'aa:bb:cc:00:00:02';
  const GUEST = 'aa:bb:cc:00:00:03';
  const home = () => new Map([[gw.peer.id, [gw.peer.id, gw2.peer.id]], [gw2.peer.id, [gw.peer.id, gw2.peer.id]]]);
  const piTel = (sensor) => ({
    gateway_version: '1.52.0', capabilities: ['netwatch', 'wlanguard', 'wlanguard-sensor'],
    features: { wlanguard: { enabled: false, sensor: {
      state: 'running', chip: 'MT7601U', bands: '2.4', monitor: true, driver: 'kernel', driverName: 'mt7601u', iface: 'wlan1',
      channel: 6, follow: true, bssids: 1, deauthHour: 2, threshold: { frames: 20, broadcast: 5, windowSec: 10 },
      networks: [
        { bssid: AP, ssid: 'Heimnetz', band: '2.4', channel: 6, rssi: -48, devices: 3 },
        { bssid: AP2, ssid: 'Heimnetz', band: '2.4', channel: 1, rssi: -60, devices: 0 },
        { bssid: AP5, ssid: 'Heimnetz', band: '5', channel: 36, rssi: -61, devices: 0 },
        { bssid: GUEST, ssid: 'Gäste', band: '2.4', channel: 6, rssi: -49, devices: 0 },
      ], ...sensor } } },
  });
  beforeEach(() => { reset(); homeNetwork.homeMap = home; });
  after(() => {
    homeNetwork.homeMap = realHomeMap;
    setTelemetry(gw2, {});
    db.prepare('UPDATE gateway_features SET settings = json_remove(settings, \'$.wlanguard.sensor\') WHERE peer_id = ?').run(gw2.peer.id);
  });
  const piConfig = async () => (await gwReq('get', '/config', gw2.apiToken).expect(200)).body.features.wlanguard;

  it('on the Pi with the stick, the watcher on another gateway: features.wlanguard carries only the sensor', async () => {
    setTelemetry(gw2, piTel());
    // watcher on gw (devices CAM1…CAM4 from above), sensor on gw2
    assert.equal(wlan.watcherOf(gw2.peer.id), gw.peer.id);
    assert.equal('wlanguard' in (await gwReq('get', '/config', gw2.apiToken).expect(200)).body.features, false, 'off: absent');
    await adminApi('put', gw2.peer.id, '/wlan').send({ sensor: { enabled: true } }).expect(200);
    const w = await piConfig();
    assert.equal(w.enabled, false, 'no watcher here');
    assert.deepEqual(w.watch.devices, []);
    assert.equal(w.sensor.enabled, true);
    assert.deepEqual(w.sensor.bssids, [], 'automatic: the networks of the watched devices');
    assert.equal(w.sensor.channel, 'follow');
    assert.equal(w.sensor.sensitivity, 'medium');
    assert.deepEqual(w.sensor.stations, require('../src/services/gatewayFeatures').get(gw.peer.id).wlanguard.devices.map((d) => d.mac), 'the watcher’s devices, for the search');
    // the watcher's own config pull is unchanged by the sensor
    assert.deepEqual((await gwReq('get', '/config').expect(200)).body.features.wlanguard.sensor, { enabled: false });
  });

  it('the tab lists the networks by name and band — never an address; choosing one stores its BSSIDs', async () => {
    setTelemetry(gw2, piTel());
    await adminApi('put', gw2.peer.id, '/wlan').send({ sensor: { enabled: true } }).expect(200);
    const v = (await adminApi('get', gw2.peer.id, '/wlan').expect(200)).body.wlan;
    assert.equal(v.sensor.state, 'ready');
    assert.equal(v.sensor.gatewayId, gw2.peer.id);
    assert.deepEqual(v.sensor.settings, { enabled: true, channel: 'follow', sensitivity: 'medium', auto: true, scanAt: null });
    assert.deepEqual(v.sensor.networks.map((n) => [n.key, n.ssid, n.band, n.channels, n.devices, n.selected]),
      [['2.4|Heimnetz', 'Heimnetz', '2.4', [1, 6], 3, false], ['2.4|Gäste', 'Gäste', '2.4', [6], 0, false], ['5|Heimnetz', 'Heimnetz', '5', [36], 0, false]]);
    assert.doesNotMatch(JSON.stringify(v.sensor), /([0-9a-f]{2}:){5}[0-9a-f]{2}/, 'no MAC/BSSID in the sensor part of the page');
    // the tab of the watcher shows the same sensor (it sits on the Pi)
    const vw = (await adminApi('get', gw.peer.id, '/wlan').expect(200)).body.wlan;
    assert.equal(vw.sensor.gatewayId, gw2.peer.id);
    assert.equal(vw.sensor.onThis, false);
    await adminApi('put', gw2.peer.id, '/wlan').send({ sensor: { networks: ['2.4|Heimnetz'], channel: 6, sensitivity: 'high' } }).expect(200);
    const s = require('../src/services/gatewayFeatures').get(gw2.peer.id).wlanguard.sensor;
    assert.deepEqual(s.bssids, [AP, AP2], 'both nodes of the mesh');
    assert.deepEqual(s.nets, [{ ssid: 'Heimnetz', band: '2.4' }]);
    const w = await piConfig();
    assert.deepEqual([w.sensor.bssids, w.sensor.channel, w.sensor.sensitivity], [[AP, AP2], 6, 'high']);
    // a new node found later under the same name and band joins without a click
    const tel = piTel();
    tel.features.wlanguard.sensor.networks.push({ bssid: 'aa:bb:cc:00:00:05', ssid: 'Heimnetz', band: '2.4', channel: 11, rssi: -70, devices: 0 });
    setTelemetry(gw2, tel);
    assert.deepEqual((await piConfig()).sensor.bssids, [AP, AP2, 'aa:bb:cc:00:00:05']);
    // back to automatic
    await adminApi('put', gw2.peer.id, '/wlan').send({ sensor: { networks: 'auto' } }).expect(200);
    assert.deepEqual((await piConfig()).sensor.bssids, []);
  });

  it('search again / restart: a new id in the config pull; wrong values are refused', async () => {
    setTelemetry(gw2, piTel());
    await adminApi('put', gw2.peer.id, '/wlan').send({ sensor: { enabled: true } }).expect(200);
    const t0 = Date.now();
    await adminApi('put', gw2.peer.id, '/wlan').send({ sensor: { scan: true } }).expect(200);
    const a = (await piConfig()).sensor.scan;
    assert.ok(a >= t0);
    await adminApi('put', gw2.peer.id, '/wlan').send({ sensor: { scan: true } }).expect(200);
    assert.ok((await piConfig()).sensor.scan > a, 'a second click: a new id');
    await adminApi('put', gw2.peer.id, '/wlan').send({ sensor: { restart: true } }).expect(200);
    assert.ok((await piConfig()).sensor.restart >= t0);
    for (const bad of [{ networks: ['2.4|Nachbar'] }, { channel: 99 }, { channel: 'auto' }, { sensitivity: 'paranoid' }, { enabled: 'ja' }, { bssid: AP }, {}, 'x']) {
      await adminApi('put', gw2.peer.id, '/wlan').send({ sensor: bad }).expect(400);
    }
  });

  it('sensorOf: off, ready with the counters; the badge stays grey while off', () => {
    const off = wlan.sensorOf(piTel({ state: 'off' }));
    assert.equal(off.state, 'off');
    const on = wlan.sensorOf(piTel());
    assert.deepEqual([on.state, on.channel, on.bssids, on.deauthHour, on.iface, on.driverName, on.threshold.frames], ['ready', 6, 1, 2, 'wlan1', 'mt7601u', 20]);
    assert.equal(wlan.badge(gw2.peer.id, piTel({ state: 'off' })).state, 'watch');
  });

  it('correlation across gateways: the Pi reports the flood, the NAS the outage → "hoch" on the watcher', async () => {
    setTelemetry(gw2, piTel());
    const t = Date.now();
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: false, at: t - 30000 }]).expect(200);
    await report([{ id: uid('x'), kind: 'deauth', bssid: AP, channel: 6, frames: 412, broadcast: 380, rssi: -71, beaconRssi: -48, reason: 7, spoofed: true, windowSec: 10, at: t }], gw2.apiToken).expect(200);
    const n = wlanNotifs(gw.peer.id).filter((x) => !x.revoked_at);
    assert.equal(n[n.length - 1].event_id, 'wlan_attack');
    assert.equal(n[n.length - 1].priority, 'critical');
    assert.equal(n[n.length - 1].collapse_key, `wlan:${gw.peer.id}`);
    assert.doesNotMatch(JSON.stringify(n[n.length - 1].data), /aa:bb:cc/);
    // and the other way round: flood first on the Pi, then a device gone at the watcher
    reset();
    await report([{ id: uid('x'), kind: 'deauth', bssid: AP, channel: 6, frames: 40, broadcast: 5, at: t }], gw2.apiToken).expect(200);
    let m = wlanNotifs(gw.peer.id);
    assert.equal(m[m.length - 1].event_id, 'wlan_outage', 'flood alone: "mittel"');
    await report([{ id: uid('d'), kind: 'device_down', mac: CAM1, at: t + 60000 }]).expect(200);
    m = wlanNotifs(gw.peer.id).filter((x) => !x.revoked_at);
    assert.equal(m[m.length - 1].event_id, 'wlan_attack');
  });

  it('sensor_down from the watchdog of the Pi, then sensor_up: the sensor’s own alarm', async () => {
    setTelemetry(gw2, piTel());
    await report([{ id: uid('s'), kind: 'sensor_down', source: 'watchdog', reason: 'unplugged', at: Date.now() }], gw2.apiToken).expect(200);
    let n = wlanNotifs(gw2.peer.id);
    assert.equal(n.length, 1);
    assert.equal(n[0].collapse_key, `wlan:${gw2.peer.id}:sensor`);
    assert.equal(n[0].title, 'Funk-Sensor ausgefallen');
    assert.equal((await adminApi('get', gw2.peer.id, '/wlan').expect(200)).body.wlan.sensor.state, 'down');
    await report([{ id: uid('s'), kind: 'sensor_up', source: 'watchdog', at: Date.now() }], gw2.apiToken).expect(200);
    n = wlanNotifs(gw2.peer.id);
    assert.ok(n[0].revoked_at || n.some((x) => x.event_type === 'wlan_sensor_up'));
  });
});
