'use strict';

// The files of an SSH device in the apps (routes/api/client/remoteFiles.js, gc.remote version 16, docs/feature-ssh-files.md
// „In den Apps“): the same requests as on the page, but a ticket is one app's from the start — no browser and no other device
// opens it, and no app one of a browser. What takes the access of the person, the app or its VPN device away ends the
// transfers now. The whole app with a real plugin process, an ssh2 server and the real sftp-server in a folder of the test.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const supertest = require('supertest');
const argon2 = require('argon2');
const real = require('./helpers/sftpServer');
const bridge = require('./helpers/sshBridge');
const { SUDO } = require('./helpers/fakeSudo');
const { remotePackage } = require('./helpers/plugins');
const { setup, teardown, getCsrf } = require('./helpers/setup');

const ID = 'gatecontrol-remote';
const LOGIN = 'Mia!Muster12345';
const PW = 'Geheim-81';
const BASE = '/api/v1/client/remote/files';
const REF = 'X-GC-Remote-Ref';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const id = (s) => Buffer.from(s).toString('base64url');

describe('files of an SSH device in the apps', { skip: real.skip }, () => {
  let app, agent, csrf, plugins, db, H, sessions, areas, revoke, tokens, targets, origEndpoint, cred, hash, device, top, home, server, port, opener;
  const api = (method, p, body) => agent[method]('/api/v1' + p).set('X-CSRF-Token', csrf).send(body || {});
  const call = async (name, args = {}) => (await api('post', `/plugins/${ID}/api/call`, { api: name, args }).expect(200)).body;
  const logs = () => db.prepare("SELECT * FROM activity_log WHERE event_type LIKE 'remote_file_%' ORDER BY id").all().map((r) => ({ ...r, details: JSON.parse(r.details) }));
  const csrfOf = (html) => html.match(/name="_csrf"\s+value="([^"]+)"/)[1];

  function person(name) {
    const uid = H.makeUser(name);
    db.prepare('UPDATE users SET password_hash = ?, self_service_enabled = 1 WHERE id = ?').run(hash, uid);
    return { id: uid, username: db.prepare('SELECT username FROM users WHERE id = ?').get(uid).username, dev: H.makeDevice(uid, { name: name + '-pc', platform: 'windows' }) };
  }
  async function browser(p) {
    const a = supertest.agent(server);
    const { text } = await a.get('/login');
    await a.post('/login').type('form').send({ username: p.username, password: LOGIN, _csrf: csrfOf(text) }).expect(302);
    return a;
  }
  const TARGET = { id: 'srv', name: 'Debian-Server', host: '10.8.0.250', port: 22 };
  const ticket = (p, o = {}) => call('session', { user: p.id, protocol: 'ssh', engine: 'files', files: { mode: 'control' }, target: TARGET, credential: cred, device: p.dev.tokenId, ...o });
  const refOf = async (p, o) => { const t = await ticket(p, o); assert.equal(t.ok, true, JSON.stringify(t)); return t.result.ref; };

  /** Requests of an app: its token, the ref in the header. */
  function client(dev, ref) {
    const as = (q) => q.set('X-API-Token', dev.raw).set('X-Client-Platform', 'windows').set(REF, ref);
    return {
      dev, ref,
      send: (body) => as(supertest(server).post(BASE + '/do')).send(body),
      act: async (body, status = 200) => { const r = await as(supertest(server).post(BASE + '/do')).send(body); assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; },
      put: (u, at, d) => as(supertest(server).put(`${BASE}/upload/${u}?at=${at}`)).set('Content-Type', 'application/octet-stream').send(d),
      get: (key) => as(supertest(server).get(`${BASE}/download/${key}`)).buffer(true).parse((r, done) => { const b = []; r.on('data', (x) => b.push(x)); r.on('end', () => done(null, Buffer.concat(b))); }),
    };
  }
  /** A request of an app that stays open → { done: Promise<status | 'broken'> } */
  function slow(c, method, address, write) {
    const out = { started: false };
    out.done = new Promise((resolve) => {
      const q = http.request({ port, host: '127.0.0.1', method, path: address, headers: { 'X-API-Token': c.dev.raw, [REF]: c.ref, ...(write ? { 'Content-Length': 1000, 'Content-Type': 'application/octet-stream' } : {}) } }, (res) => {
        out.started = true;
        if (res.statusCode !== 200) { res.resume(); resolve(res.statusCode); return; }
        res.on('aborted', () => resolve('broken')); res.on('error', () => resolve('broken')); res.on('end', () => resolve(200));
      });
      q.on('error', () => resolve('broken'));
      if (write) q.write('x'); else q.end();
    });
    return out;
  }

  before(async () => {
    ({ app, agent } = await setup());
    csrf = getCsrf();
    hash = await argon2.hash(LOGIN);
    plugins = require('../src/services/plugins');
    db = require('../src/db/connection').getDb();
    H = require('./helpers/notify');
    sessions = require('../src/services/remote/sessions');
    areas = require('../src/services/remote/files/areas');
    revoke = require('../src/services/remote/revoke');
    tokens = require('../src/services/tokens');
    targets = require('../src/services/remote/targets');
    opener = require('../src/services/remote/files/open');
    top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-apps-')));
    home = path.join(top, 'home');
    fs.mkdirSync(home);
    fs.mkdirSync(path.join(top, 'bin'));
    fs.writeFileSync(path.join(top, 'bin', 'sudo'), SUDO, { mode: 0o755 });
    opener._paths = [real.bin];
    device = await bridge.start({ cwd: home, env: { ...process.env, PATH: `${path.join(top, 'bin')}:${process.env.PATH}`, MODE: 'ask', RIGHT: PW, SEEN: path.join(top, 'seen') } });
    origEndpoint = targets.endpoint;
    targets.endpoint = async () => ({ host: '127.0.0.1', port: device.port, gatewayPeerId: null, lanHost: null, lanPort: null, listener: null });
    server = http.createServer(app);
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    port = server.address().port;
    const i = await agent.post('/api/v1/plugins/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(remotePackage()).expect(200);
    await api('post', '/plugins/install', { token: i.body.token, accept: true }).expect(200);
    for (let n = 0; n < 50; n++) { const r = await agent.get(`/api/v1/plugins/${ID}/api/has`); if (r.status === 200 && r.body.version) break; await wait(100); }
    cred = (await call('vault.put', { username: 'demo', password: 'x' })).result.handle;
    require('../src/services/remote/hostKeys').pin(ID, { targetId: 'srv', ...device.fingerprint });
  });
  beforeEach(() => {
    for (const [ref] of [...areas._areas]) areas.leave(ref);
    for (const f of fs.readdirSync(home)) fs.rmSync(path.join(home, f), { recursive: true, force: true });
    db.prepare("DELETE FROM activity_log WHERE event_type LIKE 'remote_file_%'").run();
    require('../src/services/remote/files/tries')._reset();
  });
  after(async () => {
    opener._paths = null;
    targets.endpoint = origEndpoint;
    device.stop();
    server.close();
    server.closeAllConnections();
    await plugins.stop();
    teardown();
    fs.rmSync(top, { recursive: true, force: true });
  });

  it('the plugin names the app: one of this person, for a terminal or files only', async () => {
    const [p, q] = [person('names'), person('names2')];
    for (const bad of [{ device: 'x' }, { device: 0 }, { device: {} }, { engine: 'guac', files: undefined }]) assert.equal((await ticket(p, bad)).code, 'ERR_INVALID', JSON.stringify(bad));
    for (const bad of [{ device: q.dev.tokenId }, { device: 999999 }]) assert.equal((await ticket(p, bad)).code, 'ERR_REMOTE_NOT_ALLOWED', JSON.stringify(bad));
    assert.equal((await ticket(p)).ok, true);
    assert.equal((await ticket(p, { device: String(p.dev.tokenId) })).ok, true);
  });

  it('look, upload in parts and go on, download, ZIP — the answers of the page', async () => {
    const p = person('works');
    const a = client(p.dev, await refOf(p));
    const s = await a.act({ op: 'start' });
    assert.deepEqual([Buffer.from(s.home, 'base64url').toString(), s.write, s.sudo, s.account], [home, true, false, 'demo']);
    const dir = s.dir;
    const u = await a.act({ op: 'upload', dir, name: 'neu.txt', size: 6 });
    assert.deepEqual([u.part, u.name], [8 * 1024 * 1024, 'neu.txt']);
    assert.deepEqual((await a.put(u.upload, 0, Buffer.from('abc')).expect(200)).body, { ok: true, at: 3 });
    // the answer got lost: the server says where it stands
    assert.deepEqual((await a.put(u.upload, 0, Buffer.from('abc')).expect(409)).body, { ok: false, error: 'offset', at: 3 });
    // the connection to the device broke off: the same ticket goes on
    areas._areas.get(a.ref).w.client.end();
    for (let i = 0; i < 100 && !areas._areas.get(a.ref).w.sftp.closed; i++) await wait(10);
    await a.put(u.upload, 3, Buffer.from('def')).expect(200);
    await a.act({ op: 'upload_finish', upload: u.upload });
    assert.equal(fs.readFileSync(path.join(home, 'neu.txt'), 'utf8'), 'abcdef');
    assert.deepEqual((await a.act({ op: 'list', dir })).entries.filter((e) => !e.hidden).map((e) => e.name), ['neu.txt']);
    const key = (await a.act({ op: 'download', dir, id: id('neu.txt') })).download;
    const d = await a.get(key).expect(200);
    assert.equal(d.body.toString(), 'abcdef');
    assert.deepEqual([d.headers['content-type'], d.headers['content-length'], d.headers['cache-control'], d.headers['x-content-type-options']], ['application/octet-stream', '6', 'no-store', 'nosniff']);
    assert.match(d.headers['content-disposition'], /^attachment;/);
    assert.equal((await a.get(key)).status, 404, 'good once');
    const z = await a.act({ op: 'zip', dir, ids: [id('neu.txt')], seen: ['file'], lang: 'de' });
    assert.equal((await a.get(z.download).expect(200)).body.subarray(0, 2).toString(), 'PK');
    assert.equal((await a.act({ op: 'nope' }, 400)).error, 'invalid');
    const row = db.prepare("SELECT * FROM remote_sessions WHERE engine = 'files' AND user_id = ? ORDER BY id DESC").get(p.id);
    assert.deepEqual([row.via, row.status], ['app', 'active']);
    const l = logs();
    assert.deepEqual(l.map((x) => [x.details.action, x.details.via, x.details.userId]), [['upload', 'app', p.id], ['download', 'app', p.id], ['download', 'app', p.id]]);
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM activity_log').all()).includes(a.ref));
    await a.act({ op: 'bye' });
    assert.equal(areas._areas.has(a.ref), false);
    assert.equal((await a.act({ op: 'start' }, 410)).error, 'ended', 'an app that closed it does not come back');
  });

  it('only this person in this very app: no other device, no other person, no browser — also before it was opened', async () => {
    const [p, q] = [person('mine'), person('other')];
    const second = H.makeDevice(p.id, { name: 'second', platform: 'android' });
    const web = await browser(p);
    // a page of its own gives the browser a CSRF token
    const token = JSON.parse((await web.get('/remote/session/' + await refOf(p, { device: undefined })).expect(200)).text.match(/id="rf-cfg"[^>]*>([^<]+)</)[1]).csrf;
    const ref = await refOf(p);
    const start = { op: 'start' };
    const refused = async () => {
      assert.equal((await client(second, ref).act(start, 410)).error, 'ended');
      assert.equal((await client(q.dev, ref).act(start, 410)).error, 'ended');
      await web.get('/remote/session/' + ref).expect(404);
      await web.post(`/remote/session/${ref}/files/do`).set('X-CSRF-Token', token).send(start).expect(410);
      for (const dev of [second, q.dev]) await supertest(server).post('/api/v1/client/remote/term-token').set('X-API-Token', dev.raw).send({ ref }).expect(404);
    };
    await refused();
    const a = client(p.dev, ref);
    await a.act(start);
    await refused();
    const u = await a.act({ op: 'upload', dir: id(home), name: 'x', size: 1 });
    fs.writeFileSync(path.join(home, 'g'), 'geheim');
    const { download } = await a.act({ op: 'download', dir: id(home), id: id('g') });
    for (const dev of [second, q.dev]) {
      const c = client(dev, ref);
      assert.equal((await c.put(u.upload, 0, Buffer.from('b'))).status, 410);
      assert.equal((await c.get(download)).status, 410);
    }
    assert.equal((await a.get(download)).body.toString(), 'geheim', 'nobody used it up');
  });

  it('no app takes a ticket of a browser, and the page still opens afterwards', async () => {
    const p = person('web');
    const web = await browser(p);
    for (const o of [{ device: undefined }, { device: undefined, engine: 'term' }]) {
      const ref = await refOf(p, o);
      assert.equal((await client(p.dev, ref).act({ op: 'start' }, 410)).error, 'ended');
      await web.get('/remote/session/' + ref).expect(200);
      assert.equal((await client(p.dev, ref).act({ op: 'start' }, 410)).error, 'ended');
    }
    // a terminal an app may open as ever does not bring files it was not made for
    const ref = await refOf(p, { device: undefined, engine: 'term' });
    await supertest(server).post('/api/v1/client/remote/term-token').set('X-API-Token', p.dev.raw).send({ ref }).expect(200);
    assert.equal((await client(p.dev, ref).act({ op: 'start' }, 410)).error, 'ended');
  });

  it('beside a terminal: one ref for both; without files there are none; only the files end', async () => {
    const p = person('beside');
    const ref = await refOf(p, { engine: 'term' });
    const a = client(p.dev, ref);
    const term = () => supertest(server).post('/api/v1/client/remote/term-token').set('X-API-Token', p.dev.raw).send({ ref });
    await term().expect(200);
    await a.act({ op: 'start' });
    assert.deepEqual((await call('end', { files: true, user: p.id })).result, { ended: 1, tickets: 1 });
    assert.equal((await a.act({ op: 'start' }, 410)).error, 'ended');
    await term().expect(200);
    const plain = await refOf(p, { engine: 'term', files: undefined });
    assert.equal((await client(p.dev, plain).act({ op: 'start' }, 410)).error, 'ended');
  });

  it('who gets in: an app token with the right scope and the ref in the header, never a login of a browser', async () => {
    const p = person('gate');
    const ref = await refOf(p);
    const web = await browser(p);
    const post = (raw, h = {}) => supertest(server).post(BASE + '/do').set('X-API-Token', raw).set(h).send({ op: 'start', ref });
    await supertest(server).post(BASE + '/do').set(REF, ref).send({ op: 'start' }).expect(401);
    assert.notEqual((await web.post(BASE + '/do').set(REF, ref).send({ op: 'start' })).status, 200);
    // the login wins over a token sent with it
    assert.notEqual((await web.post(BASE + '/do').set(REF, ref).set('X-API-Token', p.dev.raw).send({ op: 'start' })).status, 200);
    const admin = await agent.post(BASE + '/do').set(REF, ref).set('X-CSRF-Token', csrf).send({ op: 'start' });
    assert.deepEqual([admin.status, admin.body.error], [403, 'token_required']);
    for (const h of [{}, { [REF]: '' }, { [REF]: 'x' }, { [REF]: 'A'.repeat(43) }, { [REF]: ref + 'A' }]) assert.equal((await post(p.dev.raw, h)).status, 410, JSON.stringify(h));
    assert.equal((await supertest(server).post(`${BASE}/do?ref=${ref}`).set('X-API-Token', p.dev.raw).send({ op: 'start' })).status, 410, 'never in the address');
    const other = tokens.create({ name: 'rdp only', scopes: ['client:rdp'], userId: p.id }, '127.0.0.1');
    await post(other.rawToken, { [REF]: ref }).expect(403);
    db.prepare("UPDATE api_tokens SET device_role = 'household' WHERE id = ?").run(p.dev.tokenId);
    assert.equal((await post(p.dev.raw, { [REF]: ref }).expect(403)).body.error, 'household_not_allowed');
    db.prepare("UPDATE api_tokens SET device_role = 'personal' WHERE id = ?").run(p.dev.tokenId);
    await post(p.dev.raw, { [REF]: ref }).expect(200);
  });

  it('„Nur lesen“ and sudo are held by the ticket; the password stays nowhere', async () => {
    const p = person('held');
    const a = client(p.dev, await refOf(p, { files: { mode: 'view' } }));
    assert.equal((await a.act({ op: 'start' })).write, false);
    for (const b of [{ op: 'mkdir', name: 'x' }, { op: 'upload', name: 'x', size: 1 }]) assert.equal((await a.act({ ...b, dir: id(home), write: true, files: { mode: 'control' } }, 403)).error, 'read_only');
    assert.equal((await a.act({ op: 'root_on', password: PW }, 403)).error, 'sudo_off');
    const b = client(p.dev, await refOf(p, { files: { mode: 'control', sudo: true } }));
    assert.equal((await b.act({ op: 'root_on' }, 409)).error, 'password_needed');
    assert.deepEqual(await b.act({ op: 'root_on', password: 'falsch-82' }, 403), { ok: false, error: 'password_wrong', left: 1 });
    await b.act({ op: 'root_on', password: PW });
    const u = await b.act({ op: 'upload', as: 'root', dir: id(home), name: 'r', size: 1, owner: 'root' });
    await b.put(u.upload, '0&as=root', Buffer.from('r')).expect(200);
    await b.act({ op: 'upload_finish', as: 'root', upload: u.upload });
    assert.ok(logs().some((x) => x.details.action === 'upload' && x.details.as === 'root' && x.details.via === 'app'));
    await b.act({ op: 'root_off' });
    assert.equal((await b.act({ op: 'list', dir: id(home), as: 'root' }, 409)).error, 'root_over');
    const all = JSON.stringify(db.prepare('SELECT * FROM activity_log').all());
    assert.ok(!all.includes(PW) && !all.includes('falsch-82'));
  });

  it('„Beenden“ right after a whole download as root, on the same connection: it is answered', async () => {
    const p = person('alive');
    const a = client(p.dev, await refOf(p, { files: { mode: 'control', sudo: true } }));
    const line = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const over = new Set();
    const ask = (method, address, body) => new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const q = http.request({ port, host: '127.0.0.1', agent: line, method, path: address, headers: { 'X-API-Token': a.dev.raw, [REF]: a.ref, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
        const b = [];
        over.add(q.socket);
        res.on('data', (x) => b.push(x)); res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(b) }));
      });
      q.on('error', reject);
      q.end(data);
    });
    try {
      for (let i = 0; i < 20; i++) {
        const size = [6, 70000, 3e6][i % 3];
        fs.writeFileSync(path.join(home, 'r'), Buffer.alloc(size));
        await a.act({ op: 'root_on', password: PW });
        const { download } = await a.act({ op: 'download', dir: id(home), id: id('r'), as: 'root' });
        const d = await ask('GET', `${BASE}/download/${download}?as=root`);
        assert.deepEqual([d.status, d.body.length], [200, size]);
        const off = await ask('POST', BASE + '/do', { op: 'root_off' });
        assert.deepEqual([off.status, JSON.parse(off.body)], [200, { ok: true }], `round ${i}`);
      }
      assert.equal(over.size, 1, 'one connection for all of it');
    } finally { line.destroy(); }
  });

  // what takes the access away → how; `again`: may the same app have a new ticket at once
  const ends = [
    ['the VPN device of the app is switched off', (p) => api('put', `/peers/${p.dev.peerId}/toggle`).expect(200)],
    ['the VPN device of the app ran out', (p) => { db.prepare("UPDATE peers SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(p.dev.peerId); revoke.check(); }],
    ['the VPN device of the app is deleted', (p) => api('delete', `/peers/${p.dev.peerId}`).expect(200)],
    ['the access of the app is revoked', (p) => { tokens.revoke(p.dev.tokenId, '127.0.0.1'); }],
    ['the app belongs to somebody else now', (p) => { tokens.update(p.dev.tokenId, { userId: person('new').id }); }],
    ['the app has other rights now', (p) => { tokens.update(p.dev.tokenId, { scopes: ['client:rdp'] }); }],
    ['the app is a household device now', (p) => { require('../src/services/household').makeHousehold(p.dev.tokenId); }],
    ['the account is disabled', (p) => api('put', `/users/${p.id}/toggle`).expect(200)],
    ['the plugin takes the files of the person', (p) => call('end', { files: true, user: p.id, reason: 'access_revoked' })],
  ];
  for (const [name, act] of ends) {
    it(`${name}: upload and download break off now, a ticket nobody opened goes too`, async () => {
      fs.writeFileSync(path.join(home, 'gross'), Buffer.alloc(80e6));
      const [p, q] = [person('ends'), person('stays')];
      const a = client(p.dev, await refOf(p));
      const waiting = await refOf(p);
      const dir = id(home);
      const u = await a.act({ op: 'upload', dir, name: 'halb', size: 1000 });
      const up = slow(a, 'PUT', `${BASE}/upload/${u.upload}?at=0`, true);
      const down = slow(a, 'GET', `${BASE}/download/${(await a.act({ op: 'download', dir, id: id('gross') })).download}`);
      const { w } = areas._areas.get(a.ref);
      for (let i = 0; i < 100 && !(down.started && w.transfers === 2); i++) await wait(20);
      assert.equal(w.transfers, 2);
      const b = client(q.dev, await refOf(q));
      await b.act({ op: 'start' });
      const t0 = Date.now();
      await act(p);
      assert.ok([410, 'broken'].includes(await up.done));
      for (let i = 0; i < 100 && w.transfers; i++) await wait(10);
      assert.equal(w.transfers, 0);
      assert.ok(Date.now() - t0 < 4000);
      assert.equal(areas._areas.has(a.ref), false);
      assert.deepEqual([sessions._ticketForTest(a.ref), sessions._ticketForTest(waiting)], [null, null]);
      assert.notEqual((await a.send({ op: 'start' })).status, 200);
      await b.act({ op: 'list', dir });
    });
  }

  it('another name or the same rights in another order end nothing', async () => {
    const p = person('renamed');
    p.dev = H.makeDevice(p.id, { name: 'renamed2', platform: 'windows', scopes: ['client', 'client:rdp'] });
    const a = client(p.dev, await refOf(p));
    await a.act({ op: 'start' });
    tokens.update(p.dev.tokenId, { name: 'Neuer Name', scopes: ['client:rdp', 'client'] });
    await a.act({ op: 'list', dir: id(home) });
  });

  it('one person alone does not use up the tickets: 20 that nobody opened, opened ones do not count', async () => {
    const [p, q] = [person('greedy'), person('next')];
    // many tabs, one after the other and each opened: far more than 20
    for (let i = 0; i < 30; i++) assert.equal((await client(p.dev, await refOf(p)).send({ op: 'bye' })).status, 200);
    // a window with many tabs that all open at once
    const many = await Promise.all(Array.from({ length: 20 }, () => ticket(p)));
    assert.ok(many.every((t) => t.ok), JSON.stringify(many.find((t) => !t.ok)));
    const no = await ticket(p);
    assert.equal(no.code, 'ERR_REMOTE_LIMIT');
    assert.match(no.error || no.message, /wait to be opened \(20\)/);
    assert.equal((await ticket(p, { engine: 'term' })).code, 'ERR_REMOTE_LIMIT', 'terminals as well');
    await refOf(q);
    await client(p.dev, many[0].result.ref).act({ op: 'start' });
    await refOf(p); // room again
    await call('end', { user: p.id });
    await refOf(p);
  });

  /** As if everything of this person was last used `ms` earlier. */
  const earlier = (refs, ms) => { for (const r of refs) { const t = sessions._ticketForTest(r); if (t) { t.claimedAt -= ms; t.usedAt -= ms; } } };
  const drop = (...people) => { for (const p of people) sessions.endWhere((t) => t.userId === p.id, 'test'); };

  it('open, bye, again and again: nothing stays behind, everybody else still gets in', async () => {
    const [p, q] = [person('bye'), person('byeother')];
    for (let i = 0; i < 200; i++) {
      const a = client(p.dev, await refOf(p));
      if (i % 20 === 0) await a.act({ op: 'start' });
      await a.act({ op: 'bye' });
      assert.equal(sessions._ticketForTest(a.ref), null);
    }
    await client(q.dev, await refOf(q)).act({ op: 'start' });
    drop(p, q);
  });

  it('bye while a download runs: it comes to its end, then the ticket goes', async () => {
    fs.writeFileSync(path.join(home, 'gross'), Buffer.alloc(40e6));
    const p = person('late');
    const a = client(p.dev, await refOf(p));
    const { download } = await a.act({ op: 'download', dir: id(home), id: id('gross') });
    const s = require('node:net').connect(port, '127.0.0.1');
    s.on('error', () => {});
    s.pause();
    s.write(`GET ${BASE}/download/${download} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nX-API-Token: ${p.dev.raw}\r\n${REF}: ${a.ref}\r\n\r\n`);
    for (let i = 0; i < 200 && !(areas._areas.get(a.ref) && areas._areas.get(a.ref).w.transfers); i++) await wait(10);
    await a.act({ op: 'bye' });
    areas.check();
    assert.ok(sessions._ticketForTest(a.ref), 'still under way');
    let n = 0;
    s.on('data', (d) => { n += d.length; });
    s.resume();
    await new Promise((r) => { s.on('close', r); });
    assert.ok(n > 40e6, 'whole');
    for (let i = 0; i < 100 && areas._areas.has(a.ref) && areas._areas.get(a.ref).w.transfers; i++) await wait(10);
    areas.check();
    assert.equal(sessions._ticketForTest(a.ref), null);
  });

  it('60 tickets of one person: the one longest not used goes, never one that is open or was used just now', async () => {
    const [p, q] = [person('sixty'), person('sixty2')];
    const refs = [];
    // terminals that were opened and are not connected
    for (let i = 0; i < 59; i++) {
      const ref = await refOf(p, { engine: 'term' });
      await supertest(server).post('/api/v1/client/remote/term-token').set('X-API-Token', p.dev.raw).send({ ref }).expect(200);
      refs.push(ref);
    }
    const open = client(p.dev, await refOf(p));
    await open.act({ op: 'start' });
    // all of them used just now, as after a change of the network: none goes
    assert.equal((await ticket(p)).code, 'ERR_REMOTE_LIMIT');
    assert.equal((await ticket(q)).ok, true, 'nobody else notices');
    earlier([open.ref], 3 * 3600000); // the oldest, but open
    earlier(refs, 10 * 60000);
    earlier([refs[7]], 60000);
    const one = await refOf(p);
    assert.deepEqual([sessions._ticketForTest(refs[7]), !!sessions._ticketForTest(open.ref), refs.filter((r) => sessions._ticketForTest(r)).length], [null, true, 58]);
    // the app of the one that went asks for its terminal again: gone for good, not „try again“
    const gone = await supertest(server).post('/api/v1/client/remote/term-token').set('X-API-Token', p.dev.raw).send({ ref: refs[7] });
    assert.deepEqual([gone.status, gone.body], [404, { ok: false, error: 'not_found' }]);
    // the others connect again
    await supertest(server).post('/api/v1/client/remote/term-token').set('X-API-Token', p.dev.raw).send({ ref: refs[0] }).expect(200);
    await open.act({ op: 'list', dir: id(home) });
    await client(p.dev, one).act({ op: 'start' });
    drop(p, q);
  });

  it('the last places are the administrators\'', async () => {
    const people = [];
    const made = [];
    // 480 of them, unopened ones count at once: 24 people
    for (let i = 0; i < 24; i++) { const p = person('full' + i); people.push(p); for (let k = 0; k < 20; k++) made.push(ticket(p)); }
    const all = await Promise.all(made);
    const n = all.filter((t) => t.ok).length;
    assert.ok(n > 400 && n <= 480, String(n));
    const [user, admin] = [person('late1'), person('boss')];
    for (let i = n; i < 480; i++) if (!(await ticket(people[0])).ok) break;
    while ((await ticket(user)).ok) { /* what was left by other tests */ }
    assert.equal((await ticket(user)).code, 'ERR_REMOTE_LIMIT');
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(admin.id);
    await client(admin.dev, await refOf(admin)).act({ op: 'start' });
    drop(...people, user, admin);
  });

  it('all places taken: the one with far more than others makes room; nothing goes when that would not help', async () => {
    sessions.endWhere(() => true, 'test');
    const greedy = person('most');
    const people = [greedy];
    const mine = [];
    for (let i = 0; i < 60; i++) { const ref = await refOf(greedy, { engine: 'term' }); sessions.claimApp(ref, greedy.id, greedy.dev.tokenId); mine.push(ref); }
    const here = () => mine.filter((r) => sessions._ticketForTest(r)).length;
    for (let i = 0; i < 21; i++) { const p = person('some' + i); people.push(p); for (let k = 0; k < 20; k++) await refOf(p); }
    const next = person('next1');
    people.push(next);
    // 480, and everything of the greedy one was used just now
    assert.equal((await ticket(next)).code, 'ERR_REMOTE_LIMIT');
    assert.equal(here(), 60);
    earlier(mine, 10 * 60000);
    earlier([mine[5]], 60000);
    await client(next.dev, await refOf(next)).act({ op: 'start' });
    assert.deepEqual([here(), sessions._ticketForTest(mine[5])], [59, null]);
    // an administrator takes one of the last places: the others still get what somebody with many has too much
    const boss = person('boss2');
    people.push(boss);
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(boss.id);
    for (let i = 0; i < 20; i++) await refOf(boss);
    await refOf(next);
    assert.equal(here(), 58);
    // all 500: the one with 60 gives one of the own ones, and nobody else loses any
    const held = () => people.map((p) => sessions.refsWhere((t) => t.userId === p.id).length);
    for (const p of people.slice(1, 3)) sessions.endWhere((t) => t.userId === p.id, 'test');
    for (let i = 0; i < 2; i++) { const ref = await refOf(greedy, { engine: 'term' }); sessions.claimApp(ref, greedy.id, greedy.dev.tokenId); mine.push(ref); }
    for (const p of people.slice(1, 3)) for (let k = 0; k < 19; k++) await refOf(p);
    assert.equal(held().reduce((a, b) => a + b), 500);
    const was = held();
    assert.equal(was[0], 60);
    earlier([mine[9]], 3600000);
    await refOf(greedy);
    assert.deepEqual([held(), sessions._ticketForTest(mine[9])], [was, null]);
    // used just now, all of them: nothing goes, for nobody
    earlier(mine, -3600000 * 3);
    for (const p of [greedy, next, boss]) assert.equal((await ticket(p)).code, 'ERR_REMOTE_LIMIT', p.username);
    assert.deepEqual(held(), was);
    drop(...people);
  });

  it('a download behind another one on the same connection: its place is free when the connection or the access ends', async () => {
    fs.writeFileSync(path.join(home, 'gross'), Buffer.alloc(80e6));
    for (const how of ['the connection', 'the access']) {
      const p = person('behind');
      const a = client(p.dev, await refOf(p));
      const keys = [];
      for (let i = 0; i < 2; i++) keys.push((await a.act({ op: 'download', dir: id(home), id: id('gross') })).download);
      const s = require('node:net').connect(port, '127.0.0.1');
      s.on('error', () => {});
      s.pause(); // nothing is read
      s.write(keys.map((k) => `GET ${BASE}/download/${k} HTTP/1.1\r\nHost: x\r\nX-API-Token: ${p.dev.raw}\r\n${REF}: ${a.ref}\r\n\r\n`).join(''));
      const { w } = areas._areas.get(a.ref);
      for (let i = 0; i < 200 && w.transfers < 2; i++) await wait(10);
      assert.equal(w.transfers, 2, how);
      await wait(100);
      if (how === 'the connection') s.destroy(); else await call('end', { files: true, user: p.id });
      for (let i = 0; i < 200 && w.transfers; i++) await wait(10);
      assert.equal(w.transfers, 0, how);
      s.destroy();
    }
  });

  it('an access bound to a computer: without its fingerprint or with another one nothing opens', async () => {
    const license = require('../src/services/license');
    const settings = require('../src/services/settings');
    const p = person('bound');
    const ref = await refOf(p);
    const a = client(p.dev, ref);
    fs.writeFileSync(path.join(home, 'b.txt'), 'geheim');
    const u = await a.act({ op: 'upload', dir: id(home), name: 'neu', size: 3 });
    const { download } = await a.act({ op: 'download', dir: id(home), id: id('b.txt') });
    const [right, wrong] = ['a'.repeat(64), 'b'.repeat(64)];
    const all = (fp) => [a.send({ op: 'list', dir: id(home) }), a.put(u.upload, 0, Buffer.from('abc')), a.get(download)].map((q) => (fp ? q.set('X-Machine-Fingerprint', fp) : q));
    license._overrideForTest({ machine_binding: true });
    settings.set('machine_binding.mode', 'global');
    try {
      tokens.bindMachineFingerprint(p.dev.tokenId, right);
      for (const fp of [null, wrong]) for (const q of all(fp)) { const r = await q; assert.equal(r.status, 403, String(fp)); assert.doesNotMatch(String(r.body), /geheim/); }
      const [list, put, get] = all(right);
      assert.equal((await list).status, 200);
      assert.deepEqual((await put).body, { ok: true, at: 3 });
      const r = await get;
      assert.deepEqual([r.status, r.body.toString()], [200, 'geheim']);
    } finally { settings.set('machine_binding.mode', 'off'); license._overrideForTest({ machine_binding: false }); }
  });

  it('a device that is off gets no files with a ticket of just now; on again it does', async () => {
    const p = person('off');
    db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(p.dev.peerId);
    const r = await ticket(p);
    if (r.ok) assert.notEqual((await client(p.dev, r.result.ref).send({ op: 'start' })).status, 200);
    db.prepare('UPDATE peers SET enabled = 1 WHERE id = ?').run(p.dev.peerId);
    await client(p.dev, await refOf(p)).act({ op: 'start' });
  });

  it('signing out in a browser leaves the app alone', async () => {
    const p = person('signout');
    const web = await browser(p);
    const a = client(p.dev, await refOf(p));
    await a.act({ op: 'start' });
    revoke.signedOut(p.id);
    await a.act({ op: 'list', dir: id(home) });
    assert.ok(web);
  });

  it('a budget of its own per app, beside the general one', async () => {
    const [p, q] = [person('many'), person('many2')];
    const a = client(p.dev, await refOf(p));
    const left = (r) => Number(r.headers['ratelimit-remaining']);
    const r1 = await a.send({ op: 'start' });
    const r2 = await a.send({ op: 'list', dir: id(home) });
    assert.deepEqual([r1.headers['ratelimit-limit'], left(r1) - left(r2)], ['6000', 1]);
    assert.equal(left(await client(q.dev, a.ref).send({ op: 'start' })), 5999, 'another app');
    assert.equal(r1.headers['x-ratelimit-limit'], undefined, 'not the general limit');
  });

  it('a body nobody can read answers with a code; a part has the long deadline', async () => {
    const p = person('body');
    const ref = await refOf(p);
    const r = await supertest(server).post(BASE + '/do').set('X-API-Token', p.dev.raw).set(REF, ref).set('Content-Type', 'application/json').send('{');
    assert.deepEqual([r.status, r.body], [400, { ok: false, error: 'invalid_json' }]);
    const { isMediaUpload } = require('../src/middleware/requestDeadline');
    assert.equal(isMediaUpload({ method: 'PUT', path: `${BASE}/upload/${'a'.repeat(24)}` }), true);
    assert.equal(isMediaUpload({ method: 'PUT', path: `${BASE}/upload/${'a'.repeat(24)}/x` }), false);
    assert.equal(isMediaUpload({ method: 'POST', path: `${BASE}/do` }), false);
  });
});
