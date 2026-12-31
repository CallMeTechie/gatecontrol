'use strict';

// Traps of other accounts in the file area (docs/feature-ssh-files.md „Fallen“): SFTP knows only paths, and whoever may
// write in a folder can swap an entry between two requests for a link to somewhere else. Here the test does it itself, at the
// worst moment, in a folder of its own. `privat` is what must stay as it is.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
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
const { Trash } = require('../src/services/remote/files/trash');
const mounts = require('../src/services/remote/files/mounts');
const owners = require('../src/services/remote/files/owners');
const { handlers } = require('../src/routes/remoteFiles');

const id = (s) => Buffer.from(s).toString('base64url');
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

describe('traps of others', { skip: real.skip }, () => {
  let home, device, w, log, app;
  const p = (...a) => path.join(home, ...a);
  const act = async (body, status = 200) => { const r = await supertest(app).post('/x/do').send(body); assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
  const make = (tree, at = home) => { for (const [k, v] of Object.entries(tree)) { if (typeof v === 'object' && !Buffer.isBuffer(v)) { fs.mkdirSync(path.join(at, k)); make(v, path.join(at, k)); } else fs.writeFileSync(path.join(at, k), v); } };
  const all = (d) => fs.readdirSync(d, { recursive: true }).map(String).sort();
  const mode = (...a) => (fs.lstatSync(p(...a)).mode & 0o7777).toString(8);
  const old = (q) => fs.utimesSync(q, 1, 1);
  const PART = `.gc-${'a'.repeat(24)}.part`;
  /** `q` becomes a link to `to`; what it was lies beside it. */
  const swap = (q, to) => { fs.renameSync(q, q + '-weg'); fs.symlinkSync(to, q); };
  async function paste(names, to, o = {}, taken = null) {
    const { job } = await act({ op: 'paste', dir: id(p(o.from || '.')), ids: names.map(id), to: id(p(to)), ...o.send });
    for (let i = 0; i < 400; i++) { const r = await act({ op: 'paste_go', job, answer: taken ? { taken } : null }); if (r.state === 'done') return r; if (r.state === 'ask' && !taken) throw new Error('asked'); }
    throw new Error('no end');
  }

  before(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-traps-')));
    device = await bridge.start({ cwd: home });
    const h = handlers({ workspaceOf: () => w, personOf: () => 1, csrf: (req, res, next) => next() });
    app = express();
    app.use(express.json());
    app.post('/x/do', h.act);
    app.put('/x/upload/:id', h.part);
  });
  const area = (o = {}) => { const mine = log; return new Workspace({ person: 1, account: 'demo', write: true, connect: () => device.connect(), audit: (a, d) => mine.push([a, d]), ...o }); };
  const again = async (o) => { if (w) { w.close(); await w.ending; await device.idle(); } w = area(o); await act({ op: 'start' }); };
  beforeEach(async () => {
    if (w) { w.close(); await w.ending; await device.idle(); w = null; }
    for (const f of fs.readdirSync(home)) fs.rmSync(p(f), { recursive: true, force: true });
    log = [];
    make({ privat: { a: 'a', b: 'b', tief: { x: 'x' } }, offen: {} });
    fs.chmodSync(p('offen'), 0o777); // others may write here
    await again();
  });
  after(async () => { if (w) { w.close(); await w.ending; await device.idle(); } if (device) await device.stop(); fs.rmSync(home, { recursive: true, force: true }); });
  const untouched = () => { assert.deepEqual(all(p('privat')), ['a', 'b', 'tief', 'tief/x']); assert.equal(mode('privat'), '755'); };

  it('looking at a folder removes no folder, whatever it is called, and nothing behind a link', async () => {
    for (const write of [true, false]) {
      await again({ write });
      make({ [PART]: { alt: 'alt' } }, p('offen'));
      old(p('offen', PART));
      const s = w.sftp;
      const { list } = s;
      // listed as an old folder, a link when it is looked at next
      s.list = async (q, o) => { const r = await list.call(s, q, o); if (String(q) === p('offen')) { s.list = list; swap(p('offen', PART), p('privat')); } return r; };
      const { entries } = await act({ op: 'list', dir: id(p('offen')) });
      await wait(100);
      untouched();
      assert.ok(entries.some((e) => e.name === PART), 'shown: the person can delete it');
      fs.rmSync(p('offen', PART)); fs.renameSync(p('offen', PART + '-weg'), p('offen', PART));
      await act({ op: 'list', dir: id(p('offen')) });
      await wait(50);
      assert.deepEqual(all(p('offen')), [PART, PART + '/alt']);
      fs.rmSync(p('offen', PART), { recursive: true });
    }
  });

  it('„Nur lesen“ removes nothing at all, not even an old part of an upload', async () => {
    make({ [PART]: 'x' }, p('offen'));
    old(p('offen', PART));
    await again({ write: false });
    assert.deepEqual((await act({ op: 'list', dir: id(p('offen')) })).entries, []);
    await wait(50);
    assert.ok(fs.existsSync(p('offen', PART)));
    await again();
    await act({ op: 'list', dir: id(p('offen')) });
    await wait(50);
    assert.ok(!fs.existsSync(p('offen', PART)));
  });

  it('nothing is made where others may write: not a copy, not an upload; stopped, what is there now stays', async () => {
    make({ q: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, 'q'])) });
    const s = w.sftp;
    const seen = [];
    for (const k of ['mkdir', 'openFile']) { const f = s[k]; s[k] = (q, ...a) => { if (String(q).includes('.gc-') && !String(q).includes('.trashinfo')) seen.push(String(q)); return f.call(s, q, ...a); }; }
    await paste(['q'], 'offen');
    assert.equal(all(p('offen')).length, 31);
    const { upload } = await act({ op: 'upload', dir: id(p('offen')), name: 'u', size: 1 });
    await act({ op: 'upload_cancel', upload });
    assert.ok(seen.length > 30 && seen.every((q) => q.startsWith(p('.local/share/Trash/'))), seen[0]);
    untouched();
  });

  it('no bin: beside its place only where nobody else may write, else not at all', async () => {
    make({ q: { a: 'a' }, zu: {} });
    w.trash.workplace = async () => null;
    assert.deepEqual((await paste(['q'], 'offen')).failed.map((f) => f.code), ['no_place']);
    assert.deepEqual(all(p('offen')), []);
    assert.deepEqual((await paste(['q'], 'zu')).failed, []);
    assert.deepEqual(all(p('zu')), ['q', 'q/a']);
    // an upload there is written through its handle, but cannot go on over a new connection
    const { upload } = await act({ op: 'upload', dir: id(p('offen')), name: 'u', size: 1 });
    assert.equal(w.uploads.get(upload).stuck, true);
    await act({ op: 'upload_cancel', upload });
    // a folder that can be swapped above it is not closed either
    fs.mkdirSync(p('offen', 'innen'), { mode: 0o755 });
    assert.equal(await w.trash.isPrivate(Buffer.from(p('offen', 'innen'))), false);
    assert.equal(await w.trash.isPrivate(Buffer.from(p('zu'))), true);
  });

  it('deleting for good without a bin: a folder only where nobody else may write', async () => {
    make({ voll: { a: 'a' }, leer: {}, datei: 'x' }, p('offen'));
    make({ zu: { voll: { a: { b: 'b' } } } });
    w.trash.put = async () => { throw new SftpError('no_trash'); };
    w.trash.root = false;
    const gone = async (dir, n) => (await act({ op: 'remove', dir: id(p(dir)), ids: [id(n)], forever: true })).failed.map((f) => f.code);
    assert.deepEqual([await gone('offen', 'voll'), await gone('offen', 'leer'), await gone('offen', 'datei'), await gone('zu', 'voll')], [['no_place'], [], [], []]);
    assert.deepEqual([all(p('offen')), all(p('zu'))], [['voll', 'voll/a'], []]);
  });

  it('a folder of somebody else is emptied in the closed one: a link swapped in goes itself', async () => {
    make({ korb: { ding: { fremd: { u: { x: 'x' }, v: { y: 'y' }, f: 'f' }, mein: { z: 'z' } } } });
    fs.chmodSync(p('korb'), 0o700);
    const s = w.sftp;
    const t = new Trash(s, { home: Buffer.from(home), uid: process.getuid(), root: false });
    const { lstat, list, rename } = s;
    let swapped = false;
    const trap = () => { if (!swapped) { swapped = true; swap(p('korb/ding/fremd/u'), p('privat')); fs.renameSync(p('korb/ding/fremd/u-weg'), p('offen/weg')); } };
    // the moment after its parent was listed, whatever comes next
    s.lstat = async (q) => { const a = await lstat.call(s, q); return String(q).endsWith('/fremd') ? { ...a, uid: a.uid + 1 } : a; };
    s.list = async (q, o) => { if (String(q).endsWith('/u')) trap(); return list.call(s, q, o); };
    s.rename = async (a, b) => { if (String(a).endsWith('/u')) trap(); return rename.call(s, a, b); };
    await t.clear(Buffer.from(p('korb/ding')), { top: Buffer.from(p('korb')) });
    assert.ok(swapped);
    untouched();
    assert.deepEqual(all(p('korb')), []);
  });

  it('a folder swapped while it is copied: nothing of it is copied; one put there for a moment: its owner only', async () => {
    make({ q: { u: { x: 'x' }, y: 'y' } });
    // a folder of root that nobody else can write in is trusted: here it is somebody's
    if (process.getuid() === 0) for (const f of ['q', 'q/u', 'q/u/x', 'q/y']) fs.chownSync(p(f), 1234, 1234);
    const s = w.sftp;
    const { list } = s;
    make({ flach: { g: 'g' } });
    if (process.getuid() === 0) for (const f of ['flach', 'flach/g']) fs.chownSync(p(f), 1234, 1234);
    s.list = async (q, o) => { if (String(q).endsWith('/u')) { s.list = list; swap(p('q/u'), p('flach')); } return list.call(s, q, o); };
    assert.deepEqual((await paste(['q'], 'offen')).failed.map((f) => f.code), ['changed']);
    assert.deepEqual(all(p('offen')), []);
    fs.rmSync(p('q/u')); fs.renameSync(p('q/u-weg'), p('q/u'));
    // there and back again before anybody asks for the real path: what gives it away is whose the entries are
    const { fstat } = s;
    s.list = async (q, o) => { const r = await list.call(s, q, o); if (String(q).endsWith('/u')) for (const e of r.entries) e.attrs = { ...e.attrs, uid: e.attrs.uid + 1 }; return r; };
    s.fstat = async (h) => { const a = await fstat.call(s, h); return h === s.of ? { ...a, uid: a.uid + 1 } : a; };
    const { openFile, lstat } = s;
    s.lstat = async (q) => { const a = await lstat.call(s, q); return String(q).endsWith('/u/x') ? { ...a, uid: a.uid + 1 } : a; };
    s.openFile = async (q, how, m) => { const h = await openFile.call(s, q, how, m); if (how === 'read' && String(q).endsWith('/u/x')) s.of = h; return h; };
    s.fsetstat = ((f) => async (h, a) => (a.uid != null ? undefined : f.call(s, h, a)))(s.fsetstat); // as root: not really given away
    const r = await paste(['q'], 'offen');
    assert.deepEqual([r.failed, r.tight], [[], 1]);
    assert.deepEqual([mode('offen/q/u/x'), mode('offen/q/y')], ['600', '644']);
    assert.equal(log.at(-1)[1].tight, 1);
  });

  it('a file swapped while it is opened is neither copied nor downloaded, whether the link is still there or gone again', async () => {
    make({ q: { x: 'harmlos' }, zu: { x: 'GEHEIM!' } }); // as long as the other: only its time tells
    fs.utimesSync(p('zu/x'), 1e9, 1e9);
    const s = w.sftp;
    const { openFile } = s;
    for (const back of [false, true]) {
      const trap = async (q, how, m) => {
        if (String(q) !== p('q/x') || how !== 'read') return openFile.call(s, q, how, m);
        swap(p('q/x'), p('zu/x'));
        const h = await openFile.call(s, q, how, m);
        if (back) { fs.rmSync(p('q/x')); fs.renameSync(p('q/x-weg'), p('q/x')); }
        return h;
      };
      s.openFile = trap;
      assert.deepEqual((await paste(['q'], 'offen')).failed.map((f) => f.code), ['changed'], String(back));
      if (!back) { fs.rmSync(p('q/x')); fs.renameSync(p('q/x-weg'), p('q/x')); }
      await assert.rejects(w.download(id(p('q')), id('x')), (e) => e.code === 'changed');
      if (!back) { fs.rmSync(p('q/x')); fs.renameSync(p('q/x-weg'), p('q/x')); }
      s.openFile = openFile;
      assert.deepEqual(all(p('offen')), []);
    }
    // the folder above it is the link: at the path lies the very file that is open
    s.openFile = async (q, how, m) => { if (String(q) === p('q/x') && how === 'read') swap(p('q'), p('zu')); return openFile.call(s, q, how, m); };
    await assert.rejects(w.download(id(p('q')), id('x')), (e) => e.code === 'changed');
    fs.rmSync(p('q')); fs.renameSync(p('q-weg'), p('q'));
    s.openFile = openFile;
    // other rights than in the list: another file
    const { list } = s;
    s.list = async (q, o) => { const r = await list.call(s, q, o); if (String(q) === p('q')) for (const e of r.entries) e.attrs = { ...e.attrs, mode: e.attrs.mode ^ 0o040 }; return r; };
    assert.deepEqual((await paste(['q'], 'offen')).failed.map((f) => f.code), ['changed']);
  });

  it('a file that grows all the time is copied and downloaded, as far as it was', async () => {
    make({ log: 'a'.repeat(1000) });
    const s = w.sftp;
    // it grew between the first look at the open file and the last
    const { fstat, openFile } = s;
    let n = 0;
    s.openFile = async (q, how, m) => { if (how === 'read') n = 0; return openFile.call(s, q, how, m); };
    s.fstat = async (h) => { const a = await fstat.call(s, h); return n++ ? a : { ...a, size: a.size - 3, mtime: a.mtime - 1 }; };
    for (let i = 0; i < 5; i++) assert.deepEqual((await paste(['log'], 'offen', {}, 'both')).failed, []);
    assert.deepEqual(fs.readdirSync(p('offen')).map((f) => fs.statSync(p('offen', f)).size), [1000, 1000, 1000, 1000, 1000]);
    const d = await w.download(id(home), id('log'));
    assert.equal(d.size, 1000);
    await d.close();
  });

  it('the folder it goes to is swapped at the end: nothing lands behind the link, the old one is not lost', async () => {
    // before anything moved; while the old one goes into the bin; when it lies there
    for (const [when, code] of [[2, 'moved'], [3, 'not_found'], [4, 'moved']]) {
      make({ x: 'neu', ziel: { x: 'alt' } });
      const s = w.sftp;
      const { realpath } = s;
      let n = 0;
      s.realpath = async (q) => { if (String(q) === p('ziel') && ++n === when) swap(p('ziel'), p('privat')); return realpath.call(s, q); };
      assert.deepEqual((await paste(['x'], 'ziel', {}, 'replace')).failed.map((f) => f.code), [code], String(when));
      untouched();
      if (when < 4) assert.equal(fs.readFileSync(p('ziel-weg/x'), 'utf8'), 'alt');
      else assert.equal(fs.readFileSync(log.find(([a]) => a === 'replace_broken')[1].in_bin, 'utf8'), 'alt', 'and the log says where');
      s.realpath = realpath;
      for (const f of ['x', 'ziel', 'ziel-weg']) fs.rmSync(p(f), { recursive: true });
    }
  });

  it('broken off in the gap: the next connection brings the old one back before anybody looks', async () => {
    make({ q: { x: 'neu' }, z: { q: { wichtig: 'alt' } } });
    const s = w.sftp;
    const { rename } = s;
    s.rename = async (a, b) => { if (String(a).endsWith('.part')) { w.client.end(); await wait(50); } return rename.call(s, a, b); };
    const { job } = await act({ op: 'paste', dir: id(home), ids: [id('q')], to: id(p('z')), taken: 'replace' });
    let r;
    do r = await act({ op: 'paste_go', job }); while (r.state !== 'done');
    assert.equal(r.error, 'closed');
    const { entries } = await act({ op: 'list', dir: id(p('z')) });
    assert.deepEqual(entries.map((e) => e.name), ['q']);
    assert.deepEqual(all(p('z')), ['q', 'q/wichtig']);
    assert.ok(log.some(([a, d]) => a === 'restore' && d.path === p('z/q')));
    for (let i = 0; i < 300 && w.uploads.size; i++) await wait(10);
    assert.deepEqual(all(home).filter((f) => f.endsWith('.part')), []);
  });

  it('broken off with much to clear away: the old one is back at once, the rest goes afterwards', async () => {
    make({ q: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`x${i}`, 'n'])), z: { q: { wichtig: 'alt' } } });
    const s = w.sftp;
    const { rename } = s;
    s.rename = async (a, b) => { if (String(a).endsWith('.part')) { w.client.end(); await wait(50); } return rename.call(s, a, b); };
    const { job } = await act({ op: 'paste', dir: id(home), ids: [id('q')], to: id(p('z')), taken: 'replace' });
    while ((await act({ op: 'paste_go', job })).state !== 'done');
    const cleared = [];
    const { clear } = Object.getPrototypeOf(w.trash);
    let go;
    const held = new Promise((r) => { go = r; });
    Object.getPrototypeOf(w.trash).clear = async function (...a) { cleared.push(fs.existsSync(p('z/q/wichtig'))); await held; return clear.apply(this, a); };
    try {
      const began = Date.now();
      assert.deepEqual((await act({ op: 'list', dir: id(p('z')) })).entries.map((e) => e.name), ['q']);
      assert.ok(Date.now() - began < 2000, 'nobody waits for the clearing');
      for (let i = 0; i < 100 && !cleared.length; i++) await wait(10);
      assert.deepEqual(cleared, [true], 'it began when the old one was back');
      go();
      for (let i = 0; i < 300 && w.uploads.size; i++) await wait(10);
      assert.deepEqual(all(home).filter((f) => f.includes('.part')), []);
    } finally { Object.getPrototypeOf(w.trash).clear = clear; go(); }
  });

  it('it looks like one file system and is none: replacing works all the same', async () => {
    make({ x: 'neu', n: { x: 'alt' } });
    const s = w.sftp;
    const { rename } = s;
    s.rename = async (a, b) => { if (String(a) === p('x') && String(b) === p('n/x')) throw new SftpError('failure'); return rename.call(s, a, b); };
    const r = await paste(['x'], 'n', { send: { move: true } }, 'replace');
    assert.deepEqual([r.failed, r.done.length], [[], 1]);
    assert.equal(fs.readFileSync(p('n/x'), 'utf8'), 'neu');
    assert.ok(!fs.existsSync(p('x')));
  });

  it('the same folder by another path (bind mount) is the same folder', async () => {
    make({ x: 'x', bind: {}, o: { tief: {} } });
    const { read } = mounts;
    mounts.read = async () => [{ dev: '1', root: Buffer.from('/'), at: Buffer.from('/') }, { dev: '1', root: Buffer.from(home), at: Buffer.from(p('bind')) }];
    try {
      assert.deepEqual((await paste(['x'], 'bind', { send: { move: true } })).failed.map((f) => f.code), ['same_place']);
      make({ o: { tief: {} } }, p('bind'));
      assert.deepEqual((await paste(['o'], 'bind/o/tief')).failed.map((f) => f.code), ['into_itself']);
    } finally { mounts.read = read; }
  });

  it('a file that names no size and does not end is no copy; a full disk is called one', async () => {
    make({ x: '' , voll: 'v'.repeat(100) });
    const s = w.sftp;
    const { contents, space, copyData, writeAll } = s;
    const block = Buffer.alloc(1024 * 1024);
    s.contents = async function* (h, o) { if (String(o && o.window) !== 'undefined') { yield* contents.call(s, h, o); return; } for (let i = 0; i < 18; i++) yield block; };
    mounts.read = ((f) => async () => { mounts.read = f; return null; })(mounts.read);
    const r = await paste(['x'], 'offen');
    assert.deepEqual(r.failed.map((f) => f.code), ['not_file']);
    s.contents = contents;
    s.copyData = s.writeAll = async () => { throw new SftpError('failure'); };
    let n = 0;
    s.space = async (q) => ({ ...await space.call(s, q), ...(++n > 3 ? { free: 0 } : {}) });
    const v = await paste(['voll'], 'offen');
    assert.ok(['no_space'].includes(v.failed[0].code), v.failed[0].code);
    Object.assign(s, { space, copyData, writeAll });
  });

  it('a copy that waits for an answer takes no place of the transfers', async () => {
    make({ a: 'a', b: 'b', n: { a: 'x' } });
    const first = await act({ op: 'paste', dir: id(home), ids: [id('a')], to: id(p('n')) });
    let r;
    do r = await act({ op: 'paste_go', job: first.job }); while (r.state === 'run');
    assert.equal(r.state, 'ask');
    assert.equal(w.transfers, 0);
    const others = [w._transfer(), w._transfer()];
    assert.equal((await act({ op: 'paste_go', job: first.job, answer: { taken: 'both' } }, 429)).error, 'busy');
    others.forEach((f) => f());
    do r = await act({ op: 'paste_go', job: first.job, answer: { taken: 'both' } }); while (r.state !== 'done');
    assert.equal(fs.readFileSync(p('n/a (2)'), 'utf8'), 'a');
    assert.equal(w.transfers, 0);
  });

  it('who we are is said by the device, not by whose the home is', async () => {
    assert.equal(await owners.whoami(w.sftp), process.getuid());
    assert.equal(w.trash.root, process.getuid() === 0);
  });
});
