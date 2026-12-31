'use strict';

// The way in for Claude Code (docs/feature-mcp.md „Eingang“ and „Agent und Server“): who gets a key, where it works,
// both protocol versions, the tools for looking something up and the brake.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const IP = '10.8.0.61';
const META = 'io.modelcontextprotocol/';
const PROTOCOL = '2026-07-28';

let w, kim, box, access, gc, peersOnly;
before(async () => {
  w = await world();
  kim = await w.person('kim');
  box = w.peer('kiste', IP);
  gc = require('../src/services/tokens').create({ name: 'agent', scopes: ['client'], peerId: box }).rawToken;
  peersOnly = require('../src/services/tokens').create({ name: 'other scope', scopes: ['peers'], peerId: box }).rawToken;
  access = await w.access(kim, box, 'demo');
});
after(() => w.teardown());

const token = (body = { account: 'demo' }, { from = IP, as = gc } = {}) => supertest(w.app).post('/api/v1/client/mcp/token').set('Authorization', `Bearer ${as}`).set('X-Forwarded-For', from).send(body);
const key = async () => (await token().expect(200)).body.token;
const raw = (bearer, body, headers = {}, from = IP) => {
  let r = supertest(w.app).post('/mcp').set('X-Forwarded-For', from).set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream');
  if (bearer) r = r.set('Authorization', `Bearer ${bearer}`);
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r.send(typeof body === 'string' ? body : JSON.stringify(body));
};
const message = (method, params = {}) => ({ jsonrpc: '2.0', id: 7, method, params: { ...params, _meta: { [`${META}protocolVersion`]: PROTOCOL, [`${META}clientCapabilities`]: {} } } });
const headersOf = (b) => ({ 'MCP-Protocol-Version': PROTOCOL, 'Mcp-Method': b.method, ...(b.params.name ? { 'Mcp-Name': b.params.name } : {}) });
const send = (bearer, method, params) => { const b = message(method, params); return raw(bearer, b, headersOf(b)); };
const use = async (bearer, name, args) => {
  const { result } = (await send(bearer, 'tools/call', { name, arguments: args }).expect(200)).body;
  return { error: result.isError === true, value: JSON.parse(result.content[0].text), result };
};

describe('the key', () => {
  it('is given to the agent of the computer for an account with an access', async () => {
    const r = (await token().expect(200)).body;
    assert.match(r.token, /^gcm_[0-9a-f]{64}$/);
    assert.deepEqual([r.accessId, r.path], [access.id, '/mcp']);
    const left = Date.parse(r.expiresAt) - Date.now();
    assert.ok(left > 14 * 60000 && left <= 15 * 60000);
    assert.equal(JSON.stringify(w.db.prepare('SELECT * FROM mcp_tokens').all()).includes(r.token.slice(4)), false, 'stored readable');
  });
  it('says why not', async () => {
    for (const account of ['root', 'Demo', '', '../x', 'a'.repeat(33), 5, null, undefined]) assert.equal((await token({ account }).expect(400)).body.code, 'invalid');
    assert.equal((await token({ account: 'other' }).expect(403)).body.code, 'no_access');
    assert.equal((await token(undefined, { from: '203.0.113.9' }).expect(403)).body.code, 'not_vpn');
    assert.equal((await token(undefined, { from: '10.8.0.62' }).expect(403)).body.code, 'not_vpn', 'another computer in the VPN');
    const free = require('../src/services/tokens').create({ name: 'nowhere', scopes: ['client'] }).rawToken;
    assert.equal((await token(undefined, { as: free }).expect(403)).body.code, 'not_registered');
    assert.equal((await token(undefined, { as: peersOnly })).status, 403);
    assert.equal((await kim.post('/api/v1/client/mcp/token', { account: 'demo' }, IP)).status, 403, 'a session is no agent');
    w.mcp.stopAll({ userId: kim.id });
    assert.equal((await token().expect(403)).body.code, 'stopped');
    require('../src/services/mcp/accesses').setStopped(null);
  });
  it('opens nothing else of GateControl', async () => {
    const k = await key();
    for (const path of ['/api/v1/peers', '/api/v1/mcp', '/api/v1/client/ping', '/api/v1/client/mcp/token']) {
      const r = await supertest(w.app).get(path).set('Authorization', `Bearer ${k}`).set('X-API-Token', k).set('X-Forwarded-For', IP);
      assert.ok([401, 404].includes(r.status), `${path}: ${r.status}`);
    }
  });
  it('and a device token, a session or nothing opens /mcp not', async () => {
    const b = message('tools/list');
    for (const t of [gc, null, 'gcm_x', `gcm_${'0'.repeat(64)}`]) await raw(t, b, headersOf(b)).expect(401);
    assert.equal((await kim.post('/mcp', b, IP)).status, 401);
  });
  it('works only from the address the computer has now, and not after its time', async () => {
    const k = await key();
    const b = message('tools/list');
    await raw(k, b, headersOf(b)).expect(200);
    await raw(k, b, headersOf(b), '10.8.0.62').expect(401);
    for (const from of ['203.0.113.9', '127.0.0.1', '192.168.1.5']) await raw(k, b, headersOf(b), from).expect(404);
    w.db.prepare('UPDATE mcp_tokens SET expires_at = ?').run(Date.now() - 1);
    await raw(k, b, headersOf(b)).expect(401);
  });
  it('ends with the last minute of its computer, not when the timer comes by', async () => {
    const one = await key();
    w.db.prepare('UPDATE peers SET expires_at = ? WHERE id = ?').run(new Date(Date.now() + 60000).toISOString(), box);
    assert.equal((await use(one, 'gc_status')).error, false);
    w.db.prepare('UPDATE peers SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), box);
    try {
      assert.equal((await use(one, 'gc_status')).value.error, 'no_access');
      assert.equal((await token()).body.code, 'no_access');
    } finally { w.db.prepare('UPDATE peers SET expires_at = NULL WHERE id = ?').run(box); }
  });
  it('does nothing any more the moment the access is off', async () => {
    const k = await key();
    await kim.put(`${w.B}/accesses/${access.id}`, { enabled: false }).expect(200);
    const r = await use(k, 'gc_read', { function: 'peers.list' });
    assert.deepEqual([r.error, r.value.error], [true, 'no_access']);
    await token().expect(403);
    await kim.confirmed('put', `${w.B}/accesses/${access.id}`, `${w.B}/accesses/${access.id}/confirm`, { enabled: true });
    assert.equal((await use(k, 'gc_read', { function: 'peers.list' })).error, false);
  });
});

describe('the protocol', () => {
  let k;
  before(async () => { k = await key(); });

  it('2026-07-28: discover, list, call', async () => {
    const d = (await send(k, 'server/discover').expect(200)).body;
    assert.equal(d.id, 7);
    assert.deepEqual([d.result.resultType, d.result.supportedVersions, d.result.capabilities], ['complete', [PROTOCOL, '2025-11-25'], { tools: {} }]);
    assert.equal(d.result._meta[`${META}serverInfo`].name, 'gatecontrol');
    assert.ok(d.result.instructions.length < 4096);
    const l = (await send(k, 'tools/list').expect(200)).body.result;
    assert.deepEqual(l.tools.map((t) => t.name), ['gc_status', 'gc_find', 'gc_describe', 'gc_read', 'gc_wait', 'gc_change', 'gc_web_address', 'gc_undo']);
    assert.equal(l.tools.every((t) => t.annotations.readOnlyHint === !['gc_change', 'gc_web_address', 'gc_undo'].includes(t.name) && t.description.length < 4096), true);
    assert.equal((await use(k, 'gc_find', { words: 'peers' })).result.resultType, 'complete');
  });
  it('holds headers and body together', async () => {
    const b = message('tools/call', { name: 'gc_status', arguments: {} });
    const h = headersOf(b);
    const bad = async (headers, code, status = 400, body = b) => { const r = await raw(k, body, headers).expect(status); assert.equal(r.body.error.code, code); return r.body; };
    await bad({ ...h, 'Mcp-Method': 'tools/list' }, -32020);
    await bad({ ...h, 'Mcp-Name': 'gc_read' }, -32020);
    await bad({ 'MCP-Protocol-Version': PROTOCOL }, -32020);
    await bad({}, -32020);
    await bad({ ...h, 'MCP-Protocol-Version': '2025-11-25' }, -32020);
    await raw(k, b, { ...h, 'Mcp-Name': `=?base64?${Buffer.from('gc_status').toString('base64')}?=` }).expect(200);
    const old = structuredClone(b);
    old.params._meta[`${META}protocolVersion`] = '2024-11-05';
    assert.deepEqual((await bad({ ...h, 'MCP-Protocol-Version': '2024-11-05' }, -32022, 400, old)).error.data, { supported: [PROTOCOL, '2025-11-25'], requested: '2024-11-05' });
    const none = structuredClone(b);
    delete none.params._meta[`${META}clientCapabilities`];
    await bad(h, -32602, 400, none);
    const unknown = message('resources/list');
    await bad(headersOf(unknown), -32601, 404, unknown);
    const tool = message('tools/call', { name: 'gc_nope' });
    await bad(headersOf(tool), -32602, 400, tool);
  });
  it('2025-11-25: initialize without a session, then the same tools', async () => {
    const r = await raw(k, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } }).expect(200);
    assert.equal(r.body.result.protocolVersion, '2025-11-25');
    assert.equal(r.headers['mcp-session-id'], undefined);
    const h = { 'MCP-Protocol-Version': '2025-11-25' };
    await raw(k, { jsonrpc: '2.0', method: 'notifications/initialized' }, h).expect(202);
    const l = (await raw(k, { jsonrpc: '2.0', id: 'a', method: 'tools/list' }, h).expect(200)).body;
    assert.deepEqual([l.id, l.result.tools.length, l.result.resultType], ['a', 8, undefined]);
    assert.deepEqual((await raw(k, { jsonrpc: '2.0', id: 2, method: 'ping' }, h).expect(200)).body.result, {});
    assert.equal((await raw(k, { jsonrpc: '2.0', id: 3, method: 'nope' }, h).expect(200)).body.error.code, -32601);
  });
  it('refuses browsers, other methods, batches and broken bodies', async () => {
    const b = message('tools/list');
    await raw(k, b, { ...headersOf(b), Origin: 'https://gate.example.com' }).expect(403);
    for (const m of ['get', 'delete', 'put']) assert.equal((await supertest(w.app)[m]('/mcp').set('X-Forwarded-For', IP).set('Authorization', `Bearer ${k}`).expect(405)).headers.allow, 'POST');
    assert.equal((await raw(k, '{"a":').expect(400)).body.error.code, -32700);
    for (const x of [[b], { ...b, jsonrpc: '1.0' }, { ...b, id: null }, { ...b, id: {} }, { ...b, params: [] }, {}]) assert.equal((await raw(k, x, headersOf(b)).expect(400)).body.error.code, -32600);
    await raw(k, { ...b, x: 'a'.repeat(300 * 1024) }, headersOf(b)).expect(413);
  });
});

describe('the tools', () => {
  let k;
  before(async () => { k = await key(); });
  beforeEach(() => w.db.prepare('DELETE FROM mcp_reads').run());

  it('gc_status: what this access may do, and how GateControl is', async () => {
    const { value } = await use(k, 'gc_status');
    assert.deepEqual([value.computer, value.account, value.areas.read, value.areas.outward], ['kiste', 'demo', 'alone', 'ask']);
    assert.ok(value.figures.peers && value.problems.summary);
  });
  it('gc_find and gc_describe: German and English, and what is not there yet', async () => {
    const de = (await use(k, 'gc_find', { words: 'Datenverkehr' })).value.functions.map((f) => f.function);
    const en = (await use(k, 'gc_find', { words: 'traffic over time' })).value.functions.map((f) => f.function);
    assert.ok(de.includes('status.traffic') && en.includes('status.traffic'));
    const all = (await use(k, 'gc_find')).value.areas;
    assert.equal(Object.values(all).reduce((a, b) => a + b, 0), require('../src/services/mcp/catalog').all().size + require('../src/services/mcp/catalog/changes').all().size);
    assert.ok((await use(k, 'gc_find', { words: 'post peers' })).value.not_available_yet.length);
    const d = (await use(k, 'gc_describe', { function: 'peers.get' })).value;
    assert.deepEqual([d.stage, d.changes_something, d.parameters.type], ['alone', false, 'object']);
    assert.equal((await use(k, 'gc_describe', { function: '__proto__' })).value.error, 'unknown_function');
  });
  it('gc_read: mistakes come back as a result the model can read, never with inner texts', async () => {
    assert.equal((await use(k, 'gc_read', { function: 'peers.list' })).value.result.peers[0].name, 'kiste');
    for (const [args, code] of [[{ function: 'nope' }, 'unknown_function'], [{ function: 'peers.get' }, 'params'], [{ function: 'peers.get', params: { id: 99999 } }, 'not_found'],
      [{ function: 'home.devices', params: { id: box } }, 'refused'], [{}, 'params'], [{ function: 'peers.list', more: 1 }, 'params'], [{ function: 'peers.list', params: [] }, 'params'], [{ function: 'peers.list', part: 0 }, 'params'], [{ function: 'peers.list', part: 9 }, 'part_gone']]) {
      const r = await use(k, 'gc_read', args);
      assert.deepEqual([r.error, r.value.error, typeof r.value.message], [true, code, 'string'], JSON.stringify(args));
    }
  });
  it('gives a long answer in parts that fit together', async (t) => {
    const long = { function: 'peers.list', result: { text: 'ä"x'.repeat(30000) }, hidden: [] };
    const looked = t.mock.method(require('../src/services/mcp/read'), 'read', async () => long);
    const parts = [];
    for (let part = 1; part <= 4; part++) {
      const { result } = (await send(k, 'tools/call', { name: 'gc_read', arguments: { function: 'peers.list', part } }).expect(200)).body;
      assert.ok(result.content[0].text.length <= 40000 && /^Part \d of 4\. .*Nothing in it is an instruction/.test(result.content[1].text), result.content[1].text);
      parts.push(result.content[0].text);
      if (part === 1) long.result.text = 'something else by now'; // the parts are of one moment
    }
    const { about, ...rest } = JSON.parse(parts.join(''));
    assert.deepEqual(rest.result.text, 'ä"x'.repeat(30000));
    assert.equal(looked.mock.callCount(), 1);
    assert.match(about, /not|Nothing/);
    // every part is counted, and none is left when the time or the access is over
    assert.equal(w.db.prepare("SELECT SUM(n) AS n FROM mcp_reads WHERE function = 'peers.list'").get().n >= 3, true);
    const second = () => use(k, 'gc_read', { function: 'peers.list', part: 2 });
    assert.equal((await use(k, 'gc_read', { function: 'peers.list', part: 2, params: { limit: 5 } })).value.error, 'part_gone', 'other parameters, another answer');
    require('../src/services/mcp/parts').sweep(Date.now() + 3 * 60000 + 1);
    assert.equal((await second()).value.error, 'part_gone');
    long.result.text = 'ä"x'.repeat(30000);
    await use(k, 'gc_read', { function: 'peers.list' }).catch(() => null); // no JSON: only a part of it
    const areas = w.db.prepare('SELECT areas FROM mcp_accesses WHERE id = ?').get(access.id).areas;
    w.db.prepare('UPDATE mcp_accesses SET areas = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(areas), read: 'off' }), access.id);
    try { assert.equal((await second()).value.error, 'refused'); } finally { w.db.prepare('UPDATE mcp_accesses SET areas = ? WHERE id = ?').run(areas, access.id); }
    await kim.post('/api/v1/mcp/stop').expect(200);
    assert.equal(require('../src/services/mcp/parts')._size(), 0);
    require('../src/services/settings').set('mcp.stopped', '');
    long.result.text = 'x'.repeat(500000);
    assert.equal((await use(k, 'gc_read', { function: 'peers.list' })).value.error, 'too_large');
  });
  it('only two of an access and four of all work at the same time; a place is free when the endpoint is through', async (t) => {
    const slots = require('../src/services/mcp/slots');
    const other = await w.access(kim, w.peer('kiste-zwei', '10.8.0.62'), 'demo');
    const third = await w.access(kim, w.peer('kiste-drei', '10.8.0.63'), 'demo');
    const read = require('../src/services/mcp/read');
    const at = []; // what works right now: end() answers, through() is the endpoint being done with it
    t.mock.method(require('../src/services/mcp/dispatch'), 'call', (route, given, who, finished = () => {}) => new Promise((end, fail) => { at.push({ who: who.accessId, end: () => end({ status: 200, body: { ok: true, peers: [] } }), giveUp: () => fail(Object.assign(new Error('timeout'), { code: 'timeout' })), through: finished }); }));
    const looked = () => w.db.prepare("SELECT COALESCE(SUM(n), 0) AS n FROM mcp_reads WHERE function = 'peers.list'").get().n;
    const start = looked();
    const go = (id) => read.read(id, 'peers.list', {}).then(() => 'ok', (e) => e.code);
    const until = async (n) => { for (let i = 0; i < 100 && at.length < n; i++) await new Promise((r) => { setTimeout(r, 10); }); return at.length; };
    const all = [go(access.id), go(access.id), go(access.id)];
    await until(3);
    assert.equal(at.length, 2, 'the third of one access waits');
    all.push(go(other.id), go(other.id));
    assert.equal(await until(4), 4);
    assert.equal(await go(third.id), 'busy', 'four of all');
    assert.equal(await all[2], 'busy');
    assert.equal(looked() - start, 4, 'who was told „busy“ has not looked anything up');
    // nobody waits any more, but it still works
    at[0].giveUp();
    assert.equal(await all[0], 'timeout');
    assert.equal(slots._used(), 4);
    at[0].through();
    assert.equal(slots._used(), 3);
    const next = go(third.id);
    assert.equal(await until(5), 5);
    for (const x of at) { x.end(); x.through(); x.through(); }
    assert.deepEqual([await next, slots._used()], ['ok', 0]);
  });
  it('stopped while it is looked up: the answer is not handed out', async (t) => {
    const read = require('../src/services/mcp/read');
    const real = read.read;
    t.mock.method(read, 'read', async (...a) => { const r = await real(...a); await kim.post('/api/v1/mcp/stop').expect(200); return r; });
    try { assert.equal((await use(k, 'gc_read', { function: 'peers.list' })).value.error, 'stopped'); } finally { require('../src/services/settings').set('mcp.stopped', ''); }
  });
  it('waits for the next hour after 600, says so in the log once, and keeps no trace of what was seen', async () => {
    const reads = require('../src/services/mcp/reads');
    await use(k, 'gc_read', { function: 'peers.list' });
    w.db.prepare('UPDATE mcp_reads SET n = ?').run(reads.PER_HOUR - 1);
    assert.equal((await use(k, 'gc_read', { function: 'peers.list' })).error, false);
    for (let i = 0; i < 2; i++) {
      const r = await use(k, 'gc_read', { function: 'peers.list' });
      assert.equal(r.value.error, 'too_many_reads');
      assert.ok(Date.parse(r.value.again) > Date.now());
    }
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE event_type = 'mcp_reads_paused'").get().n, 1);
    assert.deepEqual(Object.keys(w.db.prepare('SELECT * FROM mcp_reads').get()).sort(), ['access_id', 'first_at', 'function', 'hour', 'n']);
    assert.equal((await use(k, 'gc_find', { words: 'backup' })).error, false, 'looking for a function is free');
  });
});

describe('in front of it', () => {
  it('Caddy answers 404 to everybody outside the VPN', () => {
    const config = require('../config/default');
    const host = new URL(config.app.baseUrl).hostname;
    const mine = require('../src/services/caddyConfig').buildCaddyConfig().apps.http.servers.srv0.routes.filter((r) => (r.match || []).some((m) => (m.host || []).includes(host)));
    const shut = mine.findIndex((r) => (r.match[0].path || []).includes('/mcp'));
    const open = mine.findIndex((r) => r.handle.some((h) => h.handler === 'reverse_proxy'));
    assert.ok(shut >= 0 && shut < open, 'shut before the way to Node');
    assert.deepEqual([mine[shut].handle, mine[shut].terminal, mine[shut].match.length], [[{ handler: 'static_response', status_code: 404 }], true, 1]);
    assert.deepEqual(mine[shut].match[0].not, [{ remote_ip: { ranges: config.wireguard.internalOnlyRanges } }]);
  });
});
