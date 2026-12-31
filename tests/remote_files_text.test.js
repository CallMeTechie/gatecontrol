'use strict';

// Showing and editing text files (services/remote/files/text.js, docs/feature-ssh-files.md): requests through Express, an
// ssh2 connection and the real sftp-server, in a folder of the test.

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
const { SftpError } = require('../src/services/remote/files/sftp');
const { Workspace } = require('../src/services/remote/files/workspace');
const { stampOf, TEXT_MAX } = require('../src/services/remote/files/text');
const { handlers } = require('../src/routes/remoteFiles');

const id = (s) => Buffer.from(s).toString('base64url');

describe('text files', { skip: real.skip }, () => {
  let home, device, w, log, app;
  const p = (...a) => path.join(home, ...a);
  const act = async (body, status = 200) => { const r = await supertest(app).post('/x/do').send(body); assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
  const lines = (a) => log.filter(([x]) => x === a).map(([, d]) => d);
  const parts = () => fs.readdirSync(home, { recursive: true }).map(String).filter((f) => /\.gc-[0-9a-f]{24}\.part$/.test(f));
  const inBin = () => { try { return fs.readdirSync(p('.local/share/Trash/files')).sort(); } catch { return []; } };
  const show = (name, status) => act({ op: 'text', dir: id(home), id: id(name) }, status);

  /** Everything up to the last step: { upload }. */
  async function begin(t, content, o = {}) {
    const bytes = Buffer.from(content);
    const { upload } = await act({ op: 'upload', dir: t.dir, id: t.id, size: bytes.length, taken: 'replace', stamp: t.stamp, ...o });
    if (bytes.length) { const r = await supertest(app).put(`/x/upload/${upload}?at=0`).set('Content-Type', 'application/octet-stream').send(bytes); assert.equal(r.status, 200, JSON.stringify(r.body)); }
    return upload;
  }
  const save = async (t, content, status = 200) => act({ op: 'upload_finish', upload: await begin(t, content) }, status);

  const area = (o = {}) => { const mine = log; return new Workspace({ person: 1, account: 'demo', write: true, connect: () => device.connect(), audit: (a, d) => mine.push([a, d]), ...o }); };
  before(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-text-')));
    device = await bridge.start({ cwd: home });
    const h = handlers({ workspaceOf: () => w, personOf: () => 1, csrf: (req, res, next) => next() });
    app = express();
    app.use(express.json());
    app.post('/x/do', h.act);
    app.put('/x/upload/:id', h.part);
  });
  beforeEach(async () => {
    if (w) { w.close(); await w.ending; await device.idle(); }
    for (const f of fs.readdirSync(home)) fs.rmSync(p(f), { recursive: true, force: true });
    log = [];
    w = area();
    await act({ op: 'start' });
  });
  after(async () => { if (w) { w.close(); await w.ending; await device.idle(); } if (device) await device.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  it('opened and saved: the new text, with the mode of the old one; the old one lies in the bin; the log has no contents', async () => {
    fs.writeFileSync(p('a.sh'), 'eins ä\r\nzwei\n');
    fs.chmodSync(p('a.sh'), 0o750);
    const t = await show('a.sh');
    assert.deepEqual([t.text, t.latin1, t.stamp, t.dir, t.id, t.path], ['eins ä\r\nzwei\n', false, stampOf(Buffer.from('eins ä\r\nzwei\n')), id(home), id('a.sh'), undefined]);
    assert.deepEqual([t.locked, t.mtime], [false, Math.floor(fs.statSync(p('a.sh')).mtimeMs / 1000)]);
    assert.deepEqual(await save(t, 'geheim-neu\r\n'), { ok: true, id: id('a.sh'), stamp: stampOf(Buffer.from('geheim-neu\r\n')) });
    assert.equal(fs.readFileSync(p('a.sh'), 'utf8'), 'geheim-neu\r\n');
    assert.equal(fs.statSync(p('a.sh')).mode & 0o7777, 0o750);
    assert.equal(inBin().length, 1);
    assert.equal(fs.readFileSync(p('.local/share/Trash/files', inBin()[0]), 'utf8'), 'eins ä\r\nzwei\n');
    assert.deepEqual(parts(), []);
    assert.deepEqual(lines('open').map((d) => [d.path, d.size]), [[p('a.sh'), 14]]);
    assert.deepEqual(lines('upload').map((d) => [d.path, d.replaced]), [[p('a.sh'), true]]);
    assert.ok(!JSON.stringify(log).includes('eins') && !JSON.stringify(log).includes('geheim'));
  });

  it('to nothing at all, and from nothing', async () => {
    fs.writeFileSync(p('leer'), '');
    const t = await show('leer');
    assert.equal(t.text, '');
    await save(t, 'x');
    await save(await show('leer'), '');
    assert.equal(fs.statSync(p('leer')).size, 0);
  });

  it('saved again and again: each answer brings the stamp for the next', async () => {
    fs.writeFileSync(p('a'), '0');
    fs.chmodSync(p('a'), 0o444);
    const t = await show('a');
    assert.equal(t.locked, true, 'the page asks');
    for (const v of ['1', '2', '3']) t.stamp = (await save(t, v)).stamp;
    assert.equal(fs.readFileSync(p('a'), 'utf8'), '3');
    assert.equal(fs.statSync(p('a')).mode & 0o777, 0o444);
    assert.equal(inBin().length, 3);
    await act({ op: 'upload', dir: t.dir, id: t.id, size: TEXT_MAX + 1, taken: 'replace', stamp: t.stamp }, 413);
  });

  it('no UTF-8: each byte as a character, and the same bytes back', async () => {
    const old = Buffer.from([0x67, 0x72, 0xfc, 0xdf, 0x65, 0x0a]);
    fs.writeFileSync(p('alt.txt'), old);
    const t = await show('alt.txt');
    assert.deepEqual([t.text, t.latin1], ['grüße\n', true]);
    await save(t, Buffer.from(t.text, 'latin1'));
    assert.ok(fs.readFileSync(p('alt.txt')).equals(old));
  });

  it('what is no text or too much is not opened', async () => {
    fs.writeFileSync(p('bild'), Buffer.from([1, 0, 2]));
    fs.writeFileSync(p('viel'), 'x'.repeat(TEXT_MAX + 1));
    fs.writeFileSync(p('gerade'), 'x'.repeat(TEXT_MAX));
    fs.mkdirSync(p('ordner'));
    execFileSync('mkfifo', [p('rohr')]);
    for (const [n, status, code] of [['bild', 409, 'no_text'], ['viel', 413, 'too_large'], ['ordner', 409, 'not_file'], ['rohr', 409, 'not_file'], ['weg', 404, 'not_found']]) assert.equal((await show(n, status)).error, code, n);
    assert.equal((await show('gerade')).text.length, TEXT_MAX);
    assert.equal(lines('open').length, 1, 'only what was shown');
  });

  it('a link: the file it leads to is shown, named and saved; the link stays one', async () => {
    fs.mkdirSync(p('echt'));
    fs.writeFileSync(p('echt', 'conf'), 'alt');
    fs.symlinkSync('echt/conf', p('l'));
    const t = await show('l');
    assert.deepEqual([t.path, t.dir, t.id], [p('echt', 'conf'), id(p('echt')), id('conf')]);
    await save(t, 'neu');
    assert.equal(fs.readlinkSync(p('l')), 'echt/conf');
    assert.equal(fs.readFileSync(p('echt', 'conf'), 'utf8'), 'neu');
    assert.equal(lines('open')[0].path, p('echt', 'conf'));
  });

  it('the list tells how many names a file has', async () => {
    fs.writeFileSync(p('a'), 'x'); fs.linkSync(p('a'), p('b')); fs.linkSync(p('a'), p('4 c')); fs.writeFileSync(p('allein'), 'x'); fs.mkdirSync(p('ordner')); fs.mkdirSync(p('ordner', 'x'));
    const { entries } = await act({ op: 'list', dir: id(home) });
    assert.deepEqual(Object.fromEntries(entries.map((e) => [e.name, e.links])), { a: 3, b: 3, '4 c': 3, allein: undefined, ordner: undefined });
  });

  it('a name that is no text', async () => {
    const raw = Buffer.concat([Buffer.from(home + '/'), Buffer.from([0x66, 0xff, 0x2e, 0x74])]);
    fs.writeFileSync(raw, 'alt');
    const t = await act({ op: 'text', dir: id(home), id: Buffer.from([0x66, 0xff, 0x2e, 0x74]).toString('base64url') });
    await save(t, 'neu');
    assert.equal(fs.readFileSync(raw, 'utf8'), 'neu');
    assert.equal(fs.readdirSync(home).filter((f) => f.startsWith('f')).length, 1);
  });

  it('somebody else wrote meanwhile: nothing is saved — also with the same size and time; agreed to what is there now, it is', async () => {
    fs.writeFileSync(p('a'), 'alt1');
    const { atime, mtime } = fs.statSync(p('a'));
    const t = await show('a');
    fs.writeFileSync(p('a'), 'alt2');
    fs.utimesSync(p('a'), atime, mtime);
    const upload = await begin(t, 'meins');
    assert.equal((await act({ op: 'upload_finish', upload }, 409)).error, 'stale');
    assert.equal(fs.readFileSync(p('a'), 'utf8'), 'alt2');
    assert.deepEqual([inBin(), lines('upload')], [[], []], 'not even moved, and nothing to log');
    const now = await show('a');
    assert.equal(now.text, 'alt2');
    // once more somebody writes: what the person agreed to is not what is there
    fs.writeFileSync(p('a'), 'alt3');
    assert.equal((await act({ op: 'upload_finish', upload, stamp: now.stamp }, 409)).error, 'stale');
    await act({ op: 'upload_finish', upload, stamp: (await show('a')).stamp });
    assert.equal(fs.readFileSync(p('a'), 'utf8'), 'meins');
    assert.equal(fs.readFileSync(p('.local/share/Trash/files', inBin()[0]), 'utf8'), 'alt3');
  });

  it('written in the very moment it is replaced: it comes back as it is', async () => {
    fs.writeFileSync(p('a'), 'alt');
    const t = await show('a');
    const upload = await begin(t, 'meins');
    const { put } = w.trash;
    w.trash.put = async function (...a) { fs.writeFileSync(p('a'), 'fremd'); return put.apply(this, a); };
    assert.equal((await act({ op: 'upload_finish', upload }, 409)).error, 'stale');
    assert.equal(fs.readFileSync(p('a'), 'utf8'), 'fremd');
    assert.deepEqual(inBin(), []);
    await act({ op: 'upload_cancel', upload });
    assert.deepEqual(parts(), []);
    assert.equal(fs.readFileSync(p('a'), 'utf8'), 'fremd');
  });

  it('deleted, or something else by now: not saved', async () => {
    for (const change of [() => fs.rmSync(p('a')), () => { fs.rmSync(p('a')); fs.writeFileSync(p('a'), 'x'.repeat(TEXT_MAX + 1)); }]) {
      fs.writeFileSync(p('a'), 'alt');
      const upload = await begin(await show('a'), 'meins');
      change();
      assert.equal((await act({ op: 'upload_finish', upload }, 409)).error, 'stale');
      assert.deepEqual(inBin(), []);
      await act({ op: 'upload_cancel', upload });
    }
    fs.rmSync(p('a'));
    fs.writeFileSync(p('b'), 'fremd');
    fs.symlinkSync('b', p('a'));
    fs.rmSync(p('a'));
    fs.writeFileSync(p('a'), 'fremd');
    const t = await show('a');
    const upload = await begin(t, 'meins');
    fs.rmSync(p('a'));
    fs.symlinkSync('b', p('a'));
    assert.equal((await act({ op: 'upload_finish', upload }, 409)).error, 'exists', 'a link is not followed');
    assert.equal(fs.readFileSync(p('b'), 'utf8'), 'fremd');
  });

  it('a file whose owner cannot be kept is not saved', async () => {
    fs.writeFileSync(p('a'), 'alt');
    const upload = await begin(await show('a'), 'meins');
    const s = w.sftp;
    const { lstat } = s;
    // as if it belonged to somebody else (an account that is not root cannot give it back)
    s.lstat = async (q) => { const a = await lstat.call(s, q); return String(q) === p('a') ? { ...a, uid: a.uid + 1 } : a; };
    const { fsetstat, fstat, openFile } = s;
    let of = null;
    s.openFile = async (q, how, m) => { const h = await openFile.call(s, q, how, m); if (how === 'read') of = String(q) === p('a') ? h : null; return h; };
    s.fstat = async (h) => { const a = await fstat.call(s, h); return h === of ? { ...a, uid: a.uid + 1 } : a; };
    s.fsetstat = async (h, a) => { if (a.uid != null) throw new SftpError('denied'); return fsetstat.call(s, h, a); };
    assert.equal((await act({ op: 'upload_finish', upload }, 409)).error, 'keeps_owner');
    assert.equal(fs.readFileSync(p('a'), 'utf8'), 'alt');
    assert.deepEqual(inBin(), []);
  });

  it('a text exchanged for another file while it is opened is not shown; exchanged while it is saved, it is not replaced', async () => {
    fs.mkdirSync(p('q')); fs.mkdirSync(p('zu'));
    fs.writeFileSync(p('q/x'), 'harmlos'); fs.writeFileSync(p('zu/x'), 'GEHEIM!');
    fs.utimesSync(p('zu/x'), 1e9, 1e9);
    const text = (status) => act({ op: 'text', dir: id(p('q')), id: id('x') }, status);
    const swap = () => { fs.renameSync(p('q/x'), p('q/weg')); fs.symlinkSync(p('zu/x'), p('q/x')); };
    const back = () => { fs.rmSync(p('q/x')); fs.renameSync(p('q/weg'), p('q/x')); };
    const t = await text();
    const s = w.sftp;
    const { openFile } = s;
    const trap = (again) => { s.openFile = async (q, how, m) => { if (String(q) !== p('q/x') || how !== 'read') return openFile.call(s, q, how, m); swap(); const h = await openFile.call(s, q, how, m); if (again) back(); return h; }; };
    for (const again of [false, true]) {
      trap(again);
      const r = await text(409);
      assert.equal(r.error, 'changed');
      assert.ok(!JSON.stringify(r).includes('GEHEIM'));
      if (!again) back();
    }
    s.openFile = openFile;
    const upload = await begin(t, 'neu');
    trap(true);
    assert.equal((await act({ op: 'upload_finish', upload }, 409)).error, 'stale');
    s.openFile = openFile;
    assert.deepEqual([fs.readFileSync(p('q/x'), 'utf8'), fs.readFileSync(p('zu/x'), 'utf8')], ['harmlos', 'GEHEIM!']);
    await act({ op: 'upload_finish', upload });
    assert.equal(fs.readFileSync(p('q/x'), 'utf8'), 'neu');
    // where others may write, the unfinished text does not lie either
    fs.chmodSync(p('q'), 0o777);
    const u = await begin(await text(), 'noch neuer');
    assert.deepEqual(fs.readdirSync(p('q')).filter((f) => f.startsWith('.gc-')), []);
    await act({ op: 'upload_finish', upload: u });
    assert.equal(fs.readFileSync(p('q/x'), 'utf8'), 'noch neuer');
  });

  it('only looking: shown, not saved; what the page sends is checked', async () => {
    fs.writeFileSync(p('a'), 'alt');
    const t = await show('a');
    for (const bad of [{ stamp: 'x' }, { stamp: 5 }, { stamp: t.stamp.toUpperCase() }, { taken: 'both' }, { taken: undefined }, { id: '..' }, { id: id('a/b') }]) await act({ op: 'upload', dir: t.dir, id: t.id, size: 1, taken: 'replace', stamp: t.stamp, ...bad }, 400);
    // agreeing to something is only possible for a text
    const { upload } = await act({ op: 'upload', dir: id(home), name: 'a', size: 0, taken: 'replace' });
    await act({ op: 'upload_finish', upload, stamp: t.stamp }, 400);
    await act({ op: 'upload_cancel', upload });
    w.close(); await w.ending; await device.idle();
    w = area({ write: false });
    await act({ op: 'start' });
    assert.equal((await show('a')).text, 'alt');
    assert.equal((await act({ op: 'upload', dir: t.dir, id: t.id, size: 1, taken: 'replace', stamp: t.stamp }, 403)).error, 'read_only');
  });
});
