'use strict';

// services/remote/files/sftp.js (docs/feature-ssh-files.md): SFTP on any channel — against the real sftp-server of
// OpenSSH, through a real ssh2 connection (public API only), and against a server that lies.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Duplex, Transform } = require('node:stream');
const real = require('./helpers/sftpServer');
const { Sftp, SftpError, MAX_PACKET } = require('../src/services/remote/files/sftp');

const code = (c) => (e) => e instanceof SftpError && e.code === c;
const collect = async (gen) => { const parts = []; for await (const d of gen) parts.push(Buffer.from(d)); return Buffer.concat(parts); };
const within = (p, ms) => Promise.race([p, new Promise((_, no) => { setTimeout(() => no(new Error(`nothing within ${ms} ms`)), ms).unref(); })]);

describe('SFTP against the sftp-server of OpenSSH', { skip: real.skip }, () => {
  let dir, s, child;
  const p = (...a) => path.join(dir, ...a);
  before(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-sftp-')));
    const r = real.start({ cwd: dir });
    child = r.child;
    s = await Sftp.open(r.stream);
  });
  after(() => { s.close(); child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('starts in the current folder and knows the extensions', async () => {
    assert.equal((await s.realpath('.')).name, dir);
    assert.ok(s.has('posix-rename@openssh.com'));
    assert.ok(s.readSize > 32 * 1024, 'the limits of the server are used');
  });

  it('writes and reads a large file unchanged, with progress', async () => {
    const data = crypto.randomBytes(5 * 1024 * 1024 + 17);
    let seen = 0;
    const h = await s.openFile(p('large'), 'create', 0o600);
    const end = await s.writeAll(h, (async function* () { for (let i = 0; i < data.length; i += 70001) yield data.subarray(i, i + 70001); })(), { onProgress: (n) => { seen += n; } });
    await s.closeHandle(h);
    assert.equal(end, data.length);
    assert.equal(seen, data.length);
    assert.ok(fs.readFileSync(p('large')).equals(data));
    const r = await s.openFile(p('large'), 'read');
    assert.ok((await collect(s.contents(r))).equals(data));
    assert.ok((await collect(s.contents(r, { offset: data.length - 5 }))).equals(data.subarray(-5)));
    assert.equal((await collect(s.contents(r, { offset: data.length }))).length, 0);
    await s.closeHandle(r);
  });

  it('goes on at an offset (an upload that broke off)', async () => {
    fs.writeFileSync(p('part'), 'abc');
    const h = await s.openFile(p('part'), 'write');
    await s.writeAll(h, [Buffer.from('def')], { offset: 3 });
    await s.closeHandle(h);
    assert.equal(fs.readFileSync(p('part'), 'utf8'), 'abcdef');
  });

  it('reads a file whose reported size is 0 (/proc)', { skip: process.platform !== 'linux' }, async () => {
    const h = await s.openFile('/proc/self/status', 'read');
    assert.equal((await s.fstat(h)).size, 0);
    assert.match((await collect(s.contents(h))).toString(), /^Name:/);
    await s.closeHandle(h);
  });

  it('a new file needs a mode, is never writable for everyone and never follows a link', async () => {
    await assert.rejects(s.openFile(p('x'), 'create'), code('invalid'));
    const h = await s.openFile(p('own'), 'create', 0o600);
    assert.equal((await s.fstat(h)).mode & 0o777, 0o600);
    await s.fsetstat(h, { mode: 0o640 });
    await s.closeHandle(h);
    assert.equal(fs.statSync(p('own')).mode & 0o777, 0o640);
    await assert.rejects(s.openFile(p('own'), 'create', 0o600), code('failure'));
    fs.symlinkSync(p('elsewhere'), p('trap'));
    await assert.rejects(s.openFile(p('trap'), 'create', 0o600), code('failure'));
    assert.equal(fs.existsSync(p('elsewhere')), false);
    await assert.rejects(s.mkdir(p('d')), code('invalid'));
  });

  it('lists types without following links and says when there is more', async () => {
    fs.mkdirSync(p('list'));
    fs.mkdirSync(p('list', 'sub'));
    fs.writeFileSync(p('list', 'f'), '12345');
    fs.symlinkSync('sub', p('list', 'l'));
    const { entries, more } = await s.list(p('list'));
    assert.equal(more, false);
    assert.deepEqual(entries.map((e) => [e.name, e.attrs.type]).sort(), [['f', 'file'], ['l', 'link'], ['sub', 'dir']]);
    assert.equal(entries.find((e) => e.name === 'f').attrs.size, 5);
    assert.equal((await s.stat(p('list', 'l'))).type, 'dir');
    assert.equal((await s.readlink(p('list', 'l'))).name, 'sub');
    const cut = await s.list(p('list'), { max: 2 });
    assert.equal(cut.entries.length, 2);
    assert.equal(cut.more, true);
  });

  it('opens names with special characters and names that are not UTF-8', async () => {
    const names = ['Müller & Söhne.txt', `it's "q"`, '$(id) `id`; rm -rf x', '-rf', '*', 'two\nlines', ' ', 'back\\slash', '😀'];
    fs.mkdirSync(p('names'));
    for (const n of names) fs.writeFileSync(p('names', n), 'x');
    const odd = Buffer.concat([Buffer.from(p('names') + '/bad'), Buffer.from([0xff])]);
    fs.writeFileSync(odd, 'odd');
    const { entries } = await s.list(p('names'));
    assert.deepEqual(entries.filter((e) => e.utf8).map((e) => e.name).sort(), [...names].sort());
    const bad = entries.find((e) => !e.utf8);
    const h = await s.openFile(Buffer.concat([Buffer.from(p('names') + '/'), bad.raw]), 'read');
    assert.equal((await collect(s.contents(h))).toString(), 'odd');
    await s.closeHandle(h);
    for (const q of ['', 'a\0b', 'x'.repeat(5000), null, 7]) await assert.rejects(async () => s.lstat(q), code('invalid'));
  });

  it('rename never replaces, replace does', async () => {
    fs.writeFileSync(p('a'), 'a');
    fs.writeFileSync(p('b'), 'b');
    await assert.rejects(s.rename(p('a'), p('b')), code('failure'));
    assert.equal(fs.readFileSync(p('b'), 'utf8'), 'b');
    await s.replace(p('a'), p('b'));
    assert.equal(fs.readFileSync(p('b'), 'utf8'), 'a');
  });

  it('folders, links and refusals', async () => {
    await s.mkdir(p('dir'), 0o700);
    assert.equal(fs.statSync(p('dir')).mode & 0o777, 0o700);
    fs.symlinkSync(p('dir'), p('dirlink'));
    await s.unlink(p('dirlink'));
    assert.ok(fs.existsSync(p('dir')));
    await s.rmdir(p('dir'));
    await assert.rejects(s.lstat(p('dir')), code('not_found'));
    await assert.rejects(s.openFile(p('dir', 'x'), 'read'), code('not_found'));
  });

  it('tells the free space', async () => {
    const v = await s.space(dir);
    assert.ok(v.total > 0 && v.free <= v.total);
    assert.equal(v.readOnly, false);
    assert.equal(v.id, (await s.space(dir)).id);
  });

  it('a disk that is full is an error, not a short file', { skip: !fs.existsSync('/dev/full') }, async () => {
    const h = await s.openFile('/dev/full', 'write');
    await assert.rejects(s.writeAll(h, [Buffer.alloc(300000)]), code('failure'));
    await s.closeHandle(h);
  });

  it('a refusal does not wait for a source that stands still', { skip: !fs.existsSync('/dev/full') }, async () => {
    const h = await s.openFile('/dev/full', 'write');
    const src = (async function* () { yield Buffer.alloc(10); await new Promise(() => {}); })();
    await assert.rejects(within(s.writeAll(h, src), 3000), code('failure'));
    await s.closeHandle(h);
  });

  it('close() ends an upload whose source stands still, and everything after it', async () => {
    const r = real.start({ cwd: dir });
    const c = await Sftp.open(r.stream);
    const h = await c.openFile(p('cut'), 'create', 0o600);
    const src = (async function* () { yield Buffer.alloc(10); await new Promise(() => {}); })();
    const up = c.writeAll(h, src);
    setTimeout(() => c.close('ended'), 50);
    await assert.rejects(within(up, 3000), code('ended'));
    await assert.rejects(c.lstat(dir), code('ended'));
    r.child.kill();
  });
});

describe('SFTP through ssh2, public channels only', { skip: real.skip }, () => {
  it('speaks on the subsystem and on the channel of a command', async () => {
    const { Client, Server } = require('ssh2');
    const bridge = (ch) => { const r = real.start({ cwd: os.tmpdir() }); r.stream.pipe(ch); ch.pipe(r.stream); ch.on('close', () => r.child.kill()); };
    const srv = new Server({ hostKeys: [require('./helpers/sshBridge').hostKey()] }, (c) => {
      c.on('error', () => {});
      c.on('authentication', (x) => x.accept());
      c.on('session', (ok) => {
        const x = ok();
        x.on('subsystem', (yes, no, info) => { if (info.name === 'sftp') bridge(yes()); else no(); });
        x.on('exec', (yes) => bridge(yes()));
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const c = new Client();
    try {
      await new Promise((r, no) => { c.on('ready', r).on('error', no).connect({ host: '127.0.0.1', port: srv.address().port, username: 'x', password: 'x' }); });
      for (const how of ['subsys', 'exec']) {
        const ch = await new Promise((r, no) => { c[how]('sftp', (e, x) => (e ? no(e) : r(x))); });
        const s = await Sftp.open(ch);
        assert.equal((await s.realpath('.')).name, fs.realpathSync(os.tmpdir()));
        s.close();
      }
    } finally { c.end(); srv.close(); }
  });
});

describe('a server that lies', () => {
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const pkt = (...parts) => { const b = Buffer.concat(parts); return Buffer.concat([u32(b.length), b]); };
  const VERSION = pkt(Buffer.from([2]), u32(3));
  /** Answers the start, then each request with what `reply(id, type)` gives. */
  const liar = (reply, version = VERSION) => {
    let first = true;
    const s = new Duplex({ read() {}, write(b, enc, done) {
      if (first) { first = false; if (version) s.push(version); } else { const a = reply(b.readUInt32BE(5), b[4]); if (a) s.push(a); }
      done();
    } });
    return s;
  };

  it('text before the protocol (a greeting of the account) is refused', async () => {
    await assert.rejects(Sftp.open(liar(null, Buffer.from('Willkommen\n'))), code('protocol'));
  });

  it('no answer: timeout, and the stream is closed', async () => {
    const st = liar(null, null);
    await assert.rejects(Sftp.open(st, { timeoutMs: 50 }), code('timeout'));
    assert.ok(st.destroyed);
    const c = await Sftp.open(liar(() => null), { timeoutMs: 50 });
    await assert.rejects(c.lstat('/x'), code('timeout'));
  });

  const cases = {
    'a packet beyond the limit': () => u32(MAX_PACKET + 1),
    'an empty packet': () => u32(0),
    'an answer to another request': (id) => pkt(Buffer.from([101]), u32(id + 9), u32(0)),
    'another kind of answer': (id) => pkt(Buffer.from([102]), u32(id), u32(1), Buffer.from('h')),
    'a field longer than the packet': (id) => pkt(Buffer.from([105]), u32(id), u32(4)),
    'more extended attributes than bytes': (id) => pkt(Buffer.from([105]), u32(id), u32(0x80000000), u32(0xffffffff)),
  };
  for (const [name, reply] of Object.entries(cases)) {
    it(name, async () => {
      const c = await Sftp.open(liar(reply));
      await assert.rejects(within(c.lstat('/x'), 2000), code('protocol'));
      assert.equal(c.closed.code, 'protocol');
    });
  }

  // ─── findings of the review of #700 (S1–S9) ───
  const s4 = (v) => { const b = Buffer.from(v); return Buffer.concat([u32(b.length), b]); };
  const OK = (id) => pkt(Buffer.from([101]), u32(id), u32(0));
  const HANDLE = (id) => pkt(Buffer.from([102]), u32(id), s4('h'));
  const NAMES = (id, list) => pkt(Buffer.from([104]), u32(id), u32(list.length), ...list.flatMap(([n, attrs]) => [s4(n), s4(''), attrs || u32(0)]));
  const h = Buffer.from('h');
  const folder = (reply) => liar((id, type) => (type === 11 ? HANDLE(id) : type === 12 ? reply(id) : OK(id)));

  for (const [name, rest] of Object.entries({ 'without its number': [], 'with a text beyond the packet': [u32(4), u32(9999)], 'with something behind it': [u32(4), s4('x'), s4('en'), u32(1)] })) {
    it(`S1: a status ${name} ends every request instead of leaving it hanging`, async () => {
      const bad = (id) => pkt(Buffer.from([101]), u32(id), ...rest);
      let c = await Sftp.open(liar(bad));
      const both = [c.lstat('/x'), c.lstat('/y')];
      for (const q of both) await assert.rejects(within(q, 1000), code('protocol'));
      c = await Sftp.open(liar(bad));
      await assert.rejects(within(c.writeAll(h, [Buffer.alloc(100)]), 1000), code('protocol'));
    });
  }

  it('S2: bytes behind the last field are refused in every kind of answer', async () => {
    const junk = Buffer.alloc(1000);
    const answers = {
      103: [(c) => c.read(h, 0, 10), s4('x')], 105: [(c) => c.lstat('/x'), u32(0)], 102: [(c) => c.openFile('/x', 'read'), s4('h')],
      104: [(c) => c.realpath('/x'), Buffer.concat([u32(1), s4('/x'), s4(''), u32(0)])],
    };
    for (const [t, [call, body]] of Object.entries(answers)) {
      const good = await Sftp.open(liar((id) => pkt(Buffer.from([Number(t)]), u32(id), body)));
      await within(call(good), 1000);
      const bad = await Sftp.open(liar((id) => pkt(Buffer.from([Number(t)]), u32(id), body, junk)));
      await assert.rejects(within(call(bad), 1000), code('protocol'), `type ${t}`);
    }
  });

  it('S2: small data does not hold the large piece it arrived in', async () => {
    const c = await Sftp.open(liar((id, type) => {
      if (type !== 5) return null;
      const one = pkt(Buffer.from([103]), u32(id), s4('x'));
      return Buffer.concat([one, u32(200000), Buffer.alloc(150000)]); // the start of another packet behind it
    }));
    const d = await within(c.read(h, 0, 10), 1000);
    assert.equal(d.toString(), 'x');
    assert.ok(d.buffer.byteLength <= Buffer.poolSize, `holds ${d.buffer.byteLength} bytes`);
    c.close();
  });

  it('S2: a file given out byte by byte costs a block, not an object per byte', async () => {
    let n = 0;
    const c = await Sftp.open(liar((id, type) => { if (type !== 5) return null; n++; return n <= 3000 ? pkt(Buffer.from([103]), u32(id), s4('x')) : pkt(Buffer.from([101]), u32(id), u32(1)); }));
    const out = [];
    for await (const d of c.contents(h, { window: 1 })) out.push(d);
    assert.equal(Buffer.concat(out).length, 3000);
    assert.equal(out.length, 1);
  });

  it('S2: names have a length, a folder has a sum', async () => {
    const long = await Sftp.open(folder((id) => NAMES(id, [['a'.repeat(1025)]])));
    await assert.rejects(within(long.list('/x'), 1000), code('protocol'));
    const many = await Sftp.open(folder((id) => NAMES(id, Array.from({ length: 200 }, () => ['b'.repeat(1024)]))));
    const r = await within(many.list('/x', { max: 1e6 }), 10000);
    assert.equal(r.more, true);
    assert.ok(r.entries.length <= 16 * 1024 + 1, `${r.entries.length} names of 1 KiB`);
  });

  it('S3: a folder of nothing but "." ends', async () => {
    let n = 0;
    const c = await Sftp.open(folder((id) => { n++; return NAMES(id, Array.from({ length: 100 }, () => ['.'])); }));
    const r = await within(c.list('/x', { max: 1000 }), 3000);
    assert.deepEqual([r.entries.length, r.more], [0, true]);
    assert.ok(n <= 12, `${n} packets`);
  });

  it('S3: a folder that never ends has a limit in time', async () => {
    const c = await Sftp.open(new (class extends Duplex {
      _read() {}

      _write(b, enc, done) {
        const id = b.length > 9 ? b.readUInt32BE(5) : 0;
        if (b[4] === 1) this.push(VERSION);
        else setTimeout(() => this.push(b[4] === 11 ? HANDLE(id) : b[4] === 12 ? NAMES(id, [['x' + id]]) : OK(id)), 20);
        done();
      }
    })());
    await assert.rejects(within(c.list('/x', { totalMs: 200 }), 2000), code('timeout'));
    assert.equal(c.closed, null, 'the client goes on');
  });

  it('S4: a Uint8Array is written as bytes, anything else is refused', async () => {
    const sent = [];
    const c = await Sftp.open(new (class extends Duplex {
      _read() {}

      _write(b, enc, done) { if (b[4] === 1) this.push(VERSION); else { sent.push(Buffer.from(b.subarray(-3))); this.push(OK(b.readUInt32BE(5))); } done(); }
    })());
    assert.equal(await c.writeAll(h, [new Uint8Array([9, 1, 2, 3]).subarray(1)]), 3);
    assert.deepEqual([...sent[0]], [1, 2, 3]);
    for (const bad of ['text', 5, null, [1], new Uint16Array(2)]) await assert.rejects(within(c.writeAll(h, [bad]), 1000), code('invalid'));
    await assert.rejects(c.write(h, 0, 'text'), code('invalid'));
    assert.equal(sent.length, 1);
  });

  it('S5: a refused block in the middle: the error names where the gapless part ends', async () => {
    let n = 0;
    const c = await Sftp.open(liar((id, type) => { if (type !== 6) return null; n++; return n === 3 ? pkt(Buffer.from([101]), u32(id), u32(4), s4('full'), s4('')) : OK(id); }));
    await assert.rejects(within(c.writeAll(h, [Buffer.alloc(8 * c.writeSize)], { offset: 1000 }), 1000), (e) => e.code === 'failure' && e.confirmed === 1000 + 2 * c.writeSize);
    const torn = (async function* () { yield Buffer.alloc(10); await new Promise((r) => { setTimeout(r, 30); }); throw new Error('gone'); })();
    await assert.rejects(c.writeAll(h, torn), (e) => e.code === 'source' && e.cause.message === 'gone' && e.confirmed === 10);
    assert.equal(c.closed, null);
  });

  it('S6: slow but steady is no timeout, standing still is', async () => {
    const waiting = [];
    const c = await Sftp.open(liar((id) => { waiting.push(id); return null; }), { timeoutMs: 250 });
    const timer = setInterval(() => { if (waiting.length) c.stream.push(OK(waiting.shift())); }, 50);
    try { assert.equal(await within(c.writeAll(h, [Buffer.alloc(20 * c.writeSize)]), 5000), 20 * c.writeSize); } finally { clearInterval(timer); }
    await assert.rejects(within(c.writeAll(h, [Buffer.alloc(10)]), 2000), code('timeout'));
  });

  it('S6: one request that is never answered ends, though others are', async () => {
    const c = await Sftp.open(liar((id, type) => (type === 7 ? null : pkt(Buffer.from([105]), u32(id), u32(0)))), { timeoutMs: 100 });
    const timer = setInterval(() => { c.stat('/x').catch(() => {}); }, 20);
    try { await assert.rejects(within(c.lstat('/x'), 3000), code('timeout')); } finally { clearInterval(timer); }
  });

  it('S6: a limit of its own for one request (the channel of an account), whatever else is answered meanwhile', async () => {
    const c = await Sftp.open(liar((id, type) => (type === 7 ? null : pkt(Buffer.from([105]), u32(id), u32(0)))), { timeoutMs: 20000 });
    c.onceMs = 150;
    const timer = setInterval(() => { c.stat('/x').catch(() => {}); }, 20);
    try { await assert.rejects(within(c.lstat('/x'), 3000), code('timeout')); } finally { clearInterval(timer); }
  });

  it('S7: a size nobody can count is unknown, the folder opens all the same', async () => {
    let n = 0;
    const huge = Buffer.concat([u32(1), Buffer.from('7fffffffffffffff', 'hex')]);
    const c = await Sftp.open(folder((id) => (n++ ? pkt(Buffer.from([101]), u32(id), u32(1)) : NAMES(id, [['good'], ['huge', huge]]))));
    const { entries } = await within(c.list('/x'), 1000);
    assert.deepEqual(entries.map((e) => [e.name, e.attrs.size]), [['good', undefined], ['huge', null]]);
  });

  it('S8: a file that ends too early is an error with whole()', async () => {
    const file = (size) => liar((id, type) => {
      if (type === 8) return pkt(Buffer.from([105]), u32(id), u32(1), Buffer.alloc(4), u32(size));
      if (type === 5 && !file.done) { file.done = true; return pkt(Buffer.from([103]), u32(id), s4('abc')); }
      return pkt(Buffer.from([101]), u32(id), u32(1));
    });
    for (const [size, ok] of [[3, true], [0, true], [4, false]]) {
      file.done = false;
      const c = await Sftp.open(file(size));
      if (ok) assert.equal((await collect(c.whole(h))).toString(), 'abc');
      else await assert.rejects(collect(c.whole(h)), code('short'));
    }
  });

  it('S9: an onProgress that throws ends the upload, nothing is left unhandled', async () => {
    const lost = [];
    const seen = (e) => lost.push(e);
    process.on('unhandledRejection', seen);
    try {
      const c = await Sftp.open(liar((id) => OK(id)));
      const src = (async function* () { yield Buffer.alloc(10); await new Promise(() => {}); })();
      await assert.rejects(within(c.writeAll(h, src, { onProgress() { throw new Error('mine'); } }), 1000), (e) => e.code === 'source' && e.cause.message === 'mine');
      await new Promise((r) => { setTimeout(r, 30); });
      assert.deepEqual(lost, []);
    } finally { process.off('unhandledRejection', seen); }
  });

  it('S10: only version 3 is spoken', async () => {
    for (const v of [2, 4, 6]) await assert.rejects(Sftp.open(liar(null, pkt(Buffer.from([2]), u32(v)))), code('protocol'));
  });

  it('an entry with a path in its name (it would leave the folder)', async () => {
    const name = Buffer.from('../../etc/passwd');
    const c = await Sftp.open(liar((id, type) => {
      if (type === 11) return pkt(Buffer.from([102]), u32(id), u32(1), Buffer.from('h'));
      if (type === 12) return pkt(Buffer.from([104]), u32(id), u32(1), u32(name.length), name, u32(0), u32(0));
      return null;
    }));
    await assert.rejects(within(c.list('/x'), 2000), code('protocol'));
  });

  it('more data than asked for', async () => {
    const c = await Sftp.open(liar((id, type) => (type === 5 ? pkt(Buffer.from([103]), u32(id), u32(9), Buffer.alloc(9)) : null)));
    await assert.rejects(within(c.read(Buffer.from('h'), 0, 4), 2000), code('protocol'));
  });

  it('short answers are filled up, in order', async () => {
    const file = crypto.randomBytes(100000);
    const c = await Sftp.open(new (class extends Duplex {
      _read() {}

      _write(b, enc, done) {
        if (b[4] === 1) this.push(VERSION);
        else {
          const at = Number(b.readBigUInt64BE(14));
          const d = file.subarray(at, Math.min(at + 1000, at + b.readUInt32BE(22)));
          const a = d.length ? pkt(Buffer.from([103]), b.subarray(5, 9), u32(d.length), d) : pkt(Buffer.from([101]), b.subarray(5, 9), u32(1));
          setTimeout(() => this.push(a), Math.random() * 3);
        }
        done();
      }
    })());
    assert.ok((await collect(c.contents(Buffer.from('h')))).equals(file));
  });
});

describe('answers of the real server, damaged at random (fixed seed)', { skip: real.skip }, () => {
  it('every run ends: with the right file or with an error, never hanging, never unhandled', async () => {
    let seed = 700;
    const pick = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed % n; };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-fuzz-'));
    const data = crypto.createHash('shake256', { outputLength: 90000 }).update('gc').digest();
    for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(dir, 'f' + i), 'x');
    const lost = [];
    const seen = (e) => lost.push(e);
    process.on('unhandledRejection', seen);
    const result = { fine: 0, error: 0 };
    try {
      for (let run = 0; run < 120; run++) {
        const r = real.start({ cwd: dir });
        const hit = 1 + pick(12);
        const kind = pick(5);
        let buf = Buffer.alloc(0);
        let nr = 0;
        const damage = new Transform({ transform(d, enc, done) {
          buf = Buffer.concat([buf, d]);
          while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
            const n = 4 + buf.readUInt32BE(0);
            let q = Buffer.from(buf.subarray(0, n));
            buf = buf.subarray(n);
            if (++nr === hit) {
              if (kind === 0) q[4 + pick(Math.min(9, q.length - 4))] ^= 1 << pick(8); // type, number, length
              else if (kind === 1) { q = q.subarray(0, 5 + pick(q.length - 5)); q.writeUInt32BE(q.length - 4, 0); }
              else if (kind === 2) { q = Buffer.concat([q, Buffer.alloc(1 + pick(50), 7)]); q.writeUInt32BE(q.length - 4, 0); }
              else if (kind === 3) this.push(q);
              else q[4] = [101, 102, 103, 104, 105, 201][pick(6)];
            }
            this.push(q);
          }
          done();
        } });
        const st = Duplex.from({ writable: r.child.stdin, readable: r.stream.pipe(damage) });
        st.on('error', () => {});
        let c = null;
        const file = path.join(dir, 'new' + run);
        const work = (async () => {
          c = await Sftp.open(st, { timeoutMs: 300 });
          await c.list(dir);
          await c.stat(dir);
          const w = await c.openFile(file, 'create', 0o600);
          await c.writeAll(w, [data]);
          await c.closeHandle(w);
          const g = await c.openFile(file, 'read');
          const got = await collect(c.whole(g));
          assert.ok(got.equals(data), `run ${run}: wrong contents without an error (packet ${hit}, kind ${kind})`);
        })();
        await within(work, 5000).then(() => { result.fine++; }, (e) => { if (!(e instanceof SftpError)) throw e; result.error++; });
        if (c) c.close();
        r.child.kill('SIGKILL');
      }
    } finally {
      process.off('unhandledRejection', seen);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.deepEqual(lost, []);
    assert.ok(result.error > 60 && result.fine > 0, JSON.stringify(result));
  });
});
