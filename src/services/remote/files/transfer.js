'use strict';

// Uploads and downloads of the file area (docs/feature-ssh-files.md). Nothing is kept in GateControl: the bytes of a
// request go straight to the device and back.
//
// An upload arrives in parts, in order, each at the offset the one before reached. It is written to a file of its own
// (.gc-<id>.part, 0600) and gets its name only when every byte is there. A part that broke off is sent again from its
// start; after a new connection attach() goes on where the last whole part ended.
//
// The part lies next to the target when nobody else can write there, else (as root always) in the closed bin: somebody
// could put a link in its place while the connection is new, and we would write into the file it points to. Is there no
// bin either, it lies next to the target, is only written through the handle it was made with, and can not go on after a
// break.

const crypto = require('node:crypto');
const paths = require('./paths');
const parts = require('./parts');
const { Staged, narrowed } = require('./staged');
const text = require('./text');
const { openSame } = require('./same');
const { here } = require('./move');
const { SftpError } = require('./sftp');

const SIZE_MAX = 10 * 1024 * 1024 * 1024;
const RESERVE = 16 * 1024 * 1024; // stays free on the device

const offsetError = (at) => Object.assign(new SftpError('offset'), { at });
const orNull = (e) => { if (e.code === 'not_found') return null; throw e; };

class Upload extends Staged {
  /**
   * → Upload. `replace`: an existing file goes into the bin (`trash`) when the new one is complete. `owner`: { uid, gid }
   * for a new file („Als Administrator“). `stamp` (with replace): only the very contents the person had open are replaced
   * ("stale"), and the owner stays or nothing is saved ("keeps_owner"). `like`: { name, rights } a text saved beside the file
   * it was opened from, or because that one is gone: it gets the rights of that file (_likeOld). Errors: exists | is_folder | too_large | no_space | those of the client.
   */
  static async start(sftp, { dir, name, size, replace = false, owner = null, trash = null, stamp = null, like = null }) {
    if (!Number.isSafeInteger(size) || size < 0 || (replace && !trash)) throw new SftpError('invalid');
    if (size > (stamp === null ? SIZE_MAX : text.TEXT_MAX)) throw new SftpError('too_large');
    const folder = paths.absolute(dir);
    await here(sftp, [folder]);
    const u = new Upload();
    u.target = paths.join(folder, name);
    Object.assign(u, { sftp, trash, replace, size, owner, stamp, like: like && { ...like, path: paths.join(folder, like.name) }, was: null, at: 0, writing: null });
    const old = await sftp.lstat(u.target).catch(orNull);
    if (old && old.type === 'dir') throw new SftpError('is_folder');
    if (old && (!replace || old.type !== 'file')) throw new SftpError('exists');
    u.first = old;
    // beside its place only where nobody else can write; is there no better one, it can not go on after a break
    const where = async () => (trash ? (!trash.root && await trash.isPrivate(folder) ? { at: folder, closed: true } : trash.place(folder)) : { at: folder, closed: true });
    // ready: not only when all of it has arrived. All at once, a slow line needs long for each answer
    const [, v, place] = await Promise.all([old ? trash.ready(u.target) : null, sftp.space(folder), where()]);
    if (v && v.free - RESERVE < size) throw new SftpError('no_space');
    u.id = crypto.randomBytes(12).toString('hex');
    u.stuck = !place.closed;
    u.part = paths.join(place.at, `.gc-${u.id}.part`);
    u.handle = await sftp.openFile(u.part, 'create', 0o600);
    parts.add(u);
    return u;
  }

  /** Go on with a new connection. "not_found": it has to begin again. */
  async attach(sftp, trash = null) {
    if (this.busy || this.done) throw new SftpError('busy');
    if (this.stuck) throw new SftpError('not_found');
    if ((await sftp.lstat(this.part)).type !== 'file') throw new SftpError('not_found');
    const h = await sftp.openFile(this.part, 'write');
    try { if ((await sftp.fstat(h)).size < this.at) throw new SftpError('not_found'); } catch (e) { await sftp.closeHandle(h).catch(() => {}); throw e; }
    this.handle = h;
    this.sftp = sftp;
    this.trash = trash;
  }

  /** One part: `at` must be where the upload stands ("offset", err.at tells) → the new position. */
  async append(at, source, { onProgress } = {}) {
    if (this.cancelled) throw new SftpError('not_found');
    if (this.busy || this.done) throw new SftpError('busy');
    if (at !== this.at) throw offsetError(this.at);
    this.busy = true;
    let over;
    this.writing = new Promise((r) => { over = r; });
    const stopped = new Promise((_, no) => { this.stop = () => no(new SftpError('not_found')); });
    stopped.catch(() => {});
    try {
      let left = this.size - at;
      const checked = (async function* () {
        // the browser may stand still: cancelling does not wait for it
        const it = (source[Symbol.asyncIterator] || source[Symbol.iterator]).call(source);
        try {
          for (;;) {
            const { done, value } = await Promise.race([it.next(), stopped]);
            if (done) return;
            left -= value.length;
            if (left < 0) throw new SftpError('too_large');
            yield value;
          }
        } finally { if (it.return) Promise.resolve(it.return()).catch(() => {}); }
      })();
      try { this.at = await this.sftp.writeAll(this.handle, checked, { offset: at, onProgress }); } catch (e) {
        // our own refusal, not an error of the source; `at` stays where the last whole part ended
        throw e.cause instanceof SftpError ? e.cause : e;
      }
      return this.at;
    } finally { this.busy = false; this.stop = null; this.used = Date.now(); over(); }
  }

  /** Closed once: the device gives the same handle to the next file that is opened. */
  async _shut() {
    const h = this.handle;
    this.handle = null;
    if (h != null) await this.sftp.closeHandle(h).catch(() => {});
  }

  /** Every byte is there: owner and mode, then the name. */
  async _finish(still) {
    if (this.cancelled) throw new SftpError('not_found');
    if (this.busy || this.done) throw new SftpError('busy');
    if (this.at !== this.size) throw offsetError(this.at);
    this.busy = true;
    const s = this.sftp;
    try {
      const [made, old] = await Promise.all([s.fstat(this.handle), s.lstat(this.target).catch(orNull)]);
      if (made.size !== this.size) throw new SftpError('size'); // what the device really has
      if (old && (!this.replace || old.type !== 'file')) throw new SftpError('exists');
      // as root the new one gets owner and rights of the old one: it is the one that was there when it began, or nothing is replaced.
      // A text has its stamp for that, which may be a newer one by now
      // Gone, or only come meanwhile, is another one as well. Broken off in the middle it lies in the bin: then there must be none
      const away = !!this.old && !this.old.linked;
      const other = away ? !!old : !old !== !this.first || (!!old && ['uid', 'gid', 'mode'].some((k) => old[k] !== this.first[k]));
      if (this.replace && this.stamp === null && this.trash.root && other) throw new SftpError('changed');
      let now = null;
      if (this.stamp !== null) {
        // before anything is moved. now: what the next saving compares with, read while it is still the account's own
        const [same, mine] = await Promise.all([old && this._same(this.target), text.contentsOf(s, this.part)]);
        // whose it is and who may read it: that of the file with these contents, not of another one that lay there for a moment
        if (!same || ['uid', 'gid', 'mode'].some((k) => same[k] !== old[k])) throw new SftpError('stale');
        now = mine.bytes;
      }
      // remembered: after a break the old one may be in the bin already
      if (old) this.was = { uid: old.uid, gid: old.gid, mode: old.mode & 0o777 }; // setuid and setgid are not for a new content: the page says so
      this.special = !!old && !!(old.mode & 0o6000);
      const owner = this.was ? { uid: this.was.uid, gid: this.was.gid } : this.like ? null : this.owner;
      // the owner first. An account that may not give files away keeps them its own
      if (owner) await s.fsetstat(this.handle, owner).catch((e) => { if (s.closed || this.owner) throw e; });
      const a = this.was ? await s.fstat(this.handle) : null;
      const moved = !!a && a.gid !== this.was.gid;
      this.otherGroup = moved && a.uid === this.was.uid; // said to the person; with another owner it is his file now anyway
      if (this.stamp !== null) {
        if (a.uid !== this.was.uid || a.gid !== this.was.gid) throw new SftpError('keeps_owner');
      }
      await s.fsetstat(this.handle, { mode: this.was ? (moved ? narrowed(this.was.mode) : this.was.mode) : this.like ? await this._likeOld() : 0o644 });
      if (now) this.saved = text.stampOf(now, await s.fstat(this.handle));
      const give = await this._later();
      // the person agreed to replace this file, wherever it lies
      const sure = await this._place(old, still, { system: true });
      if (give && sure) await give();
      this.keptRoot = !!give && !sure; // nobody could prove that it lies there
      await this._shut();
      return this.target;
    } finally { this.busy = false; }
  }

  /**
   * As root, into a folder somebody else may change: it belongs to root until it lies where it should. Landed it elsewhere,
   * a stranger would own a file there. → give(): through the open file, whatever lies at the path by then | null
   */
  async _later() {
    const { sftp: s, trash } = this;
    if (!trash || !trash.root || await trash.isPrivate(paths.split(this.target).dir)) return null;
    const { uid, gid, mode } = await s.fstat(this.handle);
    if (uid === 0 && gid === 0) return null;
    // a drive where not even root may give files away: as it was
    try { await s.fsetstat(this.handle, { uid: 0, gid: 0 }); } catch (e) { if (s.closed) throw e; return null; }
    return async () => { await s.fsetstat(this.handle, { uid, gid }); await s.fsetstat(this.handle, { mode: mode & 0o7777 }); };
  }

  /**
   * A text saved under another name: whose the file it comes from is and what others may do with that one → the mode. It is
   * gone, it is another one than was opened, nobody knows which one was opened (`unknown`, as root), or its owner cannot be kept: only the owner may read it (`tight`).
   */
  async _likeOld() {
    const s = this.sftp;
    const { path, rights, unknown = false } = this.like;
    const a = await s.lstat(path).catch(orNull);
    const same = !unknown && !!a && a.type === 'file' && (!rights || (a.uid === rights.uid && a.gid === rights.gid));
    const owner = same ? a : !a ? rights : null;
    let holds = false;
    if (owner && owner.uid != null) {
      await s.fsetstat(this.handle, { uid: owner.uid, gid: owner.gid }).catch((e) => { if (s.closed) throw e; });
      const now = await s.fstat(this.handle);
      holds = now.uid === owner.uid && now.gid === owner.gid;
    }
    const mode = same && holds ? a.mode & (rights ? rights.mode : 0o777) & 0o777 : 0o600;
    this.tight = !(same && holds);
    return mode;
  }

  /** Is this the text the person had open? → its attributes | null */
  async _same(path) {
    try { const r = await text.stampAt(this.sftp, path); return r.stamp === this.stamp ? r.attrs : null; } catch (e) { if (this.sftp.closed || e.code === 'denied') throw e; return null; }
  }

  async _checkOld(path) { if (this.stamp !== null && !(await this._same(path))) throw new SftpError('stale'); }

  /**
   * Given up: a part on its way ends, what is being written is waited for, then the file goes — over `sftp`, the
   * connection of now. It could not be removed: the error, and it can be tried again. Being finished: "busy".
   */
  async cancel(sftp = this.sftp) {
    if (this.done) return;
    if (this.busy && !this.stop) throw new SftpError('busy');
    this.cancelled = true;
    if (this.stop) this.stop();
    await this.writing;
    await this._shut();
    try { await sftp.unlink(this.part); } catch (e) { if (e.code !== 'not_found') throw e; this.placed = !!this.old; }
    this.done = true;
    parts.done(this);
  }
}

/** Open a file to download → { size, path, body, close } — body: async generator that closes the file at its end. */
async function download(sftp, path) {
  const real = (await sftp.realpath(paths.absolute(path))).raw; // a link: the log names its target
  const { h, attrs } = await openSame(sftp, real);
  let open = true;
  const shut = async () => { if (open) { open = false; await sftp.closeHandle(h).catch(() => {}); } };
  const body = (async function* () { try { yield* sftp.whole(h); } finally { await shut(); } })();
  // `shut` as well: a generator that never began never reaches its finally
  return { size: attrs.size, path: real, body, close: async () => { await body.return(); await shut(); } };
}

module.exports = { Upload, download, SIZE_MAX };
