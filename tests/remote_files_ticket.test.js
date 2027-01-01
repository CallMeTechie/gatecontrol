'use strict';

// The file area behind a ticket of gc.remote, version 15 (services/remote/files/areas.js, sessions.js, docs/
// feature-ssh-files.md): the plugin decides who may do what, the core holds the ticket to it; what ends a ticket ends
// its transfers at once; limits of its own; every action in the log and nowhere else. The whole app with a real plugin
// process, an ssh2 server and the real sftp-server in a folder of the test.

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
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const id = (s) => Buffer.from(s).toString('base64url');

describe('files behind a ticket', { skip: real.skip }, () => {
  let app, agent, csrf, plugins, db, H, sessions, areas, revoke, targets, origEndpoint, hostKeys, cred, hash, device, top, home, server, port, limits, opener;
  const api = (method, p, body) => agent[method]('/api/v1' + p).set('X-CSRF-Token', csrf).send(body || {});
  const call = async (name, args = {}) => (await api('post', `/plugins/${ID}/api/call`, { api: name, args }).expect(200)).body;
  const cfgOf = (html) => JSON.parse(html.match(/id="rf-cfg"[^>]*>([^<]+)</)[1]);
  const logs = () => db.prepare("SELECT * FROM activity_log WHERE event_type LIKE 'remote_file_%' ORDER BY id").all().map((r) => ({ ...r, details: JSON.parse(r.details) }));

  async function person(name) {
    const uid = H.makeUser(name);
    db.prepare('UPDATE users SET password_hash = ?, self_service_enabled = 1 WHERE id = ?').run(hash, uid);
    const username = db.prepare('SELECT username FROM users WHERE id = ?').get(uid).username;
    const a = supertest.agent(server);
    const m = (await a.get('/login')).text.match(/name="_csrf"\s+value="([^"]+)"/);
    await a.post('/login').type('form').send({ username, password: LOGIN, _csrf: m[1] }).expect(302);
    return { id: uid, username, web: a };
  }
  const ticket = (p, files = { mode: 'control' }, o = {}) => call('session', { user: p.id, protocol: 'ssh', engine: 'files', files, target: { id: 'srv', name: 'Debian-Server', host: '10.8.0.250', port: 22 }, credential: cred, ...o });

  /** The page of a ticket, opened by its person → { act, put, get, ref }. */
  async function area(p, files, o) {
    const t = await ticket(p, files, o);
    assert.equal(t.ok, true, JSON.stringify(t));
    const { ref } = t.result;
    const page = await p.web.get('/remote/session/' + ref).expect(200);
    const cfg = cfgOf(page.text);
    assert.equal(cfg.base, `/remote/session/${ref}/files`);
    return {
      ref, page: page.text, cfg,
      act: async (body, status = 200) => { const r = await p.web.post(cfg.base + '/do').set('X-CSRF-Token', cfg.csrf).send(body); assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; },
      put: (u, at, d) => p.web.put(`${cfg.base}/upload/${u}?at=${at}`).set('X-CSRF-Token', cfg.csrf).set('Content-Type', 'application/octet-stream').send(d),
      get: (key) => p.web.get(`${cfg.base}/download/${key}`),
    };
  }
  /** A raw request with the login of a person that stays open → { done: Promise<status | 'broken'>, body }. */
  function slow(p, method, address, a, { write } = {}) {
    const cookie = p.web.jar.getCookies({ domain: '127.0.0.1', path: '/', secure: false, script: false }).toValueString();
    const out = { started: false };
    out.done = new Promise((resolve) => {
      const q = http.request({ port, host: '127.0.0.1', method, path: address, headers: { Cookie: cookie, 'X-CSRF-Token': a.cfg.csrf, ...(write ? { 'Content-Length': 1000, 'Content-Type': 'application/octet-stream' } : {}) } }, (res) => {
        out.started = true;
        out.status = res.statusCode;
        out.read = () => res.resume();
        if (res.statusCode !== 200) { res.resume(); resolve(res.statusCode); return; }
        res.on('aborted', () => resolve('broken')); res.on('error', () => resolve('broken')); res.on('end', () => resolve(200));
        // nothing is read: a slow browser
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
    hostKeys = require('../src/services/remote/hostKeys');
    targets = require('../src/services/remote/targets');
    opener = require('../src/services/remote/files/open');
    limits = require('../config/default').remoteFiles;
    top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-ticket-')));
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
    hostKeys.pin(ID, { targetId: 'srv', ...device.fingerprint });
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

  it('what a plugin may ask for', async () => {
    const p = await person('ask');
    for (const bad of [
      { files: null }, { files: { mode: 'all' } }, { files: { mode: 'view', sudo: 'yes' } }, { files: { mode: 'view', root: true } }, { files: { mode: 'view' }, mode: 'control' }, { files: { mode: 'view' }, record: true },
      { files: { mode: 'view' }, engine: 'guac' }, { files: { mode: 'view' }, protocol: 'rdp' },
    ]) assert.equal((await ticket(p, undefined, bad)).code, 'ERR_INVALID', JSON.stringify(bad));
    const t = (await ticket(p, { mode: 'view' })).result;
    assert.deepEqual([t.engine, t.mode, t.files], ['files', 'view', { mode: 'view', sudo: false }]);
  });

  it('only for its person, in the browser that opened it; no tunnel; without files there is no area', async () => {
    const [p, q] = [await person('mine'), await person('other')];
    const a = await area(p);
    const s = await a.act({ op: 'start' });
    assert.deepEqual([Buffer.from(s.home, 'base64url').toString(), s.write, s.sudo, s.account], [home, true, false, 'demo']);
    await q.web.get('/remote/session/' + a.ref).expect(404);
    const other = cfgOf((await area(q)).page);
    await q.web.post(a.cfg.base + '/do').set('X-CSRF-Token', other.csrf).send({ op: 'start' }).expect(410);
    await supertest(server).post(a.cfg.base + '/do').send({ op: 'start' }).expect(403); // no CSRF token
    await p.web.post(a.cfg.base + '/do').send({ op: 'start' }).expect(403);
    await p.web.post(`/remote/session/${a.ref}/token`).set('X-CSRF-Token', a.cfg.csrf).expect(404);
    const term = (await call('session', { user: p.id, protocol: 'ssh', engine: 'term', target: { id: 'srv', host: '10.8.0.250', port: 22 }, credential: cred })).result;
    const page = await p.web.get('/remote/session/' + term.ref).expect(200);
    assert.doesNotMatch(page.text, /rf-cfg|rterm-btn-files/);
    await p.web.post(`/remote/session/${term.ref}/files/do`).set('X-CSRF-Token', a.cfg.csrf).send({ op: 'start' }).expect(410);
  });

  it('beside a terminal: the page carries it, and the area starts where tmux is', async () => {
    const p = await person('beside');
    const t = (await call('session', { user: p.id, protocol: 'ssh', engine: 'term', files: { mode: 'control', sudo: true }, target: { id: 'srv', host: '10.8.0.250', port: 22 }, credential: cred })).result;
    assert.deepEqual([t.mode, t.files], ['control', { mode: 'control', sudo: true }]);
    const cfg = cfgOf((await p.web.get('/remote/session/' + t.ref).expect(200)).text);
    await p.web.post(cfg.base + '/do').set('X-CSRF-Token', cfg.csrf).send({ op: 'start' }).expect(200);
  });

  it('„Nur lesen“ and „darf sudo“ are held by the core, whatever the browser sends', async () => {
    fs.writeFileSync(path.join(home, 'a.txt'), 'inhalt');
    const p = await person('reads');
    const a = await area(p, { mode: 'view' });
    const dir = id(home);
    for (const b of [{ op: 'mkdir', name: 'x' }, { op: 'rename', id: id('a.txt'), name: 'b' }, { op: 'remove', ids: [id('a.txt')] }, { op: 'upload', name: 'x', size: 1 }, { op: 'folders', names: ['x'] }, { op: 'bin_do', what: 'empty' }]) assert.equal((await a.act({ ...b, dir }, 403)).error, 'read_only', b.op);
    for (const b of [{ op: 'mkdir', name: 'x', write: true, mode: 'control' }]) assert.equal((await a.act({ ...b, dir }, 403)).error, 'read_only');
    assert.equal((await a.act({ op: 'root_on', password: PW }, 403)).error, 'sudo_off');
    assert.equal((await a.act({ op: 'list', dir, as: 'root' }, 409)).error, 'root_over');
    assert.equal((await a.get((await a.act({ op: 'download', dir, id: id('a.txt') })).download)).body.toString(), 'inhalt');
    assert.deepEqual(fs.readdirSync(home), ['a.txt']);
  });

  it('the log: person, device, action, path masked, size, as root — and nobody else hears of it', async () => {
    const heard = [];
    const bus = require('../src/services/eventBus');
    const listen = (e) => heard.push(JSON.stringify(e));
    bus.subscribe(listen);
    const hooks = require('../src/services/webhook');
    const { notify } = hooks;
    hooks.notify = (type) => heard.push(type);
    try {
      const p = await person('logged');
      const a = await area(p, { mode: 'control', sudo: true });
      const dir = id(home);
      await a.act({ op: 'mkdir', dir, name: 'böse\u202etxt' });
      assert.deepEqual(await a.act({ op: 'root_on', password: PW }), { ok: true });
      const u = await a.act({ op: 'upload', as: 'root', dir, name: 'neu.txt', size: 3, owner: 'root' });
      assert.equal((await a.put(u.upload, '0&as=root', Buffer.from('abc'))).status, 200);
      await a.act({ op: 'upload_finish', as: 'root', upload: u.upload });
      const l = logs().filter((x) => x.details.userId === p.id);
      assert.deepEqual(l.map((x) => [x.event_type, x.details.action, x.details.path && path.basename(x.details.path), x.details.size, x.details.as]), [
        ['remote_file_mkdir', 'mkdir', 'böse\ufffdtxt', undefined, undefined], ['remote_file_sudo_on', 'sudo_on', undefined, undefined, undefined], ['remote_file_upload', 'upload', 'neu.txt', 3, 'root']]);
      assert.ok(l.every((x) => x.details.userId === p.id && x.details.targetId === 'srv' && x.details.targetName === 'Debian-Server' && x.message.includes(p.username) && x.message.includes('Debian-Server')));
      assert.match(l[2].message, /uploaded ".*neu\.txt" as root$/);
      assert.ok(!JSON.stringify(db.prepare('SELECT * FROM activity_log').all()).includes(PW));
      assert.ok(!heard.some((x) => /remote_file_/.test(x)), 'no live event, no webhook');
      const tool = Object.values(require('../src/services/assistant/tools/messages')).flat().find((x) => x && x.name === 'activity_and_errors');
      assert.ok(tool, 'the tool of the assistant');
      assert.doesNotMatch(JSON.stringify(await tool.run({ days: 1 }, { areas: { has: () => true, all: true }, domain: (x) => x, host: (x) => x })), /remote_file/);
    } finally { hooks.notify = notify; bus.unsubscribe(listen); }
  });

  // what takes the access away → how
  const ends = [
    ['the person signs out', async (p, a) => { const r = await p.web.get('/profile'); await p.web.post('/logout').type('form').send({ _csrf: a.cfg.csrf }); assert.ok(r); }],
    ['the account is disabled', (p) => api('put', `/users/${p.id}/toggle`).expect(200)],
    ['the login is ended by somebody else', (p) => { revoke.signedOut(p.id); }],
    ['the plugin ends the person', (p) => call('end', { user: p.id, reason: 'access_revoked' })],
    ['the plugin switches the files off', () => call('end', { files: true, reason: 'access_revoked' })],
  ];
  for (const [name, act] of ends) {
    it(`${name}: a running upload and a running download break off now, nothing opens again`, async () => {
      fs.writeFileSync(path.join(home, 'gross'), Buffer.alloc(80e6));
      const [p, q] = [await person('ends'), await person('stays')];
      const a = await area(p);
      const dir = id(home);
      const u = await a.act({ op: 'upload', dir, name: 'halb', size: 1000 });
      const up = slow(p, 'PUT', `${a.cfg.base}/upload/${u.upload}?at=0`, a, { write: true });
      const down = slow(p, 'GET', `${a.cfg.base}/download/${(await a.act({ op: 'download', dir, id: id('gross') })).download}`, a);
      for (let i = 0; i < 100 && !(down.started && areas._areas.get(a.ref).w.transfers === 2); i++) await wait(20);
      assert.equal(areas._areas.get(a.ref).w.transfers, 2);
      const { w } = areas._areas.get(a.ref);
      const b = name.includes('files off') ? null : await area(q);
      if (b) await b.act({ op: 'start' });
      const t0 = Date.now();
      await act(p, a);
      assert.ok([410, 'broken'].includes(await up.done), String(await up.done));
      down.done.catch(() => {});
      for (let i = 0; i < 100 && w.transfers; i++) await wait(10);
      assert.equal(w.transfers, 0);
      assert.ok(Date.now() - t0 < 4000);
      assert.equal(areas._areas.has(a.ref), false);
      assert.equal(sessions._ticketForTest(a.ref), null);
      const r = await p.web.post(a.cfg.base + '/do').set('X-CSRF-Token', a.cfg.csrf).send({ op: 'start' });
      assert.notEqual(r.status, 200);
      const row = db.prepare("SELECT * FROM remote_sessions WHERE engine = 'files' AND user_id = ? ORDER BY id DESC").get(p.id);
      assert.equal(row.status, 'ended');
      if (b) assert.equal((await b.act({ op: 'list', dir })).ok, true, 'others stay');
    });
  }

  it('the duties of a caller, in the whole app: person and login, CSRF, a limit per address', async () => {
    const [a, b] = [await person('pflicht1'), await person('pflicht2')];
    fs.writeFileSync(path.join(home, 'pflicht.txt'), 'geheim');
    const x = await area(a, { mode: 'control' });
    const y = await area(b, { mode: 'control' }); // b has a token of its own
    const { download } = await x.act({ op: 'download', dir: id(home), id: id('pflicht.txt') });
    const { upload } = await x.act({ op: 'upload', dir: id(home), name: 'neu.txt', size: 1 });
    // somebody else, with a login and a CSRF token of their own; and nobody
    const send = (web, csrfToken) => [
      web.post(x.cfg.base + '/do').set('X-CSRF-Token', csrfToken).send({ op: 'list', dir: id(home) }),
      web.put(`${x.cfg.base}/upload/${upload}?at=0`).set('X-CSRF-Token', csrfToken).set('Content-Type', 'application/octet-stream').send(Buffer.from('b')),
      web.get(`${x.cfg.base}/download/${download}`),
    ];
    for (const r of await Promise.all(send(b.web, y.cfg.csrf))) { assert.equal(r.status, 410); assert.doesNotMatch(r.text, /geheim|pflicht/); }
    for (const r of await Promise.all(send(supertest.agent(server), y.cfg.csrf))) assert.ok(r.status >= 400, String(r.status));
    // the person, but from another site
    for (const r of (await Promise.all(send(a.web, 'falsch'))).slice(0, 2)) assert.equal(r.status, 403);
    // the person: it works, and every way is limited
    const ok = await Promise.all([
      a.web.post(x.cfg.base + '/do').set('X-CSRF-Token', x.cfg.csrf).send({ op: 'list', dir: id(home) }),
      a.web.put(`${x.cfg.base}/upload/${upload}?at=0`).set('X-CSRF-Token', x.cfg.csrf).set('Content-Type', 'application/octet-stream').send(Buffer.from('a')),
    ]);
    for (const r of ok) { assert.equal(r.status, 200, r.text); assert.equal(r.headers['ratelimit-limit'], '6000'); }
    assert.equal((await a.web.get(`${x.cfg.base}/download/nichts`)).headers['ratelimit-limit'], '6000');
    fs.unlinkSync(path.join(home, 'pflicht.txt'));
  });

  it('the page is closed: loaded again it goes on, after two minutes its ticket is gone; beside a terminal it stays', async () => {
    const p = await person('reload');
    const a = await area(p);
    await a.act({ op: 'start' });
    await a.act({ op: 'bye' });
    await p.web.get('/remote/session/' + a.ref).expect(200);
    await a.act({ op: 'start' });
    assert.equal(sessions._ticketForTest(a.ref).leftAt, null);
    const t = (await call('session', { user: p.id, protocol: 'ssh', engine: 'term', files: { mode: 'control' }, target: { id: 'srv', host: '10.8.0.250', port: 22 }, credential: cred })).result;
    const cfg = cfgOf((await p.web.get('/remote/session/' + t.ref).expect(200)).text);
    const beside = (op) => p.web.post(cfg.base + '/do').set('X-CSRF-Token', cfg.csrf).send({ op }).expect(200);
    await beside('start');
    await beside('bye');
    await a.act({ op: 'bye' });
    for (const ref of [a.ref, t.ref]) { const x = sessions._ticketForTest(ref); if (x.leftAt) x.leftAt -= 121000; }
    await area(p); // a new one: what is over goes
    assert.equal(sessions._ticketForTest(a.ref), null);
    await beside('start');
  });

  it('only the files end, a terminal ticket beside them stays', async () => {
    const p = await person('partly');
    const t = (await call('session', { user: p.id, protocol: 'ssh', engine: 'term', files: { mode: 'control' }, target: { id: 'srv', host: '10.8.0.250', port: 22 }, credential: cred })).result;
    const cfg = cfgOf((await p.web.get('/remote/session/' + t.ref).expect(200)).text);
    const go = () => p.web.post(cfg.base + '/do').set('X-CSRF-Token', cfg.csrf).send({ op: 'start' });
    assert.equal((await go()).status, 200);
    assert.equal((await call('end', { files: true, ref: t.ref })).code, 'ERR_INVALID');
    assert.deepEqual((await call('end', { files: true, user: p.id })).result, { ended: 1, tickets: 1 });
    assert.equal((await go()).body.error, 'ended');
    await p.web.post(`/remote/session/${t.ref}/token`).set('X-CSRF-Token', cfg.csrf).expect(200);
  });

  it('access withdrawn while a file is being replaced: the new one is there, then the connection goes; it hangs: the log says where the old one lies', async () => {
    const { limits: time } = require('../src/services/remote/files/workspace');
    const before = time.grace;
    // gap: a device that cannot replace in one step
    for (const [gap, hangs] of [[true, false], [true, true], [false, false], [false, true]]) {
      const p = await person((hangs ? 'swaphang' : 'swap') + (gap ? '' : 'once'));
      const file = path.join(home, 'z.conf');
      fs.writeFileSync(file, 'alt');
      const a = await area(p);
      await a.act({ op: 'start' });
      const u = await a.act({ op: 'upload', dir: id(home), name: 'z.conf', size: 3, taken: 'replace' });
      await a.put(u.upload, 0, Buffer.from('neu')).expect(200);
      const s = areas._areas.get(a.ref).w.sftp;
      const { rename, replace } = s;
      if (gap) s.extensions.delete('hardlink@openssh.com');
      let go;
      let began;
      const at = new Promise((r) => { began = r; });
      s.rename = async (from, to) => { if (String(from).endsWith('.part')) { began(); await new Promise((r) => { go = r; }); } return rename.call(s, from, to); };
      s.replace = async (from, to) => { began(); await new Promise((r) => { go = r; }); return replace.call(s, from, to); };
      const done = p.web.post(a.cfg.base + '/do').set('X-CSRF-Token', a.cfg.csrf).send({ op: 'upload_finish', upload: u.upload }).then((r) => r.status, () => 0);
      await at;
      if (hangs) time.grace = 100;
      try {
        await api('put', `/users/${p.id}/toggle`).expect(200);
        await wait(50);
        if (!hangs) { assert.equal(s.closed, null); go(); }
        for (let i = 0; i < 200 && !s.closed; i++) await wait(10);
        assert.ok(s.closed);
        if (hangs) go();
        await done;
      } finally { time.grace = before; }
      const lost = logs().filter((r) => r.event_type === 'remote_file_replace_broken').filter((r) => r.details.path === file);
      if (!gap) {
        // it was never away
        assert.equal(fs.readFileSync(file, 'utf8'), hangs ? 'alt' : 'neu');
        assert.equal(lost.length, 1); // the one from before
        continue;
      }
      assert.equal(lost.length, hangs ? 1 : 0);
      if (!hangs) { assert.equal(fs.readFileSync(file, 'utf8'), 'neu'); continue; }
      assert.ok(!fs.existsSync(file));
      assert.equal(lost[0].severity, 'warning');
      assert.match(lost[0].message, /did not finish replacing ".*z\.conf" — the old file lies in the bin: ".*Trash\/files\/z\.conf\..*"$/);
      assert.equal(fs.readFileSync(lost[0].details.in_bin, 'utf8'), 'alt');
    }
  });
  it('ended while the ticket is being made: there is no ticket, for files and terminals alike', async () => {
    const { endpoint } = targets;
    const p = await person('making');
    const other = await person('making2');
    const target = { id: 'srv', host: '10.8.0.250', port: 22 };
    const only = { engine: 'files', files: { mode: 'control' } };
    const term = { engine: 'term' };
    const both = { engine: 'term', files: { mode: 'control' } };
    try {
      for (const [what, o, end, want] of [
        ['files off', only, () => call('end', { files: true }), 'refused'],
        ['files of the person off', only, () => call('end', { files: true, user: p.id }), 'refused'],
        ['files of the device off', only, () => call('end', { files: true, target: 'srv' }), 'refused'],
        ['the person, files', only, () => call('end', { user: p.id }), 'refused'],
        ['the person, terminal', term, () => call('end', { user: p.id, reason: 'access_revoked' }), 'refused'],
        ['the device, terminal', term, () => call('end', { target: 'srv', reason: 'device_blocked' }), 'refused'],
        ['files off, terminal with files', both, () => call('end', { files: true }), 'no files'],
        ['files off, terminal', term, () => call('end', { files: true }), 'made'],
        ['somebody else', only, () => call('end', { user: other.id }), 'made'],
        ['another device', only, () => call('end', { target: 'pc' }), 'made'],
      ]) {
        let go;
        const at = new Promise((r) => { targets.endpoint = async () => { r(); await new Promise((x) => { go = x; }); return endpoint(); }; });
        const made = call('session', { user: p.id, protocol: 'ssh', target, credential: cred, ...o });
        await at;
        assert.equal((await end()).ok, true, what);
        go();
        const t = await made;
        if (want === 'refused') { assert.equal(t.code, 'ERR_REMOTE_NOT_ALLOWED', what + JSON.stringify(t)); continue; }
        assert.equal(t.ok, true, what + JSON.stringify(t));
        assert.equal(!!t.result.files, want === 'made' && !!o.files, what);
        assert.equal(!!sessions._ticketForTest(t.result.ref).files, want === 'made' && !!o.files, what);
        await call('end', { ref: t.result.ref });
      }
      // the next one is made as ever
      targets.endpoint = endpoint;
      assert.equal((await ticket(p)).ok, true);
      assert.equal(sessions._makingForTest(), 0);
      targets.endpoint = async () => { throw new Error('no'); };
      assert.equal((await ticket(p)).ok, false);
      assert.equal(sessions._makingForTest(), 0, 'nor when it fails');
    } finally { targets.endpoint = endpoint; }
  });

  it('a VPN device is switched off while a ticket to it is being made: there is none', async () => {
    const { endpoint } = targets;
    const p = await person('peer');
    const pid = db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled) VALUES ('ger', 'k-ger', '10.8.0.250/32', 1)").run().lastInsertRowid;
    const other = db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled) VALUES ('ger2', 'k-ger2', '10.8.0.251/32', 1)").run().lastInsertRowid;
    try {
      for (const [peer, when, made] of [[pid, 'before', false], [pid, 'between', false], [other, 'before', true]]) {
        let go;
        const at = new Promise((r) => { targets.endpoint = async () => { r(); await new Promise((x) => { go = x; }); return endpoint(); }; });
        const t = ticket(p);
        await at;
        const end = revoke.peers([peer]); // reads what belongs to the device, before the change
        if (when === 'between') { go(); await wait(100); } // it was made just then
        end('device_disabled');
        if (when === 'before') go();
        const r = await t;
        assert.equal(!!(r.ok && sessions._ticketForTest(r.result.ref)), made, `${when} ${made}`);
      }
    } finally { targets.endpoint = endpoint; db.prepare('DELETE FROM peers WHERE id IN (?, ?)').run(pid, other); }
  });

  it('ended at any moment of connecting: the request is answered at once, no connection stays', async () => {
    const term = require('../src/services/remote/term');
    const orig = term.connectSsh;
    const { endpoint } = targets;
    const net = require('node:net');
    const silent = net.createServer((s) => { s.on('error', () => {}); });
    await new Promise((r) => { silent.listen(0, '127.0.0.1', r); });
    try {
      for (const [when, set] of [
        ['while the address is looked up', (f) => { targets.endpoint = () => { f(); return new Promise(() => {}); }; }],
        ['before the device answers', (f) => { targets.endpoint = async () => ({ ...await endpoint(), port: silent.address().port }); term.connectSsh = (o) => { setTimeout(f, 30); return orig(o); }; }],
        ['right after TCP', (f) => { term.connectSsh = (o) => { const x = orig(o); setTimeout(f, 0); return x; }; }],
        ['before the host key is checked', (f) => { term.connectSsh = (o) => orig({ ...o, verify: async (fp) => { f(); await wait(20); return o.verify(fp); } }); }],
        ['after the host key was checked', (f) => { term.connectSsh = (o) => orig({ ...o, verify: async (fp) => { const x = await o.verify(fp); setTimeout(f, 0); return x; } }); }],
        ['after the login', (f) => { term.connectSsh = async (o) => { const c = await orig(o); f(); return c; }; }],
      ]) {
        for (const how of ['withdrawn', 'page closed']) {
          const p = await person('conn');
          // opening the page needs the address as well: only afterwards it is disturbed
          const a = await area(p);
          let client = null;
          set(() => { if (how === 'withdrawn') sessions.endFor({ id: ID }, { files: true, user: p.id }); else areas.leave(a.ref); });
          const inner = term.connectSsh;
          term.connectSsh = (o) => inner({ ...o, onClient: (c) => { client = c; if (o.onClient) o.onClient(c); } });
          const r = await Promise.race([p.web.post(a.cfg.base + '/do').set('X-CSRF-Token', a.cfg.csrf).send({ op: 'start' }).then((x) => x.status), wait(8000).then(() => 'hangs')]);
          assert.equal(r, 410, `${when}, ${how}`);
          const gone = () => !client || !client._sock || client._sock.destroyed || !client._sock.writable;
          for (let i = 0; i < 200 && !gone(); i++) await wait(10);
          assert.ok(gone(), `${when}, ${how}: the connection is gone`);
          assert.equal(areas._areas.size, 0);
          term.connectSsh = orig;
          targets.endpoint = endpoint;
        }
      }
    } finally { term.connectSsh = orig; targets.endpoint = endpoint; silent.close(); }
  });

  it('a connection that is closed while it is being made says so, for terminals too', async () => {
    const { connectSsh } = require('../src/services/remote/term');
    let c;
    const p = connectSsh({ host: '127.0.0.1', port: device.port, secret: { username: 'demo', password: 'x' }, onClient: (x) => { c = x; }, verify: async () => { c.end(); return new Promise(() => {}); } });
    assert.equal(await Promise.race([p.then(() => 'connected', (e) => e.code), wait(3000).then(() => 'hangs')]), 'unreachable');
  });

  it('a transfer that stands still ends by itself: its place is free, the area can close', async () => {
    const { limits: time } = require('../src/services/remote/files/workspace');
    const before = { ...time };
    Object.assign(time, { stall: 300, stallDown: 300 });
    try {
      const p = await person('still');
      const a = await area(p);
      fs.writeFileSync(path.join(home, 'lang'), Buffer.alloc(40e6));
      await a.act({ op: 'start' });
      const { download } = await a.act({ op: 'download', dir: id(home), id: id('lang') });
      const d = slow(p, 'GET', `${a.cfg.base}/download/${download}`, a);
      const { upload } = await a.act({ op: 'upload', dir: id(home), name: 'halb', size: 1000 });
      const u = slow(p, 'PUT', `${a.cfg.base}/upload/${upload}?at=0`, a, { write: true });
      for (let i = 0; i < 100 && areas._areas.get(a.ref).w.transfers < 2; i++) await wait(5);
      const { w } = areas._areas.get(a.ref);
      assert.equal(w.transfers, 2);
      areas.bye(sessions._ticketForTest(a.ref));
      assert.ok(areas._areas.has(a.ref), 'still under way');
      for (let i = 0; i < 300 && w.transfers; i++) await wait(10);
      assert.equal(w.transfers, 0);
      assert.equal(await u.done, 504, 'the page sends the part again');
      d.read(); // the browser reads on: it sees that something is missing
      assert.equal(await d.done, 'broken');
      areas.check();
      assert.ok(!areas._areas.has(a.ref));
      assert.ok(logs().some((r) => r.event_type === 'remote_file_download' && r.details.broken));
    } finally { Object.assign(time, before); }
  });
  it('a download has longer than an upload: the browser takes much at once and is slow to say so', async () => {
    const { limits: time } = require('../src/services/remote/files/workspace');
    assert.deepEqual([time.stall, time.stallDown], [5 * 60000, 30 * 60000]);
    const before = { ...time };
    Object.assign(time, { stall: 100, stallDown: 60000 });
    try {
      const p = await person('gemach');
      const a = await area(p);
      fs.writeFileSync(path.join(home, 'lang'), Buffer.alloc(40e6));
      await a.act({ op: 'start' });
      const { download } = await a.act({ op: 'download', dir: id(home), id: id('lang') });
      const d = slow(p, 'GET', `${a.cfg.base}/download/${download}`, a);
      for (let i = 0; i < 200 && !d.started; i++) await wait(10);
      await wait(500);
      assert.equal(areas._areas.get(a.ref).w.transfers, 1, 'still there');
      d.read();
      assert.equal(await d.done, 200, 'and it comes to its end');
    } finally { Object.assign(time, before); }
  });
  it('one that is slow but goes on is not ended', async () => {
    const { limits: time } = require('../src/services/remote/files/workspace');
    const before = time.stall;
    time.stall = 1500;
    try {
      const p = await person('langsam');
      const a = await area(p);
      await a.act({ op: 'start' });
      const { upload } = await a.act({ op: 'upload', dir: id(home), name: 'langsam', size: 10 });
      const cookie = p.web.jar.getCookies({ domain: '127.0.0.1', path: '/', secure: false, script: false }).toValueString();
      const status = await new Promise((resolve, reject) => {
        const q = http.request({ port, host: '127.0.0.1', method: 'PUT', path: `${a.cfg.base}/upload/${upload}?at=0`, headers: { Cookie: cookie, 'X-CSRF-Token': a.cfg.csrf, 'Content-Length': 10, 'Content-Type': 'application/octet-stream' } }, (r) => { r.resume(); resolve(r.statusCode); });
        q.on('error', reject);
        let n = 0;
        const t = setInterval(() => { q.write('x'); if (++n === 10) { clearInterval(t); q.end(); } }, 200); // longer than the limit in all

      });
      assert.equal(status, 200);
    } finally { time.stall = before; }
  });

  it('access withdrawn while it connects: no connection stays', async () => {
    const p = await person('meanwhile');
    const a = await area(p);
    const { endpoint } = targets;
    let go;
    targets.endpoint = async () => { await new Promise((r) => { go = r; }); return endpoint(); };
    try {
      const start = a.act({ op: 'start' }, 410);
      while (!go) await wait(5);
      const { w } = areas._areas.get(a.ref);
      db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(p.id); // nobody told revoke.js
      go();
      await start;
      assert.equal(w.client, null);
    } finally { targets.endpoint = endpoint; }
  });

  it('a host key nobody confirmed or another one: no password goes there', async () => {
    const p = await person('key');
    const a = await area(p, undefined, { target: { id: 'neu', host: '10.8.0.250', port: 22 } });
    assert.equal((await a.act({ op: 'start' }, 409)).error, 'host_key_unpinned');
    hostKeys.pin(ID, { targetId: 'neu', alg: 'ssh-ed25519', sha256: 'A'.repeat(43) });
    assert.equal((await a.act({ op: 'start' }, 409)).error, 'host_key_mismatch');
  });

  it('limits of its own: they take no place of a terminal and none is taken', async () => {
    const p = await person('many');
    const guac = require('../config/default').guac;
    const was = { ...limits };
    const guacWas = guac.maxPerUser;
    Object.assign(limits, { maxPerUser: 2 });
    guac.maxPerUser = 1;
    try {
      const list = [await area(p), await area(p)];
      for (const a of list) await a.act({ op: 'start' });
      assert.equal((await ticket(p)).code, 'ERR_REMOTE_LIMIT');
      assert.equal((await call('session', { user: p.id, protocol: 'ssh', engine: 'term', target: { id: 'srv', host: '10.8.0.250', port: 22 }, credential: cred })).ok, true, 'two file areas, and still room for a terminal');
      assert.equal(sessions.activeCount(), 0);
      await list[0].act({ op: 'bye' });
      await (await area(p)).act({ op: 'start' });
      assert.equal((await list[0].act({ op: 'start' }, 429)).error, 'areas');
    } finally { Object.assign(limits, was); guac.maxPerUser = guacWas; }
  });

  it('nobody uses it: closed, the page opens it again; a transfer keeps it', async () => {
    const p = await person('idle');
    const a = await area(p, { mode: 'control', sudo: true });
    await a.act({ op: 'start' });
    await a.act({ op: 'root_on', password: PW });
    const first = areas._areas.get(a.ref).w;
    const later = Date.now() + limits.idleMinutes * 60000 + 1000;
    first.transfers = 1;
    areas.check(later);
    assert.equal(first.ended, null);
    first.transfers = 0;
    areas.check(later);
    assert.ok(first.ended);
    assert.equal((await a.act({ op: 'list', dir: id(home), as: 'root' }, 409)).error, 'root_over', 'the administrator is over');
    await a.act({ op: 'list', dir: id(home) });
    areas.check(Date.now() + 9 * 3600 * 1000);
    assert.equal(areas._areas.size, 0);
  });

  it('a wrong sudo password counts for the account on the device, by whatever entry', async () => {
    hostKeys.pin(ID, { targetId: 'zwei', ...device.fingerprint });
    const [p, q] = [await person('wrong1'), await person('wrong2')];
    const a = await area(p, { mode: 'control', sudo: true });
    const b = await area(q, { mode: 'control', sudo: true }, { target: { id: 'zwei', host: '10.8.0.250', port: 22 } });
    assert.equal((await a.act({ op: 'root_on', password: 'falsch' }, 403)).left, 1);
    assert.equal((await b.act({ op: 'root_on', password: 'falsch' }, 403)).left, 0);
    assert.equal((await a.act({ op: 'root_on', password: PW }, 429)).error, 'sudo_wait');
  });
});
