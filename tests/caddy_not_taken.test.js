'use strict';

// Stored, but the web server does not have it (services/caddySync.js): whoever changed something hears of it with the answer,
// it is tried on until it is there, and nothing is loosened again quietly. The admin API is a small server here that can
// refuse, or answer 500 when read or loaded; with GC_TEST_CADDY it passes everything on to a real Caddy.

const http = require('node:http');
const net = require('node:net');
const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

let mode = 'up';
let live = null; // what the web server runs
const REAL = process.env.GC_TEST_CADDY || null;
const passOn = (req, body) => fetch(REAL + req.url, { method: req.method, headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:2019' }, ...(body ? { body } : {}) }).then(async (r) => [r.status, await r.text()]);
const admin = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const body = Buffer.concat(chunks).toString();
    const load = req.url === '/load';
    let [status, text] = [mode === 'load400' ? 400 : 500, 'broken'];
    if (mode === 'read500' ? !load : load && mode.startsWith('load')) { /* that is it */ } else if (REAL) [status, text] = await passOn(req, body); else { if (load) live = JSON.parse(body); [status, text] = [200, load ? '' : JSON.stringify(live)]; }
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(text);
  });
});

let app, w, sync, caddy, db, peer, port;
const setMode = async (m) => {
  mode = m;
  if (m === 'refused' && admin.listening) { admin.closeAllConnections(); await new Promise((r) => { admin.close(r); }); }
  if (m !== 'refused' && !admin.listening) await new Promise((r) => { admin.listen(port, '127.0.0.1', r); });
};
const running = async () => (REAL ? JSON.parse((await passOn({ url: '/config/', method: 'GET' }))[1]) : live);
/** Does the web server let somebody without the VPN reach it? null: it does not know the address */
const openFor = async (id) => { const x = JSON.stringify(await running()); return x.includes(`"gc_route_${id}"`) ? require('../src/services/assistant/plans/actions/webhosts').gateOf(await running(), id) === 'open' : null; };
const row = (id) => db.prepare('SELECT * FROM routes WHERE id = ?').get(id);
const later = async (fn, what) => { for (let i = 0; i < 500; i++) { if (await fn()) return; await new Promise((r) => { setTimeout(r, 10); }); } throw new Error(`never: ${what}`); };
const send = async (method, path, body) => { const r = await app.agent[method](`/api/v1${path}`).set('X-CSRF-Token', app.csrfToken).send(body); return r; };
const made = async (domain, extra = {}) => { const r = await send('post', '/routes', { domain, target_kind: 'peer', peer_id: peer, target_port: 5000, external_enabled: true, ...extra }); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.route.id; };

before(async () => {
  const free = net.createServer();
  port = await new Promise((r) => { free.listen(0, '127.0.0.1', () => r(free.address().port)); });
  await new Promise((r) => { free.close(r); });
  process.env.GC_CADDY_ADMIN_URL = `http://127.0.0.1:${port}`;
  await setMode('up');
  require('./helpers/test-env');
  const client = require('../src/services/caddyAdminClient');
  client._verifyLocalTls = async () => true; // nobody listens on 443 here
  w = require('./helpers/setup');
  app = await w.setup();
  app = { ...app, agent: app.agent || w.getAgent(), csrfToken: app.csrfToken || w.getCsrf() };
  db = require('../src/db/connection').getDb();
  sync = require('../src/services/caddySync');
  caddy = require('../src/services/caddyConfig');
  db.prepare("INSERT INTO domains (domain, status) VALUES ('example.com', 'verified')").run();
  peer = (await require('../src/services/peers').create({ name: 'nas' })).id;
  // from here on the web server is asked
  process.env.NODE_ENV = 'with-caddy';
});
beforeEach(async () => { await setMode('up'); sync._resetForTest({ firstMs: 40, maxMs: 80 }); });
after(async () => { process.env.NODE_ENV = 'test'; sync._resetForTest(); await setMode('refused'); w.teardown(); });

describe('the web server cannot be read', () => {
  it('„only in the VPN“ is stored and stays, the answer says that it is not there yet, and it gets there', async () => {
    const id = await made('a.example.com');
    assert.equal(await openFor(id), true);
    await setMode('read500');
    const r = await send('put', `/routes/${id}`, { external_enabled: false });
    assert.deepEqual([r.status, r.body.ok, r.body.web_server], [200, true, 'pending']);
    assert.deepEqual([row(id).external_enabled, await openFor(id), sync.isPending()], [0, true, true]);
    await setMode('up');
    await later(async () => !sync.isPending(), 'taken over');
    assert.equal(await openFor(id), false);
    const again = await send('put', `/routes/${id}`, { external_enabled: false });
    assert.equal(again.body.web_server, undefined);
  });

  it('switched off, several at once, deleted, a sign-in, guests, the page for blocked addresses: all of them say it', async () => {
    const [a, b, c, d] = [await made('b1.example.com'), await made('b2.example.com'), await made('b3.example.com'), await made('b4.example.com')];
    require('../src/services/shareLinks').ensureShareGate(d);
    await setMode('read500');
    for (const [method, path, body] of [['put', `/routes/${a}/toggle`], ['post', '/routes/bulk', { ids: [b], set: { external_enabled: false } }], ['delete', `/routes/${c}`], ['post', `/routes/${b}/auth`, { auth_type: 'email_password', email: 'kim@example.com', password: 'Wald-Kiesel-42!' }],
      ['delete', `/routes/${b}/auth`], ['post', `/routes/${d}/share-links/disable`], ['put', '/settings/route-block-default', { action: 'empty' }]]) {
      const r = await send(method, path, body);
      assert.deepEqual([r.status, r.body.web_server], [200, 'pending'], `${method} ${path} ${JSON.stringify(r.body)}`);
    }
    assert.deepEqual([row(a).enabled, row(b).external_enabled, row(c)], [0, 0, undefined]);
    await setMode('up');
    await later(async () => !sync.isPending(), 'taken over');
    assert.deepEqual([await openFor(a), await openFor(b), await openFor(c)], [null, false, null]);
  });
});

it('another sync got through first: the addresses of deleted devices are handed out again all the same', async () => {
  await setMode('read500');
  sync.release(['10.8.0.77']);
  assert.equal(await sync.syncUntilDone('test'), false);
  await setMode('up');
  await caddy.syncToCaddy();
  assert.equal(sync.isPending(), false);
  await later(async () => !sync.released().length, 'handed out');
});

describe('the web server refuses, or is not there', () => {
  for (const m of ['load400', 'load500', 'refused']) {
    it(`${m}: an error as before, and what was there stays, stored and served`, async () => {
      const id = await made(`c-${m}.example.com`);
      await setMode(m);
      const r = await send('put', `/routes/${id}`, { external_enabled: false });
      assert.ok(r.status >= 400 && r.body.ok === false, JSON.stringify(r.body));
      assert.equal(r.body.web_server, undefined, 'nothing was stored');
      assert.equal(row(id).external_enabled, 1);
      // a list of devices goes back as a whole, also the one that is switched off
      const l = await send('put', `/routes/${id}`, { acl_enabled: true, acl_peers: [peer] });
      assert.deepEqual([l.body.ok, row(id).acl_enabled, db.prepare('SELECT COUNT(*) AS n FROM route_peer_acl WHERE route_id = ?').get(id).n], [false, 0, 0]);
      // an access time holds from now on: stored, said, and tried on
      const t = await send('post', `/routes/${id}/access-rules`, { mode: 'block', schedule: 'Mo-So 00:00-23:59; Mo-So 23:00-01:00' });
      assert.deepEqual([t.status, t.body.web_server], [201, 'pending'], JSON.stringify(t.body));
      assert.equal((await send('delete', `/routes/${id}/access-rules/${t.body.id}`)).status, 200);
      // a sign-in is stored all the same: said, and tried on
      const s = await send('post', `/routes/${id}/auth`, { auth_type: 'email_password', email: 'kim@example.com', password: 'Wald-Kiesel-42!' });
      assert.deepEqual([s.status, s.body.web_server], [200, 'pending']);
      await setMode('up');
      await later(async () => !sync.isPending(), 'taken over');
      assert.equal(await openFor(id), true);
      assert.ok(JSON.stringify(await running()).includes('/route-auth/verify'));
    });
  }
});

describe('the web server of another instance', () => {
  it('told apart: stored, never tried on, and no error', async (t) => {
    const id = await made('d.example.com');
    const owner = require('../src/services/caddyOwner').getOwnerId();
    const theirs = JSON.stringify(await running()).replaceAll(owner, 'ffffffffffffffff');
    if (REAL) await passOn({ url: '/load', method: 'POST' }, theirs); else live = JSON.parse(theirs);
    for (let i = 0; i < 2; i++) {
      const r = await send('put', `/routes/${id}`, { external_enabled: i === 1 });
      assert.deepEqual([r.status, r.body.ok, r.body.web_server], [200, true, 'other_instance']);
    }
    assert.deepEqual([caddy.isForeign(), sync.isPending(), JSON.stringify(await running()).includes(owner)], [true, false, false]);
    const served = require('../src/services/mcp/catalog/changes/served');
    await assert.rejects(served(), { code: 'other_web_server' });
    assert.equal(sync.isPending(), false);
    t.after(async () => { const back = theirs.replaceAll('ffffffffffffffff', owner); if (REAL) await passOn({ url: '/load', method: 'POST' }, back); else live = JSON.parse(back); });
  });
});

it('the words for it are there, on the page and for Claude', () => {
  const layout = require('node:fs').readFileSync(require.resolve('../templates/aurora/layout.njk'), 'utf8');
  for (const l of ['de', 'en']) for (const k of ['web_server.pending', 'web_server.other_instance', 'mcp.ui.reason.not_served', 'mcp.ui.reason.other_web_server']) assert.ok(require(`../src/i18n/${l}.json`)[k], `${l} ${k}`);
  for (const k of ['web_server.pending', 'web_server.other_instance']) assert.ok(layout.includes(`'${k}'`));
  for (const l of ['de', 'en']) assert.ok(!/versucht|trying/.test(require(`../src/i18n/${l}.json`)['web_server.other_instance'] + require(`../src/i18n/${l}.json`)['mcp.ui.reason.other_web_server']));
});
