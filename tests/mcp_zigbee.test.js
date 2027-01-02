'use strict';

// Zigbee devices and the channel for Claude Code (docs/feature-mcp.md „Zigbee (F5c)“): everything asks, and the channel only changes at night.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const HOME = '10.8.0.40';
const DAY = '2026-07-28';
const META = { 'io.modelcontextprotocol/protocolVersion': DAY, 'io.modelcontextprotocol/clientCapabilities': {} };
const PLUG = '00:15:8d:00:0a:0b:0c:03';
const CHANGE = '/api/radio/zigbee/channel/change';
let w, kim, access, key, gateways, features, sent, answers, zd, gw, n = 0, g = 0;

const gc = async (name, args = {}) => {
  const r = await supertest(w.app).post('/mcp').set({ 'X-Forwarded-For': HOME, Authorization: `Bearer ${key}`, 'MCP-Protocol-Version': DAY, 'Mcp-Method': 'tools/call', 'Mcp-Name': name })
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return JSON.parse(r.body.result.content[0].text);
};
const change = (f, params = {}) => gc('gc_change', { steps: [{ function: f, params: { gateway: gw, ...params } }], request_key: `key-${String(++n).padStart(8, '0')}` });
const seen = async (id) => {
  const r = (await kim.get(`/api/v1/mcp/requests/${id}`).expect(200)).body.request;
  for (const { texts: t } of r.steps) {
    const keys = [t.title.key, t.did.key, t.sum.key, ...t.lines.flatMap((l) => [l.key, ...(l.params.word ? [l.params.word] : [])]), ...t.warnings.map((x) => x.key)];
    for (const l of ['de', 'en']) for (const k of keys) assert.ok(require(`../src/i18n/${l}.json`)[k], `${l} ${k}`);
  }
  return r;
};
const yes = async (r) => { assert.equal(r.state, 'waiting', JSON.stringify(r)); await w.approve(kim, await seen(r.request)); await w.requests._idle(); return gc('gc_wait', { request: r.request }); };
const texts = async (r) => { const t = (await seen(r.request)).steps[0].texts; return { lines: Object.fromEntries(t.lines.map((l) => [l.key.slice(9), l.params])), warnings: t.warnings.map((x) => x.key.slice(9)) }; };
const drop = () => w.db.prepare('DELETE FROM mcp_requests').run();

const CAPS = ['radio', 'radio-stacks', 'radio-diag', 'radio-channel'];
function tel({ stack = 'deconz', state = 'running', channel = 11, caps = CAPS, alive = 1 } = {}) {
  const part = { stack, service: 'managed', state, channel, devices: 4, recent: [], error: null };
  const radio = { enabled: true, stack, sticks: [], zigbee: part, ...(stack === 'zigbee2mqtt' ? { zigbee2mqtt: part } : {}), ble: { enabled: false, state: 'off' }, thread: { sticks: 0, models: [], otbr: false } };
  w.db.prepare('UPDATE gateway_meta SET last_health = ?, alive = ?, last_seen_at = 1 WHERE peer_id = ?').run(JSON.stringify({ telemetry: { gateway_version: '1.67.0', capabilities: caps, features: { radio } } }), alive, gw);
  features.set(gw, { radio: { stack } }, { user: 'system' });
}
const DIAG = { at: '2027-01-01T10:00:00Z', stack: 'deconz', score: 60, findings: [{ id: 'w', code: 'wifi_overlap', severity: 'warn', params: {} }], channel: { current: 11, best: 25, allowed: [11, 15, 20, 25] },
  devices: [{ mac: '00:21:2e:ff:ff:00:00:01', name: 'Gateway', kind: 'coordinator', power: 'mains' }, { mac: '00:17:88:01:0a:0b:0c:01', name: 'Lampe', kind: 'router', power: 'mains' },
    { mac: '00:15:8d:00:0a:0b:0c:02', name: 'Rauchmelder Flur', kind: 'end', power: 'battery' }, { mac: PLUG, name: 'Schalter', kind: 'end', power: 'battery' }] };
const z2mDevice = (type) => w.db.prepare(`INSERT INTO gateway_zigbee_devices (peer_id, ieee, name, model, vendor, kind, dev_type, power, supported, interview, available, seen_at, reported_at) VALUES (?, ?, 'Steckdose Keller', 'E1603', 'IKEA', 'plug', ?, 'Mains', 1, 'done', 1, ?, ?)`).run(gw, PLUG, type, Date.now(), Date.now());

before(async () => {
  w = await world();
  require('../src/services/mcp/functions')._setForTest([]);
  require('../src/services/license')._overrideForTest({ api_tokens: true, vpn_peers: -1, gateway_peers: 40 });
  gateways = require('../src/services/gateways');
  features = require('../src/services/gatewayFeatures');
  zd = require('../src/services/zigbeeDiag');
  gateways.notifyConfigChanged = async () => {};
  gateways.mgmtCall = async (id, path, body) => { sent.push([path, body]); return path in answers ? answers[path] : null; };
  kim = await w.person('kim');
  const pc = w.peer('werkstatt', HOME);
  access = await w.access(kim, pc);
  key = require('../src/services/mcp/keys').issue(pc, 'demo', HOME).token;
});
after(() => w.teardown());
beforeEach(async () => {
  for (const t of ['mcp_requests', 'mcp_actions']) w.db.prepare(`DELETE FROM ${t}`).run();
  gw = (await gateways.createGateway({ name: `pi-${++g}` })).peer.id;
  sent = [];
  answers = { '/api/radio/zigbee/diag': { status: 200, body: { diag: DIAG } }, '/api/radio/zigbee/pair': { status: 202, body: {} }, '/api/radio/zigbee/remove': { status: 202, body: {} } };
  w.store.setAccess(access.id, { enabled: true, areas: { ...require('../src/services/mcp/stage').defaults(), home: 'alone' } });
  require('../src/services/mcp/accesses').setStopped(null);
  tel();
});

describe('it always asks', () => {
  it('whatever the area says, and during access for a while', async () => {
    const stage = require('../src/services/mcp/stage');
    const catalog = require('../src/services/mcp/catalog/changes');
    const areas = { ...stage.defaults(), home: 'alone' };
    const all = ['home.pair_zigbee', 'home.remove_zigbee', 'home.plan_channel', 'home.cancel_channel'];
    for (const f of all) for (const full of [false, true]) assert.equal(stage.stageOf(catalog.get(f), areas, full), 'ask', f);
    for (const f of all) assert.equal(stage.stageOf(catalog.get(f), { ...areas, home: 'off' }, true), 'refuse', f);
  });
  it('nothing here changes the channel at once, not even as a parameter', async () => {
    for (const extra of [{ when: 'now' }, { at: 'now' }, { now: true }]) { const r = await change('home.plan_channel', { channel: 25, ...extra }); assert.equal(r.error, 'params', JSON.stringify(r)); }
    assert.deepEqual(Object.keys(require('../src/services/mcp/catalog/changes').get('home.plan_channel').params), ['gateway', 'channel']);
  });
});

describe('pairing and removing', () => {
  it('opens the network for three minutes, no longer', async () => {
    const r = await change('home.pair_zigbee');
    const t = await texts(r);
    assert.deepEqual([t.lines.zb_open.n, t.warnings], [3, ['zb_anyone']]);
    assert.deepEqual(sent, [], 'nothing before somebody agreed');
    assert.equal((await yes(r)).state, 'done');
    assert.deepEqual(sent, [['/api/radio/zigbee/pair', { seconds: 180 }]]);
  });
  it('the gateway is away, too old, or Zigbee stands still: nobody is asked', async () => {
    for (const [o, reason] of [[{ alive: 0 }, 'gateway_offline'], [{ caps: [] }, 'gateway_too_old'], [{ state: 'error' }, 'zigbee_not_running']]) {
      tel(o);
      assert.equal((await change('home.pair_zigbee')).reason, reason);
      assert.notEqual((await change('home.plan_channel', { channel: 25 })).state, 'waiting', reason);
    }
    assert.deepEqual(sent, []);
  });
  it('removes a device of zigbee2mqtt, in both spellings of its address; with deCONZ it says that this is not possible', async () => {
    assert.equal((await change('home.remove_zigbee', { device: PLUG })).reason, 'only_zigbee2mqtt');
    tel({ stack: 'zigbee2mqtt' });
    assert.equal((await change('home.remove_zigbee', { device: PLUG })).error, 'not_found');
    assert.equal((await change('home.remove_zigbee', { device: 'alle' })).reason, 'invalid');
    z2mDevice('Router');
    const r = await change('home.remove_zigbee', { device: `0x${PLUG.replaceAll(':', '').toUpperCase()}` });
    const t = await texts(r);
    assert.deepEqual([t.lines.zb_device.value, t.lines.zb_model.value, t.lines.zb_kind.word, t.lines.zb_seen.word, t.warnings], ['Steckdose Keller', 'IKEA E1603', 'mcp.word.zb_router', 'mcp.word.zb_today', ['zb_gone', 'zb_router_gone']]);
    assert.equal((await yes(r)).state, 'done');
    assert.deepEqual(sent, [['/api/radio/zigbee/remove', { ieee: PLUG }]]);
  });
  it('another device stands there by now: not removed', async () => {
    tel({ stack: 'zigbee2mqtt' });
    z2mDevice('EndDevice');
    const r = await change('home.remove_zigbee', { device: PLUG });
    w.db.prepare("UPDATE gateway_zigbee_devices SET name = 'Gefrierschrank' WHERE peer_id = ?").run(gw);
    assert.equal((await yes(r)).state, 'changed');
    assert.deepEqual(sent, []);
  });
});

describe('the channel', () => {
  it('is planned for the next night, and the page says whom it hits, when, and by which clocks', async () => {
    const r = await change('home.plan_channel', { channel: 25 });
    const { lines: l, warnings } = await texts(r);
    const at = new Date(zd.nextNight()).toISOString();
    assert.deepEqual([l.zb_now, l.zb_new, l.zb_when, l.zb_hit, l.zb_alarms], [{ word: 'mcp.word.zb_busy', n: 11 }, { word: 'mcp.word.zb_best', n: 25 }, { word: 'mcp.word.at_zone', at, zone: require('../src/services/notify/router').serverTz() }, { word: 'mcp.word.zb_counts', mains: 1, battery: 2 }, { value: 'Rauchmelder Flur' }]);
    assert.ok(l.zb_not_if && l.zb_backup);
    assert.deepEqual(warnings, ['zb_silent', 'zb_again', 'zb_lamps', 'zb_module', 'zb_back']);
    assert.ok(!JSON.stringify(r).includes('Rauchmelder'), 'the names are for the person');
    const done = await yes(r);
    assert.equal(done.state, 'done', JSON.stringify(done));
    assert.ok(!JSON.stringify(done).includes('Rauchmelder'));
    assert.deepEqual([zd.plannedChange(gw).to, zd.plannedChange(gw).at], [25, Date.parse(at)]);
    assert.ok(!sent.some(([p]) => p === CHANGE), 'nothing goes to the gateway before 03:00');
  });
  it('only the channels deCONZ knows, only deCONZ, and never twice', async () => {
    assert.equal((await change('home.plan_channel', { channel: 16 })).reason, 'one_of_11_15_20_25');
    assert.equal((await change('home.plan_channel', { channel: 11 })).error, 'no_change');
    const other = await change('home.plan_channel', { channel: 20 });
    assert.ok((await texts(other)).warnings.includes('zb_other_better'));
    assert.equal((await yes(other)).state, 'done');
    drop();
    assert.equal((await change('home.plan_channel', { channel: 25 })).reason, 'planned_already');
    require('../src/services/settings').set(`zigbee_channel_plan_${gw}`, 'null');
    tel({ stack: 'zigbee2mqtt' });
    assert.equal((await change('home.plan_channel', { channel: 25 })).reason, 'only_deconz');
  });
  it('the home alarm was armed, or another change was planned, while it waited for an answer: not done', async () => {
    const a = await change('home.plan_channel', { channel: 25 });
    features.set(gw, { wlanguard: { enabled: true, devices: ['aa:bb:cc:00:00:01'] } }, { user: 'system' });
    assert.equal((await yes(a)).state, 'changed');
    assert.equal((await change('home.plan_channel', { channel: 25 })).reason, 'alarm_armed');
    features.set(gw, { wlanguard: { enabled: false, devices: [] } }, { user: 'system' });
    drop();
    const b = await change('home.plan_channel', { channel: 25 });
    await zd.channelChange(gw, { channel: 20, at: 'night', confirm: true });
    assert.equal((await yes(b)).state, 'changed');
    assert.equal(zd.plannedChange(gw).to, 20, 'the other one stays');
  });
  it('another night by the time it is confirmed: laid out again', async () => {
    const r = await change('home.plan_channel', { channel: 25 });
    const was = zd.nextNight;
    zd.nextNight = () => was() + 86400000;
    try { assert.equal((await yes(r)).state, 'changed'); } finally { zd.nextNight = was; }
    assert.equal(zd.plannedChange(gw), null);
  });
  it('is called off, by its own function and as the way back', async () => {
    assert.equal((await change('home.cancel_channel')).error, 'no_change');
    const r = await change('home.plan_channel', { channel: 25 });
    await yes(r);
    const back = await gc('gc_undo', { request: r.request });
    assert.equal((await yes(back)).state, 'done');
    assert.equal(zd.plannedChange(gw), null);
    await zd.channelChange(gw, { channel: 20, at: 'night', confirm: true });
    const c = await change('home.cancel_channel');
    const { lines: l } = await texts(c);
    assert.deepEqual([l.zb_new.n, l.zb_stays.n, l.zb_planned.word], [20, 11, 'mcp.word.at_zone']);
    assert.equal((await yes(c)).state, 'done');
    assert.equal(zd.plannedChange(gw), null);
  });
  it('„Alles stoppen“ holds for what Claude has planned, not for what a person has', async () => {
    answers[CHANGE] = { status: 202, body: { job: { id: 'j', state: 'running', from: 11, to: 25 } } };
    await yes(await change('home.plan_channel', { channel: 25 }));
    require('../src/services/mcp/accesses').setStopped({ by: 'kim', at: Date.now() });
    const run = () => zd.runPlanned(features.needGateway(gw), zd.plannedChange(gw).at + 1000);
    assert.equal(await run(), 'skipped');
    await zd.channelChange(gw, { channel: 25, at: 'night', confirm: true });
    assert.equal(await run(), 'sent');
    assert.deepEqual(sent.filter(([p]) => p === CHANGE), [[CHANGE, { channel: 25 }]]);
  });
  it('an access that rests because its person is not the one of before takes its plan with it', async () => {
    answers[CHANGE] = { status: 202, body: { job: { id: 'j', state: 'running', from: 11, to: 25 } } };
    await yes(await change('home.plan_channel', { channel: 25 }));
    const row = w.store.access(access.id);
    const basis = (x) => w.db.prepare('UPDATE mcp_accesses SET person_basis = ? WHERE id = ?').run(x, access.id);
    basis('x');
    assert.equal(require('../src/services/mcp/accesses').problemOf(w.store.access(access.id)), 'identity');
    const before = sent.filter(([p]) => p === CHANGE).length;
    try { assert.equal(await zd.runPlanned(features.needGateway(gw), zd.plannedChange(gw).at + 1000), 'skipped'); } finally { basis(row.person_basis); }
    assert.equal(sent.filter(([p]) => p === CHANGE).length, before);
  });
  it('an access that was switched off or taken away takes its plan with it', async () => {
    answers[CHANGE] = { status: 202, body: { job: { id: 'j', state: 'running', from: 11, to: 25 } } };
    const row = w.store.access(access.id);
    const put = (enabled, gone) => w.db.prepare('UPDATE mcp_accesses SET enabled = ?, revoked_at = ? WHERE id = ?').run(enabled, gone, access.id);
    for (const [enabled, gone] of [[0, null], [0, Date.now()]]) {
      await yes(await change('home.plan_channel', { channel: 25 }));
      put(enabled, gone);
      const before = sent.filter(([p]) => p === CHANGE).length;
      try { assert.equal(await zd.runPlanned(features.needGateway(gw), zd.plannedChange(gw).at + 1000), 'skipped'); } finally { put(row.enabled, row.revoked_at); }
      assert.equal(sent.filter(([p]) => p === CHANGE).length, before);
      assert.match(w.db.prepare("SELECT details FROM activity_log WHERE event_type = 'zigbee_channel_skipped' ORDER BY id DESC LIMIT 1").get().details, /claude_off/);
    }
  });
});

describe('names of devices at home', () => {
  const NAME = /Steckdose Keller|Rauchmelder|Lampe Flur|Thermometer/;
  const read = async (f) => gc('gc_read', { function: f, params: { id: gw } });
  it('only while the person allows „home“; until then the kind and an address to point at', async () => {
    const grants = require('../src/services/mcp/grants');
    w.store.setAccess(access.id, { enabled: true, areas: { ...require('../src/services/mcp/stage').defaults(), home: 'alone', personal: 'ask' } });
    tel({ stack: 'zigbee2mqtt', caps: [...CAPS, 'radio-netmap', 'radio-touchlink'] });
    z2mDevice('Router');
    w.db.prepare("INSERT INTO gateway_ble_sensors (peer_id, mac, format, adv_name, label, accepted, seen_at, reported_at) VALUES (?, 'A4:C1:38:00:00:01', 'atc', 'ATC_0001', 'Thermometer Bad', 1, ?, 1)").run(gw, Date.now());
    answers['/api/radio/zigbee/netmap/result'] = { status: 200, body: { netmap: { state: 'done', nodes: [{ ieee: PLUG, kind: 'router', name: 'Steckdose Keller' }], links: [] } } };
    answers['/api/radio/zigbee/touchlink/result'] = { status: 200, body: { touchlink: { state: 'done', results: [{ ieee: '0x00158d0000000001', name: 'Lampe Flur' }] } } };
    const all = {};
    for (const f of ['home.radio', 'home.zigbee_map', 'home.touchlink']) { all[f] = await read(f); assert.ok(all[f].result, JSON.stringify(all[f])); assert.ok(!NAME.test(JSON.stringify(all[f])), f); assert.match(all[f].names, /home\.devices/); }
    const radio = all['home.radio'].result.radio;
    assert.deepEqual([radio.zigbeeDevices[0].ieee, radio.zigbeeDevices[0].kind, 'name' in radio.zigbeeDevices[0], radio.sensors[0].mac], [PLUG, 'plug', false, 'A4:C1:38:00:00:01']);
    assert.ok(radio.gateway.name, 'the gateway keeps its name');
    // taking one out names it for the person, not for the model
    const r = await change('home.remove_zigbee', { device: PLUG });
    assert.ok(!NAME.test(JSON.stringify(r)));
    assert.ok(!NAME.test(JSON.stringify(await yes(r))));
    assert.ok(!NAME.test(JSON.stringify(await gc('gc_status'))));
    grants.start(w.store.access(access.id), 'home', 15);
    const now = await read('home.radio');
    assert.deepEqual([now.names, now.result.radio.zigbeeDevices[0].name], [undefined, 'Steckdose Keller']);
    grants.endAll('person');
    assert.ok(!NAME.test(JSON.stringify(await read('home.radio'))));
  });
});
