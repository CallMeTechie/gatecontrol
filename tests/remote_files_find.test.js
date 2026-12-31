'use strict';

// Searching for names (services/remote/files/find.js, docs/feature-ssh-files.md): requests through Express, an ssh2
// connection and the real sftp-server, in a folder of the test.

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
const { Search } = require('../src/services/remote/files/find');
const { handlers } = require('../src/routes/remoteFiles');

const id = (s) => Buffer.from(s).toString('base64url');

describe('searching', { skip: real.skip }, () => {
  let home, device, w, log, app;
  const p = (...a) => path.join(home, ...a);
  const act = async (body, status = 200) => { const r = await supertest(app).post('/x/do').send(body); assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
  const make = (tree, at = home) => { for (const [k, v] of Object.entries(tree)) { if (typeof v === 'object' && !Buffer.isBuffer(v)) { fs.mkdirSync(path.join(at, k)); make(v, path.join(at, k)); } else fs.writeFileSync(path.join(at, k), v); } };
  /** To its end → the last answer with everything that was found: ['where/name'] */
  async function find(text, o = {}) {
    const { search } = await act({ op: 'find', dir: id(o.dir || home), text, hidden: o.hidden });
    const items = [];
    for (let i = 0; i < 200; i++) { const r = await act({ op: 'find_go', search }); items.push(...r.found); if (r.done) return { ...r, items, names: items.map((e) => (e.where ? e.where + '/' : '') + e.name).sort() }; }
    throw new Error('no end');
  }
  const area = (o = {}) => { const mine = log; return new Workspace({ person: 1, account: 'demo', write: true, connect: () => device.connect(), audit: (a, d) => mine.push([a, d]), ...o }); };
  before(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-find-')));
    device = await bridge.start({ cwd: home });
    const h = handlers({ workspaceOf: () => w, personOf: () => 1, csrf: (req, res, next) => next() });
    app = express();
    app.use(express.json());
    app.post('/x/do', h.act);
  });
  beforeEach(async () => {
    if (w) { w.close(); await w.ending; await device.idle(); }
    for (const f of fs.readdirSync(home)) fs.rmSync(p(f), { recursive: true, force: true });
    log = [];
    w = area();
    await act({ op: 'start' });
  });
  after(async () => { if (w) { w.close(); await w.ending; await device.idle(); } if (device) await device.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  it('names with the text in them, large or small letters, files and folders, below the folder; near ones first', async () => {
    make({ 'Rechnung.pdf': 'xx', a: { 'alte rechnungen': { 'x.txt': '', 'RECHNUNG-2.pdf': 'x' }, 'überblick.md': '' }, 'andere.txt': 'Rechnung' });
    const r = await find(' rechnung ');
    assert.deepEqual(r.names, ['Rechnung.pdf', 'a/alte rechnungen', 'a/alte rechnungen/RECHNUNG-2.pdf']);
    assert.deepEqual(r.items.map((e) => e.name), ['Rechnung.pdf', 'alte rechnungen', 'RECHNUNG-2.pdf']);
    const e = r.items[2];
    assert.deepEqual([e.dir, e.id, e.where, e.size, e.type], [id(p('a/alte rechnungen')), id('RECHNUNG-2.pdf'), 'a/alte rechnungen', 1, 'file']);
    assert.deepEqual([r.over, r.seen, r.left], ['end', 7, { denied: 0, depth: 0, long: 0, made_up: 0, hidden: 0 }]);
    assert.deepEqual((await find('ÜBER')).names, ['a/überblick.md']);
    assert.deepEqual((await find('u\u0308ber')).names, ['a/überblick.md'], 'however the letter is written');
    assert.deepEqual((await find('rechnung', { dir: p('a') })).names, ['alte rechnungen', 'alte rechnungen/RECHNUNG-2.pdf']);
    assert.deepEqual((await find('.*')).names, [], 'the text is no pattern');
    assert.deepEqual(log.map(([a, d]) => [a, d.path]).filter(([a]) => a === 'find')[0], ['find', home]);
    assert.ok(!JSON.stringify(log).toLowerCase().includes('rechnung'), 'what was searched for is nobody\'s business');
  });

  it('a link is found but never followed; not in a circle, not out of the folder, nor one swapped in', async () => {
    make({ innen: { 'ziel.txt': '' }, aussen: { 'ziel.txt': '', tief: { 'ziel2.txt': '' } } });
    fs.symlinkSync('..', p('innen/kreis'));
    fs.symlinkSync('../aussen', p('innen/ziel-link'));
    const r = await find('ziel', { dir: p('innen') });
    assert.deepEqual(r.names, ['ziel-link', 'ziel.txt']);
    assert.deepEqual(r.items.find((e) => e.name === 'ziel-link').link, { target: '../aussen', type: 'dir' });
    // a folder that is a link by the time it is looked in
    make({ u: {} }, p('innen'));
    const s = w.sftp;
    const { list } = s;
    s.list = async (q, o) => { if (String(q) === p('innen/u')) { fs.rmdirSync(p('innen/u')); fs.symlinkSync('../aussen', p('innen/u')); } return list.call(s, q, o); };
    assert.deepEqual((await find('ziel', { dir: p('innen') })).names, ['ziel-link', 'ziel.txt']);
  });

  it('hundreds of links: where they lead is asked together, not one after the other', async () => {
    for (let i = 0; i < 300; i++) fs.symlinkSync(i % 2 ? '/nirgends' : home, p('l' + String(i).padStart(3, '0')));
    const s = await w._sftp();
    const { readlink } = s;
    let on = 0;
    let most = 0;
    // how many of them wait for an answer at the same time
    s.readlink = async (q) => { most = Math.max(most, ++on); try { await new Promise((r) => { setTimeout(r, 5); }); return await readlink.call(s, q); } finally { on--; } };
    const r = await find('l');
    s.readlink = readlink;
    assert.deepEqual([r.items.length, most], [300, 32]);
    assert.deepEqual(r.items.slice(0, 2).map((e) => e.link), [{ target: home, type: 'dir' }, { target: '/nirgends', type: null }]);
  });

  it('hidden ones only when asked; the bin and unfinished things of GateControl never', async () => {
    make({ '.env': '', '.config': { 'env.txt': '' }, env: '', weg_env: '', [`.gc-${'a'.repeat(24)}.part`]: '' });
    await act({ op: 'remove', dir: id(home), ids: [id('weg_env')] });
    const r = await find('env');
    assert.deepEqual([r.names, r.left.hidden > 0], [['env'], true]);
    assert.deepEqual((await find('env', { hidden: true })).names, ['.config/env.txt', '.env', 'env']);
    assert.deepEqual((await find('.gc-', { hidden: true })).names, []);
  });

  it('what could not be looked at is said', async () => {
    make({ zu: { x: '' }, riesig: { x: '' }, langsam: { x: '' }, weg: {}, auf: { x: '' } });
    const s = w.sftp;
    const { list } = s;
    s.list = async (q, o) => {
      const n = path.basename(String(q));
      if (n === 'zu') throw new SftpError('denied');
      if (n === 'langsam') throw new SftpError('timeout');
      if (n === 'weg') throw new SftpError('not_found');
      const r = await list.call(s, q, o);
      return n === 'riesig' ? { ...r, more: true } : r;
    };
    const r = await find('x');
    assert.deepEqual([r.names, r.over, r.left.denied, r.left.long], [['auf/x', 'riesig/x'], 'end', 1, 2]);
  });

  it('limits: matches, entries, depth, time', async () => {
    make({ v: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`x${i}`, ''])), a: { b: { c: { x: '' } } } });
    const s = await w._sftp();
    const run = async (o) => {
      const f = new Search({ from: Buffer.from(home), text: 'x', limits: o });
      const found = [];
      for (let i = 0; i < 50; i++) { const r = await f.go(s); found.push(...r.found); if (r.done) return { n: found.length, over: r.over, depth: r.left.depth, seen: r.seen }; }
      throw new Error('no end');
    };
    assert.deepEqual(await run({ found: 10 }), { n: 10, over: 'found', depth: 0, seen: (await run({ found: 10 })).seen });
    assert.equal((await run({ found: 31 })).over, 'end', 'exactly so many: nothing is missing');
    assert.equal((await run({ seen: 5 })).over, 'seen');
    assert.deepEqual([(await run({ depth: 1 })).depth, (await run({ depth: 1 })).n], [1, 30]);
    assert.equal((await run({ work: 0 })).over, 'time');
    for (const bad of ['', '   ', 'x'.repeat(101), null, 5, { a: 1 }]) await act({ op: 'find', dir: id(home), text: bad }, 400);
  });

  it('/proc and /sys are left out from above, and searched when begun in there', () => {
    const at = (from) => new Search({ from: Buffer.from(from), text: 'x' });
    const all = [at('/'), at('/proc/self'), at('/home')];
    assert.deepEqual(all.map((f) => f.skip.map(String)), [['/proc', '/sys'], ['/sys'], ['/proc', '/sys']]);
    all.forEach((f) => f.stop());
  });

  it('it works only while somebody asks; stopped, a new one or the end of the access: nothing goes on', async () => {
    make({ a: { b: { x: '' } } });
    const s = w.sftp;
    let n = 0;
    const { list } = s;
    s.list = async (q, o) => { n++; return list.call(s, q, o); };
    const one = await act({ op: 'find', dir: id(home), text: 'x' });
    await new Promise((r) => { setTimeout(r, 100); });
    assert.equal(n, 0);
    const two = await act({ op: 'find', dir: id(home), text: 'x' });
    await act({ op: 'find_go', search: one.search }, 404);
    await act({ op: 'find_stop', search: one.search });
    assert.equal(w.search.id, two.search, 'stopping the old one does not touch the new one');
    await act({ op: 'find_stop', search: two.search });
    await act({ op: 'find_go', search: two.search }, 404);
    // in the middle
    const three = await act({ op: 'find', dir: id(home), text: 'x' });
    let go;
    s.list = async (q, o) => { await new Promise((r) => { go = r; }); return list.call(s, q, o); };
    const going = supertest(app).post('/x/do').send({ op: 'find_go', search: three.search }).then((r) => r);
    while (!go) await new Promise((r) => { setTimeout(r, 5); });
    w.close('access_revoked');
    go();
    assert.equal((await going).status, 410);
    assert.equal(w.search, null);
    // left alone: gone by itself
    const f = new Search({ from: Buffer.from('/'), text: 'x' });
    f.timer._onTimeout();
    await assert.rejects(f.go(s), (e) => e.code === 'not_found');
  });

  it('only looking is enough for it', async () => {
    make({ x: '' });
    w.close(); await w.ending; await device.idle();
    w = area({ write: false });
    await act({ op: 'start' });
    assert.deepEqual((await find('x')).names, ['x']);
  });
});
