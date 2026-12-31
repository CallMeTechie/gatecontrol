'use strict';

// Devices and gateways for Claude Code (docs/feature-mcp.md „Geräte und Gateways (F1)“): what runs alone, what asks, what
// never works, and the way back.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const HOME = '10.8.0.40';
const DAY = '2026-07-28';
const META = { 'io.modelcontextprotocol/protocolVersion': DAY, 'io.modelcontextprotocol/clientCapabilities': {} };
let w, kim, alex, pc, access, key, gw, gateways, n = 0;

const gc = async (name, args = {}) => {
  const r = await supertest(w.app).post('/mcp').set({ 'X-Forwarded-For': HOME, Authorization: `Bearer ${key}`, 'MCP-Protocol-Version': DAY, 'Mcp-Method': 'tools/call', 'Mcp-Name': name })
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return JSON.parse(r.body.result.content[0].text);
};
const change = (f, params) => gc('gc_change', { steps: [{ function: f, params }], request_key: `key-${String(++n).padStart(8, '0')}` });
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
/** Confirmed by the person and through. → what Claude hears */
const yes = async (r) => { assert.equal(r.state, 'waiting', JSON.stringify(r)); await w.approve(kim, await seen(r.request)); await w.requests._idle(); return gc('gc_wait', { request: r.request }); };
const texts = async (r) => { const t = (await seen(r.request)).steps[0].texts; return { lines: Object.fromEntries(t.lines.map((l) => [l.key.slice(9), l.params.word ? l.params.n : l.params.value])), warnings: t.warnings.map((x) => x.key.slice(9)) }; };
const peer = (id) => w.db.prepare('SELECT * FROM peers WHERE id = ?').get(id);
const places = () => w.db.prepare('SELECT name FROM gateway_locations ORDER BY name').all().map((x) => x.name);

before(async () => {
  w = await world();
  require('../src/services/mcp/functions')._setForTest([]);
  require('../src/services/license')._overrideForTest({ api_tokens: true, http_routes: -1, vpn_peers: -1, gateway_peers: 10, internal_dns: true });
  gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async () => {};
  kim = await w.person('kim');
  alex = await w.person('alex');
  pc = w.peer('werkstatt', HOME);
  access = await w.access(kim, pc);
  key = require('../src/services/mcp/keys').issue(pc, 'demo', HOME).token;
  gw = (await gateways.createGateway({ name: 'pi-keller' })).peer.id;
});
after(() => w.teardown());
beforeEach(() => { for (const t of ['mcp_requests', 'mcp_actions']) w.db.prepare(`DELETE FROM ${t}`).run(); w.db.prepare('UPDATE gateway_meta SET location_id = NULL').run(); w.db.prepare('DELETE FROM gateway_locations').run(); areas({ devices: 'alone' }); });

describe('alone', () => {
  it('tags: one spelling, taken back, never at a device of the person', async () => {
    const a = w.peer('kamera', '10.8.0.61');
    const r = await change('peers.tag', { id: a, tags: 'Hof,  Kamera ,hof' });
    assert.deepEqual([r.state, peer(a).tags], ['done', 'hof, Kamera']);
    assert.equal((await change('peers.tag', { id: a, tags: 'hof,Kamera' })).error, 'no_change');
    assert.equal((await undo(r)).state, 'done');
    assert.equal(peer(a).tags || '', '');
    for (const tags of ['<b>', 'a\nb', 'x'.repeat(65), Array.from({ length: 21 }, (_, i) => `t${i}`).join()]) assert.deepEqual([(await change('peers.tag', { id: a, tags })).field], ['tags'], tags.slice(0, 20));
    assert.equal((await change('peers.tag', { id: w.peer('handy-kim', '10.8.0.62', kim.id), tags: 'x' })).state, 'waiting');
  });

  it('checking a gateway and its self-test: nothing changes, nothing to take back; only for a gateway that is on', async (t) => {
    t.mock.method(gateways, 'refreshHealth', async () => ({ reachable: false }));
    const r = await change('gateways.check', { id: gw });
    assert.deepEqual([r.state, r.steps[0].result, r.can_be_taken_back], ['done', { reachable: false }, false]);
    assert.equal((await change('gateways.check', { id: pc })).error, 'not_found');
    assert.equal((await change('gateways.self_test', { id: gw })).reason, 'gateway_too_old');
    w.db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: ['platform-check'] } }), gw);
    const s = await change('gateways.self_test', { id: gw });
    assert.deepEqual([s.state, s.steps[0].result.started], ['done', true]);
    w.db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(gw);
    try { assert.equal((await change('gateways.check', { id: gw })).reason, 'off'); } finally { w.db.prepare('UPDATE peers SET enabled = 1 WHERE id = ?').run(gw); }
  });

  it('a location for a gateway and back', async () => {
    const l = require('../src/services/gatewayLocations').create({ name: 'Zuhause' }).id;
    const at = () => w.db.prepare('SELECT location_id AS l FROM gateway_meta WHERE peer_id = ?').get(gw).l;
    const r = await change('gateways.locate', { id: gw, location: l });
    assert.deepEqual([r.state, at()], ['done', l]);
    assert.equal((await change('gateways.locate', { id: gw, location: l })).error, 'no_change');
    assert.equal((await change('gateways.locate', { id: gw, location: 999 })).error, 'not_found');
    assert.equal((await undo(r)).state, 'done');
    assert.equal(at(), null);
  });
});

it('what ran alone has its words, too', () => {
  for (const l of ['de', 'en']) for (const x of ['tagged', 'gateway_checked', 'gateway_tested', 'gateway_located']) for (const k of [`mcp.ask.${x}`, `mcp.did.${x}`, `mcp.did.${x}.sum`]) assert.ok(require(`../src/i18n/${l}.json`)[k], `${l} ${k}`);
  for (const l of ['de', 'en']) for (const x of ['gateway', 'old_tags', 'new_tags', 'old_location', 'new_location']) assert.ok(require(`../src/i18n/${l}.json`)[`mcp.line.${x}`], x);
});

describe('always asked', () => {
  it('switching a device: says whose it is and what lies behind it; back again; what changed since is left alone', async () => {
    const a = w.peer('drucker', '10.8.0.63', alex.id);
    w.db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, route_type, peer_id) VALUES ('druck.example.com', '10.8.0.63', 80, 1, 'http', ?)").run(a);
    const r = await change('peers.switch', { id: a, on: false });
    assert.deepEqual(await texts(r), { lines: { device: 'drucker', belongs_to: 'Name alex', behind: 1 }, warnings: ['device_goes'] });
    assert.deepEqual([(await yes(r)).steps[0].result, peer(a).enabled], [{ id: a, on: false }, 0]);
    const back = await undo(r);
    assert.deepEqual((await texts(back)).warnings, ['device_gets_in']);
    await yes(back);
    assert.equal(peer(a).enabled, 1);
    // laid out, then somebody switched it: nothing is turned over
    const late = await change('peers.switch', { id: a, on: false });
    await kim.put(`/api/v1/peers/${a}/toggle`).expect(200);
    assert.equal((await yes(late)).state, 'changed');
    assert.equal(peer(a).enabled, 0);
  });

  it('never a device of the person nor the computer Claude works on, neither on nor off', async () => {
    const own = w.peer('laptop-kim', '10.8.0.64', kim.id);
    for (const id of [own, pc]) for (const on of [true, false]) assert.equal((await change('peers.switch', { id, on })).error, 'refused', `${id} ${on}`);
    assert.equal(peer(own).enabled + peer(pc).enabled, 2);
  });

  it('a gateway: another warning', async () => {
    assert.deepEqual((await texts(await change('peers.switch', { id: gw, on: false }))).warnings, ['gateway_goes']);
  });

  it('the name in the VPN: what cannot be is said before anybody confirms it', async () => {
    const [a, b] = [w.peer('eins', '10.8.0.65'), w.peer('zwei', '10.8.0.66')];
    require('../src/services/peers').setHostname(b, 'belegt', 'admin');
    const r = await change('peers.hostname', { id: a, hostname: 'Kamera-Hof' });
    assert.deepEqual((await texts(r)).lines, { device: 'eins', old_hostname: '–', new_hostname: 'kamera-hof' });
    assert.equal((await yes(r)).state, 'done');
    assert.equal(peer(a).hostname, 'kamera-hof');
    for (const [hostname, reason] of [['belegt', 'taken'], ['a_b', 'invalid'], ['localhost', 'invalid']]) assert.equal((await change('peers.hostname', { id: a, hostname })).reason, reason, hostname);
    assert.equal(peer(a).hostname, 'kamera-hof', 'asking for a name writes nothing');
    areas({ devices: 'alone', read: 'off' });
    assert.equal((await change('peers.hostname', { id: a, hostname: 'belegt' })).reason, 'not_possible');
    areas({ devices: 'alone' });
    await yes(await undo(r));
    assert.equal(peer(a).hostname, null);
  });

  it('locations: made, changed, deleted, each with its way back; one with gateways has none', async () => {
    const made = await change('locations.create', { name: 'Büro', city: 'Musterstadt', country: 'de' });
    assert.deepEqual((await texts(made)).lines, { location: 'Büro', place: 'Musterstadt, DE' });
    assert.equal((await yes(made)).state, 'done');
    assert.equal((await change('locations.create', { name: 'büro' })).reason, 'taken');
    assert.equal((await change('locations.create', { name: 'X', country: 'Deutschland' })).field, 'country');
    const id = require('../src/services/gatewayLocations').list()[0].id;
    const moved = await change('locations.change', { location: id, name: 'Büro Nord' });
    assert.equal((await yes(moved)).state, 'done');
    await yes(await undo(moved));
    assert.equal(require('../src/services/gatewayLocations').get(id).city, 'Musterstadt');
    const gone = await change('locations.delete', { name: 'Büro' });
    assert.equal((await seen(gone.request)).steps[0].effect, 'hard');
    await yes(gone);
    assert.deepEqual(places(), []);
    await yes(await undo(gone));
    assert.deepEqual(places(), ['Büro']);
    w.db.prepare('UPDATE gateway_meta SET location_id = (SELECT id FROM gateway_locations) WHERE peer_id = ?').run(gw);
    const used = await change('locations.delete', { name: 'Büro' });
    assert.deepEqual(await texts(used), { lines: { location: 'Büro', place: 'Musterstadt, DE', gateway: 'pi-keller' }, warnings: ['location_in_use'] });
    assert.deepEqual([(await yes(used)).can_be_taken_back, places()], [false, []]);
  });

  it('switched off: nothing of it', async () => {
    areas({ devices: 'off' });
    for (const [f, p] of [['peers.tag', { id: pc, tags: 'x' }], ['gateways.check', { id: gw }], ['peers.switch', { id: gw, on: false }], ['locations.create', { name: 'X' }]]) assert.equal((await change(f, p)).error, 'refused', f);
  });
});
