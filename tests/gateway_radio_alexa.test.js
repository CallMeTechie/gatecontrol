'use strict';

// Funk: „Für Amazon Alexa freigeben“ (services/homeRadio.js, services/gatewayFeatures.js, routes/api/gatewayRadio.js,
// services/gatewayWizard.js; the gateway's docs/radio.md, capability radio-alexa — Raspberry Pi image only).
// deCONZ/Phoscon runs on port 80 there; the gateway reports the port (telemetry zigbee.webPort) and everything on the
// server follows it: the switch (only with the capability, not with zigbee2mqtt), the config pull, the routes of the
// gateway to its own deCONZ (8090 → 80 and back, only the moved ones), the assistant and „Alexa koppeln“ (unlock).
// The gateway is a stub (gateways.mgmtCall).

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let agent, csrf, db, gw, docker, gateways, hr, features, routes;

const admin = (method, p, g = gw) => agent[method]('/api/v1/gateways/' + g.peer.id + p).set('X-CSRF-Token', csrf);

const CAPS = ['netwatch', 'inetq', 'presence', 'ups', 'dns', 'cache', 'print', 'radio', 'radio-stacks', 'radio-stick-assign', 'radio-touchlink', 'radio-firmware'];
const ALEXA_CAPS = [...CAPS, 'radio-alexa'];

function radioTel({ webPort, alexa } = {}) {
  return {
    enabled: true,
    stack: 'deconz',
    sticks: [{ kind: 'zigbee', model: 'RaspBee II', bus: 'uart', tty: 'ttyAMA0', deconz: true, use: 'deconz' }],
    zigbee: { stack: 'deconz', mode: 'auto', want: true, service: 'managed', state: 'running', model: 'RaspBee II', device: 'ttyAMA0', channel: 15, devices: 9, recent: [], error: null,
      ...(webPort ? { webPort } : {}), ...(alexa ? { alexa } : {}) },
    ble: { enabled: false, state: 'off' },
    thread: { sticks: 0, models: [], otbr: false },
  };
}
function setTel(g, { caps = ALEXA_CAPS, radio = radioTel() } = {}) {
  const t = { gateway_version: '1.65.0', capabilities: caps, hardware: { model: 'Raspberry Pi 4 Model B', platform: 'rpi-image' }, features: radio ? { radio } : {} };
  db.prepare('UPDATE gateway_meta SET last_health = ?, alive = 1, last_seen_at = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: t }), Date.now(), g.peer.id);
}

let calls = [];
let answers = {};

before(async () => {
  ({ agent } = await setup());
  csrf = getCsrf();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10, http_routes: -1, gateway_http_targets: -1 });
  gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async () => {};
  gateways.mgmtCall = async (peerId, p, body) => {
    calls.push({ peerId, p, body });
    const a = answers[p];
    return typeof a === 'function' ? a(body) : (a === undefined ? null : a);
  };
  gw = await gateways.createGateway({ name: 'Pi Alexa' });
  docker = await gateways.createGateway({ name: 'NAS Docker' });
  db = require('../src/db/connection').getDb();
  hr = require('../src/services/homeRadio');
  features = require('../src/services/gatewayFeatures');
  routes = require('../src/services/routes');
  db.prepare('UPDATE gateway_meta SET lan_ip = ? WHERE peer_id = ?').run('192.168.10.20', gw.peer.id);
  setTel(gw);
  setTel(docker, { caps: CAPS });
});

after(() => teardown());

beforeEach(() => { calls = []; answers = {}; });

describe('the switch „Für Amazon Alexa freigeben“', () => {
  it('only with the capability radio-alexa (Docker/LXC: 409 gateway_unsupported, nothing stored)', async () => {
    const r = await admin('put', '/features', docker).send({ radio: { alexa: true } }).expect(409);
    assert.equal(r.body.code, 'gateway_unsupported');
    assert.equal(features.get(docker.peer.id).radio.alexa, false);
    assert.equal((await admin('get', '/radio', docker).expect(200)).body.radio.alexaSupported, false);
  });

  it('not with zigbee2mqtt; off always works', async () => {
    await admin('put', '/features').send({ radio: { stack: 'zigbee2mqtt' } }).expect(200);
    const r = await admin('put', '/features').send({ radio: { alexa: true } }).expect(400);
    assert.equal(r.body.code, 'invalid');
    await admin('put', '/features').send({ radio: { stack: 'deconz' } }).expect(200);
    await admin('put', '/features').send({ radio: { alexa: 'yes' } }).expect(400);
  });

  it('on: stored, in the config pull as features.radio.alexa (only with deCONZ); off: gone from the pull', async () => {
    assert.equal('alexa' in hr.configPayload(gw.peer.id), false, 'older hashes stay without it');
    await admin('put', '/features').send({ radio: { alexa: true } }).expect(200);
    assert.equal(features.get(gw.peer.id).radio.alexa, true);
    assert.equal(hr.configPayload(gw.peer.id).alexa, true);
    const v = (await admin('get', '/radio').expect(200)).body.radio;
    assert.equal(v.alexaSupported, true);
    assert.equal(v.settings.alexa, true);
    assert.equal(v.deconzPort, 8090, 'the gateway has not moved yet');
    await admin('put', '/features').send({ radio: { alexa: false } }).expect(200);
    assert.equal('alexa' in hr.configPayload(gw.peer.id), false);
  });
});

describe('telemetry: the port and the state come from the gateway', () => {
  it('webPort 80 | 8090 (anything else: 8090), alexa cleaned', () => {
    const t = hr.telemetryRadio({ features: { radio: radioTel({ webPort: 80, alexa: { enabled: true, available: true, reason: null, state: 'active', extra: 'x' } }) } });
    assert.equal(t.zigbee.webPort, 80);
    assert.deepEqual(t.zigbee.alexa, { enabled: true, available: true, reason: null, state: 'active' });
    const bad = hr.telemetryRadio({ features: { radio: radioTel({ webPort: 22, alexa: { state: 'weird', reason: 'evil' } }) } });
    assert.equal(bad.zigbee.webPort, 8090);
    assert.deepEqual(bad.zigbee.alexa, { enabled: false, available: false, reason: null, state: 'off' });
    const old = hr.telemetryRadio({ features: { radio: radioTel() } });
    assert.equal(old.zigbee.webPort, 8090);
    assert.equal(old.zigbee.alexa, null);
  });
});

describe('routes to the own deCONZ follow the port the gateway reports', () => {
  let main, lan, foreign, other;
  before(async () => {
    const mk = (domain, host, port, peer = gw.peer.id) => routes.create({ domain, route_type: 'http', target_kind: 'gateway', target_peer_id: peer, target_lan_host: host, target_lan_port: port, target_port: port, external_enabled: false });
    main = (await mk('phoscon-pi.gc.internal', '127.0.0.1', 8090)).id;
    lan = (await mk('phoscon-lan.gc.internal', '192.168.10.20', 8090)).id;
    foreign = (await mk('nas.gc.internal', '192.168.10.30', 8090)).id;     // another device in the LAN: never moved
    other = (await mk('page.gc.internal', '127.0.0.1', 80)).id;             // someone's route to port 80: never moved back
  });
  const port = (id) => db.prepare('SELECT target_lan_port, target_port FROM routes WHERE id = ?').get(id);

  it('heartbeat with webPort 80: loopback and own LAN address move to 80 (logged), the rest stays', async () => {
    setTel(gw, { radio: radioTel({ webPort: 80, alexa: { enabled: true, available: true, reason: null, state: 'active' } }) });
    hr.onHeartbeat(gw.peer.id, { telemetry: { features: { radio: { zigbee: { webPort: 80 } } } } });
    for (let i = 0; i < 50 && port(main).target_lan_port !== 80; i++) await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 50 && port(lan).target_lan_port !== 80; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(port(main), { target_lan_port: 80, target_port: 80 });
    assert.deepEqual(port(lan), { target_lan_port: 80, target_port: 80 });
    assert.equal(port(foreign).target_lan_port, 8090);
    const act = db.prepare("SELECT * FROM activity_log WHERE event_type = 'gateway_deconz_routes_moved' ORDER BY id DESC LIMIT 1").get();
    assert.ok(act, 'logged');
    assert.deepEqual(JSON.parse(act.details).routes, [main, lan]);
    assert.equal(hr.deconzPort(gw.peer.id), 80);
    assert.deepEqual(await hr.syncDeconzRoutes(gw.peer.id, 80), [], 'nothing left to move');
  });

  it('the assistant finds the route on port 80 and names the port for the home network', () => {
    const st = require('../src/services/gatewayWizard').setupStatus(gw.peer.id);
    assert.equal(st.deconz_port, 80);
    assert.equal(st.deconz.route_id, main);
  });

  it('back to 8090: only the routes moved here, never a route that pointed at port 80 before', async () => {
    setTel(gw, { radio: radioTel({ webPort: 8090 }) });
    const done = await hr.syncDeconzRoutes(gw.peer.id, 8090);
    assert.deepEqual(done.sort(), [main, lan].sort());
    assert.equal(port(main).target_lan_port, 8090);
    assert.equal(port(lan).target_lan_port, 8090);
    assert.equal(port(other).target_lan_port, 80);
    assert.deepEqual(await hr.syncDeconzRoutes(gw.peer.id, 8090), [], 'the list is empty again');
    assert.equal(hr.deconzPort(gw.peer.id), 8090);
    assert.equal(require('../src/services/gatewayWizard').setupStatus(gw.peer.id).deconz_port, 8090);
  });
});

describe('„Alexa koppeln“: deCONZ 60 s open for new apps', () => {
  it('POST /radio/zigbee/unlock → the gateway, 200; logged; not_running → 409', async () => {
    answers['/api/radio/zigbee/unlock'] = { status: 202, body: {} };
    const r = await admin('post', '/radio/zigbee/unlock').send({}).expect(200);
    assert.equal(r.body.accepted, true);
    assert.deepEqual(calls.map((c) => c.p), ['/api/radio/zigbee/unlock']);
    assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE event_type = 'gateway_zigbee_unlocked'").get());
    answers['/api/radio/zigbee/unlock'] = { status: 409, body: { error: 'not_running' } };
    assert.equal((await admin('post', '/radio/zigbee/unlock').send({}).expect(409)).body.code, 'not_running');
    await agent.post('/api/v1/gateways/' + gw.peer.id + '/radio/zigbee/unlock').send({}).expect(403);
  });
});

describe('gateway-radio-kit: alexaState', () => {
  const K = require('../public/js/gateway-radio-kit');
  const de = require('../src/i18n/de.json');
  const en = require('../src/i18n/en.json');
  const d = (over = {}, settings = {}, alexa = null, deconzPort = 8090) => ({ supported: true, alexaSupported: true, deconzPort, settings: { stack: 'deconz', alexa: false, ...settings },
    radio: { zigbee: { state: 'running', alexa } }, ...over });

  it('hidden without the capability; greyed with zigbee2mqtt; off without a note', () => {
    assert.equal(K.alexaState(d({ alexaSupported: false })), null);
    assert.equal(K.alexaState(null), null);
    assert.deepEqual(K.alexaState(d({}, { stack: 'zigbee2mqtt', alexa: true })), { on: false, disabled: true, note: 'gwr.alexa.z2m', tone: 'info', pair: false, port: 8090 });
    assert.deepEqual(K.alexaState(d()), { on: false, disabled: false, note: null, tone: 'info', pair: false, port: 8090 });
  });

  it('on: switching → active with „Alexa koppeln“; why not (service_outdated warns)', () => {
    assert.equal(K.alexaState(d({}, { alexa: true }, { state: 'switching' })).note, 'gwr.alexa.switching');
    const act = K.alexaState(d({}, { alexa: true }, { state: 'active' }, 80));
    assert.deepEqual({ note: act.note, pair: act.pair, port: act.port, on: act.on }, { note: 'gwr.alexa.active', pair: true, port: 80, on: true });
    const old = K.alexaState(d({}, { alexa: true }, { state: 'unavailable', reason: 'service_outdated' }));
    assert.deepEqual({ note: old.note, tone: old.tone, pair: old.pair }, { note: 'gwr.alexa.reason.service_outdated', tone: 'warn', pair: false });
    assert.equal(K.alexaState(d({}, { alexa: true }, { state: 'unavailable', reason: 'weird' })).note, 'gwr.alexa.reason.not_running');
  });

  it('every text in German and English', () => {
    for (const r of K.ALEXA_REASONS) assert.ok(de['gwr.alexa.reason.' + r] && en['gwr.alexa.reason.' + r], r);
    const kd = Object.keys(de).filter((k) => /^gwr\.alexa\./.test(k)).sort();
    assert.deepEqual(kd, Object.keys(en).filter((k) => /^gwr\.alexa\./.test(k)).sort());
    for (const k of ['title', 'text', 'on_done', 'off_done', 'z2m', 'switching', 'active', 'pair', 'pair_done', 'steps']) assert.ok(de['gwr.alexa.' + k] && en['gwr.alexa.' + k], k);
    assert.match(de['gwr.zb.key_needed'], /\{\{port\}\}/);
    assert.match(en['gwr.zb.key_needed'], /\{\{port\}\}/);
  });
});
