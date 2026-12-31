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
const areas = (a) => w.db.prepare('UPDATE mcp_accesses SET areas = ? WHERE id = ?').run(JSON.stringify({ ...require('../src/services/mcp/stage').defaults(), ...a }), access.id);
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

  it('says when the licence is the reason, and the place is as before', async () => {
    const lic = require('../src/services/license');
    const id = route('grenze.example.com', { enabled: 0 });
    const r = await change([['routes.switch', { id, on: true }]]);
    lic._overrideForTest({ api_tokens: true, http_routes: 0 });
    try { await approve(r.request); } finally { lic._overrideForTest({ api_tokens: true, http_routes: -1 }); }
    const w1 = await gc('gc_wait', { request: r.request });
    assert.deepEqual([w1.state, w1.steps[0].code, onOf(id)], ['failed', 'license_limit', 0]);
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
