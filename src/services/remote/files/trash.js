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
const { alone } = require('./owners');
const { move, free, here, watched } = require('./move');
const { sweepParts } = require('./parts');
const { removeTree } = require('./tree');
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
   * home: the real home of the account the SFTP server runs as (as root: /root). root: it is uid 0, through sudo or signed
   * in as root. uid: which it is, when known (else that of the home).
   * system: folders that count as system on this device (paths.danger).
   * still(): called before each entry that is removed; it throws when the access has ended.
   */
  constructor(sftp, { home, root = false, uid = null, system = [], still = () => {} }) {
    this.system = system;
    this.still = still;
    this.sftp = sftp;
    this.home = paths.absolute(home);
    this.root = root;
    this.uid = uid;
    this.homeBin = Buffer.concat([this.home.length === 1 ? Buffer.alloc(0) : this.home, Buffer.from('/.local/share/Trash')]);
  }

  async _uid() {
    if (this.root) return 0;
    if (this.uid == null) this.uid = (await this.sftp.stat(this.home)).uid;
    return this.uid;
  }

  /** Nobody but root and the account may exchange a folder on the way to the bin. */
  async _way(bin, { own = bin === this.homeBin } = {}) {
    const me = await this._uid();
    // in the own home a group may write (umask 002 with a group of one's own is usual); as root nobody may
    const others = !this.root && own ? 0o002 : 0o022;
    const above = [];
    for (let at = paths.split(bin); at; at = paths.split(at.dir)) above.push(at.dir);
    await each(above, PARALLEL, async (p) => {
      const a = await this.sftp.lstat(p);
      if (a.type !== 'dir' || (a.uid !== 0 && a.uid !== me) || ((a.mode & others) && !(a.mode & 0o1000))) throw new SftpError('no_trash');
    });
  }

  async _ours(bin) {
    const me = await this._uid();
    // all at once: over a slow line each answer that is waited for counts
    await Promise.all([this._way(bin), ...[bin, paths.join(bin, 'files'), paths.join(bin, 'info')].map(async (p) => {
      const a = await this.sftp.lstat(p);
      if (a.type !== 'dir' || a.uid !== me || (a.mode & 0o077)) throw new SftpError('no_trash');
    })]);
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
    const [here, there] = await Promise.all([this.sftp.space(dir), this.sftp.space(this.home)]);
    const other = here && there && here.id !== there.id;
    const bin = other ? paths.join(await this._top(paths.absolute(dir), here.id), `.Trash-${await this._uid()}`) : this.homeBin;
    if (!make) return bin;
    // mostly it is there: over a slow line each request counts
    if (await this._ours(bin).then(() => true, (e) => { if (this.sftp.closed) throw e; return false; })) return bin;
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
   * Move an entry (a link: the link itself) into the bin → { bin, id, sure } (move()). "system": the person has to agree first
   * (`system: true`, paths.danger); "mounted": a drive is mounted there or below. onPlace: told where it will lie,
   * just before it moves. link: it stays where it is and has a second name in the bin (Staged._atOnce).
   * "moved": its folder is another one than the person saw, or was exchanged. Could it not be taken
   * back, err.place says where it lies in the bin.
   */
  async put(path, { now = new Date(), system = false, link = false, onPlace = () => {} } = {}) {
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
      const file = paths.join(paths.join(bin, 'files'), nm);
      if (link) await this.sftp.hardlink(p, file); else place.sure = await this._move(p, file);
    } catch (e) {
      if (this.sftp.closed) throw e;
      if (e.stays && !e.lost) throw Object.assign(new SftpError('moved'), { stays: true, place }); // it keeps its line in the list
      if (h) await this.sftp.closeHandle(h).catch(() => {});
      await this.sftp.unlink(info).catch(() => {});
      // not allowed is not "no bin": deleting for good would be refused as well
      throw ['denied', 'not_found', 'moved', 'changed'].includes(e.code) ? e : new SftpError('no_trash');
    }
    return place;
  }

  /** Rename; what went astray comes back where nobody but us can change anything. */
  _move(from, to, give = null) { return move(this.sftp, from, to, { ...this.guard(), give }); }

  /**
   * As root, before something for somebody else that lies at `at`, in a closed folder, goes to `to`, where others may change
   * things: it belongs to root until it lies there for certain → what move() gives it then | null: nothing to do. Gone astray,
   * a stranger would own something there. A folder with something in it (`full`) is closed until then.
   */
  async keep(at, to, { full = false } = {}) {
    if (!this.root || await this.isPrivate(paths.split(to).dir)) return null;
    const { type, uid, gid, mode } = await this.sftp.lstat(at);
    if (type === 'link' || (uid === 0 && gid === 0)) return null;
    await this.sftp.setstat(at, { uid: 0, gid: 0 });
    if (full && type === 'dir') await this.sftp.setstat(at, { mode: 0o700 });
    return { uid, gid, mode };
  }

  /** What move() and make() have to know of the account. */
  guard() { return { closed: (dir) => this.isPrivate(dir), mine: async (a) => a.uid === await this._uid() }; }

  /** May `path` go at all? → its real path, which is the one that was asked for (else "moved") */
  async _may(path, system) {
    const p = await paths.real(this.sftp, path);
    if (!p.equals(paths.absolute(path))) throw new SftpError('moved');
    if (paths.danger(p) === 'root') throw new SftpError('invalid');
    const [list] = await Promise.all([mounts.read(this.sftp), this.sftp.lstat(p)]); // not_found before anything is made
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
    const i = await this._info(bin, nm).catch((e) => { if (['not_found', 'not_file'].includes(e.code)) return { stamp: NO_INFO }; throw e; });
    if (i.stamp !== stamp) throw new SftpError('not_found');
    return { nm, ...i };
  }

  /** Where the entry `id` lies. */
  fileOf(bin, id) { return paths.join(paths.join(bin, 'files'), paths.nameOfId(String(id).split('.')[0])); }

  /** The second name goes again: the file still has its own (put with `link`). */
  async unlink(bin, id) {
    const { nm } = await this._entry(bin, id);
    await this.sftp.unlink(this.fileOf(bin, id));
    await this.sftp.unlink(this._infoPath(bin, nm)).catch(() => {});
  }

  /** Does this entry still lie there, whole? */
  async has(bin, id) {
    try {
      const { nm } = await this._entry(bin, id);
      return await this._exists(paths.join(paths.join(bin, 'files'), nm));
    } catch (e) { if (e.code === 'not_found') return false; throw e; }
  }

  async _info(bin, nm) {
    // in the bin of an account lies what it puts there: a pipe would hold up whoever opens it, a link leads somewhere else
    if ((await this.sftp.lstat(this._infoPath(bin, nm))).type !== 'file') throw new SftpError('not_file');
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
    await here(this.sftp, [paths.split(path).dir]);
    onMove();
    await this._move(paths.join(paths.join(bin, 'files'), nm), path);
    // it is back, whatever becomes of its info file (without a file it is in no list)
    await this.sftp.unlink(this._infoPath(bin, nm)).catch(() => {});
    return path;
  }

  /**
   * In a folder somebody else may change: over the bin, so that it is certain what was taken and where it went. No
   * bin: "no_trash". It does not get its new name: back with it, else err.place says where it lies.
   */
  async rename(from, to, { system = false } = {}) {
    await free(this.sftp, to);
    const place = await this.put(from, { system });
    const nm = paths.nameOfId(place.id.split('.')[0]);
    if (!place.sure) throw Object.assign(new SftpError('moved'), { stays: true, place });
    try { await this._move(paths.join(paths.join(place.bin, 'files'), nm), to); } catch (e) {
      if (!this.sftp.closed && !e.stays) await this.restore(place.bin, place.id).catch(() => { e.place = place; });
      else if (this.sftp.closed || await this._exists(paths.join(paths.join(place.bin, 'files'), nm)).catch(() => true)) e.place = place;
      throw e;
    }
    await this.sftp.unlink(this._infoPath(place.bin, nm)).catch(() => {});
  }

  /** Remove one entry for good. The info file last: broken off, the rest is still in the list. */
  async remove(bin, id, onGone) {
    const { nm } = await this._entry(bin, id);
    await this._destroyAll(paths.join(paths.join(bin, 'files'), nm), onGone, bin);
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
    await sweepParts(this.sftp, bin, now, (p) => this.clear(p));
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

  /** The bin for `dir` when entries can be moved from there to it and back, made when there is none; null: none. */
  async workplace(dir) {
    const [bin, list] = await Promise.all([this.binOf(dir, { make: true }).catch((e) => { if (e.code !== 'no_trash') throw e; return null; }), mounts.read(this.sftp)]);
    return !bin || mounts.same(list, bin, dir) === false ? null : bin;
  }

  /** Can nobody else change what lies in the real folder `dir`, nor put another folder in its place? */
  async isPrivate(dir) {
    const a = await this.sftp.lstat(dir);
    if (a.type !== 'dir' || (a.uid !== 0 && a.uid !== await this._uid()) || (a.mode & 0o022)) return false;
    try { if (paths.split(dir)) await this._way(dir, { own: false }); return true; } catch (e) { if (e.code !== 'no_trash') throw e; return false; }
  }

  /**
   * Can somebody else exchange what lies in `dir`? There nothing is deleted for good at once (workspace.js remove): a folder
   * that is exchanged and put back in one moment cannot be told. An account has folders its group may write in (umask 002 is
   * usual): that counts when somebody else is in the group and may exchange `dir`, so in a folder above it.
   */
  async shared(dir) {
    if (this.root) return !(await this.isPrivate(dir));
    const me = await this._uid();
    const a = await this.sftp.lstat(dir);
    if (a.uid !== me || (a.mode & 0o002)) return true;
    for (let at = paths.split(dir); at; at = paths.split(at.dir)) {
      const x = await this.sftp.lstat(at.dir);
      if (x.type !== 'dir' || (x.uid !== 0 && x.uid !== me)) return true;
      if (!(x.mode & 0o022) || (x.mode & 0o1000)) continue; // sticky: only its owner may exchange an entry
      if ((x.mode & 0o002) || !(await this._alone(x.gid))) return true;
    }
    return false;
  }

  _alone(gid) {
    if (!this.groups) this.groups = new Map();
    if (!this.groups.has(gid)) this.groups.set(gid, this._uid().then((me) => alone(this.sftp, gid, me)).catch((e) => { this.groups.delete(gid); throw e; }));
    return this.groups.get(gid);
  }

  /**
   * Where something that is to lie in `dir` is made → { at, closed }: in the bin, else beside its place. closed: nobody else
   * can swap it there. A folder must not be made in one that is not closed.
   */
  async place(dir) {
    const bin = await this.workplace(dir);
    return bin ? { at: bin, closed: true } : { at: dir, closed: await this.isPrivate(dir) };
  }

  /** Remove `path` with everything in it; it lies in a closed folder. top: where folders of others are taken out to. */
  async clear(path, { onGone, probe = false, top = paths.split(path).dir, still = this.still } = {}) {
    await removeTree(this.sftp, path, { me: await this._uid(), root: this.root, top, probe, still, onGone });
  }

  /** `bin`: it lies in this one; without: in a folder where nobody else can write, or it is no folder ("no_place"). */
  async _destroyAll(path, onGone, bin = null) {
    const list = await mounts.read(this.sftp);
    if (list && mounts.below(list, path)) throw new SftpError('mounted');
    const { dir } = paths.split(path);
    if (!bin && !(await this.isPrivate(dir))) {
      // one entry can go: nothing in it is looked at. A file that refuses without a word has something mounted on it
      const [{ type }] = await Promise.all([this.sftp.lstat(path), here(this.sftp, [dir])]);
      const isDir = type === 'dir';
      let at;
      try { [at] = await watched(this.sftp, [dir], () => (isDir ? this.sftp.rmdir(path) : this.sftp.unlink(path))); } catch (e) {
        if (this.sftp.closed || e.code !== 'failure') throw e;
        throw isDir ? new SftpError('no_place') : !list ? new SftpError('mounted') : e;
      }
      if (onGone) onGone();
      // the folder was exchanged in that moment: it may have been one of that name elsewhere. The log says so
      if (at.length !== 1 || !at[0].equals(dir)) throw Object.assign(new SftpError('moved'), { stays: true });
      return;
    }
    await this.clear(path, { onGone, probe: !list, top: bin || dir });
  }

  /**
   * Delete for good: through the bin when there is one, else in place. In place is refused as root ("no_trash"), and a
   * folder with something in it where others may write ("no_place"): only a closed folder makes it safe.
   */
  async deleteForever(path, { system = false, onGone, onMoved = () => {} } = {}) {
    let put;
    try { put = await this.put(path, { system }); } catch (e) {
      if (e.code !== 'no_trash' || this.root) throw e;
      await this._destroyAll(await this._may(path, system), onGone);
      return;
    }
    onMoved(); // whatever comes now, it is not where it was
    // not certain that it is what the person saw: it stays in the bin, nothing is destroyed
    if (!put.sure) throw Object.assign(new SftpError('moved'), { stays: true, place: put });
    await this.remove(put.bin, put.id, onGone);
  }

  /**
   * As root: a new folder that belongs to somebody else. Made and given away inside the closed bin, then moved to its
   * place: by its final path the owner could be changed of something else that was swapped in meanwhile.
   * → true: the device let nobody prove that it lies there, so it still belongs to root (keep)
   */
  async folderFor(path, owner, mode) {
    const bin = await this.binOf(paths.split(path).dir, { make: true });
    const tmp = paths.join(bin, `.gc-${crypto.randomBytes(12).toString('hex')}`);
    await this.sftp.mkdir(tmp, 0o700);
    try {
      await this.sftp.setstat(tmp, owner);
      await this.sftp.setstat(tmp, { mode });
      const give = await this.keep(tmp, path);
      return !((await this._move(tmp, path, give)) || !give);
    } catch (e) { await this.sftp.rmdir(tmp).catch(() => {}); throw e; }
  }
}

module.exports = { Trash, DAYS, escapePath, unescapePath };
