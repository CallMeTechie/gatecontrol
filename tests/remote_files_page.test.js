'use strict';

// The file area behind the page (services/remote/files/workspace.js, routes/remoteFiles.js, docs/feature-ssh-files.md):
// requests through Express, an ssh2 connection and the real sftp-server, in a folder of the test. What could harm the
// computer itself is asked of a device that exists only in memory (helpers/fakeDevice.js).

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const supertest = require('supertest');
const real = require('./helpers/sftpServer');
const bridge = require('./helpers/sshBridge');
const { Trash } = require('../src/services/remote/files/trash');
const { Sftp } = require('../src/services/remote/files/sftp');
const { fakeDevice } = require('./helpers/fakeDevice');
const { Workspace, show, numbered, limits, PART_BYTES, _running } = require('../src/services/remote/files/workspace');
const { tmuxCwd } = require('../src/services/remote/files/cwd');
const { handlers } = require('../src/routes/remoteFiles');

const id = (s) => Buffer.from(s).toString('base64url');

describe('names to show', () => {
  it('nothing that breaks a line or turns the writing', () => {
    assert.equal(show(Buffer.from('a\nb\u202egpj.exe\u200b')), 'a\ufffdb\ufffdgpj.exe\ufffd');
    for (const s of ['Müller 😀 <b>', 'عربي', '👩‍💻 ❤️ 👨‍👩‍👧 👍🏽 🏳️‍🌈 1️⃣', 'a\u00a0b', '日本語']) assert.equal(show(Buffer.from(s)), s);
    for (const c of ['\u00ad', '\u2060', '\u200c', '\u200d', '\u3164', '\u{e0041}', '\u034f', '\u180e', '\ufff9', '\u061c', '\u2028', '\ufeff', '\ufe0f', '\u0085']) assert.equal(show(Buffer.from(`a${c}b`)), 'a\ufffdb', c.codePointAt(0).toString(16));
    // behind an emoji or a digit they are as invisible as elsewhere
    assert.equal(show(Buffer.from('😀\u200d.txt')), '😀\ufffd.txt');
    assert.equal(show(Buffer.from('datei1\ufe0f.txt')), 'datei1\ufffd.txt');
  });
  it('a second one beside it', () => {
    assert.equal(numbered('bild.jpg', 2), 'bild (2).jpg');
    assert.equal(numbered('.profile', 3), '.profile (3)');
    assert.ok(Buffer.byteLength(numbered('ü'.repeat(125) + '.txt', 2)) <= 255);
  });
});

describe('system folders (on a device that is not real)', () => {
  it('go only alone and with their name typed', async () => {
    const w = new Workspace({ person: 1, write: true, audit: () => {}, connect: async () => { throw new Error('no connection'); } });
    w.sftp = fakeDevice();
    w.trash = new Trash(w.sftp, { home: '/root', root: true });
    const failed = async (ids, o) => (await w.remove(id('/'), ids.map(id), o)).failed.map((f) => f.code);
    assert.deepEqual(await failed(['etc']), ['system']);
    assert.deepEqual(await failed(['etc'], { confirm: 'ETC', forever: true }), ['system']);
    assert.deepEqual(await failed(['etc', 'usr'], { confirm: 'etc' }), ['system', 'system']);
    for (const c of [undefined, 'ETC']) await assert.rejects(w.rename(id('/'), id('etc'), 'x', c), (e) => e.code === 'system');
    assert.deepEqual(w.sftp.changes, []);
    // agreed to: it goes on, as far as a device goes on which every place is taken
    assert.deepEqual(await failed(['etc'], { confirm: 'etc' }), ['no_trash']);
    await assert.rejects(w.rename(id('/'), id('etc'), 'x', 'etc'), (e) => e.code === 'exists');
  });
});

describe('the file area behind the page', { skip: real.skip }, () => {
  let home, device, w, log, app, conns;
  const p = (...a) => path.join(home, ...a);
  const act = async (body, status = 200) => (await supertest(app).post('/x/do').send(body).expect(status)).body;
  const file = async (name) => '/x/download/' + (await act({ op: 'download', dir: id(home), id: id(name) })).download;
  const area = (o = {}) => new Workspace({ person: 1, account: 'demo', write: true, connect: async () => { conns++; return device.connect(); }, audit: (a, d) => log.push([a, d]), ...o });
  const put = (u, at, d) => supertest(app).put(`/x/upload/${u.upload}?at=${at}`).set('Content-Type', 'application/octet-stream').send(d);
  before(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-area-')));
    device = await bridge.start({ cwd: home });
    const h = handlers({ workspaceOf: (req) => (req.headers['x-none'] ? null : w), personOf: (req) => Number(req.headers['x-person'] || 1), csrf: (req, res, next) => { if (req.headers['x-foreign']) res.status(403).json({ ok: false, error: 'csrf' }); else next(); } });
    app = express();
    app.use(express.json());
    app.post('/x/do', h.act);
    app.put('/x/upload/:id', h.part);
    app.get('/x/download/:key', h.download);
  });
  beforeEach(async () => {
    // what it still says and what the device still does belongs to the test before
    if (w) { w.close(); await w.ending; await device.idle(); }
    for (const f of fs.readdirSync(home)) fs.rmSync(p(f), { recursive: true, force: true });
    log = [];
    conns = 0;
    w = area();
  });
  after(() => { w.close(); device.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  it('only the operations there are', async () => {
    for (const op of [undefined, null, 5, {}, ['list'], 'constructor', '__proto__', 'get', 'LIST']) assert.equal((await act({ op }, 400)).error, 'invalid', String(op));
  });
  it('start, list, new folder, rename — each in the log', async () => {
    const s = await act({ op: 'start' });
    assert.equal(s.dir, id(home));
    assert.equal(s.account, 'demo');
    fs.writeFileSync(p('.versteckt'), '');
    fs.writeFileSync(p('zeile\nzwei'), 'abc');
    const { id: neu } = await act({ op: 'mkdir', dir: s.dir, name: 'neu' });
    await act({ op: 'mkdir', dir: s.dir, name: 'neu' }, 409);
    await act({ op: 'rename', dir: s.dir, id: neu, name: 'besser' });
    const l = await act({ op: 'list', dir: s.dir });
    assert.deepEqual(l.entries.map((e) => [e.name, e.type, e.hidden]).sort(), [['.versteckt', 'file', true], ['besser', 'dir', false], ['zeile\ufffdzwei', 'file', false]]);
    assert.equal(l.crumbs[0].name, '/');
    assert.equal(l.crumbs.at(-1).dir, s.dir);
    assert.ok(l.free > 0);
    assert.deepEqual(log, [['mkdir', { path: p('neu') }], ['rename', { path: p('neu'), to: p('besser') }]]);
    assert.equal(conns, 1);
  });

  it('into the bin, back, and for good', async () => {
    for (const n of ['a', 'b']) fs.writeFileSync(p(n), n);
    assert.equal((await act({ op: 'has_bin', dir: id(home) })).bin, true);
    const r = await act({ op: 'remove', dir: id(home), ids: [id('a'), id('b'), id('weg')] });
    assert.deepEqual(r.done, [id('a'), id('b')]);
    assert.deepEqual(r.failed, [{ id: id('weg'), code: 'not_found' }]);
    const b = await act({ op: 'bin', dir: id(home) });
    assert.deepEqual(b.items.map((i) => [i.name, i.from]).sort(), [['a', home], ['b', home]]);
    await act({ op: 'bin_do', dir: id(home), what: 'restore', ids: [b.items.find((i) => i.name === 'a').id] });
    assert.equal(fs.readFileSync(p('a'), 'utf8'), 'a');
    assert.equal((await act({ op: 'bin_do', dir: id(home), what: 'empty' })).count, 1);
    await act({ op: 'remove', dir: id(home), ids: [id('a')], forever: true });
    assert.equal((await act({ op: 'bin', dir: id(home) })).items.length, 0);
    assert.deepEqual(log.map((x) => x[0]), ['trash', 'trash', 'restore', 'trash_empty', 'delete']);
    assert.deepEqual(log[0][1], { path: p('a'), size: 1 });
  });

  it('uploads in parts, asks when the name is taken', async () => {
    const data = crypto.randomBytes(PART_BYTES + 1000);
    const u = await act({ op: 'upload', dir: id(home), name: 'gross.bin', size: data.length });
    assert.equal((await put(u, 0, data.subarray(0, u.part)).expect(200)).body.at, u.part);
    assert.equal((await put(u, 0, data.subarray(0, 10)).expect(409)).body.at, u.part);
    await act({ op: 'upload_finish', upload: u.upload }, 409);
    await put(u, u.part, data.subarray(u.part)).expect(200);
    await act({ op: 'upload_finish', upload: u.upload });
    assert.ok(fs.readFileSync(p('gross.bin')).equals(data));
    assert.deepEqual(log, [['upload', { path: p('gross.bin'), size: data.length }]]);
    assert.equal((await act({ op: 'upload', dir: id(home), name: 'gross.bin', size: 0 }, 409)).error, 'exists');
    const both = await act({ op: 'upload', dir: id(home), name: 'gross.bin', size: 0, taken: 'both' });
    assert.equal(both.name, 'gross (2).bin');
    await act({ op: 'upload_finish', upload: both.upload });
    const rep = await act({ op: 'upload', dir: id(home), name: 'gross.bin', size: 0, taken: 'replace' });
    await act({ op: 'upload_finish', upload: rep.upload });
    assert.equal(fs.statSync(p('gross.bin')).size, 0);
    assert.equal((await act({ op: 'bin', dir: id(home) })).items.length, 1);
    const c = await act({ op: 'upload', dir: id(home), name: 'c', size: 5 });
    await act({ op: 'upload_cancel', upload: c.upload });
    assert.deepEqual(fs.readdirSync(home).filter((f) => f.startsWith('.gc-')), []);
    assert.equal(_running.size, 0);
  });

  it('a part larger than allowed is refused', async () => {
    const u = await act({ op: 'upload', dir: id(home), name: 'x', size: PART_BYTES * 2 });
    assert.equal((await put(u, 0, Buffer.alloc(PART_BYTES + 1))).status, 413);
  });

  it('goes on after the connection was lost', async () => {
    const u = await act({ op: 'upload', dir: id(home), name: 'x', size: 6 });
    await put(u, 0, Buffer.from('abc')).expect(200);
    const gone = new Promise((r) => { w.sftp.onClosed(r); });
    w.client.end();
    await gone;
    await put(u, 3, Buffer.from('def')).expect(200);
    await act({ op: 'upload_finish', upload: u.upload });
    assert.equal(fs.readFileSync(p('x'), 'utf8'), 'abcdef');
    assert.equal(conns, 2);
  });

  describe('cancelling an upload', () => {
    const { SftpError } = require('../src/services/remote/files/sftp');
    // signed in as root they lie in the closed bin, else beside their place
    const left = () => fs.readdirSync(home, { recursive: true }).map(String).filter((f) => f.endsWith('.part'));
    /** A part whose browser stands still in the middle → { status: Promise } */
    async function standing(u, bytes) {
      const srv = http.createServer(app).listen(0, '127.0.0.1');
      await new Promise((r) => { srv.once('listening', r); });
      const status = new Promise((resolve) => {
        const q = http.request({ port: srv.address().port, host: '127.0.0.1', method: 'PUT', path: `/x/upload/${u.upload}?at=0`, headers: { 'Content-Length': 1000 } }, (res) => { res.resume(); resolve(res.statusCode); });
        q.on('error', () => resolve('error'));
        q.write(bytes);
      });
      for (let i = 0; i < 300 && !(w.uploads.get(u.upload).busy && fs.statSync(p(left()[0])).size); i++) await new Promise((r) => { setTimeout(r, 10); });
      return { status, stop: () => { srv.closeAllConnections(); srv.close(); } };
    }
    it('while a part is on its way: it ends, then the file goes, nothing is written any more', async () => {
      const u = await act({ op: 'upload', dir: id(home), name: 'x', size: 1000 });
      const part = await standing(u, 'abc');
      assert.equal(left().length, 1);
      const seen = [];
      const { sftp } = w;
      for (const k of ['write', 'closeHandle', 'unlink']) { const f = sftp[k]; sftp[k] = (...a) => { seen.push(k); return f.apply(sftp, a); }; }
      await act({ op: 'upload_cancel', upload: u.upload });
      assert.deepEqual(left(), [], 'gone when the answer comes');
      assert.equal(await part.status, 404, 'the part ends by itself, without its browser');
      assert.equal(_running.size, 0);
      assert.deepEqual(seen, ['closeHandle', 'unlink']);
      part.stop();
    });
    it('a write that is still under way is waited for', async () => {
      const u = await act({ op: 'upload', dir: id(home), name: 'x', size: 3 });
      const { sftp } = w;
      const { write, closeHandle } = sftp;
      let go;
      let began;
      const at = new Promise((r) => { began = r; });
      const order = [];
      sftp.write = async (...a) => { began(); await new Promise((r) => { go = r; }); await write.apply(sftp, a); order.push('written'); };
      sftp.closeHandle = (h) => { order.push('closed'); return closeHandle.call(sftp, h); };
      const sending = put(u, 0, Buffer.from('abc')).then((r) => r.status);
      await at;
      const cancelled = act({ op: 'upload_cancel', upload: u.upload });
      await new Promise((r) => { setTimeout(r, 50); });
      go();
      await cancelled;
      await sending;
      assert.deepEqual(order, ['written', 'closed']);
      assert.deepEqual(left(), []);
      assert.ok(!fs.existsSync(p('x')));
    });
    it('after the connection was lost: removed over the new one', async () => {
      const u = await act({ op: 'upload', dir: id(home), name: 'x', size: 6 });
      await put(u, 0, Buffer.from('abc')).expect(200);
      const gone = new Promise((r) => { w.sftp.onClosed(r); });
      w.client.end();
      await gone;
      await act({ op: 'upload_cancel', upload: u.upload });
      assert.deepEqual(left(), []);
    });
    it('it could not be removed at once: gone when the area ends, not after a day', async () => {
      const u = await act({ op: 'upload', dir: id(home), name: 'x', size: 6 });
      const { unlink } = w.sftp;
      w.sftp.unlink = () => Promise.reject(new SftpError('failure'));
      await supertest(app).post('/x/do').send({ op: 'upload_cancel', upload: u.upload });
      assert.equal(left().length, 1);
      w.sftp.unlink = unlink;
      w.close('normal');
      await w.ending;
      assert.deepEqual(left(), []);
    });
    it('the page was closed before the cancelling arrived: nobody goes on with it, its part goes as well', async () => {
      for (const [reason, stays] of [['normal', 0], ['logout', 1]]) {
        w = area();
        const u = await act({ op: 'upload', dir: id(home), name: 'x', size: 6 });
        await put(u, 0, Buffer.from('abc')).expect(200);
        const { sftp } = w;
        w.close(reason);
        if (stays) assert.ok(sftp.closed, 'withdrawn: at once, the part goes after a day');
        await w.ending;
        assert.equal(left().length, stays, reason);
      }
    });
    it('the access ends while it is being removed: it still goes', async () => {
      const u = await act({ op: 'upload', dir: id(home), name: 'x', size: 6 });
      const { unlink } = w.sftp;
      let go;
      let began;
      const at = new Promise((r) => { began = r; });
      w.sftp.unlink = async (...a) => { began(); await new Promise((r) => { go = r; }); return unlink.apply(w.sftp, a); };
      const done = supertest(app).post('/x/do').send({ op: 'upload_cancel', upload: u.upload }).then((r) => r.status);
      await at;
      w.close('logout');
      go();
      await done;
      await w.ending;
      assert.deepEqual(left(), []);
    });
    it('that it could not be removed is said', async () => {
      const u = await act({ op: 'upload', dir: id(home), name: 'x', size: 6 });
      const { unlink } = w.sftp;
      w.sftp.unlink = () => Promise.reject(new SftpError('denied'));
      assert.equal((await act({ op: 'upload_cancel', upload: u.upload }, 403)).error, 'denied');
      w.sftp.unlink = unlink;
      await act({ op: 'upload_cancel', upload: u.upload }); // and it can be tried again
      assert.deepEqual(left(), []);
    });
    it('one that is being finished is finished', async () => {
      const u = await act({ op: 'upload', dir: id(home), name: 'x', size: 1 });
      await put(u, 0, Buffer.from('a')).expect(200);
      const { rename } = w.sftp;
      let go;
      let began;
      const at = new Promise((r) => { began = r; });
      w.sftp.extensions.delete('hardlink@openssh.com'); // a device without it: there is a gap
      w.sftp.rename = async (...a) => { began(); await new Promise((r) => { go = r; }); return rename.apply(w.sftp, a); };
      const done = act({ op: 'upload_finish', upload: u.upload });
      await at;
      assert.equal((await act({ op: 'upload_cancel', upload: u.upload }, 429)).error, 'busy');
      go();
      await done;
      assert.equal(fs.readFileSync(p('x'), 'utf8'), 'a');
    });
  });

  describe('a file is being replaced when something ends', () => {
    const { SftpError } = require('../src/services/remote/files/sftp');
    const soon = async (f) => { for (let i = 0; i < 300; i++) { if (await f()) return true; await new Promise((r) => { setTimeout(r, 10); }); } return false; };
    const lines = (a) => log.filter(([x]) => x === a).map(([, d]) => d);
    /** Upload of „z.conf“ in place of the old one, whole; its finish stands still between „into the bin“ and the new name. */
    async function between() {
      fs.writeFileSync(p('z.conf'), 'alt');
      const u = await act({ op: 'upload', dir: id(home), name: 'z.conf', size: 3, taken: 'replace' });
      await put(u, 0, Buffer.from('neu')).expect(200);
      const s = w.sftp;
      const { rename } = s;
      let go;
      let began;
      const at = new Promise((r) => { began = r; });
      s.extensions.delete('hardlink@openssh.com'); // a device without it: there is a gap
      s.rename = async (from, to) => { if (String(from).endsWith('.part')) { began(); await new Promise((r) => { go = r; }); } return rename.call(s, from, to); };
      const done = supertest(app).post('/x/do').send({ op: 'upload_finish', upload: u.upload }).then((r) => r.body);
      await at;
      assert.ok(!fs.existsSync(p('z.conf')), 'the gap');
      return { u, done, go: () => go(), s };
    }

    it('the access ends: the new file still gets its name, nothing else is begun, then the connection goes', async () => {
      const b = await between();
      w.close('user_disabled');
      assert.equal((await act({ op: 'list', dir: id(home) }, 410)).error, 'ended');
      await new Promise((r) => { setTimeout(r, 50); });
      assert.equal(b.s.closed, null, 'waited for');
      b.go();
      await b.done;
      assert.equal(fs.readFileSync(p('z.conf'), 'utf8'), 'neu');
      assert.ok(await soon(() => b.s.closed), 'closed at once afterwards');
      assert.deepEqual(lines('upload').map((d) => [d.code, d.unclear]), [[undefined, undefined]]);
    });
    it('it hangs: closed after the time it has, and the log says where the old one lies', async () => {
      const before = limits.grace;
      limits.grace = 200;
      try {
        const b = await between();
        const began = Date.now();
        w.close('logout');
        assert.ok(await soon(() => b.s.closed));
        assert.ok(Date.now() - began >= 190 && Date.now() - began < 1500, String(Date.now() - began));
        b.go();
        await b.done;
        const [d, ...more] = lines('replace_broken');
        assert.equal(d.path, p('z.conf'));
        assert.equal(fs.readFileSync(d.in_bin, 'utf8'), 'alt', 'there it is');
        assert.equal(more.length, 0);
      } finally { limits.grace = before; }
    });
    it('what has not begun to replace does not begin any more', async () => {
      fs.writeFileSync(p('z.conf'), 'alt');
      const u = await act({ op: 'upload', dir: id(home), name: 'z.conf', size: 3, taken: 'replace' });
      await put(u, 0, Buffer.from('neu')).expect(200);
      const s = w.sftp;
      const { fsetstat } = s;
      let go;
      let began;
      const at = new Promise((r) => { began = r; });
      s.fsetstat = async (...a) => { began(); await new Promise((r) => { go = r; }); return fsetstat.apply(s, a); };
      const done = supertest(app).post('/x/do').send({ op: 'upload_finish', upload: u.upload }).then((r) => r.body);
      await at;
      s.fsetstat = fsetstat;
      w.close('logout');
      go();
      assert.equal((await done).error, 'ended');
      assert.equal(fs.readFileSync(p('z.conf'), 'utf8'), 'alt');
    });
    /** The connection breaks in the gap */
    async function broken() {
      const b = await between();
      const gone = new Promise((r) => { w.sftp.onClosed(r); });
      w.client.end();
      await gone;
      b.go();
      assert.equal((await b.done).ok, false);
      assert.ok(!fs.existsSync(p('z.conf')));
      return b;
    }
    it('the connection broke in the gap: gone on with, the new one is there', async () => {
      const b = await broken();
      await act({ op: 'upload_finish', upload: b.u.upload });
      assert.equal(fs.readFileSync(p('z.conf'), 'utf8'), 'neu');
    });
    it('… given up: the old one comes back over the new connection', async () => {
      const b = await broken();
      await act({ op: 'upload_cancel', upload: b.u.upload });
      assert.equal(fs.readFileSync(p('z.conf'), 'utf8'), 'alt');
      assert.deepEqual(lines('restore'), [{ path: p('z.conf') }]);
      assert.ok(!fs.readdirSync(home).some((f) => f.endsWith('.part')));
    });
    it('… nobody does anything: GateControl connects again by itself, the old one is back and the upload can go on', async () => {
      const b = await broken();
      assert.ok(await soon(() => fs.existsSync(p('z.conf'))));
      assert.ok(await soon(() => lines('restore').length === 1));
      assert.equal(fs.readFileSync(p('z.conf'), 'utf8'), 'alt');
      await act({ op: 'upload_finish', upload: b.u.upload });
      assert.notEqual(fs.readFileSync(p('z.conf'), 'utf8'), 'alt');
    });
    it('… the device is away for a while: tried again, and not any more once the access ended', async () => {
      const { mend } = limits;
      const { connect } = w;
      let tries = 0;
      try {
        limits.mend = [150, 5, 5, 5, 5];
        await broken();
        w.connect = async () => { if (++tries < 3) throw new SftpError('unreachable'); return connect(); };
        assert.ok(await soon(() => fs.existsSync(p('z.conf'))));
        assert.equal(tries, 3);
        // the access was taken away: asked once, not again
        fs.rmSync(p('z.conf'));
        await broken();
        let asked = 0;
        w.connect = async () => { asked++; throw new SftpError('ended'); };
        await new Promise((r) => { setTimeout(r, 300); });
        assert.equal(asked, 1);
        w.close('logout');
        await w.ending;
        w = area();
        w.connect = async () => { tries++; return connect(); };
        tries = 2;
        fs.rmSync(p('z.conf'), { force: true });
        await broken();
        w.close('logout');
        await new Promise((r) => { setTimeout(r, 200); });
        assert.equal(tries, 3);
      } finally { limits.mend = mend; }
    });
    it('the page is closed while an upload is just being begun: its part goes as well', async () => {
      const s = await w._sftp();
      const { openFile } = s;
      s.openFile = async (...a) => { const h = openFile.apply(s, a); if (a[1] === 'create') w.close('normal'); return h; };
      await supertest(app).post('/x/do').send({ op: 'upload', dir: id(home), name: 'n', size: 1 });
      await w.ending;
      assert.ok(!fs.readdirSync(home).some((f) => f.endsWith('.part')));
    });
    it('… left for half an hour: the same, when somebody looks into a folder', async () => {
      const b = await broken();
      w.uploads.get(b.u.upload).used -= 31 * 60000;
      await act({ op: 'list', dir: id(home) });
      assert.ok(await soon(() => fs.existsSync(p('z.conf'))));
      assert.equal(fs.readFileSync(p('z.conf'), 'utf8'), 'alt');
    });
    // the last steps on the way back: the name is looked at, the file moves, it is looked at, its info file goes
    for (const end of ['the access ends', 'the connection breaks']) {
      for (const [step, how] of [['free', 'after'], ['rename', 'before'], ['rename', 'after'], ['look', 'after'], ['info', 'before'], ['info', 'after']]) {
        it(`… it is on its way back and ${end}, ${how} „${step}“: the file is there or in the bin, and the log says nothing false`, async () => {
          await broken();
          const area1 = w;
          const mine = log;
          const proto = Sftp.prototype; // the new connection brings it back before anybody has it in hand
          const real = {};
          let there;
          const reached = new Promise((r) => { there = r; });
          const stop = (s) => { Object.assign(proto, real); there(); if (end === 'the access ends') area1.close('logout'); else s.close('closed'); };
          let looked = 0;
          let moved = false;
          for (const k of ['lstat', 'rename', 'unlink']) {
            real[k] = proto[k];
            proto[k] = async function (...a) {
              const at = String(a[0]);
              let now = null;
              if (k === 'lstat' && at === p('z.conf')) { looked++; now = moved ? 'look' : looked === 2 ? 'free' : null; }
              if (k === 'rename' && at.includes('/Trash/files/')) { now = 'rename'; moved = true; } // the look after it is asked for at once
              if (k === 'unlink' && at.endsWith('.trashinfo')) now = 'info';
              if (now === step && how === 'before') stop(this);
              try { return await real[k].apply(this, a); } finally { if (now === step && how === 'after') stop(this); }
            };
          }
          supertest(app).post('/x/do').send({ op: 'list', dir: id(home) }).then(() => {}, () => {});
          await reached;
          if (end === 'the connection breaks') {
            // the next connection goes on with it, when it is not back yet
            await act({ op: 'list', dir: id(home) });
            assert.ok(await soon(() => fs.existsSync(p('z.conf'))));
            await new Promise((r) => { setTimeout(r, 30); });
          }
          w.close('logout');
          await w.ending;
          const said = mine.filter(([a]) => a === 'replace_broken').map(([, d]) => d);
          for (const d of said) assert.ok(d.unclear || fs.existsSync(d.in_bin), JSON.stringify(d));
          assert.equal(fs.readFileSync(p('z.conf'), 'utf8'), 'alt', 'back in every case');
          assert.equal(said.length, 0);
        });
      }
    }
    it('… somebody else made a new one meanwhile: it stays, the log says where the old one lies', async () => {
      const b = await broken();
      fs.writeFileSync(p('z.conf'), 'anders');
      await act({ op: 'upload_cancel', upload: b.u.upload });
      assert.equal(fs.readFileSync(p('z.conf'), 'utf8'), 'anders');
      assert.equal(lines('restore').length, 0);
      const [d, ...more] = lines('replace_broken');
      assert.equal(fs.readFileSync(d.in_bin, 'utf8'), 'alt');
      assert.equal(more.length, 0);
    });
    it('… given up three times at once: back once, said once', async () => {
      const b = await broken();
      await Promise.all([1, 2, 3].map(() => supertest(app).post('/x/do').send({ op: 'upload_cancel', upload: b.u.upload })));
      assert.equal(fs.readFileSync(p('z.conf'), 'utf8'), 'alt');
      assert.deepEqual([lines('restore').length, lines('replace_broken').length], [1, 0]);
    });
    it('… the old one is not in the bin any more: nothing is claimed', async () => {
      const b = await broken();
      for (const f of ['files', 'info']) for (const x of fs.readdirSync(p('.local/share/Trash', f))) fs.rmSync(p('.local/share/Trash', f, x)); // by somebody at the device
      await act({ op: 'upload_cancel', upload: b.u.upload });
      assert.deepEqual([lines('restore').length, lines('replace_broken').length], [0, 0]);
    });
    it('… only the answer to the last step was lost: the new one is there, nothing is claimed', async () => {
      fs.writeFileSync(p('z.conf'), 'alt');
      const u = await act({ op: 'upload', dir: id(home), name: 'z.conf', size: 3, taken: 'replace' });
      await put(u, 0, Buffer.from('neu')).expect(200);
      const s = w.sftp;
      const { rename } = s;
      s.extensions.delete('hardlink@openssh.com'); // a device without it: there is a gap
      s.rename = async (from, to) => { await rename.call(s, from, to); if (String(from).endsWith('.part')) s.close('closed'); };
      assert.equal((await supertest(app).post('/x/do').send({ op: 'upload_finish', upload: u.upload })).body.ok, false);
      await act({ op: 'upload_cancel', upload: u.upload });
      assert.equal(fs.readFileSync(p('z.conf'), 'utf8'), 'neu');
      assert.deepEqual([lines('restore').length, lines('replace_broken').length], [0, 0]);
    });
    for (const [what, then] of [
      ['deleted', () => act({ op: 'remove', dir: id(home), ids: [id('z.conf')] })],
      ['deleted for good', () => act({ op: 'remove', dir: id(home), ids: [id('z.conf')], forever: true })],
      ['renamed', () => act({ op: 'rename', dir: id(home), id: id('z.conf'), name: 'y.conf' })],
    ]) {
      it(`… the person made it anew and ${what} it: what was deleted on purpose does not come back`, async () => {
        const b = await broken();
        // the way back takes longer than the first request waits for it
        const u = w.uploads.get(b.u.upload);
        u.leaving = true;
        await act({ op: 'list', dir: id(home) });
        u.leaving = false;
        const v = await act({ op: 'upload', dir: id(home), name: 'z.conf', size: 2 });
        if (what !== 'deleted for good') fs.writeFileSync(p('z.conf'), 'v2'); // not by an upload: that alone is enough as well
        else { await put(v, 0, Buffer.from('v2')).expect(200); await act({ op: 'upload_finish', upload: v.upload }); }
        await then();
        await act({ op: 'upload_cancel', upload: b.u.upload });
        assert.ok(!fs.existsSync(p('z.conf')));
        assert.deepEqual([lines('restore').length, lines('replace_broken').length], [0, 0]);
      });
    }
    for (const [what, begin, left] of [
      ['emptying the bin', () => act({ op: 'bin_do', dir: id(home), what: 'empty' }, 410), () => fs.readdirSync(p('.local/share/Trash/files')).filter((f) => f.startsWith('f')).length],
      ['deleting a folder for good', () => supertest(app).post('/x/do').send({ op: 'remove', dir: id(home), ids: [id('viele')], forever: true }).then((r) => r.status), () => { const t = p('.local/share/Trash/files'); const d = fs.readdirSync(t).find((f) => f.startsWith('viele')); return fs.readdirSync(d ? path.join(t, d) : p('viele')).length; }],
      ['making folders', () => act({ op: 'folders', dir: id(home), names: Array.from({ length: 20 }, () => 'n') }, 410), null],
    ]) {
      it(`the time for the file is not used by others: ${what} stops at once`, async () => {
        fs.mkdirSync(p('viele'));
        for (let i = 0; i < 200; i++) { fs.writeFileSync(p(`f${i}`), ''); fs.writeFileSync(p('viele', `g${i}`), ''); }
        if (what === 'emptying the bin') await act({ op: 'remove', dir: id(home), ids: Array.from({ length: 200 }, (_, i) => id(`f${i}`)) });
        const b = await between();
        const s = b.s;
        let changes = 0;
        let ended = false;
        let first;
        const started = new Promise((r) => { first = r; });
        for (const k of ['unlink', 'mkdir', 'rmdir']) { const f = s[k]; s[k] = async (...a) => { if (ended) changes++; else if (k !== 'mkdir' || String(a[0]).endsWith('/n')) first(); await new Promise((r) => { setTimeout(r, 5); }); return f.apply(s, a); }; }
        const other = begin();
        await started;
        ended = true;
        w.close('user_disabled');
        const now = changes;
        await new Promise((r) => { setTimeout(r, 150); });
        assert.equal(s.closed, null, 'the file still has its time');
        const after = changes - now;
        b.go();
        await b.done;
        await other;
        assert.equal(fs.readFileSync(p('z.conf'), 'utf8'), 'neu');
        assert.ok(after <= 1, `${after} changes after the end`);
        if (left) assert.ok(left() > 100, 'most of it is still there');
      });
    }
    it('… and the access ends without a connection: the log says where it lies', async () => {
      await broken();
      w.close('logout');
      const [d] = lines('replace_broken');
      assert.equal(fs.readFileSync(d.in_bin, 'utf8'), 'alt');
    });
    it('… and the access ends with one: it comes back', async () => {
      await broken();
      await act({ op: 'list', dir: id(home) });
      w.close('logout');
      assert.ok(await soon(() => fs.existsSync(p('z.conf'))));
      assert.equal(lines('replace_broken').length, 0);
    });
    it('a handle is closed once: tried again, it does not close that of another upload', async () => {
      const a = await act({ op: 'upload', dir: id(home), name: 'a', size: 6 });
      const { unlink } = w.sftp;
      w.sftp.unlink = () => Promise.reject(new SftpError('denied'));
      await act({ op: 'upload_cancel', upload: a.upload }, 403);
      w.sftp.unlink = unlink;
      const b = await act({ op: 'upload', dir: id(home), name: 'b', size: 6 }); // gets the number of a
      await act({ op: 'upload_cancel', upload: a.upload });
      const c = await act({ op: 'upload', dir: id(home), name: 'c', size: 6 });
      await put(b, 0, Buffer.from('bbbbbb')).expect(200);
      await put(c, 0, Buffer.from('cccccc')).expect(200);
      for (const u of [b, c]) await act({ op: 'upload_finish', upload: u.upload });
      assert.deepEqual([fs.readFileSync(p('b'), 'utf8'), fs.readFileSync(p('c'), 'utf8')], ['bbbbbb', 'cccccc']);
    });
    it('nor when closing the info file of the bin went wrong', async () => {
      fs.writeFileSync(p('x'), '');
      await act({ op: 'list', dir: id(home) });
      const { write, closeHandle } = w.sftp;
      let written = null;
      let closed = 0;
      w.sftp.write = (h, ...a) => { written = h; return write.call(w.sftp, h, ...a); };
      w.sftp.closeHandle = async (h) => { await closeHandle.call(w.sftp, h); if (h === written) { closed++; throw new SftpError('failure'); } };
      assert.equal((await act({ op: 'remove', dir: id(home), ids: [id('x')] })).failed.length, 1);
      assert.equal(closed, 1);
      assert.ok(fs.existsSync(p('x')));
    });
    it('a part that is too short after a break: its handle is closed, whatever the device says', async () => {
      const u = await act({ op: 'upload', dir: id(home), name: 'a', size: 6 });
      await put(u, 0, Buffer.from('abc')).expect(200);
      const gone = new Promise((r) => { w.sftp.onClosed(r); });
      w.client.end();
      await gone;
      const s = await w._sftp(); // not by a list: that looks after the bin as well, with handles of its own
      const { fstat, closeHandle } = s;
      let n = 0;
      s.fstat = () => Promise.reject(new SftpError('failure'));
      s.closeHandle = (h) => { n++; return closeHandle.call(s, h); };
      assert.notEqual((await put(u, 3, Buffer.from('def'))).status, 200);
      s.fstat = fstat;
      assert.equal(n, 1);
    });
  });

  it('the folders of an uploaded folder; a link in the way is not followed', async () => {
    const r = await act({ op: 'folders', dir: id(home), names: ['a', 'b'] });
    assert.equal(Buffer.from(r.dir, 'base64url').toString(), p('a', 'b'));
    await act({ op: 'folders', dir: id(home), names: ['a', 'c'] });
    fs.symlinkSync('a', p('l'));
    await act({ op: 'folders', dir: id(home), names: ['l', 'x'] }, 409);
    await act({ op: 'folders', dir: id(home), names: ['neu', '..'] }, 400);
    assert.deepEqual(fs.readdirSync(p('a')).sort(), ['b', 'c']);
    assert.ok(!fs.existsSync(p('neu')));
  });

  it('a download is a file, never a page', async () => {
    const name = 'bö"se\n.html';
    fs.writeFileSync(p(name), '<script>1</script>');
    const text = (res, cb) => { const b = []; res.on('data', (d) => b.push(d)); res.on('end', () => cb(null, Buffer.concat(b).toString())); };
    const r = await supertest(app).get(await file(name)).buffer(true).parse(text).expect(200);
    assert.equal(r.body, '<script>1</script>');
    assert.equal(r.headers['content-type'], 'application/octet-stream');
    assert.equal(r.headers['content-length'], '18');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.match(r.headers['content-security-policy'], /^sandbox/);
    assert.equal(r.headers['content-disposition'], 'attachment; filename="b__se_.html"; filename*=UTF-8\'\'b%C3%B6%22se%EF%BF%BD.html');
    for (let i = 0; i < 50 && !log.length; i++) await new Promise((x) => { setTimeout(x, 10); }); // the last byte is out before the file is closed
    assert.deepEqual(log, [['download', { path: show(Buffer.from(p(name))), size: 18 }]]);
    fs.mkdirSync(p('ordner'));
    await supertest(app).get(await file('ordner')).expect(409);
  });

  it('a file that ends too early breaks the answer off: the browser must not take it for whole', async () => {
    const srv = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => { srv.once('listening', r); });
    const get = async () => { const address = await file('a'); return new Promise((resolve) => {
      http.get({ port: srv.address().port, host: '127.0.0.1', path: address }, (res) => {
        let n = 0;
        res.on('data', (d) => { n += d.length; });
        res.on('error', () => resolve(['broken', n]));
        res.on('end', () => resolve([res.complete ? 'whole' : 'broken', n]));
      }).on('error', () => resolve(['broken', 0])); // torn off before the first byte arrived
    }); };
    const { download } = w;
    const { SftpError } = require('../src/services/remote/files/sftp');
    // the size is known (100) or not (0): in both cases the end is no normal one
    for (const size of [100, 0]) {
      w.download = async () => ({ name: Buffer.from('a'), size, body: (async function* () { yield Buffer.alloc(10); throw new SftpError('short'); })(), close: async () => {} });
      assert.equal((await get())[0], 'broken', `size ${size}`);
    }
    w.download = download;
    fs.writeFileSync(p('a'), 'abc');
    assert.deepEqual(await get(), ['whole', 3]);
    srv.closeAllConnections();
    srv.close();
  });

  it('close() ends a download and an upload at once, nothing connects again', async () => {
    fs.writeFileSync(p('gross'), Buffer.alloc(60e6));
    const srv = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => { srv.once('listening', r); });
    const { port } = srv.address();
    const u = await act({ op: 'upload', dir: id(home), name: 'x', size: 1000 });
    const up = new Promise((resolve) => {
      const q = http.request({ port, host: '127.0.0.1', method: 'PUT', path: `/x/upload/${u.upload}?at=0`, headers: { 'Content-Length': 1000 } }, (res) => { res.resume(); resolve(res.statusCode); });
      q.on('error', () => resolve('error'));
      q.write('a'); // and nothing more
    });
    const address = await file('gross');
    const down = new Promise((resolve) => {
      http.get({ port, host: '127.0.0.1', path: address }, (res) => {
        res.once('data', () => { res.pause(); setTimeout(() => { w.close('access_revoked'); res.resume(); }, 50); });
        res.on('error', () => resolve('broken'));
        res.on('end', () => resolve('whole'));
      });
    });
    assert.equal(await down, 'broken');
    assert.equal(await up, 410);
    assert.equal((await act({ op: 'list', dir: id(home) }, 410)).error, 'ended');
    assert.equal(conns, 1);
    await new Promise((r) => { setTimeout(r, 30); });
    assert.equal(log.at(-1)[0], 'download');
    assert.equal(log.at(-1)[1].broken, true);
    assert.equal(_running.size, 0);
    srv.closeAllConnections();
    srv.close();
  });

  // every step of a change can be the last one: the log must say what happened up to there
  describe('a change that does not go through is in the log', () => {
    const last = () => log.at(-1);
    const { SftpError } = require('../src/services/remote/files/sftp');
    const many = async (n) => { for (let i = 0; i < n; i++) fs.writeFileSync(p('e' + i), 'x'); await act({ op: 'remove', dir: id(home), ids: Array.from({ length: n }, (_, i) => id('e' + i)) }); log.length = 0; };
    it('deleting for good fails after 30 files', async () => {
      fs.mkdirSync(p('t'));
      for (let i = 0; i < 50; i++) fs.writeFileSync(p('t', String(i)), 'x');
      await act({ op: 'has_bin', dir: id(home) });
      const { unlink } = w.sftp;
      let k = 0;
      w.sftp.unlink = (f) => (String(f).includes('/files/') && ++k > 30 ? Promise.reject(new SftpError('denied')) : unlink.call(w.sftp, f));
      const r = await act({ op: 'remove', dir: id(home), ids: [id('t')], forever: true });
      assert.equal(r.failed[0].code, 'denied');
      assert.equal(last()[0], 'delete');
      assert.deepEqual([last()[1].path, last()[1].code, last()[1].count >= 1, last()[1].unclear], [p('t'), 'denied', true, undefined]);
    });
    it('the access ends in the middle', async () => {
      fs.mkdirSync(p('t'));
      for (let i = 0; i < 500; i++) fs.writeFileSync(p('t', String(i)), 'x');
      await act({ op: 'has_bin', dir: id(home) });
      const { unlink } = w.sftp;
      let k = 0;
      w.sftp.unlink = (f) => { if (++k === 100) w.close('access_revoked'); return unlink.call(w.sftp, f); };
      await act({ op: 'remove', dir: id(home), ids: [id('t')], forever: true }, 410);
      assert.deepEqual([last()[0], last()[1].path, last()[1].unclear], ['delete', p('t'), true]);
    });
    it('emptying breaks off after 3 of 5', async () => {
      await many(5);
      const { remove } = w.trash;
      let k = 0;
      w.trash.remove = (...a) => { if (++k === 4) w.sftp.close(); return remove.apply(w.trash, a); };
      await act({ op: 'bin_do', dir: id(home), what: 'empty' }, 502);
      assert.deepEqual([last()[0], last()[1].count, last()[1].unclear], ['trash_empty', 3, true]);
    });
    it('the line breaks right after the rename: nobody knows', async () => {
      const cases = {
        trash: () => act({ op: 'remove', dir: id(home), ids: [id('m')] }, 502),
        rename: () => act({ op: 'rename', dir: id(home), id: id('m'), name: 'n' }, 502),
      };
      for (const [action, go] of Object.entries(cases)) {
        fs.writeFileSync(p('m'), 'x');
        await act({ op: 'has_bin', dir: id(home) });
        const { sftp } = w;
        const { rename } = sftp;
        sftp.rename = async (a, b) => { await rename.call(sftp, a, b); sftp.close(); };
        await go();
        assert.ok(!fs.existsSync(p('m')));
        assert.deepEqual([last()[0], last()[1].path, last()[1].unclear], [action, p('m'), true]);
      }
      const u = await act({ op: 'upload', dir: id(home), name: 'hoch', size: 1 });
      await put(u, 0, Buffer.from('a')).expect(200);
      const { sftp } = w;
      const { rename } = sftp;
      sftp.rename = async (a, b) => { await rename.call(sftp, a, b); sftp.close(); };
      await act({ op: 'upload_finish', upload: u.upload }, 502);
      assert.deepEqual([last()[0], last()[1].path, last()[1].unclear], ['upload', p('hoch'), true]);
    });
    it('deleting for good stops at a drive found only on the way: it lies in the bin by then, the log says so', async () => {
      fs.mkdirSync(p('t', 'lw'), { recursive: true });
      await act({ op: 'has_bin', dir: id(home) });
      const { openFile, rename } = w.sftp;
      w.sftp.openFile = (f, ...a) => (String(f).startsWith('/proc/') ? Promise.reject(new SftpError('not_found')) : openFile.call(w.sftp, f, ...a));
      w.sftp.rename = (a, b) => (path.basename(String(a)) === 'lw' ? Promise.reject(new SftpError('failure')) : rename.call(w.sftp, a, b));
      const r = await act({ op: 'remove', dir: id(home), ids: [id('t')], forever: true });
      assert.equal(r.failed[0].code, 'mounted');
      assert.ok(!fs.existsSync(p('t')));
      assert.deepEqual([last()[0], last()[1].path, last()[1].code, last()[1].moved], ['delete', p('t'), 'mounted', true]);
    });
    it('a question back to the person is no line', async () => {
      fs.writeFileSync(p('a'), 'x');
      fs.writeFileSync(p('b'), 'x');
      await act({ op: 'rename', dir: id(home), id: id('a'), name: 'b' }, 409);
      await act({ op: 'mkdir', dir: id(home), name: 'b' }, 409);
      assert.deepEqual(log, []);
    });
  });

  it('the access ends: a browser that does not read on gets nothing more, its place is free', async () => {
    fs.writeFileSync(p('gross'), Buffer.alloc(64 << 20, 1));
    const srv = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => { srv.once('listening', r); });
    let end = null;
    let n = 0;
    let halted = false;
    const { download: key } = await act({ op: 'download', dir: id(home), id: id('gross') });
    const res = await new Promise((r) => { http.get({ port: srv.address().port, host: '127.0.0.1', path: `/x/download/${key}` }, r); });
    assert.equal(res.statusCode, 200);
    res.on('error', () => { end = 'broken'; });
    res.on('end', () => { end = end || (res.complete ? 'whole' : 'broken'); });
    const paused = new Promise((r) => { res.on('data', (d) => { n += d.length; if (n > 100000 && !halted) { halted = true; res.pause(); r(); } }); });
    await paused;
    const closed = new Promise((r) => { const t = setInterval(() => srv.getConnections((e, c) => { if (!c) { clearInterval(t); r(); } }), 10); });
    await new Promise((r) => { setTimeout(r, 500); }); // until every buffer on the way is full and the server waits for the reader
    w.close('access_revoked');
    assert.equal(_running.size, 0, 'at once, not when the browser reads on');
    await closed; // the server hung up although nobody reads
    res.resume();
    for (let i = 0; i < 200 && !end; i++) await new Promise((r) => { setTimeout(r, 10); });
    assert.equal(end, 'broken');
    assert.ok(n < 32 << 20, 'only what was on its way');
    assert.equal(log.at(-1)[1].broken, true);
    srv.close();
  });

  it('uploads: 300 begun at once do not get past the limit; ones left behind make room', async () => {
    await act({ op: 'start' });
    const r = await Promise.allSettled(Array.from({ length: 300 }, (_, i) => w.uploadStart(id(home), 'u' + i, 1)));
    assert.equal(r.filter((x) => x.status === 'fulfilled').length, 50);
    assert.equal(fs.readdirSync(home, { recursive: true }).map(String).filter((f) => f.endsWith('.part')).length, 50);
    assert.equal((await act({ op: 'upload', dir: id(home), name: 'z', size: 1 }, 429)).error, 'busy');
    for (const u of [...w.uploads.values()].slice(0, 10)) u.used -= 31 * 60000;
    await act({ op: 'upload', dir: id(home), name: 'z', size: 1 });
    assert.equal(w.uploads.size, 41);
  });

  it('four requests of an area at a time, more wait, too many are refused; the end lets the waiting go', async () => {
    let now = 0;
    let top = 0;
    const go = [];
    const slow = () => w.turn(async () => { now++; top = Math.max(top, now); await new Promise((r) => { go.push(r); }); now--; return 'ok'; });
    const all = Array.from({ length: 30 }, slow);
    const out = Promise.allSettled(all);
    for (let i = 0; i < 24; i++) { while (!go.length) await new Promise((r) => { setImmediate(r); }); go.shift()(); }
    const r = await out;
    assert.equal(top, 4);
    assert.equal(r.filter((x) => x.value === 'ok').length, 24);
    assert.ok(r.filter((x) => x.status === 'rejected').every((x) => x.reason.code === 'busy'));
    const rest = Promise.allSettled(Array.from({ length: 6 }, slow));
    w.close();
    go.forEach((f) => f());
    assert.equal((await rest).filter((x) => x.status === 'rejected' && x.reason.code === 'ended').length, 2);
  });

  it('every operation takes its turn', async () => {
    let n = 0;
    const { turn } = w;
    w.turn = (fn) => { n++; return turn.call(w, fn); };
    await act({ op: 'start' });
    await act({ op: 'list', dir: id('/gibt/es/nicht') }, 404);
    assert.equal(n, 2);
    assert.equal(w.atOnce, 0);
  });

  it('many entries: sixteen at a time, after ten seconds the rest comes back, a break in the middle loses nothing', async () => {
    const names = Array.from({ length: 80 }, (_, i) => 'v' + i);
    names.forEach((n) => fs.writeFileSync(p(n), n));
    await act({ op: 'has_bin', dir: id(home) });
    const { put } = w.trash;
    let now = 0;
    let top = 0;
    w.trash.put = async (...a) => { now++; top = Math.max(top, now); try { return await put.apply(w.trash, a); } finally { now--; } };
    let r = await act({ op: 'remove', dir: id(home), ids: names.slice(0, 40).map(id) });
    assert.deepEqual([r.done, r.failed, r.rest, top], [names.slice(0, 40).map(id), [], undefined, 16]);
    // slow: the clock of the request runs out
    const clock = performance.now;
    let t = 0;
    performance.now = () => (t += 1000);
    try { r = await act({ op: 'remove', dir: id(home), ids: names.slice(40).map(id) }); } finally { performance.now = clock; }
    assert.ok(r.done.length >= 16 && r.rest.length > 0, JSON.stringify([r.done.length, r.rest]));
    assert.deepEqual([...r.done, ...r.rest], names.slice(40).map(id));
    // the line breaks: what was done is said
    const left = Array.from({ length: 40 }, (_, n) => id('w' + n));
    left.forEach((x) => fs.writeFileSync(p(Buffer.from(x, 'base64url').toString()), ''));
    let k = 0;
    w.trash.put = async (...a) => { if (++k === 30) w.sftp.close(); return put.apply(w.trash, a); };
    r = (await supertest(app).post('/x/do').send({ op: 'remove', dir: id(home), ids: left })).body;
    assert.deepEqual([r.ok, r.error], [true, 'closed']);
    assert.ok(r.done.length > 0 && r.done.length < 40 && r.done.every((x) => !fs.existsSync(p(Buffer.from(x, 'base64url').toString()))));
  });

  it('a channel that does not open leaves no connection behind', async () => {
    const all = [];
    const a = area({ connect: async () => { const c = await device.connect(); all.push(new Promise((r) => { c.on('close', r); })); c.subsys = (n, cb) => cb(new Error('no')); c.exec = (x, cb) => cb(new Error('no')); return c; } });
    for (let i = 0; i < 3; i++) await assert.rejects(a.start());
    await Promise.all(all);
    a.close();
  });

  it('a picture to look at: the log says opened, and no more than the page can show', async () => {
    const take = async (name, view) => supertest(app).get('/x/download/' + (await act({ op: 'download', dir: id(home), id: id(name), view })).download);
    fs.writeFileSync(p('b.png'), 'bild');
    fs.writeFileSync(p('gross.png'), ''); fs.truncateSync(p('gross.png'), 30 * 1024 * 1024 + 1);
    for (const [view, line] of [[true, 'open'], ['true', 'download'], [undefined, 'download']]) {
      log.length = 0;
      const r = await take('b.png', view);
      for (let i = 0; i < 200 && !log.length; i++) await new Promise((f) => { setTimeout(f, 5); }); // written once the answer is through
      assert.deepEqual([r.status, r.body.toString(), log.map(([a, d]) => [a, d.size])], [200, 'bild', [[line, 4]]]);
      assert.match(r.headers['content-disposition'], /^attachment/);
      assert.match(r.headers['content-security-policy'], /sandbox/);
    }
    log.length = 0;
    assert.equal((await take('gross.png', true)).status, 413);
    assert.deepEqual(log, []);
    // its place among the transfers is free again
    for (let i = 0; i < 4; i++) assert.equal((await take('gross.png', true)).status, 413);
    assert.equal((await take('b.png', true)).status, 200);
  });

  it('what a caller forgets is noticed: person, log, check of the request, who asks', async () => {
    const connect = async () => {};
    for (const o of [{ connect, audit: () => {} }, { connect, person: 1 }, { person: 1, audit: () => {} }]) assert.throws(() => new Workspace(o), TypeError);
    const all = { workspaceOf: () => w, personOf: () => 1, csrf: (req, res, next) => next() };
    for (const k of Object.keys(all)) assert.throws(() => handlers({ ...all, [k]: undefined }), TypeError, k);
    assert.throws(() => handlers(), TypeError);
    // an area of person 1, asked for by person 2; a request from another site
    const u = await act({ op: 'upload', dir: id(home), name: 'x', size: 1 });
    fs.writeFileSync(p('a'), 'geheim');
    await supertest(app).post('/x/do').set('x-person', '2').send({ op: 'start' }).expect(410);
    await supertest(app).put(`/x/upload/${u.upload}?at=0`).set('x-person', '2').send(Buffer.from('a')).expect(410);
    const { download: key } = await act({ op: 'download', dir: id(home), id: id('a') });
    await supertest(app).get('/x/download/' + key).set('x-person', '2').expect(410);
    await supertest(app).get('/x/download/' + key).expect(200);
    await supertest(app).post('/x/do').set('x-foreign', '1').send({ op: 'start' }).expect(403);
    await supertest(app).put(`/x/upload/${u.upload}?at=0`).set('x-foreign', '1').send(Buffer.from('a')).expect(403);
  });

  it('a request that is too large is answered with a code', async () => {
    const small = express();
    small.use(express.json({ limit: 1000 }));
    small.use((err, req, res, next) => { if (!require('../src/middleware/bodyErrors').handle(err, req, res, 'aurora')) next(err); }); // as in app.js
    const r = await supertest(small).post('/remote/session/abc/files/do').set('Accept', 'text/html').send({ x: 'a'.repeat(2000) }).expect(413);
    assert.deepEqual(r.body, { ok: false, error: 'payload_too_large' });
  });

  it('read only: looking and downloading, nothing else', async () => {
    w.close();
    w = area({ write: false });
    fs.writeFileSync(p('a'), 'a');
    assert.equal((await act({ op: 'start' })).write, false);
    await act({ op: 'list', dir: id(home) });
    await supertest(app).get(await file('a')).expect(200);
    for (const b of [{ op: 'mkdir', name: 'x' }, { op: 'folders', names: ['x'] }, { op: 'rename', id: id('a'), name: 'b' }, { op: 'remove', ids: [id('a')] }, { op: 'bin_do', what: 'empty' }, { op: 'upload', name: 'x', size: 1 }]) {
      assert.equal((await act({ dir: id(home), ...b }, 403)).error, 'read_only', b.op);
    }
    assert.deepEqual(fs.readdirSync(home), ['a']);
  });

  it('nobody\'s area, unknown and broken requests', async () => {
    await supertest(app).post('/x/do').set('x-none', '1').send({ op: 'start' }).expect(410);
    for (const b of [{}, { op: 'nix' }, { op: 'constructor' }, { op: 'list' }, { op: 'list', dir: 'relativ' }, { op: 'list', dir: id('/a/../b') }, { op: 'remove', dir: id(home), ids: 'x' }, { op: 'mkdir', dir: id(home), name: { a: 1 } }]) await act(b, 400);
  });

  it('two transfers at a time per person', async () => {
    fs.writeFileSync(p('a'), 'a');
    const other = area();
    const open = [await w.download(id(home), id('a')), await other.download(id(home), id('a'))];
    await supertest(app).get(await file('a')).expect(429);
    for (const d of open) await d.close();
    other.close();
    await supertest(app).get(await file('a')).expect(200);
  });

  it('begins in the folder of tmux, else at home', async () => {
    fs.mkdirSync(p('webseite'));
    fs.mkdirSync(p('bin'));
    fs.writeFileSync(p('bin', 'tmux'), `#!/bin/sh\necho Hallo\necho "GC-CWD ${p('webseite')}"\n`, { mode: 0o755 });
    const d = await bridge.start({ cwd: home, env: { ...process.env, PATH: `${p('bin')}:${process.env.PATH}` } });
    try {
      for (const [name, want] of [['work', p('webseite')], ["x'; id", home]]) {
        const a = area({ connect: () => d.connect(), startIn: (c) => tmuxCwd(c, name) });
        assert.equal((await a.start()).dir, id(want));
        a.close();
      }
      assert.equal(d.log.execs.length, 1, 'a name that is none never reaches a command');
    } finally { d.stop(); }
  });
});
