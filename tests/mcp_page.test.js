'use strict';

// The page „Claude Code“ of a computer (docs/feature-mcp.md „Oberfläche“): who sees it, the way there, what the API behind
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
    const r = await kim.get(`/peers/${box}/claude`).expect(200);
    assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.ok(r.text.includes('kiste&lt;b&gt;') && !r.text.includes('kiste<b>'));
    for (const id of ['0', 'x', '99999', '1%20']) assert.equal((await kim.get(`/peers/${id}/claude`)).headers.location, '/peers');
    const mia = await w.person('mia', { role: 'user', passkey: false });
    for (const p of [`/peers/${box}/claude`, '/claude-code']) {
      assert.equal((await mia.get(p)).headers.location, '/profile');
      assert.equal((await supertest(w.app).get(p)).headers.location.split('?')[0], '/login');
    }
  });

  it('one request has a page of its own, reached from the notice through the sign-in and nothing else', async () => {
    const id = `req_${'a1'.repeat(12)}`;
    const r = await kim.get(`/claude-code/${id}`).expect(200);
    assert.ok(r.text.includes(`data-request="${id}"`));
    assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
    for (const bad of ['x', 'req_1', `${id}1`, `${id}%22`]) assert.equal((await kim.get(`/claude-code/${bad}`)).headers.location, '/claude-code');
    assert.equal((await kim.get(`${B}/requests/${id}`)).status, 404);
    const to = (await supertest(w.app).get(`/portal/claude/${id}`).expect(302)).headers.location;
    assert.equal(to, `http://localhost:3000/login?returnTo=${encodeURIComponent(`/claude-code/${id}`)}`);
    const { portalNext } = require('../src/services/portalTickets');
    const { safeApprovalsLink } = require('../src/middleware/auth');
    assert.equal(portalNext(`/portal/claude/${id}`), `/portal/claude/${id}`);
    assert.equal(safeApprovalsLink(`/claude-code/${id}`), `/claude-code/${id}`);
    for (const bad of [`${id}/x`, id.toUpperCase(), 'req_', `${id}?a=//boese.example`]) {
      assert.equal(portalNext(`/portal/claude/${bad}`), null, bad);
      assert.equal(safeApprovalsLink(`/claude-code/${bad}`), null, bad);
      assert.ok(!/boese/.test((await supertest(w.app).get(`/portal/claude/${bad}`)).headers.location || ''));
    }
    const mia = await w.person('mia-zwei', { role: 'user', passkey: false });
    assert.equal((await mia.get(`/claude-code/${id}`)).headers.location, '/profile');
  });

  it('is in the menu once there is a Linux computer with the agent; one: straight there, several: a choice', async () => {
    const menu = async () => (await kim.get('/peers')).text.includes('id="nav-claude"');
    assert.equal(await menu(), false);
    assert.match((await kim.get('/claude-code').expect(200)).text, /href="\/peers"/);
    linux(box);
    assert.equal(await menu(), true);
    assert.equal((await kim.get('/claude-code')).headers.location, `/peers/${box}/claude`);
    const two = w.peer('werkbank', '10.8.0.62');
    linux(two);
    const text = (await kim.get('/claude-code').expect(200)).text;
    assert.ok(text.includes(`href="/peers/${box}/claude"`) && text.includes(`href="/peers/${two}/claude"`));
    w.db.prepare('DELETE FROM api_tokens WHERE peer_id = ?').run(two);
    assert.deepEqual((await kim.get(`${B}/computers`)).body.computers.map((c) => c.id), [box], 'without the agent it is none');
    assert.deepEqual((await kim.get(`${B}/computers/${box}`)).body.computer, { id: box, name: 'kiste<b>', online: false, agent: '1.3.0', ready: false, old: true });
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
    assert.match(src, /m\.type === 'gc-claude-code'\) \{\s*\/\/[^\n]*\n\s*if \(remoteOn && !base\.includes\('\/portal\/'\) && Number\.isSafeInteger\(m\.peer\) && m\.peer > 0\) \{ setModal\(false\); window\.location\.assign\('\/peers\/' \+ m\.peer \+ '\/claude'\); \}/);
    assert.equal(src.split('gc-claude-code').length, 2);
  });
});
