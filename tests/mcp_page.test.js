'use strict';

// The section „MCP-Zugang“ of the settings and the page of a computer (docs/feature-mcp.md „Oberfläche“): who sees it, the way there, what the API behind
// it says, and that a plugin can only link to it. The page itself: tests/e2e/scenarios/56-claude-code.js.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const B = '/api/v1/mcp';
let w, kim, box;
const linux = (id) => w.db.prepare("UPDATE peers SET client_platform = 'linux', client_version = '1.3.0' WHERE id = ?").run(id);
before(async () => { w = await world(); kim = await w.person('kim'); box = w.peer('kiste<b>', '10.8.0.61'); });
after(() => w.teardown());

describe('the page', () => {
  it('is for administrators, shows a name as text and cannot be shown inside another page', async () => {
    const r = await kim.get(`/settings/mcp/computers/${box}`).expect(200);
    assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.ok(r.text.includes('kiste&lt;b&gt;') && !r.text.includes('kiste<b>'));
    for (const id of ['0', 'x', '99999', '1%20']) assert.equal((await kim.get(`/settings/mcp/computers/${id}`)).headers.location, '/settings/mcp');
    const mia = await w.person('mia', { role: 'user', passkey: false });
    for (const p of [`/settings/mcp/computers/${box}`, '/settings/mcp']) {
      assert.equal((await mia.get(p)).headers.location, '/profile');
      assert.equal((await supertest(w.app).get(p)).headers.location.split('?')[0], '/login');
    }
  });

  it('one request has a page of its own, reached from the notice through the sign-in and nothing else', async () => {
    const id = `req_${'a1'.repeat(12)}`;
    const r = await kim.get(`/settings/mcp/requests/${id}`).expect(200);
    assert.ok(r.text.includes(`data-request="${id}"`));
    assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
    for (const bad of ['x', 'req_1', `${id}1`, `${id}%22`]) assert.equal((await kim.get(`/settings/mcp/requests/${bad}`)).headers.location, '/settings/mcp');
    assert.equal((await kim.get(`${B}/requests/${id}`)).status, 404);
    const to = (await supertest(w.app).get(`/portal/claude/${id}`).expect(302)).headers.location;
    assert.equal(to, `http://localhost:3000/login?returnTo=${encodeURIComponent(`/settings/mcp/requests/${id}`)}`);
    const { portalNext } = require('../src/services/portalTickets');
    const { safeApprovalsLink } = require('../src/middleware/auth');
    assert.equal(portalNext(`/portal/claude/${id}`), `/portal/claude/${id}`);
    assert.equal(safeApprovalsLink(`/settings/mcp/requests/${id}`), `/settings/mcp/requests/${id}`);
    for (const bad of [`${id}/x`, id.toUpperCase(), 'req_', `${id}?a=//boese.example`]) {
      assert.equal(portalNext(`/portal/claude/${bad}`), null, bad);
      assert.equal(safeApprovalsLink(`/settings/mcp/requests/${bad}`), null, bad);
      assert.ok(!/boese/.test((await supertest(w.app).get(`/portal/claude/${bad}`)).headers.location || ''));
    }
    const mia = await w.person('mia-zwei', { role: 'user', passkey: false });
    assert.equal((await mia.get(`/settings/mcp/requests/${id}`)).headers.location, '/profile');
  });

  it('the addresses from before lead on, also with a request and for a while, and to nothing else', async () => {
    const id = `req_${'b2'.repeat(12)}`;
    const a = await w.access(kim, box, 'alt');
    for (const [from, to] of [['/claude-code', '/settings/mcp'], [`/claude-code/${id}`, `/settings/mcp/requests/${id}`], [`/peers/${box}/claude`, `/settings/mcp/computers/${box}`],
      [`/claude-code/access/${a.id}/start`, `/settings/mcp/access/${a.id}/start`], [`/claude-code/access/${a.id}/changes`, `/settings/mcp/access/${a.id}/changes`],
      ['/claude-code/access/1/other', '/settings/mcp'], ['/claude-code/%2F%2Fexample.com', '/settings/mcp'], ['/peers/x/claude', '/settings/mcp']]) {
      const r = await kim.get(from);
      assert.deepEqual([r.status, r.headers.location], [302, to], from);
    }
    await kim.get(`/settings/mcp/access/${a.id}/start`).expect(200);
    assert.equal(require('../src/middleware/auth').safeApprovalsLink(`/claude-code/${id}`), `/settings/mcp/requests/${id}`, 'also behind the sign-in');
    w.db.prepare('DELETE FROM mcp_accesses WHERE id = ?').run(a.id);
  });

  it('is a section of the settings, not in the menu; a request that waits is announced in both', async () => {
    const menu = (await kim.get('/peers').expect(200)).text;
    assert.ok(!menu.includes('nav-claude') && !menu.includes('mcp-nav-badge') && !/class="nav-item[^>]*>[^<]*(?:<svg.*?<\/svg>)?Claude Code/.test(menu));
    const section = (await kim.get('/settings/mcp').expect(200)).text;
    assert.match(section, /href="\/settings\/mcp" data-section="mcp" aria-current="page"/);
    assert.ok(section.includes(require('../src/i18n/de.json')['st.nav.mcp']) || section.includes(require('../src/i18n/en.json')['st.nav.mcp']));
    linux(box);
    const a = await w.access(kim, box, 'wartet');
    const now = Date.now();
    const add = (id, state, byPerson, until) => w.db.prepare("INSERT INTO mcp_requests (id, access_id, owner_user_id, state, stage, digest, content, catalog_version, reason, request_key, created_at, expires_at, by_person) VALUES (?, ?, ?, ?, 'ask', 'x', ?, 'x', '', ?, ?, ?, ?)").run(id, a.id, kim.id, state, id, id, now, until, byPerson);
    const waits = `req_${'c3'.repeat(12)}`;
    add(waits, 'open', 0, now + 60000);
    add(`req_${'c4'.repeat(12)}`, 'open', 0, now - 1);
    add(`req_${'c5'.repeat(12)}`, 'open', 1, now + 60000);
    add(`req_${'c6'.repeat(12)}`, 'done', 0, now + 60000);
    assert.match((await kim.get('/peers')).text, /id="mcp-nav-badge"[^>]*>1<\/span>/);
    const o = (await kim.get('/api/v1/settings/overview').expect(200)).body.data;
    assert.deepEqual(o.attention.filter((x) => x.section === 'mcp').map((x) => [x.kind, x.href, x.params.computer]), [['mcp_request', `/settings/mcp/requests/${waits}`, 'kiste<b>']]);
    assert.equal(o.states.mcp.key, 'st.state.mcp_asks');
    w.db.prepare('DELETE FROM mcp_requests WHERE access_id = ?').run(a.id);
    assert.ok(!(await kim.get('/peers')).text.includes('mcp-nav-badge'));
    w.db.prepare('DELETE FROM mcp_accesses WHERE id = ?').run(a.id);
    for (const l of ['de', 'en']) {
      const s = require(`../src/i18n/${l}.json`);
      const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'settings-mcp.js'), 'utf8');
      for (const [, k] of src.matchAll(/'(st\.mcp\.[a-z_.]+)'/g)) assert.ok(s[k], `${l} ${k}`);
      for (const k of ['none', 'off', 'stopped', 'blocked', 'waiting', 'on']) assert.ok(s[`st.mcp.is.${k}`], k);
    }
  });

  it('knows the Linux computers with the agent and whether their agent can do it', async () => {
    const two = w.peer('werkbank', '10.8.0.62');
    linux(two);
    assert.deepEqual((await kim.get(`${B}/computers`)).body.computers.map((c) => c.id).sort(), [box, two].sort());
    w.db.prepare('DELETE FROM api_tokens WHERE peer_id = ?').run(two);
    assert.deepEqual((await kim.get(`${B}/computers`)).body.computers.map((c) => c.id), [box], 'without the agent it is none');
    const { onServer, ...computer } = (await kim.get(`${B}/computers/${box}`)).body.computer;
    assert.deepEqual(computer, { id: box, name: 'kiste<b>', online: false, agent: '1.3.0', ready: false, old: true });
    assert.ok(['no', 'ask'].includes(onServer), 'what this machine shows of its network (mcp_on_server.test.js)');
    const agent = require('../src/services/tokens').create({ name: 'agent2', scopes: ['client'], peerId: box }).rawToken;
    const says = (h) => supertest(w.app).get('/api/v1/client/ping').set('Authorization', `Bearer ${agent}`).set('X-Client-Platform', 'linux').set(h);
    const ready = async () => (await kim.get(`${B}/computers/${box}`)).body.computer.ready;
    await says({ 'X-Client-Features': 'x, mcp' });
    assert.equal(await ready(), true, 'the agent says that it can');
    await says({});
    assert.equal(await ready(), false, 'an older version was put in again');
    await kim.get(`${B}/computers/999`).expect(404);
  });

  it('after a restart with a new version the agent opens its channel first: what it can do is known with its version', async (t) => {
    const two = w.peer('laptop', '10.8.0.63');
    linux(two);
    const token = require('../src/services/tokens').create({ name: 'agent3', scopes: ['client'], peerId: two }).rawToken;
    const head = { Authorization: `Bearer ${token}`, 'X-Client-Platform': 'linux', 'X-Client-Type': 'linux', 'X-Client-Version': '1.5.0' };
    const seen = async () => { const { agent, ready, old } = (await kim.get(`${B}/computers/${two}`)).body.computer; return [agent, ready, old]; };
    const old = async () => { await supertest(w.app).get('/api/v1/client/ping').set({ ...head, 'X-Client-Version': '1.3.0' }); };
    await old();
    assert.deepEqual(await seen(), ['1.3.0', false, true]);
    // the line that updates it, only with an https address and only while it is needed
    const config = require('../config/default').app;
    const was = config.baseUrl;
    t.after(() => { config.baseUrl = was; });
    const line = async () => (await kim.get(`${B}/computers/${two}`)).body.computer.update;
    config.baseUrl = 'https://gate.example.test';
    assert.equal(await line(), 'wget -qO- https://gate.example.test/agent.sh | sh');
    config.baseUrl = 'http://gate.example.test';
    assert.equal(await line(), undefined);
    config.baseUrl = was;
    const server = w.app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await new Promise((ok) => server.once('listening', ok));
    // the heartbeat of the plugins
    await supertest(w.app).get('/api/v1/client/plugins').set({ ...head, 'X-Client-Features': 'mcp' });
    assert.deepEqual(await seen(), ['1.5.0', true, false]);
    await old();
    assert.deepEqual(await seen(), ['1.3.0', false, true]);
    // the channel stays open
    const channel = await new Promise((ok, no) => { const q = require('node:http').get({ port: server.address().port, host: '127.0.0.1', path: '/api/v1/client/push', headers: { ...head, 'X-Client-Features': 'mcp' } }, (r) => ok({ q, r })); q.on('error', no); });
    channel.q.on('error', () => {});
    assert.equal(channel.r.statusCode, 200);
    assert.deepEqual(await seen(), ['1.5.0', true, false]);
    channel.q.destroy();
    // new enough, but not said yet: not „too old“
    await supertest(w.app).get('/api/v1/client/ping').set(head);
    assert.deepEqual(await seen(), ['1.5.0', false, false]);
  });

  it('offers only what can be used; internet never alone', async () => {
    const areas = (await kim.get(B).expect(200)).body.areas;
    assert.deepEqual(areas.filter((a) => a.usable.length).map((a) => [a.id, a.usable]), [['read', ['alone', 'off']], ['vpn_own', ['alone', 'ask', 'off']], ['outward', ['ask', 'off']], ['devices', ['alone', 'ask', 'off']], ['home', ['alone', 'ask', 'off']], ['maintenance', ['ask', 'off']], ['personal', ['ask', 'off']], ['server', ['ask', 'off']]]);
    assert.ok(!areas.find((a) => a.id === 'outward').modes.includes('alone'));
    for (const l of ['de', 'en']) {
      const s = require(`../src/i18n/${l}.json`);
      for (const a of areas.filter((x) => x.usable.length)) assert.ok(s[`mcp.area.${a.id}`] && s[`mcp.area.${a.id}.sub`]);
      const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'claude-code.js'), 'utf8');
      for (const [k] of src.matchAll(/mcp\.ui\.[a-z_0-9.]+[a-z_0-9]/g)) if (!Object.keys(s).some((x) => x.startsWith(`${k}.`))) assert.ok(s[k], `${l} ${k}`);
    }
  });

  it('the log says what was looked up and who changed what, not what was seen', async () => {
    const a = await w.access(kim, box, 'demo');
    const reads = require('../src/services/mcp/reads');
    const hour = Math.floor(Date.now() / 3600000) * 3600000;
    for (const [f, min] of [['peers.list', 26], ['peers.list', 40], ['routes.list', 31]]) reads.count(a.id, f, hour + min * 60000);
    await kim.put(`${B}/accesses/${a.id}`, { enabled: false }).expect(200);
    const { entries } = (await kim.get(`${B}/accesses/${a.id}/log`).expect(200)).body;
    const looked = entries.find((e) => e.kind === 'read');
    assert.equal(looked.at, new Date(hour + 26 * 60000).toISOString(), 'the first time, not the beginning of the hour');
    assert.deepEqual([looked.reads, looked.areas, looked.functions.map((f) => f.n)], [3, 2, [2, 1]]);
    assert.deepEqual(entries.filter((e) => e.kind !== 'read').map((e) => [e.kind, e.by]), [['off', 'Name kim'], ['created', 'Name kim']]);
    await kim.get(`${B}/accesses/999/log`).expect(404);
  });
});

describe('a plugin', () => {
  it('can only open the page, with nothing but a checked number, and only one for remote access on an admin page', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'plugin-bridge.js'), 'utf8');
    assert.match(src, /m\.type === 'gc-claude-code'\) \{\s*\/\/[^\n]*\n\s*if \(remoteOn && !base\.includes\('\/portal\/'\) && Number\.isSafeInteger\(m\.peer\) && m\.peer > 0 && maySwitch\(frame\)\) \{ setModal\(false\); window\.location\.assign\('\/settings\/mcp\/computers\/' \+ m\.peer\); \}/);
    assert.equal(src.split('gc-claude-code').length, 2);
  });
});
