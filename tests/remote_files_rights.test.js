'use strict';

// Rights of a file or folder (services/remote/files/rights.js, docs/feature-ssh-files.md): requests through Express, an ssh2
// connection and the real sftp-server, in a folder of the test.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const supertest = require('supertest');
require('./helpers/test-env');
const real = require('./helpers/sftpServer');
const bridge = require('./helpers/sshBridge');
const { Workspace } = require('../src/services/remote/files/workspace');
const { SftpError } = require('../src/services/remote/files/sftp');
const { locksOut } = require('../src/services/remote/files/rights');
const { handlers } = require('../src/routes/remoteFiles');

const id = (s) => Buffer.from(s).toString('base64url');

describe('rights', { skip: real.skip }, () => {
  let home, device, w, log, app;
  const p = (...a) => path.join(home, ...a);
  const act = async (body, status = 200) => { const r = await supertest(app).post('/x/do').send(body); assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
  const mode = (...a) => (fs.lstatSync(p(...a)).mode & 0o7777).toString(8);
  const look = (name, status) => act({ op: 'rights', dir: id(home), id: id(name) }, status);
  const change = async (name, to, o = {}, status = 200) => act({ op: 'chmod', dir: id(home), id: id(name), mode: to, seen: fs.lstatSync(p(name)).mode & 0o7777, ...o }, status);
  const lines = () => log.filter(([a]) => a === 'chmod').map(([, d]) => d);
  const area = (o = {}) => { const mine = log; return new Workspace({ person: 1, account: 'demo', write: true, connect: () => device.connect(), audit: (a, d) => mine.push([a, d]), ...o }); };
  const again = async (o) => { if (w) { w.close(); await w.ending; await device.idle(); } w = area(o); await act({ op: 'start' }); };
  before(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-rights-')));
    device = await bridge.start({ cwd: home });
    const h = handlers({ workspaceOf: () => w, personOf: () => 1, csrf: (req, res, next) => next() });
    app = express();
    app.use(express.json());
    app.post('/x/do', h.act);
  });
  beforeEach(async () => {
    if (w) { w.close(); await w.ending; await device.idle(); w = null; }
    for (const f of fs.readdirSync(home)) { try { fs.chmodSync(p(f), 0o700); } catch { /* a link */ } fs.rmSync(p(f), { recursive: true, force: true }); }
    fs.chmodSync(home, 0o700);
    log = [];
    fs.writeFileSync(p('start.sh'), '#!/bin/sh\n', { mode: 0o644 });
    fs.mkdirSync(p('ordner'));
    fs.writeFileSync(p('ordner', 'innen'), 'x', { mode: 0o644 });
    await again();
  });
  after(async () => { if (w) { w.close(); await w.ending; await device.idle(); } if (device) await device.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  it('shown with the names of owner and group, changed, in the log with both', async () => {
    const me = execFileSync('id', ['-un']).toString().trim();
    const r = await look('start.sh');
    assert.deepEqual([r.type, r.mode, r.owner, r.group, r.mine], ['file', 0o644, me, execFileSync('id', ['-gn']).toString().trim(), true]);
    assert.deepEqual(await change('start.sh', 0o754), { ok: true, mode: 0o754 });
    assert.equal(mode('start.sh'), '754');
    assert.deepEqual(lines(), [{ path: p('start.sh'), mode: '754', was: '644' }]);
    // nothing at all, and back: nobody can open it, but its owner can still give the rights back
    await change('start.sh', 0);
    await change('start.sh', 0o600);
    assert.equal(mode('start.sh'), '600');
  });

  it('a folder: itself, nothing in it', async () => {
    await change('ordner', 0o750);
    assert.deepEqual([mode('ordner'), mode('ordner/innen')], ['750', '644']);
  });

  it('a link is not followed, also not one that was put there in between', async () => {
    fs.symlinkSync('start.sh', p('l'));
    assert.equal((await look('l', 409)).error, 'is_link');
    assert.equal((await act({ op: 'chmod', dir: id(home), id: id('l'), mode: 0o777, seen: 0o777 }, 409)).error, 'is_link');
    const s = w.sftp;
    const { lsetstat, fsetstat, openFile } = s;
    // opened already: the one that was opened is changed, wherever it lies by then
    fs.writeFileSync(p('x'), 'x', { mode: 0o644 });
    s.fsetstat = async (h, a) => { fs.renameSync(p('x'), p('weg')); fs.symlinkSync('start.sh', p('x')); return fsetstat.call(s, h, a); };
    await change('x', 0o777);
    assert.deepEqual([mode('start.sh'), mode('weg')], ['644', '777']);
    s.fsetstat = fsetstat;
    // nobody can open it (its owner may not read it): by the path, and a link is not followed
    s.openFile = async (q, ...a) => { if (/\/(y|ordner)$/.test(String(q))) throw new SftpError('denied'); return openFile.call(s, q, ...a); };
    fs.writeFileSync(p('y'), 'y', { mode: 0o200 });
    w._me = async () => ({ uid: process.getuid(), root: false });
    await change('y', 0o600);
    assert.equal(mode('y'), '600');
    s.lsetstat = async (q, a) => { fs.rmSync(p('y')); fs.symlinkSync('start.sh', p('y')); return lsetstat.call(s, q, a); };
    await change('y', 0o777, {}, 409);
    assert.equal(mode('start.sh'), '644');
    // a server that cannot do it without following: nothing is changed
    s.lsetstat = lsetstat;
    s.extensions.delete('lsetstat@openssh.com');
    assert.equal((await change('ordner', 0o777, {}, 409)).error, 'unsupported');
    assert.equal(mode('ordner'), '755');
    execFileSync('mkfifo', [p('rohr')]);
    assert.equal((await look('rohr', 409)).error, 'not_file');
  });

  it('changed since it was shown: not over it', async () => {
    fs.chmodSync(p('start.sh'), 0o600);
    assert.equal((await change('start.sh', 0o755, { seen: 0o644 }, 409)).error, 'changed');
    assert.equal(mode('start.sh'), '600');
  });

  it('setuid and setgid only when agreed to; there already they stay without asking', async () => {
    for (const m of [0o4755, 0o2755, 0o6755]) assert.equal((await change('start.sh', m, {}, 409)).error, 'special');
    assert.equal((await change('ordner', 0o2755, {}, 409)).error, 'special');
    assert.deepEqual([mode('start.sh'), lines()], ['644', []]);
    await change('start.sh', 0o4755, { special: true });
    assert.equal(mode('start.sh'), '4755');
    await change('start.sh', 0o4750);
    await change('start.sh', 0o750);
    assert.equal(mode('start.sh'), '750');
    await change('ordner', 0o1777); // others may write, but only take away their own
    assert.equal(mode('ordner'), '1777');
  });

  it('what would lock everybody out of the device is asked', async () => {
    fs.mkdirSync(p('.ssh'), { mode: 0o700 });
    fs.writeFileSync(p('.ssh/authorized_keys'), 'k', { mode: 0o600 });
    const keys = (m, o, status) => act({ op: 'chmod', dir: id(p('.ssh')), id: id('authorized_keys'), mode: m, seen: 0o600, ...o }, status);
    assert.equal((await change('.ssh', 0o770, {}, 409)).error, 'system', 'its name as well');
    assert.equal((await change('.ssh', 0o770, { confirm: '.ssh' }, 409)).error, 'login');
    assert.equal((await keys(0o666, {}, 409)).error, 'login');
    assert.equal((await keys(0o200, {}, 409)).error, 'login');
    assert.equal((await act({ op: 'chmod', dir: id(path.dirname(home)), id: id(path.basename(home)), mode: 0o777, seen: 0o700 }, 409)).error, 'login');
    assert.deepEqual([mode('.ssh'), mode('.ssh/authorized_keys'), mode()], ['700', '600', '700']);
    await keys(0o644);
    await keys(0o664, { seen: 0o644, login: true });
    assert.equal(mode('.ssh/authorized_keys'), '664');
    // as root: the home of the account that signs in counts as well
    const { change: direct } = require('../src/services/remote/files/rights');
    await assert.rejects(direct(w.sftp, Buffer.from(p('.ssh')), { mode: 0o777, seen: 0o700, uid: 0, root: true, homes: [Buffer.from('/root'), Buffer.from(home)], agreed: { system: true } }), (e) => e.code === 'login');
    const h = Buffer.from('/home/kim');
    assert.deepEqual(['/home/kim', '/home/kim/.ssh', '/home/kim/.ssh/authorized_keys', '/home/kim/x', '/home'].map((q) => locksOut(Buffer.from(q), 0o777, h)), [true, true, true, false, false]);
    assert.deepEqual([0o755, 0o700, 0o600, 0o300].map((m) => locksOut(h, m, h)), [false, false, true, true]);
  });

  it('what belongs to somebody else only as administrator; a folder of the system with its name', async () => {
    const s = w.sftp;
    const { lstat } = s;
    w.trash.root = false;
    s.lstat = async (q) => { const a = await lstat.call(s, q); return String(q) === p('start.sh') ? { ...a, uid: a.uid + 1 } : a; };
    assert.equal((await look('start.sh')).mine, false);
    assert.equal((await change('start.sh', 0o755, {}, 403)).error, 'denied');
    w.trash.root = true;
    assert.equal((await look('start.sh')).mine, true);
    s.lstat = lstat;
    w.system = [home + '/ordner'].map((x) => Buffer.from(x));
    assert.equal((await change('ordner', 0o700, {}, 409)).error, 'system');
    assert.equal((await change('ordner', 0o700, { confirm: 'falsch' }, 409)).error, 'system');
    assert.equal(mode('ordner'), '755');
    await change('ordner', 0o700, { confirm: 'ordner' });
    assert.equal(mode('ordner'), '700');
    assert.equal((await act({ op: 'rights', dir: id('/'), id: id('etc') })).type, 'dir', 'to look at, like any other');
  });

  it('the file or its folder is exchanged at any request: only what was shown is changed', async () => {
    const { change: set } = require('../src/services/remote/files/rights');
    // twin: the same in everything that can be seen
    for (const [what, twin] of ['d', 'd/x', 'd/o'].flatMap((x) => [[x, false], [x, true]])) {
      for (const back of [0, 1, 2, 3]) {
        let k = 1;
        for (; k < 100; k++) {
          for (const f of ['d', 'e', 'zu']) fs.rmSync(p(f), { recursive: true, force: true });
          for (const d of ['d', 'd/o', 'zu', 'zu/o']) fs.mkdirSync(p(d));
          for (const [f, m] of [['d/x', 0o640], ['zu/x', twin ? 0o640 : 0o600]]) { fs.writeFileSync(p(f), 'gleich'); fs.chmodSync(p(f), m); fs.utimesSync(p(f), 1e9, 1e9); }
          if (!twin) fs.chmodSync(p('zu/o'), 0o700); else for (const d of ['d/o', 'zu/o']) fs.utimesSync(p(d), 1e9, 1e9);
          const s = await w._sftp();
          const { _ask } = s;
          const to = what === 'd' ? 'zu' : what.replace('d', 'zu');
          let n = 0;
          let last = Promise.resolve();
          s._ask = (...a) => { const r = last.then(() => { if (a[0] !== 5) { n++; if (n === k) { fs.renameSync(p(what), p('e')); fs.symlinkSync(p(to), p(what)); } if (back && n === k + back && fs.existsSync(p('e'))) { fs.rmSync(p(what)); fs.renameSync(p('e'), p(what)); } } return _ask.apply(s, a); }); last = r.catch(() => {}); return r; };
          const name = what === 'd/o' ? 'o' : 'x';
          let code = 'ok';
          // as root: nothing else stands in the way
          try { await set(s, Buffer.from(p('d', name)), { mode: 0o777, seen: name === 'o' ? 0o755 : 0o640, uid: 0, root: true, homes: [] }); } catch (e) { if (!(e instanceof SftpError)) throw e; code = e.code; }
          s._ask = _ask;
          assert.deepEqual([mode('zu/x'), mode('zu/o')], twin ? ['640', '755'] : ['600', '700'], `${what}, request ${k}, back after ${back}: ${code}`);
          if (n < k) { assert.equal(code, 'ok'); break; }
        }
        assert.ok(k > 8 && k < 100);
      }
    }
  });

  it('a file its owner may not read, by the path: exchanged at any request nothing else is changed, or the log says so', async () => {
    const s = await w._sftp();
    const { openFile } = s;
    w._me = async () => ({ uid: process.getuid(), root: false });
    for (const back of [0, 1, 2, 3]) {
      let k = 1;
      for (; k < 100; k++) {
        for (const f of ['d', 'e', 'zu']) fs.rmSync(p(f), { recursive: true, force: true });
        for (const d of ['d', 'zu']) { fs.mkdirSync(p(d)); fs.writeFileSync(p(d, 'x'), d); fs.chmodSync(p(d, 'x'), 0o200); }
        s.openFile = async (q, ...a) => { if (String(q) === p('d/x')) throw new SftpError('denied'); return openFile.call(s, q, ...a); };
        log.length = 0;
        const { _ask } = s;
        let n = 0;
        let last = Promise.resolve();
        s._ask = (...a) => { const r = last.then(() => { if (a[0] !== 5) { n++; if (n === k) { fs.renameSync(p('d'), p('e')); fs.symlinkSync(p('zu'), p('d')); } if (back && n === k + back && fs.existsSync(p('e'))) { fs.rmSync(p('d')); fs.renameSync(p('e'), p('d')); } } return _ask.apply(s, a); }); last = r.catch(() => {}); return r; };
        let code = 'ok';
        try { await w.chmod(id(p('d')), id('x'), 0o600, 0o200); } catch (e) { if (!(e instanceof SftpError)) throw e; code = e.code; }
        s._ask = _ask;
        const what = `request ${k}, back after ${back}: ${code} ${JSON.stringify(log)}`;
        if (mode('zu/x') !== '200') assert.ok(log.some(([a, d]) => a === 'chmod' && d.astray), what);
        if (n < k) { assert.deepEqual([code, mode('d/x')], ['ok', '600'], what); break; }
      }
      assert.ok(k > 5 && k < 100);
    }
    s.openFile = openFile;
  });

  it('a drive that knows no rights is said to be one', async () => {
    const s = w.sftp;
    s.fsetstat = async () => {};
    assert.equal((await change('start.sh', 0o755, {}, 409)).error, 'no_rights');
    s.fsetstat = async () => { fs.chmodSync(p('start.sh'), 0o700); };
    assert.equal((await change('start.sh', 0o755, {}, 409)).error, 'partly');
    assert.deepEqual(lines().map((d) => d.code), ['partly'], 'something was changed: it is in the log');
  });

  it('only looking: shown, not changed; what the page sends is checked', async () => {
    for (const bad of [{ mode: 0o10000 }, { mode: -1 }, { mode: '755' }, { mode: 1.5 }, { mode: null }, { seen: null }, { seen: undefined }]) await change('start.sh', 0o755, bad, 400);
    await again({ write: false });
    assert.equal((await look('start.sh')).mine, false);
    assert.equal((await change('start.sh', 0o755, {}, 403)).error, 'read_only');
    assert.equal(mode('start.sh'), '644');
  });
});
