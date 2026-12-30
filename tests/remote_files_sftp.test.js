'use strict';

// services/remote/files/sftp.js (docs/feature-ssh-files.md): SFTP on any channel — against the real sftp-server of
// OpenSSH, through a real ssh2 connection (public API only), and against a server that lies.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Duplex } = require('node:stream');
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
    const { Client, Server, utils } = require('ssh2');
    const bridge = (ch) => { const r = real.start({ cwd: os.tmpdir() }); r.stream.pipe(ch); ch.pipe(r.stream); ch.on('close', () => r.child.kill()); };
    const srv = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (c) => {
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
    'a size beyond what can be counted': (id) => pkt(Buffer.from([105]), u32(id), u32(1), Buffer.alloc(8, 0xff)),
  };
  for (const [name, reply] of Object.entries(cases)) {
    it(name, async () => {
      const c = await Sftp.open(liar(reply));
      await assert.rejects(within(c.lstat('/x'), 2000), code('protocol'));
      assert.equal(c.closed.code, 'protocol');
    });
  }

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
