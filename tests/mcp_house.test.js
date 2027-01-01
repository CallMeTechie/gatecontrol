'use strict';

// Address assignment, house failover, backup line and Wi-Fi guard for Claude Code (docs/feature-mcp.md „Adressen, Ausfallschutz
// und WLAN-Wächter (F5b)“): everything is checked before somebody is asked, and what leaves devices alone is said.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const HOME = '10.8.0.40';
const DAY = '2026-07-28';
const META = { 'io.modelcontextprotocol/protocolVersion': DAY, 'io.modelcontextprotocol/clientCapabilities': {} };
const IP = ['198.51.100.20', '198.51.100.21', '198.51.100.22'];
let w, kim, access, key, features, house, dhcp, wlan, gws, gw, n = 0, g = 0;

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
const lines = async (r) => (await seen(r.request)).steps[0].texts.lines.map((l) => [l.key.slice(9), ...Object.values(l.params).filter((x) => x !== undefined)].join(' '));
const texts = async (r) => { const t = (await seen(r.request)).steps[0].texts; return { lines: Object.fromEntries(t.lines.map((l) => [l.key.slice(9), l.params.word ? l.params.word.slice(9) : l.params.value])), warnings: t.warnings.map((x) => x.key.slice(9)) }; };
const warnings = async (r) => (await seen(r.request)).steps[0].texts.warnings.map((x) => x.key.slice(9));
const drop = () => w.db.prepare('DELETE FROM mcp_requests').run();
const device = (name, ip, more = {}) => Number(w.db.prepare("INSERT INTO netwatch_devices (peer_id, mac, ip, name, status, guest, first_seen, last_seen, created_at) VALUES (?, ?, ?, ?, 'known', ?, 1, ?, 1)").run(gw, `02:00:00:00:01:${String(++g).padStart(2, '0')}`, ip, name, more.guest || 0, Date.now()).lastInsertRowid);
const telemetry = (ip, more = {}) => {
  const ok = { ok: true, reason: null, hints: [] };
  return {
    gateway_version: '9.9.9', runtime: 'container', capabilities: ['netwatch', 'dns', 'failover-uplink', 'platform-check', 'dhcp', 'dhcp-ha', 'house-failover', 'house-lb', 'wlanguard', 'wlanguard-sensor'],
    lan_ip: ip, default_gateway_ip: '198.51.100.1', lan_subnets: [{ iface: 'eth0', cidr: '198.51.100.0/24', primary: true }],
    platformCheck: { failoverUplink: ok, routing: ok, vip: ok, dhcp: ok, dhcpHa: { ...ok, hook: true }, address: { ...ok, mode: 'static', evidence: ['permanent'] } },
    dhcp: { service: 'ready', mode: 'off', gen: 0, applied: 0, problem: null, state: 'idle', address: { ok: true, mode: 'static', evidence: ['permanent'], at: Date.now() } }, ...more,
  };
};
const says = (id, t, alive = 1, at = Date.now()) => w.db.prepare('UPDATE gateway_meta SET last_health = ?, alive = ?, last_seen_at = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: t }), alive, at, id);
const range = { range_start: '198.51.100.100', range_end: '198.51.100.199' };
const setDhcp = (id, patch) => features.set(id, { dhcp: patch });
const dhcpOn = (id = gw) => { setDhcp(id, { rangeStart: range.range_start, rangeEnd: range.range_end }); setDhcp(id, { stage: 'prepare' }); setDhcp(id, { stage: 'on' }); };
/** Confirmed and taken back: everything as before. */
const thereAndBack = async (f, params, look, want) => {
  const was = JSON.stringify(look());
  const d = await yes(await change(f, params));
  assert.equal(d.state, 'done', JSON.stringify(d));
  assert.deepEqual(look(), want, f);
  const back = await undo(d);
  assert.equal((await yes(back)).state, 'done', JSON.stringify(back));
  assert.equal(JSON.stringify(look()), was, `${f}: as before`);
};

before(async () => {
  w = await world();
  require('../src/services/license')._overrideForTest({ api_tokens: true, http_routes: -1, vpn_peers: -1, gateway_peers: 90, internal_dns: true });
  const gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async () => {};
  [features, house, dhcp, wlan] = ['gatewayFeatures', 'homeFailover', 'homeDhcp', 'wlanGuard'].map((x) => require(`../src/services/${x}`));
  const net = require('../src/services/homeNetwork');
  net.homeOf = (id) => (gws && gws.includes(Number(id)) ? gws.slice() : [Number(id)]);
  net.homeMap = () => new Map((gws || []).map((x) => [x, gws]));
  net.gatewayHomes = () => [gws || []];
  kim = await w.person('kim');
  const pc = w.peer('werkstatt', HOME);
  access = await w.access(kim, pc);
  key = require('../src/services/mcp/keys').issue(pc, 'demo', HOME).token;
});
after(() => w.teardown());
beforeEach(async () => {
  for (const t of ['mcp_requests', 'mcp_actions', 'netwatch_devices']) w.db.prepare(`DELETE FROM ${t}`).run();
  gws = null;
  const made = [];
  for (let i = 0; i < 3; i += 1) made.push((await require('../src/services/gateways').createGateway({ name: `pi-${++g}` })).peer.id);
  gws = made;
  gw = gws[0];
  gws.forEach((id, i) => says(id, telemetry(IP[i])));
  areas({ home: 'alone', personal: 'ask' });
  require('../src/services/mcp/grants').endAll('person');
  require('../src/services/mcp/grants').start(w.store.access(access.id), 'home', 60);
});

describe('address assignment', () => {
  const is = () => { const { rangeStart, rangeEnd, excludes, leaseNewH, dns } = dhcp.settingsOf(gw); return [rangeStart, rangeEnd, excludes.length, leaseNewH, dns]; };

  it('range, times and DNS: there and back, and what does not fit is said before anybody is asked', async () => {
    dhcpOn();
    await thereAndBack('home.dhcp_settings', { range_start: '198.51.100.60', range_end: '198.51.100.99', keep_free: '198.51.100.70, 198.51.100.80-198.51.100.85', new_hours: 6, dns: 'router' }, is, ['198.51.100.60', '198.51.100.99', 2, 6, 'router']);
    for (const [p, field, reason] of [[{ range_start: '192.0.2.1' }, 'range_start', 'range_outside'], [{ range_start: '198.51.100.10' }, 'range_start', 'self_in_range'], [{ range_start: 'x' }, 'range_start', 'invalid'], [{ dns: 'custom' }, 'dns', undefined], [{ servers: '192.0.2.1' }, 'servers', 'unknown'], [{}, 'range_start', 'missing']]) {
      const r = await change('home.dhcp_settings', p);
      assert.deepEqual([r.error, r.field === field || p.range_start === 'x', r.reason], ['params', true, reason], JSON.stringify([p, r]));
    }
    require('../src/services/homeDns').setGeneral(gw, { enabled: true });
    assert.deepEqual(await warnings(await change('home.dhcp_settings', { dns: 'router' })), ['dhcp_now', 'dhcp_dns_past_filter']);
    setDhcp(gw, { dns: 'custom', dnsServers: ['192.0.2.53'] });
    drop();
    assert.equal((await yes(await change('home.dhcp_settings', { dns: 'auto' }))).can_be_taken_back, false, 'a server of their own only the person enters');
  });

  it('prepare, switch on, switch off: who hands out addresses then, and nobody else in the home does', async () => {
    setDhcp(gw, { rangeStart: range.range_start, rangeEnd: range.range_end });
    assert.equal((await change('home.dhcp_start')).reason, 'prepare_first');
    const prepared = await yes(await change('home.dhcp_prepare'));
    assert.deepEqual([prepared.state, dhcp.settingsOf(gw).stage], ['done', 'prepare']);
    const start = await change('home.dhcp_start');
    assert.deepEqual(await warnings(start), ['dhcp_router_off', 'dhcp_depends']);
    // another one of the home has come to it meanwhile
    w.db.prepare('INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, 1) ON CONFLICT(peer_id) DO UPDATE SET settings = excluded.settings').run(gws[1], JSON.stringify(features.get(gw)));
    assert.equal((await yes(start)).state, 'changed');
    assert.equal((await change('home.dhcp_start')).reason, 'role_taken');
    features.set(gws[1], { dhcp: { stage: 'off' } });
    assert.equal((await yes(await change('home.dhcp_start'))).state, 'done');
    drop();
    const stop = await change('home.dhcp_stop');
    assert.deepEqual(await warnings(stop), ['dhcp_nobody', 'no_way_back']);
    assert.deepEqual([(await yes(stop)).can_be_taken_back, dhcp.settingsOf(gw).stage], [false, 'off']);
    const both = await gc('gc_change', { steps: [{ function: 'home.dhcp_prepare', params: { gateway: gw } }, { function: 'home.backup_line_limits', params: { gateway: gw, month_mb: 700 } }], request_key: `key-${String(++n).padStart(8, '0')}` });
    assert.equal(both.state, 'waiting', 'what cuts nobody off may stand beside something else');
  });

  it('a fixed address: there and back, two in one request, never the same twice; the rest of the list stays', async () => {
    dhcpOn();
    const [tv, cam] = [device('Fernseher', '198.51.100.120'), device('Kamera', '198.51.100.121')];
    setDhcp(gw, { reservations: [{ mac: '02:00:00:00:09:99', ip: '198.51.100.50', name: 'Drucker' }] });
    const is = () => dhcp.settingsOf(gw).reservations.map((r) => [r.name, r.ip]);
    await thereAndBack('home.dhcp_fixed', { device: tv, address: '198.51.100.51' }, is, [['Drucker', '198.51.100.50'], ['Fernseher', '198.51.100.51']]);
    assert.equal((await change('home.dhcp_fixed', { device: tv, address: '198.51.100.50' })).reason, 'duplicate_ip');
    assert.equal((await change('home.dhcp_fixed', { device: tv, address: '198.51.100.1' })).reason, 'reservation_taken');
    assert.equal((await change('home.dhcp_fixed', { device: 999999, address: '198.51.100.51' })).error, 'not_found');
    const two = (a, b) => gc('gc_change', { steps: [[tv, a], [cam, b]].map(([d, address]) => ({ function: 'home.dhcp_fixed', params: { gateway: gw, device: d, address } })), request_key: `key-${String(++n).padStart(8, '0')}` });
    assert.equal((await two('198.51.100.51', '198.51.100.51')).error, 'same_target');
    assert.equal((await yes(await two('198.51.100.51', '198.51.100.52'))).state, 'done');
    assert.equal(is().length, 3);
  });

  it('an address somebody keeps is refused, one a device has right now is named', async () => {
    dhcpOn();
    const [tab] = [device('Tablet', '198.51.100.130'), device('Kamera', '198.51.100.50')];
    assert.equal((await change('home.dhcp_fixed', { device: tab, address: IP[2] })).reason, 'reservation_gateway');
    features.writeHouse(gw, { ...features.get(gw).house, stage: 'on', vip: '198.51.100.220', members: [gw] }, {});
    assert.equal((await change('home.dhcp_fixed', { device: tab, address: '198.51.100.220' })).reason, 'reservation_house');
    const r = await change('home.dhcp_fixed', { device: tab, address: '198.51.100.50' });
    assert.ok((await lines(r)).includes('dhcp_has_now Kamera'), JSON.stringify(await lines(r)));
    assert.ok((await warnings(r)).includes('dhcp_address_used'));
    for (const [p, reason] of [[{ range_end: '198.51.100.230' }, 'house_in_range'], [{ range_start: IP[1], range_end: '198.51.100.99' }, 'gateway_in_range']]) {
      const no = await change('home.dhcp_settings', p);
      assert.deepEqual([no.field, no.reason, /keep_free/.test(no.say)], ['range_start', reason, true]);
    }
  });

  it('the first gateway is away: its partners are not touched, for one of them hands out now', async () => {
    dhcpOn();
    setDhcp(gw, { ha: { standby: gws[1], backup: gws[2] } });
    says(gw, telemetry(IP[0]), 0, Date.now() - 600000);
    for (const p of [{}, { standby: gws[2] }, { standby: gws[1] }]) assert.equal((await change('home.dhcp_partners', p)).reason, 'ha_first_offline', JSON.stringify(p));
    assert.ok(dhcp.settingsOf(gw).ha);
  });

  it('gateways that stand by, and the third one that takes over', async () => {
    dhcpOn();
    const ha = () => { const h = dhcp.settingsOf(gw).ha; return h ? [h.standby.id, h.backup ? h.backup.id : null] : null; };
    await thereAndBack('home.dhcp_partners', { standby: gws[1], backup: gws[2] }, ha, [gws[1], gws[2]]);
    assert.equal((await change('home.dhcp_partners', { standby: 999999 })).error, 'not_found');
    setDhcp(gw, { ha: { standby: gws[1], backup: gws[2] } });
    assert.deepEqual(await warnings(await change('home.dhcp_partners', {})), ['dhcp_alone_again']);
    assert.equal((await change('home.dhcp_take_over')).reason, 'ha_partners_online');
    for (const i of [0, 1]) says(gws[i], telemetry(IP[i]), 0, Date.now() - 600000);
    drop();
    const d = await yes(await change('home.dhcp_take_over'));
    assert.deepEqual([d.state, d.can_be_taken_back, dhcp.settingsOf(gws[2]).stage, dhcp.settingsOf(gw).stage], ['done', false, 'on', 'off'], JSON.stringify(d));
  });
});

describe('house failover', () => {
  const s = () => house.houseOf(gw).settings;
  const ready = () => {
    dhcpOn();
    for (const id of gws) features.set(id, { uplink: { enabled: true, router: '198.51.100.2' } });
    require('../src/services/homeDns').setGeneral(gw, { enabled: true });
    return [device('Kamera', '198.51.100.50'), device('Türgong', '198.51.100.51')];
  };

  it('set up, put devices in, on and off again; each step says what it needs', async () => {
    const [cam, gong] = ready();
    assert.equal((await change('home.house_on')).reason, 'vip_required');
    assert.equal((await change('home.house_settings', { address: '198.51.100.150' })).reason, 'vip_in_range');
    assert.equal((await yes(await change('home.house_settings', { address: '198.51.100.10', add_gateway: gws[0], month_mb: 0 }))).state, 'done');
    await thereAndBack('home.house_settings', { add_gateway: gws[1], guests: true, day_mb: 50 }, () => [s().members, s().allowGuests, s().dayLimitMb], [[gws[0], gws[1]], true, 50]);
    assert.ok((await warnings(await change('home.house_settings', { day_mb: 0 }))).includes('house_more_data'), 'no limit is more');
    await thereAndBack('home.house_devices', { device: cam, on: true }, () => s().devices.map((x) => x.name), ['Kamera']);
    for (const d of [cam, gong]) { drop(); assert.equal((await yes(await change('home.house_devices', { device: d, on: true }))).state, 'done'); }
    drop();
    const on = await change('home.house_on');
    assert.ok((await lines(on)).includes('house_device Kamera'));
    const d = await yes(on);
    assert.deepEqual([d.state, s().stage], ['done', 'on'], JSON.stringify(d));
    // while it is on the address assignment stays
    assert.equal((await change('home.dhcp_stop')).reason, 'house_is_on');
    const off = await undo(d);
    assert.ok((await warnings(off)).includes('house_off_slow'));
    assert.deepEqual([(await yes(off)).state, s().stage], ['done', 'drain']);
    drop();
    assert.ok((await warnings(await change('home.house_off', { at_once: true }))).includes('house_off_at_once'));
  });

  it('sharing the load: there and back', async () => {
    const [cam, gong] = ready();
    const macs = [cam, gong].map((id) => w.db.prepare('SELECT mac FROM netwatch_devices WHERE id = ?').get(id).mac);
    house.save(gw, { vip: '198.51.100.10', members: [gws[0], gws[1]], devices: macs });
    house.enable(gw);
    assert.equal((await change('home.house_share_on')).reason, 'vip_b_required');
    house.save(gw, { vipB: '198.51.100.11' });
    const d = await yes(await change('home.house_share_on'));
    assert.deepEqual([d.state, s().lb], ['done', 'on'], JSON.stringify(d));
    assert.equal((await yes(await undo(d))).state, 'done');
    assert.equal(s().lb, 'drain');
  });
});

describe('backup line and Wi-Fi guard', () => {
  it('limits of the backup line are no trial and come back', async () => {
    const is = () => { const u = features.get(gw).uplink; return [u.testIntervalMin, u.limitMb]; };
    await thereAndBack('home.backup_line_limits', { check_minutes: 10, month_mb: 0 }, is, [10, 0]);
  });

  it('a lower limit says that it stops the tunnel, and is refused when that would be now', async () => {
    const used = (mb, active = 'lan') => says(gw, telemetry(IP[0], { uplink: { enabled: true, state: active === 'lan' ? 'standby' : 'failover', active, bytes: { gwToday: 1, ...(mb === null ? {} : { gwMonth: mb * 1048576 }) } } }));
    used(10);
    assert.deepEqual(await warnings(await change('home.backup_line_limits', { month_mb: 300 })), ['uplink_limit_stops']);
    used(400);
    drop();
    assert.deepEqual(await warnings(await change('home.backup_line_limits', { month_mb: 300 })), ['uplink_limit_used']);
    for (const mb of [400, null]) { used(mb, 'backup'); assert.equal((await change('home.backup_line_limits', { month_mb: 300 })).reason, 'used_up', String(mb)); }
    used(400, 'backup');
    drop();
    for (const mb of [450, 900, 0]) { drop(); assert.equal((await change('home.backup_line_limits', { month_mb: mb })).state, 'waiting', String(mb)); }
  });

  it('the backup line off while devices of the house depend on it: said', async () => {
    features.set(gw, { uplink: { enabled: true, router: '198.51.100.2' } });
    assert.ok(!(await warnings(await change('home.backup_line', { on: false }))).includes('uplink_off_house'));
    features.writeHouse(gw, { ...features.get(gw).house, stage: 'on', vip: '198.51.100.220', members: [gw] }, {});
    drop();
    for (const stage of ['on', 'drain']) { drop(); features.writeHouse(gw, { ...features.get(gw).house, stage }, {}); assert.ok((await warnings(await change('home.backup_line', { on: false }))).includes('uplink_off_house'), stage); }
  });

  it('the guard: on and off; a second one of the home goes off and is named, then there is no way back', async () => {
    const is = () => { const x = features.get(gw).wlanguard; return [x.enabled, x.minDown]; };
    await thereAndBack('home.wlan_guard_switch', { on: true, alarm_from: 3 }, is, [true, 3]);
    features.set(gws[1], { wlanguard: { enabled: true } });
    const r = await change('home.wlan_guard_switch', { on: true });
    assert.ok((await lines(r)).some((x) => x.startsWith('wlan_other_off')));
    assert.deepEqual([(await yes(r)).can_be_taken_back, features.get(gws[1]).wlanguard.enabled], [false, false]);
    assert.deepEqual(await warnings(await change('home.wlan_guard_switch', { on: false })), ['wlan_no_alarm']);
  });

  it('a watched device keeps the others as they are; the sensor', async () => {
    const [a, b] = [device('Gong', '198.51.100.50'), device('Kamera', '198.51.100.51')];
    const mac = w.db.prepare('SELECT mac FROM netwatch_devices WHERE id = ?').get(a).mac;
    features.set(gw, { wlanguard: { devices: [{ mac, tolerance: 'long' }] } });
    const was = features.get(gw).wlanguard.devices[0];
    assert.equal((await yes(await change('home.wlan_guard_device', { device: b, on: true }))).state, 'done');
    assert.deepEqual([features.get(gw).wlanguard.devices.length, features.get(gw).wlanguard.devices[0]], [2, was]);
    const sensor = () => { const x = features.get(gw).wlanguard.sensor; return [x.enabled, x.sensitivity, x.channel]; };
    await thereAndBack('home.wlan_sensor', { on: true, sensitivity: 'high', channel: 11 }, sensor, [true, 'high', 11]);
    assert.equal((await change('home.wlan_sensor', { channel: 15 })).reason, 'invalid');
  });

  it('without „persönlich“ nobody learns which devices are there', async () => {
    dhcpOn();
    const d = device('Kamera', '198.51.100.50');
    areas({ home: 'alone', personal: 'off' });
    const out = [];
    for (const x of [d, 999999]) for (const [f, p] of [['home.dhcp_fixed', { address: '198.51.100.51' }], ['home.house_devices', { on: true }], ['home.wlan_guard_device', { on: true }]]) out.push(await change(f, { device: x, ...p }));
    assert.equal(new Set(out.map((x) => JSON.stringify(x))).size, 1, JSON.stringify(out));
    assert.equal(out[0].error, 'not_available_yet');
    // an address a device has, and one nobody has: the same answer, and the page says it
    const got = [];
    for (const address of ['198.51.100.50', '198.51.100.49']) { drop(); const r = await change('home.house_settings', { address }); got.push(r); if (address.endsWith('.50')) assert.ok((await warnings(r)).includes('house_address_used')); }
    assert.deepEqual(got.map((x) => x.state), ['waiting', 'waiting']);
    // with something else that is surely wrong, both ways round: always that one, whoever has the other address
    const both = async (params) => { drop(); return change('home.house_settings', params); };
    for (const wrong of ['203.0.113.7', 'x', '198.51.100.255']) for (const [a, b] of [['address', 'second_address'], ['second_address', 'address']]) {
      const said = [];
      for (const ip of ['198.51.100.50', '198.51.100.49']) said.push(JSON.stringify(await both({ [a]: ip, [b]: wrong })));
      assert.equal(said[0], said[1], `${a} ${wrong}`);
      assert.match(said[0], /"error":"params"/);
    }
    features.writeHouse(gw, { ...features.get(gw).house, stage: 'on', vip: '198.51.100.220', members: [gw] }, {});
    const last = [];
    for (const ip of ['198.51.100.50', '198.51.100.49']) last.push(JSON.stringify(await both({ second_address: ip, remove_gateway: gw })));
    assert.equal(last[0], last[1]);
    assert.match(last[0], /members_required/);
    features.writeHouse(gw, { ...features.get(gw).house, stage: 'off', vip: '', members: [] }, {});
    const guest = device('Handy Besuch', '198.51.100.60', { guest: 1 });
    house.save(gw, { allowGuests: true, devices: [w.db.prepare('SELECT mac FROM netwatch_devices WHERE id = ?').get(guest).mac] });
    drop();
    const g1 = await change('home.house_settings', { guests: false });
    assert.ok((await warnings(g1)).includes('house_guest_inside'));
    assert.equal((await yes(g1)).state, 'failed');
    areas({ home: 'alone', personal: 'ask' });
    require('../src/services/mcp/grants').endAll('person');
    require('../src/services/mcp/grants').start(w.store.access(access.id), 'home', 60);
    assert.equal((await change('home.house_settings', { guests: false })).reason, 'guest_device');
  });
});
