'use strict';

// Uploads and downloads of the file area (docs/feature-ssh-files.md). Nothing is kept in GateControl: the bytes of a
// request go straight to the device and back.
//
// An upload arrives in parts, in order, each at the offset the one before reached. It is written to a file of its own
// next to the target (.gc-<id>.part, 0600) and gets its name only when every byte is there. A part that broke off is
// sent again from its start; after a new connection attach() goes on where the last whole part ended.
//
// As root the part lies in the closed bin: next to the target, somebody else could put a link in its place while the
// connection is new, and root would write into the file it points to. Is there no bin, it lies next to the target, is
// only written through the handle it was made with, and can not go on after a break.

const crypto = require('node:crypto');
const paths = require('./paths');
const parts = require('./parts');
const { Staged } = require('./staged');
const text = require('./text');
const { SftpError } = require('./sftp');

const SIZE_MAX = 10 * 1024 * 1024 * 1024;
const RESERVE = 16 * 1024 * 1024; // stays free on the device

const offsetError = (at) => Object.assign(new SftpError('offset'), { at });
const orNull = (e) => { if (e.code === 'not_found') return null; throw e; };

class Upload extends Staged {
  /**
   * → Upload. `replace`: an existing file goes into the bin (`trash`) when the new one is complete. `owner`: { uid, gid }
   * for a new file („Als Administrator“). `stamp` (with replace): only the very contents the person had open are replaced
   * ("stale"), and the owner stays or nothing is saved ("keeps_owner"). Errors: exists | is_folder | too_large | no_space | those of the client.
   */
  static async start(sftp, { dir, name, size, replace = false, owner = null, trash = null, stamp = null }) {
    if (!Number.isSafeInteger(size) || size < 0 || (replace && !trash)) throw new SftpError('invalid');
    if (size > (stamp === null ? SIZE_MAX : text.TEXT_MAX)) throw new SftpError('too_large');
    const folder = (await sftp.realpath(paths.absolute(dir))).raw;
    const u = new Upload();
    u.target = paths.join(folder, name);
    Object.assign(u, { sftp, trash, replace, size, owner, stamp, was: null, at: 0, writing: null });
    const old = await sftp.lstat(u.target).catch(orNull);
    if (old && old.type === 'dir') throw new SftpError('is_folder');
    if (old && (!replace || old.type !== 'file')) throw new SftpError('exists');
    // not only when all of it has arrived
    if (old) await trash.ready(u.target);
    const v = await sftp.space(folder);
    if (v && v.free - RESERVE < size) throw new SftpError('no_space');
    u.id = crypto.randomBytes(12).toString('hex');
    const closed = trash && trash.root ? await trash.workplace(folder) : null;
    u.stuck = !!(trash && trash.root && !closed);
    u.part = paths.join(closed || folder, `.gc-${u.id}.part`);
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
      if ((await s.fstat(this.handle)).size !== this.size) throw new SftpError('size'); // what the device really has
      const old = await s.lstat(this.target).catch(orNull);
      if (old && (!this.replace || old.type !== 'file')) throw new SftpError('exists');
      if (this.stamp !== null && (!old || !(await this._same(this.target)))) throw new SftpError('stale'); // before anything is moved
      // what the next saving compares with; read while it is still the account's own
      if (this.stamp !== null) this.saved = await text.stampAt(s, this.part);
      // remembered: after a break the old one may be in the bin already
      if (old) this.was = { uid: old.uid, gid: old.gid, mode: old.mode & 0o777 }; // setuid and setgid are not for a new content
      const owner = this.was ? { uid: this.was.uid, gid: this.was.gid } : this.owner;
      // the owner first. An account that may not give files away keeps them its own
      if (owner) await s.fsetstat(this.handle, owner).catch((e) => { if (s.closed || this.owner) throw e; });
      if (this.stamp !== null) {
        const now = await s.fstat(this.handle);
        if (now.uid !== this.was.uid || now.gid !== this.was.gid) throw new SftpError('keeps_owner');
      }
      await s.fsetstat(this.handle, { mode: this.was ? this.was.mode : 0o644 });
      // the person agreed to replace this file, wherever it lies
      await this._place(old, still, { system: true });
      await this._shut();
      return this.target;
    } finally { this.busy = false; }
  }

  /** Is this the text the person had open? */
  async _same(path) {
    try { return (await text.stampAt(this.sftp, path)) === this.stamp; } catch (e) { if (this.sftp.closed || e.code === 'denied') throw e; return false; }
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
  // the type before opening: a pipe would hang, opening a device can do anything
  if ((await sftp.lstat(real)).type !== 'file') throw new SftpError('not_file');
  const h = await sftp.openFile(real, 'read');
  let open = true;
  const shut = async () => { if (open) { open = false; await sftp.closeHandle(h).catch(() => {}); } };
  try {
    const a = await sftp.fstat(h);
    if (a.type !== 'file') throw new SftpError('not_file');
    const body = (async function* () { try { yield* sftp.whole(h); } finally { await shut(); } })();
    // `shut` as well: a generator that never began never reaches its finally
    return { size: a.size, path: real, body, close: async () => { await body.return(); await shut(); } };
  } catch (e) { await shut(); throw e; }
}

module.exports = { Upload, download, SIZE_MAX };
