'use strict';

// Funk: the firmware of the radio module and Touchlink (services/homeRadio.js, routes/api/gatewayRadio.js;
// the gateway's docs/radio.md "Firmware des Funkmoduls" and "Touchlink", capabilities radio-firmware and
// radio-touchlink). The gateway is a stub (gateways.mgmtCall / mgmtBinary): what the server sends, how it
// maps the answers, the lock while the home alarm (WLAN-Wächter) is armed, admin rights, the activity log
// (update, result once, Touchlink reset, backup download), the backup passed through as it is (no-store),
// the badge "Zigbee-Update" of the gateway list and the pure rules of the card (gateway-radio-kit.js).

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const argon2 = require('argon2');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let app, agent, csrf, db, gw, old, gateways, hr;

const admin = (method, p, g = gw) => agent[method]('/api/v1/gateways/' + g.peer.id + p).set('X-CSRF-Token', csrf);
const gwReq = (method, p, g = gw) => supertest(app)[method]('/api/v1/gateway' + p).set('Authorization', 'Bearer ' + g.apiToken);

const CAPS = ['netwatch', 'inetq', 'presence', 'ups', 'dns', 'cache', 'print', 'radio', 'radio-stacks', 'radio-stick-assign'];
const NEW_CAPS = [...CAPS, 'radio-touchlink', 'radio-firmware'];
const LAMP = '00:17:88:01:0a:0b:0c:4f';
const IKEA = '90:fd:9f:ff:fe:01:02:21';
const OWN = '00:15:8d:00:0a:0b:0c:0d';

function fwTel(extra = {}) {
  return { module: 'RaspBee II', installed: '0x26780700', latest: '0x26800700', available: true, checkedAt: new Date(Date.now() - 2 * 3600e3).toISOString(),
    canUpdate: true, reason: null, job: null, backups: 1, lastBackupAt: '2026-12-15T10:00:00Z', ...extra };
}
function radioTel({ fw = fwTel(), touchlink = { state: 'idle', found: 0, foreign: 0, scannedAt: null, last: null, error: null } } = {}) {
  return {
    enabled: true,
    stack: 'deconz',
    sticks: [{ kind: 'zigbee', model: 'RaspBee II', bus: 'uart', tty: 'ttyAMA0', deconz: true, use: 'deconz' }],
    zigbee: { stack: 'deconz', mode: 'auto', want: true, service: 'managed', state: 'running', model: 'RaspBee II', device: 'ttyAMA0', firmware: '0x26780700', channel: 15, devices: 9, recent: [], error: null, firmwareUpdate: fw },
    touchlink,
    ble: { enabled: false, state: 'off' },
    thread: { sticks: 0, models: [], otbr: false },
  };
}
function setTel(g, { caps = NEW_CAPS, version = '1.62.0', radio = radioTel() } = {}) {
  const t = { gateway_version: version, capabilities: caps, hardware: { model: 'Raspberry Pi 4 Model B', platform: 'rpi-image' }, features: radio ? { radio } : {} };
  db.prepare('UPDATE gateway_meta SET last_health = ?, alive = 1, last_seen_at = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: t }), Date.now(), g.peer.id);
}

// the gateway stub: answers per path, records the calls
let calls = [];
let answers = {};
function stub() {
  gateways.mgmtCall = async (peerId, p, body) => {
    calls.push({ peerId, p, body });
    const a = answers[p];
    if (typeof a === 'function') return a(body);
    return a === undefined ? null : a;
  };
}

async function loginAs(username, role) {
  const hash = await argon2.hash('Plain!Pass1234', require('../src/utils/argon2Options'));
  db.prepare('INSERT INTO users (username, password_hash, role, self_service_enabled) VALUES (?, ?, ?, ?)').run(username, hash, role, role === 'user' ? 1 : 0);
  const a = supertest.agent(app);
  const page = await a.get('/login').expect(200);
  const c = page.text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
  await a.post('/login').type('form').send({ username, password: 'Plain!Pass1234', _csrf: c }).expect(302);
  return a;
}
function lastActivity(type) {
  return db.prepare('SELECT * FROM activity_log WHERE event_type = ? ORDER BY id DESC LIMIT 1').get(type);
}
function countActivity(type) {
  return db.prepare('SELECT COUNT(*) AS n FROM activity_log WHERE event_type = ?').get(type).n;
}
function arm(on) {
  require('../src/services/gatewayFeatures').set(gw.peer.id, { wlanguard: { enabled: on, devices: on ? ['aa:bb:cc:00:00:01'] : [] } }, { user: 'system' });
}

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10 });
  gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async () => {};
  stub();
  gw = await gateways.createGateway({ name: 'Pi Zigbee' });
  old = await gateways.createGateway({ name: 'Pi 1.61.1' });
  db = require('../src/db/connection').getDb();
  hr = require('../src/services/homeRadio');
  setTel(gw);
  setTel(old, { caps: CAPS, version: '1.61.1', radio: radioTel({ fw: null, touchlink: null }) });
});

after(() => teardown());

beforeEach(() => { calls = []; answers = {}; });

describe('telemetry: firmwareUpdate and touchlink are input', () => {
  it('versions, steps, hints, results and backups are checked and cut', () => {
    const t = hr.telemetryRadio({ features: { radio: radioTel({ fw: fwTel({
      installed: '0x26780700', latest: '0x2680070', available: true, reason: 'rm -rf', backups: 5000,
      job: { id: 'a1b2c3d4e5f6', state: 'running', step: 'flash', progress: 140, attempt: 1, module: 'RaspBee II', from: '0x26780700', to: '0x26800700',
        startedAt: '2026-12-15T10:00:00Z', finishedAt: null, backup: '../../etc/passwd', error: { code: 'Flash Failed', hint: 'reboot' }, result: null },
    }), touchlink: { state: 'scanning', found: 3, foreign: 2, scannedAt: 'x', last: { action: 'reset', ieee: LAMP, ok: true, at: '2026-12-15T10:00:00Z' }, error: { code: 'busy', at: '2026-12-15T10:00:00Z' } } }) } });
    const f = t.zigbee.firmwareUpdate;
    assert.equal(f.latest, null, 'not 0x + 8 hex');
    assert.equal(f.available, false, 'no update without a valid version');
    assert.equal(f.reason, null);
    assert.equal(f.backups, 0);
    assert.equal(f.job.step, 'flash');
    assert.equal(f.job.progress, null);
    assert.equal(f.job.backup, null);
    assert.equal(f.job.error, null, 'an invalid code goes');
    assert.deepEqual(t.touchlink, { state: 'scanning', found: 3, foreign: 2, scannedAt: null, last: { action: 'reset', ieee: LAMP, ok: true, at: '2026-12-15T10:00:00.000Z', error: null }, error: { code: 'busy', at: '2026-12-15T10:00:00.000Z' } });
    // zigbee2mqtt: only the stick and its own firmware text
    const z = hr.cleanFirmware({ module: 'Sonoff ZBDongle-E', installed: '7.4.4.0', latest: null, available: false, reason: 'not_deconz' });
    assert.deepEqual([z.module, z.installed, z.available, z.reason], ['Sonoff ZBDongle-E', '7.4.4.0', false, 'not_deconz']);
    // a gateway without the functions
    assert.equal(hr.telemetryRadio({ features: { radio: radioTel({ fw: null, touchlink: null }) } }).zigbee.firmwareUpdate, null);
    assert.deepEqual(hr.cleanBackupList([{ id: '20261215-100000-a1b2c3', at: '2026-12-15T10:00:00Z', size: 5000 }, { id: 'x', at: 'y' }]), [{ id: '20261215-100000-a1b2c3', at: '2026-12-15T10:00:00.000Z', size: 5000 }]);
  });

  it('the Touchlink result: lamps of this gateway are left out, only counted', () => {
    const r = hr.cleanTouchlinkResult({ state: 'idle', scannedAt: '2026-12-15T10:00:00Z', results: [
      { ieee: LAMP, channel: 11, rssi: -52, signal: 'strong', panId: 0x1a2b, factoryNew: false, own: false, manufacturer: 'Philips', model: 'LCA001', name: null },
      { ieee: OWN, channel: 15, rssi: -40, signal: 'strong', own: true },
      { ieee: 'nope', own: false },
    ] });
    assert.deepEqual(r.results.map((x) => x.ieee), [LAMP]);
    assert.equal(r.own, 1);
  });
});

describe('the tab knows what the gateway can', () => {
  it('GET /radio: touchlinkSupported, firmwareSupported, the version for "ab Gateway …", the home alarm', async () => {
    const v = (await admin('get', '/radio').expect(200)).body.radio;
    assert.equal(v.touchlinkSupported, true);
    assert.equal(v.firmwareSupported, true);
    assert.equal(v.minFirmwareGateway, hr.MIN_FIRMWARE_GATEWAY);
    assert.deepEqual(v.alarm, { armed: false, gatewayId: gw.peer.id, gateway: null });
    assert.equal(v.radio.zigbee.firmwareUpdate.available, true);
    const o = (await admin('get', '/radio', old).expect(200)).body.radio;
    assert.equal(o.touchlinkSupported, false);
    assert.equal(o.firmwareSupported, false);
    assert.equal(o.alarm, null);
    const { hostParts, ...fu } = o.firmwareUpgrade;
    assert.deepEqual(fu, { reason: 'gateway', minVersion: '1.62.0', imageVersion: null }, 'a Pi that names no image version: the gateway update first (as the SSH remote maintenance)');
    assert.equal(hostParts.updater, false, 'a Pi without the host updater: the retrofit command');
    assert.equal(hostParts.retrofitReady, false, 'gateway 1.61.1 does not carry the installer yet');
    assert.equal(v.firmwareUpgrade, null);
  });

  it('what is missing: a Pi with an older image needs a new image (no update brings it), Synology/Linux a gateway update or the compose file', () => {
    const tel = (caps, version, image, fw) => ({ gateway_version: version, capabilities: caps, hardware: image ? { platform: 'rpi-image', image_version: image } : {},
      features: { radio: radioTel({ fw }) } });
    // Pi, old image, old gateway: a new image (the auto-update never brings the watcher)
    const hp = require('../src/services/gatewayHostParts');
    assert.deepEqual(hr.firmwareUpgrade(tel(CAPS, '1.61.1', '1.58.0', null), 'rpi'), { reason: 'image', minVersion: '1.62.0', imageVersion: '1.58.0',
      hostParts: { updater: false, version: null, ok: null, error: null, retrofit: hp.RETROFIT_COMMAND, retrofitReady: false } });
    // Pi with a new image but an older gateway: the gateway update is enough
    assert.equal(hr.firmwareUpgrade(tel(CAPS, '1.61.1', '1.62.0', null), 'rpi').reason, 'gateway');
    // Pi with the capability but an old watcher (service_outdated): always the image
    assert.equal(hr.firmwareUpgrade(tel(NEW_CAPS, '1.62.0', '1.62.0', fwTel({ reason: 'service_outdated' })), 'rpi').reason, 'image');
    // Synology / Linux: the gateway update, then the compose file (service_outdated → no image)
    assert.deepEqual(hr.firmwareUpgrade(tel(CAPS, '1.61.1', null, null), 'synology'), { reason: 'gateway', minVersion: '1.62.0', imageVersion: null });
    assert.equal(hr.firmwareUpgrade(tel(NEW_CAPS, '1.62.0', null, fwTel({ reason: 'service_outdated' })), 'linux').reason, 'gateway');
    // nothing missing
    assert.equal(hr.firmwareUpgrade(tel(NEW_CAPS, '1.62.0', '1.62.0', fwTel()), 'rpi'), null);
    // a Pi with the host updater (old image): the watcher comes with the next gateway update — no new image
    const withUpdater = (caps, version, fw, hb) => ({ ...tel(caps, version, '1.58.0', fw), hardware: { platform: 'rpi-image', image_version: '1.58.0', host_bundle: hb } });
    const hb = { updater: true, version: '1.64.0', ok: true, at: 1765800000000, error: null };
    assert.equal(hr.firmwareUpgrade(withUpdater(CAPS, '1.61.1', null, hb), 'rpi').reason, 'gateway', 'first the gateway, the host parts follow it');
    const up = hr.firmwareUpgrade(withUpdater(NEW_CAPS, '1.64.0', fwTel({ reason: 'service_outdated' }), { ...hb, ok: false, error: 'stack_failed: der Container' }), 'rpi');
    assert.equal(up.reason, 'host');
    assert.deepEqual(up.hostParts, { updater: true, version: '1.64.0', ok: false, error: 'stack_failed', retrofit: null, retrofitReady: false });
    // the SSH remote maintenance keeps its rule (same helper)
    const ssh = require('../src/services/gatewaySsh/gateway');
    assert.equal(ssh.upgradeReason('rpi', { gateway_version: '1.61.1', hardware: { image_version: '1.55.0' } }, '1.60.0'), 'image');
    assert.equal(ssh.upgradeReason('linux', { gateway_version: '1.50.0' }, '1.60.0'), 'gateway');
  });

  it('an older gateway: every call → 409 gateway_unsupported, the gateway is never asked', async () => {
    for (const [m, p, body] of [['post', '/radio/zigbee/touchlink/scan', {}], ['get', '/radio/zigbee/touchlink'], ['post', '/radio/zigbee/touchlink/identify', { ieee: LAMP }],
      ['post', '/radio/zigbee/touchlink/reset', { ieee: LAMP }], ['post', '/radio/zigbee/firmware/status', {}], ['post', '/radio/zigbee/firmware/update', { version: '0x26800700' }],
      ['get', '/radio/zigbee/backups/20261215-100000-a1b2c3']]) {
      const req = admin(m, p, old);
      const r = body ? await req.send(body) : await req;
      assert.equal(r.status, 409, p);
      assert.equal(r.body.code, 'gateway_unsupported', p);
    }
    assert.equal(calls.length, 0);
  });
});

describe('rights: admin session only', () => {
  it('members get 403, API tokens 403, without a session 401, writes need CSRF', async () => {
    const member = await loginAs('zb-member', 'user');
    const { rawToken } = require('../src/services/tokens').create({ name: 'zb-tok', scopes: ['full-access'] }, '127.0.0.1');
    const base = '/api/v1/gateways/' + gw.peer.id;
    for (const [m, p] of [['post', '/radio/zigbee/touchlink/scan'], ['get', '/radio/zigbee/touchlink'], ['post', '/radio/zigbee/touchlink/reset'], ['post', '/radio/zigbee/firmware/update'],
      ['post', '/radio/zigbee/firmware/status'], ['get', '/radio/zigbee/backups/20261215-100000-a1b2c3']]) {
      assert.equal((await member[m](base + p).send({})).status, 403, 'member ' + p);
      assert.equal((await supertest(app)[m](base + p).set('Authorization', 'Bearer ' + rawToken).send({})).status, 403, 'token ' + p);
      assert.equal((await supertest(app)[m](base + p).send({})).status, 401, 'anonymous ' + p);
    }
    assert.equal((await agent.post(base + '/radio/zigbee/firmware/update').send({ version: '0x26800700' })).status, 403, 'no CSRF token');
    assert.equal(calls.length, 0, 'the gateway was never asked');
  });
});

describe('Touchlink', () => {
  it('scan → 202 (POST …/touchlink/scan to the gateway); busy / firmware_update / not_running → 409; offline → 502', async () => {
    answers['/api/radio/zigbee/touchlink/scan'] = { status: 202, body: { accepted: true } };
    assert.deepEqual((await admin('post', '/radio/zigbee/touchlink/scan').send({}).expect(200)).body, { ok: true, accepted: true });
    assert.deepEqual(calls.map((c) => [c.peerId, c.p]), [[gw.peer.id, '/api/radio/zigbee/touchlink/scan']]);
    for (const code of ['busy', 'firmware_update', 'not_running', 'key_needed']) {
      answers['/api/radio/zigbee/touchlink/scan'] = { status: 409, body: { error: code } };
      const r = await admin('post', '/radio/zigbee/touchlink/scan').send({});
      assert.equal(r.status, 409, code);
      assert.equal(r.body.code, code);
    }
    answers['/api/radio/zigbee/touchlink/scan'] = null;
    const r = await admin('post', '/radio/zigbee/touchlink/scan').send({});
    assert.equal(r.status, 502);
    assert.equal(r.body.code, 'gateway_unreachable');
  });

  it('result: the hits without the lamps of this gateway', async () => {
    answers['/api/radio/zigbee/touchlink/result'] = { status: 200, body: { touchlink: { state: 'idle', scannedAt: '2026-12-15T10:00:00Z', results: [
      { ieee: LAMP, channel: 11, rssi: -52, signal: 'strong', own: false, manufacturer: 'Philips', model: 'LCA001' },
      { ieee: IKEA, channel: 11, rssi: -80, signal: 'weak', own: false, manufacturer: 'IKEA' },
      { ieee: OWN, channel: 15, rssi: -45, signal: 'strong', own: true }], last: null, error: null } } };
    const r = (await admin('get', '/radio/zigbee/touchlink').expect(200));
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.deepEqual(r.body.touchlink.results.map((x) => x.ieee), [LAMP, IKEA]);
    assert.equal(r.body.touchlink.own, 1);
  });

  it('identify and reset: the address is checked; reset lands in the activity log with the lamp', async () => {
    for (const bad of [undefined, 'x', '00:17:88:01', '; rm -rf /']) {
      const r = await admin('post', '/radio/zigbee/touchlink/identify').send({ ieee: bad });
      assert.equal(r.status, 400, String(bad));
    }
    assert.equal(calls.length, 0);
    answers['/api/radio/zigbee/touchlink/identify'] = { status: 202, body: {} };
    await admin('post', '/radio/zigbee/touchlink/identify').send({ ieee: LAMP.toUpperCase() }).expect(200);
    assert.deepEqual(calls[0].body, { ieee: LAMP });
    answers['/api/radio/zigbee/touchlink/reset'] = { status: 404, body: { error: 'not_found' } };
    const nf = await admin('post', '/radio/zigbee/touchlink/reset').send({ ieee: LAMP });
    assert.equal(nf.status, 404);
    assert.equal(countActivity('gateway_zigbee_touchlink_reset'), 0, 'nothing logged when it did not start');
    answers['/api/radio/zigbee/touchlink/reset'] = { status: 202, body: {} };
    await admin('post', '/radio/zigbee/touchlink/reset').send({ ieee: LAMP, name: 'Philips · LCA001\u0007' }).expect(200);
    const a = lastActivity('gateway_zigbee_touchlink_reset');
    assert.ok(a);
    const det = JSON.parse(a.details);
    assert.equal(det.ieee, LAMP);
    assert.equal(det.lamp, 'Philips · LCA001');
    assert.equal(det.peer_id, gw.peer.id);
    assert.equal(det.user, 'admin');
    assert.match(a.message, /Pi Zigbee/);
  });
});

describe('firmware update', () => {
  it('status: firmware, job, backups and the home alarm; ?check is passed on', async () => {
    answers['/api/radio/zigbee/firmware/status'] = (body) => ({ status: 200, body: { firmware: { ...fwTel(), backupList: [{ id: '20261215-100000-a1b2c3', at: '2026-12-15T10:00:00Z', size: 9000 }], body } } });
    const r = (await admin('post', '/radio/zigbee/firmware/status').send({ check: true }).expect(200)).body;
    assert.deepEqual(calls[0].body, { check: true });
    assert.equal(r.firmware.latest, '0x26800700');
    assert.deepEqual(r.firmware.backupList.map((b) => b.id), ['20261215-100000-a1b2c3']);
    assert.equal(r.alarm.armed, false);
    await admin('post', '/radio/zigbee/firmware/status').send({}).expect(200);
    assert.deepEqual(calls[1].body, {});
  });

  it('update: only 0x + 8 hex; exactly that version goes to the gateway; logged with the person', async () => {
    for (const bad of [undefined, '26800700', '0x2680070', '0x26800700; reboot', 42]) {
      assert.equal((await admin('post', '/radio/zigbee/firmware/update').send({ version: bad })).status, 400, String(bad));
    }
    assert.equal(calls.length, 0);
    answers['/api/radio/zigbee/firmware/update'] = { status: 202, body: { accepted: true } };
    const r = (await admin('post', '/radio/zigbee/firmware/update').send({ version: '0x26800700' }).expect(200)).body;
    assert.equal(r.version, '0x26800700');
    assert.deepEqual(calls.map((c) => [c.p, c.body]), [['/api/radio/zigbee/firmware/update', { version: '0x26800700' }]]);
    const a = lastActivity('gateway_zigbee_firmware_update');
    assert.equal(JSON.parse(a.details).to, '0x26800700');
    assert.equal(JSON.parse(a.details).user, 'admin');
  });

  it('the answers of the gateway: busy, no_update, service_outdated, no_flasher, unknown_module, not_deconz → 409 with the code', async () => {
    for (const code of ['busy', 'no_update', 'service_outdated', 'no_flasher', 'unknown_module', 'not_deconz', 'not_running', 'key_needed']) {
      answers['/api/radio/zigbee/firmware/update'] = { status: 409, body: { error: code } };
      const r = await admin('post', '/radio/zigbee/firmware/update').send({ version: '0x26800700' });
      assert.equal(r.status, 409, code);
      assert.equal(r.body.code, code);
    }
  });

  it('locked while the home alarm is armed: 409 alarm_armed, the gateway is not asked, the refusal is logged', async () => {
    arm(true);
    try {
      answers['/api/radio/zigbee/firmware/update'] = { status: 202, body: { accepted: true } };
      const r = await admin('post', '/radio/zigbee/firmware/update').send({ version: '0x26800700' });
      assert.equal(r.status, 409);
      assert.equal(r.body.code, 'alarm_armed');
      assert.equal(r.body.alarm.armed, true);
      assert.equal(calls.length, 0, 'nothing reached the gateway');
      assert.ok(lastActivity('gateway_zigbee_firmware_locked'));
      // the tab knows it before the click
      assert.equal((await admin('get', '/radio').expect(200)).body.radio.alarm.armed, true);
      // Touchlink is not locked: it does not stop Zigbee
      answers['/api/radio/zigbee/touchlink/scan'] = { status: 202, body: {} };
      await admin('post', '/radio/zigbee/touchlink/scan').send({}).expect(200);
    } finally { arm(false); }
    calls = [];
    await admin('post', '/radio/zigbee/firmware/update').send({ version: '0x26800700' }).expect(200);
    assert.equal(calls.length, 1, 'disarmed → the update goes out');
  });

  it('the result of a job: logged once (heartbeat, status, tab), done and failed', async () => {
    const job = (id, state, extra = {}) => ({ id, state, step: 'check', progress: null, attempt: 1, module: 'RaspBee II', from: '0x26780700', to: '0x26800700',
      startedAt: new Date(Date.now() - 120e3).toISOString(), finishedAt: new Date().toISOString(), backup: '20261215-100000-a1b2c3', error: null,
      result: { version: '0x26800700', channel: 15, sameChannel: true, sameNetwork: true, devicesBack: 7, devicesTotal: 9, durationS: 108 }, ...extra });
    const done = radioTel({ fw: fwTel({ available: false, job: job('0a0b0c0d0e0f', 'done') }) });
    const hb = (radio) => gwReq('post', '/heartbeat').send({ uptime_s: 100, telemetry: { gateway_version: '1.62.0', capabilities: NEW_CAPS, features: { radio } } });
    await hb(done).expect(200);
    await hb(done).expect(200);
    answers['/api/radio/zigbee/firmware/status'] = { status: 200, body: { firmware: done.zigbee.firmwareUpdate } };
    await admin('post', '/radio/zigbee/firmware/status').send({}).expect(200);
    hr._loggedJobs.clear(); // a restart of the server: the activity log still knows it
    await hb(done).expect(200);
    const rows = db.prepare("SELECT * FROM activity_log WHERE event_type = 'gateway_zigbee_firmware_done'").all();
    assert.equal(rows.length, 1);
    const det = JSON.parse(rows[0].details);
    assert.deepEqual([det.job, det.to, det.devices_back, det.devices_total, det.network_same], ['0a0b0c0d0e0f', '0x26800700', 7, 9, true]);
    const failed = radioTel({ fw: fwTel({ job: job('1a1b1c1d1e1f', 'failed', { result: null, error: { code: 'flash_failed', hint: 'old_firmware_running' } }) }) });
    await hb(failed).expect(200);
    const f = lastActivity('gateway_zigbee_firmware_failed');
    assert.equal(JSON.parse(f.details).code, 'flash_failed');
    assert.equal(f.severity, 'warning');
    // a running job is not logged
    await hb(radioTel({ fw: fwTel({ job: job('2a2b2c2d2e2f', 'running', { finishedAt: null, result: null }) }) })).expect(200);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE details LIKE '%2a2b2c2d2e2f%'").get().n, 0);
    setTel(gw);
  });
});

describe('backup of the Zigbee network', () => {
  it('passed through as it is: gzip, attachment, no-store; logged; 404 and bad ids', async () => {
    const gz = require('node:zlib').gzipSync(Buffer.from('deCONZ backup with the network key'));
    const seen = [];
    gateways.mgmtBinary = async (peerId, p, opts) => {
      seen.push({ peerId, p, body: opts.body, method: opts.method });
      if (opts.body.id === '20261215-100000-a1b2c3') return { status: 200, type: 'application/gzip', headers: {}, body: gz };
      return { status: 404, type: 'application/json', headers: {}, body: Buffer.from('{"error":"not_found"}') };
    };
    const r = await admin('get', '/radio/zigbee/backups/20261215-100000-a1b2c3').buffer(true).parse((res, cb) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    }).expect(200);
    assert.ok(Buffer.isBuffer(r.body));
    assert.ok(r.body.equals(gz), 'byte for byte');
    assert.equal(r.headers['content-type'], 'application/gzip');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.match(r.headers['content-disposition'], /^attachment; filename="zigbee-backup-20261215-100000-a1b2c3\.tar\.gz"$/);
    assert.deepEqual(seen[0], { peerId: gw.peer.id, p: '/api/radio/zigbee/backup/download', body: { id: '20261215-100000-a1b2c3' }, method: 'POST' });
    assert.equal(JSON.parse(lastActivity('gateway_zigbee_backup_downloaded').details).backup, '20261215-100000-a1b2c3');
    const nf = await admin('get', '/radio/zigbee/backups/20261215-100001-a1b2c3');
    assert.equal(nf.status, 404);
    assert.equal(nf.headers['cache-control'], 'no-store');
    for (const bad of ['..%2F..%2Fetc', 'x', '20261215-100000-A1B2C3']) assert.equal((await admin('get', '/radio/zigbee/backups/' + bad)).status, 400, bad);
    assert.equal(seen.length, 2);
    gateways.mgmtBinary = async () => { throw Object.assign(new Error('x'), { code: 'unreachable' }); };
    assert.equal((await admin('get', '/radio/zigbee/backups/20261215-100000-a1b2c3')).status, 502);
  });
});

describe('the badge "Zigbee-Update" of the gateway list', () => {
  it('only with an offered update and the capability; never while a job runs', async () => {
    const list = async () => (await agent.get('/api/v1/gateways').expect(200)).body;
    const find = (b, g) => (b.gateways || b).find((x) => x.peer_id === g.peer.id);
    setTel(gw);
    assert.deepEqual(find(await list(), gw).zigbee_update, { module: 'RaspBee II', installed: '0x26780700', latest: '0x26800700' });
    assert.equal(find(await list(), old).zigbee_update, null);
    setTel(gw, { radio: radioTel({ fw: fwTel({ available: false }) }) });
    assert.equal(find(await list(), gw).zigbee_update, null);
    setTel(gw, { radio: radioTel({ fw: fwTel({ job: { id: 'a1b2c3d4e5f6', state: 'running', step: 'flash', progress: 40 } }) }) });
    assert.equal(find(await list(), gw).zigbee_update, null);
    setTel(gw);
  });
});

describe('gateway-radio-kit: firmware and Touchlink rules', () => {
  const K = require('../public/js/gateway-radio-kit');
  const de = require('../src/i18n/de.json');
  const en = require('../src/i18n/en.json');
  const d = (over = {}) => ({ supported: true, firmwareSupported: true, touchlinkSupported: true, settings: { stack: 'deconz' }, radio: radioTel(), ...over });

  it('fwState: update / current / running / info; buttons by capability, stack and state', () => {
    let s = K.fwState(d());
    assert.deepEqual([s.mode, s.update, s.touchlink, s.old, s.reason], ['update', true, true, false, null]);
    s = K.fwState(d({ radio: radioTel({ fw: fwTel({ available: false }) }) }));
    assert.deepEqual([s.mode, s.update], ['current', false]);
    s = K.fwState(d({ radio: radioTel({ fw: fwTel({ job: { id: 'a1b2c3d4e5f6', state: 'running', step: 'flash', progress: 62 } }) }) }));
    assert.deepEqual([s.mode, s.update, s.touchlink], ['running', true, false], 'no Touchlink while the firmware is written');
    s = K.fwState(d({ radio: radioTel({ fw: fwTel({ reason: 'service_outdated', canUpdate: false }) }) }));
    assert.equal(s.reason, 'service_outdated');
    // zigbee2mqtt: firmware only shown, Touchlink offered
    const z2m = radioTel({ fw: { module: 'Sonoff ZBDongle-E', installed: '7.4.4.0', latest: null, available: false, reason: 'not_deconz' } });
    z2m.zigbee2mqtt = { state: 'running' };
    s = K.fwState(d({ settings: { stack: 'zigbee2mqtt' }, radio: z2m }));
    assert.deepEqual([s.mode, s.update, s.touchlink, s.reason], ['info', false, true, null]);
    // an older gateway: no buttons, the hint "ab Gateway …"
    s = K.fwState(d({ firmwareSupported: false, touchlinkSupported: false, radio: radioTel({ fw: null }) }));
    assert.deepEqual([s.mode, s.update, s.touchlink, s.old], [null, false, false, true]);
    // Zigbee off: no Touchlink, no hint
    const off = radioTel();
    off.zigbee.state = 'off';
    s = K.fwState(d({ radio: off }));
    assert.equal(s.touchlink, false);
  });

  it('fwSteps: done before the current step, the current runs, progress only while writing', () => {
    const steps = K.fwSteps({ state: 'running', step: 'flash', progress: 62 });
    assert.deepEqual(steps.map((x) => x.state), ['done', 'done', 'done', 'run', 'wait', 'wait']);
    assert.equal(steps[3].progress, 62);
    assert.deepEqual(K.fwSteps({ state: 'failed', step: 'download' }).map((x) => x.state), ['done', 'fail', 'wait', 'wait', 'wait', 'wait']);
    assert.ok(K.fwSteps({ state: 'done', step: 'check' }).every((x) => x.state === 'done'));
    for (const st of K.FW_STEPS) assert.ok(de['gwr.fw.step.' + st] && en['gwr.fw.step.' + st], st);
  });

  it('every error code and hint of the gateway has a text in German and English', () => {
    for (const c of [...K.FW_ERRORS, 'other']) assert.ok(de['gwr.fw.err.' + c] && en['gwr.fw.err.' + c], c);
    for (const h of K.FW_HINTS) assert.ok(de['gwr.fw.hint.' + h] && en['gwr.fw.hint.' + h], h);
    for (const r of K.FW_REASONS) assert.ok(de['gwr.fw.reason.' + r] && en['gwr.fw.reason.' + r], r);
    for (const c of [...K.TL_ERRORS, 'other']) assert.ok(de['gwr.tl.err.' + c] && en['gwr.tl.err.' + c], c);
    for (const c of ['busy', 'firmware_update', 'no_update', 'service_outdated', 'no_flasher', 'unknown_module', 'not_deconz', 'alarm_armed']) assert.ok(de['gwr.err.' + c] && en['gwr.err.' + c], c);
    assert.deepEqual(K.fwErrorKeys({ error: { code: 'flash_failed', hint: 'old_firmware_running' } }), { text: 'gwr.fw.err.flash_failed', hint: 'gwr.fw.hint.old_firmware_running' });
    assert.deepEqual(K.fwErrorKeys({ error: { code: 'weird' } }), { text: 'gwr.fw.err.other', hint: 'gwr.fw.hint.retry_later' });
    // every gwr.fw.* / gwr.tl.* key in both languages
    const kd = Object.keys(de).filter((k) => /^gwr\.(fw|tl)\./.test(k)).sort();
    assert.deepEqual(kd, Object.keys(en).filter((k) => /^gwr\.(fw|tl)\./.test(k)).sort());
  });

  it('fwAgo, fwDuration', () => {
    const now = Date.parse('2026-12-15T12:00:00Z');
    assert.deepEqual(K.fwAgo('2026-12-15T11:55:00Z', now), { key: 'gwr.fw.ago_min', n: 5 });
    assert.deepEqual(K.fwAgo('2026-12-15T10:00:00Z', now), { key: 'gwr.fw.ago_h', n: 2 });
    assert.deepEqual(K.fwAgo('2026-12-12T12:00:00Z', now), { key: 'gwr.fw.ago_d', n: 3 });
    assert.equal(K.fwAgo(null, now), null);
    assert.equal(K.fwDuration(108), '1:48');
    assert.equal(K.fwDuration(null), '—');
  });

  it('Touchlink: own lamps never offered, strongest first, names, short address, when an action is done', () => {
    const hits = K.tlHits({ results: [
      { ieee: IKEA, signal: 'weak', rssi: -80 }, { ieee: OWN, signal: 'strong', own: true }, { ieee: LAMP, signal: 'strong', rssi: -52 }, { ieee: 'bad', signal: 'strong' }] });
    assert.deepEqual(hits.map((x) => x.ieee), [LAMP, IKEA]);
    assert.equal(K.tlName({ manufacturer: 'Philips', model: 'LCA001' }), 'Philips · LCA001');
    assert.equal(K.tlName({ manufacturer: 'IKEA' }), 'IKEA');
    assert.equal(K.tlName({}), null);
    assert.equal(K.tlShortIeee(LAMP), '00:17:88:01:…:4f');
    const since = '2026-12-15T10:00:00.000Z';
    assert.equal(K.tlDone({ state: 'resetting', last: null }, 'reset', LAMP, since), null);
    assert.equal(K.tlDone({ state: 'idle', last: { action: 'reset', ieee: LAMP, ok: true, at: since } }, 'reset', LAMP, since), null, 'the old result');
    assert.deepEqual(K.tlDone({ state: 'idle', last: { action: 'reset', ieee: LAMP, ok: true, at: '2026-12-15T10:00:09.000Z' } }, 'reset', LAMP, since), { ok: true, error: null });
    assert.deepEqual(K.tlDone({ state: 'idle', last: { action: 'reset', ieee: LAMP, ok: false, at: '2026-12-15T10:00:09.000Z', error: 'pair_failed' } }, 'reset', LAMP, since), { ok: false, error: 'pair_failed' });
    assert.equal(K.tlDone({ state: 'idle', last: { action: 'identify', ieee: LAMP, ok: true, at: '2026-12-15T10:00:09.000Z' } }, 'reset', LAMP, since), null);
    assert.equal(K.zigbeeTone('updating'), 'amber');
  });

  it('the tab: no innerHTML, the backup is a plain link (download), the dialog polls the gateway — closing is harmless', () => {
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public/js/gateway-radio.js'), 'utf8');
    assert.doesNotMatch(src, /\.innerHTML\s*=|insertAdjacentHTML/);
    assert.match(src, /'\/radio\/zigbee\/backups\/' \+ encodeURIComponent\(backup\)/);
    assert.match(src, /dlg\.promise\.then\(\(\) => \{ open = false; if \(timer2\) clearTimeout\(timer2\);/);
    assert.match(src, /t\('gwr\.fw\.close_ok'\)/);
    assert.match(de['gwr.fw.close_ok'], /Fenster schließen/);
    assert.match(de['gwr.fw.old'], /ab Gateway \{\{version\}\}/);
  });
});
