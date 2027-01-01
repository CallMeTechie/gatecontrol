'use strict';

// The file area on a device with several accounts (docs/feature-ssh-files.md „Fallen anderer Konten“): SFTP knows only paths, and
// whoever may write in a folder can change an entry between two requests. Here the test does it itself, at the worst moment,
// in a folder of its own. `privat` is what must stay as it is.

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
const owners = require('../src/services/remote/files/owners');
const { handlers } = require('../src/routes/remoteFiles');

const id = (s) => Buffer.from(s).toString('base64url');

describe('traps of others: deleting', { skip: real.skip }, () => {
  let home, device, w, log, app;
  const p = (...a) => path.join(home, ...a);
  const act = async (body, status = 200) => { const r = await supertest(app).post('/x/do').send(body); assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
  const make = (tree, at = home) => { for (const [k, v] of Object.entries(tree)) { if (typeof v === 'object') { fs.mkdirSync(path.join(at, k)); make(v, path.join(at, k)); } else fs.writeFileSync(path.join(at, k), v); } };
  const all = (d) => fs.readdirSync(d, { recursive: true }).map(String).sort();
  const inBin = () => { const d = p('.local/share/Trash/files'); return fs.existsSync(d) ? fs.readdirSync(d).map((f) => path.join(d, f)) : []; };
  /** `q` becomes a link to `to`; what it was goes somewhere else. */
  const swap = (q, to) => { fs.renameSync(q, p('offen', 'weg')); fs.symlinkSync(to, q); };

  before(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-traps-')));
    device = await bridge.start({ cwd: home });
    const h = handlers({ workspaceOf: () => w, personOf: () => 1, csrf: (req, res, next) => next() });
    app = express();
    app.use(express.json());
    app.post('/x/do', h.act);
  });
  const reset = async () => {
    if (w) { w.close(); await w.ending; await device.idle(); w = null; }
    for (const f of fs.readdirSync(home)) fs.rmSync(p(f), { recursive: true, force: true });
    log = [];
    make({ privat: { a: 'a', b: 'b', tief: { x: 'x' } }, offen: {} });
    fs.chmodSync(p('offen'), 0o777); // others may write here
    w = new Workspace({ person: 1, account: 'demo', write: true, connect: () => device.connect(), audit: (a, d) => log.push([a, d]) });
    await act({ op: 'start' });
  };
  beforeEach(reset);
  after(async () => { if (w) { w.close(); await w.ending; await device.idle(); } if (device) await device.stop(); fs.rmSync(home, { recursive: true, force: true }); });
  const untouched = (what) => { assert.deepEqual(all(p('privat')), ['a', 'b', 'tief', 'tief/x'], what); assert.equal((fs.lstatSync(p('privat')).mode & 0o7777).toString(8), '755', what); };

  it('a folder of somebody else in what is removed: a link swapped in goes itself, not what it leads to', async () => {
    const day = 86400000;
    const ways = {
      'one entry of the bin': (t, bin, i) => t.remove(bin, i),
      'the whole bin': (t, bin) => t.empty(bin),
      'after 30 days': (t, bin) => { t._clock = async () => Date.now() + 31 * day; return t.sweep(bin, { now: Date.now() + 31 * day }); },
      'at once': null,
    };
    for (const [name, way] of Object.entries(ways)) {
      await reset();
      make({ ding: { fremd: { u: { x: 'x' }, v: { y: 'y' }, f: 'f' }, mein: { z: 'z' } } });
      const s = w.sftp;
      const t = new Trash(s, { home: Buffer.from(home), uid: process.getuid(), root: false });
      const put = way ? await t.put(Buffer.from(p('ding'))) : null;
      let swapped = 0;
      const { lstat, list, rename } = s;
      const trap = (q) => { if (!swapped++) swap(String(q), p('privat')); };
      s.lstat = async (q) => { const a = await lstat.call(s, q); return String(q).endsWith('/fremd') ? { ...a, uid: a.uid + 1 } : a; };
      // the moment before it is looked in, or taken away
      s.list = async (q, o) => { if (String(q).endsWith('/fremd/u')) trap(q); return list.call(s, q, o); };
      s.rename = async (a, b) => { if (String(a).endsWith('/fremd/u')) trap(a); return rename.call(s, a, b); };
      if (way) await way(t, put.bin, put.id); else await t.deleteForever(Buffer.from(p('ding')));
      assert.ok(swapped, name);
      untouched(name);
      assert.ok(!fs.existsSync(p('ding')), name);
      assert.deepEqual(all(p('.local/share/Trash')), ['files', 'info'], name + ': nothing is left');
    }
  });

  it('replacing: a folder that becomes a link in the last step, nothing at its other end is replaced', async () => {
    const send = async (o, bytes) => {
      const { upload } = await w.uploadStart(id(p('offen', 'd')), 'a', bytes.length, 'replace', 'folder', o);
      await w.uploadPart(upload, 0, [bytes]);
      return w.uploadFinish(upload);
    };
    const ways = {
      saving: async () => { const t = await w.text(id(p('offen', 'd')), id('a')); return () => send({ id: t.id, stamp: t.stamp }, Buffer.from('boese')); },
      'an upload': async () => () => send({}, Buffer.from('boese')),
      copying: async () => async () => {
        const { job } = await w.paste(id(p('quelle')), [id('a')], id(p('offen', 'd')), { taken: 'replace' });
        let r; do { r = await w.pasteGo(job); } while (r.state !== 'done');
      },
    };
    for (const [name, way] of Object.entries(ways)) {
      for (const at of ['hardlink', 'replace', 'rename']) {
        await reset();
        make({ quelle: { a: 'boese' } });
        make({ d: { a: 'harmlos' } }, p('offen'));
        const go = await way();
        const s = w.sftp;
        const f = s[at];
        let n = 0;
        // the very last request: what is made is just getting its name
        s[at] = async (x, y) => { if ((String(x).endsWith('.part') || String(y).endsWith('.part')) && !n++) swap(p('offen', 'd'), p('privat')); return f.call(s, x, y); };
        await go().catch((e) => { if (!(e instanceof SftpError)) throw e; });
        assert.equal(fs.readFileSync(p('privat', 'a'), 'utf8'), 'a', `${name}, ${at}`);
        untouched(`${name}, ${at}`);
        if (at === 'rename') assert.ok(n, `${name}: over the bin`); else assert.equal(n, 0, `${name}: no ${at} here`);
      }
    }
  });

  const text = (q) => { try { return fs.readFileSync(q, 'utf8'); } catch { return null; } };
  const ops = {
    replacing: async (d) => { const { upload } = await w.uploadStart(id(d), 'x', 3, 'replace'); await w.uploadPart(upload, 0, [Buffer.from('neu')]); await w.uploadFinish(upload).catch(async (e) => { await w.uploadCancel(upload).catch(() => {}); throw e; }); },
    saving: async (d) => { const t = await w.text(id(d), id('x')); const { upload } = await w.uploadStart(t.dir, null, 3, 'replace', 'folder', { id: t.id, stamp: t.stamp }); await w.uploadPart(upload, 0, [Buffer.from('neu')]); await w.uploadFinish(upload).catch(async (e) => { await w.uploadCancel(upload).catch(() => {}); throw e; }); },
    uploading: async (d) => { const { upload } = await w.uploadStart(id(d), 'n', 3); await w.uploadPart(upload, 0, [Buffer.from('neu')]); await w.uploadFinish(upload).catch(async (e) => { await w.uploadCancel(upload).catch(() => {}); throw e; }); },
    copying: (d) => paste('quelle', d),
    'moving there': (d) => paste('quelle', d, true),
    'moving away': (d) => paste(d, 'ziel', true),
    deleting: (d) => failedOf(w.remove(id(d), [id('x')])),
    'deleting for good': (d) => failedOf(w.remove(id(d), [id('x')], { forever: true })),
    renaming: (d) => w.rename(id(d), id('x'), 'y'),
    'a new folder': (d) => w.mkdir(id(d), 'n'),
    folders: (d) => w.folders(id(d), ['n', 'm']),
  };
  async function failedOf(q) { const r = await q; if (r.failed.length || r.error) throw new SftpError(r.error || r.failed[0].code); }
  async function paste(from, to, move = false) {
    const [a, b] = [from, to].map((x) => (path.isAbsolute(x) ? x : p(x)));
    const { job } = await w.paste(id(a), [id('x')], id(b), { taken: 'replace', move });
    let r; do { r = await w.pasteGo(job); } while (r.state !== 'done');
    await failedOf(r);
  }
  for (const [name, op] of Object.entries(ops)) {
    it(`the folder is exchanged at any request (${name}): what lies behind the link stays, or the log says where it is`, async () => {
      // for ever, or only for a moment
      for (const back of [0, 1]) {
        let k = 1;
        let astray = 0;
        for (; k < 400; k++) {
          for (const f of ['offen', 'geheim', 'quelle', 'ziel', '.local']) fs.rmSync(p(f), { recursive: true, force: true });
          make({ offen: { d: { x: 'harmlos' } }, geheim: { x: 'GEHEIM' }, quelle: { x: 'neu' }, ziel: {} });
          fs.chmodSync(p('offen'), 0o777);
          fs.chmodSync(p('geheim/x'), 0o600);
          log.length = 0;
          const s = await w._sftp();
          const { _ask } = s;
          const there = () => { fs.renameSync(p('offen/d'), p('offen/e')); fs.symlinkSync(p('geheim'), p('offen/d')); };
          const again = () => { fs.rmSync(p('offen/d')); fs.renameSync(p('offen/e'), p('offen/d')); };
          let n = 0; // requests that name a path; not closing, reading and writing through a handle
          s._ask = function (...a) { if ([4, 5, 6].includes(a[0])) return _ask.apply(s, a); n++; if (n === k) there(); if (back && n === k + back && fs.existsSync(p('offen/e'))) again(); return _ask.apply(s, a); };
          let code = 'ok';
          try { await op(p('offen/d')); } catch (e) { if (!(e instanceof SftpError)) throw e; code = e.code; }
          s._ask = _ask;
          const said = log.map(([, d]) => d.in_bin).filter(Boolean).map(text);
          const what = `${name}, request ${k}, back after ${back}: ${code} ${JSON.stringify(log)}`;
          if (text(p('geheim/x')) !== 'GEHEIM') { astray++; assert.ok(said.includes('GEHEIM'), what); }
          // a new folder is only taken away again where it certainly is
          const more = fs.readdirSync(p('geheim')).filter((f) => f !== 'x');
          if (more.length) assert.ok(/folder/.test(name) && log.some(([a, d]) => a === 'mkdir' && d.astray), what);
          const lost = [p('offen/d/x'), p('offen/e/x'), p('offen/d/y'), p('offen/e/y'), p('ziel/x'), ...(name === 'deleting for good' ? [] : inBin())].every((q) => text(q) !== 'harmlos');
          if (lost) assert.ok(name === 'deleting for good' && (code === 'ok' || n < k || log.some(([a]) => a === 'delete')), what);
          if (n < k) { assert.equal(code, 'ok', what); break; }
        }
        assert.ok(k > 5 && k < 400);
        // there and back within the time the device needs for one request is the only case left
        assert.ok(astray <= (back ? 2 : 0), `${name}: ${astray} times in the bin`);
      }
    });
  }

  it('a new folder: an empty one of that name behind the link stays, whenever the folder is exchanged', async () => {
    for (const back of [0, 1, 2]) {
      for (let k = 1; k < 20; k++) {
        await reset();
        make({ d: {} }, p('offen')); make({ n: {} }, p('privat'));
        const s = await w._sftp();
        const { _ask } = s;
        let n = 0;
        let last = Promise.resolve();
        // one after the other, also what is sent together: every order can happen
        s._ask = (...a) => {
          const r = last.then(() => {
            n++;
            if (n === k) { fs.renameSync(p('offen/d'), p('offen/e')); fs.symlinkSync(p('privat'), p('offen/d')); }
            if (back && n === k + back) { fs.rmSync(p('offen/d')); fs.renameSync(p('offen/e'), p('offen/d')); }
            return _ask.apply(s, a);
          });
          last = r.catch(() => {});
          return r;
        };
        await w.mkdir(id(p('offen/d')), 'n').catch((e) => { if (!(e instanceof SftpError)) throw e; });
        s._ask = _ask;
        assert.ok(fs.existsSync(p('privat/n')), `request ${k}, back after ${back}`);
        fs.rmdirSync(p('privat/n'));
        untouched(`request ${k}, back after ${back}`);
        if (n < k) break;
      }
    }
  });

  it('landed in another folder for that very moment, and nobody can take it back: the log says so', async () => {
    const all6 = { uploading: ['rename', 'upload'], copying: ['rename', 'copy'], 'moving there': ['rename', 'move'], 'moving away': ['rename', 'move'], renaming: ['rename', 'rename'], 'a new folder': ['mkdir', 'mkdir'] };
    for (const [name, [request, action]] of Object.entries(all6)) {
      await reset();
      const x = ['uploading', 'copying', 'moving there', 'a new folder'].includes(name) ? {} : { x: 'fremd' };
      make({ offen2: { d: { ...(x.x ? { x: 'harmlos' } : {}) }, anders: x }, quelle: { x: 'neu' }, ziel: {} });
      for (const d of ['offen2', 'offen2/anders']) fs.chmodSync(p(d), 0o777);
      const s = await w._sftp();
      const f = s[request];
      const { realpath } = s;
      let n = 0;
      let done = null;
      // there and back between two requests that were sent together: the answers of the device wait for each other
      s[request] = (...a) => {
        if (n++) return f.apply(s, a);
        done = (async () => { await new Promise((r) => { setTimeout(r, 20); }); fs.renameSync(p('offen2/d'), p('offen2/e')); fs.symlinkSync(p('offen2/anders'), p('offen2/d')); try { return await f.apply(s, a); } finally { fs.rmSync(p('offen2/d')); fs.renameSync(p('offen2/e'), p('offen2/d')); } })();
        done.catch(() => {});
        return done;
      };
      s.realpath = async (...a) => { if (done) await done.catch(() => {}); return realpath.apply(s, a); };
      const before = fs.readdirSync(p('offen2/anders')).join();
      await assert.rejects(Promise.resolve(ops[name](p('offen2/d'))), SftpError, name);
      Object.assign(s, { [request]: f, realpath });
      assert.notEqual(fs.readdirSync(p('offen2/anders')).join(), before, `${name}: it did land there`);
      const line = log.find(([a]) => a === action);
      assert.ok(line && (line[1].astray || line[1].in_bin) && line[1].code, `${name}: ${JSON.stringify(log)}`);
    }
  });

  for (const [name, op] of Object.entries({ ...ops, 'back from the bin': async (d) => failedOf(w.binDo(id(d), 'restore', [(await w.bin(id(d))).items[0].id])) })) {
    for (const how of ['larger and newer', 'the same in everything that can be seen']) it(`behind the link lies a file that looks like it, ${how} (${name}): it stays, or it still exists`, async () => {
      const twin = how !== 'larger and newer';
      const day = Math.floor(Date.now() / 1000) - 86400;
      const files = ['x', 'y', 'n'];
      const own = { uploading: 'neu', replacing: 'neu', saving: 'neu', copying: 'neu', 'moving there': 'neu' }[name] || 'harmlos';
      const its = (f) => (twin ? 'GEHEIM!!!!'.slice(0, own.length - 1) + f : 'GEHEIM und laenger ' + f);
      let stayed = 0;
      let returned = 0;
      for (const back of [0, 1, 2, 3]) {
        let k = 1;
        for (; k < 400; k++) {
          for (const f of ['offen', 'geheim', 'quelle', 'ziel', '.local']) fs.rmSync(p(f), { recursive: true, force: true });
          make({ offen: { d: { x: 'harmlos' } }, geheim: Object.fromEntries(files.map((f) => [f, its(f)])), quelle: { x: 'neu' }, ziel: {} });
          fs.chmodSync(p('offen'), 0o777);
          for (const f of ['offen/d/x', 'quelle/x', ...(twin && !['uploading', 'replacing', 'saving', 'copying'].includes(name) ? files.map((x) => 'geheim/' + x) : [])]) fs.utimesSync(p(f), day, day); // what is made now is of today, like the ones behind the link
          const s = await w._sftp();
          if (name === 'back from the bin') await w.remove(id(p('offen/d')), [id('x')]);
          log.length = 0;
          const { _ask } = s;
          let n = 0;
          let last = Promise.resolve();
          // one after the other, also what is sent together: every order can happen
          s._ask = (...a) => {
            const r = last.then(() => {
              if (![4, 5, 6].includes(a[0])) {
                n++;
                if (n === k) { fs.renameSync(p('offen/d'), p('offen/e')); fs.symlinkSync(p('geheim'), p('offen/d')); }
                if (back && n === k + back && fs.existsSync(p('offen/e'))) { fs.rmSync(p('offen/d')); fs.renameSync(p('offen/e'), p('offen/d')); }
              }
              return _ask.apply(s, a);
            });
            last = r.catch(() => {});
            return r;
          };
          let code = 'ok';
          try { await op(p('offen/d')); } catch (e) { if (!(e instanceof SftpError)) throw e; code = e.code; }
          s._ask = _ask;
          const what = `${name}, request ${k}, back after ${back}: ${code} ${JSON.stringify(log)}`;
          const everything = fs.readdirSync(home, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), 'utf8'));
          for (const f of files) {
            if (text(p('geheim', f)) === its(f)) continue;
            // exchanged for good it comes back, unless that happened between the last look and the renaming: then the log
            // says where it is. There and back within one request it cannot be told where it was
            if (!back) { stayed++; assert.ok(log.some(([, d]) => d.astray || text(d.in_bin || '') === its(f)), 'nobody says where: ' + what); }
            assert.ok(everything.includes(its(f)), 'gone for good: ' + what);
            assert.ok(log.some(([, d]) => d.code), 'nobody is told: ' + what);
          }
          if (log.some(([, d]) => d.put_back)) returned++;
          if (n < k) { assert.equal(code, 'ok', what); break; }
        }
        assert.ok(k > 5 && k < 400, String(k));
      }
      assert.ok(stayed <= 2, `${stayed} times it stayed`);
      if (name.startsWith('deleting')) assert.ok(returned > 0, 'what came back is in the log');
    });
  }

  it('deleted for good where others may write: only into the bin, and the answer says so', async () => {
    make({ d: { x: 'x', y: 'y' }, zu: { x: 'x' } }, p('offen'));
    make({ eigen: { x: 'x' } });
    const gone = async (dir, ...n) => act({ op: 'remove', dir: id(p(dir)), ids: n.map(id), forever: true });
    assert.deepEqual(await gone('offen/d', 'x', 'y'), { ok: true, done: [id('x'), id('y')], failed: [], kept: [id('x'), id('y')] });
    assert.equal(inBin().length, 2);
    assert.deepEqual([log.filter(([a]) => a === 'trash').length, log.some(([a]) => a === 'delete')], [2, false]);
    assert.deepEqual(await gone('eigen', 'x'), { ok: true, done: [id('x')], failed: [] });
    assert.equal(inBin().length, 2);
  });

  it('a log that is emptied while it is deleted or moved is still the one that was meant', async () => {
    make({ d: { x: 'viele zeilen' } }, p('offen')); make({ ziel: {}, privat2: { x: 'viele zeilen' } });
    const s = await w._sftp();
    const { rename } = s;
    for (const dir of ['offen/d', 'privat2']) {
      s.rename = async (a, b) => { if (String(a) === p(dir, 'x')) fs.truncateSync(p(dir, 'x'), 0); return rename.call(s, a, b); };
      await failedOf(w.remove(id(p(dir)), [id('x')]));
    }
    s.rename = rename;
    assert.deepEqual([log.filter(([, d]) => d.code), inBin().map((f) => fs.statSync(f).size)], [[], [0, 0]]);
  });

  it('a log that is written all the time is moved and deleted like any other file, also where others may write', async () => {
    make({ d: { x: 'a' } }, p('offen')); make({ ziel: {}, privat2: { x: 'a' } });
    const s = await w._sftp();
    const { rename } = s;
    for (const dir of ['offen/d', 'privat2']) {
      const h = fs.openSync(p(dir, 'x'), 'a');
      const t = setInterval(() => fs.writeSync(h, 'zeile\n'), 1);
      s.rename = async (...a) => { const r = await rename.apply(s, a); fs.writeSync(h, 'mehr\n'); return r; };
      try {
        await w.rename(id(p(dir)), id('x'), 'z');
        await paste(dir, 'ziel', true).catch(() => {}); // „x“ is not there any more
        await failedOf(w.remove(id(p(dir)), [id('z')]));
      } finally { clearInterval(t); s.rename = rename; fs.closeSync(h); }
    }
    assert.deepEqual(log.filter(([, d]) => d.code && d.code !== 'not_found'), []);
  });

  /** One request after the other; before each one `at(type, n)`. → undo */
  function each(s, at) {
    const { _ask } = s;
    let n = 0;
    let last = Promise.resolve();
    s._ask = (...a) => { const r = last.then(() => { at(a[0], ++n); return _ask.apply(s, a); }); last = r.catch(() => {}); return r; };
    return () => { s._ask = _ask; return n; };
  }
  const RENAME = 18;

  it('a log another program writes as fast as it can: renamed every time, where others may write as well', async () => {
    const { spawn } = require('node:child_process');
    make({ d: {} }, p('offen'));
    for (const how of ['while :; do echo zeile; done >>x', 'while :; do for i in 1 2 3 4 5 6 7 8 9; do echo zeile >>x; done; : >x; done']) {
      fs.writeFileSync(p('offen/d/x'), 'a\n');
      const c = spawn('bash', ['-c', how.replaceAll('x;', '/proc/self/fd/3;').replace(/x$/, '/proc/self/fd/3')], { cwd: p('offen/d'), stdio: ['ignore', 'ignore', 'ignore', fs.openSync(p('offen/d/x'), 'r+')] });
      try {
        for (let i = 0; i < 40; i++) await w.rename(id(p('offen/d')), id(i ? 'l' + (i - 1) : 'x'), 'l' + i).catch((e) => { throw new Error(`${how}, no. ${i}: ${e.code}`); });
      } finally { c.kill('SIGKILL'); }
      assert.deepEqual([all(p('offen/d')), inBin()], [['l39'], []]);
      fs.rmSync(p('offen/d/l39'));
    }
  });

  it('a pipe put in the place of a file or folder at any moment does not stop the device', async () => {
    const { execFileSync } = require('node:child_process');
    for (const kind of ['file', 'folder']) {
      for (const [name, op] of Object.entries({ renaming: (d) => w.rename(id(d), id('x'), 'y'), deleting: (d) => w.remove(id(d), [id('x')]).then(failedOf) })) {
        let k = 1;
        for (; k < 200; k++) {
          for (const f of ['offen', '.local']) fs.rmSync(p(f), { recursive: true, force: true });
          make({ offen: { d: { x: kind === 'file' ? 'harmlos' : { i: 'harmlos' } } } });
          fs.chmodSync(p('offen/d'), 0o777);
          const s = await w._sftp();
          const undo = each(s, (t, n) => { if (n === k && fs.existsSync(p('offen/d/x'))) { fs.renameSync(p('offen/d/x'), p('offen/weg')); execFileSync('mkfifo', [p('offen/d/x')]); } });
          let free;
          const slow = new Promise((r) => { free = setTimeout(() => { r('hangs'); if (fs.existsSync(p('offen/d/x'))) fs.closeSync(fs.openSync(p('offen/d/x'), 'r+')); }, 3000); });
          const done = op(p('offen/d')).then(() => 'ok', (e) => { if (!(e instanceof SftpError)) throw e; return e.code; });
          const r = await Promise.race([done, slow]);
          clearTimeout(free);
          await done;
          assert.notEqual(r, 'hangs', `${kind}, ${name}, request ${k}`);
          if (undo() < k) break;
        }
        assert.ok(k > 5 && k < 200);
      }
    }
  });

  it('what belongs to somebody else is not opened (it could hold us up), and nothing is opened behind a link put in its place', async () => {
    const OPEN = 3;
    const opened = (s, f) => { const { _ask } = s; s._ask = (...a) => { if (a[0] === OPEN && String(a[1][0].subarray(4)) === p('offen/d/x')) f(); return _ask.apply(s, a); }; return () => { s._ask = _ask; }; };
    const does = { renaming: (d) => w.rename(id(d), id('x'), 'y'), deleting: (d) => w.remove(id(d), [id('x')]).then(failedOf) };
    for (const [name, op] of Object.entries(does)) {
      const fresh = async () => {
        for (const f of ['offen', '.local', 'geraet']) fs.rmSync(p(f), { recursive: true, force: true });
        make({ offen: { d: { x: 'harmlos' } }, geraet: 'x' });
        fs.chmodSync(p('offen/d'), 0o777);
        return w._sftp();
      };
      let s = await fresh();
      const { lstat } = s;
      const theirs = async (q) => { const a = await lstat.call(s, q); return a.type === 'file' ? { ...a, uid: a.uid + 1 } : a; };
      s.lstat = theirs;
      let n = 0;
      let undo = opened(s, () => { n++; });
      await op(p('offen/d'));
      undo(); s.lstat = lstat;
      assert.equal(n, 0, name);
      // a link instead of it, at any request
      const at = [];
      let k = 1;
      for (; k < 200; k++) {
        s = await fresh();
        const stop = each(s, (t, i) => { if (i === k && fs.existsSync(p('offen/d/x'))) { fs.renameSync(p('offen/d/x'), p('offen/weg')); fs.symlinkSync(p('geraet'), p('offen/d/x')); } });
        undo = opened(s, () => {});
        const { openFile } = s;
        s.openFile = (q, ...a) => { const r = openFile.call(s, q, ...a); if (String(q) === p('offen/d/x')) r.then((h) => { if (fs.lstatSync(p('offen/d/x'), { throwIfNoEntry: false })?.isSymbolicLink()) at.push([k, h]); }, () => {}); return r; };
        await op(p('offen/d')).catch((e) => { if (!(e instanceof SftpError)) throw e; });
        s.openFile = openFile;
        undo();
        if (stop() < k) break;
      }
      assert.ok(k > 5 && k < 200);
      // exactly between the last look and the opening: SFTP cannot say „only if it is no link“
      assert.ok(at.length <= 1, `${name}: at ${at.map(([x]) => x)}`);
    }
  });

  it('exchanged just for the rename, and something that looks the same put where it should be: never „ok“', async () => {
    for (const name of ['uploading', 'copying', 'moving there', 'renaming']) {
      for (const f of ['offen', 'geheim', 'quelle', 'ziel', '.local']) fs.rmSync(p(f), { recursive: true, force: true });
      make({ offen: { d: name === 'renaming' ? { x: 'harmlos' } : {} }, geheim: {}, quelle: { x: 'neu' }, ziel: {} });
      fs.chmodSync(p('offen/d'), 0o777);
      log.length = 0;
      const s = await w._sftp();
      const file = { renaming: 'y', uploading: 'n' }[name] || 'x';
      let left = name === 'renaming' ? 2 : 1; // renaming goes over the bin
      let back = false;
      const undo = each(s, (t) => {
        if (back) {
          back = false;
          fs.rmSync(p('offen/d')); fs.renameSync(p('offen/e'), p('offen/d'));
          const a = fs.lstatSync(p('geheim', file)); // the bait: the same in everything that can be seen
          fs.copyFileSync(p('geheim', file), p('offen/d', file)); fs.chmodSync(p('offen/d', file), a.mode); fs.utimesSync(p('offen/d', file), a.atime, a.mtime);
        } else if (t === RENAME && --left === 0) { fs.renameSync(p('offen/d'), p('offen/e')); fs.symlinkSync(p('geheim'), p('offen/d')); back = true; }
      });
      let code = 'ok';
      try { await ops[name](p('offen/d')); } catch (e) { if (!(e instanceof SftpError)) throw e; code = e.code; }
      undo();
      assert.deepEqual([left, all(p('geheim'))], [0, [file]], name);
      assert.notEqual(code, 'ok', name);
      assert.ok(log.some(([, d]) => d.code), `${name}: ${JSON.stringify(log)}`);
    }
  });

  it('a device that lets nobody prove which file it is: exchanged for ever is not „ok“ either', async () => {
    make({ d: {} }, p('offen')); make({ geheim: {}, quelle: { x: 'neu' } });
    fs.chmodSync(p('offen/d'), 0o777);
    const s = await w._sftp();
    const { fsetstat } = s;
    for (const how of ['refused', 'not kept']) {
      s.fsetstat = (h, a) => (a.atime == null ? fsetstat.call(s, h, a) : how === 'refused' ? Promise.reject(new SftpError('denied')) : Promise.resolve());
      // undisturbed it works
      await ops['moving there'](p('offen/d'));
      assert.deepEqual([all(p('offen/d')), all(p('quelle'))], [['x'], []]);
      let then = 0;
      const undo = each(s, (t) => { if (t === RENAME) then = 1; else if (then && then++ === 1) { fs.renameSync(p('offen/d'), p('offen/e')); fs.symlinkSync(p('geheim'), p('offen/d')); } });
      fs.writeFileSync(p('quelle/x'), 'neu'); fs.rmSync(p('offen/d/x'));
      await assert.rejects(ops['moving there'](p('offen/d')), (e) => ['moved', 'changed', 'not_found'].includes(e.code), how);
      undo();
      fs.rmSync(p('offen/d')); fs.renameSync(p('offen/e'), p('offen/d'));
      fs.rmSync(p('offen/d/x'), { force: true }); fs.writeFileSync(p('quelle/x'), 'neu');
    }
    s.fsetstat = fsetstat;
  });

  it('a file of ours that lay in the folder of the stranger is never carried behind the link on the way back', async () => {
    for (const [name, op] of Object.entries({ deleting: (d) => w.remove(id(d), [id('x')]).then(failedOf), renaming: (d) => w.rename(id(d), id('x'), 'y') })) {
      for (let off = 1; off <= 5; off++) {
        for (const f of ['offen', 'system', '.local']) fs.rmSync(p(f), { recursive: true, force: true });
        make({ offen: { d: { x: 'harmlos', da: 'VOM FREMDEN' } }, system: {} });
        fs.chmodSync(p('offen/d'), 0o777);
        log.length = 0;
        const s = await w._sftp();
        let after = -1;
        const undo = each(s, (t) => {
          if (t === RENAME && after < 0) { after = 0; fs.renameSync(p('offen/d/x'), p('offen/d/weg')); fs.renameSync(p('offen/d/da'), p('offen/d/x')); } else if (after >= 0 && ++after === off) {
            fs.renameSync(p('offen/d'), p('offen/e')); fs.symlinkSync(p('system'), p('offen/d'));
            fs.writeFileSync(p('system/t'), ''); fs.rmSync(p('system/t')); // changed just now by something else
          }
        });
        let code = 'ok';
        try { await op(p('offen/d')); } catch (e) { if (!(e instanceof SftpError)) throw e; code = e.code; }
        undo();
        assert.deepEqual(all(p('system')), [], `${name}, ${off} after the renaming`);
        assert.ok(code !== 'ok' && log.some(([, d]) => d.in_bin || d.astray), `${name}, ${off}: ${code} ${JSON.stringify(log)}`);
      }
    }
  });

  it('an own folder others can exchange, through their group, too: deleted for good goes into the bin', async () => {
    make({ gruppe: { d: { x: 'x', y: 'y' } }, gruppe2: { x: 'x' } });
    fs.chmodSync(p('gruppe'), 0o775); fs.chmodSync(p('gruppe2'), 0o775);
    w.trash.root = false;
    const gone = async (dir, n) => { const r = await w.remove(id(p(dir)), [id(n)], { forever: true }); await failedOf(r); return !r.kept; };
    w.trash._alone = async () => false;
    // nobody can exchange gruppe2 itself, only what is in it
    assert.deepEqual([await gone('gruppe/d', 'x'), await gone('gruppe2', 'x')], [false, true]);
    w.trash._alone = async () => true;
    assert.equal(await gone('gruppe/d', 'y'), true);
    // as root no group may write anywhere on the way
    make({ z: 'z' }, p('gruppe/d'));
    w.trash.root = true;
    if (process.getuid() === 0) assert.equal(await gone('gruppe/d', 'z'), false);
  });

  it('who is alone in a group is read from the device; what is not listed counts as not alone', async () => {
    const of = (group, passwd, from = null) => { const f = { '/etc/group': group, '/etc/passwd': passwd, '/etc/nsswitch.conf': from }; return { closed: null, openFile: async (q) => { if (f[q] == null) throw new SftpError('not_found'); return q; }, fstat: async () => ({ type: 'file' }), read: async (q, at) => { const b = Buffer.from(f[q]).subarray(at); return b.length ? b : null; }, closeHandle: async () => {} }; };
    const users = 'root:x:0:0::/root:/bin/sh\nkim:x:1000:1000::/home/kim:/bin/sh\ntom:x:1001:1001::/home/tom:/bin/sh\n';
    for (const [group, passwd, is] of [
      ['kim:x:1000:\n', users, true], ['kim:x:1000:kim\n', users, true], ['kim:x:1000:kim,tom\n', users, false], ['kim:x:1000:tom\n', users, false],
      ['kim:x:1000:\n', users + 'eva:x:1002:1000::/:/bin/sh\n', false], ['team:x:50:\n', users, false], ['kim:x:1000:\nauch:x:1000:tom\n', users, false],
      [null, users, false], ['kim:x:1000:\n', null, false], ['kim:x:1000:\n', 'root:x:0:0::/root:/bin/sh\n', false], ['kim:x:1000:\n' + '#'.repeat(256 * 1024), users, false],
      ['kim:x:1000:\n+:::\n', users, false], ['kim:x:1000:\n', users + '+::::::\n', false],
    ]) assert.equal(await owners.alone(of(group, passwd), 1000, 1000), is, `${group && group.slice(0, 40)}`);
    // accounts that come from somewhere else as well
    for (const [from, is] of [
      ['passwd: files systemd\ngroup: files systemd\nhosts: files dns\n', true], ['passwd: compat # sss\n', true], ['passwd: files\ngroup: files [SUCCESS=merge] systemd\n', true],
      ['passwd: files sss\ngroup: files\n', false], ['passwd: files\ngroup:files ldap\n', false], ['  initgroups: files winbind\n', false], ['#'.repeat(256 * 1024), false],
    ]) assert.equal(await owners.alone(of('kim:x:1000:\n', users, from), 1000, 1000), is, from.slice(0, 60));
    // it is there and cannot be read
    for (const no of ['/etc/nsswitch.conf', '/etc/group', '/etc/passwd']) {
      const s = of('kim:x:1000:\n', users, 'passwd: files\n');
      const { openFile } = s;
      s.openFile = async (q) => { if (q === no) throw new SftpError('denied'); return openFile(q); };
      assert.equal(await owners.alone(s, 1000, 1000), false, no);
    }
  });

  it('a program renews the file at any moment while it is replaced, renamed or deleted: there is always one in its place', async () => {
    for (const [name, op] of Object.entries({ replacing: ops.replacing, renaming: ops.renaming, deleting: ops.deleting })) {
      let k = 1;
      let returned = 0;
      for (; k < 300; k++) {
        for (const f of ['offen', 'quelle', '.local', 'neu']) fs.rmSync(p(f), { recursive: true, force: true });
        make({ offen: { d: { x: 'harmlos' } }, quelle: { x: 'neu' } });
        fs.chmodSync(p('offen/d'), 0o777);
        log.length = 0;
        const s = await w._sftp();
        const undo = each(s, (t, n) => { if (n === k) { fs.writeFileSync(p('neu'), 'kurz'); fs.renameSync(p('neu'), p('offen/d/x')); } });
        let code = 'ok';
        try { await op(p('offen/d')); } catch (e) { if (!(e instanceof SftpError)) throw e; code = e.code; }
        const n = undo();
        const what = `${name}, request ${k}: ${code} ${JSON.stringify(log)}`;
        const there = all(p('offen/d')).filter((f) => !f.startsWith('.gc-'));
        if (code !== 'ok') assert.deepEqual([there, text(p('offen/d/x'))], [['x'], 'kurz'], what);
        if (log.some(([, d]) => d.put_back)) { returned++; assert.equal(code, 'changed', what); }
        if (n < k) break;
      }
      assert.ok(k > 5 && k < 300);
      assert.ok(returned > 0, name);
    }
  });

  it('the folder exchanged for a moment and the file in it taken away: what came from behind the link never goes to the stranger', async () => {
    for (const [name, op] of Object.entries({ replacing: ops.replacing, renaming: ops.renaming, deleting: ops.deleting, 'moving away': ops['moving away'] })) {
      for (const back of [1, 2, 3]) {
        let k = 1;
        let came = 0;
        for (; k < 300; k++) {
          for (const f of ['offen', 'quelle', 'ziel', '.local', 'geheim']) fs.rmSync(p(f), { recursive: true, force: true });
          make({ offen: { d: { x: 'harmlos' } }, quelle: { x: 'neu' }, ziel: {}, geheim: { x: 'GEHEIM', y: 'GEHEIM' } });
          for (const d of ['offen', 'offen/d']) fs.chmodSync(p(d), 0o777);
          log.length = 0;
          const s = await w._sftp();
          const undo = each(s, (t, n) => {
            if (n === k) { fs.renameSync(p('offen/d'), p('offen/e')); fs.symlinkSync(p('geheim'), p('offen/d')); }
            if (n === k + back) { fs.rmSync(p('offen/d')); fs.renameSync(p('offen/e'), p('offen/d')); fs.rmSync(p('offen/d/x'), { force: true }); }
          });
          let code = 'ok';
          try { await op(p('offen/d')); } catch (e) { if (!(e instanceof SftpError)) throw e; code = e.code; }
          const n = undo();
          const d = fs.existsSync(p('offen/e')) ? 'offen/e' : 'offen/d';
          for (const f of all(p(d))) assert.ok(!(text(p(d, f)) || '').includes('GEHEIM'), `${name}, request ${k}, back after ${back}: ${code} ${JSON.stringify(log)}`);
          if (all(p('geheim')).length < 2) came++;
          if (n < k) break;
        }
        assert.ok(k > 5 && k < 300);
        if (back > 1) assert.ok(came > 0, `${name}: never happened`);
      }
    }
  });

  it('a program is not opened for writing: it can be started meanwhile', async () => {
    make({ d: { x: '#!/bin/sh\n', y: 'text' } }, p('offen'));
    fs.chmodSync(p('offen/d'), 0o777); fs.chmodSync(p('offen/d/x'), 0o755);
    const s = await w._sftp();
    const { openFile } = s;
    const how = {};
    s.openFile = (q, h, ...a) => { const n = path.basename(String(q)); if (String(q).startsWith(p('offen/d/'))) how[n] = h; return openFile.call(s, q, h, ...a); };
    for (const n of ['x', 'y']) await w.rename(id(p('offen/d')), id(n), n + '2');
    s.openFile = openFile;
    assert.deepEqual(how, { x: 'read', y: 'both' });
  });

  it('an account that really has no bin: renamed and deleted in place; the folder exchanged just then, that is said', async () => {
    for (const [name, type, op] of [['renaming', RENAME, (d) => w.rename(id(d), id('x'), 'y')], ['deleting', 13, (d) => w.remove(id(d), [id('x')], { forever: true }).then(failedOf)]]) {
      for (const swap of [false, true]) {
        for (const f of ['offen', 'geheim', '.local']) fs.rmSync(p(f), { recursive: true, force: true });
        make({ offen: { d: { x: 'harmlos' } }, geheim: { x: 'GEHEIM' }, '.local': {} });
        fs.chmodSync(p('offen/d'), 0o777); fs.chmodSync(p('.local'), 0o777); // no place for a bin: anybody could exchange it
        log.length = 0;
        const s = await w._sftp();
        w.trash.root = false;
        const undo = each(s, (t) => { if (swap && t === type) { fs.renameSync(p('offen/d'), p('offen/e')); fs.symlinkSync(p('geheim'), p('offen/d')); } });
        let code = 'ok';
        try { await op(p('offen/d')); } catch (e) { if (!(e instanceof SftpError)) throw e; code = e.code; }
        undo();
        assert.deepEqual(inBin(), [], name);
        await assert.rejects(w.trash.binOf(Buffer.from(p('offen')), { make: true }), (e) => e.code === 'no_trash');
        if (!swap) { assert.deepEqual([code, all(p('offen/d'))], ['ok', name === 'renaming' ? ['y'] : []], name); continue; }
        assert.equal(code, 'moved', name);
        assert.ok(log.some(([, d]) => d.code === 'moved' && d.astray), `${name}: ${JSON.stringify(log)}`);
      }
    }
  });

  it('an account without a bin: exchanged in the moment something is deleted, that is said', async () => {
    for (const x of ['datei', 'ordner']) {
      for (const f of ['offen', 'geheim']) fs.rmSync(p(f), { recursive: true, force: true });
      const what = x === 'datei' ? 'x' : {};
      make({ offen: { d: { x: what } }, geheim: { x: what } });
      fs.chmodSync(p('offen/d'), 0o777);
      log.length = 0;
      const s = await w._sftp();
      w.trash.root = false;
      w.trash.put = async () => { throw new SftpError('no_trash'); };
      const undo = each(s, (t) => { if (t === (x === 'datei' ? 13 : 15)) { fs.renameSync(p('offen/d'), p('offen/e')); fs.symlinkSync(p('geheim'), p('offen/d')); } });
      const r = await w.remove(id(p('offen/d')), [id('x')], { forever: true });
      undo();
      assert.deepEqual([r.failed.map((f) => f.code), all(p('geheim'))], [['moved'], []], x);
      assert.ok(log.some(([a, d]) => a === 'delete' && d.code === 'moved'), JSON.stringify(log));
      // undisturbed
      fs.rmSync(p('offen/d')); fs.renameSync(p('offen/e'), p('offen/d'));
      await failedOf(await w.remove(id(p('offen/d')), [id('x')], { forever: true }));
      assert.deepEqual(all(p('offen/d')), []);
    }
  });

  it('without a bin: a folder with something in it only where nobody else may write', async () => {
    make({ voll: { a: 'a' }, leer: {}, datei: 'x' }, p('offen'));
    make({ zu: { voll: { a: { b: 'b' } } } });
    w.trash.put = async () => { throw new SftpError('no_trash'); };
    w.trash.root = false;
    const gone = async (dir, n) => (await act({ op: 'remove', dir: id(p(dir)), ids: [id(n)], forever: true })).failed.map((f) => f.code);
    assert.deepEqual([await gone('offen', 'voll'), await gone('offen', 'leer'), await gone('offen', 'datei'), await gone('zu', 'voll')], [['no_place'], [], [], []]);
    assert.deepEqual([all(p('offen')), all(p('zu'))], [['voll', 'voll/a'], []]);
    // a folder that can be swapped above it is not closed either
    fs.mkdirSync(p('offen', 'innen'), { mode: 0o755 });
    assert.deepEqual([await w.trash.isPrivate(Buffer.from(p('offen', 'innen'))), await w.trash.isPrivate(Buffer.from(p('zu')))], [false, true]);
  });

  it('a folder that was taken out and left behind when the connection broke goes after a day', async () => {
    await act({ op: 'remove', dir: id(home), ids: [id('offen')] });
    const bin = p('.local/share/Trash');
    make({ [`.gc-${'a'.repeat(24)}.part`]: { x: 'x' }, [`.gc-${'b'.repeat(24)}.part`]: { x: 'x' } }, bin);
    fs.utimesSync(path.join(bin, `.gc-${'a'.repeat(24)}.part`), 1, 1);
    await w.trash.sweep(Buffer.from(bin));
    assert.deepEqual(fs.readdirSync(bin).filter((f) => f.startsWith('.gc-')), [`.gc-${'b'.repeat(24)}.part`]);
  });

  it('a name whose id begins with digits and a low line is not taken for one in the bin of an account', async () => {
    for (const n of ['\u04cf\u0434.txt', 'x']) {
      make({ eigen: { [n]: 'x' } });
      if (n !== 'x') assert.match(id(n), /^\d+_/);
      await failedOf(w.remove(id(p('eigen')), [id(n)]));
      const [i] = (await w.bin(id(p('eigen')))).items;
      assert.ok(!i.id.includes('~') && !i.whose);
      await failedOf(w.binDo(id(p('eigen')), 'restore', [i.id]));
      assert.ok(fs.existsSync(p('eigen', n)), n);
      await failedOf(w.remove(id(p('eigen')), [id(n)]));
      await failedOf(w.binDo(id(p('eigen')), 'remove', [(await w.bin(id(p('eigen')))).items[0].id]));
      assert.deepEqual((await w.bin(id(p('eigen')))).items, []);
      fs.rmSync(p('eigen'), { recursive: true });
    }
  });

  it('who we are is said by the device, not by whose the home is', async () => {
    assert.equal(await owners.whoami(w.sftp), process.getuid());
    assert.equal(w.trash.root, process.getuid() === 0);
  });
});
