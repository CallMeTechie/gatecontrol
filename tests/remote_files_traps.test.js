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

  it('who we are is said by the device, not by whose the home is', async () => {
    assert.equal(await owners.whoami(w.sftp), process.getuid());
    assert.equal(w.trash.root, process.getuid() === 0);
  });
});
