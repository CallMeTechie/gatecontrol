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
const { fakeDevice } = require('./helpers/fakeDevice');
const { Workspace, show, numbered, PART_BYTES, _running } = require('../src/services/remote/files/workspace');
const { tmuxCwd } = require('../src/services/remote/files/cwd');
const { handlers } = require('../src/routes/remoteFiles');

const id = (s) => Buffer.from(s).toString('base64url');

describe('names to show', () => {
  it('nothing that breaks a line or turns the writing', () => {
    assert.equal(show(Buffer.from('a\nb\u202egpj.exe\u200b')), 'a\ufffdb\ufffdgpj.exe\ufffd');
    assert.equal(show(Buffer.from('Müller 😀 <b>')), 'Müller 😀 <b>');
  });
  it('a second one beside it', () => {
    assert.equal(numbered('bild.jpg', 2), 'bild (2).jpg');
    assert.equal(numbered('.profile', 3), '.profile (3)');
    assert.ok(Buffer.byteLength(numbered('ü'.repeat(125) + '.txt', 2)) <= 255);
  });
});

describe('system folders (on a device that is not real)', () => {
  it('go only alone and with their name typed', async () => {
    const w = new Workspace({ person: 1, write: true, connect: async () => { throw new Error('no connection'); } });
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
  const area = (o = {}) => new Workspace({ person: 1, account: 'demo', write: true, connect: async () => { conns++; return device.connect(); }, audit: (a, d) => log.push([a, d]), ...o });
  const put = (u, at, d) => supertest(app).put(`/x/upload/${u.upload}?at=${at}`).set('Content-Type', 'application/octet-stream').send(d);
  before(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-area-')));
    device = await bridge.start({ cwd: home });
    const h = handlers((req) => (req.headers['x-none'] ? null : w));
    app = express();
    app.use(express.json());
    app.post('/x/do', h.act);
    app.put('/x/upload/:id', h.part);
    app.get('/x/download', h.download);
  });
  beforeEach(() => {
    if (w) w.close();
    for (const f of fs.readdirSync(home)) fs.rmSync(p(f), { recursive: true, force: true });
    log = [];
    conns = 0;
    w = area();
  });
  after(() => { w.close(); device.stop(); fs.rmSync(home, { recursive: true, force: true }); });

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
    const r = await supertest(app).get('/x/download').query({ dir: id(home), id: id(name) }).buffer(true).parse(text).expect(200);
    assert.equal(r.body, '<script>1</script>');
    assert.equal(r.headers['content-type'], 'application/octet-stream');
    assert.equal(r.headers['content-length'], '18');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.match(r.headers['content-security-policy'], /^sandbox/);
    assert.equal(r.headers['content-disposition'], 'attachment; filename="b__se_.html"; filename*=UTF-8\'\'b%C3%B6%22se%0A.html');
    for (let i = 0; i < 50 && !log.length; i++) await new Promise((x) => { setTimeout(x, 10); }); // the last byte is out before the file is closed
    assert.deepEqual(log, [['download', { path: show(Buffer.from(p(name))), size: 18 }]]);
    fs.mkdirSync(p('ordner'));
    await supertest(app).get('/x/download').query({ dir: id(home), id: id('ordner') }).expect(409);
  });

  it('a file that ends too early breaks the answer off: the browser must not take it for whole', async () => {
    const srv = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => { srv.once('listening', r); });
    const get = () => new Promise((resolve) => {
      http.get({ port: srv.address().port, host: '127.0.0.1', path: `/x/download?dir=${id(home)}&id=${id('a')}` }, (res) => {
        let n = 0;
        res.on('data', (d) => { n += d.length; });
        res.on('error', () => resolve(['broken', n]));
        res.on('end', () => resolve([res.complete ? 'whole' : 'broken', n]));
      }).on('error', () => resolve(['broken', 0])); // torn off before the first byte arrived
    });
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
    const down = new Promise((resolve) => {
      http.get({ port, host: '127.0.0.1', path: `/x/download?dir=${id(home)}&id=${id('gross')}` }, (res) => {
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

  it('read only: looking and downloading, nothing else', async () => {
    w.close();
    w = area({ write: false });
    fs.writeFileSync(p('a'), 'a');
    assert.equal((await act({ op: 'start' })).write, false);
    await act({ op: 'list', dir: id(home) });
    await supertest(app).get('/x/download').query({ dir: id(home), id: id('a') }).expect(200);
    for (const b of [{ op: 'mkdir', name: 'x' }, { op: 'folders', names: ['x'] }, { op: 'rename', id: id('a'), name: 'b' }, { op: 'remove', ids: [id('a')] }, { op: 'bin_do', what: 'empty' }, { op: 'upload', name: 'x', size: 1 }]) {
      assert.equal((await act({ dir: id(home), ...b }, 403)).error, 'read_only', b.op);
    }
    assert.deepEqual(fs.readdirSync(home), ['a']);
  });

  it('nobody\'s area, unknown and broken requests', async () => {
    await supertest(app).post('/x/do').set('x-none', '1').send({ op: 'start' }).expect(404);
    for (const b of [{}, { op: 'nix' }, { op: 'constructor' }, { op: 'list' }, { op: 'list', dir: 'relativ' }, { op: 'list', dir: id('/a/../b') }, { op: 'remove', dir: id(home), ids: 'x' }, { op: 'mkdir', dir: id(home), name: { a: 1 } }]) await act(b, 400);
  });

  it('two transfers at a time per person', async () => {
    fs.writeFileSync(p('a'), 'a');
    const other = area();
    const open = [await w.download(id(home), id('a')), await other.download(id(home), id('a'))];
    await supertest(app).get('/x/download').query({ dir: id(home), id: id('a') }).expect(429);
    for (const d of open) await d.close();
    other.close();
    await supertest(app).get('/x/download').query({ dir: id(home), id: id('a') }).expect(200);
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
