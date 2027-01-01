'use strict';

// Folders and several files as one ZIP (docs/feature-ssh-files.md). It is made while it is downloaded: no program runs on
// the device, nothing is stored there nor in GateControl.
//
// plan() looks at everything first: how many, how large, what cannot go in. pack() reads and packs. Links below what was
// chosen are not followed and not packed (one with a path of its own could make an unpacker write elsewhere); what is
// left out is listed in a text file at the end. Names are made harmless for every system: no way out of the folder it is
// unpacked in, whatever an unpacker takes for a separator.

const { createDeflateRaw, crc32 } = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { isUtf8 } = require('node:buffer');
const { openSame } = require('./same');
const { numbered } = require('./copy');
const { SftpError } = require('./sftp');

const FILES_MAX = 50000; // entries, folders as well
const SIZE_MAX = 20 * 1024 * 1024 * 1024; // before packing
const LOOK_MS = 30000;
const LITTLE = 2 * 1024 * 1024; // a file that names no size (/proc) is read whole before it goes in, or it is left out
const SMALL = 256 * 1024; // read ahead, several at a time: over a slow line each needs many answers
const AHEAD = 8;
const FOLDERS = 8; // looked at at a time
const BIG = 0xfffffffe; // from here on the numbers need ZIP64
const NOTES = 1000; // lines
const SQUEEZED = /\.(zip|gz|tgz|bz2|xz|zst|7z|rar|jar|docx|xlsx|pptx|odt|apk|deb|rpm|png|jpe?g|gif|webp|avif|heic|mp[34]|m4[av]|mov|mkv|webm|ogg|opus|flac|woff2?|pdf)$/i;
const WORDS = {
  de: { note: 'Nicht enthalten.txt', title: 'Diese Einträge sind nicht im ZIP:', link: 'Verknüpfung', denied: 'keine Leserechte', not_found: 'inzwischen weg', not_file: 'keine normale Datei', changed: 'währenddessen geändert', no_size: 'nennt keine Größe und ist zu lang', lost: 'Verbindung mit den Rechten des Kontos abgebrochen', more: (n) => `… und ${n} weitere` },
  en: { note: 'Not included.txt', title: 'These entries are not in the ZIP:', link: 'link', denied: 'no permission to read', not_found: 'gone meanwhile', not_file: 'not a regular file', changed: 'changed meanwhile', no_size: 'names no size and is too long', lost: 'connection with the rights of the account broke off', more: (n) => `… and ${n} more` },
};

/** One name as it stands in the ZIP: nothing a system takes for a separator, a drive, a stream or a mark of the writing direction. */
function clean(raw) {
  const text = isUtf8(raw) ? raw.toString('utf8') : raw.toString('latin1');
  const t = text.replace(/[\\/:*?"<>|\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '_').replace(/[. ]+$/, (d) => '_'.repeat(d.length));
  // a name of a device: Windows writes such a file nowhere, or into the device
  return /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$) *(\.|$)/i.test(t) ? '_' + t : t || '_';
}

/** Several workers over a list that grows; the first error ends it. */
async function walk(first, n, fn) {
  const todo = first.slice();
  let on = 0;
  let failed = null;
  await new Promise((done) => {
    const next = () => {
      if (failed || (!todo.length && !on)) { if (!on) done(); return; }
      while (on < n && todo.length && !failed) {
        on++;
        fn(todo.shift(), (x) => todo.push(x)).catch((e) => { failed = failed || e; }).then(() => { on--; next(); });
      }
    };
    next();
  });
  if (failed) throw failed;
}

/** What may be left out; everything else (the connection, the time) ends it. */
const skips = (s, e) => !s.closed && ['denied', 'not_found', 'not_file', 'changed', 'failure'].includes(e.code);

/**
 * entries: [{ path (the real one), name (raw), skip? (why it is left out) }] → { list: [{ src, path, dir, size, uid, gid, mode, mtime }], size, files, left:
 * [{ path, why }] }. Errors: too_many | zip_large | zip_slow
 */
async function plan(s, entries, { still = () => {} } = {}) {
  const until = performance.now() + LOOK_MS;
  const list = [];
  const left = [];
  const used = new Set(); // as Windows and macOS compare names: upper and lower case are the same there
  const next = new Map(); // name → the number to go on with: many that end up the same are not counted from 2 each time
  const fold = (x) => x.normalize('NFC').toLowerCase();
  let size = 0;
  let seen = 0;
  const free = (at, raw) => {
    const name = clean(raw);
    const key = fold(at + name);
    let p = at + name;
    if (used.has(key)) {
      let n = next.get(key) || 2;
      do p = at + numbered(name, n++); while (used.has(fold(p)));
      next.set(key, n);
    }
    used.add(fold(p));
    return p;
  };
  const add = (src, path, a) => {
    if (a.type !== 'dir' && a.type !== 'file') { left.push({ path, why: a.type === 'link' ? 'link' : 'not_file' }); return null; }
    const e = { src, path, dir: a.type === 'dir', size: a.type === 'file' ? a.size || 0 : 0, uid: a.uid, gid: a.gid, mode: a.mode, mtime: a.mtime };
    list.push(e);
    size += e.size;
    if (size > SIZE_MAX) throw new SftpError('zip_large');
    return e;
  };
  const first = [];
  for (const { path, name, skip } of entries) {
    if (++seen > FILES_MAX) throw new SftpError('too_many');
    const at = free('', name);
    if (skip) { left.push({ path: at, why: skip }); continue; }
    try { const e = add(path, at, await s.lstat(path)); if (e && e.dir) first.push(e); } catch (e) { if (!skips(s, e)) throw e; left.push({ path: at, why: e.code }); }
  }
  await walk(first, FOLDERS, async (d, more) => {
    still();
    if (performance.now() > until) throw new SftpError('zip_slow');
    let r;
    // the real folder before and after: not a link somebody put in its place (contract, „Fallen anderer Konten“)
    const is = async () => { if (!(await s.realpath(d.src)).raw.equals(d.src)) throw new SftpError('changed'); };
    try { await is(); r = await s.list(d.src); await is(); } catch (e) { if (!skips(s, e)) throw e; left.push({ path: d.path + '/', why: e.code }); return; }
    seen += r.entries.length;
    if (r.more || seen > FILES_MAX) throw new SftpError('too_many');
    let n = 0;
    for (const x of r.entries) {
      // others wait for this process as well, and a folder with many names takes time, too
      if (++n % 500 === 0) { await new Promise(setImmediate); still(); if (performance.now() > until) throw new SftpError('zip_slow'); }
      const src = Buffer.concat([d.src, d.src.length === 1 ? Buffer.alloc(0) : Buffer.from('/'), x.raw]);
      const at = free(d.path + '/', x.raw);
      let a = x.attrs;
      try { if (!a.type) a = await s.lstat(src); } catch (e) { if (!skips(s, e)) throw e; left.push({ path: at, why: e.code }); continue; }
      const e = add(src, at, a);
      if (e && e.dir) more(e);
    }
  });
  // nothing at all could go in: say why
  if (!list.length) throw new SftpError(left.some((x) => x.why === 'denied') ? 'denied' : 'not_file');
  return { list, size, files: list.filter((e) => !e.dir).length, left };
}

const u16 = (...v) => { const b = Buffer.alloc(2 * v.length); v.forEach((x, i) => b.writeUInt16LE(x, 2 * i)); return b; };
const u32 = (...v) => { const b = Buffer.alloc(4 * v.length); v.forEach((x, i) => b.writeUInt32LE(x >>> 0, 4 * i)); return b; };
const u64 = (...v) => { const b = Buffer.alloc(8 * v.length); v.forEach((x, i) => b.writeBigUInt64LE(BigInt(x), 8 * i)); return b; };

/** The time of old DOS (in UTC) and the exact one beside it. */
function times(mtime) {
  const d = new Date(Math.min(Math.max((mtime || 0) * 1000, Date.UTC(1980, 0, 1)), Date.UTC(2107, 11, 31)));
  const dos = u16((d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1), ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate());
  return { dos, exact: mtime ? Buffer.concat([u16(0x5455, 5), Buffer.from([1]), u32(Math.min(mtime, 0x7fffffff))]) : Buffer.alloc(0) };
}

/** What `source` gives, packed. */
async function* squeezed(source, level) {
  const z = createDeflateRaw({ level });
  const done = pipeline(source, z);
  done.catch(() => {}); // told below
  try { for await (const c of z) yield c; await done; } finally { z.destroy(); }
}

/** The ZIP of a plan → generator of Buffers. reader(e): the channel a file is read over, when it is not `s`. big: from here on ZIP64 (both limits: tests). */
async function* pack(s, { list, left }, { lang = 'de', still = () => {}, big = BIG, max = SIZE_MAX, reader = null } = {}) {
  const cap = (n) => (n > big ? 0xffffffff : n);
  const words = WORDS[lang] || WORDS.de;
  const out = left.slice();
  const index = [];
  let at = 0;
  let raw = 0;
  const say = (b) => { at += b.length; return b; };

  /** One entry: its head, its contents, its sizes. */
  async function* entry(path, { dir = false, mode = null, mtime = null, size = 0, body = null }) {
    const name = Buffer.from(dir ? path + '/' : path);
    const t = times(mtime);
    const from = at;
    const wide = size > big - 0x0fffffff; // packed it can be a little more
    const method = dir ? 0 : 8;
    const flags = 0x0800 | (dir ? 0 : 0x0008); // the name is UTF-8; sizes follow the contents
    const need = wide ? 45 : 20;
    const extra = Buffer.concat([wide ? Buffer.concat([u16(1, 16), u64(0, 0)]) : Buffer.alloc(0), t.exact]);
    yield say(Buffer.concat([u32(0x04034b50), u16(need, flags, method), t.dos, u32(0, wide ? 0xffffffff : 0, wide ? 0xffffffff : 0), u16(name.length, extra.length), name, extra]));
    let crc = 0;
    let n = 0;
    let packed = 0;
    if (!dir) {
      const read = (async function* () {
        for await (const d of body) {
          still();
          raw += d.length;
          // files without a size, or that grew: what was looked at first does not count then
          if (raw > max) throw new SftpError('zip_large');
          crc = crc32(d, crc); n += d.length;
          yield d;
        }
      })();
      for await (const c of squeezed(read, SQUEEZED.test(path) ? 0 : 1)) { packed += c.length; yield say(c); }
      yield say(Buffer.concat([u32(0x08074b50, crc), wide ? u64(packed, n) : u32(packed, n)]));
    }
    // only what does not fit in 32 bits stands in the wide field, in this order
    const wides = [n, packed, from].filter((v) => v > big);
    const more = Buffer.concat([wides.length ? Buffer.concat([u16(1, 8 * wides.length), u64(...wides)]) : Buffer.alloc(0), t.exact]);
    const unix = ((dir ? 0o040000 : 0o100000) | (mode == null ? (dir ? 0o755 : 0o644) : mode & 0o777)) * 0x10000 + (dir ? 0x10 : 0); // without setuid and setgid
    index.push(Buffer.concat([u32(0x02014b50), u16((3 << 8) | 45, wides.length ? 45 : need, flags, method), t.dos, u32(crc, cap(packed), cap(n)), u16(name.length, more.length, 0, 0, 0), u32(unix, cap(from)), name, more]));
  }

  // a few files ahead of the one that is packed: small ones whole, of larger ones the open handle
  const open = new Set(); // { h, c: its channel }
  const shut = async (o) => { if (open.delete(o)) await o.c.closeHandle(o.h).catch(() => {}); };
  async function fetch(e) {
    if (e.dir) return { e };
    let h = null;
    let c = s;
    try {
      if (reader) c = await reader(e);
      // the very file that was looked at: whoever may write there can put a link in its place
      const same = await openSame(c, e.src, e);
      h = { h: same.h, c };
      open.add(h);
      const a = same.attrs;
      if (a.size > SMALL) return { e, a, h };
      const parts = [];
      let n = 0;
      for await (const d of c.contents(h.h, { window: 3 })) { parts.push(d); n += d.length; if (!a.size && n > LITTLE) break; }
      if (!a.size && n > LITTLE) { await shut(h); return { e, why: 'no_size' }; } // cut off it would look complete
      const all = Buffer.concat(parts);
      if (all.length < a.size) throw new SftpError('short');
      await shut(h);
      return { e, a, data: a.size ? all.subarray(0, a.size) : all }; // a log that grows meanwhile: as far as it was
    } catch (x) {
      if (h) await shut(h);
      if (c !== s && c.closed && !s.closed) return { e, why: 'lost' }; // the account of this file gave nothing more
      if (skips(c, x)) return { e, why: x.code };
      throw x;
    }
  }
  async function* upTo(h, size) {
    let n = 0;
    for await (const d of h.c.contents(h.h)) {
      const some = d.subarray(0, size - n);
      n += some.length;
      if (some.length) yield some;
      if (n >= size) return;
    }
    if (n < size) throw new SftpError('short');
  }
  const ahead = [];
  try {
    let i = 0;
    while (i < list.length || ahead.length) {
      while (i < list.length && ahead.length < AHEAD) { const p = fetch(list[i++]); p.catch(() => {}); ahead.push(p); }
      const { e, a, h, data, why } = await ahead.shift();
      still();
      if (why) { out.push({ path: e.path, why }); continue; }
      if (e.dir) { yield* entry(e.path, { dir: true, mode: e.mode, mtime: e.mtime }); continue; }
      try { yield* entry(e.path, { mode: a.mode, mtime: a.mtime, size: data ? data.length : a.size, body: data ? [data] : upTo(h, a.size) }); } finally { if (h) await shut(h); }
    }
    if (out.length) {
      const text = [words.title, '', ...out.slice(0, NOTES).map((x) => `${x.path} – ${words[x.why] || words.not_file}`), ...(out.length > NOTES ? [words.more(out.length - NOTES)] : []), ''].join('\r\n');
      const taken = new Set(list.map((e) => e.path));
      let name = words.note;
      while (taken.has(name)) name = '_' + name;
      const b = Buffer.from('\ufeff' + text);
      yield* entry(name, { size: b.length, mtime: Math.floor(Date.now() / 1000), body: [b] });
    }
  } finally {
    await Promise.all(ahead.map((p) => p.catch(() => {})));
    await Promise.all([...open].map(shut));
  }
  const from = at;
  for (const c of index) yield say(c);
  const size = at - from;
  const many = index.length > 0xfffe || size > big || from > big;
  if (many) {
    const end = at;
    yield say(Buffer.concat([u32(0x06064b50), u64(44), u16((3 << 8) | 45, 45), u32(0, 0), u64(index.length, index.length, size, from), u32(0x07064b50, 0), u64(end), u32(1)]));
  }
  yield say(Buffer.concat([u32(0x06054b50), u16(0, 0, Math.min(index.length, 0xffff), Math.min(index.length, 0xffff)), u32(cap(size), cap(from)), u16(0)]));
}

module.exports = { plan, pack, clean, FILES_MAX, SIZE_MAX, _SMALL: SMALL };
