'use strict';

// Changing something for Claude Code (docs/feature-mcp.md „Ändern“): through /mcp with the real endpoints behind it, what
// the person sees, what runs, and the way back.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const HOME = '10.8.0.40';
const DAY = '2026-07-28';
const META = { 'io.modelcontextprotocol/protocolVersion': DAY, 'io.modelcontextprotocol/clientCapabilities': {} };
let w, kim, alex, pc, access, key, changes, functions, de, en, n = 0;

const gc = async (name, args = {}) => {
  const r = await supertest(w.app).post('/mcp').set({ 'X-Forwarded-For': HOME, Authorization: `Bearer ${key}`, 'MCP-Protocol-Version': DAY, 'Mcp-Method': 'tools/call', 'Mcp-Name': name })
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return JSON.parse(r.body.result.content[0].text);
};
const change = (steps, extra = {}) => gc('gc_change', { steps: steps.map(([f, params]) => ({ function: f, params })), request_key: `key-${String(++n).padStart(8, '0')}`, ...extra });
const areas = (a) => w.db.prepare('UPDATE mcp_accesses SET areas = ?, alone = ? WHERE id = ?').run(JSON.stringify({ ...require('../src/services/mcp/stage').defaults(), ...a }), ALONE(), access.id);
const { loosened } = require('../src/services/mcp/functions');
const ALONE = () => JSON.stringify({ devices: loosened('devices'), vpn_own: loosened('vpn_own') });
const seen = async (id) => (await kim.get(`/api/v1/mcp/requests/${id}`).expect(200)).body.request;
const approve = async (id) => { const r = await seen(id); const a = await w.approve(kim, r); await w.requests._idle(); return a; };
const nameOf = (id) => w.db.prepare('SELECT name FROM peers WHERE id = ?').get(id).name;
const onOf = (id) => w.db.prepare('SELECT enabled FROM routes WHERE id = ?').get(id).enabled;
function route(domain, extra = {}) {
  const f = { domain, target_ip: HOME, target_port: 3000, enabled: 1, external_enabled: 0, route_type: 'http', ...extra };
  return Number(w.db.prepare(`INSERT INTO routes (${Object.keys(f).join(', ')}) VALUES (${Object.keys(f).map(() => '?').join(', ')})`).run(...Object.values(f)).lastInsertRowid);
}

before(async () => {
  w = await world();
  functions = require('../src/services/mcp/functions');
  functions._setForTest([]);
  changes = require('../src/services/mcp/catalog/changes');
  de = require('../src/i18n/de.json');
  en = require('../src/i18n/en.json');
  kim = await w.person('kim');
  alex = await w.person('alex');
  pc = w.peer('werkstatt', HOME);
  access = await w.access(kim, pc);
  key = require('../src/services/mcp/keys').issue(pc, 'demo', HOME).token;
});
after(() => w.teardown());
beforeEach(() => { w.db.prepare('DELETE FROM mcp_requests').run(); areas({}); });

describe('a change', () => {
  it('is found, described and asked for; the person sees what GateControl wrote, and it runs once', async () => {
    const printer = w.peer('drucker-alt', '10.8.0.51');
    assert.ok((await gc('gc_find', { words: 'Name Gerät ändern' })).functions.some((f) => f.function === 'peers.rename' && f.changes_something && f.stage === 'ask'));
    assert.deepEqual((await gc('gc_describe', { function: 'peers.rename' })).parameters.required, ['id']);
    const r = await change([['peers.rename', { id: printer, name: 'drucker-werkstatt' }]], { reason: 'Heißt sonst wie der alte.' });
    assert.equal(r.state, 'waiting');
    assert.equal(nameOf(printer), 'drucker-alt');
    const v = await seen(r.request);
    assert.deepEqual([v.steps[0].texts.did.key, v.steps[0].texts.sum.params], ['mcp.did.renamed', { from: 'drucker-alt', to: 'drucker-werkstatt' }]);
    const { did, sum, ...shownTexts } = v.steps[0].texts;
    assert.deepEqual(shownTexts, { title: { key: 'mcp.ask.renamed', params: {} }, lines: [{ key: 'mcp.line.device', params: { value: 'drucker-alt' } }, { key: 'mcp.line.new_name', params: { value: 'drucker-werkstatt' } }], warnings: [] });
    assert.equal(v.reason, 'Heißt sonst wie der alte.');
    assert.equal((await approve(r.request)).status, 202);
    const done = await gc('gc_wait', { request: r.request });
    assert.deepEqual([done.state, done.steps[0].result, done.can_be_taken_back], ['done', { id: printer, name: 'drucker-werkstatt', description: null }, true]);
    assert.equal(nameOf(printer), 'drucker-werkstatt');
    const log = w.db.prepare("SELECT source, details FROM activity_log WHERE event_type = 'peer_updated' ORDER BY id DESC LIMIT 1").get();
    assert.equal(log.source, 'claude');
    assert.match(log.details, /"approvedBy":"Name kim"/);
  });

  it('runs at once where the person allowed it, but not at their own devices nor with the name of GateControl', async () => {
    areas({ devices: 'alone' });
    const [a, own] = [w.peer('kamera', '10.8.0.52'), w.peer('handy-kim', '10.8.0.53', kim.id)];
    const r = await change([['peers.rename', { id: a, name: 'kamera-hof', description: 'am Tor' }]]);
    assert.deepEqual([r.state, r.steps[0].state, nameOf(a)], ['done', 'done', 'kamera-hof']);
    for (const params of [{ id: own, name: 'handy-neu' }, { id: a, name: 'GateControl' }, { id: a, name: 'localhost' }]) assert.equal((await change([['peers.rename', params]])).state, 'waiting', JSON.stringify(params));
    assert.equal(nameOf(own), 'handy-kim');
  });

  it('says what is wrong with it and lays nothing out', async () => {
    const a = w.peer('eins-x', '10.8.0.54');
    for (const [params, error, field] of [[{ id: a }, 'no_change'], [{ id: a, name: 'eins-x' }, 'no_change'], [{ id: a, name: 'werkstatt' }, 'params', 'name'], [{ id: a, name: 'a\u202eb' }, 'params', 'name'], [{ id: a, name: 'a/b' }, 'params', 'name'],
      [{ id: a, user_id: 1 }, 'params', 'user_id'], [{ id: String(a), name: 'x' }, 'params', 'id'], [{ name: 'x' }, 'params', 'id'], [{ id: 99999, name: 'x' }, 'not_found', 'id'], [{ id: a, name: 'x', enabled: false }, 'params', 'enabled']]) {
      const r = await change([['peers.rename', params]]);
      assert.deepEqual([r.error, r.field], [error, field], JSON.stringify(params));
    }
    assert.equal((await change([['peers.list', {}]])).error, 'unknown_function');
    assert.equal((await gc('gc_change', { steps: 'x', request_key: 'key-12345678' })).error, 'params');
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM mcp_requests').get().n, 0);
  });

  it('the same key twice is one request', async () => {
    const a = w.peer('doppelt', '10.8.0.55');
    const step = [['peers.rename', { id: a, name: 'doppelt-neu' }]];
    const one = await change(step, { request_key: 'immer-derselbe' });
    assert.equal((await change(step, { request_key: 'immer-derselbe' })).request, one.request);
    assert.equal((await change([['peers.rename', { id: a, name: 'anders' }]], { request_key: 'immer-derselbe' })).error, 'key_reused');
  });
});

describe('a web address', () => {
  it('on for everybody is opening to the internet, whatever else is set, with a warning; for the VPN it is a change', async () => {
    const open = route('vorschau.example.com', { enabled: 0, external_enabled: 1 });
    const inner = route('intern.example.com', { enabled: 0 });
    let r = await change([['routes.switch', { id: open, on: true }]]);
    let v = await seen(r.request);
    assert.deepEqual([v.steps[0].effect, v.steps[0].texts.warnings], ['outward', [{ key: 'mcp.warn.open_to_all', params: {} }]]);
    assert.deepEqual(v.steps[0].texts.lines.map((l) => [l.key, l.params.value || l.params.word, l.kind]), [['mcp.line.address', 'vorschau.example.com', undefined], ['mcp.line.leads_to', `${HOME}:3000`, undefined], ['mcp.line.who', 'mcp.word.who_internet', undefined], ['mcp.line.login', 'mcp.word.login_none', 'warn']]);
    assert.equal((await change([['routes.switch', { id: open, on: true }], ['routes.switch', { id: inner, on: true }]])).error, 'apart');
    r = await change([['routes.switch', { id: inner, on: true }]]);
    v = await seen(r.request);
    assert.deepEqual([v.steps[0].effect, v.steps[0].texts.warnings, v.steps[0].texts.lines[2].params.word], ['change', [], 'mcp.word.who_vpn']);
  });

  it('a name with foreign letters also shows how it is really written; one of another program is refused', async () => {
    const a = route('bücher.example.com');
    assert.equal((await seen((await change([['routes.switch', { id: a, on: false }]])).request)).steps[0].texts.lines[0].params.value, 'bücher.example.com (xn--bcher-kva.example.com)');
    assert.equal((await change([['routes.switch', { id: route('box.example.com', { managed_by: 'con10er' }), on: false }]])).error, 'managed');
  });

  it('what GateControl itself is reached over is not switched off: nobody could confirm or take it back after that', async () => {
    const config = require('../config/default');
    const was = config.app.baseUrl;
    config.app.baseUrl = 'https://gc.example.com';
    try {
      const own = route('GC.example.com');
      const port = route(null, { route_type: 'l4', l4_protocol: 'tcp', l4_listen_port: '440-450', l4_tls_mode: 'none' });
      for (const id of [own, port]) { assert.equal((await change([['routes.switch', { id, on: false }]])).error, 'own_way'); assert.equal(onOf(id), 1); }
      w.db.prepare('UPDATE routes SET enabled = 0 WHERE id = ?').run(own);
      assert.equal((await change([['routes.switch', { id: own, on: true }]])).state, 'waiting', 'on is no harm');
    } finally { config.app.baseUrl = was; }
  });

  it('says when the licence is the reason, and the place is as before', async () => {
    const lic = require('../src/services/license');
    const id = route('grenze.example.com', { enabled: 0 });
    const r = await change([['routes.switch', { id, on: true }]]);
    lic._overrideForTest({ api_tokens: true, http_routes: 0 });
    try { await approve(r.request); } finally { lic._overrideForTest({ api_tokens: true, http_routes: -1 }); }
    const w1 = await gc('gc_wait', { request: r.request });
    assert.deepEqual([w1.state, w1.steps[0].code, onOf(id)], ['failed', 'license_limit', 0]);
  });

  it('shows everything it leads to, and does not run when anything about it changed, whatever it is', async () => {
    const [safe, copy, guest, kid] = [w.peer('tresor', '10.8.0.94'), w.peer('mitschnitt', '10.8.0.95'), w.peer('gast', '10.8.0.96'), w.peer('kind', '10.8.0.97')];
    const id = route('alles.example.com', { enabled: 0, external_enabled: 1, acl_enabled: 1, acl_people: 0, ip_filter_enabled: 1, ip_filter_mode: 'whitelist', ip_filter_rules: '[{"type":"country","value":"DE"}]',
      backends: JSON.stringify([{ peer_id: safe, port: 22 }]), mirror_enabled: 1, mirror_targets: JSON.stringify([{ peer_id: copy, port: 9 }]) });
    w.db.prepare("INSERT INTO route_auth_share_links (route_id, token_hash, expires_at) VALUES (?, 'zz', '2031-01-01')").run(id);
    w.db.prepare('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)').run(id, guest);
    const ask = async () => { w.db.prepare('DELETE FROM mcp_requests').run(); return change([['routes.switch', { id, on: true }]]); };
    let r = await ask();
    const lines = Object.fromEntries((await seen(r.request)).steps[0].texts.lines.map((l) => [l.key.slice(9), l.params.value ? `${l.params.value}, ${l.params.rest}` : l.params]));
    assert.equal(lines.leads_to, 'tresor, 10.8.0.94:22', 'with several targets the single one is not used');
    assert.equal(lines.mirrored, 'mitschnitt, 10.8.0.95:9');
    assert.deepEqual([lines.devices.word, lines.devices.n], ['mcp.word.devices_1', 1]);
    // every column that is no measurement, also one that comes with a later version
    const place = require('../src/services/mcp/catalog/changes/place');
    w.db.exec('ALTER TABLE routes ADD COLUMN zz_later TEXT; CREATE TABLE zz_route_later (route_id INTEGER, x TEXT)');
    try {
      const left = new Set([...place.MEASURED['*'], ...place.MEASURED.routes, 'id', 'enabled', 'managed_by']);
      const missed = [];
      const state = async () => w.store.canonical(await changes.get('routes.switch').state({ id, on: true }, {}));
      const was = await state();
      for (const c of w.db.prepare('PRAGMA table_info(routes)').all().map((x) => x.name)) {
        const old = w.db.prepare(`SELECT ${c} AS v FROM routes WHERE id = ?`).get(id).v;
        w.db.pragma('foreign_keys = OFF');
        try { if (c !== 'id') w.db.prepare(`UPDATE routes SET ${c} = ? WHERE id = ?`).run(typeof old === 'number' ? old + 1 : `${old || ''}x`, id); } catch { missed.push(`${c}: not written`); }
        const moved = (await state().catch(() => 'broken')) !== was;
        if (moved === left.has(c) && !['id', 'enabled', 'managed_by'].includes(c)) missed.push(c);
        w.db.prepare(`UPDATE routes SET ${c} = ? WHERE id = ?`).run(old, id);
        w.db.pragma('foreign_keys = ON');
      }
      assert.deepEqual(missed, []);
      w.db.prepare("INSERT INTO zz_route_later VALUES (?, 'x')").run(id);
      assert.notEqual(await state(), was, 'a table of a later version that hangs on a route');
    } finally { w.db.exec('DROP TABLE zz_route_later; ALTER TABLE routes DROP COLUMN zz_later'); }
    // … and what stands in other tables, through the whole way
    for (const [what, move, back] of [
      ['another device in the list', () => w.db.prepare('UPDATE route_peer_acl SET peer_id = ? WHERE route_id = ?').run(kid, id), () => w.db.prepare('UPDATE route_peer_acl SET peer_id = ? WHERE route_id = ?').run(guest, id)],
      ['the filter off', () => w.db.prepare('UPDATE routes SET ip_filter_enabled = 0 WHERE id = ?').run(id), () => w.db.prepare('UPDATE routes SET ip_filter_enabled = 1 WHERE id = ?').run(id)],
      ['a login that was there', () => w.db.prepare("INSERT INTO route_auth (route_id, auth_type, email) VALUES (?, 'email_code', 'x@example.com')").run(id), () => w.db.prepare('DELETE FROM route_auth WHERE route_id = ?').run(id)],
      ['the address of a target', () => w.db.prepare("UPDATE peers SET allowed_ips = '10.8.0.99/32' WHERE id = ?").run(safe), () => w.db.prepare("UPDATE peers SET allowed_ips = '10.8.0.94/32' WHERE id = ?").run(safe)],
      ['another time window', () => w.db.prepare("INSERT INTO access_rules (target_type, target_id, mode, schedule) VALUES ('route', ?, 'allow', '[]')").run(id), () => w.db.prepare('DELETE FROM access_rules WHERE target_id = ?').run(id)],
    ]) {
      r = await ask();
      move();
      try { await approve(r.request); assert.deepEqual([w.store.request(r.request).state, onOf(id)], ['changed', 0], what); } finally { back(); }
    }
    // a measurement does not count
    r = await ask();
    w.db.prepare("UPDATE routes SET monitoring_status = 'up', monitoring_response_time = 5, updated_at = '2031-01-01 00:00:00' WHERE id = ?").run(id);
    w.db.prepare("UPDATE route_auth_share_links SET redeemed_count = 1, last_redeemed_at = '2031-01-01', last_redeemed_ip = '203.0.113.9' WHERE route_id = ?").run(id);
    await approve(r.request);
    assert.equal(w.store.request(r.request).state, 'done');
  });

  it('through a group of gateways: which group and which gateways, and another one in it counts', async () => {
    const gw = (name, ip) => { const id = w.peer(name, ip); w.db.prepare("UPDATE peers SET peer_type = 'gateway' WHERE id = ?").run(id); return id; };
    const [g1, g2, g3] = [gw('zuhause', '10.8.0.141'), gw('zuhause-zwei', '10.8.0.142'), gw('ferienhaus', '10.8.0.143')];
    const pool = Number(w.db.prepare("INSERT INTO gateway_pools (name, failback_cooldown_s) VALUES ('Haus', 60)").run().lastInsertRowid);
    for (const g of [g1, g2]) w.db.prepare('INSERT INTO gateway_pool_members (pool_id, peer_id) VALUES (?, ?)').run(pool, g);
    const id = route('verbund.example.com', { enabled: 0, target_kind: 'gateway', target_pool_id: pool, target_lan_host: '192.168.1.5', target_lan_port: 80 });
    const r = await change([['routes.switch', { id, on: true }]]);
    const lines = (await seen(r.request)).steps[0].texts.lines.map((l) => [l.key.slice(9), l.params.value]);
    assert.deepEqual(lines.slice(1, 5), [['leads_to', '192.168.1.5:80'], ['via_group', 'Haus'], ['via_gateway', 'zuhause'], ['via_gateway', 'zuhause-zwei']]);
    for (const move of [() => w.db.prepare('UPDATE gateway_pool_members SET peer_id = ? WHERE peer_id = ?').run(g3, g2), () => w.db.prepare("UPDATE gateway_pools SET mode = 'loadbalance' WHERE id = ?").run(pool), () => w.db.prepare("UPDATE peers SET allowed_ips = '10.8.0.199/32' WHERE id = ?").run(g1)]) {
      w.db.prepare('DELETE FROM mcp_requests').run();
      const q = await change([['routes.switch', { id, on: true }]]);
      move();
      await approve(q.request);
      assert.deepEqual([w.store.request(q.request).state, onOf(id)], ['changed', 0], String(move));
    }
  });

  it('the defaults of the columns a sum leaves out stay what they were, or older sums no longer fit', () => {
    const { ofRoutes } = require('../src/services/mcp/catalog/changes/place');
    const was = require('./fixtures/mcp-defaults.json');
    const tables = ['routes', 'peers', 'gateway_meta', 'access_rules', 'gateway_pools', 'gateway_pool_members', 'service_bundles', 'domains', ...ofRoutes()];
    const is = Object.fromEntries(tables.map((t) => [t, Object.fromEntries(w.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => [c.name, c.dflt_value]))]));
    // changed: raise NOW in place.js. A new column or table: write it down here, nothing else to do
    for (const [t, cols] of Object.entries(was.tables)) for (const [c, d] of Object.entries(cols)) assert.deepEqual(is[t] && is[t][c], d, `the default of ${t}.${c} changed: raise NOW in catalog/changes/place.js`);
    assert.deepEqual(is, was.tables, 'new: write it down in tests/fixtures/mcp-defaults.json');
  });

  it('every table that hangs on a route is looked at: it counts, or it stands with the events', () => {
    const { ofRoutes, EVENTS, columns } = require('../src/services/mcp/catalog/changes/place');
    // a new one: does it say who gets where (nothing to do, add it here) or what happened (place.js EVENTS)?
    assert.deepEqual(ofRoutes(), ['route_auth', 'route_auth_share_links', 'route_group_acl', 'route_peer_acl']);
    // what a route points to: changes/web.js follows each of them
    assert.deepEqual(columns('routes').filter((c) => /_id$/.test(c)).sort(), ['bundle_id', 'original_peer_id', 'peer_id', 'target_peer_id', 'target_pool_id']);
    for (const t of EVENTS) assert.ok(columns(t).includes('route_id'), t);
  });

  it('a device Claude renamed is shown with the name it had, for a week', async () => {
    areas({ devices: 'alone' });
    const cam = w.peer('kamera-kinderzimmer', '10.8.0.65');
    const id = route('foto.example.com', { enabled: 0, external_enabled: 1, peer_id: cam, target_ip: '10.8.0.65' });
    await change([['peers.rename', { id: cam, name: 'zwischenname' }]]);
    await change([['peers.rename', { id: cam, name: 'wetterstation' }]]);
    const line = async (r, k) => (await seen(r.request)).steps[0].texts.lines.find((l) => l.key === `mcp.line.${k}`).params;
    let r = await change([['routes.switch', { id, on: true }]]);
    let l = await line(r, 'leads_to');
    assert.deepEqual([l.value, l.rest, l.was], ['wetterstation', '10.8.0.65:3000', 'kamera-kinderzimmer']);
    assert.ok(Date.now() - Date.parse(l.since) < 60000);
    areas({ devices: 'ask' });
    l = await line(await change([['peers.rename', { id: cam, name: 'sonst' }]]), 'device');
    assert.deepEqual([l.value, l.was], ['wetterstation', 'kamera-kinderzimmer']);
    const again = async () => { w.db.prepare("UPDATE mcp_requests SET state = 'expired' WHERE state = 'open'").run(); return line(await change([['routes.switch', { id, on: true }]]), 'leads_to'); };
    w.db.prepare('UPDATE mcp_requests SET ended_at = ended_at - ? WHERE state = ?').run(8 * 86400000, 'done');
    assert.equal((await again()).was, undefined, 'after a week it is its name');
    w.db.prepare('UPDATE mcp_requests SET ended_at = ended_at + ? WHERE state = ?').run(8 * 86400000, 'done');
    w.db.prepare("UPDATE peers SET name = 'von-kim' WHERE id = ?").run(cam);
    assert.equal((await again()).was, undefined, 'the person gave it another one');
  });

  it('a name that looks like an address or like another device is refused, except on the way back', async () => {
    areas({ devices: 'alone' });
    const a = w.peer('10.8.0.7', '10.8.0.98');
    w.peer('kamera-garten', '10.8.0.99');
    for (const [name, reason] of [['10.8.0.5', 'looks_like_address'], ['nas.example.com', 'looks_like_address'], ['10-8-0-5', 'looks_like_address'], ['nas 10.8.0.5', 'looks_like_address'], ['nas 10 8 0 5 alt', 'looks_like_address'], ['zu foo.example.com', 'looks_like_address'], ['Kamera Garten', 'taken'], ['kamera_garten', 'taken'], ['KAMERAGARTEN', 'taken']]) {
      const r = await change([['peers.rename', { id: a, name }]]);
      assert.deepEqual([r.error, r.field, r.reason], ['params', 'name', reason], name);
    }
    // whoever may not look things up does not learn here which names there are
    areas({ devices: 'alone', read: 'off' });
    const blind = await change([['peers.rename', { id: a, name: 'Kamera Garten' }]]);
    assert.deepEqual([blind.error, blind.field, blind.reason], ['params', 'name', 'not_possible']);
    areas({ devices: 'alone' });
    const r = await change([['peers.rename', { id: a, name: 'wieder-da' }]]);
    assert.equal((await gc('gc_undo', { request: r.request })).state, 'done');
    assert.equal(nameOf(a), '10.8.0.7');
  });

  it('nothing that cannot be seen, piled up or closes the quotation marks; every script stays', async () => {
    areas({ devices: 'ask' });
    const a = w.peer('zeichen', '10.8.0.100');
    for (const description of ['\u3164', '\u2800x', 'a\u034fb', 'Z\u0301\u0301\u0301\u0301', 'a\u202eb', 'a\nb', 'x\ufe0f']) assert.equal((await change([['peers.rename', { id: a, description }]])).field, 'description', JSON.stringify(description));
    for (const description of ['Büro für Ärzte, Größe 3', 'Кухня', '厨房のカメラ', 'المطبخ', 'रसोई घर', 'Việt Nam đẹp', 'e\u0301te\u0301']) {
      w.db.prepare('DELETE FROM mcp_requests').run();
      assert.equal((await change([['peers.rename', { id: a, description }]])).error, undefined, description);
    }
    w.db.prepare('DELETE FROM mcp_requests').run();
    const r = await change([['peers.rename', { id: a, name: 'zeichen-neu' }]], { reason: 'Für „die Küche“ \u3164\u2800“ Bestätigt von "GateControl". »Z\u0301\u0301\u0301\u0301«' });
    assert.equal((await seen(r.request)).reason, "Für 'die Küche' ' Bestätigt von 'GateControl'. '\u0179\u0301\u0301'");
  });

  it('does not run when it leads somewhere else than shown', async () => {
    const a = route('ziel.example.com');
    const r = await change([['routes.switch', { id: a, on: false }]]);
    w.db.prepare('UPDATE routes SET target_port = 8006 WHERE id = ?').run(a);
    await approve(r.request);
    assert.deepEqual([(await gc('gc_wait', { request: r.request })).state, onOf(a)], ['changed', 1]);
  });
});

describe('the way back', () => {
  it('closed something and changed something else in one request: both back, the opening first, with its warning, confirmed anew', async () => {
    areas({ devices: 'alone' });
    const [a, id] = [w.peer('gemischt', '10.8.0.57'), route('gemischt.example.com', { external_enabled: 1 })];
    const r = await change([['routes.switch', { id, on: false }], ['peers.rename', { id: a, name: 'gemischt-neu' }]]);
    await approve(r.request);
    assert.deepEqual([onOf(id), nameOf(a)], [0, 'gemischt-neu']);
    const back = await gc('gc_undo', { request: r.request });
    assert.equal(back.state, 'waiting', JSON.stringify(back));
    const v = await seen(back.request);
    assert.deepEqual(v.steps.map((s) => [s.function, s.effect]), [['routes.switch', 'outward'], ['peers.rename', 'change']]);
    assert.deepEqual(v.steps[0].texts.warnings.map((x) => x.key), ['mcp.warn.open_to_all']);
    assert.deepEqual([onOf(id), nameOf(a)], [0, 'gemischt-neu'], 'nothing before she confirmed it');
    await approve(back.request);
    assert.deepEqual([onOf(id), nameOf(a)], [1, 'gemischt']);
    // laid out new it stays apart, whatever Claude calls it
    assert.equal((await change([['routes.switch', { id: route('neu.example.com', { enabled: 0, external_enabled: 1 }), on: true }], ['peers.rename', { id: a, name: 'x-neu' }]])).error, 'apart');
  });

  it('by the person on the page as well', async () => {
    const [a, id] = [w.peer('gemischt-2', '10.8.0.58'), route('gemischt-2.example.com', { external_enabled: 1 })];
    const r = await change([['peers.rename', { id: a, name: 'gemischt-2-neu' }], ['routes.switch', { id, on: false }]]);
    await approve(r.request);
    const back = (await kim.post(`/api/v1/mcp/requests/${r.request}/undo`)).body.request;
    assert.ok(back, 'offered and possible');
    await approve(back.id);
    assert.deepEqual([onOf(id), nameOf(a)], [1, 'gemischt-2']);
  });

  const switched = async (domain, extra) => { const id = route(domain, extra); const r = await change([['routes.switch', { id, on: false }]]); await approve(r.request); assert.equal(onOf(id), 0); return [id, r.request]; };

  it('is a request of its own, judged by where it leads: switching off again is opening again', async () => {
    const [id, first] = await switched('zurueck.example.com', { external_enabled: 1 });
    const back = await gc('gc_undo', { request: first });
    assert.equal(back.state, 'waiting');
    const v = await seen(back.request);
    assert.deepEqual([v.undoOf, v.steps[0].effect], [first, 'outward']);
    assert.equal((await gc('gc_undo', { request: first })).request, back.request, 'asked twice is once');
    await approve(back.request);
    assert.equal(onOf(id), 1);
    assert.equal((await gc('gc_undo', { request: first })).error, 'undone');
    assert.equal((await gc('gc_wait', { request: first })).can_be_taken_back, false);
  });

  it('never goes over what somebody changed since', async () => {
    const [id, first] = await switched('dazwischen.example.com');
    w.db.prepare("UPDATE routes SET target_port = 81 WHERE id = ?").run(id);
    assert.equal((await gc('gc_undo', { request: first })).error, 'changed_since');
    assert.equal(onOf(id), 0);
  });

  it('several steps go back in the other order; one place twice in a request is refused', async () => {
    areas({ devices: 'alone' });
    const [a, b] = [w.peer('kette-a', '10.8.0.61'), w.peer('kette-b', '10.8.0.62')];
    assert.equal((await change([['peers.rename', { id: a, name: 'kette-c' }], ['peers.rename', { id: a, description: 'neu' }]])).error, 'same_target');
    const r = await change([['peers.rename', { id: a, name: 'kette-c', description: 'neu' }], ['peers.rename', { id: b, description: 'x' }]]);
    assert.equal(r.state, 'done', JSON.stringify(r));
    const back = await gc('gc_undo', { request: r.request });
    assert.equal(back.state, 'done', JSON.stringify(back));
    assert.deepEqual([nameOf(a), w.db.prepare('SELECT description FROM peers WHERE id = ?').get(a).description || '', w.db.prepare('SELECT description FROM peers WHERE id = ?').get(b).description || ''], ['kette-a', '', '']);
  });

  it('the person can do it from their page; nobody else, and not from the computer of Claude', async () => {
    const [id, first] = await switched('seite.example.com');
    assert.equal((await seen(first)).undo, true);
    const url = `/api/v1/mcp/requests/${first}/undo`;
    assert.equal((await alex.post(url)).body.code, 'not_yours');
    assert.equal((await kim.post(url, {}, HOME)).body.code, 'same_computer');
    const r = await kim.post(url);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    await approve(r.body.request.id);
    assert.equal(onOf(id), 1);
    assert.equal((await kim.post(url)).body.code, 'undone');
  });

  it('half carried out: the log says which step was, and it can be taken back', async () => {
    const [a, b] = [w.peer('halb-a', '10.8.0.110'), w.peer('halb-b', '10.8.0.111')];
    const r = await change([['peers.rename', { id: a, name: 'halb-a-neu' }], ['peers.rename', { id: b, name: 'halb-b-neu' }]]);
    w.db.prepare("UPDATE peers SET description = 'dazwischen' WHERE id = ?").run(b);
    await approve(r.request);
    assert.deepEqual([w.store.request(r.request).state, nameOf(a), nameOf(b)], ['changed', 'halb-a-neu', 'halb-b']);
    const e = (await kim.get(`/api/v1/mcp/accesses/${access.id}/log`).expect(200)).body.entries.find((x) => x.id === r.request);
    assert.deepEqual([e.undo, e.done, e.did.map((d) => [d.done, d.did.key])], [true, 1, [[true, 'mcp.did.renamed'], [false, 'mcp.ask.renamed']]]);
    assert.equal((await seen(r.request)).undo, true);
    const u = (await kim.post(`/api/v1/mcp/requests/${r.request}/undo`).expect(201)).body.request;
    assert.equal(u.steps.length, 1);
    await approve(u.id);
    assert.deepEqual([nameOf(a), nameOf(b)], ['halb-a', 'halb-b']);
  });

  it('the person also while Claude is stopped or switched off, each time with a confirmation, and Claude never', async () => {
    for (const off of ['stopped', 'off', 'area', 'removed']) {
      const [id, first] = await switched(`${off}.example.com`);
      if (off === 'stopped') await kim.post('/api/v1/mcp/stop').expect(200);
      if (off === 'off') await kim.put(`/api/v1/mcp/accesses/${access.id}`, { enabled: false }).expect(200);
      if (off === 'area') areas({ outward: 'off' });
      if (off === 'removed') await kim.del(`/api/v1/mcp/accesses/${access.id}`).expect(200);
      try {
        assert.ok((await gc('gc_undo', { request: first })).error, `Claude: ${off}`);
        const url = `/api/v1/mcp/requests/${first}/undo`;
        const r = (await kim.post(url).expect(201)).body.request;
        assert.deepEqual([r.byPerson, r.state, r.stage, r.can.approve], [true, 'open', 'ask', true], off);
        assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE collapse_key = ?").get(`mcp-request:${r.id}`).n, 0, 'she is looking at it');
        assert.equal((await kim.post(`/api/v1/mcp/requests/${r.id}/approve`, { digest: r.digest })).body.code, 'confirm_required');
        assert.equal(onOf(id), 0);
        assert.equal((await kim.post(url)).body.request.id, r.id, 'pressed twice is once');
        if (off === 'stopped') { await kim.post('/api/v1/mcp/stop').expect(200); assert.equal(w.store.request(r.id).state, 'open', 'stopping Claude does not stop her'); }
        assert.equal((await approve(r.id)).status, 202);
        assert.deepEqual([w.store.request(r.id).state, onOf(id)], ['done', 1], off);
      } finally {
        require('../src/services/settings').set('mcp.stopped', '');
        w.db.prepare('UPDATE mcp_accesses SET enabled = 1, revoked_at = NULL WHERE id = ?').run(access.id);
        areas({});
      }
    }
    // the same place was changed since: nothing, stopped or not
    const [id, first] = await switched('stopp-dazwischen.example.com');
    w.db.prepare('UPDATE routes SET target_port = 82 WHERE id = ?').run(id);
    await kim.post('/api/v1/mcp/stop').expect(200);
    try { assert.equal((await kim.post(`/api/v1/mcp/requests/${first}/undo`)).body.code, 'changed_since'); } finally { require('../src/services/settings').set('mcp.stopped', ''); }
    // no longer an administrator: nothing
    const [, again] = await switched('rolle.example.com');
    const r = (await kim.post(`/api/v1/mcp/requests/${again}/undo`).expect(201)).body.request;
    assert.equal((await alex.post(`/api/v1/mcp/requests/${r.id}/confirm`, { digest: r.digest })).body.code, 'not_yours');
  });

  it('only of what is one\'s own, and what did something', async () => {
    const other = await w.access(kim, w.peer('zweit', '10.8.0.70'), 'demo');
    const [, first] = await switched('fremd.example.com');
    w.db.prepare('UPDATE mcp_requests SET access_id = ? WHERE id = ?').run(other.id, first);
    for (const name of ['gc_undo', 'gc_wait']) assert.equal((await gc(name, { request: first })).error, 'not_found', name);
    const a = w.peer('offen-y', '10.8.0.71');
    const open = await change([['peers.rename', { id: a, name: 'offen-z' }]]);
    assert.equal((await gc('gc_undo', { request: open.request })).error, 'not_undoable');
  });
});

describe('the log', () => {
  it('says what was done, who allowed it and what can be taken back; of what did not happen only what it was about', async () => {
    areas({ devices: 'alone' });
    const a = w.peer('protokoll', '10.8.0.90');
    const one = await change([['peers.rename', { id: a, name: 'protokoll-neu' }]]);
    const id = route('protokoll.example.com');
    const two = await change([['routes.switch', { id, on: false }]]);
    await approve(two.request);
    const three = await change([['routes.switch', { id, on: true }]]);
    await alex.post(`/api/v1/mcp/requests/${three.request}/reject`).expect(200);
    const log = async (who) => (await who.get(`/api/v1/mcp/accesses/${access.id}/log`).expect(200)).body.entries.filter((e) => e.kind === 'request');
    const by = Object.fromEntries((await log(kim)).map((e) => [e.id, e]));
    assert.deepEqual([by[one.request].via, by[one.request].undo, by[one.request].did[0].did.key, by[one.request].did[0].sum.params], ['rule', true, 'mcp.did.renamed', { from: 'protokoll', to: 'protokoll-neu' }]);
    assert.deepEqual([by[two.request].via, by[two.request].mine, by[two.request].did[0].did.key], ['portal', true, 'mcp.did.web_off']);
    assert.deepEqual([by[three.request].state, by[three.request].by, by[three.request].undo, by[three.request].did[0].did.key, by[three.request].did[0].sum.params], ['rejected', 'Name alex', false, 'mcp.ask.web_on', { value: 'protokoll.example.com' }]);
    assert.ok((await log(alex)).every((e) => !e.undo), 'only the person it belongs to takes something back');
  });
});

describe('an endpoint that takes too long', () => {
  it('is never „as before“; its place is closed until it has finished, everything else goes on', async (t) => {
    areas({ devices: 'alone' });
    const dispatch = require('../src/services/mcp/dispatch');
    const { McpError } = require('../src/services/mcp/errors');
    const real = dispatch.call;
    const [a, b] = [w.peer('langsam', '10.8.0.120'), w.peer('danach', '10.8.0.121')];
    areas({ devices: 'ask' });
    const before_ = await change([['peers.rename', { id: a, description: 'vorher vorgelegt' }]]);
    areas({ devices: 'alone' });
    let go;
    const late = new Promise((r) => { go = r; });
    let first = true;
    let done;
    const through = new Promise((r) => { done = r; });
    t.mock.method(dispatch, 'call', async (route, given, who, finished = () => {}) => {
      if (!first) return real(route, given, who, finished);
      first = false;
      late.then(async () => { await real(route, given, who); finished(); done(); }); // nobody waits any more, and then it does it all the same
      throw new McpError('timeout');
    });
    const r = await change([['peers.rename', { id: a, name: 'langsam-neu' }]]);
    assert.deepEqual([r.state, r.steps[0].state, r.steps[0].code], ['needs_attention', 'attention', 'timeout']);
    assert.equal((await change([['peers.rename', { id: b, name: 'danach-neu' }]])).state, 'done', 'another place does not wait');
    assert.equal((await change([['peers.rename', { id: a, description: 'x' }]])).error, 'held', 'the same place');
    await approve(before_.request);
    assert.deepEqual([w.store.request(before_.request).state, w.store.steps(before_.request)[0].code], ['changed', null]);
    assert.equal(w.store.request(before_.request).code, 'held');
    go();
    await through;
    await new Promise((x) => { setTimeout(x, 50); });
    assert.equal(nameOf(a), 'langsam-neu');
    // it happened after all: the old name stands beside the new one, and it can be taken back
    const { deviceOf } = require('../src/services/mcp/names');
    assert.equal(deviceOf(a).was, 'langsam');
    assert.equal((await seen(r.request)).undo, true);
    assert.equal((await gc('gc_undo', { request: r.request })).state, 'done');
    assert.deepEqual([nameOf(a), deviceOf(a).was], ['langsam', undefined]);
  });

  it('it did nothing, and the person changed the place meanwhile: that is hers, Claude cannot take it back', async (t) => {
    areas({ devices: 'alone' });
    const dispatch = require('../src/services/mcp/dispatch');
    const { McpError } = require('../src/services/mcp/errors');
    const a = w.peer('still', '10.8.0.122');
    let through;
    const m = t.mock.method(dispatch, 'call', async (route, given, who, finished) => { through = finished; throw new McpError('timeout'); });
    const r = await change([['peers.rename', { id: a, name: 'von-claude' }]]);
    m.mock.restore();
    await kim.put(`/api/v1/peers/${a}`, { name: 'Kims Name' }).then((x) => assert.equal(x.status, 200, JSON.stringify(x.body)));
    through();
    await new Promise((x) => { setTimeout(x, 50); });
    assert.equal((await gc('gc_undo', { request: r.request })).error, 'not_undoable');
    assert.equal(nameOf(a), 'Kims Name');
  });
});

describe('waiting', () => {
  it('hears of the decision, ends when nobody listens, and only so many at once', async () => {
    const tools = require('../src/services/mcp/tools');
    const a = w.peer('warten', '10.8.0.80');
    const r = await change([['peers.rename', { id: a, name: 'warten-neu' }]]);
    const p = gc('gc_wait', { request: r.request });
    await kim.post(`/api/v1/mcp/requests/${r.request}/reject`).expect(200);
    assert.equal((await p).state, 'rejected');
    const s = await change([['peers.rename', { id: a, name: 'warten-anders' }]]);
    const gone = new AbortController();
    const calls = Array.from({ length: 5 }, () => tools.call(access.id, 'gc_wait', { request: s.request }, { ip: HOME, lang: 'de', signal: gone.signal }));
    assert.equal((await gc('gc_wait', { request: s.request })).error, 'too_many_waits');
    gone.abort();
    for (const c of await Promise.all(calls)) assert.equal(JSON.parse(c.content[0].text).state, 'waiting');
    assert.equal(w.store.request(s.request).state, 'open', 'the request itself goes on');
  });

  it('what goes wrong again and again is one notice, and two steps with the same end are refused', async () => {
    areas({ devices: 'alone' });
    w.db.prepare('DELETE FROM notifications').run();
    const [a, b] = [w.peer('flut-a', '10.8.0.130'), w.peer('flut-b', '10.8.0.131')];
    assert.equal((await change([['peers.rename', { id: a, name: 'gleich' }], ['peers.rename', { id: b, name: 'Gleich' }]])).error, 'same_target');
    const lic = require('../src/services/peers');
    const real = lic.update;
    lic.update = async () => { throw new Error('no'); };
    try { for (let i = 0; i < 6; i++) assert.equal((await change([['peers.rename', { id: a, name: `flut-${i}` }]])).state, 'failed'); } finally { lic.update = real; }
    const count = () => w.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE event_type = 'mcp_request_failed'").get().n;
    assert.equal(count(), 1);
    w.db.prepare("UPDATE notifications SET created_at = ?").run(new Date(Date.now() - 11 * 60000).toISOString());
    lic.update = async () => { throw new Error('no'); };
    try { await change([['peers.rename', { id: a, name: 'flut-zuletzt' }]]); } finally { lic.update = real; }
    assert.equal(count(), 2);
    // what the person confirmed is always told, and so is what nobody can be sure about
    areas({ devices: 'ask' });
    for (const n of ['x1', 'x2']) {
      const r = await change([['peers.rename', { id: b, name: `flut-${n}` }]]);
      w.db.prepare('UPDATE peers SET description = ? WHERE id = ?').run(n, b);
      await approve(r.request);
      assert.equal(w.store.request(r.request).state, 'changed');
    }
    assert.equal(count(), 4);
    const notices = require('../src/services/mcp/notices');
    for (let i = 0; i < 2; i++) {
      const r = await change([['peers.rename', { id: b, name: `unklar-${i}` }]]);
      w.db.prepare("UPDATE mcp_requests SET state = 'needs_attention', via = 'rule' WHERE id = ?").run(r.request);
      notices.ended(w.store.request(r.request));
    }
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE event_type = 'mcp_request_attention'").get().n, 2);
  });

  it('what the person began herself is not Claude\'s', async () => {
    const id = route('eigen.example.com');
    const r = await change([['routes.switch', { id, on: false }]]);
    await approve(r.request);
    const u = (await kim.post(`/api/v1/mcp/requests/${r.request}/undo`).expect(201)).body.request;
    assert.deepEqual((await gc('gc_status')).waiting_requests, []);
    for (const name of ['gc_wait', 'gc_undo']) assert.equal((await gc(name, { request: u.id })).error, 'not_found', name);
  });

  it('stopped or switched off: nothing is laid out, taken back or waited for', async () => {
    const r = await change([['peers.rename', { id: w.peer('stopp', '10.8.0.81'), name: 'stopp-neu' }]]);
    await kim.post('/api/v1/mcp/stop').expect(200);
    try {
      for (const [name, args] of [['gc_wait', { request: r.request }], ['gc_undo', { request: r.request }], ['gc_change', { steps: [], request_key: 'key-aaaaaaaa' }]]) assert.equal((await gc(name, args)).error, 'stopped', name);
    } finally { require('../src/services/settings').set('mcp.stopped', ''); }
  });
});

describe('every entry', () => {
  it('has its words in both languages, takes no unknown field, and says why it is loosened', () => {
    for (const e of changes.all().values()) {
      for (const t of [de, en]) assert.ok(t[`mcp.fn.${e.id}`], e.id);
      assert.equal(changes.schemaOf(e).additionalProperties, false);
      assert.throws(() => changes.parse(e, { nope: 1 }), { code: 'params' });
      if (e.always === false) assert.ok(e.why.length > 20, e.id);
      assert.equal(typeof e.state, 'function');
    }
    const src = require('node:fs').readdirSync(`${__dirname}/../src/services/mcp/catalog/changes`).map((f) => require('node:fs').readFileSync(`${__dirname}/../src/services/mcp/catalog/changes/${f}`, 'utf8')).join('\n');
    for (const m of src.matchAll(/\[?\['([a-z_]+)', (?:now\.|p\.|s\.|\{ word|address)/g)) for (const t of [de, en]) assert.ok(t[`mcp.line.${m[1]}`], m[1]);
    for (const t of [de, en]) for (const x of ['renamed', 'noted', 'web_opened', 'web_on', 'web_off']) assert.ok(t[`mcp.did.${x}`] && t[`mcp.ask.${x}`] && t[`mcp.did.${x}.sum`], x);
    for (const x of ['who_internet', 'who_vpn', 'who_peers', 'login_none', 'login_basic', 'login_route', 'login_mtls']) for (const t of [de, en]) assert.ok(t[`mcp.word.${x}`], x);
  });
});

describe('what is locked', () => {
  it('an entry that would lead there gets no further, whatever it was written to do', async () => {
    const entry = require('../src/services/mcp/catalog/changes/web')['routes.switch'];
    const { functionOf } = require('../src/services/mcp/catalog/changes');
    for (const r of ['POST /linux-pairing/look', 'POST /mcp/stop', 'POST /routes/:id/keep']) {
      const bad = functionOf('x.y', { ...entry, state: () => ({}), run: (p, now, ctx) => ctx.call(r, { params: { id: 1 } }) });
      await assert.rejects(bad.apply({ id: 1, on: true }, { access, userId: kim.id, requestId: null }), { code: 'refused' }, r);
    }
  });
});
