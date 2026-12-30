'use strict';

// SFTP (protocol version 3) on any duplex stream — the file area of the SSH sessions (docs/feature-ssh-files.md).
//
// Why not client.sftp() of ssh2: that one only speaks to the subsystem "sftp". „Als Administrator“ needs the same
// protocol on the channel of a command (sudo … sftp-server); ssh2 offers that only through an internal class. This
// client uses nothing but public channels (client.subsys, client.exec) and closes what the trial found in ssh2's
// streams: a full disk reported as success, new files writable for everyone (0666), an upload that never notices the
// end of the connection, names that are not UTF-8 and cannot be opened.
//
// The other side is not trusted: a packet has a maximum length, every field is read within its packet, a count is
// checked against the bytes that are there. Anything else ends the client (code "protocol").
//
// Paths are strings (UTF-8) or Buffers (names that are not UTF-8). Nothing here logs; a message of the server is kept
// in err.detail (≤ 200 characters) and never goes to a log or a person as it is.

const T = Object.freeze({
  INIT: 1, VERSION: 2, OPEN: 3, CLOSE: 4, READ: 5, WRITE: 6, LSTAT: 7, FSTAT: 8, SETSTAT: 9, FSETSTAT: 10, OPENDIR: 11, READDIR: 12,
  REMOVE: 13, MKDIR: 14, RMDIR: 15, REALPATH: 16, STAT: 17, RENAME: 18, READLINK: 19, SYMLINK: 20,
  STATUS: 101, HANDLE: 102, DATA: 103, NAME: 104, ATTRS: 105, EXTENDED: 200, EXTENDED_REPLY: 201,
});
const FLAGS = Object.freeze({ read: 0x01, write: 0x02, append: 0x04, create: 0x08, truncate: 0x10, exclusive: 0x20 });
const ATTR = Object.freeze({ SIZE: 0x01, UIDGID: 0x02, MODE: 0x04, TIMES: 0x08, EXTENDED: 0x80000000 });
const STATUS = Object.freeze({ 1: 'eof', 2: 'not_found', 3: 'denied', 4: 'failure', 5: 'protocol', 6: 'closed', 7: 'closed', 8: 'unsupported' });

const MAX_PACKET = 256 * 1024 + 1024; // OpenSSH: 256 KiB
const MAX_HANDLE = 256;
const MAX_PATH_BYTES = 4096;
const MAX_IN_FLIGHT = 64;
const CHUNK = 32 * 1024; // every server takes this much in one request
const CHUNK_MAX = 128 * 1024; // with limits@openssh.com
const WINDOW = 16;
const TIMEOUT_MS = 60000;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class SftpError extends Error {
  constructor(code, detail) {
    super(code);
    this.code = code;
    if (detail) this.detail = String(detail).slice(0, 200);
  }
}

// ─── bytes ───

function u32(n) { const b = Buffer.allocUnsafe(4); b.writeUInt32BE(n >>> 0); return b; }
function u64(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw new SftpError('invalid');
  const b = Buffer.allocUnsafe(8); b.writeBigUInt64BE(BigInt(n)); return b;
}
function str(v) { const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8'); return Buffer.concat([u32(b.length), b]); }
function pathBytes(p) {
  if (!Buffer.isBuffer(p) && typeof p !== 'string') throw new SftpError('invalid');
  const b = Buffer.isBuffer(p) ? p : Buffer.from(p, 'utf8');
  if (!b.length || b.length > MAX_PATH_BYTES || b.includes(0)) throw new SftpError('invalid');
  return str(b);
}

/** Reads the fields of one packet; beyond its end: protocol error. */
class Reader {
  constructor(buf) { this.b = buf; this.o = 0; }

  need(n) { if (n > this.b.length - this.o) throw new SftpError('protocol'); }

  u8() { this.need(1); return this.b[this.o++]; }

  u32() { this.need(4); const v = this.b.readUInt32BE(this.o); this.o += 4; return v; }

  big() { this.need(8); const v = this.b.readBigUInt64BE(this.o); this.o += 8; return v; }

  u64() { const v = this.big(); if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new SftpError('protocol'); return Number(v); }

  bytes() { const n = this.u32(); this.need(n); const v = this.b.subarray(this.o, this.o + n); this.o += n; return v; }

  left() { return this.b.length - this.o; }

  attrs() {
    const flags = this.u32();
    const a = {};
    if (flags & ATTR.SIZE) a.size = this.u64();
    if (flags & ATTR.UIDGID) { a.uid = this.u32(); a.gid = this.u32(); }
    if (flags & ATTR.MODE) a.mode = this.u32();
    if (flags & ATTR.TIMES) { a.atime = this.u32(); a.mtime = this.u32(); }
    if ((flags & ATTR.EXTENDED) >>> 0) {
      const n = this.u32();
      if (n > this.left() / 8) throw new SftpError('protocol');
      for (let i = 0; i < n; i++) { this.bytes(); this.bytes(); }
    }
    a.type = typeOf(a.mode);
    return a;
  }
}

/** file | dir | link | other (device, pipe, socket) | null (the server did not say) */
function typeOf(mode) {
  if (mode == null) return null;
  const f = mode & 0o170000;
  if (f === 0o100000) return 'file';
  if (f === 0o040000) return 'dir';
  if (f === 0o120000) return 'link';
  return 'other';
}

/** { uid+gid, mode, atime+mtime } → bytes; a size is never set (no truncating by mistake). */
function attrBytes(a = {}) {
  let flags = 0;
  const parts = [];
  if (a.uid != null || a.gid != null) {
    if (!isU32(a.uid) || !isU32(a.gid)) throw new SftpError('invalid');
    flags |= ATTR.UIDGID; parts.push(u32(a.uid), u32(a.gid));
  }
  if (a.mode != null) {
    if (!Number.isInteger(a.mode) || a.mode < 0) throw new SftpError('invalid');
    flags |= ATTR.MODE; parts.push(u32(a.mode & 0o7777));
  }
  if (a.atime != null || a.mtime != null) {
    if (!isU32(a.atime) || !isU32(a.mtime)) throw new SftpError('invalid');
    flags |= ATTR.TIMES; parts.push(u32(a.atime), u32(a.mtime));
  }
  return Buffer.concat([u32(flags), ...parts]);
}
function isU32(n) { return Number.isInteger(n) && n >= 0 && n <= 0xffffffff; }

/** A name of the server: { name, raw, utf8 } — `name` only to show when utf8 is false (raw opens the file). */
function nameOf(raw) {
  const own = Buffer.from(raw); // not a view into the packet
  try { return { name: UTF8.decode(own), raw: own, utf8: true }; } catch { return { name: own.toString('utf8'), raw: own, utf8: false }; }
}

// ─── the client ───

class Sftp {
  /** Speak SFTP on `stream` → Promise<Sftp>. On failure the stream is closed. `head`: bytes read before the start. */
  static async open(stream, { timeoutMs = TIMEOUT_MS, head = null } = {}) {
    const c = new Sftp(stream, timeoutMs);
    try {
      const ready = new Promise((resolve, reject) => { c._version = { resolve, reject }; });
      const timer = setTimeout(() => c._fail(new SftpError('timeout')), timeoutMs);
      c._send(Buffer.concat([Buffer.from([T.INIT]), u32(3)]));
      if (head && head.length) c._data(head);
      try { await ready; } finally { clearTimeout(timer); }
      if (c.extensions.has('limits@openssh.com')) {
        // read and write at most this much at a time (a server without it: 32 KiB)
        const r = await c._extended('limits@openssh.com', []);
        r.big();
        c.readSize = chunkOf(r.big());
        c.writeSize = chunkOf(r.big());
      }
      return c;
    } catch (e) {
      c._fail(e instanceof SftpError ? e : new SftpError('failure'));
      throw e;
    }
  }

  constructor(stream, timeoutMs) {
    this.stream = stream;
    this.timeoutMs = timeoutMs;
    this.extensions = new Map();
    this.readSize = CHUNK;
    this.writeSize = CHUNK;
    this.closed = null; // SftpError once it is over
    this._version = null;
    this._id = 0;
    this._pending = new Map(); // id → { resolve, reject, timer }
    this._queue = [];
    this._chunks = [];
    this._have = 0;
    this._len = 0; // of the packet that is arriving
    this._onClosed = new Set();
    stream.on('data', (d) => this._data(d));
    stream.on('error', () => this._fail(new SftpError('closed')));
    stream.on('end', () => this._fail(new SftpError('closed')));
    stream.on('close', () => this._fail(new SftpError('closed')));
    if (stream.stderr) { stream.stderr.on('error', () => {}); stream.stderr.resume(); }
  }

  /** End at once: everything under way fails with `code`. */
  close(code = 'closed') { this._fail(new SftpError(code)); }

  /** fn(err) once, when the client is over → a function that takes the listener off again. */
  onClosed(fn) {
    if (this.closed) { fn(this.closed); return () => {}; }
    this._onClosed.add(fn);
    return () => this._onClosed.delete(fn);
  }

  _fail(err) {
    if (this.closed) return;
    this.closed = err;
    const v = this._version;
    this._version = null;
    if (v) v.reject(err);
    for (const p of this._pending.values()) { clearTimeout(p.timer); p.reject(err); }
    this._pending.clear();
    for (const q of this._queue.splice(0)) q.reject(err);
    this._chunks = [];
    this._have = 0;
    try { if (typeof this.stream.close === 'function') this.stream.close(); else this.stream.destroy(); } catch { /* closed */ }
    for (const fn of this._onClosed) { try { fn(err); } catch { /* the listener's own */ } }
    this._onClosed.clear();
  }

  _send(body) {
    try { this.stream.write(Buffer.concat([u32(body.length), body])); } catch { this._fail(new SftpError('closed')); }
  }

  _take(n) {
    const all = this._chunks.length === 1 ? this._chunks[0] : Buffer.concat(this._chunks);
    const rest = all.subarray(n);
    this._chunks = rest.length ? [rest] : [];
    this._have = rest.length;
    return all.subarray(0, n);
  }

  _data(d) {
    if (this.closed) return;
    this._chunks.push(d);
    this._have += d.length;
    try {
      while (!this.closed) {
        if (!this._len) {
          if (this._have < 4) return;
          const n = this._take(4).readUInt32BE(0);
          // text instead of a packet (a greeting in a start file of the account) ends here as well
          if (n < 1 || n > MAX_PACKET) throw new SftpError('protocol');
          this._len = n;
        }
        if (this._have < this._len) return;
        const body = this._take(this._len);
        this._len = 0;
        this._packet(new Reader(body));
      }
    } catch (e) { this._fail(e instanceof SftpError ? e : new SftpError('protocol')); }
  }

  _packet(r) {
    const type = r.u8();
    if (this._version) {
      if (type !== T.VERSION || r.u32() < 3) throw new SftpError('protocol');
      while (r.left()) { const k = r.bytes().toString('latin1'); this.extensions.set(k, r.bytes().toString('latin1')); }
      const v = this._version;
      this._version = null;
      v.resolve();
      return;
    }
    const id = r.u32();
    const p = this._pending.get(id);
    if (!p) throw new SftpError('protocol'); // an answer nobody asked for
    this._pending.delete(id);
    clearTimeout(p.timer);
    this._next();
    if (type === T.STATUS) {
      const n = r.u32();
      if (n === 0) p.resolve({ type, r });
      else p.reject(new SftpError(STATUS[n] || 'failure', r.left() ? r.bytes().toString('utf8') : ''));
      return;
    }
    p.resolve({ type, r });
  }

  _next() {
    while (!this.closed && this._queue.length && this._pending.size < MAX_IN_FLIGHT) this._start(this._queue.shift());
  }

  _start(q) {
    do { this._id = (this._id + 1) >>> 0; } while (this._pending.has(this._id));
    const id = this._id;
    // no answer in time: the connection is as good as gone (nothing else says which request hangs)
    const timer = setTimeout(() => this._fail(new SftpError('timeout')), q.timeoutMs);
    this._pending.set(id, { resolve: q.resolve, reject: q.reject, timer });
    this._send(Buffer.concat([Buffer.from([q.type]), u32(id), ...q.parts]));
  }

  /** One request → Reader of an answer of type `want` (STATUS: success only). */
  async _ask(type, parts, want, timeoutMs = this.timeoutMs) {
    if (this.closed) throw this.closed;
    const a = await new Promise((resolve, reject) => {
      this._queue.push({ type, parts, resolve, reject, timeoutMs });
      this._next();
    });
    if (a.type !== want) { const e = new SftpError('protocol'); this._fail(e); throw e; }
    return a.r;
  }

  /** Read the fields of an answer; malformed: the client ends. */
  _read(r, fn) {
    try { return fn(r); } catch (e) { const x = e instanceof SftpError ? e : new SftpError('protocol'); this._fail(x); throw x; }
  }

  _extended(name, parts, timeoutMs) { return this._ask(T.EXTENDED, [str(name), ...parts], T.EXTENDED_REPLY, timeoutMs); }

  _extendedStatus(name, parts, timeoutMs) { return this._ask(T.EXTENDED, [str(name), ...parts], T.STATUS, timeoutMs); }

  has(ext) { return this.extensions.has(ext); }

  // ─── files ───

  /** flags: 'read' | 'write' (exists) | 'create' (new only, never follows a link) → handle. `mode` is needed to create. */
  async openFile(path, how, mode = null) {
    let flags;
    if (how === 'read') flags = FLAGS.read;
    else if (how === 'write') flags = FLAGS.write;
    else if (how === 'create') flags = FLAGS.write | FLAGS.create | FLAGS.exclusive;
    else throw new SftpError('invalid');
    if (how === 'create' && mode == null) throw new SftpError('invalid');
    const r = await this._ask(T.OPEN, [pathBytes(path), u32(flags), attrBytes(how === 'create' ? { mode } : {})], T.HANDLE);
    return this._handle(r);
  }

  _handle(r) {
    return this._read(r, () => {
      const h = Buffer.from(r.bytes());
      if (!h.length || h.length > MAX_HANDLE) throw new SftpError('protocol');
      return h;
    });
  }

  async closeHandle(h) { await this._ask(T.CLOSE, [str(h)], T.STATUS); }

  /** ≤ `length` bytes from `offset`; null at the end of the file. */
  async read(h, offset, length) {
    let r;
    try { r = await this._ask(T.READ, [str(h), u64(offset), u32(length)], T.DATA); } catch (e) {
      if (e.code === 'eof') return null;
      throw e;
    }
    return this._read(r, () => {
      const d = r.bytes();
      if (!d.length || d.length > length) throw new SftpError('protocol');
      return d;
    });
  }

  async write(h, offset, data) { await this._ask(T.WRITE, [str(h), u64(offset), str(data)], T.STATUS); }

  async _attrs(type, arg) { const r = await this._ask(type, [arg], T.ATTRS); return this._read(r, () => r.attrs()); }

  /** Of the entry itself (a link is not followed). */
  lstat(path) { return this._attrs(T.LSTAT, pathBytes(path)); }

  stat(path) { return this._attrs(T.STAT, pathBytes(path)); }

  fstat(h) { return this._attrs(T.FSTAT, str(h)); }

  /** Owner, mode and times of an open file — never by path, so that no swapped link is hit. */
  async fsetstat(h, a) { await this._ask(T.FSETSTAT, [str(h), attrBytes(a)], T.STATUS); }

  async setstat(path, a) { await this._ask(T.SETSTAT, [pathBytes(path), attrBytes(a)], T.STATUS); }

  async mkdir(path, mode) {
    if (mode == null) throw new SftpError('invalid');
    await this._ask(T.MKDIR, [pathBytes(path), attrBytes({ mode })], T.STATUS);
  }

  async rmdir(path) { await this._ask(T.RMDIR, [pathBytes(path)], T.STATUS); }

  async unlink(path) { await this._ask(T.REMOVE, [pathBytes(path)], T.STATUS); }

  /** Never replaces: a name that is taken is refused by the server (code "failure"). */
  async rename(from, to) { await this._ask(T.RENAME, [pathBytes(from), pathBytes(to)], T.STATUS); }

  /** Replaces the target in one step (posix-rename@openssh.com; without it: "unsupported"). */
  async replace(from, to) {
    if (!this.has('posix-rename@openssh.com')) throw new SftpError('unsupported');
    await this._extendedStatus('posix-rename@openssh.com', [pathBytes(from), pathBytes(to)]);
  }

  async _one(type, path) {
    const r = await this._ask(type, [pathBytes(path)], T.NAME);
    return this._read(r, () => { if (r.u32() !== 1) throw new SftpError('protocol'); return nameOf(r.bytes()); });
  }

  realpath(path) { return this._one(T.REALPATH, path); }

  readlink(path) { return this._one(T.READLINK, path); }

  /** The entries of a folder → { entries: [{ name, raw, utf8, attrs }], more } — `more`: there are more than `max`. */
  async list(path, { max = 20000 } = {}) {
    const h = this._handle(await this._ask(T.OPENDIR, [pathBytes(path)], T.HANDLE));
    const entries = [];
    let more = false;
    try {
      while (!more) {
        let r;
        try { r = await this._ask(T.READDIR, [str(h)], T.NAME); } catch (e) { if (e.code === 'eof') break; throw e; }
        this._read(r, () => {
          const n = r.u32();
          if (!n || n > r.left() / 12) throw new SftpError('protocol');
          for (let i = 0; i < n; i++) {
            const nm = nameOf(r.bytes());
            r.bytes(); // the line of ls -l: not used
            const attrs = r.attrs();
            if (nm.raw.equals(DOT) || nm.raw.equals(DOTDOT)) continue;
            // a name is one path component; anything else is not from an honest server
            if (!nm.raw.length || nm.raw.includes(0x2f) || nm.raw.includes(0)) throw new SftpError('protocol');
            if (entries.length >= max) { more = true; break; }
            entries.push({ ...nm, attrs });
          }
        });
      }
    } finally { await this.closeHandle(h).catch(() => {}); }
    return { entries, more };
  }

  /** Space of the file system of `path` → { free, total, readOnly, id } | null (the server cannot say). `id` tells file systems apart. */
  async space(path) {
    if (!this.has('statvfs@openssh.com')) return null;
    const r = await this._extended('statvfs@openssh.com', [pathBytes(path)]);
    return this._read(r, () => {
      r.big();
      const [size, blocks, , avail, , , , id, flag] = Array.from({ length: 9 }, () => r.big());
      return { free: Number(avail * size), total: Number(blocks * size), readOnly: (flag & 1n) === 1n, id: id.toString() };
    });
  }

  // ─── contents ───

  /**
   * The bytes of an open file from `offset` → async generator of Buffers, `window` requests at a time (one after the
   * other, a line of 40 ms gives 1.5 MB/s). Reads to the real end, not to the reported size (/proc says 0).
   */
  async* contents(h, { offset = 0, window = WINDOW } = {}) {
    const size = this.readSize;
    const queue = [];
    let next = offset;
    const ask = () => {
      const at = next;
      next += size;
      const p = this._block(h, at, size);
      p.catch(() => {}); // awaited in order below; a later one may fail first
      queue.push(p);
    };
    for (let i = 0; i < window; i++) ask();
    while (queue.length) {
      const { data, end } = await queue.shift();
      if (data.length) yield data;
      if (end) return;
      ask();
    }
  }

  /** `length` bytes at `offset`; a short answer is asked for again until the block is full or the file ends. */
  async _block(h, offset, length) {
    const parts = [];
    let n = 0;
    while (n < length) {
      const d = await this.read(h, offset + n, length - n);
      if (!d) return { data: parts.length === 1 ? parts[0] : Buffer.concat(parts), end: true };
      parts.push(d);
      n += d.length;
    }
    return { data: parts.length === 1 ? parts[0] : Buffer.concat(parts), end: false };
  }

  /**
   * Write everything of `source` (iterable or async iterable of Buffers) from `offset` → the offset behind the last byte. Resolves
   * only when the server confirmed every block; the first refusal (disk full) rejects after the others have settled.
   */
  async writeAll(h, source, { offset = 0, window = WINDOW, onProgress = null } = {}) {
    const running = new Set();
    let at = offset;
    let stop;
    // the source may stand still (a phone without reception): a refusal or the end of the connection must not wait for it
    const stopped = new Promise((_, reject) => { stop = reject; });
    stopped.catch(() => {});
    const off = this.onClosed(stop);
    const put = (data) => {
      const start = at;
      at += data.length;
      const p = this.write(h, start, data).then(() => { if (onProgress) onProgress(data.length); }, stop).finally(() => running.delete(p));
      running.add(p);
    };
    const it = (source[Symbol.asyncIterator] || source[Symbol.iterator]).call(source);
    try {
      for (;;) {
        const { done, value } = await Promise.race([it.next(), stopped]);
        if (done) break;
        for (let i = 0; i < value.length; i += this.writeSize) {
          if (running.size >= window) await Promise.race([stopped, ...running]);
          put(value.subarray(i, i + this.writeSize));
        }
      }
      // a refusal of the last blocks counts too: `stopped` rejects before Promise.all resolves
      await Promise.race([stopped, Promise.all(running)]);
      return at;
    } catch (e) {
      try { Promise.resolve(it.return && it.return()).catch(() => {}); } catch { /* the source's own */ }
      throw e;
    } finally {
      off();
      await Promise.all(running);
    }
  }
}

const DOT = Buffer.from('.');
const DOTDOT = Buffer.from('..');

function chunkOf(v) {
  // 0: the server names no limit
  if (v === 0n) return CHUNK_MAX;
  return Number(v < BigInt(CHUNK_MAX) ? (v < 1024n ? 1024n : v) : BigInt(CHUNK_MAX));
}

module.exports = { Sftp, SftpError, typeOf, MAX_PACKET, MAX_PATH_BYTES };
