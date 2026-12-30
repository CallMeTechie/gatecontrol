'use strict';

// Uploads and downloads of the file area (docs/feature-ssh-files.md). Nothing is kept in GateControl: the bytes of a
// request go straight to the device and back.
//
// An upload arrives in parts, in order, each at the offset the one before reached. It is written to a file of its own
// next to the target (.gc-<id>.part, 0600) and gets its name only when every byte is there. A part that broke off is
// sent again from its start; after a new connection attach() goes on where the last whole part ended.

const crypto = require('node:crypto');
const paths = require('./paths');
const { SftpError } = require('./sftp');

const SIZE_MAX = 10 * 1024 * 1024 * 1024;
const RESERVE = 16 * 1024 * 1024; // stays free on the device
const PART_RE = /^\.gc-[0-9a-f]{24}\.part$/;
const PART_AGE_MS = 24 * 60 * 60 * 1000;

const offsetError = (at) => Object.assign(new SftpError('offset'), { at });
const orNull = (e) => { if (e.code === 'not_found') return null; throw e; };

class Upload {
  /**
   * → Upload. `replace`: an existing file goes into the bin (`trash`) when the new one is complete. `owner`: { uid, gid }
   * for a new file („Als Administrator“). Errors: exists | is_folder | too_large | no_space | those of the client.
   */
  static async start(sftp, { dir, name, size, replace = false, owner = null, trash = null }) {
    if (!Number.isSafeInteger(size) || size < 0 || (replace && !trash)) throw new SftpError('invalid');
    if (size > SIZE_MAX) throw new SftpError('too_large');
    const folder = (await sftp.realpath(paths.absolute(dir))).raw;
    const u = new Upload();
    u.target = paths.join(folder, name);
    Object.assign(u, { sftp, trash, replace, size, owner, at: 0, busy: false, done: false });
    const old = await sftp.lstat(u.target).catch(orNull);
    if (old && old.type === 'dir') throw new SftpError('is_folder');
    if (old && (!replace || old.type !== 'file')) throw new SftpError('exists');
    const v = await sftp.space(folder);
    if (v && v.free - RESERVE < size) throw new SftpError('no_space');
    u.id = crypto.randomBytes(12).toString('hex');
    u.part = paths.join(folder, `.gc-${u.id}.part`);
    u.handle = await sftp.openFile(u.part, 'create', 0o600);
    return u;
  }

  /** Go on with a new connection. */
  async attach(sftp, trash = null) {
    if (this.busy || this.done) throw new SftpError('busy');
    if ((await sftp.lstat(this.part)).type !== 'file') throw new SftpError('not_found');
    const h = await sftp.openFile(this.part, 'write');
    if ((await sftp.fstat(h)).size < this.at) { await sftp.closeHandle(h); throw new SftpError('not_found'); }
    this.handle = h;
    this.sftp = sftp;
    this.trash = trash;
  }

  /** One part: `at` must be where the upload stands ("offset", err.at tells) → the new position. */
  async append(at, source, { onProgress } = {}) {
    if (this.busy || this.done) throw new SftpError('busy');
    if (at !== this.at) throw offsetError(this.at);
    this.busy = true;
    try {
      let left = this.size - at;
      const checked = (async function* () { for await (const d of source) { left -= d.length; if (left < 0) throw new SftpError('too_large'); yield d; } })();
      try { this.at = await this.sftp.writeAll(this.handle, checked, { offset: at, onProgress }); } catch (e) {
        // our own refusal, not an error of the source; `at` stays where the last whole part ended
        throw e.cause instanceof SftpError ? e.cause : e;
      }
      return this.at;
    } finally { this.busy = false; }
  }

  /** Every byte is there: owner and mode, then the name → the path. The name was taken meanwhile: "exists". */
  async finish() {
    if (this.busy || this.done) throw new SftpError('busy');
    if (this.at !== this.size) throw offsetError(this.at);
    this.busy = true;
    const s = this.sftp;
    try {
      if ((await s.fstat(this.handle)).size !== this.size) throw new SftpError('size'); // what the device really has
      const old = await s.lstat(this.target).catch(orNull);
      if (old && (!this.replace || old.type !== 'file')) throw new SftpError('exists');
      // the owner first: changing it takes setuid away. An account that may not give files away keeps them its own
      const owner = old ? { uid: old.uid, gid: old.gid } : this.owner;
      let given = false;
      if (owner) given = await s.fsetstat(this.handle, owner).then(() => true, (e) => { if (s.closed || this.owner) throw e; return false; });
      await s.fsetstat(this.handle, { mode: old ? old.mode & (given ? 0o7777 : 0o777) : 0o644 });
      const put = old ? await this.trash.put(this.target) : null;
      try { await s.rename(this.part, this.target); } catch (e) {
        if (s.closed) throw e;
        if (put) await this.trash.restore(put.bin, put.id).catch(() => {});
        throw new SftpError(await s.lstat(this.target).then(() => true, () => false) ? 'exists' : e.code);
      }
      this.done = true;
      await s.closeHandle(this.handle).catch(() => {});
      return this.target;
    } finally { this.busy = false; }
  }

  /** Given up: the part goes. */
  async cancel() {
    if (this.done) return;
    this.done = true;
    await this.sftp.closeHandle(this.handle).catch(() => {});
    await this.sftp.unlink(this.part).catch(() => {});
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

module.exports = { Upload, download, SIZE_MAX, PART_RE, PART_AGE_MS };
