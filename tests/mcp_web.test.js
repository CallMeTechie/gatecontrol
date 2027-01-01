'use strict';

// Web addresses Claude Code makes for its computer, their end, the domain of an access, the brake and what „Allein“ stands
// for (docs/feature-mcp.md „Nur im VPN, für diesen Rechner“, „Bremse“, „Zugang“).

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const HOME = '10.8.0.40';
const B = '/api/v1/mcp';
const DAY = '2026-07-28';
const HOUR = 3600000;
const META = { 'io.modelcontextprotocol/protocolVersion': DAY, 'io.modelcontextprotocol/clientCapabilities': {} };
/** The module is a list with functions on it: node's mock does not take one. */
function swap(t, name, fn) { const real = publish[name]; publish[name] = fn; t.after(() => { publish[name] = real; }); }
let w, kim, alex, pc, access, key, web, stage, settings, publish, n = 0;

const gc = async (name, args = {}) => {
  const r = await supertest(w.app).post('/mcp').set({ 'X-Forwarded-For': HOME, Authorization: `Bearer ${key}`, 'MCP-Protocol-Version': DAY, 'Mcp-Method': 'tools/call', 'Mcp-Name': name })
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return JSON.parse(r.body.result.content[0].text);
};
const k = () => `key-${String(++n).padStart(8, '0')}`;
const change = (steps) => gc('gc_change', { steps: steps.map(([f, params]) => ({ function: f, params })), request_key: k() });
const make = (address, extra = {}) => gc('gc_web_address', { address, port: 3000, visible: 'vpn', request_key: k(), ...extra });
const seen = async (id) => (await kim.get(`${B}/requests/${id}`).expect(200)).body.request;
const approve = async (id) => { const a = await w.approve(kim, await seen(id)); await w.requests._idle(); return a; };
const routeOf = (d) => w.db.prepare('SELECT * FROM routes WHERE domain = ?').get(d);
const areas = (a) => w.store.setAccess(access.id, { enabled: true, areas: { ...stage.defaults(), ...a } });
const domain = (d) => w.db.prepare('UPDATE mcp_accesses SET web_domain = ? WHERE id = ?').run(d, access.id);
const lines = async (id) => Object.fromEntries((await seen(id)).steps[0].texts.lines.map((l) => [l.key.slice(9), l.params.word ? l.params : l.params.value]));

before(async () => {
  w = await world();
  require('../src/services/mcp/functions')._setForTest([]);
  [web, stage, settings, publish] = ['mcp/web', 'mcp/stage', 'settings', 'assistant/plans/actions/publish'].map((x) => require(`../src/services/${x}`));
  w.db.prepare("INSERT INTO domains (domain, status) VALUES ('example.com', 'verified')").run();
  kim = await w.person('kim');
  alex = await w.person('alex');
  w.db.prepare("UPDATE users SET email = 'kim@example.com' WHERE id = ?").run(kim.id);
  pc = w.peer('werkstatt', HOME);
  access = await w.access(kim, pc);
  key = require('../src/services/mcp/keys').issue(pc, 'demo', HOME).token;
});
after(() => { require('../src/services/mcp').halt(); w.teardown(); });
beforeEach(() => {
  for (const t of ['mcp_requests', 'mcp_web', 'mcp_actions', 'routes', 'mcp_freed_names']) w.db.prepare(`DELETE FROM ${t}`).run();
  w.db.prepare('UPDATE mcp_accesses SET enabled = 1, revoked_at = NULL, brake_at = NULL, brake_from = NULL WHERE id = ?').run(access.id);
  w.store.setBasis(access.id, ...basis());
  settings.set('mcp.stopped', '');
  areas({});
  domain('werkstatt.example.com');
});

describe('a web address for its computer', () => {
  it('in the VPN below its domain: alone, https, only to this computer, with the name of who made it', async () => {
    const r = await make('Vorschau.Werkstatt.Example.com.');
    assert.equal(r.state, 'done', JSON.stringify(r));
    assert.deepEqual([r.steps[0].result.url, r.steps[0].result.visible, r.steps[0].result.ends_at], ['https://vorschau.werkstatt.example.com', 'vpn', null]);
    const x = routeOf('vorschau.werkstatt.example.com');
    assert.deepEqual([x.target_ip, x.target_port, x.peer_id, x.external_enabled, x.https_enabled, x.description], [HOME, 3000, pc, 0, 1, 'Claude Code (werkstatt)']);
    assert.equal((await gc('gc_status')).web_domain, '*.werkstatt.example.com');
  });

  it('sealed before an update that sums up differently: still as Claude left it, until somebody changes it', async () => {
    await make('alt.werkstatt.example.com');
    const id = routeOf('alt.werkstatt.example.com').id;
    const place = require('../src/services/mcp/catalog/changes/place');
    const sums = place.asOf(1, () => { web.seal(id); return w.db.prepare('SELECT sum FROM mcp_web WHERE route_id = ?').get(id).sum; });
    assert.match(sums, /^[0-9a-f]{64}$/);
    assert.equal(web.untouched(web.mine(id)), true);
    w.db.prepare("UPDATE routes SET custom_headers = '{}' WHERE id = ?").run(id);
    assert.equal(web.untouched(web.mine(id)), false);
  });

  it('asks outside of its domain, without one, and always for the internet, and says what it is', async () => {
    const other = await make('foto.example.com');
    assert.equal(other.state, 'waiting');
    assert.ok((await seen(other.request)).steps[0].texts.warnings.some((x) => x.key === 'mcp.warn.not_own_domain'));
    for (const d of ['werkstatt.example.com', 'boesewerkstatt.example.com']) assert.equal((await make(d)).state, 'waiting', d);
    domain(null);
    assert.equal((await make('x.werkstatt.example.com')).state, 'waiting');
    domain('werkstatt.example.com');
    w.db.prepare('DELETE FROM mcp_requests').run();
    const r = await make('kunde.werkstatt.example.com', { visible: 'internet', reason: 'Für den Kunden' });
    assert.equal(r.state, 'waiting');
    const v = await seen(r.request);
    assert.deepEqual([v.steps[0].effect, v.steps[0].texts.warnings.map((x) => x.key)], ['outward', ['mcp.warn.open_to_all', 'mcp.warn.name_listed']]);
    assert.deepEqual(await lines(r.request), { address: 'kunde.werkstatt.example.com', leads_to: 'werkstatt', who: { word: 'mcp.word.who_internet' }, login: { word: 'mcp.word.login_none' }, ends: { word: 'mcp.word.hours', n: 24 } });
  });

  it('confirmed: open for a day, not longer than a week; the end counts from then', async (t) => {
    swap(t, 'reachable', async () => {});
    const r = await make('kunde.werkstatt.example.com', { visible: 'internet' });
    assert.equal(routeOf('kunde.werkstatt.example.com'), undefined);
    await approve(r.request);
    const got = (await gc('gc_wait', { request: r.request })).steps[0].result;
    assert.ok(Math.abs(Date.parse(got.ends_at) - Date.now() - 24 * HOUR) < 60000);
    assert.equal(routeOf('kunde.werkstatt.example.com').external_enabled, 1);
    assert.equal((await make('x.werkstatt.example.com', { hours: 169 })).field, 'hours');
    // a name that leads elsewhere: nothing is made, and it does not count as one of the day
    swap(t, 'reachable', async () => { throw new Error('dns'); });
    const no = await make('fremd.werkstatt.example.com', { visible: 'internet' });
    await approve(no.request);
    assert.deepEqual([(await gc('gc_wait', { request: no.request })).steps[0].code, routeOf('fremd.werkstatt.example.com')], ['name_leads_elsewhere', undefined]);
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM mcp_web WHERE domain LIKE 'fremd%'").get().n, 0);
  });

  it('refuses names that are taken, belong to GateControl or are none, and what does not fit together', async () => {
    await make('da.werkstatt.example.com');
    const says = async (address, extra) => { const r = await make(address, extra); return [r.error, r.field, r.reason]; };
    assert.deepEqual(await says('da.werkstatt.example.com'), ['params', 'address', 'taken']);
    assert.deepEqual(await says('nicht-geprueft.org'), ['params', 'address', 'public_domain_use_verified']);
    for (const bad of ['a b.example.com', '*.example.com', 'example', 'a/../b.example.com', 'http://x.example.com', '']) assert.equal((await says(bad))[0], 'params', bad);
    assert.deepEqual(await says('z.werkstatt.example.com', { login: true }), ['params', 'login', 'only_internet']);
    assert.deepEqual(await says('z.werkstatt.example.com', { visible: 'internet', login: true }), ['params', 'login', 'not_possible']);
    for (const port of [0, 65536, 1.5, '80']) assert.equal((await says('z.werkstatt.example.com', { port }))[1], 'port', String(port));
    areas({ read: 'off' });
    assert.equal((await says('da.werkstatt.example.com'))[2], 'not_possible');
  });

  it('it closes only its own, and making and closing can be taken back', async () => {
    const id = Number(w.db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, route_type) VALUES ('von-kim.werkstatt.example.com', ?, 3000, 1, 'http')").run(HOME).lastInsertRowid);
    assert.equal((await change([['routes.close', { address: 'von-kim.werkstatt.example.com' }]])).error, 'not_own');
    const r = await make('auf.werkstatt.example.com', { hours: 5 });
    const c = await change([['routes.close', { address: 'auf.werkstatt.example.com' }]]);
    assert.deepEqual([c.state, routeOf('auf.werkstatt.example.com')], ['done', undefined]);
    assert.equal((await gc('gc_undo', { request: r.request })).error, 'not_undoable', 'it is closed already');
    assert.equal((await gc('gc_undo', { request: c.request })).state, 'done');
    const again = web.openOf(access.id, 'auf.werkstatt.example.com');
    assert.ok(again && again.ends_at - Date.now() <= 5 * HOUR);
    const two = await make('zwei.werkstatt.example.com');
    assert.equal((await gc('gc_undo', { request: two.request })).state, 'done');
    assert.equal(routeOf('zwei.werkstatt.example.com'), undefined);
    assert.ok(w.db.prepare('SELECT 1 FROM routes WHERE id = ?').get(id));
    // one place, two names for it
    assert.equal((await change([['routes.close', { address: 'auf.werkstatt.example.com' }], ['routes.switch', { id: again.route_id, on: false }]])).error, 'same_target');
  });

  it('more than ten at once or a day, or many new certificates: it asks', async () => {
    const add = (i, extra = {}) => { const x = { domain: `n${i}.werkstatt.example.com`, created_at: Date.now(), closed_at: Date.now(), listed: 0, access_id: access.id, ...extra }; w.db.prepare('INSERT INTO mcp_web (access_id, domain, target_ip, port, listed, created_at, closed_at) VALUES (@access_id, @domain, \'10.8.0.40\', 1, @listed, @created_at, @closed_at)').run(x); };
    const room = (d = 'neu.werkstatt.example.com') => web.room(access.id, d);
    for (let i = 0; i < 9; i++) add(i);
    assert.equal(room(), true);
    add(9);
    assert.equal(room(), false, 'ten in a day');
    assert.equal((await make('neu.werkstatt.example.com')).state, 'waiting');
    w.db.prepare('UPDATE mcp_web SET created_at = ?').run(Date.now() - 25 * HOUR);
    assert.equal(room(), true);
    w.db.prepare('UPDATE mcp_web SET closed_at = NULL').run();
    assert.equal(room(), false, 'ten open');
    w.db.prepare('DELETE FROM mcp_web').run();
    for (let i = 0; i < 2; i++) add('x', { listed: 1, created_at: Date.now() - 48 * HOUR });
    assert.deepEqual([room('nx.werkstatt.example.com'), room()], [false, true], 'the same name twice in a week');
    for (let i = 0; i < 18; i++) add(i, { listed: 1, created_at: Date.now() - 48 * HOUR });
    assert.equal(room(), false, 'twenty certificates in a week');
  });
});

describe('its end', () => {
  const D = 'zeit.werkstatt.example.com';
  const over = () => w.db.prepare('UPDATE mcp_web SET ends_at = ? WHERE domain = ?').run(Date.now() - 1, D);
  const tick = async () => { await web.sweep(); return routeOf(D); };

  it('comes when it is time, not before', async () => {
    await make(D, { hours: 1 });
    assert.ok(await tick());
    w.db.prepare('UPDATE mcp_web SET ends_at = ? WHERE domain = ?').run(Date.now() + 60000, D);
    assert.ok(await tick());
    over();
    assert.equal(await tick(), undefined);
    assert.ok(w.db.prepare('SELECT closed_at FROM mcp_web WHERE domain = ?').get(D).closed_at);
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE event_type = 'mcp_web_closed'").get().n, 1);
    const { entries } = (await kim.get(`${B}/accesses/${access.id}/log`).expect(200)).body;
    assert.deepEqual(entries.filter((e) => e.kind === 'web_closed').map((e) => e.what), [D]);
    assert.equal(entries.find((e) => e.kind === 'request').undo, false, 'nothing left to take back');
  });

  it('also while Claude is stopped, switched off, removed or not licensed, and when everything else of the round fails', async (t) => {
    const mcp = require('../src/services/mcp');
    const lic = require('../src/services/license');
    for (const [what, off] of [['stopped', () => kim.post(`${B}/stop`).expect(200)], ['switched off', () => kim.put(`${B}/accesses/${access.id}`, { enabled: false }).expect(200)], ['removed', () => kim.del(`${B}/accesses/${access.id}`).expect(200)],
      ['no licence', () => lic._overrideForTest({ api_tokens: false, http_routes: -1 })], ['the person is no administrator any more', () => w.db.prepare("UPDATE users SET enabled = 0 WHERE id = ?").run(kim.id)]]) {
      const m = await make(D, { hours: 1 });
      assert.equal(m.state, 'done', `${what}: ${JSON.stringify(m)}`);
      await off();
      over();
      assert.equal(await tick(), undefined, what);
      settings.set('mcp.stopped', '');
      lic._overrideForTest({ api_tokens: true, http_routes: -1, route_auth: true });
      w.db.prepare('UPDATE users SET enabled = 1 WHERE id = ?').run(kim.id);
      w.store.setBasis(access.id, ...basis());
      w.db.prepare('UPDATE mcp_accesses SET enabled = 1, revoked_at = NULL WHERE id = ?').run(access.id);
      areas({});
      w.db.prepare('DELETE FROM mcp_web').run();
    }
    // the timer of the server, with a fault in the part before it
    await make(D, { hours: 1 });
    over();
    mcp.halt();
    t.mock.method(w.requests, 'tidy', () => { throw new Error('broken'); });
    t.mock.timers.enable({ apis: ['setInterval'] });
    const swept = t.mock.method(web, 'sweep');
    mcp.start();
    swept.mock.resetCalls();
    t.mock.timers.tick(30000);
    assert.equal(swept.mock.callCount(), 1, 'every 30 seconds');
    mcp.halt();
  });

  it('that passed while the server was down comes with its start', async () => {
    const mcp = require('../src/services/mcp');
    await make(D, { hours: 1 });
    mcp.halt();
    over();
    await mcp.start();
    for (let i = 0; i < 100 && routeOf(D); i++) await new Promise((r) => { setTimeout(r, 10); });
    mcp.halt();
    assert.equal(routeOf(D), undefined);
  });

  it('the server went down between making it and writing down its number: it ends all the same', async () => {
    await make(D, { hours: 1 });
    w.db.prepare('UPDATE mcp_web SET route_id = NULL').run();
    assert.ok(await tick());
    assert.equal(w.db.prepare('SELECT route_id FROM mcp_web').get().route_id, routeOf(D).id);
    w.db.prepare('UPDATE mcp_web SET route_id = NULL').run();
    over();
    assert.equal(await tick(), undefined);
    // written down, never made
    web.begin({ accessId: access.id, domain: 'nie.werkstatt.example.com', targetIp: HOME, port: 1, hours: 1 }, Date.now() - 11 * 60000);
    await web.sweep();
    assert.ok(w.db.prepare("SELECT closed_at FROM mcp_web WHERE domain LIKE 'nie%'").get().closed_at);
  });

  it('no answer in time, and it was made all the same: it has its end', async (t) => {
    const dispatch = require('../src/services/mcp/dispatch');
    const { McpError } = require('../src/services/mcp/errors');
    const real = dispatch.call;
    t.mock.method(dispatch, 'call', async (route, given, who, finished = () => {}) => { if (route !== 'POST /routes') return real(route, given, who, finished); await real(route, given, who); setImmediate(finished); throw new McpError('timeout'); });
    const r = await make(D, { hours: 1 });
    assert.deepEqual([r.state, r.steps[0].code], ['needs_attention', 'timeout']);
    assert.ok(routeOf(D));
    over();
    assert.equal(await tick(), undefined);
  });

  it('when the web server does not take it, the next round tries again', async (t) => {
    await make(D, { hours: 1 });
    over();
    const routes = require('../src/services/routes');
    const real = routes.remove;
    let fails = 1;
    t.mock.method(routes, 'remove', async (id) => { if (fails-- > 0) throw new Error('caddy'); return real(id); });
    assert.ok(await tick());
    assert.equal(await tick(), undefined);
  });

  it('when its computer is gone or has another address', async () => {
    await make(D);
    w.db.prepare("UPDATE peers SET allowed_ips = '10.8.0.41/32' WHERE id = ?").run(pc);
    try { assert.equal(await tick(), undefined); } finally { w.db.prepare('UPDATE peers SET allowed_ips = ? WHERE id = ?').run(`${HOME}/32`, pc); w.store.setBasis(access.id, ...basis()); }
    const box = w.peer('kiste', '10.8.0.77');
    const second = await w.access(kim, box, 'demo');
    w.db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, route_type, description) VALUES ('weg.werkstatt.example.com', '10.8.0.77', 80, 1, 'http', 'x')").run();
    web.link(web.begin({ accessId: second.id, domain: 'weg.werkstatt.example.com', targetIp: '10.8.0.77', port: 80 }), routeOf('weg.werkstatt.example.com').id);
    w.db.prepare('DELETE FROM peers WHERE id = ?').run(box);
    await web.sweep();
    assert.equal(routeOf('weg.werkstatt.example.com'), undefined);
  });

  it('holds for the route it made, whatever number that has; one that only looks like it stays', async () => {
    await make(D, { hours: 1 });
    const settle = require('../src/services/mcp').beforeRestore();
    const old = routeOf(D);
    w.db.prepare('UPDATE routes SET id = 9001 WHERE id = ?').run(old.id);
    w.db.prepare("INSERT INTO routes (id, domain, target_ip, target_port, enabled, route_type) VALUES (?, 'andere.example.com', '10.8.0.40', 3000, 1, 'http')").run(old.id);
    settle();
    over();
    assert.equal(await tick(), undefined, 'its end holds after the restore');
    assert.ok(routeOf('andere.example.com'), 'the one that has its number now stays');
    areas({});
    w.db.prepare('DELETE FROM mcp_web').run();
    await make(D, { hours: 1 });
    w.db.prepare('DELETE FROM routes WHERE domain = ?').run(D);
    w.db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, route_type, description) VALUES (?, '10.8.0.40', 3000, 1, 'http', 'Claude Code (werkstatt)')").run(D);
    over();
    assert.ok(await tick(), 'made by a person since, with the same name');
  });

  it('a clock that went back: what was made far in the future is closed, a small correction is not', async () => {
    await make(D, { hours: 1 });
    const at = (ms) => { const now = Date.now(); w.db.prepare('UPDATE mcp_web SET created_at = ?, ends_at = ?').run(now + ms, now + ms + HOUR); w.db.prepare('UPDATE routes SET claude_from = ?, claude_until = ?').run(now + ms, now + ms + HOUR); };
    at(60000);
    assert.ok(await tick());
    at(30 * 24 * HOUR);
    assert.equal(await tick(), undefined);
  });
});

describe('what the person changed about it', () => {
  const D = 'ihr.werkstatt.example.com';
  it('Claude asks before it closes it, and says so; what Claude did itself does not count', async () => {
    await make(D);
    const id = routeOf(D).id;
    areas({ outward: 'ask' });
    const off = await change([['routes.switch', { id, on: false }]]);
    await approve(off.request);
    assert.equal(routeOf(D).enabled, 0);
    assert.equal((await change([['routes.close', { address: D }]])).state, 'done');
    await make(D);
    await kim.put(`/api/v1/routes/${routeOf(D).id}`, { external_enabled: true, description: 'Meine Seite' }).expect(200);
    const c = await change([['routes.close', { address: D }]]);
    assert.equal(c.state, 'waiting');
    assert.ok((await seen(c.request)).steps[0].texts.warnings.some((x) => x.key === 'mcp.warn.changed_by_person'));
    assert.ok(routeOf(D));
  });

  it('its end goes on, the page of the route shows it, and she can lift it; then it is hers', async () => {
    await make(D, { hours: 1 });
    const id = routeOf(D).id;
    await kim.put(`/api/v1/routes/${id}`, { target_port: 81, description: 'Meine Seite' }).expect(200);
    const shown = (await kim.get(`/api/v1/routes/${id}`).expect(200)).body.route;
    assert.ok(shown.claude_until > Date.now());
    const D2 = require('../src/services/mcp/dispatch');
    assert.equal((await D2.call('POST /routes/:id/keep', { params: { id } }, { accessId: access.id, userId: kim.id })).status, 403, 'never Claude');
    await kim.post(`/api/v1/routes/${id}/keep`).expect(200);
    assert.deepEqual([routeOf(D).claude_ref, routeOf(D).claude_until], [null, null]);
    await web.sweep(Date.now() + 400 * 24 * HOUR);
    assert.ok(routeOf(D));
    assert.equal((await change([['routes.close', { address: D }]])).error, 'not_own');
    await kim.post(`/api/v1/routes/${id}/keep`).expect(404);
  });

  it('without that it ends when it was said', async () => {
    await make(D, { hours: 1 });
    await kim.put(`/api/v1/routes/${routeOf(D).id}`, { target_port: 81 }).expect(200);
    await web.sweep(Date.now() + 2 * HOUR);
    assert.equal(routeOf(D), undefined);
  });
});

describe('ports and what is left over', () => {
  it('not to the ports by which the computer itself is reached', async () => {
    for (const port of [22, 3389, 5900, require('../config/default').wireguard.port]) {
      const r = await make('port.werkstatt.example.com', { port });
      assert.deepEqual([r.error, r.field, r.reason], ['params', 'port', 'reserved'], String(port));
    }
  });

  it('removing the access says which addresses stay, and closes them on request', async () => {
    await make('bleibt.werkstatt.example.com');
    const a = (await kim.get(B).expect(200)).body.accesses.find((x) => x.id === access.id);
    assert.deepEqual(a.addresses, [{ address: 'bleibt.werkstatt.example.com', endsAt: null }]);
    const back = () => { w.db.prepare('UPDATE mcp_accesses SET enabled = 1, revoked_at = NULL WHERE id = ?').run(access.id); areas({}); };
    await kim.del(`${B}/accesses/${access.id}`).expect(200);
    assert.ok(routeOf('bleibt.werkstatt.example.com'));
    back();
    const r = await kim.del(`${B}/accesses/${access.id}?addresses=close`).expect(200);
    assert.deepEqual(r.body.left, []);
    assert.equal(routeOf('bleibt.werkstatt.example.com'), undefined);
    back();
    await make('zu.werkstatt.example.com');
    const routes = require('../src/services/routes');
    const real = routes.remove;
    routes.remove = async () => { throw new Error('caddy'); };
    try { assert.deepEqual((await kim.del(`${B}/accesses/${access.id}?addresses=close`).expect(200)).body.left, ['zu.werkstatt.example.com']); } finally { routes.remove = real; }
    await web.sweep();
    assert.equal(routeOf('zu.werkstatt.example.com'), undefined, 'the next round closes it');
    back();
  });
});
function basis() {
  const a = require('../src/services/mcp/accesses');
  const src = w.db.prepare('SELECT * FROM mcp_accesses WHERE id = ?').get(access.id);
  return [a._personBasis(src.owner_user_id), a._computerBasis(a.peer(src.peer_id))];
}

describe('rather with a sign-in in front', () => {
  it('another request takes its place, closed until the login holds; Claude hears of it by the old number', async (t) => {
    assert.equal((await seen((await make('ohne.werkstatt.example.com', { visible: 'internet' })).request)).behindSignIn, false, 'no mail server');
    for (const [a, b] of [['smtp_host', 'mail.example.com'], ['smtp_port', '587'], ['smtp_from', 'gc@example.com'], ['smtp_user', 'x'], ['smtp_password', 'x']]) settings.set(a, b);
    swap(t, 'reachable', async () => {});
    const order = [];
    swap(t, 'guard', async (id, o) => { order.push(w.db.prepare('SELECT external_enabled AS e FROM routes WHERE id = ?').get(id).e, o.email); w.db.prepare('UPDATE routes SET external_enabled = 1 WHERE id = ?').run(id); });
    const r = await make('mit.werkstatt.example.com', { visible: 'internet' });
    assert.equal((await seen(r.request)).behindSignIn, true);
    assert.equal((await alex.post(`${B}/requests/${r.request}/behind-sign-in`)).body.code, 'not_yours');
    assert.equal((await kim.post(`${B}/requests/${r.request}/behind-sign-in`, {}, HOME)).body.code, 'same_computer');
    const next = (await kim.post(`${B}/requests/${r.request}/behind-sign-in`).expect(201)).body.request;
    assert.notEqual(next.id, r.request);
    assert.deepEqual([(await seen(r.request)).state, (await seen(r.request)).replacedBy, next.behindSignIn], ['canceled', next.id, false]);
    assert.deepEqual((await lines(next.id)).login, { word: 'mcp.word.login_mail', to: 'kim@example.com' });
    const old = await seen(r.request);
    assert.equal((await kim.post(`${B}/requests/${r.request}/confirm`, { digest: old.digest })).body.code, 'closed', 'the old one cannot be confirmed any more');
    await approve(next.id);
    const told = await gc('gc_wait', { request: r.request });
    assert.deepEqual([told.request, told.state, told.steps[0].result.login], [next.id, 'done', true]);
    assert.deepEqual(order, [0, 'kim@example.com']);
    // the login does not hold: nothing stays
    swap(t, 'guard', async () => { throw new Error('no'); });
    const bad = await make('nein.werkstatt.example.com', { visible: 'internet', login: true });
    await approve(bad.request);
    assert.deepEqual([(await gc('gc_wait', { request: bad.request })).steps[0].code, routeOf('nein.werkstatt.example.com')], ['login_not_held', undefined]);
  });

  const mail = () => { for (const [a, b] of [['smtp_host', 'mail.example.com'], ['smtp_port', '587'], ['smtp_from', 'gc@example.com'], ['smtp_user', 'x'], ['smtp_password', 'x']]) settings.set(a, b); };

  it('the login does not hold and it cannot be removed: over at once, tried again every round, the person hears of it', async (t) => {
    mail();
    swap(t, 'reachable', async () => {});
    swap(t, 'guard', async (id) => { w.db.prepare('UPDATE routes SET external_enabled = 1 WHERE id = ?').run(id); throw new Error('not seen'); });
    const routes = require('../src/services/routes');
    const real = routes.remove;
    let down = true;
    t.mock.method(routes, 'remove', async (id) => { if (down) throw new Error('caddy'); return real(id); });
    const notices = require('../src/services/mcp/notices');
    const ended = t.mock.method(notices, 'ended');
    const r = await make('tot.werkstatt.example.com', { visible: 'internet', login: true });
    await approve(r.request);
    const got = await gc('gc_wait', { request: r.request });
    assert.deepEqual([got.state, got.steps[0].code], ['needs_attention', 'not_closed']);
    assert.equal(ended.mock.calls.at(-1).arguments[0].state, 'needs_attention');
    assert.equal(JSON.stringify(require('../src/services/caddyConfig').buildCaddyConfig()).includes('"tot.werkstatt.example.com"'), false, 'no later reload serves it');
    await web.sweep();
    assert.ok(routeOf('tot.werkstatt.example.com'));
    down = false;
    await web.sweep();
    assert.equal(routeOf('tot.werkstatt.example.com'), undefined);
  });

  it('while one waits for its certificate, others go on; its own place is taken', async (t) => {
    mail();
    swap(t, 'reachable', async () => {});
    let go;
    swap(t, 'guard', () => new Promise((ok) => { go = ok; }));
    const r = await make('lang.werkstatt.example.com', { visible: 'internet', login: true });
    await w.approve(kim, await seen(r.request));
    for (let i = 0; i < 200 && !go; i++) await new Promise((ok) => { setTimeout(ok, 10); });
    t.after(() => go());
    assert.equal((await make('kurz.werkstatt.example.com')).state, 'done');
    assert.equal(w.store.request(r.request).state, 'running');
    assert.equal((await change([['routes.close', { address: 'lang.werkstatt.example.com' }]])).error, 'held');
    go();
    await w.requests._idle();
    assert.equal(w.store.request(r.request).state, 'done');
    assert.equal((await change([['routes.close', { address: 'lang.werkstatt.example.com' }]])).error, undefined);
  });

  it('two of them never in one request, but for the way back; there they come one after the other', async (t) => {
    swap(t, 'reachable', async () => {});
    const [one, two] = ['erste', 'zweite'].map((x, i) => ['routes.create', { address: `${x}.werkstatt.example.com`, port: i + 1, visible: 'internet' }]);
    assert.equal((await change([one, two])).error, 'apart');
    for (const x of [one, two]) await approve((await change([x])).request);
    const shut = await change([two, one].map(([, p]) => ['routes.close', { address: p.address }]));
    assert.equal(shut.state, 'done');
    publish.reachable = async (d) => { if (d.startsWith('zweite')) assert.ok(routeOf('erste.werkstatt.example.com')); };
    const r = await gc('gc_undo', { request: shut.request });
    await approve(r.request);
    assert.deepEqual([w.store.request(r.request).state, w.store.steps(r.request).map((s) => s.state)], ['done', ['done', 'done']]);
    assert.ok(routeOf('zweite.werkstatt.example.com'));
  });

  it('„Behalten“ waits until it is set up, and never brings back what has to go', async (t) => {
    mail();
    swap(t, 'reachable', async () => {});
    let fail;
    swap(t, 'guard', (id) => new Promise((ok, no) => { fail = () => { w.db.prepare('UPDATE routes SET external_enabled = 1 WHERE id = ?').run(id); no(new Error('not seen')); }; }));
    const routes = require('../src/services/routes');
    const real = routes.remove;
    let down = true;
    t.mock.method(routes, 'remove', async (id) => { if (down) throw new Error('caddy'); return real(id); });
    const r = await make('halb.werkstatt.example.com', { visible: 'internet', login: true });
    await w.approve(kim, await seen(r.request));
    for (let i = 0; i < 200 && !fail; i++) await new Promise((ok) => { setTimeout(ok, 10); });
    t.after(async () => { fail(); down = false; await w.requests._idle(); });
    const keep = () => kim.post(`/api/v1/routes/${routeOf('halb.werkstatt.example.com').id}/keep`);
    assert.deepEqual([(await keep()).status, (await keep()).body.code], [409, 'claude_busy'], 'still at work');
    fail();
    await w.requests._idle();
    assert.equal((await keep()).status, 409, 'it has to go');
    down = false;
    await web.sweep();
    assert.equal(routeOf('halb.werkstatt.example.com'), undefined);
    await make('fertig.werkstatt.example.com');
    await kim.post(`/api/v1/routes/${routeOf('fertig.werkstatt.example.com').id}/keep`).expect(200);
  });

  it('when the new request cannot be laid out, the old one stays', async () => {
    mail();
    const r = await make('ersatz.werkstatt.example.com', { visible: 'internet' });
    w.db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, route_type) VALUES ('ersatz.werkstatt.example.com', '10.8.0.9', 80, 1, 'http')").run();
    await kim.post(`${B}/requests/${r.request}/behind-sign-in`).expect(409);
    assert.equal((await seen(r.request)).state, 'open');
  });
});

describe('the domain of an access', () => {
  const put = (body) => kim.put(`${B}/accesses/${access.id}`, body);
  it('only the person sets it, with a confirmation; taking it away needs none', async () => {
    domain(null);
    assert.equal((await put({ webDomain: 'labor.example.com' })).body.code, 'confirm_required');
    assert.equal((await alex.put(`${B}/accesses/${access.id}`, { webDomain: 'labor.example.com' })).body.code, 'not_yours');
    const r = await kim.confirmed('put', `${B}/accesses/${access.id}`, `${B}/accesses/${access.id}/confirm`, { webDomain: '*.Labor.example.com' });
    assert.deepEqual([r.status, r.body.access.webDomain], [200, 'labor.example.com']);
    assert.equal((await put({ webDomain: null }).expect(200)).body.access.webDomain, null);
  });
  it('never the names of GateControl, above or below them, and only a verified one', async () => {
    const config = require('../config/default');
    const was = config.app.baseUrl;
    config.app.baseUrl = 'https://gate.haus.example.com';
    try {
      for (const [d, code] of [['gate.haus.example.com', 'own'], ['haus.example.com', 'own'], ['example.com', 'own'], ['x.gate.haus.example.com', 'own'], ['nicht-geprueft.org', 'unverified'], ['a b', 'name'], ['com', 'name']]) {
        const r = await put({ webDomain: d });
        assert.deepEqual([r.status, r.body.reason], [400, code], d);
        for (const l of ['de', 'en']) assert.ok(require(`../src/i18n/${l}.json`)[`mcp.err.webdomain_${code}`]);
      }
    } finally { config.app.baseUrl = was; }
  });
});

describe('the brake', () => {
  it('over the limit everything asks until the person confirmed something, then it counts anew; nothing switches it off', async () => {
    const { LIMITS } = require('../src/services/mcp/brake');
    assert.deepEqual(LIMITS, { change: [[30, HOUR / 6], [100, 6 * HOUR], [200, 24 * HOUR]], outward: [[3, HOUR], [10, 24 * HOUR]], delete: [[5, HOUR], [15, 24 * HOUR]] });
    areas({ devices: 'alone' });
    const p = w.peer('bremse', '10.8.0.90');
    const note = (i) => change([['peers.rename', { id: p, description: `n${i}` }]]);
    const add = w.db.prepare("INSERT INTO mcp_actions (access_id, user_id, at, kind) VALUES (?, ?, ?, 'change')");
    for (let i = 0; i < 29; i++) add.run(access.id, kim.id, Date.now() - 1000);
    assert.equal((await note(1)).state, 'done');
    const r = await note(2);
    assert.equal(r.state, 'waiting');
    assert.ok((await gc('gc_status')).paused);
    assert.equal((await seen(r.request)).braked, true);
    // switching it off and on again, or time alone, changes nothing
    w.db.prepare('UPDATE mcp_actions SET at = at - ?').run(HOUR);
    await kim.put(`${B}/accesses/${access.id}`, { enabled: false }).expect(200);
    await kim.confirmed('put', `${B}/accesses/${access.id}`, `${B}/accesses/${access.id}/confirm`, { enabled: true });
    const again = await note(3);
    assert.equal(again.state, 'waiting');
    await approve(again.request);
    assert.equal((await note(4)).state, 'done');
    assert.equal((await gc('gc_status')).paused, undefined);
  });
  it('closing addresses has a limit of its own, and several steps count one by one', async () => {
    const brake = require('../src/services/mcp/brake');
    const a = w.store.access(access.id);
    const close = { effect: 'vpn_own', deletes: true };
    assert.deepEqual([brake.over(a, Array(5).fill(close)), brake.over(a, Array(6).fill(close)), brake.over(a, Array(6).fill({ effect: 'change' }))], [false, true, false]);
    brake.note(a, [close, close, close]);
    assert.deepEqual([brake.over(a, [close, close]), brake.over(a, [close, close, close])], [false, true]);
    assert.equal(brake.over(a, [close, close, close], Date.now() + HOUR + 1), false);
  });
});

describe('„Allein“', () => {
  it('stands for exactly these functions. A new one, or one that does more: change this list, `rev` and the words of the page', () => {
    const { loosened } = require('../src/services/mcp/functions');
    const fixture = require('./fixtures/mcp-alone.json');
    const now = {};
    for (const [a, [modes]] of Object.entries(stage.AREAS)) {
      if (a === 'read' || !modes.includes('alone') || !loosened(a).length) continue;
      now[a] = { functions: loosened(a), ...Object.fromEntries(['de', 'en'].map((l) => [l, require(`../src/i18n/${l}.json`)[`mcp.area.${a}.sub`]])) };
      assert.ok(stage.USABLE[a], `${a} has functions, the page has to offer it`);
    }
    const { about, ...expected } = fixture;
    assert.ok(about);
    assert.deepEqual(now, expected);
  });

  it('goes back to asking when something was added, says why, and only the person brings it back', async () => {
    areas({ devices: 'alone' });
    const p = w.peer('neuer', '10.8.0.95');
    assert.equal((await change([['peers.rename', { id: p, name: 'neuer-eins' }]])).state, 'done');
    // confirmed when there was less
    w.db.prepare("UPDATE mcp_accesses SET alone = '{\"devices\":[\"peers.rename@0\"],\"vpn_own\":[]}' WHERE id = ?").run(access.id);
    const view = async () => (await kim.get(B).expect(200)).body.accesses.find((a) => a.id === access.id);
    let v = await view();
    assert.deepEqual([v.areas.devices, v.areas.vpn_own, v.renewed.sort()], ['ask', 'ask', ['devices', 'vpn_own']]);
    assert.ok(v.added.devices.includes('peers.rename') && v.added.vpn_own.includes('routes.create'));
    for (const l of ['de', 'en']) for (const f of Object.values(require('./fixtures/mcp-alone.json')).flatMap((x) => x.functions || [])) assert.ok(require(`../src/i18n/${l}.json`)[`mcp.fn.${f.split('@')[0]}`], `${l} ${f}: the page names it`);
    assert.equal((await change([['peers.rename', { id: p, name: 'neuer-zwei' }]])).state, 'waiting');
    assert.equal((await kim.put(`${B}/accesses/${access.id}`, { areas: { devices: 'alone' } })).body.code, 'confirm_required');
    await kim.confirmed('put', `${B}/accesses/${access.id}`, `${B}/accesses/${access.id}/confirm`, { areas: { devices: 'alone' } });
    v = await view();
    assert.deepEqual([v.areas.devices, v.areas.vpn_own, v.renewed], ['alone', 'ask', []]);
    assert.equal((await change([['peers.rename', { id: p, name: 'neuer-drei' }]])).state, 'done');
    // a damaged or missing note counts as nothing
    for (const x of [null, '[]', '{', '{"devices":"peers.rename@1"}']) { w.db.prepare('UPDATE mcp_accesses SET alone = ? WHERE id = ?').run(x, access.id); assert.equal((await view()).areas.devices, 'ask', String(x)); }
  });

  it('an access from before keeps what it was confirmed for (migration 188)', () => {
    const m = require('../src/db/migrationList').migrations.find((x) => x.name === 'mcp_web');
    const sql = /UPDATE mcp_accesses SET alone = .*;/.exec(m.sql)[0];
    const get = () => w.db.prepare('SELECT alone FROM mcp_accesses WHERE id = ?').get(access.id).alone;
    for (const [mode, expected] of [['alone', '{"devices":["peers.rename@1"]}'], ['ask', null]]) {
      w.db.prepare('UPDATE mcp_accesses SET alone = NULL, areas = ? WHERE id = ?').run(JSON.stringify({ ...stage.defaults(), devices: mode }), access.id);
      w.db.exec(sql);
      assert.equal(get(), expected);
    }
  });
});

// last: it exchanges the database
describe('its end and a backup', () => {
  const D = 'sich.werkstatt.example.com';
  beforeEach(() => {
    // the one before put a backup in: people and computers have other numbers, the accesses are off
    const user = w.db.prepare("SELECT id FROM users WHERE username = 'kim'").get().id;
    pc = w.db.prepare("SELECT id FROM peers WHERE name = 'werkstatt'").get().id;
    w.db.prepare('UPDATE mcp_accesses SET owner_user_id = ?, peer_id = ?, enabled = 1 WHERE id = ?').run(user, pc, access.id);
    w.store.setBasis(access.id, ...basis());
    areas({});
    key = require('../src/services/mcp/keys').issue(pc, 'demo', HOME).token;
  });
  const live = () => JSON.stringify(require('../src/services/caddyConfig').buildCaddyConfig()).includes(`"${D}"`);
  const open = (d) => w.db.prepare('UPDATE routes SET external_enabled = 1 WHERE domain = ?').run(d);
  const back = async (file) => { await require('../src/services/backup').restoreBackup(file); const x = live(); await web.sweep(); return x; };
  const save = async () => JSON.parse(JSON.stringify(await require('../src/services/backup').createBackup()));

  it('comes back with the route; over in the meantime means never served and closed, also on a new server', async () => {
    await make(D, { hours: 1 });
    open(D);
    assert.equal(live(), true);
    const file = await save();
    assert.equal(await back(file), true, 'its time is not over');
    assert.ok(routeOf(D));
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM mcp_web WHERE closed_at IS NULL').get().n, 1);
    const late = file.data.routes.find((r) => r.domain === D);
    late.claude_until = Date.now() - 1;
    assert.equal(await back(file), false);
    assert.equal(routeOf(D), undefined);
    w.db.prepare('DELETE FROM mcp_web').run();
    assert.equal(await back(file), false);
    assert.equal(routeOf(D), undefined);
    // a new server that knows nothing of it: the end of the route counts
    late.claude_until = Date.now() + HOUR;
    w.db.prepare('DELETE FROM mcp_web').run();
    assert.equal(await back(file), true);
    await web.sweep(Date.now() + 2 * HOUR);
    assert.equal(routeOf(D), undefined);
  });

  it('without an end it is never open on the internet after it was put in', async () => {
    await make(D);
    open(D);
    const file = await save();
    await back(file);
    assert.deepEqual([routeOf(D).external_enabled, routeOf(D).enabled], [0, 1]);
    // the copy before a migration: the rows of Claude are left out, the route is all there is
    open(D);
    w.db.prepare('DELETE FROM mcp_web').run();
    await web.sweep();
    assert.equal(routeOf(D).external_enabled, 0);
    assert.ok(w.db.prepare('SELECT 1 FROM mcp_web WHERE domain = ? AND closed_at IS NULL').get(D));
  });

  it('a backup somebody wrote into: what is no time is over at once', async () => {
    await make(D, { hours: 1 });
    open(D);
    const file = await save();
    const row = file.data.routes.find((r) => r.domain === D);
    const with_ = async (x) => { Object.assign(row, { claude_from: Date.now(), claude_until: Date.now() + HOUR }, x); w.db.prepare('DELETE FROM mcp_web').run(); return back(file); };
    for (const x of [{ claude_until: 'nie' }, { claude_until: 1.5 }, { claude_from: null }, { claude_from: 'gestern' }, { claude_from: null, claude_until: null }]) {
      assert.equal(await with_(x), false, `${JSON.stringify(x)} is served`);
      assert.equal(routeOf(D), undefined, JSON.stringify(x));
    }
    assert.equal(await with_({}), true);
  });

  it('one that cannot be taken over does not hold up the others', async () => {
    await make(D, { hours: 1 });
    await make('zwei.werkstatt.example.com', { hours: 1 });
    w.db.prepare('DELETE FROM mcp_web').run();
    w.db.exec(`CREATE TRIGGER zz_bad BEFORE INSERT ON mcp_web WHEN NEW.domain = '${D}' BEGIN SELECT RAISE(ABORT, 'bad'); END`);
    try { await web.sweep(); } finally { w.db.exec('DROP TRIGGER zz_bad'); }
    assert.deepEqual(w.db.prepare('SELECT domain FROM mcp_web').all().map((x) => x.domain), ['zwei.werkstatt.example.com']);
  });

  it('the copy before a migration keeps the end at the route', async () => {
    await make(D, { hours: 1 });
    w.db.prepare('DELETE FROM mcp_web').run();
    await web.sweep();
    assert.ok(routeOf(D));
    w.db.prepare('UPDATE routes SET claude_until = 1 WHERE domain = ?').run(D);
    w.db.prepare('DELETE FROM mcp_web').run();
    assert.equal(live(), false);
    await web.sweep();
    assert.equal(routeOf(D), undefined);
  });
});
