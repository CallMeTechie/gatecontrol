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
const says = (...c) => w.db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: c, radio: { stack: 'deconz' } } }), gw);
const can = (...c) => says('radio', 'netwatch', 'inetq', 'print', ...c);
const online = (on) => w.db.prepare('UPDATE gateway_meta SET alive = ?, last_seen_at = 1 WHERE peer_id = ?').run(on ? 1 : 0, gw);
const route = (o = {}) => Number(w.db.prepare("INSERT INTO routes (domain, target_ip, target_port, route_type, target_kind, target_peer_id, target_lan_host, target_lan_port, enabled, external_enabled) VALUES (?, '10.8.0.9', 8090, ?, 'gateway', ?, ?, 8090, ?, ?)").run(o.domain || `ph${++g}.example.com`, o.type || 'http', gw, o.host || '127.0.0.1', o.enabled ?? 1, o.ext ?? 0).lastInsertRowid);
const drop = () => w.db.prepare('DELETE FROM mcp_requests').run();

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
  areas({ home: 'alone', personal: 'ask' });
  require('../src/services/mcp/grants').endAll('person');
  require('../src/services/mcp/grants').start(w.store.access(access.id), 'home', 60);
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
    can('radio-touchlink', 'failover-uplink');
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
      const name = `Drucker ${Object.keys(more)[0]} ${more.status || ''}`.trim();
      const r = await change('home.rename_device', { device: d, name });
      assert.equal(r.state, 'waiting', JSON.stringify(more));
      assert.deepEqual((await texts(r)).warnings, warnings);
      assert.equal(row(d).name, null);
      assert.equal((await yes(r)).state, 'done');
      assert.deepEqual([row(d).name, row(d).status, row(d).owner_user_id], [name, more.status || 'known', more.owner || null], 'nothing but the name');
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

describe('nothing is claimed that is not certain', () => {
  const smart = (t, more = {}) => t.mock.method(require('../src/services/gatewayWizard'), 'smarthomePlugin', () => ({ plugin: { id: 'smarthome', enabled: true }, decl: {}, ...more }));
  const open = ['home.connect_smarthome', 'home.open_for_alexa'];

  it('Zigbee opens for new apps only while nobody outside reaches Phoscon, by whatever way', async (t) => {
    can();
    smart(t);
    for (const o of [{ ext: 1 }, { ext: 1, host: 'localhost' }, { ext: 1, type: 'l4' }]) {
      w.db.prepare('DELETE FROM routes').run();
      route();
      route(o);
      for (const f of open) assert.equal((await change(f)).reason, 'reachable_from_internet', `${f} ${JSON.stringify(o)}`);
    }
    w.db.prepare('DELETE FROM routes').run();
    route({ ext: 1, host: '192.168.1.77' });
    for (const f of open) assert.equal((await change(f)).state, 'waiting', 'another device at home is not Phoscon');
    assert.deepEqual(sent, []);
  });

  it('counts every way by what it leads to: another gateway, the address in the VPN, names, copies, paths, ranges', async () => {
    can();
    w.db.prepare("UPDATE gateway_meta SET lan_ip = '192.168.1.20' WHERE peer_id = ?").run(gw);
    const other = (await gateways.createGateway({ name: `pi-${++g}` })).peer.id;
    const nets = (id, cidr) => w.db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: ['radio'], lan_subnets: [{ cidr }] } }), id);
    const vpn = w.db.prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(gw).allowed_ips.split('/')[0];
    const via = (id, host, port = 8090, more = {}) => ({ target_kind: 'gateway', target_peer_id: id, target_lan_host: host, target_lan_port: port, ...more });
    let last;
    const at = async (o) => {
      w.db.prepare('DELETE FROM routes').run();
      drop();
      const r = { domain: `w${++g}.example.com`, target_ip: '10.8.0.99', target_port: 80, route_type: 'http', enabled: 1, external_enabled: 1, ...o };
      w.db.prepare(`INSERT INTO routes (${Object.keys(r).join(',')}) VALUES (${Object.keys(r).map(() => '?').join(',')})`).run(...Object.values(r));
      last = await change('home.open_for_alexa');
      return last.reason || last.state;
    };
    const ways = {
      'another gateway stands in': via(other, '127.0.0.1', 8090, { original_peer_id: gw }), 'its VPN address through another gateway': via(other, vpn),
      'its VPN address': { target_ip: vpn, target_port: 8090 }, 'the gateway as a device': { peer_id: gw, target_port: 8090 },
      'a range': { route_type: 'l4', domain: null, l4_protocol: 'tcp', l4_listen_port: '8080-8100', peer_id: gw, target_port: 8080 },
      'a copy': { peer_id: pc, mirror_enabled: 1, mirror_targets: JSON.stringify([{ peer_id: gw, port: 8090 }]) }, 'one of several': { peer_id: pc, backends: JSON.stringify([{ peer_id: pc, port: 80 }, { peer_id: gw, port: 8090 }]) },
      'a path': via(gw, '192.168.1.77', 80, { paths: JSON.stringify([{ prefix: '/x', target_host: '127.0.0.1', target_port: 8090, strip_prefix: true }]) }),
    };
    for (const [name, o] of Object.entries(ways)) assert.equal(await at(o), 'reachable_from_internet', name);
    assert.deepEqual([last.routes.length, last.routes[0].address, /VPN only/.test(last.say)], [1, `w${g}.example.com`, true]);
    // nobody can tell: refused as well, but nobody is told to close an address that has nothing to do with it
    for (const [o, word] of [[via(gw, 'raspberrypi.local'), /IP address of the device/], [via(other, '192.168.1.20'), /another house/]]) {
      assert.equal(await at(o), 'may_lead_to_phoscon');
      assert.ok(word.test(last.say) && !/VPN only/.test(last.say) && last.routes[0].address === `w${g}.example.com`, last.say);
    }
    // a second address, cable and Wi-Fi at once: known once the gateway reports it
    const reports = (more) => w.db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: ['radio'], lan_ip: '192.168.1.20', ...more } }), gw);
    reports({});
    assert.equal(await at(via(gw, '192.168.1.21')), 'waiting', 'an older gateway');
    reports({ lan_addresses: ['192.168.1.20', '192.168.1.21', 'FD12:3456:789A:1:0:0:0:5', '8.8.8.8', null, 5, 'x'] });
    for (const host of ['192.168.1.21', 'fd12:3456:789a:1::5']) for (const g1 of [gw, other]) assert.equal(await at(via(g1, host)), g1 === gw ? 'reachable_from_internet' : 'may_lead_to_phoscon', host);
    assert.equal(await at(via(gw, '8.8.8.8')), 'waiting', 'only addresses of a home network');
    // Phoscon on port 80 (Alexa), and a page at home by its name
    w.db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: ['radio'], lan_ip: '192.168.1.20', features: { radio: { stack: 'deconz', zigbee: { webPort: 80 } } } } }), gw);
    assert.equal(await at(via(gw, 'nas.fritz.box', 80)), 'may_lead_to_phoscon');
    assert.equal(await at(via(gw, '192.168.1.30', 80)), 'waiting');
    areas({ home: 'alone', personal: 'ask', read: 'off' });
    await at(via(gw, 'nas.fritz.box', 80));
    assert.deepEqual([last.reason, last.routes, /These/.test(last.say)], ['may_lead_to_phoscon', undefined, false], 'addresses it may not look at');
    await at(via(gw, '127.0.0.1', 80));
    assert.deepEqual([last.reason, last.routes, /these/i.test(last.say)], ['reachable_from_internet', undefined, false]);
    areas({ home: 'alone', personal: 'ask' });
    can();
    for (const [name, o] of Object.entries({ 'another port': via(gw, '127.0.0.1', 8091), 'the other gateway itself': via(other, '127.0.0.1'), 'another device': via(gw, '192.168.1.77'), 'only in the VPN': via(gw, '127.0.0.1', 8090, { external_enabled: 0 }) })) assert.equal(await at(o), 'waiting', name);
    // another house, where the gateway has the same address, or other networks
    w.db.prepare("UPDATE gateway_meta SET lan_ip = '192.168.1.20' WHERE peer_id = ?").run(other);
    assert.equal(await at(via(other, '192.168.1.20')), 'waiting');
    nets(gw, '192.168.1.0/24');
    nets(other, '192.168.7.0/24');
    assert.equal(await at(via(other, 'phoscon.local')), 'waiting');
    w.db.prepare('DELETE FROM routes').run();
  });

  it('an address that is switched off is called that; every change of it while the request waits ends it', async (t) => {
    can();
    smart(t);
    const id = route({ enabled: 0, ext: 1 });
    const off = await texts(await change('home.connect_smarthome'));
    assert.ok(off.lines.address_off);
    assert.deepEqual(off.warnings, ['phoscon_off', 'opens_when_on', 'zigbee_open', 'no_way_back']);
    drop();
    w.db.prepare('UPDATE routes SET enabled = 1, external_enabled = 0 WHERE id = ?').run(id);
    const wizard = require('../src/services/gatewayWizard');
    let made = 0;
    t.mock.method(wizard, 'connectSmarthome', async () => { made += 1; return { target: { index: 0 } }; });
    for (const f of open) {
      for (const [sql, back] of [['external_enabled = 1', 'external_enabled = 0'], ['enabled = 0', 'enabled = 1'], ['basic_auth_enabled = 1', 'basic_auth_enabled = 0']]) {
        const r = await change(f);
        const shown = await seen(r.request);
        w.db.prepare(`UPDATE routes SET ${sql} WHERE id = ?`).run(id);
        await w.approve(kim, shown);
        await w.requests._idle();
        assert.equal((await gc('gc_wait', { request: r.request })).state, 'changed', `${f} ${sql}`);
        w.db.prepare(`UPDATE routes SET ${back} WHERE id = ?`).run(id);
      }
    }
    assert.deepEqual([made, sent], [0, []]);
  });

  it('Smart Home that has to be finished by hand is not called connected in the log; not with zigbee2mqtt', async (t) => {
    can();
    smart(t);
    const wizard = require('../src/services/gatewayWizard');
    t.mock.method(wizard, 'connectSmarthome', async () => ({ target: { index: 0 } }));
    for (const [state, did] of [['manual', 'mcp.did.home_smarthome_by_hand'], ['connected', 'mcp.did.home_smarthome']]) {
      const m = t.mock.method(wizard, 'linkSmarthome', async () => ({ state }));
      const d = await yes(await change('home.connect_smarthome'));
      assert.equal(d.steps[0].result.by_hand, state === 'manual');
      const it = require('../src/services/mcp').log(access.id, 'de', { userId: kim.id }).find((x) => x.id === d.request);
      assert.equal(it.did[0].did.key, did);
      m.mock.restore();
    }
    const m = t.mock.method(wizard, 'linkSmarthome', async () => { throw new wizard.WizardError('smarthome_failed', 502); });
    assert.equal((await yes(await change('home.connect_smarthome'))).state, 'needs_attention', 'Zigbee was open already');
    m.mock.restore();
    t.mock.method(wizard, 'connectSmarthome', async () => { throw new wizard.WizardError('limit_http_routes', 403, { feature: 'http_routes' }); });
    assert.equal((await yes(await change('home.connect_smarthome'))).state, 'failed', 'the licence said no before anything was done');
    features.set(gw, { radio: { stack: 'zigbee2mqtt' } });
    for (const f of open) assert.equal((await change(f)).reason, 'not_deconz');
  });

  it('a gateway that does not answer: failed, and it can be tried again; only what may have opened something needs a look', async () => {
    can('radio-touchlink', 'radio-diag');
    answer = null;
    for (const f of ['home.scan', 'home.measure_wifi']) for (const again of [false, true]) assert.equal((await change(f)).state, 'failed', `${f} ${again}`);
    for (const again of [false, true]) assert.equal((await yes(await change('home.search_lamps'))).state, 'failed', String(again));
    require('../src/services/homeCache').set(gw, { enabled: true });
    for (const f of ['home.open_for_alexa', 'home.reconnect_zigbee', 'home.clear_cache']) assert.equal((await yes(await change(f))).state, 'needs_attention', f);
    answer = { status: 503, body: { error: 'not_running' } };
    assert.equal((await yes(await change('home.open_for_alexa'))).state, 'failed');
    answer = { status: 202, body: {} };
    assert.equal((await change('home.scan')).state, 'done');
    assert.equal((await change('home.scan')).error, 'too_soon');
  });

  it('GateControl waits longer than the endpoint does itself', async (t) => {
    can('radio-diag', 'radio-channel', 'radio-firmware', 'radio-netmap');
    features.set(gw, { print: { enabled: true } });
    const { TIMEOUT_MS } = require('../src/services/mcp/dispatch');
    const { all } = require('../src/services/mcp/catalog/changes');
    let behind = 0;
    t.mock.method(gateways, 'mgmtCall', async (id, path, body, ms = 7000) => { behind = Math.max(behind, ms); return null; });
    for (const f of ['home.scan', 'home.find_printers', 'home.channel_advice', 'home.channel_job', 'home.radio_check', 'home.measure_wifi', 'home.radio_firmware']) {
      behind = 0;
      await change(f);
      assert.ok(behind > 0 && (all().get(f).patience || TIMEOUT_MS) >= behind + 5000, `${f}: ${behind}`);
    }
    assert.ok(all().get('home.connect_smarthome').patience > 60000 + 8000, 'the plugin alone may take a minute');
  });

  it('what a gateway cannot do is refused, unless it is switched off', async () => {
    says('radio');
    features.set(gw, { netwatch: { enabled: false, portscan: true }, inetq: { enabled: false }, print: { enabled: false } });
    for (const feature of ['network_watch', 'internet_quality', 'printing']) assert.equal((await change('home.switch', { feature, on: true })).reason, 'gateway_too_old', feature);
    assert.equal((await change('home.switch', { feature: 'port_check', on: false })).state, 'waiting');
    assert.equal((await change('home.set_cache', { on: true })).reason, 'gateway_too_old');
  });

  it('a gateway that is away: said on the page, to Claude and in the log', async () => {
    can();
    const logged = (r) => require('../src/services/mcp').log(access.id, 'de', { userId: kim.id }).find((x) => x.id === r.request).did[0].sum.key;
    for (const on of [false, true]) {
      online(on);
      const r = await change('home.switch', { feature: 'printing', on: !features.get(gw).print.enabled });
      assert.deepEqual((await seen(r.request)).notes, on ? [] : ['gateway_offline']);
      const d = await yes(r);
      assert.deepEqual([d.state, d.steps[0].result.arrived], ['done', on ? undefined : false]);
      assert.equal(logged(d) === 'mcp.did.home_later.sum', !on);
    }
    for (const l of ['de', 'en']) for (const k of ['mcp.warn.gateway_offline', 'mcp.did.home_later.sum', 'mcp.did.home_uplink_later', 'mcp.did.home_smarthome_by_hand']) assert.ok(require(`../src/i18n/${l}.json`)[k], k);
  });

  it('switching on says everything that begins with it', async () => {
    can();
    const at = async (feature) => { const r = await texts(await change('home.switch', { feature, on: true })); drop(); return r.warnings; };
    features.set(gw, { netwatch: { enabled: false, portscan: true }, inetq: { enabled: false, speedtest: '4x' } });
    assert.deepEqual([await at('network_watch'), await at('internet_quality')], [['home_sees_devices', 'home_checks_ports'], ['home_speed_4x']]);
    features.set(gw, { netwatch: { portscan: false }, inetq: { speedtest: 'hourly' } });
    assert.deepEqual([await at('network_watch'), await at('internet_quality'), await at('port_check')], [['home_sees_devices'], ['home_speed_hourly'], ['home_ports_need_watch']]);
    features.set(gw, { netwatch: { enabled: true }, inetq: { speedtest: 'off' } });
    assert.deepEqual([await at('internet_quality'), await at('port_check')], [[], ['home_checks_ports']]);
  });
});

describe('who is meant', () => {
  const place = async (r, word) => (await seen(r.request)).steps[0].texts.lines.find((l) => l.key === `mcp.line.${word}`).params;

  it('a name Claude gave stands beside the one before', async () => {
    const d = device({ name: 'Alarmanlage' });
    assert.equal((await change('home.rename_device', { device: d, name: 'Altes Radio' })).state, 'done');
    const p = await place(await change('home.forget_device', { device: d }), 'home_device');
    assert.deepEqual([p.value, p.was, typeof p.since], ['Altes Radio', 'Alarmanlage', 'string']);
    const bare = device({ hostname: 'kamera-tor' });
    await change('home.rename_device', { device: bare, name: 'Lampe' });
    assert.equal((await place(await change('home.forget_device', { device: bare }), 'home_device')).was, 'kamera-tor', 'without a name: what it was called by itself');
    w.db.prepare("UPDATE netwatch_devices SET name = 'Radio Bad' WHERE id = ?").run(d);
    drop();
    assert.equal((await place(await change('home.forget_device', { device: d }), 'home_device')).was, undefined, 'the person named it since');
    w.db.prepare("INSERT INTO gateway_ble_sensors (peer_id, mac, format, accepted, label, adv_name, reported_at) VALUES (?, ?, 'bthome', 1, 'Rauchmelder', 'ATC', 1)").run(gw, MAC);
    await change('home.rename_sensor', { sensor: MAC, name: 'Alt' });
    assert.equal((await place(await change('home.forget_sensor', { sensor: MAC }), 'sensor')).was, 'Rauchmelder');
  });

  it('asks when something else is called like that, at home or in the VPN', async () => {
    device({ name: 'Drucker' });
    device({ hostname: 'nas-keller' });
    w.db.prepare("INSERT INTO gateway_ble_sensors (peer_id, mac, format, accepted, label, reported_at) VALUES (?, ?, 'bthome', 1, 'Bad', 1)").run(gw, MAC);
    w.db.prepare("UPDATE peers SET hostname = 'buero-pc' WHERE id = ?").run(pc);
    const d = device({ name: 'Kamera' });
    for (const [name, warn] of [['drucker', 'name_twice_at_home'], ['NAS Keller', 'name_twice_at_home'], ['Bad', 'name_twice_at_home'], ['Werkstatt', 'name_like_vpn'], ['buero-pc', 'name_like_vpn']]) {
      const r = await change('home.rename_device', { device: d, name });
      assert.equal(r.state, 'waiting', name);
      assert.deepEqual((await texts(r)).warnings, [warn], name);
      drop();
    }
    assert.equal((await change('home.rename_sensor', { sensor: MAC, name: 'Drucker' })).state, 'waiting');
    w.db.prepare('UPDATE peers SET hostname = NULL WHERE id = ?').run(pc);
    drop();
    assert.equal((await change('home.rename_device', { device: d, name: 'Kamera Tor' })).state, 'done');
  });

  it('a device in the VPN gets a name of one at home: asks as well', async () => {
    areas({ home: 'alone', devices: 'alone', personal: 'ask' });
    device({ name: 'Bürolampe', hostname: 'lampe-7' });
    const other = w.peer(`laptop${++g}`, `10.8.0.${100 + (g % 100)}`);
    const rename = (name) => gc('gc_change', { steps: [{ function: 'peers.rename', params: { id: other, name } }], request_key: `key-${String(++n).padStart(8, '0')}` });
    for (const name of ['lampe-7', 'Lampe 7']) {
      const r = await rename(name);
      assert.equal(r.state, 'waiting', name);
      assert.deepEqual((await texts(r)).warnings, ['name_like_home']);
      drop();
    }
    assert.equal((await rename('ganz-anders')).state, 'done');
    const h = await gc('gc_change', { steps: [{ function: 'peers.hostname', params: { id: other, hostname: 'lampe-7' } }], request_key: `key-${String(++n).padStart(8, '0')}` });
    assert.deepEqual((await texts(h)).warnings, ['name_like_home']);
  });

  it('forgetting says which profile and pause go with the device, and holds only while they are the same', async () => {
    const dns = require('../src/services/homeDns');
    dns.setGeneral(gw, { enabled: true });
    const kid = Number(w.db.prepare("INSERT INTO users (username, display_name, password_hash, role, enabled) VALUES (?, 'Kind', 'x', 'user', 1)").run(`kid${++g}`).lastInsertRowid);
    const [theirs, direct, free] = [device({ name: 'Tablet', owner: kid }), device({ name: 'Konsole' }), device({ name: 'Radio' })];
    dns.createProfile(gw, { name: 'Kinder', users: [kid], devices: [direct] });
    const homeInternet = require('../src/services/homeInternet');
    homeInternet.pause(kid, new Date(Date.now() + 3600000).toISOString());
    const page = async (device) => { const r = await change('home.forget_device', { device }); const x = (await seen(r.request)).steps[0].texts.warnings; return { r, words: x.map((y) => y.key.slice(9)), name: (x.find((y) => y.key.endsWith('profile')) || { params: {} }).params.name }; };
    const a = await page(theirs);
    assert.deepEqual([a.words, a.name], [['device_comes_back', 'device_of_somebody', 'device_loses_profile', 'device_loses_pause', 'no_way_back'], 'Kinder']);
    assert.deepEqual((await page(direct)).words, ['device_comes_back', 'device_loses_profile', 'no_way_back']);
    const c = await page(free);
    assert.deepEqual(c.words, ['device_comes_back', 'no_way_back']);
    const shown = await seen(c.r.request);
    dns.updateProfile(gw, dns.get(gw).profiles[1].id, { devices: [direct, free] });
    await w.approve(kim, shown);
    await w.requests._idle();
    assert.equal((await gc('gc_wait', { request: c.r.request })).state, 'changed');
    assert.ok(row(free));
  });

  it('entered differently at two gateways of one home: shows both, asks, and does not promise a way back', async (t) => {
    const d = device({ name: 'A' });
    const first = gw;
    const other = (await gateways.createGateway({ name: `pi-${++g}` })).peer.id;
    t.mock.method(require('../src/services/homeNetwork'), 'homeOf', () => [first, other]);
    const add = (name, status, owner) => w.db.prepare('INSERT INTO netwatch_devices (peer_id, mac, name, status, owner_user_id, first_seen, last_seen, created_at) VALUES (?, ?, ?, ?, ?, 1, 1, 1)').run(other, row(d).mac, name, status, owner);
    add('B', 'known', kim.id);
    const r = await change('home.rename_device', { device: d, name: 'C' });
    const t1 = (await seen(r.request)).steps[0].texts;
    assert.deepEqual([t1.lines.filter((l) => l.key === 'mcp.line.entry_at').map((l) => l.params.rest.split(',')[0]), t1.warnings.map((x) => x.key.slice(9))], [['A', 'B'], ['entries_differ', 'no_way_back']]);
    assert.equal((await yes(r)).can_be_taken_back, false);
    // the same at both now: back at both
    const again = await change('home.rename_device', { device: d, name: 'E' });
    assert.equal(again.state, 'done', JSON.stringify(again));
    assert.equal((await undo(again)).state, 'done');
    assert.deepEqual(w.db.prepare('SELECT name FROM netwatch_devices WHERE mac = ?').all(row(d).mac).map((x) => x.name), ['C', 'C']);
  });

  it('without the right to read what is personal every answer is the same; what was done still goes back', async () => {
    const [plain, owned, d] = [device({ name: 'Radio' }), device({ owner: kim.id }), device({ name: 'Alt' })];
    const done = await change('home.rename_device', { device: d, name: 'Neu' });
    w.db.prepare("INSERT INTO wlan_incidents (peer_id, kind, level, started_at, updated_at) VALUES (?, 'attack', 'alarm', 1, 1)").run(gw);
    areas({ home: 'alone', personal: 'off' });
    const all = [];
    for (const id of [plain, owned, 999999]) for (const [f, more] of [['home.rename_device', { name: 'Radio' }], ['home.forget_device', {}]]) all.push(await change(f, { device: id, ...more }));
    for (const kind of ['attack', 'sensor']) all.push(await change('home.alarm_seen', { kind }));
    assert.equal(new Set(all.map((x) => JSON.stringify(x))).size, 1, JSON.stringify(all));
    assert.equal(all[0].error, 'not_available_yet');
    for (const f of ['home.rename_device', 'home.forget_device', 'home.alarm_seen']) {
      assert.equal((await gc('gc_describe', { function: f })).stage, 'not_available_yet', f);
      assert.equal((await gc('gc_find', { words: f.replace(/[._]/g, ' ') })).functions.find((x) => x.function === f).stage, 'not_available_yet', f);
    }
    assert.equal((await gc('gc_describe', { function: 'home.rename_sensor' })).stage, 'ask');
    device({ name: 'Bad' });
    w.db.prepare("INSERT INTO gateway_ble_sensors (peer_id, mac, format, accepted, label, reported_at) VALUES (?, ?, 'bthome', 1, 'Keller', 1)").run(gw, MAC);
    for (const name of ['Bad', 'Garten']) assert.equal((await change('home.rename_sensor', { sensor: MAC, name })).state, 'waiting', name);
    assert.equal((await undo(done)).state, 'done');
    assert.equal(row(d).name, 'Alt');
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
