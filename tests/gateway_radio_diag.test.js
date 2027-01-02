'use strict';

// Zigbee-Diagnose (services/zigbeeDiag.js, routes/api/gatewayRadio.js, public/js/gateway-radio-diag*.js; the approved
// draft "Zigbee-Diagnose", docs/feature-zigbee-diagnose.md). The gateway is a stub (gateways.mgmtCall): what the server
// sends, how it checks and cuts the answers, names and rooms of the Smart Home plugin (hook zigbeeDiag), the findings
// of the server, the guided change of the channel with its locks (home alarm, firmware update, deCONZ not running) and
// the plan for 03:00, admin rights, the activity log, the notices of the topic „Zigbee-Funk“ (each once), the host API
// gc.radio.events, the pure rules of the tab and the texts DE/EN.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const supertest = require('supertest');
const argon2 = require('argon2');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let app, agent, csrf, db, gw, old, z2m, gateways, zd, hr;

const admin = (method, p, g = gw) => agent[method]('/api/v1/gateways/' + g.peer.id + p).set('X-CSRF-Token', csrf);

const CAPS = ['radio', 'radio-stacks', 'radio-stick-assign', 'radio-touchlink', 'radio-firmware'];
const NEW_CAPS = [...CAPS, 'radio-diag', 'radio-channel'];
const LAMP1 = '00:17:88:01:0a:0b:0c:01';
const LAMP2 = '00:17:88:01:0a:0b:0c:02';
const MOTION = '00:15:8d:00:0a:0b:0c:03';
const SWITCH = '00:15:8d:00:0a:0b:0c:04';
const KITCHEN = '00:17:88:01:0a:0b:0c:05';
const COORD = '00:21:2e:ff:ff:00:00:01';

function radioTel({ state = 'running', channel = 15, fwJob = null } = {}) {
  return {
    enabled: true, stack: 'deconz',
    sticks: [{ kind: 'zigbee', model: 'RaspBee II', bus: 'uart', tty: 'ttyAMA0', deconz: true, use: 'deconz' }],
    zigbee: { stack: 'deconz', mode: 'auto', want: true, service: 'managed', state, model: 'RaspBee II', device: 'ttyAMA0', firmware: '0x26780700', channel, devices: 6, recent: [], error: null,
      firmwareUpdate: { module: 'RaspBee II', installed: '0x26780700', latest: null, available: false, canUpdate: false, reason: null, job: fwJob, backups: 1 },
      diag: { score: 58, findings: 5, worst: 'bad', at: '2026-12-17T10:00:00Z' } },
    ble: { enabled: false, state: 'off' },
    thread: { sticks: 0, models: [], otbr: false },
  };
}
function setTel(g, { caps = NEW_CAPS, version = '1.67.0', radio = radioTel(), alive = 1 } = {}) {
  const t = { gateway_version: version, capabilities: caps, hardware: { model: 'Raspberry Pi 4 Model B', platform: 'rpi-image' }, features: radio ? { radio } : {} };
  db.prepare('UPDATE gateway_meta SET last_health = ?, alive = ?, last_seen_at = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: t }), alive, Date.now(), g.peer.id);
}

function diagAnswer(extra = {}) {
  return {
    at: '2026-12-17T10:00:00Z', stack: 'deconz', score: 58,
    findings: [
      { id: 'router_nightly', code: 'router_nightly', severity: 'bad', devices: [LAMP1, LAMP2], params: { from: '22:30', days: 7 } },
      { id: 'flaps:' + MOTION, code: 'flaps', severity: 'bad', devices: [MOTION], params: { count: 6 } },
      { id: 'wifi', code: 'wifi_overlap', severity: 'warn', params: { wifi: 3, zigbee: 15, best: 25 } },
      { id: 'usb3', code: 'usb3', severity: 'info', params: { name: 'USB-Festplatte' } },
      { id: 'x', code: 'Bad Code!', severity: 'bad' },
      { id: 'weird', code: 'future_code', severity: 'nope', params: { a: { deep: 1 }, b: 'x'.repeat(100), 'bad key': 1 } },
    ],
    devices: [
      { mac: COORD, name: 'Gateway', kind: 'coordinator', power: 'mains' },
      { mac: LAMP1 + '-0b', name: 'Lampe 1', kind: 'router', power: 'mains', lastSeen: '2026-12-16T22:31:00Z', reachable: false, flaps24h: 1, state: 'bad', reasons: ['nightly'], history: '1'.repeat(160) + '00000000' },
      { mac: LAMP2, name: 'Lampe 2', kind: 'router', power: 'mains', reachable: false, state: 'bad', reasons: ['nightly'] },
      { mac: MOTION, name: 'Bewegungsmelder', kind: 'end', power: 'battery', lastSeen: '2026-12-17T09:13:00Z', reachable: true, flaps24h: 6, battery: 64, state: 'bad', reasons: ['no_router'], history: 'x' },
      { mac: SWITCH, name: 'Schalter', kind: 'end', power: 'battery', reachable: true, flaps24h: 1, battery: 18, state: 'warn', reasons: ['battery_low'], interval: 3000 },
      { mac: KITCHEN, name: 'Küchenlicht', kind: 'router', power: 'mains', reachable: true, flaps24h: 0, state: 'ok' },
      { mac: 'evil', name: 'x' },
      { mac: MOTION, name: 'dup' },
    ],
    host: { usb3: [{ name: 'USB-Festplatte' }], undervoltage: { now: false, count: 3 }, wifiUsed: false, bluetooth: 'passive', rfConnected: true, rfSince: '2026-12-15T03:12:00Z',
      firmware: '0x26800700', firmwareCurrent: true, backupRestored: { from: '2026-11-06T00:00:00Z', at: '2026-12-14T00:00:00Z' } },
    channel: { current: 15, best: 25, allowed: [11, 15, 20, 25, 99] },
    wifi: { at: '2026-12-17T09:54:00Z', iface: 'wlan0', source: 'builtin', own: null, perChannel: [{ ch: 3, count: 1, strongest: -45, ssid: 'Nachbar' }, { ch: 11, count: 2, strongest: -66 }, { ch: 99, count: 1 }] },
    restarts: { count7d: 2, last: '2026-12-15T03:12:00Z', lastReason: 'rf_lost', upSince: '2026-12-15T03:13:00Z' },
    ...extra,
  };
}

// the gateway stub: answers per path, records the calls
let calls = [];
let answers = {};
function stub() {
  gateways.mgmtCall = async (peerId, p, body) => {
    calls.push({ peerId, p, body });
    const a = answers[p];
    if (typeof a === 'function') return a(body, peerId);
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
const lastActivity = (type) => db.prepare('SELECT * FROM activity_log WHERE event_type = ? ORDER BY id DESC LIMIT 1').get(type);
const countActivity = (type) => db.prepare('SELECT COUNT(*) AS n FROM activity_log WHERE event_type = ?').get(type).n;
function arm(on) {
  require('../src/services/gatewayFeatures').set(gw.peer.id, { wlanguard: { enabled: on, devices: on ? ['aa:bb:cc:00:00:01'] : [] } }, { user: 'system' });
}
const settingsSet = (k, v) => require('../src/services/settings').set(k, v);
const settingsGet = (k) => require('../src/services/settings').get(k, null);

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10 });
  gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async () => {};
  stub();
  gw = await gateways.createGateway({ name: 'Pi Funk' });
  old = await gateways.createGateway({ name: 'Pi 1.66.0' });
  z2m = await gateways.createGateway({ name: 'DS918 Funk' });
  db = require('../src/db/connection').getDb();
  zd = require('../src/services/zigbeeDiag');
  hr = require('../src/services/homeRadio');
  setTel(gw);
  setTel(old, { caps: CAPS, version: '1.66.0' });
  setTel(z2m, { caps: [...NEW_CAPS, 'radio-netmap'] });
  await admin('put', '/features', z2m).send({ radio: { stack: 'zigbee2mqtt' } }).expect(200);
});

after(() => teardown());

beforeEach(() => { calls = []; answers = {}; zd._hookMs = null; });

describe('the gateway’s answers are input', () => {
  it('diag: codes, severities, addresses, params, history, Wi-Fi (no names), channels are checked and cut', () => {
    const d = zd.cleanDiag(diagAnswer());
    assert.deepEqual(d.findings.map((f) => f.code), ['router_nightly', 'flaps', 'wifi_overlap', 'usb3', 'future_code'], 'an invalid code goes');
    const weird = d.findings.find((f) => f.code === 'future_code');
    assert.equal(weird.severity, 'info', 'unknown severity → info');
    assert.deepEqual(Object.keys(weird.params), ['b'], 'objects and bad keys go');
    assert.equal(weird.params.b.length, 40);
    assert.deepEqual(d.devices.map((x) => x.mac), [COORD, LAMP1, LAMP2, MOTION, SWITCH, KITCHEN], 'endpoint suffix cut, invalid and duplicate addresses go');
    assert.equal(d.devices[1].history.length, 168);
    assert.equal(d.devices.find((x) => x.mac === MOTION).history, null, 'history only from 0, 1, -');
    assert.deepEqual(d.channel.allowed, [11, 15, 20, 25]);
    assert.deepEqual(d.wifi.perChannel.map((w) => w.ch), [3, 11]);
    assert.equal('ssid' in d.wifi.perChannel[0], false, 'never a network name');
    assert.equal(d.restarts.lastReason, 'rf_lost');
    assert.equal(d.host.backupRestored.at, '2026-12-14T00:00:00.000Z');
    assert.equal(zd.cleanDiag(null), null);
    assert.equal(zd.macOf('0x00178801000b0c4f'), '00:17:88:01:00:0b:0c:4f');
    assert.equal(zd.grade(80), 'good');
    assert.equal(zd.grade(58), 'fair');
    assert.equal(zd.grade(12), 'poor');
  });

  it('what the gateway PR adds: running, wifiError, the job in the diagnosis, networks with their width, report30, netmap error', () => {
    const d = zd.cleanDiag(diagAnswer({ running: false, score: null, findings: [], wifiError: 'interface_down', channelJob: { id: 'j1', state: 'checking', from: 15, to: 25, missing: [MOTION], report30: { at: '2026-12-17T10:30:00Z', missing: [MOTION, SWITCH] } },
      wifi: { at: '2026-12-17T10:00:00Z', perChannel: [{ ch: 6, count: 2, strongest: -60 }], networks: [{ ch: 6, width: 40, signal: -60 }, { ch: 6, width: 20, signal: -75 }, { ch: 9, width: 20, signal: -50 }] } }));
    assert.deepEqual([d.running, d.score, d.wifiError, d.channelJob.state, d.channelJob.report30.missing], [false, null, 'interface_down', 'checking', [MOTION, SWITCH]]);
    assert.deepEqual(d.wifi.perChannel, [{ ch: 6, count: 2, strongest: -60, width: 40 }], 'width from the networks, no extra channel when perChannel is there');
    const only = zd.cleanWifi({ networks: [{ ch: 1, width: 20, signal: -80 }, { ch: 1, width: 20, signal: -50 }, { ch: 11, width: 40, signal: -66, ssid: 'x' }] });
    assert.deepEqual(only.perChannel, [{ ch: 1, count: 2, strongest: -50, width: 20 }, { ch: 11, count: 1, strongest: -66, width: 40 }], 'networks alone');
    assert.equal(zd.cleanDiag(diagAnswer()).running, true, 'an older answer without running');
    assert.deepEqual(zd.cleanNetmap({ state: 'failed', error: { code: 'timeout' }, nodes: [], links: [] }).error, { code: 'timeout' });
    assert.equal(zd.cleanNetmap({ error: { code: 'rm -rf' } }).error, null);
  });

  it('events, jobs, netmap, plan: cut to what the contract names', () => {
    assert.deepEqual(zd.cleanEvent({ t: '2026-12-17T18:02:11.200Z', kind: 'trigger', ieee: SWITCH, value: { button: 1002, junk: { a: 1 } } }),
      { t: '2026-12-17T18:02:11.200Z', kind: 'trigger', ieee: SWITCH, value: { button: 1002 } });
    assert.equal(zd.cleanEvent({ t: 'x', kind: 'trigger' }), null);
    assert.equal(zd.cleanEvent({ t: '2026-12-17T18:00:00Z', kind: 'shell' }), null);
    const j = zd.cleanJob({ id: 'job1', state: 'checking', step: 'verify', from: 15, to: 25, backup: '../x', followed: [LAMP1, 'x'], missing: [MOTION], error: { code: 'Bad!' } });
    assert.deepEqual([j.state, j.backup, j.followed, j.missing, j.error], ['checking', null, [LAMP1], [MOTION], null]);
    const n = zd.cleanNetmap({ state: 'done', nodes: [{ ieee: COORD, kind: 'coordinator' }, { ieee: LAMP1, kind: 'router', name: 'Lampe' }, { ieee: 'bad' }],
      links: [{ source: LAMP1, target: COORD, lqi: 196 }, { source: LAMP1, target: MOTION, lqi: 74 }, { source: COORD, target: COORD }] });
    assert.equal(n.nodes.length, 2);
    assert.deepEqual(n.links, [{ source: LAMP1, target: COORD, lqi: 196, relationship: null, depth: null }], 'links to unknown nodes go');
    assert.deepEqual(zd.cleanPlan({ current: 15, best: 25, scores: [{ ch: 25, score: 90, why: 'free' }, { ch: 11, score: 20, why: ['wifi', 'BAD'] }] }).scores,
      [{ ch: 11, score: 20, why: ['wifi'] }, { ch: 25, score: 90, why: ['free'] }]);
  });
});

describe('the tab', () => {
  it('GET /radio: what the gateway can, the minimum version and the summary', async () => {
    const v = (await admin('get', '/radio').expect(200)).body.radio;
    assert.deepEqual(v.diag, { supported: true, channelSupported: true, netmapSupported: false, minGateway: zd.MIN_DIAG_GATEWAY,
      summary: { score: 58, findings: 5, worst: 'bad', at: '2026-12-17T10:00:00.000Z' } });
    assert.deepEqual(v.alarm, { armed: false, gatewayId: gw.peer.id, gateway: null }, 'the lock is known before the dialog');
    const o = (await admin('get', '/radio', old).expect(200)).body.radio;
    assert.deepEqual([o.diag.supported, o.diag.channelSupported, o.diag.summary], [false, false, null]);
  });

  it('POST diag: from the gateway, sorted bad first, the word of the score; refresh is passed on', async () => {
    answers['/api/radio/zigbee/diag'] = { status: 200, body: { diag: diagAnswer() } };
    const d = (await admin('post', '/radio/zigbee/diag').send({}).expect(200)).body.diag;
    assert.deepEqual(calls.map((c) => [c.p, c.body]), [['/api/radio/zigbee/diag', {}]]);
    assert.equal(d.grade, 'fair');
    assert.deepEqual(d.findings.map((f) => f.severity), ['bad', 'bad', 'warn', 'info', 'info']);
    assert.equal(d.rooms, false, 'no Smart Home plugin: no rooms');
    assert.equal(d.channelSupported, true);
    assert.equal(d.devices.find((x) => x.mac === LAMP1).name, 'Lampe 1', 'deCONZ names without the plugin');
    calls = [];
    await admin('post', '/radio/zigbee/diag').send({ refresh: true }).expect(200);
    assert.deepEqual(calls[0].body, { refresh: true });
  });

  it('names and rooms of the Smart Home plugin (hook zigbeeDiag): room without a permanent router, chain on the server', async () => {
    answers['/api/radio/zigbee/diag'] = { status: 200, body: { diag: diagAnswer() } };
    const registry = require('../src/services/plugins/registry');
    const runtime = require('../src/services/plugins/runtime');
    const keep = { get: registry.get, info: runtime.info, call: runtime.call };
    let asked = null;
    registry.get = (id) => (id === 'gatecontrol-smarthome' ? { id } : keep.get(id));
    runtime.info = () => ({ state: 'running' });
    runtime.call = async (id, hook, payload) => {
      asked = { id, hook, payload };
      return {
        devices: [{ mac: LAMP1, name: 'Lampe Wintergarten 1', room: 'Wintergarten' }, { mac: LAMP2, room: 'Wintergarten' }, { mac: MOTION, name: 'Bewegung WG', room: 'Wintergarten' },
          { mac: SWITCH, room: 'Küche' }, { mac: KITCHEN, room: 'Küche' }, { mac: 'bad', room: 'x' }],
        hints: [{ code: 'server_chain', chain: { id: 'c12', name: 'Wintergarten Licht bei Bewegung' }, path: '#chains/c12' },
          { code: 'server_chain', chain: { id: 'c13', name: 'Böse' }, path: 'https://example.invalid/' }, { code: 'other' },
          // Smart Home 1.29.0: #chain:<id> → its page "Logikketten" with the focus; a page with a focus as it is; nothing outside
          { code: 'server_chain', chain: { id: '14', name: 'Alt' }, path: '#chain:14' },
          { code: 'server_chain', chain: { id: '15', name: 'Neu' }, path: '/rules?focus=chain:15' },
          { code: 'server_chain', chain: { id: '16', name: 'Fremd' }, path: '//example.invalid/rules' },
          { code: 'server_chain', chain: { id: '17', name: 'Schema' }, path: 'javascript:alert(1)' },
          { code: 'server_chain', chain: { id: '18', name: 'Hoch' }, path: '/rules/../../admin' },
          { code: 'server_chain', chain: { id: '19', name: 'Mehr' }, path: '/rules?focus=chain:19&next=https://x' }],
      };
    };
    try {
      const d = (await admin('post', '/radio/zigbee/diag').send({}).expect(200)).body.diag;
      assert.deepEqual([asked.id, asked.hook, asked.payload.gatewayId], ['gatecontrol-smarthome', 'zigbeeDiag', gw.peer.id]);
      assert.equal(d.rooms, true);
      assert.equal(d.devices.find((x) => x.mac === LAMP1).name, 'Lampe Wintergarten 1');
      assert.equal(d.devices.find((x) => x.mac === LAMP1).room, 'Wintergarten');
      const room = d.findings.filter((f) => f.code === 'no_router_room');
      assert.deepEqual(room.map((f) => [f.params.room, f.severity, f.devices]), [['Wintergarten', 'bad', [MOTION]]], 'the lamps are gone every night: no permanent router; Küche has one');
      const chains = d.findings.filter((f) => f.code === 'server_chain');
      assert.deepEqual(chains.map((f) => [f.params.chain, f.path]), [['Wintergarten Licht bei Bewegung', '#chains/c12'], ['Böse', null], ['Alt', '/rules?focus=chain:14'],
        ['Neu', '/rules?focus=chain:15'], ['Fremd', null], ['Schema', null], ['Hoch', null], ['Mehr', null]], 'only a path inside the plugin');
      // a hook that fails or is slow: the diagnosis comes anyway
      runtime.call = async () => { throw Object.assign(new Error('timeout'), { code: 'ERR_TIMEOUT' }); };
      const d2 = (await admin('post', '/radio/zigbee/diag').send({}).expect(200)).body.diag;
      assert.equal(d2.rooms, false);
    } finally { Object.assign(registry, { get: keep.get }); Object.assign(runtime, { info: keep.info, call: keep.call }); }
  });

  it('an older gateway, a gateway that does not answer, a bad answer', async () => {
    const r = await admin('post', '/radio/zigbee/diag', old).send({}).expect(409);
    assert.equal(r.body.code, 'gateway_unsupported');
    assert.equal(calls.length, 0, 'not asked at all');
    assert.equal((await admin('post', '/radio/zigbee/diag').send({}).expect(502)).body.code, 'gateway_unreachable');
    answers['/api/radio/zigbee/diag'] = { status: 200, body: { nope: 1 } };
    assert.equal((await admin('post', '/radio/zigbee/diag').send({}).expect(502)).body.code, 'gateway_error');
    answers['/api/radio/zigbee/diag'] = { status: 404, body: null };
    assert.equal((await admin('post', '/radio/zigbee/diag').send({}).expect(409)).body.code, 'gateway_unsupported');
  });

  it('the job of the diagnosis shows in the tab; answers of the gateway mapped (feature_disabled, service_outdated, deconz_failed)', async () => {
    answers['/api/radio/zigbee/diag'] = { status: 200, body: { diag: diagAnswer({ channelJob: { id: 'j1', state: 'checking', from: 15, to: 25, missing: [MOTION] } }) } };
    const d = (await admin('post', '/radio/zigbee/diag').send({}).expect(200)).body.diag;
    assert.deepEqual([d.job.state, d.job.missing], ['checking', [MOTION]]);
    answers['/api/radio/zigbee/diag'] = { status: 503, body: { error: 'feature_disabled' } };
    assert.equal((await admin('post', '/radio/zigbee/diag').send({}).expect(409)).body.code, 'unavailable');
    arm(false);
    setTel(gw);
    answers['/api/radio/zigbee/channel/change'] = { status: 409, body: { error: 'service_outdated' } };
    assert.equal((await admin('post', '/radio/zigbee/channel/change').send({ channel: 25, confirm: true }).expect(409)).body.code, 'service_outdated');
    answers['/api/radio/zigbee/channel/change'] = { status: 502, body: { error: 'deconz_failed' } };
    assert.equal((await admin('post', '/radio/zigbee/channel/change').send({ channel: 25, confirm: true }).expect(502)).body.code, 'deconz_failed');
    settingsSet('zigbee_channel_job_' + gw.peer.id, 'null');
  });

  it('Wi-Fi: rescan passed on, no names; no Wi-Fi → 409 no_wifi', async () => {
    answers['/api/radio/zigbee/diag/wifi'] = { status: 200, body: { wifi: { at: '2026-12-17T10:00:00Z', perChannel: [{ ch: 6, count: 2, strongest: -70, bssid: 'aa:bb:cc:dd:ee:ff' }] } } };
    const w = (await admin('post', '/radio/zigbee/diag/wifi').send({ rescan: true }).expect(200)).body.wifi;
    assert.deepEqual(calls[0].body, { rescan: true });
    assert.deepEqual(w.perChannel, [{ ch: 6, count: 2, strongest: -70, width: 20 }]);
    answers['/api/radio/zigbee/diag/wifi'] = { status: 409, body: { error: 'no_wifi', reason: 'interface_down' } };
    const r = await admin('post', '/radio/zigbee/diag/wifi').send({}).expect(409);
    assert.deepEqual([r.body.code, r.body.reason], ['no_wifi', 'interface_down'], 'why, for the text');
    answers['/api/radio/zigbee/diag/wifi'] = { status: 409, body: { error: 'no_wifi', reason: '<script>' } };
    assert.equal((await admin('post', '/radio/zigbee/diag/wifi').send({}).expect(409)).body.reason, undefined);
  });

  it('network map: zigbee2mqtt only, at most every 10 minutes (too_soon with retryAfter)', async () => {
    assert.equal((await admin('post', '/radio/zigbee/netmap').send({}).expect(409)).body.code, 'gateway_unsupported', 'deCONZ gateway without radio-netmap');
    answers['/api/radio/zigbee/netmap'] = { status: 202, body: {} };
    await admin('post', '/radio/zigbee/netmap', z2m).send({}).expect(200);
    answers['/api/radio/zigbee/netmap'] = { status: 409, body: { error: 'too_soon', retryAfter: 420 } };
    const r = await admin('post', '/radio/zigbee/netmap', z2m).send({}).expect(409);
    assert.deepEqual([r.body.code, r.body.retryAfter], ['too_soon', 420]);
    answers['/api/radio/zigbee/netmap/result'] = { status: 200, body: { netmap: { state: 'done', at: '2026-12-17T10:00:00Z', nodes: [{ ieee: COORD, kind: 'coordinator' }], links: [] } } };
    assert.equal((await admin('get', '/radio/zigbee/netmap', z2m).expect(200)).body.netmap.nodes.length, 1);
  });

  it('only administrators', async () => {
    const u = await loginAs('nutzer-funk', 'user');
    const r = await u.post('/api/v1/gateways/' + gw.peer.id + '/radio/zigbee/diag').send({});
    assert.ok([302, 401, 403].includes(r.status), 'status ' + r.status);
    const r2 = await u.post('/api/v1/gateways/' + gw.peer.id + '/radio/zigbee/channel/change').send({ channel: 25, confirm: true });
    assert.ok([302, 401, 403].includes(r2.status), 'status ' + r2.status);
    assert.equal(calls.length, 0);
  });
});

describe('the guided change of the channel', () => {
  beforeEach(() => { arm(false); setTel(gw); settingsSet('zigbee_channel_plan_' + gw.peer.id, 'null'); });

  it('checked: deCONZ channels only, confirm needed, the same channel, zigbee2mqtt only the recommendation', async () => {
    assert.equal((await admin('post', '/radio/zigbee/channel/change').send({ channel: 16, confirm: true }).expect(400)).body.code, 'invalid');
    assert.equal((await admin('post', '/radio/zigbee/channel/change').send({ channel: 25 }).expect(400)).body.code, 'invalid', 'the box must be ticked');
    assert.equal((await admin('post', '/radio/zigbee/channel/change').send({ channel: 25, at: 'later', confirm: true }).expect(400)).body.code, 'invalid');
    assert.equal((await admin('post', '/radio/zigbee/channel/change').send({ channel: 15, confirm: true }).expect(409)).body.code, 'same');
    assert.equal((await admin('post', '/radio/zigbee/channel/change', z2m).send({ channel: 25, confirm: true }).expect(409)).body.code, 'not_deconz');
    assert.equal((await admin('post', '/radio/zigbee/channel/change', old).send({ channel: 25, confirm: true }).expect(409)).body.code, 'gateway_unsupported');
    assert.equal(calls.length, 0);
  });

  it('locked while the home alarm is armed (with the alarm, logged), during a firmware update and while deCONZ is not running', async () => {
    arm(true);
    const r = await admin('post', '/radio/zigbee/channel/change').send({ channel: 25, confirm: true }).expect(409);
    assert.equal(r.body.code, 'alarm_armed');
    assert.equal(r.body.alarm.armed, true);
    const a = lastActivity('gateway_zigbee_channel_locked');
    assert.deepEqual([JSON.parse(a.details).reason, JSON.parse(a.details).to], ['alarm_armed', 25]);
    // the plan says it too
    answers['/api/radio/zigbee/channel/plan'] = { status: 200, body: { current: 15, best: 25, scores: [{ ch: 25, score: 92, why: 'free' }] } };
    const p = (await admin('post', '/radio/zigbee/channel/plan').send({}).expect(200)).body;
    assert.deepEqual([p.lock, p.plan.best, p.stack], ['alarm_armed', 25, 'deconz']);
    arm(false);
    setTel(gw, { radio: radioTel({ state: 'updating' }) });
    assert.equal((await admin('post', '/radio/zigbee/channel/change').send({ channel: 25, confirm: true }).expect(409)).body.code, 'firmware_update');
    setTel(gw, { radio: radioTel({ fwJob: { id: 'a1b2c3d4e5f6', state: 'running', step: 'flash' } }) });
    assert.equal((await admin('post', '/radio/zigbee/channel/change').send({ channel: 25, confirm: true }).expect(409)).body.code, 'firmware_update');
    setTel(gw, { radio: radioTel({ state: 'error' }) });
    assert.equal((await admin('post', '/radio/zigbee/channel/change').send({ channel: 25, confirm: true }).expect(409)).body.code, 'not_running');
    assert.equal(calls.filter((c) => c.p === '/api/radio/zigbee/channel/change').length, 0, 'never sent');
  });

  it('now: to the gateway with the channel only, logged; the result once in the activity log', async () => {
    answers['/api/radio/zigbee/channel/change'] = { status: 202, body: { job: { id: 'job-1', state: 'running', step: 'backup', from: 15, to: 25 } } };
    const r = (await admin('post', '/radio/zigbee/channel/change').send({ channel: 25, at: 'now', confirm: true }).expect(200)).body;
    assert.deepEqual(calls.find((c) => c.p === '/api/radio/zigbee/channel/change').body, { channel: 25 });
    assert.deepEqual([r.job.state, r.job.from, r.job.to], ['running', 15, 25]);
    const a = lastActivity('gateway_zigbee_channel_change');
    assert.deepEqual([JSON.parse(a.details).to, JSON.parse(a.details).from, JSON.parse(a.details).planned, JSON.parse(a.details).user], [25, 15, false, 'admin']);
    answers['/api/radio/zigbee/channel/status'] = { status: 200, body: { job: { id: 'job-1', state: 'checking', step: 'verify', from: 15, to: 25, followed: [LAMP1, KITCHEN], missing: [MOTION] } } };
    const s = (await admin('post', '/radio/zigbee/channel/status').send({}).expect(200)).body.job;
    assert.deepEqual(s.missing, [MOTION]);
    await admin('post', '/radio/zigbee/channel/status').send({}).expect(200);
    assert.equal(countActivity('gateway_zigbee_channel_changed'), 1, 'once per job');
  });

  it('tonight at 03:00: kept on the server, shown as planned, cancelled — and run at 03:00 only if nothing locks it', async () => {
    const r = (await admin('post', '/radio/zigbee/channel/change').send({ channel: 20, at: 'night', confirm: true }).expect(200)).body;
    assert.equal(r.job.state, 'scheduled');
    assert.equal(calls.length, 0, 'nothing to the gateway yet');
    const at = Date.parse(r.job.at);
    assert.ok(at > Date.now() && at - Date.now() <= 24 * 3600e3);
    assert.equal(lastActivity('gateway_zigbee_channel_change').message.includes('planned'), true);
    assert.equal((await admin('post', '/radio/zigbee/channel/status').send({}).expect(200)).body.job.state, 'scheduled');
    await admin('post', '/radio/zigbee/channel/cancel').send({}).expect(200);
    assert.equal(lastActivity('gateway_zigbee_channel_cancel') != null, true);
    assert.equal((await admin('post', '/radio/zigbee/channel/cancel').send({}).expect(404)).body.code, 'not_found');

    // due, but the home alarm is armed now: dropped with a notice
    await admin('post', '/radio/zigbee/channel/change').send({ channel: 20, at: 'night', confirm: true }).expect(200);
    arm(true);
    const due = zd.plannedChange(gw.peer.id).at + 1000;
    assert.equal(await zd.runPlanned(require('../src/services/gatewayFeatures').needGateway(gw.peer.id), due), 'skipped');
    const sk = lastActivity('zigbee_channel_skipped');
    assert.deepEqual([JSON.parse(sk.details).reason, JSON.parse(sk.details).channel], ['alarm_armed', 20]);
    assert.equal(calls.filter((c) => c.p === '/api/radio/zigbee/channel/change').length, 0);
    assert.equal(zd.planned(gw.peer.id), null, 'dropped');

    // due and free: sent
    arm(false);
    await admin('post', '/radio/zigbee/channel/change').send({ channel: 20, at: 'night', confirm: true }).expect(200);
    answers['/api/radio/zigbee/channel/change'] = { status: 202, body: { job: { id: 'job-2', state: 'running', from: 15, to: 20 } } };
    assert.equal(await zd.runPlanned(require('../src/services/gatewayFeatures').needGateway(gw.peer.id), zd.plannedChange(gw.peer.id).at + 1000), 'sent');
    assert.deepEqual(calls.find((c) => c.p === '/api/radio/zigbee/channel/change').body, { channel: 20 });
    assert.equal(JSON.parse(lastActivity('gateway_zigbee_channel_change').details).planned, true);
    // not due yet: nothing
    await admin('post', '/radio/zigbee/channel/change').send({ channel: 25, at: 'night', confirm: true }).expect(200);
    assert.equal(await zd.runPlanned(require('../src/services/gatewayFeatures').needGateway(gw.peer.id), Date.now()), null);
    settingsSet('zigbee_channel_plan_' + gw.peer.id, 'null');
  });

  it('nextNight: the next 03:00 of the server time zone', () => {
    const tz = process.env.TZ;
    process.env.TZ = 'UTC';
    try {
      assert.equal(new Date(zd.nextNight(Date.parse('2026-12-17T12:00:00Z'))).toISOString(), '2026-12-18T03:00:00.000Z');
      assert.equal(new Date(zd.nextNight(Date.parse('2026-12-17T02:30:10Z'))).toISOString(), '2026-12-17T03:00:00.000Z');
      assert.equal(new Date(zd.nextNight(Date.parse('2026-12-17T03:00:00Z'))).toISOString(), '2026-12-18T03:00:00.000Z');
      assert.equal(new Date(zd.nextNight(Date.parse('2026-12-17T02:44:59Z'))).toISOString(), '2026-12-17T03:00:00.000Z');
      assert.equal(new Date(zd.nextNight(Date.parse('2026-12-17T02:45:00Z'))).toISOString(), '2026-12-18T03:00:00.000Z', 'just before: the next night');
      // 03:00 by the clock on the wall, also in the nights the clocks are changed
      const at = (zone, now) => { process.env.TZ = zone; return new Date(zd.nextNight(Date.parse(now))).toISOString(); };
      assert.equal(at('Europe/Berlin', '2027-01-01T20:00:00Z'), '2027-01-02T02:00:00.000Z');
      assert.equal(at('Europe/Berlin', '2027-03-27T21:00:00Z'), '2027-03-28T01:00:00.000Z', 'an hour less');
      assert.equal(at('Europe/Berlin', '2027-03-28T00:30:00Z'), '2027-03-28T01:00:00.000Z', '01:30, half an hour before');
      assert.equal(at('Europe/Berlin', '2027-10-30T20:00:00Z'), '2027-10-31T02:00:00.000Z', 'an hour more');
      assert.equal(at('Europe/Berlin', '2027-10-31T00:30:00Z'), '2027-10-31T02:00:00.000Z', 'the first 02:30');
      assert.equal(at('Europe/Berlin', '2027-10-31T01:30:00Z'), '2027-10-31T02:00:00.000Z', 'the second 02:30');
      assert.equal(at('America/New_York', '2027-03-14T05:00:00Z'), '2027-03-14T07:00:00.000Z');
      assert.equal(at('Asia/Kolkata', '2027-12-31T18:00:00Z'), '2027-12-31T21:30:00.000Z');
    } finally { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; }
  });
});

describe('a planned change runs once, or not at all', () => {
  const CHANGE = '/api/radio/zigbee/channel/change';
  const STATUS = '/api/radio/zigbee/channel/status';
  const run = (now) => zd.runPlanned(require('../src/services/gatewayFeatures').needGateway(gw.peer.id), now);
  const sent = () => calls.filter((c) => c.p === CHANGE).length;
  const why = () => JSON.parse(lastActivity('zigbee_channel_skipped').details).reason;
  const key = () => JSON.parse(settingsGet('zigbee_channel_plan_' + gw.peer.id));
  let at;
  beforeEach(async () => {
    arm(false); setTel(gw); settingsSet('zigbee_channel_plan_' + gw.peer.id, 'null'); settingsSet('zigbee_channel_job_' + gw.peer.id, 'null');
    await admin('post', '/radio/zigbee/channel/change').send({ channel: 25, at: 'night', confirm: true }).expect(200);
    at = zd.plannedChange(gw.peer.id).at; calls = [];
  });

  it('everything is looked at again: GateControl was off at 03:00, the channel is another one or the same already, the gateway is away', async () => {
    const cases = [['late', () => {}, 31 * 60000], ['channel_changed', () => setTel(gw, { radio: radioTel({ channel: 20 }) })], ['same', () => setTel(gw, { radio: radioTel({ channel: 25 }) })],
      ['gateway_unreachable', () => setTel(gw, { alive: 0 })], ['not_running', () => setTel(gw, { radio: radioTel({ state: 'error' }) })], ['firmware_update', () => setTel(gw, { radio: radioTel({ state: 'updating' }) })]];
    const plan = settingsGet('zigbee_channel_plan_' + gw.peer.id);
    for (const [reason, before, after = 1000] of cases) {
      settingsSet('zigbee_channel_plan_' + gw.peer.id, plan); setTel(gw); before();
      assert.equal(await run(at + after), 'skipped', reason);
      assert.deepEqual([why(), sent(), key()], [reason, 0, null]);
      for (const l of ['de', 'en']) assert.ok(require(`../src/i18n/${l}.json`)[`push.zigbee.reason.${reason}`], reason);
    }
  });

  it('GateControl ended while it was sent, or the gateway did not answer: asked, never sent again', async () => {
    // no answer: the gateway has it
    assert.equal(await run(at + 1000), 'unsure');
    assert.equal(sent(), 1);
    assert.ok(key().sending);
    assert.equal(zd.planned(gw.peer.id), null, 'nothing to call off any more');
    assert.equal((await admin('post', '/radio/zigbee/channel/change').send({ channel: 20, at: 'night', confirm: true }).expect(409)).body.code, 'busy');
    assert.equal(await run(at + 61000), 'unsure');
    answers[STATUS] = { status: 200, body: { job: { id: 'job-7', state: 'running', step: 'switch', from: 15, to: 25, startedAt: new Date(at + 2000).toISOString() } } };
    assert.equal(await run(at + 121000), 'sent');
    assert.deepEqual([sent(), key(), JSON.parse(settingsGet('zigbee_channel_job_' + gw.peer.id)).id], [1, null, 'job-7']);
    assert.equal(await run(at + 181000), null);
  });

  it('… it does not have it, only an old one, or stays silent: a notice, and the change is gone', async () => {
    const plan = settingsGet('zigbee_channel_plan_' + gw.peer.id);
    const lost = () => settingsSet('zigbee_channel_plan_' + gw.peer.id, JSON.stringify({ ...JSON.parse(plan), sending: at + 1000 }));
    for (const job of [null, { id: 'job-1', state: 'done', from: 11, to: 25, startedAt: new Date(at - 86400000).toISOString() }, { id: 'job-2', state: 'done', from: 15, to: 20 }]) {
      lost(); answers[STATUS] = { status: 200, body: { job } };
      assert.equal(await run(at + 61000), 'failed');
      assert.deepEqual([why(), key()], ['gateway_unreachable', null]);
    }
    lost(); answers = {};
    assert.equal(await run(at + 20 * 60000), 'unsure');
    assert.equal(await run(at + 40 * 60000), 'failed');
    assert.deepEqual([why(), key(), sent()], ['unsure', null, 0]);
  });

  it('two at the same time send one', async () => {
    let go;
    answers[CHANGE] = () => new Promise((ok) => { go = () => ok({ status: 202, body: { job: { id: 'job-9', state: 'running', from: 15, to: 25 } } }); });
    const first = run(at + 1000);
    assert.equal(await run(at + 1000), null);
    go();
    assert.deepEqual([await first, sent()], ['sent', 1]);
  });

  it('nightOf: only the night somebody was shown, and never over another change', async () => {
    const ask = (body) => admin('post', '/radio/zigbee/channel/change').send({ channel: 20, at: 'night', confirm: true, ...body });
    assert.equal((await ask({ nightOf: new Date(at).toISOString() }).expect(409)).body.code, 'planned');
    settingsSet('zigbee_channel_plan_' + gw.peer.id, 'null');
    assert.equal((await ask({ nightOf: new Date(at - 86400000).toISOString() }).expect(409)).body.code, 'night_over');
    assert.equal(key(), null);
    await ask({ nightOf: new Date(at).toISOString() }).expect(200);
  });
});

describe('notices of the topic „Zigbee-Funk“', () => {
  const g = () => ({ id: gw.peer.id, name: 'Pi Funk' });
  beforeEach(() => { settingsSet('zigbee_diag_notice_' + gw.peer.id, 'null'); settingsSet('zigbee_channel_job_' + gw.peer.id, 'null'); });

  it('device gone: once per device until it is back; router gone daily: once for good', () => {
    const d = zd.cleanDiag(diagAnswer({ findings: [
      { id: 'gone', code: 'device_gone', severity: 'bad', devices: [MOTION], params: { power: 'battery', hours: 26 } },
      { id: 'n', code: 'router_nightly', severity: 'bad', devices: [LAMP1], params: { from: '22:30' } },
    ] }));
    const before = countActivity('zigbee_device_gone');
    assert.deepEqual(zd.noticeFromDiag(g(), d).sort(), ['zigbee_device_gone', 'zigbee_router_nightly']);
    assert.deepEqual(zd.noticeFromDiag(g(), d), [], 'the next round: nothing new');
    assert.equal(countActivity('zigbee_device_gone'), before + 1);
    const det = JSON.parse(lastActivity('zigbee_device_gone').details);
    assert.deepEqual([det.names, det.power, det.peer_id], [['Bewegungsmelder'], ['battery'], gw.peer.id]);
    // back, then gone again: a new notice; the nightly router never again
    const back = zd.cleanDiag(diagAnswer({ findings: [] }));
    zd.noticeFromDiag(g(), back);
    assert.deepEqual(zd.noticeFromDiag(g(), d), ['zigbee_device_gone']);
  });

  it('deCONZ restarted: only a new and recent restart; undervoltage when the count grows', () => {
    const at = (ms) => new Date(Date.now() - ms).toISOString();
    const mk = (last, uv) => zd.cleanDiag(diagAnswer({ findings: [], restarts: { count7d: 1, last, lastReason: 'rf_lost' }, host: { undervoltage: uv } }));
    assert.deepEqual(zd.noticeFromDiag(g(), mk(at(3600e3), { now: false, count: 3 })), [], 'first look: what happened before is no news');
    const recent = at(60e3);
    assert.deepEqual(zd.noticeFromDiag(g(), mk(recent, { now: false, count: 3 })), ['zigbee_deconz_restarted']);
    assert.equal(lastActivity('zigbee_deconz_restarted').message.includes('lost the radio module'), true);
    assert.deepEqual(zd.noticeFromDiag(g(), mk(recent, { now: false, count: 3 })), []);
    assert.deepEqual(zd.noticeFromDiag(g(), mk(recent, { now: true, count: 4 })), ['zigbee_undervoltage']);
    assert.deepEqual(zd.noticeFromDiag(g(), mk(recent, { now: true, count: 4 })), []);
  });

  it('after a change of the channel: the devices that did not follow, after 30 minutes and after 24 hours', () => {
    const d = zd.cleanDiag(diagAnswer());
    const job = zd.cleanJob({ id: 'job-9', state: 'checking', from: 15, to: 25, followed: [LAMP1], missing: [MOTION] });
    settingsSet('zigbee_channel_job_' + gw.peer.id, JSON.stringify({ id: 'job-9', from: 15, to: 25, startedAt: Date.now() - 10 * 60e3, n30: false, n24: false, logged: true }));
    assert.equal(zd.noticeFromJob(g(), job, d), null, 'not yet 30 minutes');
    settingsSet('zigbee_channel_job_' + gw.peer.id, JSON.stringify({ id: 'job-9', from: 15, to: 25, startedAt: Date.now() - 40 * 60e3, n30: false, n24: false, logged: true }));
    assert.equal(zd.noticeFromJob(g(), job, d), 'zigbee_channel_missing');
    const det = JSON.parse(lastActivity('zigbee_channel_missing').details);
    assert.deepEqual([det.names, det.channel, det.after], [['Bewegungsmelder'], 25, '30min']);
    assert.equal(zd.noticeFromJob(g(), job, d), null, 'once');
    const s = JSON.parse(settingsGet('zigbee_channel_job_' + gw.peer.id));
    settingsSet('zigbee_channel_job_' + gw.peer.id, JSON.stringify({ ...s, startedAt: Date.now() - 25 * 3600e3 }));
    assert.equal(zd.noticeFromJob(g(), job, d), 'zigbee_channel_missing');
    assert.equal(JSON.parse(lastActivity('zigbee_channel_missing').details).after, '24h');
    // after 30 minutes the gateway's own state of then (report30)
    settingsSet('zigbee_channel_job_' + gw.peer.id, JSON.stringify({ id: 'job-9', startedAt: Date.now() - 40 * 60e3, n30: false, n24: false, logged: true }));
    assert.equal(zd.noticeFromJob(g(), { ...job, missing: [], report30: { at: null, missing: [SWITCH] } }, d), 'zigbee_channel_missing');
    assert.deepEqual(JSON.parse(lastActivity('zigbee_channel_missing').details).names, ['Schalter']);
    // all back after 24 h: no notice
    settingsSet('zigbee_channel_job_' + gw.peer.id, JSON.stringify({ id: 'job-9', startedAt: Date.now() - 25 * 3600e3, n30: true, n24: false, logged: true }));
    assert.equal(zd.noticeFromJob(g(), { ...job, missing: [] }, d), null);
  });

  it('the catalogue: topic radio, admins only, on by default; a notice becomes a notification in that topic', () => {
    const rules = require('../src/services/notify/rules');
    const { ADMIN_ONLY_TOPICS, CORE_TOPICS, TOPIC_RE } = require('../src/services/notify/constants');
    for (const t of ['zigbee_device_gone', 'zigbee_router_nightly', 'zigbee_deconz_restarted', 'zigbee_undervoltage', 'zigbee_channel_missing', 'zigbee_channel_skipped']) {
      assert.equal(rules.eventForType(t).topic, 'radio', t);
    }
    assert.ok(CORE_TOPICS.includes('radio') && ADMIN_ONLY_TOPICS.has('radio') && TOPIC_RE.test('radio'));
    const rule = rules.get('zigbee_device');
    assert.deepEqual([rule.enabled, rule.ch_app, rule.recipients.admins, rule.priority], [true, true, true, 'normal']);
    const hub = require('../src/services/notify/hub');
    const de = hub.topicsForUser(db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get().id, 'de').map((x) => x.id);
    assert.ok(de.includes('radio'));
    const uid = Number(db.prepare("INSERT INTO users (username, password_hash, role, enabled) VALUES ('mitglied-funk', 'x', 'user', 1)").run().lastInsertRowid);
    assert.equal(hub.topicsForUser(uid, 'de').some((x) => x.id === 'radio'), false, 'household members do not get it');
    // a real notice through the activity log: a notification of the topic radio with the devices as fact
    require('../src/services/activity').log('zigbee_device_gone', 'Zigbee device Bewegungsmelder on gateway "Pi Funk" not seen any more', {
      source: 'gateway', severity: 'warning', details: { peer_id: gw.peer.id, peer_name: 'Pi Funk', devices: [MOTION], names: ['Bewegungsmelder'] } });
    const n = db.prepare("SELECT * FROM notifications WHERE event_type = 'zigbee_device_gone' ORDER BY id DESC LIMIT 1").get();
    assert.ok(n, 'a notification');
    assert.equal(n.topic, 'radio');
    assert.ok(['Zigbee-Gerät nicht mehr gesehen', 'Zigbee device not seen any more'].includes(n.title), n.title);
    assert.match(String(n.data || ''), /Bewegungsmelder/);
    assert.equal(n.collapse_key, 'zigbee-gone:' + gw.peer.id);
  });

  it('the 15-minute round: only gateways with radio-diag whose Zigbee runs, at most every 15 minutes', async () => {
    answers['/api/radio/zigbee/diag'] = { status: 200, body: { diag: diagAnswer({ findings: [] }) } };
    zd._lastPoll.clear();
    const now = Date.now();
    assert.equal(await zd.pollOne({ id: gw.peer.id, name: 'Pi Funk', last_health: db.prepare('SELECT last_health FROM gateway_meta WHERE peer_id = ?').get(gw.peer.id).last_health }, now), true);
    assert.equal(await zd.pollOne({ id: gw.peer.id, name: 'Pi Funk', last_health: db.prepare('SELECT last_health FROM gateway_meta WHERE peer_id = ?').get(gw.peer.id).last_health }, now + 60e3), false, 'not again within 15 minutes');
    assert.equal(await zd.pollOne({ id: old.peer.id, name: 'Pi 1.66.0', last_health: db.prepare('SELECT last_health FROM gateway_meta WHERE peer_id = ?').get(old.peer.id).last_health }, now), false, 'older gateway');
    assert.equal(calls.filter((c) => c.p === '/api/radio/zigbee/diag').length, 1);
    await zd.tick(now + 2 * 60e3);
  });
});

describe('the fix of the daily pattern: room check, notices that are not locked for good, texts with values', () => {
  const g = () => ({ id: gw.peer.id, name: 'Pi Funk' });
  beforeEach(() => { settingsSet('zigbee_diag_notice_' + gw.peer.id, 'null'); });
  // 7 days: gone 22:00–06:00 ('0') or always there ('1')
  const hist = (gone) => { let s = ''; for (let d = 0; d < 7; d += 1) for (let h = 0; h < 24; h += 1) s += gone && (h >= 22 || h < 6) ? '0' : '1'; return s; };
  const withRooms = (findings, rooms, histories) => {
    const d = zd.cleanDiag(diagAnswer({ score: 58, findings, devices: [
      { mac: LAMP1, name: 'Lampe 1', kind: 'router', power: 'mains', reachable: true, state: 'bad', reasons: ['router_nightly'], history: histories[LAMP1] },
      { mac: LAMP2, name: 'Lampe 2', kind: 'router', power: 'mains', reachable: true, state: 'ok', reasons: [], history: histories[LAMP2] },
      { mac: KITCHEN, name: 'Küchenlicht', kind: 'router', power: 'mains', reachable: true, state: 'ok', reasons: [], history: histories[KITCHEN] },
    ] }));
    for (const x of d.devices) x.room = rooms[x.mac] || null;
    return d;
  };
  const nightlyOf1 = () => [{ id: 'router_nightly:' + LAMP1, code: 'router_nightly', severity: 'bad', devices: [LAMP1], params: { from: '22:00', to: '06:00', days: 7, minutes: 480 } }];

  it('an older gateway: no short24h, no minutes; a newer one: both pass', () => {
    const d = zd.cleanDiag(diagAnswer());
    assert.equal(d.devices.find((x) => x.mac === LAMP1).short24h, null);
    const n = zd.cleanDiag(diagAnswer({ findings: [{ id: 'f', code: 'router_flaky_daily', severity: 'warn', devices: [LAMP1], params: { from: '03:00', to: '03:03', days: 7, minutes: 3 } }],
      devices: [{ mac: LAMP1, kind: 'router', short24h: 4, history: hist(false) }] }));
    assert.equal(n.devices[0].short24h, 4);
    assert.deepEqual(n.findings[0].params, { from: '03:00', to: '03:03', days: 7, minutes: 3 });
  });

  it('room check: another router of the room reachable while it was gone → weak radio link (warn), score and state follow', () => {
    const d = withRooms(nightlyOf1(), { [LAMP1]: 'Wohnzimmer', [LAMP2]: 'Wohnzimmer', [KITCHEN]: 'Küche' }, { [LAMP1]: hist(true), [LAMP2]: hist(false), [KITCHEN]: hist(false) });
    assert.equal(zd.roomCheck(d), 1);
    const f = d.findings.find((x) => x.devices.includes(LAMP1));
    assert.deepEqual([f.code, f.severity, f.params.room, f.params.to, f.id], ['router_weak_daily', 'warn', 'Wohnzimmer', '06:00', 'router_weak_daily:' + LAMP1]);
    assert.equal(d.score, 58 + 11);
    const dev = d.devices.find((x) => x.mac === LAMP1);
    assert.deepEqual([dev.state, dev.reasons], ['warn', ['router_weak_daily']]);
    // the other router was gone too (same switch?), only one in another room, no rooms: stays router_nightly
    const same = withRooms(nightlyOf1(), { [LAMP1]: 'Wohnzimmer', [LAMP2]: 'Wohnzimmer' }, { [LAMP1]: hist(true), [LAMP2]: hist(true), [KITCHEN]: hist(false) });
    assert.equal(zd.roomCheck(same), 0);
    assert.equal(same.score, 58);
    const other = withRooms(nightlyOf1(), { [LAMP1]: 'Wohnzimmer', [KITCHEN]: 'Küche' }, { [LAMP1]: hist(true), [LAMP2]: hist(false), [KITCHEN]: hist(false) });
    assert.equal(zd.roomCheck(other), 0);
    const none = withRooms(nightlyOf1(), {}, { [LAMP1]: hist(true), [LAMP2]: hist(false), [KITCHEN]: hist(false) });
    assert.equal(zd.roomCheck(none), 0);
    // too few hours known of the other router
    assert.equal(zd.upWhileDown(hist(true), '-'.repeat(165) + '111'), false);
    assert.equal(zd.upWhileDown(hist(true), hist(false)), true);
  });

  it('room check in the tab (plugin rooms): the finding the tab shows', async () => {
    answers['/api/radio/zigbee/diag'] = { status: 200, body: { diag: diagAnswer({ score: 58, findings: nightlyOf1(), devices: [
      { mac: LAMP1, name: 'Lampe 1', kind: 'router', power: 'mains', reachable: true, state: 'bad', reasons: ['router_nightly'], history: hist(true) },
      { mac: LAMP2, name: 'Lampe 2', kind: 'router', power: 'mains', reachable: true, state: 'ok', reasons: [], history: hist(false) },
    ] }) } };
    const registry = require('../src/services/plugins/registry');
    const runtime = require('../src/services/plugins/runtime');
    const keep = { get: registry.get, info: runtime.info, call: runtime.call };
    registry.get = (id) => (id === 'gatecontrol-smarthome' ? { id } : keep.get(id));
    runtime.info = () => ({ state: 'running' });
    runtime.call = async () => ({ devices: [{ mac: LAMP1, room: 'Wohnzimmer' }, { mac: LAMP2, room: 'Wohnzimmer' }] });
    try {
      const d = (await admin('post', '/radio/zigbee/diag').send({}).expect(200)).body.diag;
      assert.deepEqual(d.findings.map((f) => f.code), ['router_weak_daily']);
      assert.equal(d.score, 69);
      assert.equal(d.grade, 'fair');
      assert.equal(lastActivity('zigbee_router_flaky').event_type, 'zigbee_router_flaky', 'the notice of the tab: the milder one');
      assert.equal(JSON.parse(lastActivity('zigbee_router_flaky').details).room, 'Wohnzimmer');
    } finally { Object.assign(registry, { get: keep.get }); Object.assign(runtime, { info: keep.info, call: keep.call }); }
  });

  it('notices: the milder one once, a later wall switch again; the lock ends after 7 days without the finding; the old list is kept', () => {
    const flaky = zd.cleanDiag(diagAnswer({ findings: [{ id: 'f', code: 'router_flaky_daily', severity: 'warn', devices: [LAMP1], params: { from: '03:00', to: '03:03', days: 5, minutes: 3 } }] }));
    const nightly = zd.cleanDiag(diagAnswer({ findings: [{ id: 'n', code: 'router_nightly', severity: 'bad', devices: [LAMP1], params: { from: '22:30', to: '06:10', days: 7, minutes: 460 } }] }));
    const empty = zd.cleanDiag(diagAnswer({ findings: [] }));
    assert.deepEqual(zd.noticeFromDiag(g(), flaky), ['zigbee_router_flaky']);
    const det = JSON.parse(lastActivity('zigbee_router_flaky').details);
    assert.deepEqual([det.names, det.from, det.to, det.minutes, det.finding], [['Lampe 1'], '03:00', '03:03', 3, 'router_flaky_daily']);
    assert.equal(lastActivity('zigbee_router_flaky').severity, 'info');
    assert.deepEqual(zd.noticeFromDiag(g(), flaky), [], 'once');
    assert.deepEqual(zd.noticeFromDiag(g(), nightly), ['zigbee_router_nightly'], 'a wall switch after all: news');
    assert.deepEqual(zd.noticeFromDiag(g(), flaky), [], 'back to the milder one: no news');
    assert.deepEqual(zd.noticeFromDiag(g(), nightly), []);
    // 6 days without the finding: still locked; 7 days: free again
    const key = 'zigbee_diag_notice_' + gw.peer.id;
    const age = (days) => { const st = JSON.parse(settingsGet(key)); st.daily[LAMP1].s = Date.now() - days * 24 * 3600e3; settingsSet(key, JSON.stringify(st)); };
    age(6);
    assert.deepEqual(zd.noticeFromDiag(g(), empty), []);
    assert.ok(JSON.parse(settingsGet(key)).daily[LAMP1], 'kept');
    age(7);
    zd.noticeFromDiag(g(), empty);
    assert.equal(JSON.parse(settingsGet(key)).daily[LAMP1], undefined, 'released');
    assert.deepEqual(zd.noticeFromDiag(g(), nightly), ['zigbee_router_nightly']);
    // the state of the version before: a list, locked as a wall switch from now on
    settingsSet(key, JSON.stringify({ nightly: [LAMP1], restartLast: 0 }));
    assert.deepEqual(zd.noticeFromDiag(g(), nightly), []);
    const st = JSON.parse(settingsGet(key));
    assert.equal(st.nightly, undefined);
    assert.equal(st.daily[LAMP1].t, 'nightly');
  });

  it('the catalogue: the milder notice has its own row (topic radio, priority info) and collapse key', () => {
    const rules = require('../src/services/notify/rules');
    assert.deepEqual(rules.eventForType('zigbee_router_flaky'), { eventId: 'zigbee_weak', group: 'radio', topic: 'radio' });
    const rule = rules.get('zigbee_weak');
    assert.deepEqual([rule.enabled, rule.ch_app, rule.recipients.admins, rule.priority], [true, true, true, 'info']);
    assert.equal(rules.get('zigbee_device').priority, 'normal');
    const hub = require('../src/services/notify/hub');
    assert.equal(hub.coreContext('zigbee_router_flaky', { peer_id: gw.peer.id, peer_name: 'Pi Funk' }).collapseKey, 'zigbee-flaky:' + gw.peer.id);
  });

  it('texts: push.body.<type> with the values (DE/EN, one device or several), facts device/devices and until', () => {
    const hub = require('../src/services/notify/hub');
    const ctx = { name: 'Pi Funk', peerId: gw.peer.id };
    const one = { names: ['Lampe 1'], devices: [LAMP1], from: '22:30', to: '06:10' };
    const two = { names: ['Lampe 1', 'Lampe 2'], devices: [LAMP1, LAMP2], from: '22:30', to: '06:10' };
    assert.equal(hub.coreBody('de', 'zigbee_router_nightly', one, ctx), 'Der Router Lampe 1 am Gateway „Pi Funk“ ist jeden Tag ab etwa 22:30 bis etwa 06:10 nicht erreichbar. Hängt er an einem Wandschalter?');
    assert.equal(hub.coreBody('de', 'zigbee_router_nightly', two, ctx), 'Die Router Lampe 1, Lampe 2 am Gateway „Pi Funk“ sind jeden Tag ab etwa 22:30 bis etwa 06:10 nicht erreichbar. Hängen sie an einem Wandschalter?');
    assert.equal(hub.coreBody('en', 'zigbee_router_nightly', one, ctx), 'The router Lampe 1 on gateway “Pi Funk” is unreachable every day from about 22:30 until about 06:10. Is it on a wall switch?');
    assert.match(hub.coreBody('de', 'zigbee_router_flaky', { ...one, from: '03:00', to: '03:03', finding: 'router_flaky_daily' }, ctx), /^Der Router Lampe 1 .* gegen 03:00 kurze Aussetzer \(bis etwa 03:03\)/);
    assert.match(hub.coreBody('de', 'zigbee_router_flaky', { ...two, finding: 'router_weak_daily', room: 'Wohnzimmer' }, ctx), /^Die Router .* im Raum „Wohnzimmer“ aber schon/);
    assert.match(hub.coreBody('en', 'zigbee_router_flaky', { ...one, finding: 'router_weak_daily', room: 'Wohnzimmer' }, ctx), /^The router Lampe 1 .* in the room “Wohnzimmer” are not/);
    assert.equal(hub.coreBody('de', 'zigbee_device_gone', one, ctx), 'Lampe 1 am Gateway „Pi Funk“ hat sich nicht mehr gemeldet.');
    assert.equal(hub.coreBody('de', 'zigbee_deconz_restarted', { reason: 'rf_lost' }, ctx), 'deCONZ am Gateway „Pi Funk“ hatte die Verbindung zum Funkmodul verloren und wurde neu gestartet.');
    assert.equal(hub.coreBody('en', 'zigbee_deconz_restarted', { reason: 'exit' }, ctx), 'deCONZ on gateway “Pi Funk” started again.');
    assert.match(hub.coreBody('de', 'zigbee_undervoltage', { count: 4, now: true }, ctx), /^Das Gateway „Pi Funk“ meldet Unterspannung/);
    assert.equal(hub.coreBody('de', 'zigbee_channel_missing', { ...two, channel: 25 }, ctx), '2 Zigbee-Geräte am Gateway „Pi Funk“ sind dem Wechsel auf Kanal 25 nicht gefolgt: Lampe 1, Lampe 2.');
    assert.equal(hub.coreBody('de', 'zigbee_channel_skipped', { channel: 20, reason: 'alarm_armed' }, ctx), 'Der geplante Wechsel des Zigbee-Kanals auf 20 am Gateway „Pi Funk“ lief nicht (Hausalarm scharf). Bitte neu planen.');
    assert.match(hub.coreBody('en', 'zigbee_channel_skipped', { channel: 20, reason: 'some_code' }, ctx), /\(some_code\)/);
    // missing values: a dash, never {{to}}; special characters of a name stay as they are
    assert.doesNotMatch(hub.coreBody('de', 'zigbee_router_nightly', { names: ['$& $1 Lampe'], devices: [LAMP1] }, ctx), /\{\{|undefined/);
    assert.match(hub.coreBody('de', 'zigbee_router_nightly', { names: ['$& $1 Lampe'], devices: [LAMP1] }, ctx), /Router \$& \$1 Lampe .* ab etwa – bis etwa –/);
    // more than 6 names: cut with …
    const many = { names: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], devices: [] };
    assert.match(hub.coreBody('de', 'zigbee_device_gone', many, ctx), /^a, b, c, d, e, f, … am Gateway/);
    // facts: Gerät / Geräte, ab / bis
    const facts = (lang, type, d) => hub.coreFacts(lang, type, d, ctx).map((x) => `${x.label}=${x.value}`);
    assert.deepEqual(facts('de', 'zigbee_router_nightly', one), ['Gerät=Lampe 1', 'Gateway=Pi Funk', 'ab=22:30', 'bis=06:10']);
    assert.deepEqual(facts('de', 'zigbee_router_flaky', two), ['Geräte=Lampe 1, Lampe 2', 'Gateway=Pi Funk', 'ab=22:30', 'bis=06:10']);
    assert.deepEqual(facts('en', 'zigbee_device_gone', one), ['Device=Lampe 1', 'Gateway=Pi Funk']);
    assert.deepEqual(facts('en', 'zigbee_channel_missing', { ...two, channel: 25 }), ['Devices=Lampe 1, Lampe 2', 'Gateway=Pi Funk', 'Channel=25']);
    assert.ok(!facts('de', 'zigbee_device_gone', one).some((x) => x.startsWith('ab=')), 'from/until only for the daily ones');
  });

  it('a notice through the activity log: the notification carries the text in the server language with the values', () => {
    settingsSet('zigbee_diag_notice_' + gw.peer.id, 'null');
    const d = zd.cleanDiag(diagAnswer({ findings: [{ id: 'f', code: 'router_flaky_daily', severity: 'warn', devices: [LAMP1, LAMP2], params: { from: '03:00', to: '03:05', days: 6, minutes: 4 } }] }));
    zd.noticeFromDiag(g(), d);
    const n = db.prepare("SELECT * FROM notifications WHERE event_type = 'zigbee_router_flaky' ORDER BY id DESC LIMIT 1").get();
    assert.ok(n, 'a notification');
    assert.equal(n.topic, 'radio');
    assert.ok(['Router mit täglichen Aussetzern', 'Router drops out every day'].includes(n.title), n.title);
    assert.match(n.body, /Lampe 1, Lampe 2/);
    assert.match(n.body, /03:00/);
    assert.doesNotMatch(n.body, /\{\{/);
    assert.match(String(n.data || ''), /03:05/);
    assert.equal(n.collapse_key, 'zigbee-flaky:' + gw.peer.id);
  });
});

describe('host API gc.radio.events', () => {
  let hostApi, ctx, adminId;
  const PLUGIN = { id: 'gatecontrol-smarthome', manifest: { id: 'gatecontrol-smarthome', permissions: { radio: true } } };
  before(() => {
    hostApi = require('../src/services/plugins/hostApi');
    ctx = require('../src/services/plugins/personContext');
    adminId = db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get().id;
  });
  const call = (args, { uid = adminId, write = false } = {}) => {
    const run = () => hostApi.handle(PLUGIN, 'radio.events', { actorId: adminId, gatewayId: gw.peer.id, ...args }, {});
    return uid == null ? run() : ctx.run(PLUGIN.id, uid, write, run);
  };
  const codeOf = (p) => p.then(() => null, (e) => ({ code: e.code, reason: e.reason || null }));

  it('an administrator in a request (a read is enough); fetched from the gateway on this call only; cut', async () => {
    answers['/api/radio/zigbee/events'] = { status: 200, body: { events: [
      { t: '2026-12-17T18:40:05.000Z', kind: 'trigger', ieee: SWITCH, value: { button: 1002 } },
      { t: '2026-12-17T18:40:05.100Z', kind: 'rule', rule: '7', value: 'fired' },
      { t: 'never', kind: 'state' },
    ] } };
    const r = await call({ since: '2026-12-17T18:00:00Z', ieee: SWITCH, limit: 100 });
    assert.deepEqual(calls.at(-1), { peerId: gw.peer.id, p: '/api/radio/zigbee/events', body: { since: '2026-12-17T18:00:00.000Z', ieee: SWITCH, limit: 100 } });
    assert.equal(r.events.length, 2);
    assert.deepEqual(r.gateway, { id: gw.peer.id, name: 'Pi Funk', online: true });
    assert.deepEqual((await call({})).events.length, 2);
    assert.deepEqual(calls.at(-1).body, { limit: 500 }, 'default limit');
    await call({ ieee: [SWITCH, '0x001788010a0b0c05', SWITCH], limit: 2000 });
    assert.deepEqual(calls.at(-1).body, { ieee: [SWITCH, KITCHEN], limit: 2000 }, 'the devices of a chain');
  });

  it('refused: nobody in flight, wrong arguments, older gateway, no permission', async () => {
    assert.deepEqual(await codeOf(call({}, { uid: null })), { code: 'ERR_FORBIDDEN', reason: null });
    assert.equal((await codeOf(call({ limit: 2001 }))).code, 'ERR_INVALID');
    assert.equal((await codeOf(call({ ieee: Array(33).fill(SWITCH) }))).code, 'ERR_INVALID');
    assert.equal((await codeOf(call({ ieee: 'nope' }))).code, 'ERR_INVALID');
    assert.deepEqual(await codeOf(call({ gatewayId: old.peer.id })), { code: 'ERR_RADIO_NOT_RUNNING', reason: 'gateway_unsupported' });
    const none = { id: 'x-demo', manifest: { id: 'x-demo', permissions: {} } };
    assert.equal((await codeOf(ctx.run(none.id, adminId, false, () => hostApi.handle(none, 'radio.events', { actorId: adminId, gatewayId: gw.peer.id }, {})))).code, 'ERR_RADIO_DENIED');
    calls = [];
    answers['/api/radio/zigbee/events'] = null;
    assert.equal((await codeOf(call({}))).code, 'ERR_GATEWAY_UNREACHABLE');
  });

  it('the plugin side knows the function (bootstrap)', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/services/plugins/child/bootstrap.js'), 'utf8');
    assert.match(src, /events: \(gatewayId, o\) => hostCall\('radio\.events'/);
  });
});

describe('pure rules of the tab (gateway-radio-diag-kit.js)', () => {
  const K = require('../public/js/gateway-radio-diag-kit');

  it('channels: Wi-Fi 3 covers Zigbee 15, Wi-Fi 1/6/11 leave 15, 20, 25 free; bars of 11–26', () => {
    assert.equal(K.overlaps(15, { ch: 3, width: 20 }), true);
    for (const w of [1, 6, 11]) for (const z of [15, 20, 25]) assert.equal(K.overlaps(z, { ch: w, width: 20 }), false, w + '/' + z);
    assert.equal(K.overlaps(11, { ch: 1, width: 20 }), true);
    assert.equal(K.overlaps(20, { ch: 6, width: 40 }), true, '40 MHz is wider');
    const bars = K.channelBars(zd.cleanDiag(diagAnswer()), null);
    assert.equal(bars.length, 16);
    const b15 = bars.find((b) => b.ch === 15);
    assert.deepEqual([b15.current, b15.wifi, b15.allowed], [true, -45, true]);
    assert.deepEqual([bars.find((b) => b.ch === 25).best, bars.find((b) => b.ch === 16).allowed], [true, false]);
  });

  it('findings: known texts with every param filled, unknown codes generic; actions per code', () => {
    const f = K.finding({ code: 'router_nightly', severity: 'bad', devices: [LAMP1], params: { from: '22:30' } });
    assert.deepEqual([f.keys.title, f.params.days, f.params.from, f.tone, f.actions], ['gwr.diag.f.router_nightly.title', '–', '22:30', 'red', ['device']]);
    const u = K.finding({ code: 'future_code', severity: 'warn' });
    assert.deepEqual([u.known, u.keys.title, u.params.code, u.actions], [false, 'gwr.diag.f.other.title', 'future_code', []]);
    assert.deepEqual(K.finding({ code: 'server_chain', severity: 'warn', params: { chain: 'x' } }).actions, [], 'no path: no link');
    assert.deepEqual(K.finding({ code: 'server_chain', severity: 'warn', path: '#c/1' }).actions, ['chain']);
    assert.deepEqual(K.finding({ code: 'server_chain', severity: 'warn', path: '/rules?focus=chain:12' }).actions, ['chain']);
    for (const bad of ['', '//example.invalid/', 'https://example.invalid/', 'javascript:alert(1)', '/rules/../x', '/rules?focus=chain:1&x=2']) {
      const f = K.finding({ code: 'server_chain', severity: 'warn', path: bad });
      assert.deepEqual([f.actions, f.path], [[], null], 'no link: ' + bad);
    }
    assert.deepEqual(K.finding({ code: 'wifi_overlap', severity: 'warn' }).actions, ['channel']);
  });

  it('head, rooms, list, history, job, map', () => {
    const d = zd.cleanDiag(diagAnswer());
    d.devices.forEach((x) => { x.room = x.mac === KITCHEN || x.mac === SWITCH ? 'Küche' : (x.kind === 'coordinator' ? null : 'Wintergarten'); });
    const c = K.counts(d);
    assert.deepEqual([c.total, c.reachable, c.flaps, c.restarts, c.room], [5, 3, 8, 2, 'Wintergarten']);
    const rooms = K.roomsOf(d);
    assert.deepEqual(rooms.map((r) => [r.room, r.router]), [['Küche', true], ['Wintergarten', true]]);
    assert.deepEqual(K.sortDevices(d.devices).map((x) => x.state), ['bad', 'bad', 'bad', 'warn', 'ok']);
    assert.deepEqual(K.filterDevices(K.sortDevices(d.devices), { kind: 'router', room: 'Küche' }).map((x) => x.mac), [KITCHEN]);
    const h = K.historyDays('1'.repeat(160) + '00000000');
    assert.equal(h.length, 7);
    assert.deepEqual(h[6].slice(16), Array(8).fill('down'));
    assert.deepEqual(K.historyDays('10'), [...Array(6).fill(Array(24).fill('none')), [...Array(22).fill('none'), 'up', 'down']]);
    assert.deepEqual(K.jobSteps({ state: 'running', step: 'switch' }).map((s) => s.state), ['done', 'done', 'run', 'wait']);
    assert.deepEqual(K.jobSteps({ state: 'failed', step: 'announce' }).map((s) => s.state), ['done', 'fail', 'wait', 'wait']);
    assert.deepEqual(['scheduled', 'running', 'checking', 'done', 'failed'].map((s) => K.jobView({ state: s })), ['scheduled', 'progress', 'check', 'check', 'failed']);
    assert.equal(K.jobView(null), 'plan');
    const L = K.netmapLayout({ nodes: [{ ieee: COORD, kind: 'coordinator' }, { ieee: LAMP1, kind: 'router' }, { ieee: MOTION, kind: 'end' }],
      links: [{ source: LAMP1, target: COORD, lqi: 196 }, { source: MOTION, target: LAMP1, lqi: 40 }, { source: MOTION, target: COORD, lqi: 10 }] });
    assert.deepEqual(L.links.map((l) => [l.tone, l.dashed]), [['good', false], ['weak', true]], 'an end device only to its parent');
    L.nodes.forEach((n) => assert.ok(n.x >= 0 && n.x <= 600 && n.y >= 0 && n.y <= 400));
  });
});

describe('texts DE/EN and the page', () => {
  const de = JSON.parse(fs.readFileSync(path.join(__dirname, '../src/i18n/de.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '../src/i18n/en.json'), 'utf8'));
  const K = require('../public/js/gateway-radio-diag-kit');

  it('every key the tab uses exists in both languages (also the families built at run time)', () => {
    const src = fs.readFileSync(path.join(__dirname, '../public/js/gateway-radio-diag.js'), 'utf8');
    // literal keys; a prefix joined at run time ('…step' + n) is covered by its family below
    const keys = new Set((src.match(/'gwr\.diag\.[a-z0-9_.]+[a-z0-9_]'(?! \+)/g) || []).map((s) => s.slice(1, -1)));
    for (const code of K.CODES) for (const part of ['title', 'text', 'advice']) keys.add(`gwr.diag.f.${code}.${part}`);
    ['title', 'text'].forEach((p) => keys.add('gwr.diag.f.other.' + p));
    ['good', 'fair', 'poor', 'none'].forEach((g) => keys.add('gwr.diag.grade.' + g));
    ['bad', 'warn', 'info'].forEach((s) => keys.add('gwr.diag.sev.' + s));
    ['ok', 'warn', 'bad'].forEach((s) => keys.add('gwr.diag.state.' + s));
    ['router', 'end', 'coordinator'].forEach((s) => keys.add('gwr.diag.kind.' + s));
    ['good', 'fair', 'weak'].forEach((s) => { keys.add('gwr.diag.lqi.' + s); keys.add('gwr.diag.lqiw.' + s); });
    ['device', 'kind', 'signal', 'seen', 'battery', 'via', 'state'].forEach((s) => keys.add('gwr.diag.col.' + s));
    ['exit', 'rf_lost', 'auto_reconnect'].forEach((s) => keys.add('gwr.diag.host.reason.' + s));
    ['off', 'passive', 'active'].forEach((s) => keys.add('gwr.diag.host.bt.' + s));
    ['alarm_armed', 'firmware_update', 'not_running'].forEach((s) => keys.add('gwr.diag.chg.lock.' + s));
    K.STEPS.forEach((s) => keys.add('gwr.diag.chg.step.' + s));
    ['1', '2', '3'].forEach((n) => keys.add('gwr.diag.repair.step' + n));
    const missing = [...keys].filter((k) => !(k in de) || !(k in en));
    assert.deepEqual(missing, []);
    // the same placeholders in both languages
    for (const k of Object.keys(de).filter((x) => x.startsWith('gwr.diag.'))) {
      const ph = (s) => (s.match(/\{\{\w+\}\}/g) || []).sort().join(',');
      assert.equal(ph(de[k]), ph(en[k]), k);
    }
    for (const k of ['notify.group.radio', 'st.egroup.radio', 'push.topic.radio', 'st.event.zigbee_device', 'st.event.zigbee_service', 'st.event.zigbee_channel',
      'push.type.zigbee_device_gone', 'push.type.zigbee_channel_skipped', 'push.fact.zigbee_devices']) assert.ok(de[k] && en[k], k);
  });

  it('the page loads the scripts; the tab puts the section below the cards; no innerHTML', () => {
    const tpl = fs.readFileSync(path.join(__dirname, '../templates/aurora/pages/gateways.njk'), 'utf8');
    assert.ok(tpl.indexOf('/js/gateway-radio-diag-kit.js') < tpl.indexOf('/js/gateway-radio-diag.js'));
    assert.ok(tpl.indexOf('/js/gateway-radio-diag.js') < tpl.indexOf('/js/gateway-radio.js'));
    const radio = fs.readFileSync(path.join(__dirname, '../public/js/gateway-radio.js'), 'utf8');
    assert.match(radio, /GCGatewayRadioDiag\.section\(cur\.g, d\)/);
    for (const f of ['gateway-radio-diag.js', 'gateway-radio-diag-kit.js']) {
      assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '../public/js/' + f), 'utf8'), /innerHTML|insertAdjacentHTML|\.style\s*=|setAttribute\('style'/);
    }
  });

  it('the handbook names the chapter in both languages', () => {
    assert.match(fs.readFileSync(path.join(__dirname, '../docs/handbuch/05-funktionen.md'), 'utf8'), /^### Zigbee-Diagnose$/m);
    assert.match(fs.readFileSync(path.join(__dirname, '../docs/guide/05-features.md'), 'utf8'), /^### Zigbee diagnosis$/m);
    assert.deepEqual(require('../public/js/handbook').TOPICS['feat.radio_diag'], { de: '05-funktionen.md#zigbee-diagnose', en: '05-features.md#zigbee-diagnosis' });
  });
});
