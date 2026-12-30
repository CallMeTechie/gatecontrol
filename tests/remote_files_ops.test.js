'use strict';

// Paths, folders, the bin, uploads and downloads of the file area (services/remote/files, docs/feature-ssh-files.md)
// against the real sftp-server of OpenSSH.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const real = require('./helpers/sftpServer');
const { fakeDevice } = require('./helpers/fakeDevice');
const { Sftp } = require('../src/services/remote/files/sftp');
const paths = require('../src/services/remote/files/paths');
const folder = require('../src/services/remote/files/folder');
const { Trash, escapePath, unescapePath } = require('../src/services/remote/files/trash');
const { Upload, download, SIZE_MAX } = require('../src/services/remote/files/transfer');

const code = (c) => (e) => e.code === c;
const text = async (d) => { const p = []; for await (const x of d.body) p.push(x); return Buffer.concat(p).toString(); };
const day = 86400000;

describe('paths', () => {
  it('takes absolute paths without tricks only', () => {
    for (const p of ['/', '/a', '/a/b c', '/ü']) assert.equal(paths.absolute(p).toString(), p);
    for (const p of ['', 'a', '/a/', '//a', '/a/../b', '/./a', '/a\0', null, '/' + 'x'.repeat(5000)]) assert.throws(() => paths.absolute(p), code('invalid'));
    for (const n of ['', '.', '..', 'a/b', 'a\0', 'x'.repeat(256)]) assert.throws(() => paths.name(n), code('invalid'));
  });
  it('keeps names that are not UTF-8', () => {
    const raw = Buffer.from([0x61, 0xff]);
    assert.ok(paths.nameOfId(paths.idOf(raw)).equals(raw));
    for (const id of ['', '..', paths.idOf(Buffer.from('../x')), paths.idOf(Buffer.from('..')), 'a+b', 'YQ==']) assert.throws(() => paths.nameOfId(id), code('invalid'));
    assert.ok(unescapePath(escapePath(raw)).equals(raw));
    assert.equal(escapePath(Buffer.from('/a b%/ü')), '/a%20b%25/%C3%BC');
  });
  it('knows what must not be deleted by a click', () => {
    assert.equal(paths.danger('/'), 'root');
    assert.equal(paths.danger('/etc'), 'system');
    assert.equal(paths.danger('/etc/hosts'), null);
    assert.equal(paths.isInside('/ab', '/a'), false);
    assert.equal(paths.isInside('/a/b', '/a'), true);
  });
});

describe('what takes a device down (on a device that is not real)', () => {
  it('/ can neither be put away nor deleted, a system folder not renamed', async () => {
    const d = fakeDevice();
    const t = new Trash(d, { home: '/root', root: true });
    await assert.rejects(t.put('/'), code('invalid'));
    await assert.rejects(t.deleteForever('/'), code('invalid'));
    for (const f of ['/', '/etc', '/usr/lib']) await assert.rejects(folder.rename(d, f, 'x'), code('system'));
    assert.deepEqual(d.changes, []);
  });
});

describe('the file area', { skip: real.skip }, () => {
  let home, s, child, trash;
  const p = (...a) => path.join(home, ...a);
  before(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-files-')));
    const r = real.start({ cwd: home });
    child = r.child;
    s = await Sftp.open(r.stream);
  });
  beforeEach(() => {
    for (const f of fs.readdirSync(home)) fs.rmSync(p(f), { recursive: true, force: true });
    trash = new Trash(s, { home });
  });
  after(() => { s.close(); child.kill(); fs.rmSync(home, { recursive: true, force: true }); });

  describe('folders', () => {
    it('lists links with their target and leaves uploads out', async () => {
      fs.mkdirSync(p('sub'));
      fs.writeFileSync(p('f'), 'x');
      fs.symlinkSync('sub', p('to-sub'));
      fs.symlinkSync('gone', p('to-gone'));
      fs.writeFileSync(p(`.gc-${'a'.repeat(24)}.part`), '');
      fs.writeFileSync(p(`.gc-${'b'.repeat(24)}.part`), '');
      fs.utimesSync(p(`.gc-${'b'.repeat(24)}.part`), 1, 1);
      const r = await folder.read(s, home);
      assert.deepEqual(r.entries.map((e) => e.name).sort(), ['f', 'sub', 'to-gone', 'to-sub']);
      assert.deepEqual(r.entries.find((e) => e.name === 'to-sub').link, { target: 'sub', type: 'dir' });
      assert.deepEqual(r.entries.find((e) => e.name === 'to-gone').link, { target: 'gone', type: null });
      assert.ok(r.space.free > 0);
      assert.ok(fs.existsSync(p(`.gc-${'a'.repeat(24)}.part`)));
      assert.ok(!fs.existsSync(p(`.gc-${'b'.repeat(24)}.part`)), 'a day old: removed');
    });
    it('new folder and rename never replace', async () => {
      await folder.create(s, home, 'neu');
      await assert.rejects(folder.create(s, home, 'neu'), code('exists'));
      fs.writeFileSync(p('a'), 'a');
      await assert.rejects(folder.rename(s, p('a'), 'neu'), code('exists'));
      await folder.rename(s, p('a'), 'b');
      assert.equal(fs.readFileSync(p('b'), 'utf8'), 'a');
      await assert.rejects(folder.rename(s, p('b'), '../b'), code('invalid'));
    });
  });

  describe('the bin', () => {
    it('puts away, lists, restores — with everything in it', async () => {
      fs.mkdirSync(p('ordner', 'tief'), { recursive: true });
      fs.writeFileSync(p('ordner', 'tief', 'x'), '1', { mode: 0o640 });
      const r = await trash.put(p('ordner'));
      assert.ok(!fs.existsSync(p('ordner')));
      for (const d of ['', 'files', 'info']) assert.equal(fs.statSync(p('.local/share/Trash', d)).mode & 0o777, 0o700);
      const { items } = await trash.list(r.bin);
      assert.equal(items.length, 1);
      assert.equal(items[0].path.toString(), p('ordner'));
      assert.equal(items[0].own, true);
      assert.ok(Math.abs(Date.now() - items[0].at) < 5000);
      await trash.restore(r.bin, r.id);
      assert.equal(fs.statSync(p('ordner', 'tief', 'x')).mode & 0o777, 0o640);
      assert.deepEqual(fs.readdirSync(p('.local/share/Trash/info')), []);
    });
    it('the same name twice, very long and odd names', async () => {
      const long = 'ü'.repeat(125);
      for (const n of ['a', long, 'x\ny']) for (const c of ['1', '2']) { fs.writeFileSync(p(n), c); await trash.put(p(n)); }
      const bin = await trash.binOf(home);
      const { items } = await trash.list(bin);
      assert.equal(items.length, 6);
      const a = items.filter((i) => i.name.toString() === 'a');
      await trash.restore(bin, a[0].id);
      await assert.rejects(trash.restore(bin, a[1].id), code('exists'));
      assert.equal(items.filter((i) => i.name.toString() === long).length, 2);
    });
    it('a link goes, what it points to stays', async () => {
      fs.mkdirSync(p('ziel'));
      fs.writeFileSync(p('ziel', 'x'), 'x');
      fs.symlinkSync(p('ziel'), p('link'));
      fs.mkdirSync(p('o'));
      fs.symlinkSync('../ziel', p('o', 'l'));
      await trash.deleteForever(p('link'));
      await trash.deleteForever(p('o'));
      assert.ok(fs.existsSync(p('ziel', 'x')));
      assert.ok(!fs.existsSync(p('o')));
      assert.equal((await trash.list(await trash.binOf(home))).items.length, 0);
    });
    it('removes only its own entries by itself, and only after 30 days', async () => {
      const now = Date.now();
      for (const [n, days] of [['alt', 31], ['neu', 29]]) { fs.writeFileSync(p(n), n); await trash.put(p(n), new Date(now - days * day)); }
      const bin = await trash.binOf(home);
      fs.writeFileSync(p('.local/share/Trash/files/fremd'), '');
      fs.writeFileSync(p('.local/share/Trash/info/fremd.trashinfo'), '[Trash Info]\nPath=/x\nDeletionDate=2001-01-01T00:00:00\n');
      fs.writeFileSync(p('.local/share/Trash/files/ohne'), '');
      assert.equal(await trash.sweep(bin, now), 1);
      assert.deepEqual(fs.readdirSync(p('.local/share/Trash/files')).sort(), ['fremd', 'neu', 'ohne']);
      assert.equal(await trash.empty(bin), 3);
    });
    it('does not use a bin others may enter, or a link in its place', async () => {
      fs.writeFileSync(p('a'), '');
      for (const d of ['files', 'info']) fs.mkdirSync(p('.local/share/Trash', d), { recursive: true, mode: 0o700 });
      const bin = p('.local/share/Trash');
      fs.chmodSync(bin, 0o777);
      await assert.rejects(trash.put(p('a')), code('no_trash'));
      await assert.rejects(trash.list(bin), code('no_trash'));
      await assert.rejects(trash.restore(bin, paths.idOf(Buffer.from('a'))), code('no_trash'));
      fs.renameSync(bin, p('woanders'));
      fs.chmodSync(p('woanders'), 0o700);
      fs.symlinkSync(p('woanders'), bin);
      await assert.rejects(trash.put(p('a')), code('no_trash'));
      assert.ok(fs.existsSync(p('a')));
    });
    it('no bin possible: deleting for good still works, with folders that are read-only', async () => {
      fs.writeFileSync(p('.local'), 'a file in the way');
      fs.mkdirSync(p('o', 'zu'), { recursive: true });
      fs.writeFileSync(p('o', 'zu', 'x'), '');
      fs.chmodSync(p('o', 'zu'), 0o500);
      await assert.rejects(trash.put(p('o')), code('no_trash'));
      let n = 0;
      await trash.deleteForever(p('o'), () => { n++; });
      assert.equal(n, 3);
      assert.ok(!fs.existsSync(p('o')));
    });
    it('refuses the bin itself and what holds it', async () => {
      fs.writeFileSync(p('a'), '');
      const { bin } = await trash.put(p('a'));
      await assert.rejects(trash.put(bin), code('in_trash'));
      await assert.rejects(trash.put(p('.local')), code('in_trash'));
      await assert.rejects(trash.put(p('gibtsnicht')), code('not_found'));
    });
  });

  describe('uploads', () => {
    const data = crypto.randomBytes(300000);
    const only = () => fs.readdirSync(home).filter((f) => f.endsWith('.part'));

    it('in parts; the name appears only when all is there', async () => {
      const u = await Upload.start(s, { dir: home, name: 'x.bin', size: data.length });
      assert.equal(fs.statSync(p(only()[0])).mode & 0o777, 0o600);
      assert.equal(await u.append(0, [data.subarray(0, 100000)]), 100000);
      await assert.rejects(u.finish(), (e) => e.code === 'offset' && e.at === 100000);
      await assert.rejects(u.append(0, [data]), (e) => e.code === 'offset' && e.at === 100000);
      assert.ok(!fs.existsSync(p('x.bin')));
      await u.append(100000, [data.subarray(100000)]);
      await u.finish();
      assert.ok(fs.readFileSync(p('x.bin')).equals(data));
      assert.equal(fs.statSync(p('x.bin')).mode & 0o777, 0o644);
      assert.deepEqual(only(), []);
    });
    it('a part that breaks off is sent again, also on a new connection', async () => {
      const u = await Upload.start(s, { dir: home, name: 'x', size: data.length });
      await u.append(0, [data.subarray(0, 1000)]);
      const torn = (async function* () { yield data.subarray(1000, 200000); throw new Error('weg'); })();
      await assert.rejects(u.append(1000, torn), (e) => e.code === 'source' && e.cause.message === 'weg');
      assert.equal(u.at, 1000);
      const r = real.start({ cwd: home });
      const s2 = await Sftp.open(r.stream);
      await u.attach(s2);
      await u.append(1000, [data.subarray(1000)]);
      await u.finish();
      s2.close();
      assert.ok(fs.readFileSync(p('x')).equals(data));
    });
    it('replaces only when asked; the old file goes into the bin, its mode stays', async () => {
      fs.writeFileSync(p('x'), 'alt');
      fs.chmodSync(p('x'), 0o750);
      await assert.rejects(Upload.start(s, { dir: home, name: 'x', size: 3 }), code('exists'));
      const u = await Upload.start(s, { dir: home, name: 'x', size: 3, replace: true, trash });
      await u.append(0, [Buffer.from('neu')]);
      await u.finish();
      assert.equal(fs.readFileSync(p('x'), 'utf8'), 'neu');
      assert.equal(fs.statSync(p('x')).mode & 0o777, 0o750);
      assert.equal(fs.readFileSync(p('.local/share/Trash/files/x'), 'utf8'), 'alt');
    });
    it('a name taken meanwhile is not overwritten', async () => {
      const u = await Upload.start(s, { dir: home, name: 'x', size: 1 });
      await u.append(0, [Buffer.from('a')]);
      fs.writeFileSync(p('x'), 'claude');
      await assert.rejects(u.finish(), code('exists'));
      assert.equal(fs.readFileSync(p('x'), 'utf8'), 'claude');
      await u.cancel();
      assert.deepEqual(only(), []);
    });
    it('limits', async () => {
      await assert.rejects(Upload.start(s, { dir: home, name: 'x', size: SIZE_MAX + 1 }), code('too_large'));
      await assert.rejects(Upload.start(s, { dir: home, name: '../x', size: 1 }), code('invalid'));
      fs.mkdirSync(p('d'));
      await assert.rejects(Upload.start(s, { dir: home, name: 'd', size: 1, replace: true, trash }), code('is_folder'));
      const u = await Upload.start(s, { dir: home, name: 'x', size: 2 });
      await assert.rejects(u.append(0, [Buffer.from('abc')]), code('too_large'));
      const slow = u.append(0, (async function* () { await new Promise((r) => { setTimeout(r, 30); }); yield Buffer.from('ab'); })());
      await assert.rejects(u.append(0, [Buffer.from('ab')]), code('busy'));
      await slow;
      await u.cancel();
      const { free } = await s.space(home);
      if (free < SIZE_MAX) await assert.rejects(Upload.start(s, { dir: home, name: 'x', size: free }), code('no_space'));
      const e = await Upload.start(s, { dir: home, name: 'leer', size: 0 });
      await e.finish();
      assert.equal(fs.statSync(p('leer')).size, 0);
    });
  });

  describe('downloads', () => {
    it('a file, also through a link; nothing else', async () => {
      fs.writeFileSync(p('f'), 'inhalt');
      fs.symlinkSync('f', p('l'));
      const d = await download(s, p('l'));
      assert.equal(d.size, 6);
      assert.equal(d.path.toString(), p('f'));
      assert.equal(await text(d), 'inhalt');
      await assert.rejects(download(s, home), code('not_file'));
      await assert.rejects(download(s, '/dev/null'), code('not_file'));
      await (await download(s, p('f'))).close();
    });
  });
});
