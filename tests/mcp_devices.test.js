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
    assert.deepEqual((await texts(back)).warnings, ['device_gets_in']); // switched off by Claude, she confirmed it herself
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

  it('its access had ended: why it is off, new keys, a new setup; Claude Code on it rests with it', async () => {
    const a = w.peer('handy-alt', '10.8.0.68', alex.id);
    w.db.prepare("INSERT INTO mcp_accesses (owner_user_id, peer_id, person_basis, computer_basis, account, enabled, areas, created_at) VALUES (?, ?, 'x', 'y', 'z', 1, '{}', 1)").run(alex.id, a);
    assert.deepEqual((await texts(await change('peers.switch', { id: a, on: false }))).warnings, ['device_goes', 'claude_rests']);
    w.db.prepare('DELETE FROM mcp_requests').run();
    await require('../src/services/deviceAccess').shut(a);
    const key = peer(a).public_key;
    const r = await change('peers.switch', { id: a, on: true });
    const t = await texts(r);
    const word = (await seen(r.request)).steps[0].texts.lines.find((l) => l.key === 'mcp.line.off_why').params.word;
    assert.deepEqual([word, t.warnings], ['mcp.word.off_access', ['device_new_keys']]);
    await yes(r);
    assert.deepEqual([peer(a).enabled, peer(a).new_keys, peer(a).public_key === key], [1, 0, false]);
    for (const l of ['de', 'en']) for (const k of ['mcp.word.off_access', 'mcp.warn.device_new_keys', 'mcp.warn.claude_rests']) assert.ok(require(`../src/i18n/${l}.json`)[k], k);
  });

  it('a gateway: another warning', async () => {
    assert.deepEqual((await texts(await change('peers.switch', { id: gw, on: false }))).warnings, ['gateway_goes']);
    // it goes on without GateControl: what is on there is said
    w.db.prepare("INSERT INTO gateway_features (peer_id, settings, updated_at) VALUES (?, ?, 1) ON CONFLICT(peer_id) DO UPDATE SET settings = excluded.settings").run(gw, JSON.stringify({ wlanguard: { enabled: true }, dhcp: { stage: 'on', rangeStart: '192.0.2.100', rangeEnd: '192.0.2.120', net: { subnet: '192.0.2.0/24', router: '192.0.2.1', self: '192.0.2.5' } } }));
    w.db.prepare('DELETE FROM mcp_requests').run();
    assert.deepEqual((await texts(await change('peers.switch', { id: gw, on: false }))).warnings, ['gateway_goes', 'gateway_on_dhcp', 'gateway_on_wlan']);
    w.db.prepare('DELETE FROM gateway_features WHERE peer_id = ?').run(gw);
    w.db.prepare('DELETE FROM mcp_requests').run();
  });

  it('the name in the VPN: what cannot be is said before anybody confirms it', async () => {
    const [a, b] = [w.peer('eins', '10.8.0.65'), w.peer('zwei', '10.8.0.66')];
    require('../src/services/peers').setHostname(b, 'belegt', 'admin');
    const r = await change('peers.hostname', { id: a, hostname: 'Kamera-Hof' });
    assert.deepEqual((await texts(r)).lines, { device: 'eins', old_hostname: '–', new_hostname: 'kamera-hof' });
    assert.equal((await yes(r)).state, 'done');
    assert.equal(peer(a).hostname, 'kamera-hof');
    for (const [hostname, reason] of [['belegt', 'taken'], ['a_b', 'invalid'], ['router', 'invalid'], ['proxy', 'reserved'], ['wpad', 'invalid'], ['isatap', 'invalid'], ['xn--nas-abc', 'reserved'], ['gatecontrol', 'reserved'], ['localhost', 'reserved']]) assert.equal((await change('peers.hostname', { id: a, hostname })).reason, reason, hostname);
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

  // ─── What the person has to know (docs/feature-mcp.md „Regeln für ändernde Funktionen“) ───

  const on = async (id) => { w.db.prepare('DELETE FROM mcp_requests').run(); return change('peers.switch', { id, on: true }); };
  const why = async (id) => { const r = await on(id); const s = (await seen(r.request)).steps[0].texts; const of = (k) => (s.lines.find((l) => l.key === `mcp.line.${k}`) || { params: {} }).params; return [of('off_why').word.slice(9), of('off_why').to, of('off_since').at || of('off_since').word.slice(9), s.warnings.map((x) => x.key.slice(9)).slice(1)]; };

  it('G1: not from the device itself nor through the gateway; nobody\'s device says so', async () => {
    const phone = w.peer('handy', '10.8.0.70');
    const r = await change('peers.switch', { id: phone, on: false });
    const t = (await seen(r.request)).steps[0].texts;
    assert.deepEqual([t.lines.find((l) => l.key === 'mcp.line.belongs_to').params.word, t.warnings.map((x) => x.key.slice(9))], ['mcp.word.nobody', ['device_goes', 'off_nobodys']]);
    const from = (ip) => kim.get(`/api/v1/mcp/requests/${r.request}`, ip).then((x) => x.body.request);
    const v = await from('10.8.0.70');
    assert.deepEqual([v.can, v.whyNot], [{ approve: false, reject: true }, 'own_device']);
    assert.equal((await kim.post(`/api/v1/mcp/requests/${r.request}/confirm`, { digest: v.digest }, '10.8.0.70')).body.code, 'own_device');
    assert.equal((await from('10.8.0.71')).can.approve, true);
    assert.equal(peer(phone).enabled, 1);
    // everything behind a gateway comes through it
    w.db.prepare("UPDATE peers SET allowed_ips = allowed_ips || ', 192.168.77.0/24' WHERE id = ?").run(gw);
    const g = await change('peers.switch', { id: gw, on: false });
    assert.equal((await kim.get(`/api/v1/mcp/requests/${g.request}`, '192.168.77.5')).body.request.whyNot, 'own_device');
  });

  it('G1: a gateway says whether the person or the computer of Claude is in the same home, or that nobody can tell', async () => {
    const wg = require('../src/services/wireguard');
    const real = wg.getStatus;
    const key_ = (id) => peer(id).public_key;
    const r = await change('peers.switch', { id: gw, on: false });
    const notes = async (endpoints, ip = '203.0.113.9') => { wg.getStatus = async () => ({ peers: Object.entries(endpoints).map(([id, e]) => ({ publicKey: key_(Number(id)), endpoint: e })) }); return (await kim.get(`/api/v1/mcp/requests/${r.request}`, ip)).body.request.notes; };
    try {
      assert.deepEqual(await notes({}), ['home_not_known']);
      assert.deepEqual(await notes({ [gw]: '198.51.100.7:51820', [pc]: '198.51.100.8:4000' }), []);
      assert.deepEqual(await notes({ [gw]: '198.51.100.7:51820', [pc]: '198.51.100.7:4000' }), ['home_of_claude']);
      assert.deepEqual(await notes({ [gw]: '198.51.100.7:51820', [pc]: '198.51.100.8:4000' }, '198.51.100.7'), ['home_of_you']);
      const phone = w.peer('handy-2', '10.8.0.72');
      assert.deepEqual(await notes({ [gw]: '198.51.100.7:51820', [pc]: '198.51.100.8:4000', [phone]: '198.51.100.7:999' }, '10.8.0.72'), ['home_of_you']);
      assert.deepEqual(await notes({ [gw]: '198.51.100.7:51820', [pc]: '198.51.100.8:4000' }, '10.8.0.72'), ['home_not_known']);
      // Z1: with IPv6 every device has its own address, the first 64 bits are the home
      assert.deepEqual(await notes({ [gw]: '[2001:db8:1:2::1]:51820', [pc]: '[2001:db8:1:2::2]:4000' }, '2001:db8:1:2::3'), ['home_of_claude', 'home_of_you']);
      assert.deepEqual(await notes({ [gw]: '[2001:db8:1:2::1]:51820', [pc]: '[2001:db8:1:3::2]:4000', [phone]: '[2001:db8:1:2:9::9]:4' }, '10.8.0.72'), ['home_of_you']);
      // IPv4 of one and IPv6 of the other, and what is private, says nothing
      assert.deepEqual(await notes({ [gw]: '198.51.100.7:51820', [pc]: '[2001:db8:1:2::2]:4000' }, '2001:db8:1:2::3'), ['home_not_known']);
      assert.deepEqual(await notes({ [gw]: '198.51.100.7:51820', [pc]: '198.51.100.7:4000' }, '2001:db8:1:2::3'), ['home_of_claude', 'home_not_known']);
      for (const net of [['192.168.1.5:1', '192.168.1.6:1'], ['100.64.0.5:1', '100.64.0.5:2'], ['[fd00::1]:1', '[fd00::2]:1']]) assert.deepEqual(await notes({ [gw]: net[0], [pc]: net[1] }, '192.168.1.7'), ['home_not_known'], net[0]);
    } finally { wg.getStatus = real; }
    for (const l of ['de', 'en']) for (const x of ['home_not_known', 'home_of_claude', 'home_of_you']) assert.ok(require(`../src/i18n/${l}.json`)[`mcp.warn.${x}`]);
  });

  it('Z5: whoever comes past the VPN with the internet address of the device: it could be this one', async () => {
    const wg = require('../src/services/wireguard');
    const real = wg.getStatus;
    const phone = w.peer('handy-3', '10.8.0.76');
    w.peer('handy-4', '10.8.0.77');
    const r = await change('peers.switch', { id: phone, on: false });
    const notes = async (endpoint, ip) => { wg.getStatus = async () => ({ peers: endpoint ? [{ publicKey: peer(phone).public_key, endpoint }] : [] }); return (await kim.get(`/api/v1/mcp/requests/${r.request}`, ip)).body.request.notes; };
    try {
      assert.deepEqual(await notes('198.51.100.50:777', '198.51.100.50'), ['maybe_this_device']);
      assert.deepEqual(await notes('[2001:db8:1:2::1]:777', '2001:db8:1:2::9'), ['maybe_this_device']);
      assert.deepEqual(await notes('192.168.1.7:777', '192.168.1.7'), ['maybe_this_device']);
      assert.deepEqual(await notes('198.51.100.50:777', '2001:db8:1:2::9'), ['device_not_known']);
      for (const [e, ip] of [['198.51.100.50:777', '198.51.100.51'], [null, '198.51.100.50'], ['198.51.100.50:777', '10.8.0.77']]) assert.deepEqual(await notes(e, ip), [], ip);
    } finally { wg.getStatus = real; }
    for (const l of ['de', 'en']) for (const x of ['maybe_this_device', 'device_not_known']) assert.ok(require(`../src/i18n/${l}.json`)[`mcp.warn.${x}`]);
  });

  it('Z4: switched on again since: who switched it off before that is no reason any more', async () => {
    const a = w.peer('wechsel', '10.8.0.78', alex.id);
    const put = (enabled) => w.db.prepare('UPDATE peers SET enabled = ? WHERE id = ?').run(enabled, a);
    for (const back of [() => kim.put(`/api/v1/peers/${a}/toggle`), () => kim.put(`/api/v1/peers/${a}`, { enabled: true }), () => kim.post('/api/v1/peers/batch', { action: 'enable', ids: [a] })]) {
      put(1);
      await kim.put(`/api/v1/peers/${a}/toggle`).expect(200);
      assert.equal((await why(a))[0], 'off_person');
      await back().expect(200);
      put(0); // by whatever writes nothing down
      assert.deepEqual(await why(a), ['off_unknown', '–', 'not_known', ['off_unknown']]);
    }
  });

  it('Z2, Z3: the first connection of a new device, an update with a new column and one with other sums leave the way back', async () => {
    const place = require('../src/services/mcp/catalog/changes/place');
    const a = w.peer('neu-1', '10.8.0.79');
    w.db.prepare('UPDATE peers SET announce_by = ? WHERE id = ?').run(kim.id, a);
    let r = await change('peers.rename', { id: a, name: 'neu-2' });
    w.db.prepare('UPDATE peers SET announce_by = NULL WHERE id = ?').run(a);
    assert.equal((await undo(r)).state, 'done');
    r = await change('peers.rename', { id: a, name: 'neu-3' });
    w.db.exec("ALTER TABLE peers ADD COLUMN zz_a TEXT; ALTER TABLE peers ADD COLUMN zz_b INTEGER NOT NULL DEFAULT 7; ALTER TABLE peers ADD COLUMN zz_c TEXT DEFAULT 'it''s'");
    try {
      const sum = place.deviceSum(a);
      for (const [c, v] of [['zz_a', 'x'], ['zz_b', 0], ['zz_c', null]]) { w.db.prepare(`UPDATE peers SET ${c} = ? WHERE id = ?`).run(v, a); assert.notEqual(place.deviceSum(a), sum, c); w.db.prepare(`UPDATE peers SET ${c} = ${c === 'zz_a' ? 'NULL' : (c === 'zz_b' ? '7' : "'it''s'")} WHERE id = ?`).run(a); }
      assert.equal((await undo(r)).state, 'done');
    } finally { for (const c of ['zz_a', 'zz_b', 'zz_c']) w.db.exec(`ALTER TABLE peers DROP COLUMN ${c}`); }
    // as version 1.379 wrote it down
    const old = async (name) => {
      const x = await change('peers.rename', { id: a, name });
      const p = peer(a);
      const after = { name, description: '', gateway: false, owner: null, sum: require('node:crypto').createHmac('sha256', `mcp-place\u0000${require('../config/default').encryption.key}`).update(w.store.canonical(['name', 'description', 'allowed_ips', 'enabled', 'peer_type', 'user_id', 'group_id', 'hostname', 'tags', 'expires_at'].map((k) => p[k] ?? null))).digest('hex') };
      w.db.prepare('UPDATE mcp_request_steps SET after = ? WHERE request_id = ?').run(w.store.canonical(after), x.request);
      return x;
    };
    assert.equal((await undo(await old('neu-4'))).state, 'done');
    r = await old('neu-5');
    w.db.prepare("UPDATE peers SET tags = 'x' WHERE id = ?").run(a);
    assert.equal((await undo(r)).error, 'cannot_compare');
    assert.equal((await kim.post(`/api/v1/mcp/requests/${r.request}/undo`)).body.code, 'cannot_compare');
    r = await change('peers.rename', { id: a, name: 'neu-6' });
    w.db.prepare("UPDATE peers SET tags = 'y' WHERE id = ?").run(a);
    assert.equal((await undo(r)).error, 'changed_since');
    for (const l of ['de', 'en']) assert.ok(require(`../src/i18n/${l}.json`)['mcp.err.cannot_compare']);
  });

  it('G2: switching on says since when, why and by whom it was off', async () => {
    const a = w.peer('tablet', '10.8.0.73', alex.id);
    const off = () => w.db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(a);
    off();
    assert.deepEqual(await why(a), ['off_unknown', '–', 'not_known', ['off_unknown']]);
    w.db.prepare('UPDATE peers SET enabled = 1 WHERE id = ?').run(a);
    await kim.put(`/api/v1/peers/${a}/toggle`).expect(200);
    let [x, by, at, warn] = await why(a);
    assert.deepEqual([x, by, Math.abs(Date.parse(at) - Date.now()) < 60000, warn], ['off_person', 'Name kim', true, ['off_on_purpose']]);
    for (const go of [() => kim.put(`/api/v1/peers/${a}`, { enabled: false }), () => kim.post('/api/v1/peers/batch', { action: 'disable', ids: [a] })]) {
      w.db.prepare('DELETE FROM activity_log').run();
      w.db.prepare('UPDATE peers SET enabled = 1 WHERE id = ?').run(a);
      await go().expect(200);
      assert.deepEqual((await why(a)).slice(0, 2), ['off_person', 'Name kim']);
    }
    w.db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(alex.id);
    assert.deepEqual([(await why(a))[0], (await why(a))[3]], ['off_owner', ['off_owner']]);
    w.db.prepare('UPDATE users SET enabled = 1 WHERE id = ?').run(alex.id);
    w.db.prepare("UPDATE peers SET expires_at = '2026-01-02T03:04:05.000Z' WHERE id = ?").run(a);
    assert.deepEqual(await why(a), ['off_expired', '–', '2026-01-02T03:04:05.000Z', ['off_expired']]);
    w.db.prepare('UPDATE peers SET license_disabled = 1 WHERE id = ?').run(a);
    assert.deepEqual([(await why(a))[0], (await why(a))[3]], ['off_license', ['off_license']]);
    w.db.prepare('UPDATE peers SET license_disabled = 0, expires_at = NULL, enabled = 1 WHERE id = ?').run(a);
    const c = await change('peers.switch', { id: a, on: false });
    await yes(c);
    assert.deepEqual((await why(a)).slice(0, 2), ['off_claude', 'Name kim']);
  });

  it('G3: whatever changed about the device since: it does not run. Measurements do not count', async () => {
    const a = w.peer('waage', '10.8.0.74');
    const was = peer(a);
    const place = require('../src/services/mcp/catalog/changes/place');
    for (const c of Object.keys(was).filter((k) => !['id', 'enabled', 'user_id', 'group_id', 'name', 'allowed_ips'].includes(k))) {
      const sum = place.deviceSum(a);
      const value = typeof was[c] === 'number' ? was[c] + 1 : `${was[c] || ''}7`;
      w.db.prepare(`UPDATE peers SET ${c} = ? WHERE id = ?`).run(value, a);
      const measured = place.MEASURED['*'].includes(c) || place.MEASURED.peers.includes(c);
      assert.equal(place.deviceSum(a) === sum, measured, c);
    }
    const sum = place.deviceSum(gw);
    w.db.prepare("UPDATE gateway_meta SET transport = 'andere' WHERE peer_id = ?").run(gw);
    assert.notEqual(place.deviceSum(gw), sum);
    w.db.prepare("UPDATE gateway_meta SET transport = 'tunnel' WHERE peer_id = ?").run(gw);
    for (const [f, params] of [['peers.switch', { on: false }], ['peers.rename', { name: 'waage-neu' }], ['peers.tag', { tags: 'x' }], ['peers.hostname', { hostname: 'waage' }]]) {
      areas({ devices: 'ask' });
      w.db.prepare('DELETE FROM mcp_requests').run();
      const r = await change(f, { id: a, ...params });
      w.db.prepare('UPDATE peers SET public_key = public_key || ? WHERE id = ?').run('x', a);
      assert.equal((await yes(r)).state, 'changed', f);
    }
  });

  it('G3: what lies behind it, by number and through groups', async () => {
    const other = (await gateways.createGateway({ name: 'pi-dach' })).peer.id;
    const pool = Number(w.db.prepare("INSERT INTO gateway_pools (name, mode, enabled, failback_cooldown_s, created_at, updated_at) VALUES ('Zuhause', 'failover', 1, 60, 1, 1)").run().lastInsertRowid);
    w.db.prepare('INSERT INTO gateway_pool_members (pool_id, peer_id, priority) VALUES (?, ?, 1)').run(pool, other);
    const add = (d, x) => Number(w.db.prepare(`INSERT INTO routes (domain, target_ip, target_port, enabled, route_type, ${x[0]}) VALUES (?, '10.8.0.99', 80, 1, 'http', ?)`).run(d, x[1]).lastInsertRowid);
    const first = add('a.example.com', ['target_pool_id', pool]);
    add('b.example.com', ['backends', JSON.stringify([{ peer_id: other, port: 1 }])]);
    let r = await change('peers.switch', { id: other, on: false });
    assert.deepEqual(await texts(r), { lines: { device: 'pi-dach', belongs_to: undefined, behind: 2, in_group: 'Zuhause' }, warnings: ['gateway_goes', 'group_empty'] });
    // as many as before, but another one
    w.db.prepare('DELETE FROM routes WHERE id = ?').run(first);
    add('c.example.com', ['target_pool_id', pool]);
    assert.equal((await yes(r)).state, 'changed');
    w.db.prepare('INSERT INTO gateway_pool_members (pool_id, peer_id, priority) VALUES (?, ?, 2)').run(pool, gw);
    r = await change('peers.switch', { id: other, on: false });
    assert.deepEqual((await texts(r)).warnings, ['gateway_goes']);
  });

  it('G4: a name another device had a moment ago is said, also of one that is gone', async () => {
    const [a, b, c] = [w.peer('alt-nas', '10.8.0.75'), w.peer('fremd', '10.8.0.76'), w.peer('weg', '10.8.0.78')];
    const peers = require('../src/services/peers');
    peers.setHostname(a, 'nas-alt', 'admin');
    peers.setHostname(a, 'nas-neu', 'admin');
    const had = async (hostname) => { const r = await change('peers.hostname', { id: b, hostname }); const t = (await seen(r.request)).steps[0].texts; w.db.prepare('DELETE FROM mcp_requests').run(); return [(t.lines.find((l) => l.key === 'mcp.line.hostname_had') || { params: {} }).params.to, t.warnings.map((x) => x.key.slice(9))]; };
    assert.deepEqual(await had('nas-alt'), ['alt-nas', ['hostname_was_other']]);
    peers.setHostname(c, 'verloren', 'admin');
    await peers.remove(c);
    assert.deepEqual(await had('verloren'), ['weg', ['hostname_was_other']]);
    const d = w.peer('weg-2', '10.8.0.79');
    peers.setHostname(d, 'verloren-2', 'admin');
    await peers.batch('delete', [d]);
    assert.deepEqual((await had('verloren-2'))[0], 'weg-2');
    w.db.prepare("UPDATE activity_log SET created_at = datetime('now', '-8 days')").run();
    assert.deepEqual(await had('nas-alt'), [undefined, []]);
    assert.throws(() => peers.setHostname(b, 'wpad', 'agent'), /reserved/);
  });

  it('G5: tags go back exactly as a person had written them; what could not go back is refused before', async () => {
    const a = w.peer('schrank', '10.8.0.80');
    for (const was of ['Keller (alt)', 'a,b', 'a & b', Array.from({ length: 30 }, (_, i) => `t${i}`).join(', '), 'x,,X']) {
      w.db.prepare('UPDATE peers SET tags = ? WHERE id = ?').run(was, a);
      const r = await change('peers.tag', { id: a, tags: 'neu' });
      assert.deepEqual([r.state, (await undo(r)).state, peer(a).tags], ['done', 'done', was], was);
    }
    w.db.prepare('UPDATE peers SET tags = ? WHERE id = ?').run('y'.repeat(2001), a);
    assert.equal((await change('peers.tag', { id: a, tags: 'neu' })).reason, 'no_way_back');
  });

  it('G6: a gateway is not checked again and again, and the result of switching is looked at', async (t) => {
    t.mock.method(gateways, 'refreshHealth', async () => ({ reachable: true }));
    const g = (await gateways.createGateway({ name: 'pi-keller-2' })).peer.id;
    assert.equal((await change('gateways.check', { id: g })).state, 'done');
    const again = await change('gateways.check', { id: g });
    assert.deepEqual([again.error, again.seconds > 25 && again.seconds <= 30], ['too_soon', true]);
    w.db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: ['platform-check'] } }), g);
    assert.equal((await change('gateways.self_test', { id: g })).state, 'done');
    const test = await change('gateways.self_test', { id: g });
    assert.deepEqual([test.error, test.seconds > 590], ['too_soon', true]);
    // somebody turned it over at the very same moment
    const a = w.peer('wackel', '10.8.0.81');
    const r = await change('peers.switch', { id: a, on: false });
    const peers = require('../src/services/peers');
    const real = peers.toggle;
    t.mock.method(peers, 'toggle', async (id, o) => { w.db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(id); return real(id, o); });
    const done = await yes(r);
    assert.deepEqual([done.state, done.steps[0].code, peer(a).enabled], ['failed', 'other_way', 1]);
  });

  it('switched off: nothing of it', async () => {
    areas({ devices: 'off' });
    for (const [f, p] of [['peers.tag', { id: pc, tags: 'x' }], ['peers.switch', { id: gw, on: false }], ['locations.create', { name: 'X' }]]) assert.equal((await change(f, p)).error, 'refused', f);
  });
});
