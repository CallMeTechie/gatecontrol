'use strict';

// The home network for Claude Code (docs/feature-mcp.md „Heimnetz (F4)“): what runs alone, what asks, and the way back.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const HOME = '10.8.0.40';
const DAY = '2026-07-28';
const META = { 'io.modelcontextprotocol/protocolVersion': DAY, 'io.modelcontextprotocol/clientCapabilities': {} };
const GB = 1024 ** 3;
const MAC = 'A4:C1:38:00:00:01';
const LAMP = '0x00158d0000000001';
let w, kim, pc, access, key, gateways, features, sent, answer, n = 0, g = 0;
let gw;

const gc = async (name, args = {}) => {
  const r = await supertest(w.app).post('/mcp').set({ 'X-Forwarded-For': HOME, Authorization: `Bearer ${key}`, 'MCP-Protocol-Version': DAY, 'Mcp-Method': 'tools/call', 'Mcp-Name': name })
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return JSON.parse(r.body.result.content[0].text);
};
const change = (f, params = {}) => gc('gc_change', { steps: [{ function: f, params: { gateway: gw, ...params } }], request_key: `key-${String(++n).padStart(8, '0')}` });
const undo = (r) => gc('gc_undo', { request: r.request });
const areas = (a) => w.store.setAccess(access.id, { enabled: true, areas: { ...require('../src/services/mcp/stage').defaults(), ...a } });
/** What the person sees; every sentence is there in both languages. */
const seen = async (id) => {
  const r = (await kim.get(`/api/v1/mcp/requests/${id}`).expect(200)).body.request;
  for (const { texts: t } of r.steps) {
    const keys = [t.title.key, t.did.key, t.sum.key, ...t.lines.flatMap((l) => [l.key, ...(l.params.word ? [l.params.word] : [])]), ...t.warnings.map((x) => x.key)];
    for (const l of ['de', 'en']) for (const k of keys) assert.ok(require(`../src/i18n/${l}.json`)[k], `${l} ${k}`);
  }
  return r;
};
const yes = async (r) => { assert.equal(r.state, 'waiting', JSON.stringify(r)); await w.approve(kim, await seen(r.request)); await w.requests._idle(); return gc('gc_wait', { request: r.request }); };
const texts = async (r) => { const t = (await seen(r.request)).steps[0].texts; return { lines: Object.fromEntries(t.lines.map((l) => [l.key.slice(9), l.params.word ? l.params.word.slice(9) : l.params.value])), warnings: t.warnings.map((x) => x.key.slice(9)) }; };
const device = (more = {}) => {
  const d = { mac: `02:00:00:00:00:${String(++g).padStart(2, '0')}`, name: null, hostname: 'fernseher', status: 'known', owner: null, presence: 0, ...more };
  return Number(w.db.prepare('INSERT INTO netwatch_devices (peer_id, mac, name, hostname, status, owner_user_id, presence, first_seen, last_seen, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 1)').run(gw, d.mac, d.name, d.hostname, d.status, d.owner, d.presence).lastInsertRowid);
};
const row = (id) => w.db.prepare('SELECT * FROM netwatch_devices WHERE id = ?').get(id);
const sensor = () => w.db.prepare('SELECT * FROM gateway_ble_sensors WHERE peer_id = ?').get(gw);
const can = (...c) => w.db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: ['radio', ...c], radio: { stack: 'deconz' } } }), gw);

before(async () => {
  w = await world();
  require('../src/services/mcp/functions')._setForTest([]);
  require('../src/services/license')._overrideForTest({ api_tokens: true, http_routes: -1, vpn_peers: -1, gateway_peers: 40, gateway_http_targets: -1, internal_dns: true });
  gateways = require('../src/services/gateways');
  features = require('../src/services/gatewayFeatures');
  gateways.notifyConfigChanged = async () => {};
  gateways.mgmtCall = async (id, path, body) => { sent.push([path, body]); return answer; };
  kim = await w.person('kim');
  pc = w.peer('werkstatt', HOME);
  access = await w.access(kim, pc);
  key = require('../src/services/mcp/keys').issue(pc, 'demo', HOME).token;
});
after(() => w.teardown());
// a gateway of its own for each: how often something may be asked is counted per gateway
beforeEach(async () => {
  for (const t of ['mcp_requests', 'mcp_actions']) w.db.prepare(`DELETE FROM ${t}`).run();
  gw = (await gateways.createGateway({ name: `pi-${++g}` })).peer.id;
  sent = [];
  answer = { status: 202, body: {} };
  areas({ home: 'alone' });
});

describe('looking and measuring', () => {
  it('searches run alone, take no target, name nobody, and have a pause', async () => {
    features.set(gw, { netwatch: { enabled: true }, print: { enabled: true } });
    for (const [f, path] of [['home.scan', '/api/netwatch/scan'], ['home.find_printers', '/api/print/discover']]) {
      sent = [];
      const r = await change(f);
      assert.deepEqual([r.state, r.steps[0].result.started, r.can_be_taken_back, sent], ['done', true, false, [[path, {}]]], f);
      assert.equal((await change(f)).error, 'too_soon', f);
      assert.equal((await change(f, { subnet: '10.0.0.0/8' })).reason, 'unknown');
    }
  });

  it('not where it is switched off, not at a gateway that is off, not at another device', async () => {
    features.set(gw, { netwatch: { enabled: false } });
    assert.equal((await change('home.scan')).reason, 'switched_off_there');
    assert.equal((await change('home.scan', { gateway: pc })).error, 'not_found');
    w.db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(gw);
    assert.equal((await change('home.scan')).reason, 'off');
    assert.deepEqual(sent, []);
  });

  it('the Zigbee radio: suggestion, state and check run alone and answer numbers', async () => {
    can('radio-channel', 'radio-diag', 'radio-firmware');
    answer = { status: 200, body: { current: 11, best: 25, scores: [{ ch: 25, score: 90, why: ['quiet'] }], token: 'KOEDER' } };
    const plan = await change('home.channel_advice');
    assert.deepEqual([plan.state, plan.steps[0].result.current, plan.steps[0].result.best, plan.steps[0].result.scores], ['done', 11, 25, [{ channel: 25, score: 90, why: ['quiet'] }]]);
    answer = { status: 200, body: { job: null } };
    assert.deepEqual((await change('home.channel_job')).steps[0].result, { job: null });
    answer = { status: 200, body: { wifi: { perChannel: [{ ch: 6, count: 3, strongest: -50, width: 20 }], networks: [{ ch: 6, name: 'KOEDER' }] } } };
    const wifi = await change('home.measure_wifi');
    assert.deepEqual([wifi.state, wifi.steps[0].result.channels[0]], ['done', { channel: 6, networks: 3, strongest: -50, width: 20 }]);
    answer = { status: 200, body: { firmware: { installed: '0x26780700', latest: '0x26790700', available: true } } };
    assert.equal((await change('home.radio_firmware')).steps[0].result.update_available, true);
    answer = { status: 200, body: { diag: { score: 80, findings: [], devices: [{ name: 'KOEDER' }] } } };
    const d = await change('home.radio_check');
    assert.equal(d.state, 'done', JSON.stringify(d));
    assert.ok(!JSON.stringify([plan, wifi, d]).includes('KOEDER'));
  });

  it('what uses the line, reaches the neighbours or takes a new key asks', async () => {
    can('radio-touchlink');
    features.set(gw, { inetq: { enabled: true } });
    for (const [f, warn] of [['home.speedtest', 'speedtest_uses'], ['home.search_lamps', 'lamps_nearby'], ['home.reconnect_zigbee', 'zigbee_key']]) {
      const r = await change(f);
      assert.equal(r.state, 'waiting', f);
      assert.deepEqual((await texts(r)).warnings, [warn]);
      assert.deepEqual(sent, [], f);
      assert.equal((await yes(r)).state, 'done', f);
      sent = [];
    }
    const blink = await change('home.blink_lamp', { lamp: LAMP.toUpperCase().replace('X', 'x') });
    assert.deepEqual((await texts(blink)).lines.lamp, LAMP);
    assert.equal((await yes(blink)).state, 'done');
    assert.deepEqual(sent, [['/api/radio/zigbee/touchlink/identify', { ieee: LAMP }]]);
    assert.equal((await change('home.blink_lamp', { lamp: 'alle' })).field, 'lamp');
    assert.equal((await change('home.test_uplink')).reason, 'switched_off_there');
  });

  it('opening Zigbee for new apps asks even when everything is alone, says for how long, and cannot be taken back', async () => {
    assert.equal((await change('home.open_for_alexa')).reason, 'gateway_too_old');
    can();
    const r = await change('home.open_for_alexa');
    assert.deepEqual((await texts(r)).warnings, ['zigbee_open', 'no_way_back']);
    const d = await yes(r);
    assert.deepEqual([d.state, d.steps[0].result, d.can_be_taken_back, sent], ['done', { open_for_seconds: 60 }, false, [['/api/radio/zigbee/unlock', {}]]]);
  });

  it('a domain is asked about by a person, for the whole home and not for one device', async () => {
    assert.equal((await change('home.check_domain', { domain: 'example.com' })).reason, 'switched_off_there');
    require('../src/services/homeDns').setGeneral(gw, { enabled: true });
    assert.equal((await change('home.check_domain', { domain: 'kein name' })).field, 'domain');
    answer = { status: 200, body: { action: 'block', list: 'ads' } };
    const r = await yes(await change('home.check_domain', { domain: 'Example.com' }));
    assert.deepEqual([r.state, r.steps[0].result.domain, r.steps[0].result.blocked], ['done', 'example.com', true]);
    assert.deepEqual(sent, [['/api/dns/test', { domain: 'example.com' }]]);
  });
});

describe('names', () => {
  it('a device: alone, given back exactly; without a name it has its own again', async () => {
    const d = device();
    const r = await change('home.rename_device', { device: d, name: '  TV   Wohnzimmer ' });
    assert.deepEqual([r.state, row(d).name], ['done', 'TV Wohnzimmer']);
    assert.ok(!JSON.stringify(r).includes('fernseher'), 'who is there is read elsewhere');
    assert.equal((await change('home.rename_device', { device: d, name: 'TV Wohnzimmer' })).error, 'no_change');
    const second = await change('home.rename_device', { device: d, name: 'Fernseher' });
    assert.equal((await undo(second)).state, 'done');
    assert.equal(row(d).name, 'TV Wohnzimmer');
    assert.equal((await change('home.rename_device', { device: d })).state, 'done');
    assert.equal(row(d).name, null);
  });

  it('asks at a new device, a watched one and one of a person', async () => {
    for (const [more, warnings] of [[{ status: 'new' }, ['device_is_new']], [{ status: 'watch' }, ['device_is_watched']], [{ owner: kim.id }, []]]) {
      const d = device(more);
      const r = await change('home.rename_device', { device: d, name: 'Drucker' });
      assert.equal(r.state, 'waiting', JSON.stringify(more));
      assert.deepEqual((await texts(r)).warnings, warnings);
      assert.equal(row(d).name, null);
      assert.equal((await yes(r)).state, 'done');
      assert.deepEqual([row(d).name, row(d).status, row(d).owner_user_id], ['Drucker', more.status || 'known', more.owner || null], 'nothing but the name');
    }
  });

  it('refuses names that look like an address, other fields and devices of another gateway', async () => {
    const d = device();
    for (const name of ['example.com', '192.168.1.1', 'a\u202eb', 'x'.repeat(81)]) assert.equal((await change('home.rename_device', { device: d, name })).field, 'name', name.slice(0, 15));
    for (const more of [{ status: 'known' }, { ownerUserId: 1 }, { presence: true }]) assert.equal((await change('home.rename_device', { device: d, name: 'x', ...more })).reason, 'unknown');
    const mine = gw;
    gw = (await gateways.createGateway({ name: `pi-${++g}` })).peer.id;
    assert.equal((await change('home.rename_device', { device: d, name: 'x' })).error, 'not_found');
    gw = mine;
  });

  it('a name that cannot be given back like it was: asks and says so', async () => {
    const d = device({ name: 'Alt  mit  Lücken' });
    const r = await change('home.rename_device', { device: d, name: 'Neu' });
    assert.deepEqual([r.state, (await texts(r)).warnings], ['waiting', ['no_way_back']]);
    assert.equal((await yes(r)).can_be_taken_back, false);
  });

  it('a sensor: only one that is taken over, and never its key', async () => {
    w.db.prepare("INSERT INTO gateway_ble_sensors (peer_id, mac, format, accepted, adv_name, key_enc, reported_at) VALUES (?, ?, 'bthome', 0, 'ATC', 'x', 1)").run(gw, MAC);
    assert.equal((await change('home.rename_sensor', { sensor: MAC, name: 'Bad' })).reason, 'not_taken_over');
    w.db.prepare('UPDATE gateway_ble_sensors SET accepted = 1').run();
    const r = await change('home.rename_sensor', { sensor: MAC.toLowerCase(), name: 'Bad' });
    assert.deepEqual([r.state, sensor().label, sensor().key_enc], ['done', 'Bad', 'x']);
    assert.equal((await undo(r)).state, 'done');
    assert.equal(sensor().label, null);
    for (const more of [{ key: 'a'.repeat(32) }, { accepted: false }]) assert.equal((await change('home.rename_sensor', { sensor: MAC, name: 'x', ...more })).reason, 'unknown');
    assert.equal((await change('home.rename_sensor', { sensor: '../x', name: 'x' })).field, 'sensor');
    const f = await change('home.forget_sensor', { sensor: MAC });
    assert.deepEqual((await texts(f)).warnings, ['sensor_in_use', 'no_way_back']);
    assert.equal((await yes(f)).state, 'done');
    assert.equal(sensor(), undefined);
  });
});

describe('switches, the cache and what cannot be taken back', () => {
  it('functions: asks, says what is missing afterwards, and goes back', async () => {
    const at = (f) => { const x = features.get(gw); return { network_watch: x.netwatch.enabled, port_check: x.netwatch.portscan, internet_quality: x.inetq.enabled, printing: x.print.enabled }[f]; };
    for (const f of ['network_watch', 'port_check', 'internet_quality', 'printing']) {
      const was = at(f);
      const all = JSON.stringify(features.get(gw));
      const r = await change('home.switch', { feature: f, on: !was });
      assert.equal((await change('home.switch', { feature: f, on: was })).error, 'no_change');
      await seen(r.request);
      const d = await yes(r);
      assert.deepEqual([d.state, at(f)], ['done', !was], f);
      const back = await undo(d);
      assert.equal((await yes(back)).state, 'done');
      assert.equal(JSON.stringify(features.get(gw)), all, 'everything as before');
    }
    for (const feature of ['cameras', 'ai', 'dhcp', 'setupPage', '__proto__']) assert.equal((await change('home.switch', { feature, on: true })).field, 'feature');
  });

  it('the cache: size and switch, back again; emptying it asks', async () => {
    const cache = require('../src/services/homeCache');
    const was = cache.get(gw);
    assert.equal((await change('home.set_cache')).field, 'on');
    assert.equal((await change('home.clear_cache')).reason, 'switched_off_there');
    const r = await change('home.set_cache', { on: true, gigabytes: was.maxBytes / GB + 5 });
    const d = await yes(r);
    assert.deepEqual([d.state, cache.get(gw).enabled, cache.get(gw).maxBytes, cache.get(gw).kinds], ['done', true, was.maxBytes + 5 * GB, was.kinds]);
    const less = await change('home.set_cache', { gigabytes: 1 });
    assert.deepEqual((await texts(less)).warnings, ['cache_smaller']);
    w.db.prepare('DELETE FROM mcp_requests WHERE id = ?').run(less.request);
    answer = { status: 200, body: {} };
    const c = await change('home.clear_cache');
    assert.deepEqual((await texts(c)).warnings, ['cache_fills_again', 'no_way_back']);
    assert.equal((await yes(c)).state, 'done');
    assert.equal((await yes(await undo(d))).state, 'done');
    assert.deepEqual(cache.get(gw), was);
  });

  it('forgetting a device asks and says that it turns up again', async () => {
    const d = device({ name: 'Tablet', owner: kim.id, presence: 1 });
    const r = await change('home.forget_device', { device: d });
    const t = await texts(r);
    assert.deepEqual([t.lines.home_device, t.warnings], ['Tablet', ['device_comes_back', 'device_of_somebody', 'no_way_back']]);
    assert.equal((await yes(r)).state, 'done');
    assert.equal(row(d), undefined);
  });

  it('changed by somebody else while it waits: not done', async () => {
    const d = device({ name: 'Tablet' });
    const r = await change('home.forget_device', { device: d });
    const shown = await seen(r.request);
    w.db.prepare("UPDATE netwatch_devices SET name = 'Alarmanlage' WHERE id = ?").run(d);
    await w.approve(kim, shown);
    await w.requests._idle();
    assert.notEqual((await gc('gc_wait', { request: r.request })).state, 'done');
    assert.ok(row(d));
  });

  it('an alarm as seen: only one that is running, asks', async () => {
    assert.equal((await change('home.alarm_seen', { kind: 'attack' })).error, 'no_change');
    w.db.prepare("INSERT INTO wlan_incidents (peer_id, kind, level, started_at, updated_at) VALUES (?, 'attack', 'alarm', 1, 1)").run(gw);
    const r = await change('home.alarm_seen', { kind: 'attack' });
    assert.deepEqual((await texts(r)).warnings, ['alarm_goes_on', 'no_way_back']);
    assert.equal((await yes(r)).state, 'done');
    assert.ok(w.db.prepare('SELECT acked_at FROM wlan_incidents WHERE peer_id = ?').get(gw).acked_at);
  });

  it('Smart Home: the page shows the address that is made and that Zigbee stands open', async (t2) => {
    assert.equal((await change('home.connect_smarthome')).reason, 'smart_home_not_there');
    t2.mock.method(require('../src/services/gatewayWizard'), 'smarthomePlugin', () => ({ plugin: { id: 'smarthome', enabled: true }, decl: {} }));
    const r = await change('home.connect_smarthome');
    const t = await texts(r);
    assert.ok(t.lines.address_made, JSON.stringify(t));
    assert.deepEqual(t.warnings, ['phoscon_in_vpn', 'zigbee_open', 'no_way_back']);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM routes').get().n, 0, 'nothing before the yes');
  });
});

it('asks for everything while the area asks, and off is off', async () => {
  features.set(gw, { netwatch: { enabled: true } });
  areas({ home: 'ask' });
  assert.equal((await change('home.scan')).state, 'waiting');
  areas({ home: 'off' });
  w.db.prepare('DELETE FROM mcp_requests').run();
  const r = await change('home.scan');
  assert.equal(r.error, 'refused', JSON.stringify(r));
  assert.deepEqual(sent, []);
});
