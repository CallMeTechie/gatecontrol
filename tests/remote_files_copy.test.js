'use strict';

// Copying and moving in the file area (services/remote/files/copy.js, docs/feature-ssh-files.md): requests through
// Express, an ssh2 connection and the real sftp-server, in a folder of the test.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const supertest = require('supertest');
require('./helpers/test-env');
const real = require('./helpers/sftpServer');
const bridge = require('./helpers/sshBridge');
const { SftpError } = require('../src/services/remote/files/sftp');
const { Workspace } = require('../src/services/remote/files/workspace');
const { removeTree } = require('../src/services/remote/files/tree');
const { handlers } = require('../src/routes/remoteFiles');

const id = (s) => Buffer.from(s).toString('base64url');
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

describe('copying and moving', { skip: real.skip }, () => {
  let home, device, w, log, app;
  const p = (...a) => path.join(home, ...a);
  const act = async (body, status = 200) => { const r = await supertest(app).post('/x/do').send(body); assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
  const lines = (a) => log.filter(([x]) => x === a).map(([, d]) => d);
  const text = (...a) => fs.readFileSync(p(...a), 'utf8');
  const make = (tree, at = home) => { for (const [k, v] of Object.entries(tree)) { if (typeof v === 'object' && !Buffer.isBuffer(v)) { fs.mkdirSync(path.join(at, k)); make(v, path.join(at, k)); } else fs.writeFileSync(path.join(at, k), v); } };
  const parts = () => fs.readdirSync(home, { recursive: true }).map(String).filter((f) => /\.gc-[0-9a-f]{24}\.part$/.test(f));
  const inBin = () => { try { return fs.readdirSync(p('.local/share/Trash/files')).sort(); } catch { return []; } };
  /** To its end; answer(asks) → what a person says. */
  async function paste(names, to, o = {}, answer = () => { throw new Error('asked'); }) {
    const { job } = await act({ op: 'paste', dir: id(p(o.from || '.')), ids: names.map(id), to: id(p(to)), ...o.send });
    let say = null;
    for (let i = 0; i < 400; i++) {
      const r = await act({ op: 'paste_go', job, answer: say });
      say = null;
      if (r.state === 'done') return r;
      if (r.state === 'ask') say = answer(r.asks);
    }
    throw new Error('no end');
  }

  before(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-copy-')));
    device = await bridge.start({ cwd: home });
    const h = handlers({ workspaceOf: () => w, personOf: () => 1, csrf: (req, res, next) => next() });
    app = express();
    app.use(express.json());
    app.post('/x/do', h.act);
  });
  const area = (o = {}) => { const mine = log; return new Workspace({ person: 1, account: 'demo', write: true, connect: () => device.connect(), audit: (a, d) => mine.push([a, d]), ...o }); };
  beforeEach(async () => {
    if (w) { w.close(); await w.ending; await device.idle(); }
    for (const f of fs.readdirSync(home)) fs.rmSync(p(f), { recursive: true, force: true });
    log = [];
    w = area();
  });
  after(() => { w.close(); device.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  for (const direct of [true, false]) {
    it(`a file and a folder, ${direct ? 'on the device itself' : 'read and written when the device cannot'}: contents, modes, links as links, any name`, async () => {
      const big = crypto.randomBytes(20 * 1024 * 1024 + 5);
      make({ 'a.bin': big, von: { 'x.txt': 'x', leer: {}, tief: { 'y $(id);\n.txt': 'y' } }, nach: {} });
      fs.chmodSync(p('a.bin'), 0o640);
      fs.chmodSync(p('von', 'x.txt'), 0o4755);
      fs.chmodSync(p('von', 'tief'), 0o500);
      fs.symlinkSync('/etc/passwd', p('von', 'link'));
      fs.symlinkSync('weg', p('von', 'tot'));
      const odd = Buffer.concat([Buffer.from(p('von') + '/'), Buffer.from([0xff, 0x41])]);
      fs.writeFileSync(odd, 'odd');
      await act({ op: 'start' });
      if (!direct) w.sftp.extensions.delete('copy-data');
      let used = 0;
      const { copyData } = w.sftp;
      w.sftp.copyData = (...a) => { used++; return copyData.apply(w.sftp, a); };
      const r = await paste(['a.bin', 'von'], 'nach');
      assert.deepEqual([r.done.length, r.failed, r.skipped, r.kept, r.error], [2, [], [], [], undefined]);
      assert.equal(used > 0, direct);
      assert.ok(fs.readFileSync(p('nach', 'a.bin')).equals(big));
      assert.equal(r.bytes, r.all);
      assert.equal(text('nach', 'von', 'tief', 'y $(id);\n.txt'), 'y');
      assert.equal(fs.readFileSync(Buffer.concat([Buffer.from(p('nach', 'von') + '/'), Buffer.from([0xff, 0x41])]), 'utf8'), 'odd');
      assert.deepEqual([fs.readlinkSync(p('nach', 'von', 'link')), fs.readlinkSync(p('nach', 'von', 'tot'))], ['/etc/passwd', 'weg']);
      const mode = (...a) => (fs.statSync(p(...a)).mode & 0o7777).toString(8);
      assert.deepEqual([mode('nach', 'a.bin'), mode('nach', 'von', 'x.txt'), mode('nach', 'von', 'tief')], ['640', '755', '500'], 'setuid is not copied');
      assert.ok(fs.existsSync(p('nach', 'von', 'leer')));
      assert.equal(text('von', 'x.txt'), 'x', 'the original stays');
      assert.deepEqual(parts(), []);
      assert.deepEqual(lines('copy').map((d) => [d.path, d.to, d.size]), [[p('a.bin'), p('nach', 'a.bin'), big.length], [p('von'), p('nach', 'von'), 5]]);
      for (const f of ['von/tief', 'nach/von/tief']) fs.chmodSync(p(f), 0o700);
    });
  }

  it('beside itself a copy gets another name, without a question', async () => {
    make({ 'bild.jpg': '1', 'bild (2).jpg': '2', ordner: { a: 'a' } });
    await act({ op: 'start' });
    await paste(['bild.jpg', 'ordner'], '.');
    assert.equal(text('bild (3).jpg'), '1');
    assert.equal(text('ordner (2)', 'a'), 'a');
  });

  it('a name that is taken is asked for: both, replace (the old one into the bin), skip, and for all', async () => {
    make({ a: '1', b: '2', c: '3', d: { x: 'neu' }, e: '5', nach: { a: 'alt', b: 'alt', c: 'alt', d: { x: 'alt' }, e: 'alt' } });
    await act({ op: 'start' });
    const asked = [];
    const say = { a: { taken: 'both' }, b: { taken: 'replace' }, c: { taken: 'skip' }, d: { taken: 'replace', all: true } };
    const r = await paste(['a', 'b', 'c', 'd', 'e'], 'nach', {}, (x) => { const n = Buffer.from(x.id, 'base64url').toString(); asked.push([n, x.type, typeof x.mtime]); return say[n]; });
    assert.deepEqual(asked, [['a', 'file', 'number'], ['b', 'file', 'number'], ['c', 'file', 'number'], ['d', 'dir', 'number']]);
    assert.deepEqual([text('nach', 'a'), text('nach', 'a (2)'), text('nach', 'b'), text('nach', 'c'), text('nach', 'd', 'x'), text('nach', 'e')], ['alt', '1', '2', 'alt', 'neu', '5']);
    assert.deepEqual(r.skipped, [id('c')]);
    assert.deepEqual(inBin().map((f) => f[0]), ['b', 'd', 'e'], 'nothing is overwritten');
    assert.equal(lines('copy').filter((d) => d.replaced).length, 3);
  });

  it('what cannot be: into itself, to where it is, what is no file, in read only', async () => {
    make({ o: { tief: {} }, a: '1', gemischt: { gut: 'x' } });
    execFileSync('mkfifo', [p('gemischt', 'rohr')]);
    fs.symlinkSync(p('o', 'tief'), p('umweg'));
    await act({ op: 'start' });
    const codes = async (n, to, o) => (await paste(n, to, o)).failed.map((f) => f.code);
    assert.deepEqual(await codes(['o'], 'o/tief'), ['into_itself']);
    assert.deepEqual(await codes(['o'], 'umweg', { send: { move: true } }), ['into_itself'], 'nor through a link');
    assert.deepEqual(await codes(['a'], '.', { send: { move: true } }), ['same_place']);
    assert.deepEqual(await codes(['gemischt', 'a'], 'o'), ['not_file'], 'the others go on');
    assert.deepEqual(fs.readdirSync(p('o')).sort(), ['a', 'tief'], 'nothing half');
    for (const bad of [{ ids: [] }, { ids: ['..'] }, { ids: [id('a'), id('a')] }, { ids: 'a' }, { to: 'x' }, { to: null }]) await act({ op: 'paste', dir: id(home), ids: [id('a')], to: id(p('o')), ...bad }, 400);
    await act({ op: 'paste_go', job: 'nichts' }, 404);
    w = area({ write: false });
    assert.equal((await act({ op: 'paste', dir: id(home), ids: [id('a')], to: id(p('o')) }, 403)).error, 'read_only');
  });

  it('moving within a file system is a rename: links and owner as they are; something of the system asks for its name', async () => {
    make({ von: { x: 'x' }, '.ssh': { k: 'k' }, nach: { von: { alt: 'alt' } } });
    fs.symlinkSync('von/x', p('l'));
    const { ino } = fs.statSync(p('von', 'x'));
    await act({ op: 'start' });
    await paste(['von', 'l'], 'nach', { send: { move: true } }, () => ({ taken: 'replace' }));
    assert.equal(fs.statSync(p('nach', 'von', 'x')).ino, ino);
    assert.equal(fs.readlinkSync(p('nach', 'l')), 'von/x');
    assert.ok(!fs.existsSync(p('von')) && !fs.existsSync(p('nach', 'von', 'alt')));
    assert.equal(inBin().length, 1);
    assert.deepEqual((await paste(['.ssh'], 'nach', { send: { move: true } })).failed.map((f) => f.code), ['system']);
    await paste(['.ssh'], 'nach', { send: { move: true, confirm: '.ssh' } });
    assert.equal(text('nach', '.ssh', 'k'), 'k');
    assert.deepEqual(lines('move').map((d) => d.path), [p('von'), p('l'), p('.ssh')]);
  });

  it('to another file system: a copy, the original goes into the bin when all of it has arrived; without a bin it stays', async () => {
    make({ von: { x: 'x' }, b: 'b', fern: {} });
    await act({ op: 'start' });
    const s = w.sftp;
    const { space } = s;
    s.space = async (q) => { const v = await space.call(s, q); return { ...v, id: String(q).startsWith(p('fern')) ? 'fern' : v.id }; };
    const r = await paste(['von'], 'fern', { send: { move: true } });
    assert.deepEqual([r.done.length, r.kept], [1, []]);
    assert.equal(text('fern', 'von', 'x'), 'x');
    assert.ok(!fs.existsSync(p('von')));
    assert.equal(inBin().length, 1, 'to be brought back');
    w.trash.put = async () => { throw new SftpError('no_trash'); };
    const k = await paste(['b'], 'fern', { send: { move: true } });
    assert.deepEqual(k.kept, [id('b')]);
    assert.ok(fs.existsSync(p('b')) && fs.existsSync(p('fern', 'b')));
    assert.equal(lines('move')[1].kept, true);
  });
  it('one that only looks like one file system: a copy then, and nothing is lost on the way', async () => {
    make({ von: { x: 'x' }, nach: {} });
    await act({ op: 'start' });
    const s = w.sftp;
    const { rename } = s;
    s.rename = async (a, b) => { if (String(a) === p('von') && String(b) === p('nach', 'von')) throw new SftpError('failure'); return rename.call(s, a, b); };
    assert.deepEqual((await paste(['von'], 'nach', { send: { move: true } })).failed, []);
    assert.equal(text('nach', 'von', 'x'), 'x');
    assert.equal(inBin().length, 1);
  });

  /** A copy that is in the middle: { job, go } */
  async function middle(o = {}) {
    make({ gross: { ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}`, crypto.randomBytes(1000)])) }, nach: o.there || {} });
    await act({ op: 'start' });
    const s = w.sftp;
    const { symlink, openFile } = s;
    let n = 0;
    s.openFile = async (q, how, m) => { if (how === 'create' && String(q).includes('.part/')) { n++; await wait(20); } return openFile.call(s, q, how, m); };
    s.symlink = symlink;
    const { job } = await act({ op: 'paste', dir: id(home), ids: [id('gross')], to: id(p('nach')), ...o.send });
    // asked again and again until it is really on its way
    for (let i = 0; i < 400 && n < 10; i++) await w.jobs.get(job).go(null, 15);
    assert.equal(parts().length, 1);
    return { job, count: () => n, s };
  }
  it('nobody sees half of it; it stands still while nobody asks; stopped, nothing is left', async () => {
    const m = await middle();
    assert.deepEqual(fs.readdirSync(p('nach')).filter((f) => !f.startsWith('.gc-')), []);
    assert.deepEqual((await act({ op: 'list', dir: id(p('nach')) })).entries, [], 'nor does the list show it');
    await wait(150);
    const n = m.count();
    await wait(200);
    assert.equal(m.count(), n, 'stands still');
    assert.ok(n < 60);
    const r = await act({ op: 'paste_stop', job: m.job });
    assert.deepEqual([r.state, r.error, r.done], ['done', 'stopped', []]);
    assert.deepEqual([parts(), fs.readdirSync(p('nach'))], [[], []]);
    assert.equal(w.transfers, 0);
    assert.deepEqual(lines('copy'), [], 'nothing happened');
    assert.equal(fs.readdirSync(p('gross')).length, 60);
  });
  it('the page is gone: it ends by itself', async () => {
    const m = await middle();
    const job = w.jobs.get(m.job);
    job.stop(); // what its timer does
    await job.over;
    assert.deepEqual(parts(), []);
    assert.equal(w.transfers, 0);
    const { job: j } = await act({ op: 'paste', dir: id(home), ids: [id('gross')], to: id(p('nach')) });
    assert.equal(w.jobs.get(j).timer._idleTimeout, 2 * 60000);
  });
  for (const [reason, left] of [['normal', 0], ['logout', null]]) {
    it(`the area ends in the middle (${reason}): nothing more is written, nothing half has a name`, async () => {
      const m = await middle();
      w.close(reason);
      await w.ending;
      await wait(60);
      const n = m.count();
      await wait(100);
      assert.equal(m.count(), n);
      assert.deepEqual(fs.readdirSync(p('nach')).filter((f) => !f.startsWith('.gc-')), []);
      if (left === 0) assert.deepEqual(parts(), []);
      assert.equal(w.transfers, 0);
      await act({ op: 'paste_go', job: m.job }, 410);
    });
  }
  it('the connection breaks in the middle: said, nothing half has a name, a day later the rest is gone', async () => {
    const m = await middle();
    w.client.end();
    let r;
    for (let i = 0; i < 100; i++) { r = await act({ op: 'paste_go', job: m.job }); if (r.state === 'done') break; }
    assert.equal(r.error, 'closed');
    assert.deepEqual(fs.readdirSync(p('nach')).filter((f) => !f.startsWith('.gc-')), []);
    const [part] = parts();
    if (part) {
      w.close('logout'); // nobody goes on with it
      w = area();
      const old = (Date.now() - 25 * 3600000) / 1000;
      fs.utimesSync(p(part), old, old);
      require('../src/services/remote/files/parts').done({ id: /gc-([0-9a-f]{24})/.exec(part)[1] });
      await act({ op: 'list', dir: id(p('nach')) });
      for (let i = 0; i < 200 && parts().length; i++) await wait(10);
      assert.deepEqual(parts(), []);
    }
  });
  it('what is being replaced comes to its end when the access goes, or the old one comes back', async () => {
    make({ a: 'neu', nach: { a: 'alt' } });
    await act({ op: 'start' });
    const s = w.sftp;
    const { rename } = s;
    let go;
    let began;
    const at = new Promise((r) => { began = r; });
    s.rename = async (x, y) => { if (String(x).endsWith('.part')) { began(); await new Promise((r) => { go = r; }); } return rename.call(s, x, y); };
    const { job } = await act({ op: 'paste', dir: id(home), ids: [id('a')], to: id(p('nach')), taken: 'replace' });
    w.jobs.get(job).go();
    await at;
    assert.ok(!fs.existsSync(p('nach', 'a')), 'the gap');
    w.close('user_disabled');
    go();
    await w.ending;
    assert.equal(text('nach', 'a'), 'neu');
    assert.equal(inBin().length, 1);
  });

  it('limits: space, how many, how many at a time; a file that shrinks meanwhile is no copy', async () => {
    make({ a: crypto.randomBytes(1000), viele: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, ''])), nach: {} });
    await act({ op: 'start' });
    const s = w.sftp;
    const { space, list, copyData } = s;
    s.space = async (q) => ({ ...await space.call(s, q), free: 16 * 1024 * 1024 + 999 });
    assert.deepEqual((await paste(['a'], 'nach')).failed.map((f) => f.code), ['no_space']);
    s.space = space;
    s.list = async (q, o) => { const r = await list.call(s, q, o); return String(q) === p('viele') ? { ...r, more: true } : r; };
    assert.deepEqual((await paste(['viele'], 'nach')).failed.map((f) => f.code), ['too_many']);
    s.copyData = async (...x) => { fs.truncateSync(p('a'), 10); return copyData.apply(s, x); };
    assert.deepEqual((await paste(['a'], 'nach')).failed.map((f) => f.code), ['changed']);
    assert.deepEqual(fs.readdirSync(p('nach')), []);
    s.copyData = copyData;
    await act({ op: 'paste', dir: id(home), ids: [id('a')], to: id(p('nach')) });
    await act({ op: 'paste', dir: id(home), ids: [id('viele')], to: id(p('nach')) });
    assert.equal((await act({ op: 'paste', dir: id(home), ids: [id('a')], to: id(p('nach')) }, 429)).error, 'busy', 'two transfers of a person');
  });

  it('only what GateControl made itself is removed as a tree', async () => {
    make({ eigenes: { a: 'a' }, '.gc-x.part': {} });
    const s = await w._sftp();
    for (const q of ['eigenes', '.gc-x.part', '.']) await assert.rejects(removeTree(s, p(q)), (e) => e.code === 'invalid');
    const name = `.gc-${'a'.repeat(24)}.part`;
    make({ [name]: { x: { y: 'y' } } });
    fs.symlinkSync(p('eigenes'), p(name, 'x', 'link'));
    fs.chmodSync(p(name, 'x'), 0o500);
    await removeTree(s, p(name));
    assert.ok(!fs.existsSync(p(name)));
    assert.equal(text('eigenes', 'a'), 'a', 'what a link leads to stays');
  });
});
