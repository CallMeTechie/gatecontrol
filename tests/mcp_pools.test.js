'use strict';

// Groups of gateways and the software of a gateway for Claude Code (docs/feature-mcp.md „Verbünde und Gateway-Update (F6)“): every
// one asks, the page says what it means at home, and two gateways that take over for each other are never updated at the same time.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const HOME = '10.8.0.40';
const DAY = '2026-07-28';
const META = { 'io.modelcontextprotocol/protocolVersion': DAY, 'io.modelcontextprotocol/clientCapabilities': {} };
const silent = new Set();
let w, kim, access, key, pool, gws, a, b, c, told, notify, tell, n = 0, g = 0;

const gc = async (name, args = {}) => {
  const r = await supertest(w.app).post('/mcp').set({ 'X-Forwarded-For': HOME, Authorization: `Bearer ${key}`, 'MCP-Protocol-Version': DAY, 'Mcp-Method': 'tools/call', 'Mcp-Name': name })
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return JSON.parse(r.body.result.content[0].text);
};
const steps = (list) => gc('gc_change', { steps: list.map(([f, params]) => ({ function: f, params })), request_key: `key-${String(++n).padStart(8, '0')}` });
const change = (f, params = {}) => steps([[f, params]]);
const undo = (r) => gc('gc_undo', { request: r.request });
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
const texts = async (r) => { const t = (await seen(r.request)).steps[0].texts; return { lines: t.lines.map((l) => [l.key.slice(9), l.params.word ? l.params.word.slice(9) : l.params.value].join(' ')), warnings: t.warnings.map((x) => x.key.slice(9)) }; };
const group = (name) => { const p = pool.listPools().find((x) => x.name === name); return p ? { ...p, gateways: pool.listMembers(p.id).map((m) => m.peer_id) } : null; };
const make = (name, list, mode = 'failover') => { const id = Number(pool.createPool({ name, mode, lb_policy: mode === 'failover' ? null : 'round_robin', failback_cooldown_s: 60 })); list.forEach((x, i) => pool.addMember(id, x, i + 1)); return id; };
const route = (domain, id) => Number(w.db.prepare("INSERT INTO routes (domain, target_ip, target_port, target_kind, target_pool_id, target_lan_host, target_lan_port, enabled, route_type) VALUES (?, '', 80, 'gateway', ?, '192.0.2.9', 80, 1, 'http')").run(domain, id).lastInsertRowid);
const says = (id, t = {}, alive = 1) => w.db.prepare('UPDATE gateway_meta SET last_health = ?, alive = ?, last_seen_at = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { gateway_version: '1.0.0', state_dir_writable: true, ...t } }), alive, Date.now(), id);
const mark = (id) => w.db.prepare('SELECT update_request_id AS r, update_requested_at AS at, update_target_version AS "to", update_failure AS f FROM gateway_meta WHERE peer_id = ?').get(id);
const logged = (type) => w.db.prepare('SELECT COUNT(*) AS n FROM activity_log WHERE event_type = ?').get(type).n;

before(async () => {
  w = await world();
  require('../src/services/license')._overrideForTest({ api_tokens: true, http_routes: -1, vpn_peers: -1, gateway_peers: 90, gateway_pools: true, gateway_pools_limit: -1, gateway_pool_failover: true, gateway_pool_load_balancing: true, gateway_fleet: true });
  const gateways = require('../src/services/gateways');
  // a gateway that answers says at once which settings it has
  gateways.notifyConfigChanged = async (id) => { if (!silent.has(id)) w.db.prepare('UPDATE gateway_meta SET last_config_hash = ? WHERE peer_id = ?').run(gateways.computeConfigHash(id), id); };
  tell = gateways.notifySelfUpdate;
  gateways.notifySelfUpdate = (id, x) => notify(id, x);
  require('../src/services/caddyConfig').syncToCaddy = async () => {};
  require('../src/services/gatewayRelease').getLatestVersion = () => '1.2.0';
  pool = require('../src/services/gatewayPool');
  kim = await w.person('kim');
  const pc = w.peer('werkstatt', HOME);
  access = await w.access(kim, pc);
  key = require('../src/services/mcp/keys').issue(pc, 'demo', HOME).token;
});
after(() => w.teardown());
beforeEach(async () => {
  for (const t of ['mcp_requests', 'mcp_actions', 'routes', 'gateway_pools']) w.db.prepare(`DELETE FROM ${t}`).run();
  gws = [];
  for (let i = 0; i < 3; i += 1) gws.push((await require('../src/services/gateways').createGateway({ name: `pi-${++g}` })).peer.id);
  [a, b, c] = gws;
  gws.forEach((id) => says(id));
  silent.clear();
  told = [];
  notify = async (id, x) => { told.push([id, x.target_version]); return { ok: true, queued: true }; };
  w.store.setAccess(access.id, { enabled: true, areas: { ...require('../src/services/mcp/stage').defaults(), devices: 'alone' } });
});

describe('groups of gateways', () => {
  it('always asks, also with access for a while and with the area set to alone', () => {
    const { stageOf, defaults } = require('../src/services/mcp/stage');
    const all = require('../src/services/mcp/catalog/changes').all();
    for (const f of ['pools.create', 'pools.settings', 'pools.gateways', 'pools.dissolve', 'gateways.update', 'gateways.update_seen', 'gateways.down_after', 'gateways.port']) {
      assert.equal(stageOf(all.get(f), { ...defaults(), devices: 'alone' }, true), 'ask', f);
      for (const l of ['de', 'en']) assert.ok(all.get(f)[l]);
    }
    for (const f of ['pools.dissolve', 'gateways.update', 'gateways.port']) assert.equal(all.get(f).effect, 'hard', f);
    assert.equal(all.get('pools.dissolve').deletes, true);
  });

  it('made with its gateways in their order, and dissolved to take it back', async () => {
    const r = await change('pools.create', { name: 'Zuhause', mode: 'failover', back_after: 180, gateways: `${b}, ${a}` });
    assert.deepEqual(await texts(r), { lines: ['group Zuhause', 'pool_mode pool_failover', `pool_first pi-${g - 1}`, `pool_next pi-${g - 2}`, 'pool_back seconds_n'], warnings: ['pool_one_home'] });
    const d = await yes(r);
    assert.equal(d.state, 'done', JSON.stringify(d));
    assert.deepEqual([group('Zuhause').gateways, group('Zuhause').failback_cooldown_s, group('Zuhause').mode], [[b, a], 180, 'failover']);
    assert.equal((await yes(await undo(d))).state, 'done');
    assert.equal(group('Zuhause'), null);
  });

  it('when its gateways cannot be written down, there is no half of a group', async () => {
    const real = pool.replaceMembers;
    pool.replaceMembers = () => { throw new Error('locked'); };
    try {
      const d = await yes(await change('pools.create', { name: 'Halb', mode: 'failover', back_after: 60, gateways: `${a},${b}` }));
      assert.equal(d.state, 'failed', JSON.stringify(d));
    } finally { pool.replaceMembers = real; }
    assert.equal(group('Halb'), null);
  });

  it('what cannot be is refused before somebody is asked', async () => {
    make('Da', [a]);
    const base = { name: 'Neu', mode: 'failover', back_after: 60 };
    for (const [more, reason] of [[{ name: 'Da' }, 'taken'], [{ mode: 'load_balancing' }, 'missing'], [{ spread: 'ip_hash' }, 'only_load_balancing'], [{ gateways: `${a},${a}` }, 'invalid'], [{ gateways: 'x' }, 'invalid']]) {
      const r = await change('pools.create', { ...base, ...more });
      assert.ok(JSON.stringify(r).includes(`"${reason}"`) && r.state !== 'waiting', `${reason}: ${JSON.stringify(r)}`);
    }
    w.db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(c);
    assert.ok(JSON.stringify(await change('pools.create', { ...base, gateways: `${a},${c}` })).includes('"off"'));
    assert.ok(JSON.stringify(await change('pools.create', { ...base, gateways: '999999' })).includes('not_found'));
    assert.ok(JSON.stringify(await change('pools.create', { ...base, gateways: String(access.peerId || 1) })).includes('not_found'), 'a device that is no gateway');
  });

  it('order, coming in and going out: the whole list, and back as it was', async () => {
    const id = make('Zuhause', [a, b]);
    const r = await change('pools.gateways', { pool: id, gateways: `${c},${a}` });
    const t = await texts(r);
    assert.deepEqual(t.lines, ['group Zuhause', `pool_first pi-${g}`, `pool_next pi-${g - 2}`, `pool_out pi-${g - 1}`]);
    assert.deepEqual(t.warnings, ['pool_now', 'pool_one_home', 'pool_apart']);
    const d = await yes(r);
    assert.equal(d.state, 'done', JSON.stringify(d));
    assert.deepEqual(group('Zuhause').gateways, [c, a]);
    assert.equal((await yes(await undo(d))).state, 'done');
    assert.deepEqual(group('Zuhause').gateways, [a, b]);
    route('bild.example.com', id);
    assert.ok(JSON.stringify(await change('pools.gateways', { pool: id, gateways: '' })).includes('"in_use"'), 'an address leads through it');
  });

  it('something was changed since it was shown: nothing is done', async () => {
    const id = make('Zuhause', [a, b]);
    const r = await change('pools.gateways', { pool: id, gateways: `${b},${a}` });
    const shown = await seen(r.request);
    pool.addMember(id, c, 9);
    await w.approve(kim, shown).catch(() => {});
    await w.requests._idle();
    assert.equal((await gc('gc_wait', { request: r.request })).state, 'changed');
    assert.deepEqual(group('Zuhause').gateways, [a, b, c]);
  });

  it('name, way of working, time, note, off: each said, and back', async () => {
    const id = make('Zuhause', [a, b]);
    route('bild.example.com', id);
    const was = JSON.stringify({ ...group('Zuhause'), updated_at: 0 });
    for (const [params, lines, warnings] of [
      [{ name: 'Keller' }, ['pool_name Keller'], []],
      [{ mode: 'load_balancing', spread: 'least_conn' }, ['pool_mode pool_load_balancing', 'pool_spread pool_least_conn', 'behind addresses_1'], ['pool_to_load_balancing']],
      [{ back_after: 600, message: 'Gleich wieder da' }, ['pool_back_after seconds_n', 'pool_message Gleich wieder da'], ['pool_message_seen']],
      [{ on: false }, ['pool_on switched_off', 'behind addresses_1'], ['pool_goes']],
    ]) {
      const r = await change('pools.settings', { pool: id, ...params });
      assert.deepEqual(await texts(r), { lines: ['group Zuhause', ...lines], warnings });
      const d = await yes(r);
      assert.equal(d.state, 'done', JSON.stringify(d));
      assert.notEqual(JSON.stringify({ ...pool.getPool(id) }), was);
      const back = await yes(await undo(d));
      assert.equal(back.state, 'done', JSON.stringify(back));
      assert.equal(JSON.stringify({ ...group('Zuhause'), updated_at: 0 }), was);
    }
    assert.ok(JSON.stringify(await change('pools.settings', { pool: id, name: 'Zuhause' })).includes('no_change'));
  });

  it('a gateway does not confirm it: stored, „please look“, and it can be taken back', async () => {
    const id = make('Zuhause', [a, b]);
    silent.add(b);
    const d = await yes(await change('pools.gateways', { pool: id, gateways: `${b},${a}` }));
    assert.equal(d.state, 'needs_attention', JSON.stringify(d));
    const r = (await kim.get(`/api/v1/mcp/requests/${d.request}`)).body.request;
    assert.deepEqual([r.steps[0].code, d.can_be_taken_back, group('Zuhause').gateways], ['gateway_silent', true, [b, a]]);
    for (const l of ['de', 'en']) assert.ok(require(`../src/i18n/${l}.json`)['mcp.ui.reason.gateway_silent']);
    silent.clear();
    assert.equal((await yes(await undo(d))).state, 'done');
    assert.deepEqual(group('Zuhause').gateways, [a, b]);
  });

  it('dissolved: says what depended on it and where it leads; without addresses it can be made again', async () => {
    const id = make('Zuhause', [a, b]);
    const addr = route('bild.example.com', id);
    assert.ok(JSON.stringify(await change('pools.dissolve', { name: 'Zuhause' })).includes('"to"'));
    const r = await change('pools.dissolve', { name: 'Zuhause', to: b });
    assert.deepEqual(await texts(r), { lines: ['group Zuhause', `pool_out pi-${g - 2}`, `pool_out pi-${g - 1}`, 'behind addresses_1', `pool_to pi-${g - 1}`], warnings: ['pool_apart', 'pool_to_one', 'no_way_back'] });
    const d = await yes(r);
    assert.equal(d.state, 'done', JSON.stringify(d));
    assert.deepEqual([group('Zuhause'), w.db.prepare('SELECT target_peer_id, target_pool_id FROM routes WHERE id = ?').get(addr)], [null, { target_peer_id: b, target_pool_id: null }]);
    assert.ok(JSON.stringify(await undo(d)).includes('not_undoable'));
    make('Leer', [b, a], 'load_balancing');
    const e = await yes(await change('pools.dissolve', { name: 'Leer' }));
    assert.equal(e.state, 'done', JSON.stringify(e));
    assert.equal((await yes(await undo(e))).state, 'done');
    assert.deepEqual([group('Leer').gateways, group('Leer').mode, group('Leer').lb_policy], [[b, a], 'load_balancing', 'round_robin']);
  });
});

describe('the software of a gateway', () => {
  it('says the version, who takes over and that it is away; nothing to take back; written down', async () => {
    make('Zuhause', [a, b]);
    const r = await change('gateways.update', { id: a });
    assert.deepEqual(await texts(r), { lines: [`gateway pi-${g - 2}`, 'version_was 1.0.0', 'version_is 1.2.0', `update_partner pi-${g - 1}`], warnings: ['update_away', 'update_one_by_one'] });
    const before_ = logged('gateway_update_requested');
    const d = await yes(r);
    assert.equal(d.state, 'done', JSON.stringify(d));
    assert.deepEqual([told, logged('gateway_update_requested') - before_], [[[a, '1.2.0']], 1]);
    assert.ok(JSON.stringify(await undo(d)).includes('not_undoable'));
  });

  it('what is on there is said: addresses, internet; nobody takes over', async () => {
    const real = require('../src/services/gatewayGoesOn').goesOn;
    require('../src/services/gatewayGoesOn').goesOn = () => ['dhcp', 'dns'];
    try { assert.deepEqual((await texts(await change('gateways.update', { id: c }))).warnings, ['update_away', 'update_dhcp', 'update_internet', 'update_alone']); } finally { require('../src/services/gatewayGoesOn').goesOn = real; }
  });

  it('never two of a group at once: not laid out, not in one request, not when it was confirmed before, not on the page', async () => {
    make('Zuhause', [a, b]);
    const both = await steps([['gateways.update', { id: a }], ['gateways.update', { id: b }]]);
    assert.notEqual(both.state, 'waiting', JSON.stringify(both));
    // both laid out while nothing runs, both confirmed
    const [ra, rb] = [await change('gateways.update', { id: a }), await change('gateways.update', { id: b })];
    assert.equal((await yes(ra)).state, 'done');
    const second = await yes(rb);
    assert.equal(second.state, 'changed', JSON.stringify(second));
    assert.ok(JSON.stringify(await change('gateways.update', { id: b })).includes('"partner_updating"'));
    const page = await kim.post(`/api/v1/gateways/${b}/update`);
    assert.deepEqual([page.status, page.body.code], [409, 'partner_updating']);
    assert.equal((await kim.post(`/api/v1/gateways/${a}/update`)).body.code, 'updating');
    // one that has nothing to do with them may
    assert.equal((await yes(await change('gateways.update', { id: c }))).state, 'done');
    assert.deepEqual(told.map((x) => x[0]), [a, c]);
    // done, and back at work: now the other one
    const row = w.db.prepare('SELECT update_request_id AS r FROM gateway_meta WHERE peer_id = ?').get(a);
    says(a, { gateway_version: '1.2.0', last_pull_request_id: row.r, last_pull_ok: true }, 0);
    assert.ok(JSON.stringify(await change('gateways.update', { id: b })).includes('"partner_updating"'), 'it says it is done, but does not work yet');
    says(a, { gateway_version: '1.2.0', last_pull_request_id: row.r, last_pull_ok: true }, 1);
    assert.equal((await yes(await change('gateways.update', { id: b }))).state, 'done');
  });

  it('two at the very same moment: the gateway takes its time to answer, the second one is refused', async () => {
    make('Zuhause', [a, b]);
    let go;
    const gate = new Promise((r) => { go = r; });
    notify = async (id) => { told.push([id]); await gate; return { ok: true, queued: true }; };
    const first = kim.post(`/api/v1/gateways/${a}/update`).then((r) => r);
    while (!told.length) await new Promise((r) => { setTimeout(r, 5); });
    assert.equal((await kim.post(`/api/v1/gateways/${b}/update`)).body.code, 'partner_updating');
    go();
    assert.equal((await first).body.queued, true);
    assert.equal(told.length, 1);
  });

  it('written down before the gateway is told, so a restart in between does not forget it', async () => {
    make('Zuhause', [a, b]);
    let then;
    notify = async (id) => { then = mark(id); return { ok: true, queued: true }; };
    await kim.post(`/api/v1/gateways/${a}/update`).expect(200);
    assert.ok(then.r);
    assert.deepEqual(mark(a), then);
  });

  it('no answer in time: it may be running, so the partner waits and everybody is told', async () => {
    make('Zuhause', [a, b]);
    let got = 0;
    // the real one, to a gateway that takes the request and hangs up
    const srv = require('node:http').createServer((q) => { q.resume(); q.on('end', () => { got += 1; q.socket.destroy(); }); });
    await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
    w.db.prepare("UPDATE peers SET allowed_ips = '127.0.0.1/32' WHERE id = ?").run(a);
    w.db.prepare('UPDATE gateway_meta SET api_port = ? WHERE peer_id = ?').run(srv.address().port, a);
    notify = tell;
    const d = await yes(await change('gateways.update', { id: a }));
    assert.deepEqual([got, d.state, d.code || d.steps[0].code], [1, 'needs_attention', 'failed'], JSON.stringify(d));
    const r = (await kim.get(`/api/v1/mcp/requests/${d.request}`)).body.request;
    assert.equal(r.steps[0].code, 'gateway_no_answer');
    for (const l of ['de', 'en']) assert.ok(require(`../src/i18n/${l}.json`)['mcp.ui.reason.gateway_no_answer']);
    assert.equal((await kim.post(`/api/v1/gateways/${b}/update`)).body.code, 'partner_updating');
    // the page
    w.db.prepare('UPDATE gateway_meta SET update_request_id = NULL').run();
    assert.deepEqual((await kim.post(`/api/v1/gateways/${a}/update`)).body, { ok: true, queued: false, reason: 'no_answer' });
    assert.equal((await kim.post(`/api/v1/gateways/${b}/update`)).body.code, 'partner_updating');
    srv.close();
    // nobody listens there: nothing began, and what was noted before is back
    w.db.prepare("UPDATE gateway_meta SET update_request_id = NULL, update_requested_at = NULL, update_target_version = NULL, update_failure = 'x' WHERE peer_id = ?").run(a);
    assert.deepEqual((await kim.post(`/api/v1/gateways/${a}/update`)).body, { ok: true, queued: false, reason: 'unreachable' });
    assert.deepEqual(mark(a), { r: null, at: null, to: null, f: 'x' });
  });

  it('what the gateway answers: an error of its own may mean anything, a refusal means no', async () => {
    let status = 200;
    const srv = require('node:http').createServer((q, res) => { q.resume(); q.on('end', () => { res.writeHead(status); res.end('{}'); }); });
    await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
    w.db.prepare("UPDATE peers SET allowed_ips = '127.0.0.1/32' WHERE id = ?").run(a);
    w.db.prepare('UPDATE gateway_meta SET api_port = ? WHERE peer_id = ?').run(srv.address().port, a);
    for (const [code, ok, unsure] of [[200, true, undefined], [401, false, undefined], [500, false, true]]) { status = code; const x = await tell(a, { request_id: 'x' }); assert.deepEqual([x.ok, x.unsure], [ok, unsure], String(code)); }
    srv.close();
  });

  it('the same home without a pool counts too, and it is said when nobody is there to take over', async () => {
    const home = require('../src/services/homeNetwork');
    const real = home.homeOf;
    home.homeOf = (id) => (id === a ? [a, b] : id === b ? [a, b] : [id]);
    try {
      assert.ok((await texts(await change('gateways.update', { id: a }))).lines.includes(`update_partner pi-${g - 1}`));
      await kim.post(`/api/v1/gateways/${a}/update`).expect(200);
      assert.equal((await kim.post(`/api/v1/gateways/${b}/update`)).body.code, 'partner_updating');
      assert.ok(JSON.stringify(await change('gateways.update', { id: a })).includes('"updating"'));
    } finally { home.homeOf = real; }
    const reserve = async (id) => (await kim.get('/api/v1/gateways')).body.gateways.find((x) => x.peer_id === id).update_reserve;
    make('Andere', [b, c]);
    w.db.prepare('UPDATE gateway_meta SET update_request_id = NULL').run();
    assert.deepEqual([await reserve(a), await reserve(b)], [false, true]);
    says(c, {}, 0);
    assert.equal(await reserve(b), false);
    const r = await change('gateways.update', { id: b });
    const shown = (await kim.get(`/api/v1/mcp/requests/${r.request}`)).body.request;
    assert.ok(shown.notes.some((x) => (x.word || x) === 'update_no_reserve'), JSON.stringify(shown.notes));
  });

  it('a group of gateways that are at it already: it is said', async () => {
    for (const id of [a, b]) await kim.post(`/api/v1/gateways/${id}/update`).expect(200);
    const notes = async (r) => (await kim.get(`/api/v1/mcp/requests/${r.request}`)).body.request.notes.map((x) => x.word || x);
    assert.deepEqual(await notes(await change('pools.create', { name: 'Neu', mode: 'failover', back_after: 60, gateways: `${a},${b}` })), ['pool_updating']);
    assert.deepEqual(await notes(await change('pools.create', { name: 'Neu', mode: 'failover', back_after: 60, gateways: `${a},${c}` })), []);
  });

  it('it did not reach the gateway: failed, and the partner is free', async () => {
    make('Zuhause', [a, b]);
    notify = async () => ({ ok: false });
    const d = await yes(await change('gateways.update', { id: a }));
    assert.equal(d.state, 'failed', JSON.stringify(d));
    notify = async () => ({ ok: true, queued: true });
    assert.equal((await yes(await change('gateways.update', { id: b }))).state, 'done');
  });

  it('refused before somebody is asked: new enough, by hand, by another system', async () => {
    says(a, { gateway_version: '1.2.0' });
    assert.ok(JSON.stringify(await change('gateways.update', { id: a })).includes('no_change'));
    says(a, { state_dir_writable: false });
    assert.ok(JSON.stringify(await change('gateways.update', { id: a })).includes('"by_hand_first"'));
    says(a);
    w.db.prepare("UPDATE gateway_meta SET kind = 'container' WHERE peer_id = ?").run(a);
    assert.ok(JSON.stringify(await change('gateways.update', { id: a })).includes('"managed"'));
  });

  it('the message of a failed one, the time until one counts as down, the port', async () => {
    w.db.prepare("UPDATE gateway_meta SET update_failure = ? WHERE peer_id = ?").run(JSON.stringify({ reason: 'x', at: 1 }), a);
    assert.equal((await yes(await change('gateways.update_seen', { id: a }))).state, 'done');
    assert.equal(w.db.prepare('SELECT update_failure AS f FROM gateway_meta WHERE peer_id = ?').get(a).f, null);
    assert.ok(JSON.stringify(await change('gateways.update_seen', { id: a })).includes('no_change'));
    const settings = require('../src/services/settings');
    const t = await yes(await change('gateways.down_after', { seconds: 300 }));
    assert.deepEqual([t.state, settings.get('gateway_down_threshold_s', '90')], ['done', '300']);
    assert.equal((await yes(await undo(t))).state, 'done');
    assert.equal(settings.get('gateway_down_threshold_s', '90'), '90');
    const port = () => w.db.prepare('SELECT proxy_port AS p FROM gateway_meta WHERE peer_id = ?').get(a).p;
    const was = port();
    const p = await yes(await change('gateways.port', { id: a, port: 8181 }));
    assert.deepEqual([p.state, port()], ['done', 8181]);
    assert.equal((await yes(await undo(p))).state, 'done');
    assert.equal(port(), was);
  });

  it('a port that is in use for something else is refused: for Claude, on the page and when a gateway is made', async () => {
    const { api } = w.db.prepare('SELECT api_port AS api FROM gateway_meta WHERE peer_id = ?').get(a);
    for (const [port, code] of [[api, 'management_port'], [22, 'system_port']]) {
      assert.ok(JSON.stringify(await change('gateways.port', { id: a, port })).includes(`"${code}"`), code);
      const r = await kim.patch(`/api/v1/peers/${a}/proxy-port`, { proxy_port: port });
      assert.deepEqual([r.status, r.body.code], [400, code]);
      const made = await kim.post('/api/v1/peers', { name: 'neu-gw', is_gateway: true, api_port: api, proxy_port: port });
      assert.deepEqual([made.status, made.body.code], [400, code]);
      for (const l of ['de', 'en']) assert.ok(require(`../src/i18n/${l}.json`)[`error.peers.${code}`]);
    }
    assert.deepEqual((await texts(await change('gateways.port', { id: a, port: 18080 }))).warnings, ['port_gets_all', 'port_both']);
  });
});

describe('an endpoint without `ok`', () => {
  it('counts as done only when it says something, or says 204', async () => {
    const entry = require('../src/services/mcp/catalog/changes').get('pools.gateways');
    const dispatch = require('../src/services/mcp/dispatch');
    const real = dispatch.call;
    const id = make('Zuhause', [a, b]);
    try {
      for (const [status, body, good] of [[200, { id: 1 }, true], [204, null, true], [200, { ok: false }, false], [200, null, false], [302, null, false]]) {
        dispatch.call = async () => ({ status, body });
        const run = entry.apply({ pool: id, gateways: `${b},${a}` }, { access: { id: access.id }, userId: kim.id });
        if (good) assert.deepEqual(await run, { changed: true }); else await assert.rejects(run, { code: 'failed' }, `${status} ${JSON.stringify(body)}`);
      }
    } finally { dispatch.call = real; }
  });
});
