'use strict';

// Folders and several files as a ZIP (services/remote/files/zip.js, docs/feature-ssh-files.md): requests through Express,
// an ssh2 connection and the real sftp-server, in a folder of the test; read back by Python's zipfile.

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
const { Workspace, limits } = require('../src/services/remote/files/workspace');
const zip = require('../src/services/remote/files/zip');
const { handlers } = require('../src/routes/remoteFiles');

const id = (s) => Buffer.from(s).toString('base64url');
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const READ = `
import sys, zipfile, json, base64
z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None
print(json.dumps([{'name': i.filename, 'size': i.file_size, 'packed': i.compress_size, 'mode': i.external_attr >> 16, 'date': list(i.date_time), 'data': base64.b64encode(z.read(i)).decode() if i.file_size < 100000 else None} for i in z.infolist()]))
`;

describe('zip', { skip: real.skip }, () => {
  let home, device, w, log, app, tmp;
  const p = (...a) => path.join(home, ...a);
  const act = async (body, status = 200) => { const r = await supertest(app).post('/x/do').send(body); assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
  const lines = (a) => log.filter(([x]) => x === a).map(([, d]) => d);
  const make = (tree, at = home) => { for (const [k, v] of Object.entries(tree)) { if (typeof v === 'object' && !Buffer.isBuffer(v)) { fs.mkdirSync(path.join(at, k)); make(v, path.join(at, k)); } else fs.writeFileSync(path.join(at, k), v); } };
  /** Written to a file and read by Python → { name: { … } } */
  const readZip = (bytes) => { const f = path.join(tmp, crypto.randomBytes(6).toString('hex')); fs.writeFileSync(f, bytes); const l = JSON.parse(execFileSync('python3', ['-I', '-c', READ, f], { maxBuffer: 1 << 28 })); fs.rmSync(f); return Object.assign(Object.fromEntries(l.map((e) => [e.name, { ...e, text: e.data == null ? null : Buffer.from(e.data, 'base64').toString() }])), {}); };
  const fetch = async (key) => supertest(app).get('/x/download/' + key).buffer(true).parse((res, cb) => { const b = []; res.on('data', (d) => b.push(d)); res.on('end', () => cb(null, Buffer.concat(b))); res.on('error', cb); });
  const typeOf = (q) => { try { const a = fs.lstatSync(q); return a.isSymbolicLink() ? 'link' : a.isDirectory() ? 'dir' : 'file'; } catch { return 'file'; } };
  const look = (names, o = {}, status) => act({ op: 'zip', seen: names.map((n) => typeOf(path.join(o.dir || home, n))), ...o, dir: id(o.dir || home), ids: names.map(id) }, status);
  // a single link as root is asked about first: agreed
  const get = async (names, o = {}) => { let a = await look(names, o); if (a.ask) a = await look(names, { ...o, to: a.ask.id }); const r = await fetch(a.download); assert.equal(r.status, 200); return { ...a, head: r.headers, raw: r.body, in: readZip(r.body) }; };

  const area = (o = {}) => { const mine = log; return new Workspace({ person: 1, account: 'demo', write: true, connect: () => device.connect(), audit: (a, d) => mine.push([a, d]), ...o }); };
  before(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-zip-')));
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-zip-out-'));
    device = await bridge.start({ cwd: home });
    const h = handlers({ workspaceOf: () => w, personOf: () => 1, csrf: (req, res, next) => next() });
    app = express();
    app.use(express.json());
    app.post('/x/do', h.act);
    app.get('/x/download/:key', h.download);
  });
  beforeEach(async () => {
    if (w) { w.close(); await w.ending; await device.idle(); }
    for (const f of fs.readdirSync(home)) { try { fs.chmodSync(p(f), 0o755); } catch { /* a link */ } fs.rmSync(p(f), { recursive: true, force: true }); }
    log = [];
    w = area();
    await act({ op: 'start' });
  });
  after(async () => { if (w) { w.close(); await w.ending; await device.idle(); } if (device) await device.stop(); for (const d of [home, tmp]) fs.rmSync(d, { recursive: true, force: true }); });

  it('a folder with everything in it: contents, empty folders, times and modes; one line in the log', async () => {
    const big = crypto.randomBytes(700000);
    make({ web: { 'ä b.txt': 'umlaut', leer: {}, 'null': '', css: { 'a.css': 'x'.repeat(50000), tief: { t: 't' } }, 'bild.png': big } });
    fs.chmodSync(p('web', 'ä b.txt'), 0o4751);
    fs.utimesSync(p('web', 'ä b.txt'), 1700000000, 1700000000);
    const r = await get(['web']);
    assert.deepEqual([r.name, r.files, r.left, r.size], ['web.zip', 5, 0, 6 + 50000 + 1 + 700000]);
    assert.match(r.head['content-disposition'], /filename\*=UTF-8''web\.zip$/);
    assert.equal(r.head['content-type'], 'application/octet-stream');
    assert.deepEqual(Object.keys(r.in).sort(), ['web/', 'web/bild.png', 'web/css/', 'web/css/a.css', 'web/css/tief/', 'web/css/tief/t', 'web/leer/', 'web/null', 'web/ä b.txt'].sort());
    const a = r.in['web/ä b.txt'];
    assert.deepEqual([a.text, (a.mode & 0o7777).toString(8), a.date], ['umlaut', '751', [2023, 11, 14, 22, 13, 20]], 'no setuid');
    assert.ok(r.in['web/css/a.css'].packed < 1000 && r.in['web/css/a.css'].text === 'x'.repeat(50000));
    assert.equal(r.in['web/bild.png'].size, 700000);
    assert.deepEqual(lines('download').map((d) => [d.path, d.zip, d.count, d.size, d.broken]), [[p('web'), true, 5, r.raw.length, undefined]]);
    assert.equal(w.transfers, 0);
    assert.equal(w.zips, 0);
  });

  it('several: named after the folder they lie in', async () => {
    make({ web: { a: 'a', b: { c: 'c' }, d: 'd' } });
    const r = await get(['a', 'b'], { dir: p('web') });
    assert.equal(r.name, 'web.zip');
    assert.deepEqual(Object.keys(r.in).sort(), ['a', 'b/', 'b/c']);
    assert.deepEqual(lines('download').map((d) => [d.path, d.chosen]), [[p('web'), 2]]);
  });

  it('links are not followed and not packed, pipes neither: a list at the end says so — in the language of the page', async () => {
    make({ web: { echt: 'x' }, geheim: { schluessel: 'GEHEIM' } });
    fs.symlinkSync('../geheim', p('web', 'raus'));
    fs.symlinkSync('/etc/passwd', p('web', 'pw'));
    execFileSync('mkfifo', [p('web', 'rohr')]);
    const r = await get(['web']);
    assert.equal(r.left, 3);
    assert.deepEqual(Object.keys(r.in).sort(), ['Nicht enthalten.txt', 'web/', 'web/echt']);
    assert.ok(!r.raw.includes('GEHEIM'));
    for (const l of ['web/raus – Verknüpfung', 'web/pw – Verknüpfung', 'web/rohr – keine normale Datei']) assert.ok(r.in['Nicht enthalten.txt'].text.includes(l), l);
    assert.ok((await get(['web'], { lang: 'en' })).in['Not included.txt'].text.includes('web/raus – link'));
    // chosen itself, a link means what it leads to, as with a download
    const l = await get(['raus'], { dir: p('web') });
    assert.deepEqual([l.name, Object.keys(l.in).sort()], ['raus.zip', ['raus/', 'raus/schluessel']]);
    assert.equal(lines('download').at(-1).path, p('geheim'), 'the log names where it leads');
  });

  it('no name leads out of the folder it is unpacked in, none reads differently, none covers another', async () => {
    const names = ['..\\..\\boese.bat', 'C:\\x', 'a:b', 'a_b', 'nul\nzeile', 'foto\u202egpj.exe', 'punkt.', '.. ', '...', 'normal.txt', '-rf'];
    make({ x: Object.fromEntries(names.map((n) => [n, n])) });
    fs.writeFileSync(Buffer.concat([Buffer.from(p('x') + '/'), Buffer.from([0x66, 0xff])]), 'latin');
    const r = await get(['x']);
    const got = Object.keys(r.in).filter((n) => n !== 'x/').map((n) => n.slice(2));
    assert.equal(got.length, names.length + 1);
    for (const n of got) { assert.ok(!/[\\/:\u0000-\u001f\u202e]/.test(n) && !['', '.', '..'].includes(n) && !/[. ]$/.test(n), JSON.stringify(n)); }
    assert.deepEqual(Object.values(r.in).filter((e) => e.text && e.text !== 'latin').map((e) => e.text).sort(), names.slice().sort(), 'every one with its own contents');
    assert.ok(got.includes('normal.txt') && got.includes('fÿ'));
  });

  it('names Windows and macOS take for the same, and names of devices: each file gets one of its own', async () => {
    make({ x: { 'Datei.txt': '1', 'datei.txt': '2', 'DATEI.TXT': '3', 'datei (2).txt': '4', CON: '5', 'nul.txt': '6', 'Com1.log': '7', 'lpt9': '8', 'aux .x': '9', console: '10', 'com.txt': '11' } });
    const r = await get(['x']);
    const got = Object.keys(r.in).filter((n) => n !== 'x/').map((n) => n.slice(2));
    assert.equal(new Set(got.map((n) => n.toLowerCase())).size, 11);
    assert.deepEqual(got.map((n) => Number(r.in['x/' + n].text)).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    for (const n of ['_CON', '_nul.txt', '_Com1.log', '_lpt9', '_aux .x', 'console', 'com.txt']) assert.ok(got.includes(n), n);
    assert.ok(got.every((n) => !/txt./i.test(n)), 'the ending stays at the end');
  });

  it('twenty thousand names that all end up the same: quick, and the process answers others meanwhile', async () => {
    const raws = Array.from({ length: 20000 }, (_, i) => Buffer.from(Array.from({ length: 4 }, (__, j) => 1 + ((i >> (4 * j)) & 15)).map((c) => (c >= 9 ? c + 5 : c))));
    const folder = (n) => ({ closed: null, lstat: async () => ({ type: 'dir', size: 0 }), realpath: async (q) => ({ raw: Buffer.from(q) }), list: async () => ({ more: false, entries: raws.slice(0, n).map((raw) => ({ raw, attrs: { type: 'file', size: 0, mode: 0o100644, mtime: 1 } })) }) });
    let longest = 0;
    let last = performance.now();
    const t = setInterval(() => { const x = performance.now(); longest = Math.max(longest, x - last); last = x; }, 5);
    const began = performance.now();
    const cpu = process.cpuUsage();
    const { list } = await zip.plan(folder(20000), [{ path: Buffer.from('/d'), name: Buffer.from('d') }]);
    const { user } = process.cpuUsage(cpu);
    clearInterval(t);
    assert.equal(new Set(list.map((e) => e.path)).size, 20001);
    assert.ok(user < 2e6, `${user} µs of work`); // it was 60 s and more
    assert.ok(longest < 1000 && performance.now() - began < 20000, `stood still for ${longest} ms`);
    // the 30 seconds count inside a folder as well
    const { now } = performance;
    let extra = 0;
    performance.now = () => now.call(performance) + (extra += 1000);
    try { await assert.rejects(zip.plan(folder(20000), [{ path: Buffer.from('/d'), name: Buffer.from('d') }]), (e) => e.code === 'zip_slow'); } finally { performance.now = now; }
  });

  it('links chosen among several: followed by an account, and it is said where; left out and listed as root', async () => {
    make({ web: { echt: 'x', b: 'b' }, geheim: { schluessel: 'GEHEIM' } });
    fs.symlinkSync('../geheim', p('web', 'raus'));
    w.trash.root = false;
    const r = await get(['echt', 'raus'], { dir: p('web') });
    assert.deepEqual([r.links, Object.keys(r.in).sort()], [[{ name: 'raus', to: p('geheim') }], ['echt', 'raus/', 'raus/schluessel']]);
    assert.deepEqual(lines('download').at(-1).links, [p('geheim')]);
    w.trash.root = true;
    const q = await get(['echt', 'raus'], { dir: p('web') });
    assert.deepEqual([q.links, q.left, Object.keys(q.in).sort()], [undefined, 1, ['Nicht enthalten.txt', 'echt']]);
    assert.ok(q.in['Nicht enthalten.txt'].text.includes('raus – Verknüpfung') && !q.raw.includes('GEHEIM'));
    // alone it is what was meant
    const l = await get(['raus'], { dir: p('web') });
    assert.deepEqual([l.links, lines('download').at(-1).path], [[{ name: 'raus', to: p('geheim') }], p('geheim')]);
  });

  it('what was shown is what is packed: a folder exchanged for a link before the first look is refused', async () => {
    make({ geheim: { schluessel: 'GEHEIM' } });
    fs.symlinkSync('geheim', p('bilder'));
    for (const root of [false, true]) {
      w.trash.root = root;
      for (const seen of [['dir'], ['file']]) assert.equal((await act({ op: 'zip', dir: id(home), ids: [id('bilder')], seen }, 409)).error, 'changed');
      assert.equal((await act({ op: 'zip', dir: id(home), ids: [id('geheim')], seen: ['link'] }, 409)).error, 'changed');
    }
    for (const seen of [undefined, [], ['dir', 'dir'], [1]]) await act({ op: 'zip', dir: id(home), ids: [id('geheim')], seen }, 400);
    assert.equal(w.zips, 0);
  });

  it('a single link as root: where it leads is said first, and only that is agreed to', async () => {
    make({ geheim: { schluessel: 'GEHEIM' }, anders: { x: 'ANDERS' } });
    fs.symlinkSync('geheim', p('raus'));
    w.trash.root = true;
    const q = { op: 'zip', dir: id(home), ids: [id('raus')], seen: ['link'] };
    assert.deepEqual(await act(q), { ok: true, ask: { name: 'raus', to: p('geheim'), id: id(p('geheim')) } });
    assert.deepEqual([w.zips, lines('download')], [0, []]);
    assert.deepEqual(Object.keys((await get(['raus'], { to: id(p('geheim')) })).in).sort(), ['raus/', 'raus/schluessel']);
    fs.rmSync(p('raus')); fs.symlinkSync('anders', p('raus'));
    assert.equal((await act({ ...q, to: id(p('geheim')) }, 409)).error, 'changed');
    assert.equal(w.zips, 0);
  });

  it('what cannot be read is left out and listed; gone between looking and packing as well', async () => {
    make({ web: { a: 'a', b: 'b', c: 'c' } });
    const s = w.sftp;
    const { openFile } = s;
    s.openFile = async (q, how, m) => { if (String(q).endsWith('/b')) throw new SftpError('denied'); return openFile.call(s, q, how, m); };
    const a = await act({ op: 'zip', dir: id(home), ids: [id('web')], seen: ['dir'] });
    fs.rmSync(p('web', 'c'));
    const got = readZip((await fetch(a.download)).body);
    assert.deepEqual(Object.keys(got).sort(), ['Nicht enthalten.txt', 'web/', 'web/a']);
    assert.ok(/web\/b – keine Leserechte/.test(got['Nicht enthalten.txt'].text) && /web\/c – inzwischen weg/.test(got['Nicht enthalten.txt'].text));
    s.list = async () => { throw new SftpError('denied'); };
    assert.equal((await act({ op: 'zip', dir: id(home), ids: [id('web')], seen: ['dir'] })).left, 1);
    s.lstat = async () => { throw new SftpError('denied'); };
    assert.equal((await act({ op: 'zip', dir: id(home), ids: [id('web')], seen: ['dir'] }, 403)).error, 'denied', 'nothing at all: no ZIP');
  });

  it('a file swapped for a link after looking is not followed', async () => {
    make({ web: { a: 'a' }, geheim: 'GEHEIM' });
    const a = await act({ op: 'zip', dir: id(home), ids: [id('web')], seen: ['dir'] });
    fs.rmSync(p('web', 'a'));
    fs.symlinkSync('../geheim', p('web', 'a'));
    const { body } = await fetch(a.download);
    assert.ok(/web\/a – keine normale Datei/.test(readZip(body)['Nicht enthalten.txt'].text) && !body.includes('GEHEIM'));
  });

  it('a file or a folder exchanged at any request, for ever or for a moment: nothing of what lies behind the link is packed', async () => {
    for (const what of ['d', 'd/x', 'd/t']) {
      for (const back of [0, 1, 3]) {
        let k = 1;
        for (; k < 300; k++) {
          for (const f of ['d', 'zu', 'weg']) fs.rmSync(p(f), { recursive: true, force: true });
          make({ d: { x: 'harmlos', t: { x: 'tief' } }, zu: { x: 'GEHEIM, laenger', t: { x: 'GEHEIM, laenger' } } });
          const s = await w._sftp();
          const { _ask } = s;
          const there = () => { fs.renameSync(p(what), p('weg')); fs.symlinkSync(p('zu', what === 'd/x' ? 'x' : what === 'd' ? '.' : 't'), p(what)); };
          const again = () => { if (fs.existsSync(p('weg'))) { fs.rmSync(p(what)); fs.renameSync(p('weg'), p(what)); } };
          let n = 0;
          let last = Promise.resolve();
          // one after the other, also what is sent together: every order can happen
          s._ask = (...a) => { const r = last.then(() => { if (a[0] !== 5) { n++; if (n === k) there(); if (back && n === k + back) again(); } return _ask.apply(s, a); }); last = r.catch(() => {}); return r; };
          let got = null;
          try { const { download } = await w.zipAsk(id(home), [id('d')], { seen: ['dir'] }); const z = await w.downloadTake(download); const b = []; for await (const c of z.body) b.push(c); got = readZip(Buffer.concat(b)); } catch (e) { if (!(e instanceof SftpError)) throw e; }
          s._ask = _ask;
          for (const e of Object.values(got || {})) assert.ok(!(e.text || '').includes('GEHEIM'), `${what}, request ${k}, back after ${back}: ${e.name}`);
          if (n < k) { assert.equal(got['d/x'].text + got['d/t/x'].text, 'harmlostief'); break; }
        }
        assert.ok(k > 15 && k < 300);
      }
    }
  });

  it('too much is refused before anything is read', async () => {
    make({ web: { a: '' } });
    fs.truncateSync(p('web', 'a'), 20 * 1024 ** 3 + 1);
    assert.equal((await act({ op: 'zip', dir: id(home), ids: [id('web')], seen: ['dir'] }, 413)).error, 'zip_large');
    const s = w.sftp;
    const { list } = s;
    s.list = async (q) => { const r = await list.call(s, q); return { more: false, entries: Array.from({ length: 50001 }, () => r.entries[0]) }; };
    assert.equal((await act({ op: 'zip', dir: id(home), ids: [id('web')], seen: ['dir'] }, 409)).error, 'too_many');
    // folders without end, each with little in it: the time is up
    const { realpath } = s;
    s.realpath = async (q) => (/\/t$/.test(String(q)) ? { raw: Buffer.from(q) } : realpath.call(s, q));
    s.list = async () => { await wait(5); return { more: false, entries: [{ raw: Buffer.from('t'), attrs: { type: 'dir', mode: 0o755 } }] }; };
    const { now } = performance;
    let extra = 0;
    performance.now = () => now.call(performance) + (extra += 200);
    try { assert.equal((await act({ op: 'zip', dir: id(home), ids: [id('web')], seen: ['dir'] }, 409)).error, 'zip_slow'); } finally { performance.now = now; }
    assert.equal(w.zips, 0);
    assert.deepEqual(lines('download'), []);
  });

  it('a file that says nothing of its size: whole, or left out and listed — never cut off', async () => {
    const MB = 1024 * 1024;
    const block = Buffer.alloc(MB, 'x');
    let read = 0;
    const s = { closed: null, realpath: async (q) => ({ raw: Buffer.from(q) }), lstat: async (q) => ({ type: 'file', size: String(q).startsWith('/gross') ? 3 * MB : 0 }), openFile: async (q) => String(q), fstat: async (h) => ({ type: 'file', size: h.startsWith('/gross') ? 3 * MB : 0 }), closeHandle: async () => {},
      contents: async function* (h) { const end = h === '/endlos' ? Infinity : h === '/genau' ? 2 : h === '/leer' ? 0 : 3; for (let i = 0; i < end; i++) { read++; yield block; } } };
    const list = (...n) => n.map((x) => ({ src: Buffer.from('/' + x), path: x, dir: false, size: 0 }));
    const out = [];
    for await (const c of zip.pack(s, { list: list('genau', 'endlos', 'leer', 'laenger'), left: [] })) out.push(c);
    const got = readZip(Buffer.concat(out));
    assert.deepEqual([got.genau.size, got.leer.size, Object.keys(got).sort()], [2 * MB, 0, ['Nicht enthalten.txt', 'genau', 'leer']]);
    for (const n of ['endlos', 'laenger']) assert.ok(got['Nicht enthalten.txt'].text.includes(n + ' – nennt keine Größe'), n);
    assert.ok(read < 12);
    // what is really read counts, not what was said before
    await assert.rejects((async () => { for await (const c of zip.pack(s, { list: list('gross1', 'gross2'), left: [] }, { max: 5 * MB })) out.push(c); })(), (e) => e.code === 'zip_large');
  });

  it('/proc as it is: a text there comes whole', { skip: !fs.existsSync('/proc/self/limits') }, async () => {
    const { dir } = await act({ op: 'list', dir: id('/proc/self') }); // the real one, as the page has it
    const got = await get(['limits'], { dir: Buffer.from(dir, 'base64url').toString() });
    assert.ok(/Max open files/.test(got.in.limits.text) && got.in.limits.text.endsWith('\n'));
  });

  it('the numbers of ZIP64, tried with small ones', async () => {
    make({ web: { a: 'a'.repeat(3000), b: 'b', c: { d: 'd' } } });
    const s = await w._sftp();
    const plan = await zip.plan(s, [{ path: Buffer.from(p('web')), name: Buffer.from('web') }]);
    const out = [];
    for await (const c of zip.pack(s, plan, { big: 10 })) out.push(c);
    const got = readZip(Buffer.concat(out));
    assert.deepEqual([got['web/a'].text, got['web/b'].text, got['web/c/d'].text], ['a'.repeat(3000), 'b', 'd']);
  });

  it('the access ends in the middle: the answer breaks off, the place is free, no handle stays', async () => {
    make({ web: { ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}.png`, crypto.randomBytes(2000000)])) } });
    const a = await act({ op: 'zip', dir: id(home), ids: [id('web')], seen: ['dir'] });
    const t = await w.downloadTake(a.download);
    const it = t.body[Symbol.asyncIterator]();
    for (let i = 0; i < 20; i++) await it.next();
    assert.equal(w.transfers, 1);
    w.close('access_revoked');
    await assert.rejects((async () => { for (;;) if ((await it.next()).done) return; })());
    assert.equal(w.transfers, 0);
    assert.deepEqual(lines('download').map((d) => d.broken), [true]);
  });

  it('two looked at and not fetched, no third; fetched once only; not fetched, they go', async () => {
    make({ web: { a: 'a' } });
    const ask = (status) => act({ op: 'zip', dir: id(home), ids: [id('web')], seen: ['dir'] }, status);
    const [one] = [await ask(), await ask()];
    assert.equal((await ask(429)).error, 'busy');
    assert.equal((await fetch(one.download)).status, 200);
    assert.equal((await fetch(one.download)).status, 404);
    await ask();
    for (const bad of [{ ids: [] }, { ids: 'a' }, { ids: [id('web'), id('web')], seen: ['dir', 'dir'] }, { ids: ['..'] }, { dir: null }]) await act({ op: 'zip', dir: id(home), ids: [id('web')], seen: ['dir'], ...bad }, 400);
    assert.ok(limits.stallDown > 0);
  });

  it('only looking is enough for it', async () => {
    make({ web: { a: 'a' } });
    w.close(); await w.ending; await device.idle();
    w = area({ write: false });
    await act({ op: 'start' });
    assert.equal((await get(['web'])).in['web/a'].text, 'a');
  });
});
