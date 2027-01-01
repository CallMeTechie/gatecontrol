'use strict';

// „Als Administrator“ in the file area (services/remote/files/workspace.js RootArea, docs/feature-ssh-files.md). A
// script plays sudo, so nothing here gets other rights; everything happens in a folder of the test, and the bin „of
// root“ lies there as well. Whose something new shall be is asked of a device that exists only in memory.

require('./helpers/test-env'); // first: the CI also runs this file as root through sudo, without the preloader
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const supertest = require('supertest');
const real = require('./helpers/sftpServer');
const bridge = require('./helpers/sshBridge');
const { SUDO } = require('./helpers/fakeSudo');
const { fakeDevice } = require('./helpers/fakeDevice');
const open = require('../src/services/remote/files/open');
const tries = require('../src/services/remote/files/tries');
const owners = require('../src/services/remote/files/owners');
const { Workspace, limits, _RootArea } = require('../src/services/remote/files/workspace');
const { handlers } = require('../src/routes/remoteFiles');

const id = (s) => Buffer.from(s).toString('base64url');
const PW = 'Geheim 7ä$(id)';
const asRoot = process.getuid() === 0;

describe('whose something new is (on a device that is not real)', () => {
  const area = (uid, names = new Map([[33, 'www-data'], [0, 'root']])) => {
    const s = { ...fakeDevice(), stat: async () => ({ type: 'dir', uid, gid: uid, mode: 0o40755 }) };
    const w = new Workspace({ person: 1, write: true, target: 'x', login: 'x', sudo: true, connect: async () => {}, audit: () => {} });
    return [new _RootArea(w, s, { uid: 1000, gid: 1001 }, names), s];
  };
  it('the folder says, or the person; only the three answers there are', async () => {
    const [r, s] = area(33);
    assert.deepEqual(await r._newOwner(s, '/srv'), { uid: 33, gid: 33 });
    assert.equal(await r._newOwner(s, '/srv', 'root'), null);
    assert.deepEqual(await r._newOwner(s, '/srv', 'account'), { uid: 1000, gid: 1001 });
    await assert.rejects(r._newOwner(s, '/srv', '0'), (e) => e.code === 'invalid');
    await assert.rejects(r._newOwner(s, '/srv', { uid: 5 }), (e) => e.code === 'invalid');
    assert.deepEqual(await r._owners(s, '/srv'), { owner: 'www-data', ask: true });
    const [q, t] = area(0);
    assert.equal(await q._newOwner(t, '/srv'), null);
    assert.deepEqual(await q._owners(t, '/srv'), { owner: 'root', ask: false });
  });
  it('a new folder for somebody else is made in the closed bin and moved', async () => {
    const [r, s] = area(33);
    s.lstat = async (p) => { if (String(p) === '/srv/neu' && !s.changes.some(([w]) => w === 'rename')) throw Object.assign(new Error(), { code: 'not_found' }); return { type: 'dir', uid: 0, gid: 0, mode: 0o40700 }; };
    await r.mkdir(id('/srv'), 'neu');
    const last = s.changes.filter(([w]) => w !== 'mkdir');
    assert.deepEqual(last.map(([w]) => w), ['setstat', 'setstat', 'rename']);
    assert.match(last[0][1], /^\/root\/\.local\/share\/Trash\/\.gc-/);
    assert.ok(!s.changes.some(([w, p]) => w === 'mkdir' && p.startsWith('/srv')));
  });
  it('the folders of an uploaded folder: „whose the folder is“ means the one each is made in', async () => {
    const own = { '/srv': 33, '/srv/kim': 1005 };
    const made = [];
    const [r, s] = area(33);
    s.stat = async (p) => ({ type: 'dir', uid: own[p] ?? 33, gid: own[p] ?? 33, mode: 0o40755 });
    s.lstat = async (p) => { if (['/srv/kim/neu', '/srv/kim/neu/tief'].includes(String(p)) && !made.some((m) => m.path === String(p))) throw Object.assign(new Error(), { code: 'not_found' }); return { type: 'dir', uid: 0, gid: 0, mode: 0o40700 }; };
    r.trash.folderFor = async (p, owner) => { made.push({ path: String(p), uid: owner.uid }); own[p] = owner.uid; };
    await r.folders(id('/srv'), ['kim', 'neu', 'tief'], 'folder');
    assert.deepEqual(made, [{ path: '/srv/kim/neu', uid: 1005 }, { path: '/srv/kim/neu/tief', uid: 1005 }]);
    made.length = 0;
    delete own['/srv/kim/neu'];
    await r.folders(id('/srv'), ['kim', 'neu'], 'account');
    assert.deepEqual(made, [{ path: '/srv/kim/neu', uid: 1000 }]);
  });
  it('names of the device: only plain ones, else the number', async () => {
    const text = Buffer.from('root:x:0:0::/root:/bin/sh\nb\u202ed:x:7:7::/:\nkaputt\nzwei:x:0:0::/:\nx:x:abc:1::/:\n');
    const s = { closed: null, openFile: async () => 1, fstat: async () => ({ type: 'file' }), read: async (h, at) => (at ? null : text), closeHandle: async () => {} };
    const n = await owners.names(s);
    assert.equal(n.get(0), 'root');
    assert.equal(n.size, 2);
    const r = new _RootArea(new Workspace({ person: 1, connect: async () => {}, audit: () => {} }), fakeDevice(), {}, n);
    assert.equal(r._name(7), 'b\ufffdd');
    assert.equal(r._name(99), '99');
    assert.equal((await owners.names({ ...s, openFile: async () => { throw new Error('denied'); } })).size, 0);
  });
});

describe('as administrator behind the page', { skip: real.skip }, () => {
  let dir, home, rootHome, seen, device, w, log, app, mode;
  const p = (...a) => path.join(home, ...a);
  const act = async (body, status = 200) => (await supertest(app).post('/x/do').send(body).expect(status)).body;
  const area = (o = {}) => new Workspace({ person: 1, target: 'g1', login: 'key demo', account: 'demo', write: true, sudo: true, rootHome, connect: () => device.connect(), audit: (a, d) => log.push([a, d]), ...o });
  const rise = async () => { assert.deepEqual(await act({ op: 'root_on', password: PW }), { ok: true }); };
  before(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-admin-')));
    fs.writeFileSync(path.join(dir, 'sudo'), SUDO, { mode: 0o755 });
    seen = path.join(dir, 'seen');
    mode = path.join(dir, 'mode');
    home = path.join(dir, 'home');
    rootHome = path.join(dir, 'root');
    open._paths = [real.bin];
    device = await bridge.start({ cwd: home, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, SEEN: seen, RIGHT: PW }, wrap: (cmd) => ['/bin/sh', ['-c', `MODE=$(cat ${mode}); export MODE; ${cmd}`]] });
    const h = handlers({ workspaceOf: () => w, personOf: () => w.person, csrf: (req, res, next) => next() });
    app = express();
    app.use(express.json());
    app.use((req, res, next) => { res.on('finish', () => { if (req.body && req.body.op === 'root_on') assert.ok(!('password' in req.body)); }); next(); });
    app.post('/x/do', h.act);
    app.put('/x/upload/:id', h.part);
    app.get('/x/download/:key', h.download);
  });
  beforeEach(async () => {
    // what it still says and what the device still does belongs to the test before
    if (w) { w.close(); await w.ending; await device.idle(); }
    for (const d of [home, rootHome]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d); }
    fs.writeFileSync(mode, 'ask');
    fs.writeFileSync(seen, '');
    tries._reset();
    log = [];
    w = area();
  });
  after(() => { w.close(); open._paths = null; device.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('only who may; a wrong password twice, then a pause; it is never kept nor written down', async () => {
    w = area({ sudo: false });
    assert.equal((await act({ op: 'root_on', password: PW }, 403)).error, 'sudo_off');
    assert.equal((await act({ op: 'start' })).sudo, false);
    w = area();
    assert.equal((await act({ op: 'root_on' }, 409)).error, 'password_needed');
    const asked = device.log.execs.length;
    assert.equal((await act({ op: 'root_on' }, 409)).error, 'password_needed');
    assert.equal(device.log.execs.length, asked, 'not tried without a password again: the device may count it');
    assert.equal(fs.readFileSync(seen, 'utf8'), '');
    assert.deepEqual(await act({ op: 'root_on', password: 'falsch' }, 403), { ok: false, error: 'password_wrong', left: 1 });
    assert.deepEqual(await act({ op: 'root_on', password: 'falsch' }, 403), { ok: false, error: 'password_wrong', left: 0 });
    const r = await act({ op: 'root_on', password: PW }, 429);
    assert.equal(r.error, 'sudo_wait');
    assert.ok(r.wait > 0 && r.wait <= 15);
    assert.equal(fs.readFileSync(seen, 'utf8'), 'falsch\nfalsch\n', 'the third one never reached the device');
    assert.deepEqual(log, [['sudo_refused', { account: 'demo' }], ['sudo_refused', { account: 'demo' }]]);
    Object.assign(w, { person: 2, login: 'key two' });
    await rise();
    const text = JSON.stringify([log, device.log.execs]) + require('node:util').inspect(w, { depth: 6 });
    for (const x of ['falsch', 'Geheim']) assert.ok(!text.includes(x));
  });

  it('two at once are two tries, not more', async () => {
    const all = await Promise.all([1, 2, 3, 4].map(() => supertest(app).post('/x/do').send({ op: 'root_on', password: 'falsch' })));
    assert.ok(all.every((r) => ['password_wrong', 'busy', 'sudo_wait'].includes(r.body.error)));
    assert.ok(fs.readFileSync(seen, 'utf8').split('\n').length - 1 <= 2);
  });

  it('what is refused before the password costs no try, what comes after it does', async () => {
    for (const [m, code, status] of [['tty', 'sudo_tty', 409], ['rsnone', 'no_sudo', 403], ['locked', 'account_locked', 403]]) {
      fs.writeFileSync(mode, m);
      for (let i = 0; i < 3; i++) assert.equal((await act({ op: 'root_on', password: PW }, status)).error, code);
    }
    fs.writeFileSync(mode, 'code');
    assert.equal((await act({ op: 'root_on', password: PW }, 409)).error, 'second_factor');
    fs.writeFileSync(mode, 'none');
    assert.equal((await act({ op: 'root_on', password: PW }, 403)).error, 'no_sudo');
    assert.equal((await act({ op: 'root_on', password: PW }, 429)).error, 'sudo_wait');
    fs.writeFileSync(mode, 'free');
    assert.deepEqual(await act({ op: 'root_on' }), { ok: true });
  });

  it('the account on the device has its own limit, whoever tries and by whatever entry', async () => {
    w = area({ login: 'key demo' });
    assert.equal((await act({ op: 'root_on', password: 'falsch' }, 403)).left, 1);
    w = area({ login: 'key demo', person: 2, target: 'g2' });
    assert.equal((await act({ op: 'root_on', password: 'falsch' }, 403)).left, 0);
    w = area({ login: 'key demo', person: 3, target: 'g3' });
    assert.equal((await act({ op: 'root_on', password: PW }, 429)).error, 'sudo_wait');
    w = area({ login: 'key other', person: 3, target: 'g3' });
    await rise();
  });

  it('a request says as whom: root ends → refused, never done as the account', async () => {
    const d = id(home);
    assert.equal((await act({ op: 'mkdir', as: 'root', dir: d, name: 'a' }, 409)).error, 'root_over');
    await rise();
    assert.equal((await act({ op: 'list', as: 'admin', dir: d }, 400)).error, 'invalid');
    // (a new folder would be given to somebody else, which takes the real root)
    const u = await act({ op: 'upload', as: 'root', dir: d, name: 'a', size: 0, owner: 'root' });
    await act({ op: 'upload_finish', as: 'root', upload: u.upload });
    await act({ op: 'mkdir', dir: d, name: 'b' });
    const l = await act({ op: 'list', as: 'root', dir: d });
    assert.equal(typeof l.owner, 'string');
    assert.ok(l.entries.every((e) => typeof e.owner === 'string'));
    assert.ok(!('owner' in (await act({ op: 'list', dir: d })).entries[0]));
    assert.deepEqual(log, [['sudo_on', { account: 'demo' }], ['upload', { path: p('a'), size: 0, as: 'root' }], ['mkdir', { path: p('b') }]]);

    await act({ op: 'root_off' });
    assert.equal((await act({ op: 'mkdir', as: 'root', dir: d, name: 'c' }, 409)).error, 'root_over');
    await rise();
    w.client.end(); // the connection breaks: the account comes back by itself, root does not
    await new Promise((r) => { setTimeout(r, 50); });
    assert.equal((await act({ op: 'mkdir', as: 'root', dir: d, name: 'c' }, 409)).error, 'root_over');
    await act({ op: 'download', as: 'root', dir: d, id: id('x') }, 409);
    await supertest(app).get('/x/download/aaaa?as=root').expect(409);
    await supertest(app).put('/x/upload/aaaa?at=0&as=root').send(Buffer.from('x')).expect(409);
    await act({ op: 'list', dir: d });
    await rise();
    await act({ op: 'start' }); // the page was loaded again
    assert.equal((await act({ op: 'list', as: 'root', dir: d }, 409)).error, 'root_over');
    assert.ok(!fs.existsSync(p('c')));
  });

  it('uploads and downloads of root are its own; the end takes what is not finished', async () => {
    const d = id(home);
    await rise();
    const send = async (name, owner) => {
      const u = await act({ op: 'upload', as: 'root', dir: d, name, size: 3, owner });
      await supertest(app).put(`/x/upload/${u.upload}?at=0&as=root`).set('Content-Type', 'application/octet-stream').send(Buffer.from('abc')).expect(200);
      return u;
    };
    const u = await send('x.txt', 'root');
    assert.equal((await act({ op: 'upload_finish', upload: u.upload }, 404)).error, 'not_found', 'not one of the account');
    await act({ op: 'upload_finish', as: 'root', upload: u.upload });
    assert.equal(fs.readFileSync(p('x.txt'), 'utf8'), 'abc');
    assert.deepEqual(log.at(-1), ['upload', { path: p('x.txt'), size: 3, as: 'root' }]);
    const r = await supertest(app).get(`/x/download/${(await act({ op: 'download', as: 'root', dir: d, id: id('x.txt') })).download}?as=root`).buffer().parse((q, cb) => { const b = []; q.on('data', (x) => b.push(x)); q.on('end', () => cb(null, Buffer.concat(b))); }).expect(200);
    assert.equal(String(r.body), 'abc');
    while (log.at(-1)[0] !== 'download') await new Promise((ok) => { setTimeout(ok, 5); }); // written after the answer
    assert.deepEqual(log.at(-1), ['download', { path: p('x.txt'), size: 3, as: 'root' }]);
    assert.equal((await act({ op: 'upload', as: 'root', dir: d, name: 'y', size: 3, owner: 'niemand' }, 400)).error, 'invalid');
    await send('y.txt', 'root');
    const parts = () => [home, path.join(rootHome, '.local/share/Trash')].flatMap((f) => (fs.existsSync(f) ? fs.readdirSync(f) : [])).filter((f) => f.startsWith('.gc-'));
    assert.equal(parts().length, 1);
    await act({ op: 'root_off' });
    assert.equal(parts().length, 0);
    assert.deepEqual(fs.readdirSync(home), ['x.txt']);
  });

  it('really given away, and the bin of root', { skip: asRoot ? false : 'needs root to give files away' }, async () => {
    fs.chownSync(home, 12345, 12346);
    const d = id(home);
    assert.equal((await act({ op: 'start' })).sudo, true);
    await rise();
    assert.deepEqual([(await act({ op: 'list', as: 'root', dir: d }))].map((l) => [l.owner, l.ask]), [['12345', true]]);
    const of = (f) => { const s = fs.statSync(p(f)); return [s.uid, s.gid, s.mode & 0o777]; };
    for (const [name, owner, want] of [['a', undefined, [12345, 12346, 0o644]], ['b', 'root', [0, 0, 0o644]], ['c', 'account', [12345, 12346, 0o644]]]) {
      const u = await act({ op: 'upload', as: 'root', dir: d, name, size: 0, owner });
      await act({ op: 'upload_finish', as: 'root', upload: u.upload });
      assert.deepEqual(of(name), want, name);
    }
    await act({ op: 'mkdir', as: 'root', dir: d, name: 'neu' });
    assert.deepEqual(of('neu'), [12345, 12346, 0o755]);
    assert.deepEqual((await act({ op: 'remove', as: 'root', dir: d, ids: [id('a')] })).done, [id('a')]);
    assert.match(fs.readdirSync(path.join(rootHome, '.local/share/Trash/files')).join(), /^a\.\w+$/);
    assert.equal(fs.statSync(path.join(rootHome, '.local/share/Trash')).mode & 0o777, 0o700);
    assert.equal((await act({ op: 'bin', dir: d })).items.length, 0);
    assert.deepEqual((await act({ op: 'bin', as: 'root', dir: d })).items.map((i) => i.name), ['a']);
  });

  const wait = async (fn) => { for (let i = 0; i < 500; i++) { const v = fn(); if (v) return v; await new Promise((r) => { setTimeout(r, 10); }); } throw new Error('did not happen'); };

  it('a copy as root is readable for nobody who could not read the original, and is made where nobody else gets in', { skip: asRoot ? false : 'needs root to give files away' }, async () => {
    const secret = path.join(dir, 'geheim');
    fs.rmSync(secret, { recursive: true, force: true });
    fs.mkdirSync(secret, { mode: 0o700 });
    fs.writeFileSync(path.join(secret, 'schluessel'), 'k', { mode: 0o600 });
    fs.mkdirSync(path.join(secret, 'fremd'), { mode: 0o750 });
    fs.chownSync(path.join(secret, 'fremd'), 12345, 12346);
    fs.writeFileSync(path.join(secret, 'fremd', 'x'), 'x', { mode: 0o640 });
    fs.chownSync(path.join(secret, 'fremd', 'x'), 12345, 12346);
    fs.chownSync(home, 12345, 12346);
    await act({ op: 'start' });
    await rise();
    const made = [];
    const s = w.root.sftp;
    const { openFile, mkdir } = s;
    s.openFile = (q, how, m) => { if (how === 'create') made.push(String(q)); return openFile.call(s, q, how, m); };
    s.mkdir = (q, m) => { made.push(String(q)); return mkdir.call(s, q, m); };
    const { job } = await act({ op: 'paste', as: 'root', dir: id(secret), ids: ['schluessel', 'fremd'].map(id), to: id(home) });
    let r;
    do r = await act({ op: 'paste_go', as: 'root', job }); while (r.state !== 'done');
    assert.deepEqual([r.done.length, r.failed], [2, []]);
    const of = (...a) => { const x = fs.statSync(p(...a)); return [x.uid, x.gid, x.mode & 0o777]; };
    assert.deepEqual([of('schluessel'), of('fremd'), of('fremd', 'x')], [[0, 0, 0o600], [12345, 12346, 0o750], [12345, 12346, 0o640]]);
    assert.ok(made.length && made.every((f) => f.startsWith(rootHome + '/')), made.join());
    assert.deepEqual(log.filter(([a]) => a === 'copy').map(([, d]) => d.as), ['root', 'root']);
    // the account does not get at the job of root
    await act({ op: 'paste_go', job }, 404);
  });
  it('„Beenden“ in the middle of a copy: nothing half stays; a folder somebody named like ours is no reason to delete as root', async () => {
    fs.mkdirSync(p('viele'));
    for (let i = 0; i < 40; i++) fs.writeFileSync(p('viele', `f${i}`), 'x');
    fs.mkdirSync(p('nach'));
    const trap = p('nach', `.gc-${'b'.repeat(24)}.part`);
    fs.mkdirSync(trap);
    fs.writeFileSync(path.join(trap, 'wichtig'), 'x');
    const old = Date.now() / 1000 - 3 * 86400;
    fs.utimesSync(trap, old, old);
    await act({ op: 'start' });
    await rise();
    w.root.trash._uid = async () => process.getuid();
    const s = w.root.sftp;
    if (!asRoot) for (const k of ['setstat', 'fsetstat']) { const f = s[k]; s[k] = (q, a) => (a.uid === undefined ? f.call(s, q, a) : Promise.resolve()); }
    const { openFile } = s;
    let n = 0;
    s.openFile = async (q, how, m) => { if (how === 'create' && String(q).includes('.part/')) { n++; await pause(20); } return openFile.call(s, q, how, m); };
    const { job } = await act({ op: 'paste', as: 'root', dir: id(home), ids: [id('viele')], to: id(p('nach')) });
    for (let i = 0; i < 400 && n < 9; i++) await w.root.jobs.get(job).go(null, 15);
    await act({ op: 'root_off' });
    await act({ op: 'paste_go', as: 'root', job }, 409);
    const parts = fs.readdirSync(rootHome, { recursive: true }).map(String).filter((f) => f.endsWith('.part'));
    assert.deepEqual(parts, []);
    assert.deepEqual(fs.readdirSync(p('nach')), [path.basename(trap)]);
    await rise();
    await act({ op: 'list', as: 'root', dir: id(p('nach')) });
    await pause(80);
    assert.ok(fs.existsSync(path.join(trap, 'wichtig')));
    assert.equal(w.transfers, 0);
  });
  it('root ends in the middle: the line in the log says as root and that nobody knows', async () => {
    await rise();
    // without root (as in the CI) „the bin of root“ belongs to who runs the tests: refused before anything began otherwise
    w.root.trash._uid = async () => process.getuid();
    fs.mkdirSync(p('t'));
    for (let i = 0; i < 300; i++) fs.writeFileSync(p('t', String(i)), 'x');
    assert.equal((await act({ op: 'has_bin', as: 'root', dir: id(home) })).bin, true);
    const { sftp } = w.root;
    const { unlink, setstat } = sftp;
    if (!asRoot) sftp.setstat = (f, x) => (x.uid === 0 ? Promise.resolve() : setstat.call(sftp, f, x)); // it takes every folder over first
    let k = 0;
    sftp.unlink = (f) => { if (++k === 60) w.root.close('root_over'); return unlink.call(sftp, f); };
    const r = await supertest(app).post('/x/do').send({ op: 'remove', as: 'root', dir: id(home), ids: [id('t')], forever: true });
    assert.ok(k >= 60, `it was on its way: ${JSON.stringify(r.body)}`);
    const [, d] = log.find(([a]) => a === 'delete');
    assert.deepEqual([d.as, d.unclear, d.count > 0, d.path], ['root', true, true, p('t')]);
  });

  it('the end of root is said once, with its reason, however it comes', async () => {
    const offs = () => log.filter(([a]) => a === 'sudo_off').map(([, d]) => d);
    const ends = {
      finished: () => act({ op: 'root_off' }),
      page: () => act({ op: 'start' }),
      closed: async () => { const { root } = w; root.sftp.close(); await wait(() => root.ended); },
      access_revoked: async () => { w.close('access_revoked'); },
    };
    for (const [why, end] of Object.entries(ends)) {
      if (w.ended) w = area();
      await rise();
      log.length = 0;
      await end();
      assert.deepEqual(offs(), [{ account: 'demo', reason: why }], why);
      if (!w.ended) await act({ op: 'root_off' });
      w.close('later');
      assert.equal(offs().length, 1, `${why}: not twice`);
    }
    // the connection to the device breaks
    w = area();
    await rise();
    const { root } = w;
    log.length = 0;
    w.client.end();
    await wait(() => root.ended);
    assert.deepEqual(offs(), [{ account: 'demo', reason: 'closed' }]);
  });

  it('the page begins anew, or goes back, while root is being made: nobody is root then, nothing of it is left', async () => {
    for (const op of ['start', 'root_off']) {
      w = area();
      await act({ op: 'start' });
      const { _rise } = w;
      let made = null;
      let go;
      const held = new Promise((r) => { go = r; });
      w._rise = async (pw) => { made = await _rise.call(w, pw); await held; return made; };
      const rising = supertest(app).post('/x/do').send({ op: 'root_on', password: PW }).then((r) => r);
      await wait(() => made);
      const running = device.log.children.size;
      await act({ op });
      go();
      assert.deepEqual((await rising).body, { ok: false, error: 'root_over' }, op);
      assert.equal(w.root, null);
      await act({ op: 'list', as: 'root', dir: id(home) }, 409);
      await wait(() => device.log.children.size < running); // the sftp-server of root is gone
      assert.ok(!log.some(([a]) => a === 'sudo_on'));
      w.close();
    }
  });

  /** As root a file is replaced; its finish stands still between „into the bin“ and the new name. */
  async function between() {
    fs.writeFileSync(p('z.conf'), 'alt');
    await act({ op: 'start' });
    await rise();
    w.root.trash._uid = async () => process.getuid(); // without root the bin „of root“ is ours
    const u = await act({ op: 'upload', as: 'root', dir: id(home), name: 'z.conf', size: 3, taken: 'replace' });
    await supertest(app).put(`/x/upload/${u.upload}?at=0&as=root`).set('Content-Type', 'application/octet-stream').send(Buffer.from('neu')).expect(200);
    const s = w.root.sftp;
    const { rename } = s;
    let go;
    let began;
    const at = new Promise((r) => { began = r; });
    s.extensions.delete('hardlink@openssh.com'); // a device without it: there is a gap
    s.rename = async (from, to) => { if (String(from).endsWith('.part')) { began(); await new Promise((r) => { go = r; }); } return rename.call(s, from, to); };
    const done = supertest(app).post('/x/do').send({ op: 'upload_finish', as: 'root', upload: u.upload }).then((r) => r.body);
    await at;
    assert.ok(!fs.existsSync(p('z.conf')), 'the gap');
    return { done, go: () => go(), s };
  }
  const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

  for (const [how, end] of [['„Beenden“', () => act({ op: 'root_off' })], ['the page begins anew', () => act({ op: 'start' })], ['the access ends', async () => w.close('logout')], ['both at once', async () => { act({ op: 'root_off' }).catch(() => {}); await pause(30); w.close('logout'); }]]) {
    it(`a file is being replaced as root and ${how}: it is brought to its end`, async () => {
      const b = await between();
      const ended = end();
      await pause(80);
      assert.equal(b.s.closed, null, 'waited for');
      assert.equal((await supertest(app).post('/x/do').send({ op: 'list', as: 'root', dir: id(home) })).body.ok, false, 'nothing new');
      b.go();
      assert.equal((await b.done).ok, true);
      await ended;
      for (let i = 0; i < 100 && !b.s.closed; i++) await pause(10);
      assert.ok(b.s.closed);
      assert.equal(fs.readFileSync(p('z.conf'), 'utf8'), 'neu');
      assert.deepEqual(log.filter(([a]) => ['upload', 'sudo_off'].includes(a)).map(([a, d]) => [a, d.as, d.code]), [['upload', 'root', undefined], ['sudo_off', undefined, undefined]], 'the end is the last line');
    });
  }
  it('the page is closed: what root had begun goes as well, wherever it lies; a withdrawal still ends at once', async () => {
    const parts = () => { const out = []; const look = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) look(path.join(d, e.name)); else if (/^\.gc-.*\.part$/.test(e.name)) out.push(e.name); } }; look(home); look(rootHome); return out.length; };
    for (const [reason, stay] of [['normal', 0], ['logout', 1]]) {
      w = area();
      await act({ op: 'start' });
      await rise();
      w.root.trash._uid = async () => process.getuid();
      await act({ op: 'upload', as: 'root', dir: id(home), name: 'n', size: 5 });
      assert.equal(parts(), 1);
      const s = w.root.sftp;
      w.close(reason);
      if (stay) assert.ok(s.closed);
      await w.ending;
      assert.ok(s.closed);
      assert.equal(parts(), stay, reason);
      for (const d of [home, rootHome]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d); }
    }
  });
  it('the access ends while sudo is asked: „ended“, not an error of the connection', async () => {
    fs.writeFileSync(mode, 'hang');
    await act({ op: 'start' });
    const r = supertest(app).post('/x/do').send({ op: 'root_on', password: PW }).then((x) => [x.status, x.body.error]);
    await pause(100);
    w.close('logout');
    assert.deepEqual(await r, [410, 'ended']);
  });
  it('a request that hangs does not keep anybody administrator, not even when nothing more fits in', async () => {
    const before = limits.grace;
    limits.grace = 200;
    try {
      await act({ op: 'start' });
      await rise();
      const s = w.root.sftp;
      s.unlink = () => new Promise((_, no) => { s.onClosed(no); });
      s.realpath = () => new Promise((_, no) => { s.onClosed(no); });
      const hanging = [];
      for (let i = 0; i < 4; i++) hanging.push(supertest(app).post('/x/do').send({ op: 'list', as: 'root', dir: id(home) }).then((r) => r.status));
      await pause(50);
      const began = Date.now();
      await act({ op: 'root_off' });
      assert.ok(Date.now() - began < 1500);
      assert.ok(s.closed);
      assert.deepEqual(await Promise.all(hanging), [409, 409, 409, 409]);
      await act({ op: 'list', dir: id(home) });
    } finally { limits.grace = before; }
  });
  it('root broke off in the gap: the log says where the old one lies, the next root brings it back', async () => {
    const b = await between();
    const gone = new Promise((r) => { b.s.onClosed(r); });
    b.s.close('closed');
    await gone;
    b.go();
    await b.done;
    await pause(20);
    const d = log.find(([a]) => a === 'replace_broken')[1];
    assert.deepEqual([d.as, d.path, fs.readFileSync(d.in_bin, 'utf8')], ['root', p('z.conf'), 'alt']);
    await rise();
    if (!asRoot) { w.root.trash._uid = async () => process.getuid(); }
    for (let i = 0; i < 100 && !fs.existsSync(p('z.conf')); i++) await pause(10);
    if (asRoot) assert.equal(fs.readFileSync(p('z.conf'), 'utf8'), 'alt');
  });

  it('a text of somebody else, saved as root: owner, group and mode stay, nobody else can read the old one', { skip: !asRoot }, async () => {
    fs.writeFileSync(p('z.conf'), 'alt');
    fs.chownSync(p('z.conf'), 1234, 1235);
    fs.chmodSync(p('z.conf'), 0o640);
    await rise();
    const t = await act({ op: 'text', as: 'root', dir: id(home), id: id('z.conf') });
    const { upload } = await act({ op: 'upload', as: 'root', dir: t.dir, id: t.id, size: 0, taken: 'replace', stamp: t.stamp, owner: 'root' });
    await act({ op: 'upload_finish', as: 'root', upload });
    const n = fs.statSync(p('z.conf'));
    assert.deepEqual([n.uid, n.gid, n.mode & 0o7777, n.size], [1234, 1235, 0o640, 0]);
    assert.deepEqual(log.filter(([a]) => a === 'open' || a === 'upload').map(([a, d]) => [a, d.as]), [['open', 'root'], ['upload', 'root']]);
  });

  it('a file replaced as root while another one takes its place for a moment: owner and rights never come from that one', { skip: !asRoot }, async () => {
    const f = p('z.conf');
    const other = p('z.other');
    await rise();
    for (const text of [true, false]) {
      for (const back of [0, 1, 2, 3]) {
        let k = 1;
        for (; k < 400; k++) {
          for (const n of fs.readdirSync(home)) if (n.startsWith('z.')) fs.rmSync(p(n));
          fs.writeFileSync(f, 'alt', { mode: 0o600 });
          fs.writeFileSync(other, 'anders'); fs.chownSync(other, 1234, 1235); fs.chmodSync(other, 0o644);
          const t = await act({ op: 'text', as: 'root', dir: id(home), id: id('z.conf') });
          const { upload } = await act({ op: 'upload', as: 'root', dir: t.dir, size: 0, taken: 'replace', ...(text ? { id: t.id, stamp: t.stamp } : { name: 'z.conf' }) });
          const s = w.root.sftp;
          const { _ask } = s;
          let n = 0;
          s._ask = (...a) => {
            n++;
            if (n === k || (back && n === k + back)) { try { fs.renameSync(f, p('z.tmp')); fs.renameSync(other, f); fs.renameSync(p('z.tmp'), other); } catch { /* it is just put away */ } }
            return _ask.apply(s, a);
          };
          let code = 'ok';
          try { await w.root.uploadFinish(upload); } catch (e) { code = e.code; } finally { s._ask = _ask; }
          if (code !== 'ok') await w.root.uploadCancel(upload).catch(() => {});
          for (const x of fs.readdirSync(home).filter((q) => q.startsWith('z.'))) {
            const q = fs.statSync(p(x));
            if (q.size === 0) assert.deepEqual([q.uid, q.mode & 0o7777], [0, 0o600], `text ${text}, request ${k}, back ${back}: ${code} ${x}`);
          }
          if (n < k) { assert.equal(code, 'ok'); break; }
        }
        assert.ok(k > 5 && k < 400, String(k));
      }
    }
  });

  it('a file to be replaced as root that is gone at the end, or was not there at the beginning: nothing is put there', { skip: !asRoot }, async () => {
    await rise();
    const f = p('z.conf');
    for (const [before, after] of [[true, false], [false, true], [false, false], [true, true]]) {
      fs.rmSync(f, { force: true });
      if (before) fs.writeFileSync(f, 'alt', { mode: 0o600 });
      const { upload } = await act({ op: 'upload', as: 'root', dir: id(home), name: 'z.conf', size: 0, taken: 'replace', owner: 'root' });
      if (!after) fs.rmSync(f, { force: true }); else if (!before) { fs.writeFileSync(f, 'anders'); fs.chownSync(f, 1234, 1235); }
      const code = await w.root.uploadFinish(upload).then(() => 'ok', (e) => e.code);
      assert.equal(code, before === after ? 'ok' : 'changed', `${before} ${after}`);
      if (code !== 'ok') { await w.root.uploadCancel(upload); assert.equal(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null, after ? 'anders' : null); } else assert.deepEqual([fs.statSync(f).uid, fs.statSync(f).size, fs.statSync(f).mode & 0o7777], [0, 0, before ? 0o600 : 0o644]);
      assert.deepEqual(fs.readdirSync(home, { recursive: true }).filter((n) => n.includes('.gc-')), []);
    }
  });

  it('broken off when the old file was in the bin, and another one lies there by then: that one is not replaced', { skip: !asRoot }, async () => {
    await rise();
    const f = p('z.conf');
    for (const there of [true, false]) {
      fs.rmSync(f, { force: true });
      fs.writeFileSync(f, 'alt', { mode: 0o600 });
      const { upload } = await act({ op: 'upload', as: 'root', dir: id(home), name: 'z.conf', size: 0, taken: 'replace', owner: 'root' });
      const u = w.root.uploads.get(upload);
      await w.root.trash.put(Buffer.from(f), { system: true, onPlace: (place) => { u.old = { ...place, sure: true }; } });
      if (there) { fs.writeFileSync(f, 'anders'); fs.chownSync(f, 1234, 1235); }
      const code = await w.root.uploadFinish(upload).then(() => 'ok', (e) => e.code);
      assert.equal(code, there ? 'changed' : 'ok');
      if (there) { await w.root.uploadCancel(upload); assert.deepEqual([fs.readFileSync(f, 'utf8'), fs.statSync(f).uid], ['anders', 1234]); } else assert.equal(fs.statSync(f).size, 0);
    }
  });

  it('sudo needs somebody the tries are counted for', () => {
    const o = { person: 1, connect: async () => {}, audit: () => {}, sudo: true };
    for (const more of [{}, { target: 'x' }, { login: 'x' }, { target: '', login: 'x' }, { target: 'x', login: '' }]) assert.throws(() => new Workspace({ ...o, ...more }), TypeError, JSON.stringify(more));
    assert.ok(new Workspace({ ...o, target: 'x', login: () => null }));
    assert.ok(new Workspace({ ...o, sudo: false }));
  });

  it('no try without an account to count it for', async () => {
    w = area({ login: () => null });
    await act({ op: 'root_on', password: PW }, 409);
    assert.equal(fs.readFileSync(seen, 'utf8'), '', 'the password never left');
  });

  it('the password is out of the request before anything looks at it', async () => {
    const saw = [];
    const h = handlers({ workspaceOf: (req) => { saw.push(['whose', { ...req.body }]); return null; }, personOf: () => 1, csrf: (req, res, next) => { saw.push(['csrf', { ...req.body }]); next(); } });
    const x = express();
    x.use(express.json());
    x.post('/do', h.act);
    await supertest(x).post('/do').send({ op: 'root_on', password: PW }).expect(410);
    assert.deepEqual(saw, [['csrf', { op: 'root_on' }], ['whose', { op: 'root_on' }]]);
  });

  it('reading only stays reading only; the end of the access ends root as well', async () => {
    w = area({ write: false });
    await rise();
    assert.equal((await act({ op: 'mkdir', as: 'root', dir: id(home), name: 'a' }, 403)).error, 'read_only');
    const root = w.root;
    w.close('access_revoked');
    assert.ok(root.sftp.closed);
    assert.equal((await act({ op: 'list', as: 'root', dir: id(home) }, 410)).error, 'ended');
    assert.equal((await act({ op: 'root_on', password: PW }, 410)).error, 'ended');
  });
});
