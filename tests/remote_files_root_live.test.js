'use strict';

// The file area as root (docs/feature-ssh-files.md) with real drives, bind mounts and folders of other accounts: only as
// root, in a step of its own in the CI (GC_TEST_FILES_ROOT=required). The sftp-server gets a mount namespace of its own;
// everything lies in one temporary folder, nothing here names a folder of the system.

const { describe, it, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Duplex } = require('node:stream');
const real = require('./helpers/sftpServer');
const { Sftp, SftpError } = require('../src/services/remote/files/sftp');
const paths = require('../src/services/remote/files/paths');
const folder = require('../src/services/remote/files/folder');
const { Trash } = require('../src/services/remote/files/trash');
const { Upload } = require('../src/services/remote/files/transfer');

const required = process.env.GC_TEST_FILES_ROOT === 'required';
const code = (c) => (e) => e.code === c;
const SOMEBODY = 1000;

describe('the file area as root', { skip: required ? false : 'GC_TEST_FILES_ROOT=required, as root' }, () => {
  let dir;
  let s;
  let child;
  let trash;
  const p = (...a) => path.join(dir, ...a);
  const write = async (file, text = 'x') => { const h = await s.openFile(file, 'create', 0o644); await s.write(h, 0, Buffer.from(text)); await s.closeHandle(h); };
  const names = async (d) => (await s.list(d)).entries.map((e) => e.name).sort();

  // the mounts exist for the sftp-server only and are gone with it
  async function open(mount = '') {
    child = spawn('unshare', ['-m', '--propagation', 'private', 'sh', '-ec', `cd "$1"; ${mount}\nexec "$2"`, 'sh', dir, real.bin], { stdio: ['pipe', 'pipe', 'inherit'] });
    child.stdin.on('error', () => {});
    const stream = Duplex.from({ writable: child.stdin, readable: child.stdout });
    stream.on('error', () => {});
    s = await Sftp.open(stream);
    trash = new Trash(s, { home: p('root'), root: true });
  }

  before(() => { assert.equal(process.getuid(), 0, 'as root'); assert.ok(real.bin, 'sftp-server'); });
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-files-root-')));
    fs.chmodSync(dir, 0o755);
    for (const d of ['root', 'demo', 'drive', 'source', 'system']) fs.mkdirSync(p(d));
    fs.chmodSync(p('root'), 0o700);
    fs.chownSync(p('demo'), SOMEBODY, SOMEBODY);
  });
  afterEach(async () => {
    s.close();
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise((r) => { child.once('exit', r); }); }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const list of [true, false]) {
    it(`a drive and a bind mount in a folder stay${list ? '' : ', also when the device does not list its mounts'}`, async () => {
      for (const d of ['a/in/drive', 'b/in/view']) fs.mkdirSync(p('demo', d), { recursive: true });
      fs.writeFileSync(p('source', 'keep'), 'x');
      await open('mount -t tmpfs tmpfs demo/a/in/drive; mount --bind source demo/b/in/view');
      await write(p('demo/a/in/drive/keep'));
      if (!list) { const { openFile } = s; s.openFile = (f, ...a) => (String(f).startsWith('/proc/') ? openFile.call(s, p('gone'), 'read') : openFile.call(s, f, ...a)); }
      for (const [n, at] of [['a', 'in/drive'], ['b', 'in/view']]) {
        await assert.rejects(trash.deleteForever(p('demo', n)), code('mounted'));
        if (list) { assert.deepEqual(await names(p('demo', n, at)), ['keep']); continue; }
        // found only on the way: it is in the bin by then, the drive untouched
        const [i] = (await trash.list(trash.homeBin)).items.filter((x) => x.name.toString() === n);
        const [f] = (await names(p('root/.local/share/Trash/files'))).filter((x) => x.startsWith(n + '.'));
        assert.deepEqual(await names(p('root/.local/share/Trash/files', f, at)), ['keep']);
        await assert.rejects(trash.remove(trash.homeBin, i.id), code('mounted'));
      }
      assert.ok(fs.existsSync(p('source', 'keep')));
    });
  }

  it('a single file with something mounted on it says so, without the list of mounts as well', async () => {
    fs.writeFileSync(p('source', 'keep'), 'x');
    for (const f of ['own', 'demo/in']) { fs.mkdirSync(path.dirname(p(f)), { recursive: true }); fs.writeFileSync(p(f), ''); }
    await open('mount --bind source/keep own; mount --bind source/keep demo/in');
    const { openFile } = s;
    s.openFile = (f, ...a) => (String(f).startsWith('/proc/') ? openFile.call(s, p('gone'), 'read') : openFile.call(s, f, ...a));
    const plain = new Trash(s, { home: p('root') });
    plain.binOf = async () => { throw Object.assign(new Error('no_trash'), { code: 'no_trash' }); };
    for (const f of ['own', 'demo/in', 'demo']) await assert.rejects(plain.deleteForever(p(f)), code('mounted'), f);
    assert.equal(fs.readFileSync(p('source', 'keep'), 'utf8'), 'x');
  });

  it('no bin on a drive whose top folder belongs to somebody else; one on a drive of root', async () => {
    fs.mkdirSync(p('drive2'));
    await open(`mount -t tmpfs -o mode=755,uid=${SOMEBODY} tmpfs drive; mount -t tmpfs -o mode=755 tmpfs drive2`);
    for (const d of ['drive', 'drive2']) await write(p(d, 'f'));
    await assert.rejects(trash.put(p('drive/f')), code('no_trash'));
    await assert.rejects(trash.deleteForever(p('drive/f')), code('no_trash'));
    await assert.rejects(Upload.start(s, { dir: p('drive'), name: 'f', size: 1, replace: true, trash }), code('no_trash'));
    assert.ok((await names(p('drive'))).includes('f'));
    const r = await trash.put(p('drive2/f'));
    assert.equal(r.bin.toString(), p('drive2/.Trash-0'));
    await trash.remove(r.bin, r.id);
  });

  it('restore as root does not land behind a link of somebody else', async () => {
    fs.mkdirSync(p('demo/d'));
    fs.writeFileSync(p('demo/d/x'), 'x');
    await open();
    const r = await trash.put(p('demo/d/x'));
    fs.rmdirSync(p('demo/d'));
    fs.symlinkSync(p('system'), p('demo/d'));
    await assert.rejects(trash.restore(r.bin, r.id), code('moved'));
    assert.deepEqual(fs.readdirSync(p('system')), []);
  });

  it('an upload lies in the closed bin until it is whole; going on never writes through a link', async () => {
    fs.writeFileSync(p('system/secret'), 'secret', { mode: 0o600 });
    await open();
    const u = await Upload.start(s, { dir: p('demo'), name: 'new', size: 4, trash, owner: { uid: SOMEBODY, gid: SOMEBODY } });
    assert.deepEqual(fs.readdirSync(p('demo')), [], 'nothing somebody else could exchange');
    await u.append(0, [Buffer.from('ab')]);
    const part = u.part.toString();
    s.close();
    await open();
    await u.attach(s, trash);
    // left behind for a day — but under way
    fs.utimesSync(part, 1, 1);
    await trash.sweep(trash.homeBin);
    await u.append(2, [Buffer.from('cd')]);
    await u.finish();
    assert.equal(fs.readFileSync(p('demo/new'), 'utf8'), 'abcd');
    assert.equal(fs.statSync(p('demo/new')).uid, SOMEBODY);
    const left = p('root/.local/share/Trash', `.gc-${'a'.repeat(24)}.part`);
    fs.writeFileSync(left, '');
    fs.utimesSync(left, 1, 1);
    await trash.sweep(trash.homeBin);
    assert.ok(!fs.existsSync(left), 'one nobody goes on with is removed');
  });

  it('without a bin an upload works; after a break it goes on only where nobody but root may write', async () => {
    for (const d of ['view', 'open']) fs.mkdirSync(p(d));
    // drive: of somebody else; view: a folder of root behind another mount; open: the same, and everybody may write
    await open(`mount -t tmpfs -o mode=755,uid=${SOMEBODY} tmpfs drive; mount --bind source view; mount -t tmpfs -o mode=755 tmpfs open; mkdir open/a; chmod 777 open/a; mount --bind open/a open/a`);
    for (const [d, goesOn] of [['drive', false], ['view', true], ['open/a', false]]) {
      const u = await Upload.start(s, { dir: p(d), name: 'new', size: 2, trash });
      assert.equal(paths.split(u.part).dir.toString(), p(d));
      await u.append(0, [Buffer.from('x')]).catch(() => {});
      if (goesOn) await u.attach(s, trash); else await assert.rejects(u.attach(s, trash), code('not_found'), d);
      assert.equal(u.at, 1);
      await u.append(1, [Buffer.from('y')]);
      await u.finish();
      assert.deepEqual((await folder.read(s, p(d))).entries.map((e) => e.name), ['new'], d);
    }
  });

  for (const gap of [true, false]) it(`replacing keeps owner and mode, also after a break between the bin and the name; never setuid (${gap ? 'with' : 'without'} a gap)`, async () => {
    fs.writeFileSync(p('system/x'), 'old');
    fs.chownSync(p('system/x'), SOMEBODY, SOMEBODY);
    fs.chmodSync(p('system/x'), 0o6640);
    await open();
    const u = await Upload.start(s, { dir: p('system'), name: 'x', size: 3, replace: true, trash });
    await u.append(0, [Buffer.from('new')]);
    if (gap) s.extensions.delete('hardlink@openssh.com'); else s.replace = async () => { s.close(); throw s.closed; };
    const { rename } = s;
    s.rename = (a, b) => { if (String(b) === p('system/x')) s.close(); return rename.call(s, a, b); };
    await assert.rejects(u.finish());
    assert.equal(fs.existsSync(p('system/x')), !gap);
    await open();
    await u.attach(s, trash);
    await u.finish();
    const a = fs.statSync(p('system/x'));
    assert.deepEqual([a.uid, a.gid, a.mode & 0o7777], [SOMEBODY, SOMEBODY, 0o640]);
  });

  it('another name as root, in a folder of somebody else and in one of its own: nothing is left in the bin, a taken name stays', async () => {
    await open();
    for (const [d, uid] of [['demo', SOMEBODY], ['system', 0]]) {
      fs.mkdirSync(p(d, 'o')); fs.writeFileSync(p(d, 'o/f'), 'f'); fs.writeFileSync(p(d, 'da'), 'da');
      for (const q of ['o', 'o/f', 'da']) fs.chownSync(p(d, q), SOMEBODY, SOMEBODY);
      const ino = fs.statSync(p(d, 'o')).ino;
      await assert.rejects(folder.rename(s, p(d, 'o'), 'da', { trash }), code('exists'));
      await folder.rename(s, p(d, 'o'), 'neu', { trash });
      assert.deepEqual([fs.readdirSync(p(d)).sort(), fs.readFileSync(p(d, 'neu/f'), 'utf8'), fs.statSync(p(d, 'neu')).ino, fs.statSync(p(d, 'neu')).uid, fs.statSync(p(d)).uid], [['da', 'neu'], 'f', ino, SOMEBODY, uid]);
      assert.deepEqual((await trash.list(trash.homeBin)).items, []);
    }
    for (const x of ['files', 'info']) assert.deepEqual(fs.readdirSync(p('root/.local/share/Trash', x)), []);
    // it cannot get its new name: back under the old one
    const { rename } = s;
    s.rename = (a, b) => (String(b) === p('demo/z') ? Promise.reject(new SftpError('failure')) : rename.call(s, a, b));
    await assert.rejects(folder.rename(s, p('demo/neu'), 'z', { trash }), (e) => e.code === 'failure' && !e.place);
    assert.equal(fs.readFileSync(p('demo/neu/f'), 'utf8'), 'f');
  });

  for (const how of ['put', 'rename', 'replace']) {
    it(`a folder of somebody else is exchanged for a link just when root changes something in it (${how}): what lies behind stays, or it is said where it is`, async () => {
      for (const d of ['fremd', 'dienst']) fs.mkdirSync(p(d));
      fs.writeFileSync(p('fremd/x'), 'harmlos');
      for (const q of ['fremd', 'fremd/x']) fs.chownSync(p(q), SOMEBODY, SOMEBODY);
      fs.writeFileSync(p('dienst/x'), 'wichtig');
      await open();
      const { rename } = s;
      let n = 0;
      let err;
      s.rename = (a, b) => { if (!n++) { fs.renameSync(p('fremd'), p('weg')); fs.symlinkSync(p('dienst'), p('fremd')); } return rename.call(s, a, b); };
      const u = how === 'replace' ? await Upload.start(s, { dir: p('fremd'), name: 'x', size: 3, replace: true, trash }) : null;
      if (u) await u.append(0, [Buffer.from('neu')]);
      await assert.rejects(how === 'put' ? trash.put(p('fremd/x')) : u ? u.finish() : folder.rename(s, p('fremd/x'), 'y', { trash }), (e) => { err = e; return e.code === 'moved'; }, how);
      // exchanged between the last look and the renaming it stays in the bin, and the error says where; else it is back
      assert.ok(err.place || err.back, how);
      const at = err.place ? String(trash.fileOf(err.place.bin, err.place.id)) : p('dienst/x');
      assert.deepEqual([fs.readdirSync(p('dienst')), fs.readFileSync(at, 'utf8'), fs.statSync(at).uid], [err.place ? [] : ['x'], 'wichtig', 0], how);
      assert.equal(fs.readFileSync(p('weg/x'), 'utf8'), 'harmlos', how);
    });
  }

  it('an upload into a folder of somebody else belongs to root until it lies there for certain', async () => {
    for (const swap of [false, true]) {
      for (const d of ['fremd', 'weg', 'anders']) fs.rmSync(p(d), { recursive: true, force: true });
      for (const d of ['fremd', 'anders']) { fs.mkdirSync(p(d)); fs.chownSync(p(d), SOMEBODY, SOMEBODY); }
      if (s) s.close();
      await open();
      const u = await Upload.start(s, { dir: p('fremd'), name: 'n', size: 3, owner: { uid: SOMEBODY, gid: SOMEBODY }, trash });
      await u.append(0, [Buffer.from('neu')]);
      const { rename } = s;
      let before = null;
      s.rename = (a, b) => { if (String(b) === p('fremd/n')) { before = fs.statSync(String(a)).uid; if (swap) { fs.renameSync(p('fremd'), p('weg')); fs.symlinkSync(p('anders'), p('fremd')); } } return rename.call(s, a, b); };
      if (swap) await assert.rejects(u.finish()); else await u.finish();
      assert.equal(before, 0);
      if (!swap) { const a = fs.statSync(p('fremd/n')); assert.deepEqual([a.uid, a.gid, a.mode & 0o7777], [SOMEBODY, SOMEBODY, 0o644]); }
      if (fs.existsSync(p('anders/n'))) assert.equal(fs.statSync(p('anders/n')).uid, 0);
    }
  });

  it('a new folder and a copy for somebody else: root owns them until they lie there for certain, never the stranger elsewhere', async () => {
    const { Job } = require('../src/services/remote/files/copy');
    const { Workspace } = require('../src/services/remote/files/workspace');
    const make = {
      folder: () => folder.create(s, p('fremd'), 'n', { owner: { uid: SOMEBODY, gid: SOMEBODY }, trash }),
      ...Object.fromEntries(['file', 'tree'].map((k) => [k, async () => {
        const j = new Job(Object.assign(Object.create(Workspace.prototype), { sftp: s, _sftp: async () => s, trash, system: [], uploads: new Map(), ended: null, audit() {}, _still() {}, _forget() {} }), { from: Buffer.from(p('quelle', k)), names: [Buffer.from('n')], to: Buffer.from(p('fremd')) });
        let r;
        for (let i = 0; i < 50; i++) { r = await j.go(); if (r.state === 'done') break; }
        if (r.failed.length || r.error) throw Object.assign(new Error(JSON.stringify(r)), { code: r.error || r.failed[0].code });
      }])),
    };
    for (const [name, fn] of Object.entries(make)) {
      for (const swap of [false, true]) {
        for (const d of ['fremd', 'weg', 'anders', 'quelle']) fs.rmSync(p(d), { recursive: true, force: true });
        for (const d of ['fremd', 'anders']) { fs.mkdirSync(p(d)); fs.chownSync(p(d), SOMEBODY, SOMEBODY); }
        fs.mkdirSync(p('quelle/file'), { recursive: true }); fs.writeFileSync(p('quelle/file/n'), 'x'); fs.mkdirSync(p('quelle/tree/n'), { recursive: true }); fs.writeFileSync(p('quelle/tree/n/x'), 'x');
        for (const f of ['file/n', 'tree/n', 'tree/n/x']) fs.chownSync(p('quelle', f), SOMEBODY, SOMEBODY);
        if (s) s.close();
        await open();
        const { rename } = s;
        let before = null;
        s.rename = (a, b) => { if (String(b) === p('fremd/n')) { const q = fs.statSync(String(a)); before = [q.uid, name === 'tree' ? q.mode & 0o777 : 0]; if (swap) { fs.renameSync(p('fremd'), p('weg')); fs.symlinkSync(p('anders'), p('fremd')); } } return rename.call(s, a, b); };
        if (swap) await assert.rejects(fn(), (e) => ['moved', 'changed'].includes(e.code)); else await fn();
        assert.deepEqual(before, [0, name === 'tree' ? 0o700 : 0], name);
        if (swap) { if (fs.existsSync(p('anders/n'))) assert.equal(fs.statSync(p('anders/n')).uid, 0, name); } else { const a = fs.statSync(p('fremd/n')); assert.deepEqual([a.uid, a.gid, (a.mode & 0o7777).toString(8)], [SOMEBODY, SOMEBODY, name === 'file' ? '644' : '755'], name); }
      }
    }
  });

  it('nobody can prove where it lies: it stays with root, and that is said', async () => {
    await open();
    fs.chownSync(p('demo'), SOMEBODY, SOMEBODY);
    const { fsetstat } = s;
    s.fsetstat = (h, a) => (a.atime == null ? fsetstat.call(s, h, a) : Promise.reject(new SftpError('denied')));
    let root = 0;
    const o = { owner: { uid: SOMEBODY, gid: SOMEBODY }, trash };
    await folder.create(s, p('demo'), 'n', { ...o, onRoot: () => { root++; } });
    const u = await Upload.start(s, { dir: p('demo'), name: 'f', size: 0, ...o });
    await u.finish();
    assert.deepEqual([root, u.keptRoot, fs.statSync(p('demo/n')).uid, fs.statSync(p('demo/f')).uid], [1, true, 0, 0]);
    s.fsetstat = fsetstat;
    await folder.create(s, p('demo'), 'n2', { ...o, onRoot: () => { root++; } });
    assert.deepEqual([root, fs.statSync(p('demo/n2')).uid], [1, SOMEBODY]);
  });

  it('files of somebody else in a folder of root: renamed, deleted for good and put back like any other', async () => {
    await open();
    for (const f of ['a', 'b', 'c']) { fs.writeFileSync(p('system', f), f); fs.chownSync(p('system', f), SOMEBODY, SOMEBODY); }
    await folder.rename(s, p('system/a'), 'a2', { trash });
    await trash.deleteForever(p('system/b'));
    const { bin, id, sure } = await trash.put(p('system/c'));
    assert.equal(sure, true);
    await trash.restore(bin, id);
    assert.deepEqual(fs.readdirSync(p('system')).sort(), ['a2', 'c']);
    assert.deepEqual((await trash.list(trash.homeBin)).items, []);
  });

  it('a file its owner holds with a lease does not hold up root', async () => {
    await open();
    fs.writeFileSync(p('demo/n'), 'x'); fs.chownSync(p('demo/n'), SOMEBODY, SOMEBODY);
    const holds = spawn('setpriv', [`--reuid=${SOMEBODY}`, `--regid=${SOMEBODY}`, '--clear-groups', 'python3', '-I', '-c',
      'import fcntl,os,signal,sys,time\nsignal.signal(signal.SIGIO,signal.SIG_IGN)\nf=os.open(sys.argv[1],os.O_RDWR);fcntl.fcntl(f,fcntl.F_SETLEASE,fcntl.F_WRLCK);print("held",flush=True);time.sleep(60)', p('demo/n')], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      assert.equal(String(await new Promise((r) => { holds.stdout.once('data', r); holds.once('exit', () => r('gone')); })), 'held\n');
      const began = Date.now();
      await folder.rename(s, p('demo/n'), 'm', { trash });
      await trash.put(p('demo/m'));
      assert.ok(Date.now() - began < 3000, `${Date.now() - began} ms`);
      assert.deepEqual([fs.readdirSync(p('demo')), (await trash.list(trash.homeBin)).items.length], [[], 1]);
    } finally { holds.kill('SIGKILL'); }
  });

  it('a new folder for somebody else, and deleting what is theirs', async () => {
    await open();
    await folder.create(s, p('demo'), 'd', { owner: { uid: SOMEBODY, gid: SOMEBODY }, trash });
    assert.equal(fs.statSync(p('demo/d')).uid, SOMEBODY);
    fs.writeFileSync(p('demo/d/x'), 'x');
    await trash.deleteForever(p('demo/d'));
    assert.ok(!fs.existsSync(p('demo/d')));
    assert.deepEqual((await trash.list(trash.homeBin)).items, []);
  });
});
