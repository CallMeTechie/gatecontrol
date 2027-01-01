'use strict';

// The DNS filter and the TVs of a home for Claude Code (docs/feature-mcp.md „Werbefilter und Haushalt (F5a)“): everything asks,
// the page says what becomes looser, and what cannot be put back is called that.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const HOME = '10.8.0.40';
const DAY = '2026-07-28';
const META = { 'io.modelcontextprotocol/protocolVersion': DAY, 'io.modelcontextprotocol/clientCapabilities': {} };
let w, kim, pc, access, key, gateways, sent, answer, dns, n = 0, g = 0;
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
const lines = async (r) => (await seen(r.request)).steps[0].texts.lines.map((l) => [l.key.slice(9), ...Object.values(l.params).filter((x) => x !== undefined)].join(' '));
const texts = async (r) => { const t = (await seen(r.request)).steps[0].texts; return { lines: Object.fromEntries(t.lines.map((l) => [l.key.slice(9), l.params.word ? l.params.word.slice(9) : l.params.value])), warnings: t.warnings.map((x) => x.key.slice(9)) }; };
const device = (more = {}) => {
  const d = { mac: `02:00:00:00:00:${String(++g).padStart(2, '0')}`, name: null, hostname: 'fernseher', status: 'known', owner: null, presence: 0, ...more };
  return Number(w.db.prepare('INSERT INTO netwatch_devices (peer_id, mac, name, hostname, status, owner_user_id, presence, first_seen, last_seen, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 1)').run(gw, d.mac, d.name, d.hostname, d.status, d.owner, d.presence).lastInsertRowid);
};
const row = (id) => w.db.prepare('SELECT * FROM netwatch_devices WHERE id = ?').get(id);
const says = (...c) => w.db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: c, radio: { stack: 'deconz' } } }), gw);
const can = (...c) => says('radio', 'netwatch', 'inetq', 'print', 'dns', ...c);
const drop = () => w.db.prepare('DELETE FROM mcp_requests').run();

before(async () => {
  w = await world();
  require('../src/services/mcp/functions')._setForTest([]);
  require('../src/services/license')._overrideForTest({ api_tokens: true, http_routes: -1, vpn_peers: -1, gateway_peers: 40, gateway_http_targets: -1, internal_dns: true });
  gateways = require('../src/services/gateways');
  dns = require('../src/services/homeDns');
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

const warnings = async (r) => (await texts(r)).warnings;
const KIDS = { name: 'Kinder', lists: ['ads', 'adult'], safeSearch: true, deny: ['boese.example.com'], schedules: [{ days: [1, 2, 3, 4, 5], from: '20:00', to: '07:00', block: 'all' }] };
/** Confirmed, tried out at the gateway and kept with „Passt so“. */
const kept = async (r) => {
  const trials = require('../src/services/netTrial');
  assert.equal(r.state, 'waiting', JSON.stringify(r));
  await w.approve(kim, await seen(r.request));
  for (let i = 0; i < 200 && !(trials.running() || {}).until; i += 1) await new Promise((ok) => { setTimeout(ok, 10); });
  trials.gatewayHas(gw);
  trials.keep(trials.running().id, { userId: kim.id, ip: '203.0.113.9' });
  await w.requests._idle();
  return gc('gc_wait', { request: r.request });
};
const human = (name) => Number(w.db.prepare("INSERT INTO users (username, display_name, password_hash, role, enabled) VALUES (?, ?, 'x', 'user', 1)").run(`u${++g}`, name).lastInsertRowid);
/** The filter of this gateway as it is, for „everything as before“. */
const all = () => JSON.stringify(dns.get(gw));
/** Confirmed, and taken back again: everything as before. */
const thereAndBack = async (f, params, check) => {
  const was = all();
  const d = await yes(await change(f, params));
  assert.equal(d.state, 'done', JSON.stringify(d));
  check(dns.get(gw));
  const back = await undo(d);
  assert.equal(back.state, 'waiting', JSON.stringify(back));
  assert.equal((await yes(back)).state, 'done');
  assert.equal(all(), was, `${f}: everything as before`);
};

describe('the filter', () => {
  it('on and off: alone in its request, says what ends with it, and goes back', async () => {
    can();
    dns.setGeneral(gw, { enabled: true });
    const mia = human('Mia');
    device({ owner: mia });
    dns.createProfile(gw, { ...KIDS, users: [mia] });
    require('../src/services/homeInternet').pause(mia, new Date(Date.now() + 3600000).toISOString());
    const r = await change('home.dns_switch', { on: false });
    assert.deepEqual(await warnings(r), ['trial_first', 'trial_gateway', 'dns_off_names', 'dns_off_lists', 'dns_off_profiles', 'dns_off_pauses']);
    const l = await lines(r);
    for (const x of ['profile_ends Kinder', 'pause_ends Mia', 'no_longer_blocked mcp.word.dns_what ads,malware']) assert.ok(l.includes(x), `${x}: ${l}`);
    drop();
    const both = await gc('gc_change', { steps: [{ function: 'home.dns_switch', params: { gateway: gw, on: false } }, { function: 'home.dns_exceptions', params: { gateway: gw, add: 'a.example.com' } }], request_key: `key-${String(++n).padStart(8, '0')}` });
    assert.equal(both.error, 'alone');
    const was = all();
    const d = await kept(await change('home.dns_switch', { on: false }));
    assert.deepEqual([d.state, dns.get(gw).enabled], ['done', false], JSON.stringify(d));
    assert.equal((await kept(await undo(d))).state, 'done');
    assert.equal(all(), was, 'everything as before');
    assert.equal((await change('home.dns_switch', { on: true })).error, 'no_change');
  });

  it('a pause that begins while it waits ends the request', async () => {
    can();
    dns.setGeneral(gw, { enabled: true });
    const tom = human('Tom');
    device({ owner: tom });
    const r = await change('home.dns_switch', { on: false });
    const shown = await seen(r.request);
    require('../src/services/homeInternet').pause(tom, new Date(Date.now() + 3600000).toISOString());
    await w.approve(kim, shown);
    await w.requests._idle();
    assert.equal((await gc('gc_wait', { request: r.request })).state, 'changed');
    assert.equal(dns.get(gw).enabled, true);
  });

  it('provider, recording, fallback and names: only two providers, and a server of their own is not given back', async () => {
    can();
    dns.setGeneral(gw, { enabled: true });
    assert.equal((await change('home.dns_settings', {})).field, 'provider');
    for (const provider of ['custom', 'https://dns.example.com/q']) assert.equal((await change('home.dns_settings', { provider })).field, 'provider');
    for (const more of [{ url: 'https://x.example.com' }, { upstream: {} }]) assert.equal((await change('home.dns_settings', { provider: 'cloudflare', ...more })).reason, 'unknown');
    const r = await change('home.dns_settings', { provider: 'cloudflare', record: true, fallback_router: false, vpn_names: true });
    assert.deepEqual(await warnings(r), ['dns_provider_sees', 'dns_quad9_blocks', 'dns_records', 'dns_fallback_off']);
    drop();
    await thereAndBack('home.dns_settings', { provider: 'cloudflare', record: true, fallback_router: false, vpn_names: true }, (s) => assert.deepEqual([s.upstream.provider, s.logQueries, s.upstream.fallbackRouter, s.vpnNames], ['cloudflare', true, false, true]));
    dns.setGeneral(gw, { upstream: { provider: 'custom', url: 'https://dns.example.com/q' } });
    const own = await change('home.dns_settings', { provider: 'quad9' });
    assert.ok((await lines(own)).includes('dns_provider_was https://dns.example.com/q'));
    for (const x of ['dns_own_blocks', 'no_way_back']) assert.ok((await warnings(own)).includes(x), x);
    assert.equal((await yes(own)).can_be_taken_back, false);
  });

  it('exceptions: each is shown, goes for children and pauses as well, and only what was added goes again', async () => {
    can();
    dns.setGeneral(gw, { enabled: true, allowAll: ['alt.example.com', 'bleibt.example.com'] });
    for (const add of ['kein name', 'http://x.example.com/a', '*', Array.from({ length: 21 }, (_, i) => `a${i}.example.com`).join(',')]) assert.equal((await change('home.dns_exceptions', { add })).field, 'add', add.slice(0, 20));
    const r = await change('home.dns_exceptions', { add: 'Neu.example.com, bleibt.example.com, *.de', remove: 'alt.example.com, fehlt.example.com' });
    assert.deepEqual((await lines(r)).slice(1), ['always_open *.de', 'always_open neu.example.com', 'no_longer_open alt.example.com']);
    assert.deepEqual(await warnings(r), ['dns_open_for_all', 'dns_wide']);
    drop();
    await thereAndBack('home.dns_exceptions', { add: 'neu.example.com,bleibt.example.com', remove: 'alt.example.com' }, (s) => assert.deepEqual(s.allowAll, ['bleibt.example.com', 'neu.example.com']));
    assert.equal((await change('home.dns_exceptions', { add: 'bleibt.example.com' })).error, 'no_change');
  });

  it('the standard profile: what is open afterwards is spelled out, stricter is not called looser', async () => {
    can();
    dns.setGeneral(gw, { enabled: true });
    dns.updateProfile(gw, 'default', { lists: ['ads', 'malware'], safeSearch: true, deny: ['x.example.com'], schedules: KIDS.schedules });
    const loose = await change('home.dns_standard', { block: 'ads', safe_search: false, times: 'mon-fri 21:00-07:00 all', deny_remove: 'x.example.com', allow_add: 'y.example.com' });
    const l = await lines(loose);
    for (const x of ['no_longer_blocked mcp.word.dns_what malware', 'no_longer_blocked mcp.word.safe_search', 'free_then mcp.word.time_free 20:00–21:00 1,2,3,4,5 ', 'no_longer_blocked x.example.com', 'always_open y.example.com']) assert.ok(l.includes(x), `${x}: ${JSON.stringify(l)}`);
    assert.deepEqual(await warnings(loose), ['dns_standard_for', 'dns_looser', 'dns_open_in_pause']);
    drop();
    const strict = await change('home.dns_standard', { block: 'ads,malware,adult', times: 'mon-sun 19:00-07:00 all', deny_add: 'z.example.com' });
    assert.deepEqual(await warnings(strict), ['dns_standard_for']);
    drop();
    await thereAndBack('home.dns_standard', { block: 'none', safe_search: false, times: 'sat,sun 22:00-08:00 social+games', deny_remove: 'x.example.com', allow_add: 'y.example.com' }, (s) => {
      const p = s.profiles[0];
      assert.deepEqual([p.lists, p.safeSearch, p.deny, p.allow, p.schedules.map((x) => [x.days, x.from, x.to, x.categories])], [[], false, [], ['y.example.com'], [[[6, 7], '22:00', '08:00', ['social', 'games']]]]);
    });
    for (const times of ['abends', 'mon 20:00-20:00 all', 'mon 20:00-21:00 alles']) assert.equal((await change('home.dns_standard', { times })).field, 'times', times);
    assert.equal((await change('home.dns_standard', { block: 'ads,foo' })).field, 'block');
  });

  it('a time with exceptions of its own keeps them while it stays, and is not given back when it goes', async () => {
    can();
    dns.updateProfile(gw, 'default', { schedules: [{ ...KIDS.schedules[0], allowAlways: ['schule.example.com'] }] });
    await thereAndBack('home.dns_standard', { times: 'mon-fri 20:00-07:00 all; sat 22:00-08:00 video' }, (s) => assert.deepEqual(s.profiles[0].schedules[0].allowAlways, ['schule.example.com']));
    const r = await change('home.dns_standard', { times: 'none' });
    assert.ok((await lines(r)).includes('time_exception_gone schule.example.com'));
    assert.ok((await warnings(r)).includes('no_way_back'));
  });

  it('says when the filter is off, and refuses a gateway that cannot filter', async () => {
    can();
    assert.ok((await warnings(await change('home.dns_exceptions', { add: 'a.example.com' }))).includes('dns_is_off'));
    says('netwatch');
    for (const [f, p] of [['home.dns_switch', { on: true }], ['home.dns_exceptions', { add: 'b.example.com' }]]) assert.equal((await change(f, p)).reason, 'gateway_too_old', f);
  });
});

describe('profiles', () => {
  it('made, changed, renamed, deleted: with the people in it, and the way back', async () => {
    can();
    dns.setGeneral(gw, { enabled: true });
    const mia = human('Mia');
    const tablet = device({ name: 'Tablet' });
    const made = await yes(await change('home.profile_add', { profile: 'Kinder', block: 'ads,adult', safe_search: true, times: 'mon-fri 20:00-07:00 all' }));
    assert.equal(made.state, 'done', JSON.stringify(made));
    const again = await undo(made);
    assert.deepEqual([again.state, (await seen(again.request)).steps[0].function], ['waiting', 'home.profile_delete'], JSON.stringify(again));
    drop();
    assert.equal((await change('home.profile_add', { profile: 'kinder' })).reason, 'taken');
    assert.equal((await change('home.profile_change', { profile: 'Fehlt', block: 'ads' })).error, 'not_found');
    const join = await change('home.profile_change', { profile: 'Kinder', add_person: mia, add_device: tablet });
    const l = await lines(join);
    assert.ok(l.includes('profile_joins Mia') && l.includes('profile_joins Tablet'), JSON.stringify(l));
    // malware is blocked for everybody, but not in this profile
    assert.ok(l.includes('no_longer_blocked mcp.word.dns_what malware') && (await warnings(join)).includes('dns_looser'));
    drop();
    await thereAndBack('home.profile_change', { profile: 'Kinder', name: 'Jugend', add_person: mia, add_device: tablet, times: 'none' }, (s) => assert.deepEqual([s.profiles[1].name, s.profiles[1].users, s.profiles[1].devices, s.profiles[1].schedules], ['Jugend', [mia], [tablet], []]));
    dns.updateProfile(gw, dns.get(gw).profiles[1].id, { users: [mia], devices: [tablet] });
    const gone = await change('home.profile_delete', { profile: 'Kinder' });
    const g1 = await lines(gone);
    for (const x of ['profile_member Mia', 'profile_member Tablet', 'free_then mcp.word.time_free 20:00–07:00 1,2,3,4,5 ']) assert.ok(g1.includes(x), `${x}: ${JSON.stringify(g1)}`);
    assert.deepEqual(await warnings(gone), ['profile_member_standard', 'dns_looser', 'no_way_back']);
    assert.equal((await yes(gone)).can_be_taken_back, false);
    assert.equal(dns.get(gw).profiles.length, 1);
  });

  it('nobody is in two profiles, and only people and devices that are there', async () => {
    can();
    const mia = human('Mia');
    dns.createProfile(gw, { name: 'Kinder', users: [mia] });
    dns.createProfile(gw, { name: 'Gäste' });
    const r = await change('home.profile_change', { profile: 'Gäste', add_person: mia });
    assert.deepEqual([r.reason, r.profile], ['in_other_profile', 'Kinder']);
    for (const p of [{ add_person: 999999 }, { add_device: 999999 }]) assert.equal((await change('home.profile_change', { profile: 'Gäste', ...p })).error, 'not_found');
    assert.equal((await change('home.profile_change', { profile: 'Gäste', name: 'kinder' })).reason, 'taken');
  });

  it('one that VPN devices follow as well says so, and a home with two gateways is one place', async (t) => {
    can();
    const first = gw;
    const other = (await gateways.createGateway({ name: `pi-${++g}` })).peer.id;
    t.mock.method(require('../src/services/homeNetwork'), 'homeOf', () => [first, other]);
    const x = dns.createProfile(gw, { name: 'Kinder', lists: ['adult'] });
    t.mock.method(require('../src/services/vpnDns'), 'homes', () => [{ gateways: [{ peerId: first }, { peerId: other }], profiles: [{ id: x.id, linkedTo: 'p1' }] }]);
    for (const [f, p, word] of [['home.profile_change', { block: 'none' }, 'dns_shared_vpn'], ['home.profile_delete', {}, 'dns_shared_ends']]) {
      const all = await warnings(await change(f, { profile: 'Kinder', ...p }));
      assert.ok(all.includes(word) && all.includes('dns_whole_home'), `${f}: ${all}`);
      drop();
    }
    t.mock.method(require('../src/services/vpnDns'), 'homes', () => [{ gateways: [{ peerId: first }], profiles: [{ id: 'default', linkedTo: 'default' }] }]);
    assert.ok((await warnings(await change('home.dns_standard', { block: 'none' }))).includes('dns_shared_vpn'));
  });

  it('gateways of a home that differ in anything are not touched, also when it begins while the person is asked', async (t) => {
    can();
    const [first, other] = [gw, (await gateways.createGateway({ name: `pi-${++g}` })).peer.id];
    t.mock.method(require('../src/services/homeNetwork'), 'homeOf', () => [first, other]);
    dns.createProfile(gw, KIDS);
    dns.setGeneral(gw, { enabled: true });
    const done = await yes(await change('home.dns_exceptions', { add: 'vorher.example.com' }));
    const waiting = await change('home.dns_exceptions', { add: 'a.example.com' });
    const was = { ...dns.get(other), profiles: [dns.get(other).profiles[0]] };
    w.db.prepare('UPDATE gateway_dns SET settings = ? WHERE peer_id = ?').run(JSON.stringify(was), other);
    const before = [dns.get(first), dns.get(other)];
    // alike before: only a moment. Never alike: a person says which one holds
    const settings = require('../src/services/settings');
    settings.set('home_choice', JSON.stringify({ agreed: [{ ids: [first, other], at: Date.now() + 60000 }] }));
    assert.equal((await yes(waiting)).state, 'changed');
    assert.equal((await undo(done)).error, 'home_differs');
    for (const [f, p] of [['home.dns_switch', { on: false }], ['home.dns_settings', { provider: 'cloudflare' }], ['home.dns_exceptions', { add: 'b.example.com' }], ['home.dns_standard', { block: 'none' }],
      ['home.profile_add', { profile: 'Neu' }], ['home.profile_change', { profile: 'Kinder', block: 'none' }], ['home.profile_delete', { profile: 'Kinder' }]]) for (const agreed of [[{ ids: [first, other], at: Date.now() + 60000 }], []]) { settings.set('home_choice', JSON.stringify({ agreed })); assert.equal((await change(f, p)).error, agreed.length ? 'home_differs' : 'home_choice', f); }
    assert.equal((await undo(done)).error, 'home_choice');
    assert.deepEqual([dns.get(first), dns.get(other)], before);
  });

  it('a gateway of the home that is away: said, although the named one is there', async (t) => {
    can();
    const [first, other] = [gw, (await gateways.createGateway({ name: `pi-${++g}` })).peer.id];
    t.mock.method(require('../src/services/homeNetwork'), 'homeOf', () => [first, other]);
    const on = (id, yesNo) => w.db.prepare('UPDATE gateway_meta SET alive = ?, last_seen_at = 1 WHERE peer_id = ?').run(yesNo, id);
    on(first, 1);
    on(other, 0);
    const r = await change('home.dns_exceptions', { add: 'a.example.com' });
    const notes = (await kim.get(`/api/v1/mcp/requests/${r.request}`).expect(200)).body.request.notes;
    assert.ok(JSON.stringify(notes).includes('gateway_offline_other'), JSON.stringify(notes));
    assert.equal((await yes(r)).steps[0].result.arrived, false);
    on(other, 1);
    assert.equal((await yes(await change('home.dns_exceptions', { add: 'b.example.com' }))).steps[0].result.arrived, undefined);
  });

  it('a device is compared with the rules it really had, and with those it really gets', async () => {
    can();
    const lea = human('Lea');
    const tab = device({ owner: lea, name: 'Tablet' });
    dns.updateProfile(gw, 'default', { lists: [] });
    dns.createProfile(gw, { ...KIDS, users: [lea] });
    dns.createProfile(gw, { name: 'Gäste', lists: ['ads'] });
    const r = await change('home.profile_change', { profile: 'Gäste', add_device: tab });
    const l = await lines(r);
    for (const x of ['profile_so_far Tablet Kinder', 'no_longer_blocked mcp.word.dns_what adult', 'free_then mcp.word.time_free 20:00–07:00 1,2,3,4,5 ']) assert.ok(l.includes(x), `${x}: ${JSON.stringify(l)}`);
    assert.ok((await warnings(r)).includes('dns_looser'));
    await yes(r);
    const back = await change('home.profile_change', { profile: 'Gäste', remove_device: tab });
    assert.ok((await lines(back)).includes('profile_then Tablet Kinder'));
    assert.deepEqual(await warnings(back), ['dns_is_off'], 'stricter, and not the standard profile');
    await yes(back);
    // deleted: whoever is in it directly follows the profile of their person
    dns.updateProfile(gw, dns.get(gw).profiles[2].id, { devices: [tab] });
    assert.ok((await lines(await change('home.profile_delete', { profile: 'Gäste' }))).includes('profile_then Tablet Kinder'));
  });

  it('a profile Claude renamed is shown with the name it had', async () => {
    can();
    dns.createProfile(gw, { name: 'Kinder', lists: ['adult'] });
    assert.equal((await yes(await change('home.profile_change', { profile: 'Kinder', name: 'Alte Regeln' }))).state, 'done');
    const r = await change('home.profile_delete', { profile: 'Alte Regeln' });
    const p = (await seen(r.request)).steps[0].texts.lines.find((l) => l.key === 'mcp.line.profile').params;
    assert.deepEqual([p.value, p.was], ['Alte Regeln', 'Kinder']);
  });

  it('without the right to read what is personal every answer is the same', async () => {
    can();
    const mia = human('Mia');
    dns.createProfile(gw, { name: 'Kinder', users: [mia] });
    areas({ home: 'alone', personal: 'off' });
    const out = [];
    for (const profile of ['Kinder', 'Fehlt']) for (const [f, p] of [['home.profile_add', {}], ['home.profile_change', { add_person: mia }], ['home.profile_delete', {}]]) out.push(await change(f, { profile, ...p }));
    for (const tv of [1, 999999]) out.push(await gc('gc_change', { steps: [{ function: 'home.tv_sign_out', params: { tv } }], request_key: `key-${String(++n).padStart(8, '0')}` }));
    assert.equal(new Set(out.map((x) => JSON.stringify(x))).size, 1, JSON.stringify(out));
    assert.equal(out[0].error, 'not_available_yet');
    // the rest asks, never alone, and does not tell beforehand that it is like that already
    for (const [f, yesNo] of [['home.dns_exceptions', [{ add: 'a.example.com' }, { remove: 'b.example.com' }]], ['home.dns_standard', [{ block: 'none' }, { block: dns.get(gw).profiles[0].lists.join(',') }]], ['home.dns_settings', [{ provider: 'cloudflare' }, { provider: 'quad9' }]]]) {
      const got = [];
      for (const p of yesNo) {
        drop();
        const r = await change(f, p);
        const d = await yes(r);
        got.push(JSON.stringify([r, d]).replaceAll(r.request, '').replace(/"expires_at":"[^"]*"/, ''));
      }
      assert.equal(got[0], got[1], f);
    }
    drop();
    assert.ok((await lines(await change('home.dns_exceptions', { remove: 'b.example.com' }))).includes('filter_stays mcp.word.like_that_already'));
  });
});

describe('TVs', () => {
  const plain = (f, params = {}) => gc('gc_change', { steps: [{ function: f, params }], request_key: `key-${String(++n).padStart(8, '0')}` });
  const tv = (user, name) => {
    const p = w.peer(name, `10.8.1.${++g}`);
    w.db.prepare("UPDATE peers SET client_platform = 'android-tv', user_id = ? WHERE id = ?").run(user, p);
    return Number(w.db.prepare("INSERT INTO api_tokens (name, token_hash, scopes, user_id, peer_id) VALUES (?, ?, '[\"client\"]', ?, ?)").run(name, `tv${g}`, user, p).lastInsertRowid);
  };
  const role = (id) => w.db.prepare('SELECT device_role FROM api_tokens WHERE id = ?').get(id).device_role;
  const household = () => require('../src/services/household');

  it('the rule: off and on again while nothing turns; else every TV is named and there is no way back', async () => {
    const off = await yes(await plain('home.tv_rule', { on: false }));
    assert.deepEqual([off.state, household().tvEnabled()], ['done', false]);
    assert.equal((await yes(await undo(off))).state, 'done');
    assert.equal(household().tvEnabled(), true);
    household().setTvEnabled(false);
    const sam = human('Sam');
    const [hers, his] = [tv(kim.id, 'tv-kim'), tv(sam, 'tv-sam')];
    assert.equal((await plain('home.tv_rule', { on: true })).reason, 'own_device');
    w.db.prepare('DELETE FROM api_tokens WHERE id = ?').run(hers);
    const r = await plain('home.tv_rule', { on: true });
    assert.ok((await lines(r)).some((x) => x.startsWith('tv_turns tv-sam')));
    assert.deepEqual(await warnings(r), ['tv_new_household', 'tv_loses_person', 'tv_back_by_hand', 'no_way_back']);
    const d = await yes(r);
    assert.deepEqual([d.state, d.can_be_taken_back, role(his)], ['done', false, 'household']);
  });

  it('one TV: to the household, not an own one of the person, not another device', async () => {
    household().setTvEnabled(false);
    const [mine, his] = [tv(kim.id, 'tv-kim2'), tv(human('Ben'), 'tv-ben')];
    assert.equal((await plain('home.tv_to_household', { tv: mine })).reason, 'own_device');
    const phone = Number(w.db.prepare("INSERT INTO api_tokens (name, token_hash, scopes, user_id, peer_id) VALUES ('handy', 'h1', '[\"client\"]', ?, ?)").run(human('Ida'), w.peer('handy-ida', `10.8.1.${++g}`)).lastInsertRowid);
    assert.equal((await plain('home.tv_to_household', { tv: phone })).error, 'not_found');
    const d = await yes(await plain('home.tv_to_household', { tv: his }));
    assert.deepEqual([d.state, role(his), d.can_be_taken_back], ['done', 'household', false]);
    assert.equal((await plain('home.tv_to_household', { tv: his })).error, 'no_change');
  });

  it('says what stays reachable from the TV, what goes with the person, and which filter of the VPN holds then', async (t) => {
    household().setTvEnabled(false);
    w.db.prepare('DELETE FROM api_tokens WHERE user_id = ?').run(kim.id);
    const lea = human('Lea');
    const box = tv(lea, 'tv-lea2');
    const peer = w.db.prepare('SELECT peer_id FROM api_tokens WHERE id = ?').get(box).peer_id;
    const route = (domain, users) => Number(w.db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, external_enabled, route_type, https_enabled, acl_enabled, acl_people, user_ids) VALUES (?, '10.8.0.60', 80, 1, 0, 'http', 1, 1, 1, ?)").run(domain, users).lastInsertRowid);
    w.db.prepare('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)').run(route('geraet.example.com', null), peer);
    route('person.example.com', JSON.stringify([lea]));
    const vpn = require('../src/services/vpnDns');
    const s = vpn.get();
    t.mock.method(vpn, 'get', () => ({ ...s, enabled: true, profiles: [{ ...s.profiles[0], lists: ['ads'] }, { ...s.profiles[0], id: 'kinder', name: 'Kinder', lists: ['ads', 'adult'], users: [lea] }] }));
    for (const [f, p] of [['home.tv_to_household', { tv: box }], ['home.tv_rule', { on: true }]]) {
      const r = await plain(f, p);
      const l = await lines(r);
      for (const x of ['tv_keeps geraet.example.com', 'tv_loses person.example.com', 'vpn_filter_was Kinder', 'no_longer_blocked mcp.word.dns_what adult']) assert.ok(l.includes(x), `${x}: ${JSON.stringify(l)}`);
      for (const x of ['tv_keeps_open', 'dns_looser']) assert.ok((await warnings(r)).includes(x), x);
      drop();
    }
    const d = await yes(await plain('home.tv_to_household', { tv: box }));
    assert.equal(d.state, 'done');
    // what was said is what holds
    const access = require('../src/services/groupAccess');
    const inside = (domain) => access.aclPeers(w.db.prepare('SELECT * FROM routes WHERE domain = ?').get(domain)).some((x) => x.peerId === peer);
    assert.deepEqual([inside('geraet.example.com'), inside('person.example.com')], [true, false]);
    assert.equal(vpn.resolve(vpn.get()).find((x) => x.peerId === peer).profileId, 'default');
  });

  it('without „Nachsehen“ nobody learns whose a TV is', async () => {
    household().setTvEnabled(false);
    const ids = [tv(kim.id, 'tv-kim3'), tv(human('Ute'), 'tv-ute'), 999999];
    areas({ home: 'alone', read: 'off' });
    const out = [];
    for (const id of ids) out.push(await plain('home.tv_to_household', { tv: id }));
    for (const on of [true, false]) out.push(await plain('home.tv_rule', { on }));
    assert.deepEqual([...new Set(out.map((x) => x.error))], ['refused']);
    assert.equal(new Set(out.map((x) => JSON.stringify(x))).size, 1, JSON.stringify(out));
  });

  it('nobody hears whether somebody is signed in on a TV, also with the right to see who is at home', async () => {
    const box = tv(human('Lea'), 'tv-lea');
    household().makeHousehold(box);
    const now = Date.now();
    const signIn = (user) => w.db.prepare("INSERT INTO household_sessions (token_id, user_id, hash, via, created_at, expires_at, last_used_at) VALUES (?, ?, ?, 'pin', ?, ?, ?)").run(box, user, `s${++g}`, now, now + 3600000, now);
    const all = [await plain('home.tv_sign_out', { tv: 999999 }), await plain('home.tv_sign_out', { tv: box })];
    for (const user of [kim.id, human('Nora')]) { w.db.prepare('DELETE FROM household_sessions').run(); signIn(user); all.push(await plain('home.tv_sign_out', { tv: box })); }
    assert.equal(new Set(all.map((x) => JSON.stringify(x))).size, 1, JSON.stringify(all));
    assert.equal(all[0].error, 'not_available_yet');
    assert.equal((await gc('gc_describe', { function: 'home.tv_sign_out' })).stage, 'not_available_yet');
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM household_sessions WHERE ended_at IS NULL').get().n, 1);
  });
});

describe('What is looser', () => {
  const { looser, wide } = require('../src/services/mcp/catalog/changes/looser');
  const time = (from, to, allowAlways = []) => ({ days: [1, 2], from, to, block: 'all', categories: [], allowAlways });
  const rules = (schedules) => ({ lists: [], safeSearch: false, allow: [], deny: [], schedules });

  it('an exception of one time counts only when no other time blocks there as well', () => {
    const free = (a, b) => looser(rules(a), rules(b)).lines.map(([, v]) => v.to);
    const own = time('20:00', '07:00', ['a.example.com']);
    assert.deepEqual(free([own, time('21:00', '06:00')], [own]), ['21:00–06:00: a.example.com']);
    assert.deepEqual(free([own], [own]), []);
    assert.deepEqual(free([own, time('21:00', '06:00', ['example.com'])], [own]), [], 'open before as well');
    assert.deepEqual(free([time('20:00', '07:00')], [own]), ['20:00–07:00: a.example.com']);
  });

  it('a whole ending is more than the pages of one owner', () => {
    for (const x of ['*.de', '*.co.uk', '*.com.au']) assert.equal(wide([x]), true, x);
    for (const x of ['*.example.com', '*.example.co.uk', 'example.de', '*.bbc.uk']) assert.equal(wide([x]), false, x);
  });
});
