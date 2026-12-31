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
  for (const t of ['mcp_requests', 'mcp_web', 'mcp_actions', 'routes']) w.db.prepare(`DELETE FROM ${t}`).run();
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

  it('never takes a route that is another one by now, also after a backup was put in', async () => {
    await make(D, { hours: 1 });
    const id = routeOf(D).id;
    w.db.prepare("UPDATE routes SET target_port = 81 WHERE id = ?").run(id); // the person made it their own
    over();
    assert.ok(await tick());
    w.db.prepare('DELETE FROM routes').run();
    w.db.prepare('DELETE FROM mcp_web').run();
    await make(D, { hours: 1 });
    const settle = require('../src/services/mcp').beforeRestore();
    const old = routeOf(D);
    w.db.prepare('UPDATE routes SET id = 9001 WHERE id = ?').run(old.id);
    w.db.prepare("INSERT INTO routes (id, domain, target_ip, target_port, enabled, route_type) VALUES (?, 'andere.example.com', '10.8.0.40', 3000, 1, 'http')").run(old.id);
    settle();
    over();
    assert.equal(await tick(), undefined, 'its end holds after the restore');
    assert.ok(routeOf('andere.example.com'), 'the one that has its number now stays');
  });
});
function basis() {
  const a = require('../src/services/mcp/accesses');
  const src = w.db.prepare('SELECT * FROM mcp_accesses WHERE id = ?').get(access.id);
  return [a._personBasis(src.owner_user_id), a._computerBasis(a.peer(src.peer_id))];
}

describe('rather with a sign-in in front', () => {
  it('another request takes its place, closed until the login holds; Claude hears of it by the old number', async (t) => {
    assert.equal((await seen((await make('ohne.werkstatt.example.com', { visible: 'internet' })).request)).withLogin, false, 'no mail server');
    for (const [a, b] of [['smtp_host', 'mail.example.com'], ['smtp_port', '587'], ['smtp_from', 'gc@example.com'], ['smtp_user', 'x'], ['smtp_password', 'x']]) settings.set(a, b);
    swap(t, 'reachable', async () => {});
    const order = [];
    swap(t, 'guard', async (id, o) => { order.push(w.db.prepare('SELECT external_enabled AS e FROM routes WHERE id = ?').get(id).e, o.email); w.db.prepare('UPDATE routes SET external_enabled = 1 WHERE id = ?').run(id); });
    const r = await make('mit.werkstatt.example.com', { visible: 'internet' });
    assert.equal((await seen(r.request)).withLogin, true);
    assert.equal((await alex.post(`${B}/requests/${r.request}/with-login`)).body.code, 'not_yours');
    assert.equal((await kim.post(`${B}/requests/${r.request}/with-login`, {}, HOME)).body.code, 'same_computer');
    const next = (await kim.post(`${B}/requests/${r.request}/with-login`).expect(201)).body.request;
    assert.notEqual(next.id, r.request);
    assert.deepEqual([(await seen(r.request)).state, (await seen(r.request)).replacedBy, next.withLogin], ['canceled', next.id, false]);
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
