'use strict';

// The administrator's actions of Gateway › Funk for a plugin page (gc.radio.gateways / pair / pairState /
// touchlink* / connectSmarthome, since 1.354.0 — "Gateway ersetzen" in the Smart Home plugin): only for an
// administrator whose request to the plugin is in flight (a changing one for the actions), logged like the tab,
// Touchlink only with the gateway's capability radio-touchlink, "Im Smart Home einbinden" only for the Smart Home
// plugin — and the functions exist in a real plugin process.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { radioPackage } = require('./helpers/plugins');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let agent, csrf, db, gw, gwZ, hostApi, ctx, adminId, userId;
const mgmt = [];
const answers = {};

const PLUGIN = { id: 'radio-demo', manifest: { id: 'radio-demo', permissions: { radio: true } } };
const SMARTHOME = { id: 'gatecontrol-smarthome', manifest: { id: 'gatecontrol-smarthome', permissions: { radio: true } } };

function setTel(g, { caps = ['radio', 'radio-stacks'], radio = {} } = {}) {
  const t = { gateway_version: '1.62.0', capabilities: caps, hardware: { model: 'Raspberry Pi 4' }, features: { radio: { zigbee: { state: 'running', permitUntil: null, recent: [] }, ...radio } } };
  db.prepare('UPDATE gateway_meta SET last_health = ?, alive = 0, last_seen_at = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: t }), Date.now(), g.peer.id);
}

/** A host call of `plugin` while `uid` has a request to it (or to plugin `to`) in flight (`write`: a changing one; uid null: none). */
function call(plugin, api, args, { uid = adminId, write = true, to = plugin.id } = {}) {
  const run = () => hostApi.handle(plugin, api, { actorId: adminId, ...args }, {});
  return uid == null ? run() : ctx.run(to, uid, write, run);
}
const codeOf = (p) => p.then(() => null, (e) => ({ code: e.code, reason: e.reason || null }));
const lastActivity = (type) => db.prepare('SELECT * FROM activity_log WHERE event_type = ? ORDER BY id DESC LIMIT 1').get(type);

before(async () => {
  ({ agent } = await setup());
  csrf = getCsrf();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10, http_routes: -1, gateway_http_targets: -1 });
  db = require('../src/db/connection').getDb();
  const gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async () => {};
  gateways.mgmtCall = async (peerId, p, body) => {
    mgmt.push({ peerId, path: p, body });
    if (answers[p]) return answers[p];
    return { status: 202, body: { accepted: true } };
  };
  gw = await gateways.createGateway({ name: 'Pi Keller' });
  gwZ = await gateways.createGateway({ name: 'DS918 Gateway' });
  setTel(gw);
  setTel(gwZ, { caps: ['radio', 'radio-stacks', 'radio-touchlink'] });
  await agent.put('/api/v1/gateways/' + gwZ.peer.id + '/features').set('X-CSRF-Token', csrf).send({ radio: { stack: 'zigbee2mqtt' } }).expect(200);
  hostApi = require('../src/services/plugins/hostApi');
  ctx = require('../src/services/plugins/personContext');
  adminId = db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get().id;
  userId = Number(db.prepare("INSERT INTO users (username, password_hash, role, enabled) VALUES ('kind', 'x', 'user', 1)").run().lastInsertRowid);
});
after(async () => { await require('../src/services/plugins').stop(); teardown(); });

describe('who may', () => {
  it('only an administrator with a request to this plugin in flight; the actions need a changing one', async () => {
    assert.deepEqual(await codeOf(call(PLUGIN, 'radio.gateways', {}, { uid: null })), { code: 'ERR_FORBIDDEN', reason: null }, 'no request in flight');
    assert.deepEqual(await codeOf(call(PLUGIN, 'radio.gateways', { actorId: userId }, { uid: userId })), { code: 'ERR_FORBIDDEN', reason: null }, 'not an administrator');
    assert.deepEqual(await codeOf(call(PLUGIN, 'radio.gateways', { actorId: 'x' })), { code: 'ERR_INVALID', reason: null });
    assert.deepEqual(await codeOf(call(SMARTHOME, 'radio.gateways', {}, { to: PLUGIN.id })), { code: 'ERR_FORBIDDEN', reason: null }, 'the request is to another plugin');
    // reads in a GET, actions not
    assert.ok(Array.isArray((await call(PLUGIN, 'radio.gateways', {}, { write: false })).gateways));
    assert.deepEqual(await codeOf(call(PLUGIN, 'radio.pair', { gatewayId: gw.peer.id }, { write: false })), { code: 'ERR_FORBIDDEN', reason: null });
    assert.deepEqual(await codeOf(call(PLUGIN, 'radio.touchlinkScan', { gatewayId: gwZ.peer.id }, { write: false })), { code: 'ERR_FORBIDDEN', reason: null });
    // without the permission
    const none = { id: 'radio-demo', manifest: { id: 'radio-demo', permissions: {} } };
    assert.deepEqual(await codeOf(call(none, 'radio.gateways', {})), { code: 'ERR_RADIO_DENIED', reason: null });
  });
});

describe('gateways, pairing', () => {
  it('gateways: stack and Touchlink per gateway; the Smart Home part only for the Smart Home plugin', async () => {
    const list = (await call(PLUGIN, 'radio.gateways', {})).gateways;
    const pi = list.find((g) => g.id === gw.peer.id);
    const ds = list.find((g) => g.id === gwZ.peer.id);
    assert.deepEqual([pi.name, pi.stack, pi.touchlink, pi.online, 'smarthome' in pi], ['Pi Keller', 'deconz', false, false, false]);
    assert.deepEqual([ds.stack, ds.touchlink], ['zigbee2mqtt', true]);
    const own = (await call(SMARTHOME, 'radio.gateways', {})).gateways.find((g) => g.id === gw.peer.id);
    assert.deepEqual(own.smarthome, { offer: false, index: null }, 'plugin not installed: nothing to offer');
  });

  it('pair: to the gateway (180 s by default), logged with the administrator; seconds checked; unknown gateway', async () => {
    mgmt.length = 0;
    const r = await call(PLUGIN, 'radio.pair', { gatewayId: gwZ.peer.id });
    assert.equal(r.accepted, true);
    assert.equal(r.seconds, 180);
    assert.ok(Math.abs(Date.parse(r.permitUntil) - Date.now() - 180000) < 5000);
    assert.deepEqual(mgmt.at(-1), { peerId: gwZ.peer.id, path: '/api/radio/zigbee/pair', body: { seconds: 180 } });
    const a = lastActivity('gateway_zigbee_pairing');
    assert.equal(JSON.parse(a.details).plugin, 'radio-demo');
    assert.equal(JSON.parse(a.details).user, 'admin');
    assert.equal((await call(PLUGIN, 'radio.pair', { gatewayId: gw.peer.id, seconds: 120 })).seconds, 120);
    assert.deepEqual(await codeOf(call(PLUGIN, 'radio.pair', { gatewayId: gw.peer.id, seconds: 20 })), { code: 'ERR_INVALID', reason: null });
    assert.deepEqual(await codeOf(call(PLUGIN, 'radio.pair', { gatewayId: 99999 })), { code: 'ERR_NOT_FOUND', reason: null });
    answers['/api/radio/zigbee/pair'] = { status: 409, body: { error: 'not_running' } };
    assert.deepEqual(await codeOf(call(PLUGIN, 'radio.pair', { gatewayId: gw.peer.id })), { code: 'ERR_RADIO_NOT_RUNNING', reason: 'not_running' });
    delete answers['/api/radio/zigbee/pair'];
  });

  it('pairState: the remaining time and the devices that joined last, of the stack that runs (heartbeat while offline)', async () => {
    const until = new Date(Date.now() + 90000).toISOString();
    setTel(gwZ, { caps: ['radio', 'radio-stacks', 'radio-touchlink'], radio: { zigbee2mqtt: { state: 'running', permitUntil: until,
      recent: [{ mac: '00:17:88:01:0b:2c:3d:4e', type: 'light', name: 'Hue Decke', model: '9290012573A', manufacturer: 'Philips', at: new Date().toISOString() }, { mac: 'evil' }] } } });
    const s = await call(PLUGIN, 'radio.pairState', { gatewayId: gwZ.peer.id }, { write: false });
    assert.deepEqual([s.stack, s.live, s.permitUntil], ['zigbee2mqtt', false, until]);
    assert.deepEqual(s.recent.map((d) => [d.ieee, d.name, d.type]), [['00:17:88:01:0b:2c:3d:4e', 'Hue Decke', 'light']]);
    // over: no time left
    setTel(gw, { radio: { zigbee: { state: 'running', permitUntil: new Date(Date.now() - 1000).toISOString(), recent: [] } } });
    assert.equal((await call(PLUGIN, 'radio.pairState', { gatewayId: gw.peer.id }, { write: false })).permitUntil, null);
  });
});

describe('Touchlink', () => {
  it('only with radio-touchlink; scan, result (own lamps left out), identify, reset (logged)', async () => {
    assert.deepEqual(await codeOf(call(PLUGIN, 'radio.touchlinkScan', { gatewayId: gw.peer.id })), { code: 'ERR_RADIO_NOT_RUNNING', reason: 'gateway_unsupported' });
    mgmt.length = 0;
    assert.deepEqual(await call(PLUGIN, 'radio.touchlinkScan', { gatewayId: gwZ.peer.id }), { accepted: true });
    assert.equal(mgmt.at(-1).path, '/api/radio/zigbee/touchlink/scan');
    answers['/api/radio/zigbee/touchlink/result'] = { status: 200, body: { touchlink: { state: 'idle', scannedAt: new Date().toISOString(), results: [
      { ieee: '00:17:88:01:0b:2c:3d:4e', signal: 'strong', rssi: -40, channel: 11, factoryNew: false, manufacturer: 'Philips', model: 'LCT015', own: false },
      { ieee: '00:17:88:01:0b:2c:3d:4f', signal: 'weak', own: true }] } } };
    const r = await call(PLUGIN, 'radio.touchlinkResult', { gatewayId: gwZ.peer.id }, { write: false });
    assert.deepEqual([r.state, r.results.length, r.results[0].ieee, r.own], ['idle', 1, '00:17:88:01:0b:2c:3d:4e', 1]);
    assert.deepEqual(await call(PLUGIN, 'radio.touchlinkIdentify', { gatewayId: gwZ.peer.id, ieee: '00:17:88:01:0b:2c:3d:4e' }), { accepted: true });
    assert.deepEqual(mgmt.at(-1), { peerId: gwZ.peer.id, path: '/api/radio/zigbee/touchlink/identify', body: { ieee: '00:17:88:01:0b:2c:3d:4e' } });
    assert.deepEqual(await call(PLUGIN, 'radio.touchlinkReset', { gatewayId: gwZ.peer.id, ieee: '00:17:88:01:0b:2c:3d:4e', name: 'Decke\u0007' }), { accepted: true });
    const a = lastActivity('gateway_zigbee_touchlink_reset');
    assert.deepEqual([JSON.parse(a.details).ieee, JSON.parse(a.details).lamp, JSON.parse(a.details).user], ['00:17:88:01:0b:2c:3d:4e', 'Decke', 'admin']);
    assert.deepEqual(await codeOf(call(PLUGIN, 'radio.touchlinkReset', { gatewayId: gwZ.peer.id, ieee: 'lampe' })), { code: 'ERR_INVALID', reason: 'invalid' });
  });
});

describe('"Im Smart Home einbinden" from the plugin', () => {
  const runtime = require('../src/services/plugins/runtime');
  const realCall = runtime.call;
  const calls = [];
  before(() => {
    runtime.call = async (pid, method, payload) => {
      if (method !== 'connectFromGateway') return realCall(pid, method, payload);
      calls.push({ pid, payload });
      return { supported: true, ok: true, gateway: { id: 4, name: 'Pi Keller', created: true }, counts: { lights: 2 } };
    };
  });
  after(() => { runtime.call = realCall; });

  it('only the Smart Home plugin; plugin missing → ERR_SMARTHOME_LINK plugin_missing', async () => {
    assert.deepEqual(await codeOf(call(PLUGIN, 'radio.connectSmarthome', { gatewayId: gw.peer.id })), { code: 'ERR_FORBIDDEN', reason: null });
    assert.deepEqual(await codeOf(call(SMARTHOME, 'radio.connectSmarthome', { gatewayId: gw.peer.id })), { code: 'ERR_SMARTHOME_LINK', reason: 'plugin_missing' });
    assert.deepEqual(await codeOf(call(SMARTHOME, 'radio.connectSmarthome', { gatewayId: gw.peer.id }, { write: false })), { code: 'ERR_FORBIDDEN', reason: null });
  });

  it('route, access target, deCONZ unlocked, the hook — the same as the button; then no longer offered', async () => {
    require('../src/services/plugins/registry').upsert({
      manifest: { id: 'gatecontrol-smarthome', name: { de: 'Smart Home', en: 'Smart Home' }, version: '1.27.0', publisher: 'CallMeTechie',
        permissions: { radio: true, network: { homeTargets: [{ id: 'gateway', label: 'Phoscon/deCONZ-Gateway', protocols: ['http'], proto: { http: true, tcp: [], udp: [] }, multiple: true }] } } },
      signature: 'trusted', enabled: true,
    });
    let own = (await call(SMARTHOME, 'radio.gateways', {})).gateways.find((g) => g.id === gw.peer.id);
    assert.deepEqual(own.smarthome, { offer: true, index: null });
    mgmt.length = 0;
    const r = await call(SMARTHOME, 'radio.connectSmarthome', { gatewayId: gw.peer.id });
    assert.equal(r.index, 0);
    assert.equal(r.routeCreated, true);
    assert.equal(r.unlocked, true);
    assert.deepEqual(r.smarthome, { state: 'connected', gateway: { id: 4, name: 'Pi Keller', created: true }, counts: { lights: 2 } });
    assert.ok(mgmt.some((m) => m.path === '/api/radio/zigbee/unlock'));
    assert.deepEqual(calls.at(-1), { pid: 'gatecontrol-smarthome', payload: { target: 'gateway', index: 0, name: 'Pi Keller', unlocked: true } });
    own = (await call(SMARTHOME, 'radio.gateways', {})).gateways.find((g) => g.id === gw.peer.id);
    assert.deepEqual(own.smarthome, { offer: false, index: 0 });
    assert.ok(lastActivity('smarthome_gateway_linked'));
  });
});

describe('gc.radio in a plugin process', () => {
  it('the new functions are there and reach the host with the administrator of the request', async () => {
    const r = await agent.post('/api/v1/plugins/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(radioPackage());
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await agent.post('/api/v1/plugins/install').set('X-CSRF-Token', csrf).send({ token: r.body.token, accept: true }).expect(200);
    const post = async (p, body) => (await agent.post('/api/v1/plugins/radio-demo/api' + p).set('X-CSRF-Token', csrf).send(body || {}).expect(200)).body;
    let has = null;
    for (let i = 0; i < 50 && !has; i++) { try { has = await post('/has'); } catch { await new Promise((res) => setTimeout(res, 100)); } }
    assert.deepEqual(has.admin, ['connectSmarthome', 'gateways', 'pair', 'pairState', 'touchlinkIdentify', 'touchlinkReset', 'touchlinkResult', 'touchlinkScan']);
    const g = await post('/admin', { op: 'gateways' });
    assert.equal(g.ok, true, JSON.stringify(g));
    assert.ok(g.result.gateways.some((x) => x.name === 'Pi Keller'));
    const p = await post('/admin', { op: 'pair', gatewayId: gwZ.peer.id, seconds: 60 });
    assert.equal(p.result.seconds, 60, JSON.stringify(p));
    const other = await post('/admin', { op: 'gateways', actorId: userId });
    assert.equal(other.code, 'ERR_FORBIDDEN');
    const get = (await agent.get('/api/v1/plugins/radio-demo/api/admin?op=pair&gatewayId=' + gwZ.peer.id).expect(200)).body;
    assert.equal(get.code, 'ERR_FORBIDDEN', 'an action needs a changing request');
  });
});
