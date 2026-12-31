'use strict';

// The bin of the file area (docs/feature-ssh-files.md), on the device itself, in the form of freedesktop.org:
//
//   <home>/.local/share/Trash/{files,info}    entries on the same file system as the home
//   <top of the file system>/.Trash-<uid>/…   entries on another one, where the account may create it
//
// Deleting is a rename: owner, mode and contents stay as they are, and the folders are 0700 — what root deletes becomes
// readable for nobody else. No bin possible: "no_trash", the caller asks whether to delete for good.
//
// A bin is used only when it is ours: a real folder, owned by the account, closed to everybody else. Otherwise somebody
// could prepare one (/tmp/.Trash-0) and have root "restore" a file of theirs to a place of their choice. Nobody else may
// be able to exchange a folder on the way to it either.
//
// An entry has a name in the bin that is never used again (time and random digits). Its id says as well what its info
// file was: an old list can not remove something newer.
//
// What is mounted stays: nothing with a drive in it is put away or removed ("mounted", mounts.js).
//
// GateControl marks its own entries (X-GateControl). Only these are removed by themselves after 30 days (sweep), and
// only while somebody has the files open — nothing runs on the device.

const crypto = require('node:crypto');
const paths = require('./paths');
const mounts = require('./mounts');
const { move } = require('./move');
const { sweepParts } = require('./parts');
const { SftpError } = require('./sftp');

const DAYS = 30;
const CLOCK_MS = 60 * 60 * 1000; // the clocks of device and GateControl may differ by this much, else nothing goes by itself
const INFO_MAX = 16 * 1024;
const LIST_MAX = 5000;
const PARALLEL = 32;
const SUFFIX = Buffer.from('.trashinfo');
const NO_INFO = '0';
const stampOf = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);

/** Run fn over the items, `n` at a time; the first error ends it. */
async function each(items, n, fn) {
  let i = 0;
  let failed = null;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (!failed && i < items.length) { const x = items[i++]; try { await fn(x); } catch (e) { failed = failed || e; } }
  }));
  if (failed) throw failed;
}

const escapePath = (b) => Array.from(b, (c) => (/[A-Za-z0-9/._~-]/.test(String.fromCharCode(c)) ? String.fromCharCode(c) : '%' + c.toString(16).toUpperCase().padStart(2, '0'))).join('');
function unescapePath(s) {
  const out = [];
  for (let i = 0; i < s.length; i++) {
    const hex = s.slice(i + 1, i + 3);
    if (s[i] === '%' && /^[0-9A-Fa-f]{2}$/.test(hex)) { out.push(parseInt(hex, 16)); i += 2; } else out.push(...Buffer.from(s[i], 'utf8'));
  }
  return Buffer.from(out);
}

class Trash {
  /**
   * home: the real home of the account the SFTP server runs as (as root: /root); root: „Als Administrator“.
   * system: folders that count as system on this device (paths.danger).
   * still(): called before each entry that is removed; it throws when the access has ended.
   */
  constructor(sftp, { home, root = false, system = [], still = () => {} }) {
    this.system = system;
    this.still = still;
    this.sftp = sftp;
    this.home = paths.absolute(home);
    this.root = root;
    this.homeBin = Buffer.concat([this.home.length === 1 ? Buffer.alloc(0) : this.home, Buffer.from('/.local/share/Trash')]);
  }

  async _uid() {
    if (this.root) return 0;
    if (this.uid == null) this.uid = (await this.sftp.stat(this.home)).uid;
    return this.uid;
  }

  /** Nobody but root and the account may exchange a folder on the way to the bin. */
  async _way(bin) {
    const me = await this._uid();
    // in the own home a group may write (umask 002 with a group of one's own is usual); as root nobody may
    const others = !this.root && bin === this.homeBin ? 0o002 : 0o022;
    const above = [];
    for (let at = paths.split(bin); at; at = paths.split(at.dir)) above.push(at.dir);
    await each(above, PARALLEL, async (p) => {
      const a = await this.sftp.lstat(p);
      if (a.type !== 'dir' || (a.uid !== 0 && a.uid !== me) || ((a.mode & others) && !(a.mode & 0o1000))) throw new SftpError('no_trash');
    });
  }

  async _ours(bin) {
    await this._way(bin);
    for (const p of [bin, paths.join(bin, 'files'), paths.join(bin, 'info')]) {
      const a = await this.sftp.lstat(p);
      if (a.type !== 'dir' || a.uid !== await this._uid() || (a.mode & 0o077)) throw new SftpError('no_trash');
    }
  }

  /** The top folder of the file system that holds `dir`. */
  async _top(dir, id) {
    let at = dir;
    for (;;) {
      const s = paths.split(at);
      if (!s) return at;
      const v = await this.sftp.space(s.dir).catch((e) => { if (this.sftp.closed) throw e; return null; });
      if (!v || v.id !== id) return at;
      at = s.dir;
    }
  }

  /** The bin for entries of the real folder `dir` → its path. `make`: it is there and ours afterwards, or "no_trash". */
  async binOf(dir, { make = false } = {}) {
    const here = await this.sftp.space(dir);
    const there = await this.sftp.space(this.home);
    const other = here && there && here.id !== there.id;
    const bin = other ? paths.join(await this._top(paths.absolute(dir), here.id), `.Trash-${await this._uid()}`) : this.homeBin;
    if (!make) return bin;
    if (other) await this._way(bin); // before anything is made there
    // the usual folders above the bin of the home; how they are is the person's own business
    const above = other ? [] : ['/.local', '/.local/share'].map((p) => Buffer.concat([this.homeBin.subarray(0, this.homeBin.length - '/.local/share/Trash'.length), Buffer.from(p)]));
    for (const p of [...above, bin, paths.join(bin, 'files'), paths.join(bin, 'info')]) {
      await this.sftp.mkdir(p, 0o700).catch((e) => { if (this.sftp.closed) throw e; }); // it exists, mostly
    }
    try { await this._ours(bin); } catch (e) { if (this.sftp.closed) throw e; throw new SftpError('no_trash'); }
    return bin;
  }

  /**
   * Move an entry (a link: the link itself) into the bin → { bin, id }. "system": the person has to agree first
   * (`system: true`, paths.danger); "mounted": a drive is mounted there or below. onPlace: told where it will lie,
   * just before it moves.
   */
  async put(path, { now = new Date(), system = false, onPlace = () => {} } = {}) {
    const p = await this._may(path, system);
    const { dir, name } = paths.split(p);
    const bin = await this.binOf(dir, { make: true });
    if (paths.isInside(p, bin) || paths.isInside(bin, p)) throw new SftpError('in_trash');
    const iso = now.toISOString();
    const text = Buffer.from(`[Trash Info]\nPath=${escapePath(p)}\nDeletionDate=${iso.slice(0, 19)}\nX-GateControl=${iso}\n`);
    // with ".trashinfo" within the 255 bytes of a name
    const nm = Buffer.concat([name.subarray(0, 220), Buffer.from(`.${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`)]);
    const info = this._infoPath(bin, nm);
    const place = { bin, id: `${paths.idOf(nm)}.${stampOf(text)}` };
    let h;
    try { h = await this.sftp.openFile(info, 'create', 0o600); } catch (e) { if (this.sftp.closed) throw e; throw new SftpError('no_trash'); }
    try {
      await this.sftp.write(h, 0, text);
      const written = h;
      h = null; // closed once, also when that goes wrong: the device gives the number to the next file
      await this.sftp.closeHandle(written);
      onPlace(place);
      await move(this.sftp, p, paths.join(paths.join(bin, 'files'), nm));
    } catch (e) {
      if (this.sftp.closed) throw e;
      if (h) await this.sftp.closeHandle(h).catch(() => {});
      await this.sftp.unlink(info).catch(() => {});
      // not allowed is not "no bin": deleting for good would be refused as well
      throw e.code === 'denied' || e.code === 'not_found' ? e : new SftpError('no_trash');
    }
    return place;
  }

  /** May `path` go at all? → its real path */
  async _may(path, system) {
    const p = await paths.real(this.sftp, path);
    const list = await mounts.read(this.sftp);
    if (paths.danger(p) === 'root') throw new SftpError('invalid');
    await this.sftp.lstat(p); // not_found before anything is made
    // before "system": there is nothing to agree to
    if (list && mounts.below(list, p)) throw new SftpError('mounted');
    const danger = mounts.danger(list, p, this.system);
    if (danger === 'root') throw new SftpError('invalid');
    if (danger && !system) throw new SftpError('system');
    return p;
  }

  _infoPath(bin, nm) { return paths.join(paths.join(bin, 'info'), Buffer.concat([nm, SUFFIX])); }

  async _exists(p) {
    try { await this.sftp.lstat(p); return true; } catch (e) { if (e.code === 'not_found') return false; throw e; }
  }

  /** The name of the entry `id`, when it is still the one that was listed; else "not_found". */
  async _entry(bin, id) {
    const [n, stamp, ...more] = String(id).split('.');
    const nm = paths.nameOfId(n);
    if (more.length || !/^(0|[0-9a-f]{16})$/.test(stamp || '')) throw new SftpError('invalid');
    await this._ours(bin);
    const i = await this._info(bin, nm).catch((e) => { if (e.code === 'not_found') return { stamp: NO_INFO }; throw e; });
    if (i.stamp !== stamp) throw new SftpError('not_found');
    return { nm, ...i };
  }

  /** Where the entry `id` lies. */
  fileOf(bin, id) { return paths.join(paths.join(bin, 'files'), paths.nameOfId(String(id).split('.')[0])); }

  /** Does this entry still lie there, whole? */
  async has(bin, id) {
    try {
      const { nm } = await this._entry(bin, id);
      return await this._exists(paths.join(paths.join(bin, 'files'), nm));
    } catch (e) { if (e.code === 'not_found') return false; throw e; }
  }

  async _info(bin, nm) {
    const h = await this.sftp.openFile(this._infoPath(bin, nm), 'read');
    let raw;
    let mtime;
    try { raw = await this.sftp.read(h, 0, INFO_MAX) || Buffer.alloc(0); mtime = (await this.sftp.fstat(h)).mtime; } finally { await this.sftp.closeHandle(h).catch(() => {}); }
    const text = raw.toString('utf8');
    const get = (k) => { const line = text.split('\n').find((l) => l.startsWith(k + '=')); return line ? line.slice(k.length + 1).trim() : null; };
    const own = get('X-GateControl');
    let path = null;
    try {
      const from = unescapePath(get('Path') || '');
      // relative in the bin of another file system (other programs write it so)
      path = from[0] === 0x2f ? paths.absolute(from) : paths.absolute(Buffer.concat([paths.split(bin).dir, Buffer.from('/'), from]));
      if (path.length === 1) path = null;
    } catch { path = null; }
    const at = Date.parse(own || (get('DeletionDate') || '') + 'Z');
    return { path, own: !!own, at: Number.isNaN(at) ? null : at, mtime: mtime == null ? null : mtime * 1000, stamp: stampOf(raw) };
  }

  /** What lies in a bin, the newest first → { items: [{ id, path, name, at, mtime, own, type, size }], more } */
  async list(bin) {
    let l;
    try { await this._ours(bin); l = await this.sftp.list(paths.join(bin, 'files'), { max: LIST_MAX }); } catch (e) {
      if (e.code === 'not_found') return { items: [], more: false };
      throw e;
    }
    const items = [];
    await each(l.entries, PARALLEL, async (f) => {
      let i = { path: null, own: false, at: null, mtime: null, stamp: NO_INFO };
      try { i = await this._info(bin, f.raw); } catch (e) { if (this.sftp.closed) throw e; /* without its info file: only to remove */ }
      items.push({ id: `${paths.idOf(f.raw)}.${i.stamp}`, path: i.path, name: i.path ? paths.split(i.path).name : f.raw, at: i.at, mtime: i.mtime, own: i.own, type: f.attrs.type, size: f.attrs.size });
    });
    items.sort((a, b) => (b.at || 0) - (a.at || 0));
    return { items, more: l.more };
  }

  /**
   * Back to where it was → the path. The place is taken: "exists", its folder is gone: "not_found", now a link: "moved".
   * onMove: told just before it moves; from then on a break leaves it open where it lies.
   */
  async restore(bin, id, { onMove = () => {} } = {}) {
    const { nm, path } = await this._entry(bin, id);
    if (!path) throw new SftpError('invalid');
    const { dir } = paths.split(path);
    if (!(await this.sftp.realpath(dir)).raw.equals(dir)) throw new SftpError('moved');
    onMove();
    await move(this.sftp, paths.join(paths.join(bin, 'files'), nm), path);
    // it is back, whatever becomes of its info file (without a file it is in no list)
    await this.sftp.unlink(this._infoPath(bin, nm)).catch(() => {});
    return path;
  }

  /** Remove one entry for good. The info file last: broken off, the rest is still in the list. */
  async remove(bin, id, onGone) {
    const { nm } = await this._entry(bin, id);
    await this._destroyAll(paths.join(paths.join(bin, 'files'), nm), onGone);
    await this.sftp.unlink(this._infoPath(bin, nm)).catch((e) => { if (e.code !== 'not_found') throw e; });
  }

  /** Remove everything (`due`: only what it says yes to) → { removed, failed: [{ id, code }] }. One that stays does not stop the others. */
  async empty(bin, { due = () => true, onGone, onEntry = () => {} } = {}) {
    const failed = new Map();
    let removed = 0;
    for (;;) {
      const { items, more } = await this.list(bin);
      const before = removed;
      for (const i of items) {
        if (failed.has(i.id) || !due(i)) continue;
        this.still();
        try { await this.remove(bin, i.id, onGone); removed++; onEntry(); } catch (e) {
          if (this.sftp.closed || !(e instanceof SftpError)) throw e;
          this.still();
          if (e.code !== 'not_found') failed.set(i.id, e.code); // not_found: somebody else was faster
        }
      }
      if (!more || removed === before) return { removed, failed: [...failed].map(([id, code]) => ({ id, code })) };
    }
  }

  /**
   * What GateControl put there more than 30 days ago → how many. Both clocks have to say so: the time in the info file
   * (GateControl's) and that of the file (the device's). Do the clocks differ now, nothing goes.
   */
  async sweep(bin, { now = Date.now(), onEntry } = {}) {
    try { await this._ours(bin); } catch (e) { if (e.code === 'not_found') return 0; throw e; }
    if (Math.abs(await this._clock(bin) - now) > CLOCK_MS) return 0;
    const before = now - DAYS * 86400000;
    await sweepParts(this.sftp, bin, now);
    return (await this.empty(bin, { onEntry, due: (i) => i.own && i.at != null && i.at < before && i.mtime != null && i.mtime < before })).removed;
  }

  /** What time the device has: that of a file made now. NaN: it does not say. */
  async _clock(bin) {
    const p = paths.join(bin, `.gc-${crypto.randomBytes(12).toString('hex')}`);
    const h = await this.sftp.openFile(p, 'create', 0o600);
    try { return (await this.sftp.fstat(h)).mtime * 1000; } finally {
      await this.sftp.closeHandle(h).catch(() => {});
      await this.sftp.unlink(p).catch(() => {});
    }
  }

  /** Can a file be put away before it is replaced (Upload)? Else "mounted" or "no_trash", before anything is sent. */
  async ready(path) {
    const p = await this._may(path, true);
    if (!(await this.workplace(paths.split(p).dir))) throw new SftpError('no_trash');
  }

  /** The bin for `dir` when entries can be moved into it, made when there is none. As root: the closed folder an upload to `dir` is written in | null: none, it can not go on after a break. */
  async workplace(dir) {
    let bin;
    try { bin = await this.binOf(dir, { make: true }); } catch (e) { if (e.code !== 'no_trash') throw e; return null; }
    return mounts.same(await mounts.read(this.sftp), bin, dir) === false ? null : bin;
  }

  /** `probe`: nobody knows what is mounted; a file something is mounted on can not be removed. */
  async _unlink(p, probe) {
    try { await this.sftp.unlink(p); } catch (e) { throw probe && !this.sftp.closed && e.code === 'failure' ? new SftpError('mounted') : e; }
  }

  async _destroyAll(path, onGone) {
    const list = await mounts.read(this.sftp);
    if (list && mounts.below(list, path)) throw new SftpError('mounted');
    await this._destroy(path, onGone, !list);
  }

  /** There and back: a folder something is mounted on can not be renamed. For devices that do not list their mounts. */
  async _probe(path) {
    const other = paths.join(paths.split(path).dir, `.gc-${crypto.randomBytes(12).toString('hex')}`);
    try { await this.sftp.rename(path, other); } catch (e) { throw !this.sftp.closed && e.code === 'failure' ? new SftpError('mounted') : e; }
    await this.sftp.rename(other, path);
  }

  /**
   * Remove an entry with everything in it. Links are removed, never followed. As root each folder is first taken over
   * (owner root, 0700) before anything in it is looked at: from then on nobody else can swap one of its entries for a
   * link to somewhere else. That holds because the folder above is closed already — the bin, or the one before.
   */
  async _destroy(path, onGone = () => {}, probe = true) {
    this.still();
    const a = await this.sftp.lstat(path);
    if (a.type !== 'dir') { await this._unlink(path, probe); onGone(); return; }
    if (probe) await this._probe(path);
    if (this.root) {
      await this.sftp.setstat(path, { uid: 0, gid: 0 });
      await this.sftp.setstat(path, { mode: 0o700 });
    } else if ((a.mode & 0o700) !== 0o700) await this.sftp.setstat(path, { mode: 0o700 }).catch((e) => { if (this.sftp.closed) throw e; });
    for (;;) {
      const { entries, more } = await this.sftp.list(path);
      const isDir = (e) => e.attrs.type === 'dir' || e.attrs.type === null;
      await each(entries.filter((e) => !isDir(e)), PARALLEL, async (e) => { this.still(); await this._unlink(paths.join(path, e.raw), probe); onGone(); });
      for (const d of entries.filter(isDir)) await this._destroy(paths.join(path, d.raw), onGone, probe);
      if (!more) break;
    }
    await this.sftp.rmdir(path);
    onGone();
  }

  /**
   * Delete for good: through the bin when there is one, else in place. In place is refused as root ("no_trash"): in a
   * folder others may change, only the closed bin makes it safe.
   */
  async deleteForever(path, { system = false, onGone, onMoved = () => {} } = {}) {
    let put;
    try { put = await this.put(path, { system }); } catch (e) {
      if (e.code !== 'no_trash' || this.root) throw e;
      await this._destroyAll(await this._may(path, system), onGone);
      return;
    }
    onMoved(); // whatever comes now, it is not where it was
    await this.remove(put.bin, put.id, onGone);
  }

  /**
   * As root: a new folder that belongs to somebody else. Made and given away inside the closed bin, then moved to its
   * place: by its final path the owner could be changed of something else that was swapped in meanwhile.
   */
  async folderFor(path, owner, mode) {
    const bin = await this.binOf(paths.split(path).dir, { make: true });
    const tmp = paths.join(bin, `.gc-${crypto.randomBytes(12).toString('hex')}`);
    await this.sftp.mkdir(tmp, 0o700);
    try {
      await this.sftp.setstat(tmp, owner);
      await this.sftp.setstat(tmp, { mode });
      await move(this.sftp, tmp, path);
    } catch (e) { await this.sftp.rmdir(tmp).catch(() => {}); throw e; }
  }
}

module.exports = { Trash, DAYS, escapePath, unescapePath };
