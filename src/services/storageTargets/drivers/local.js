'use strict';

// Storage target "Ordner auf dem Server" (kind 'local'): a folder of this
// server — another disk or a mounted volume. Keys are relative paths below
// it; a key that would leave the folder is refused. `files`: readable files
// (media areas in the form 'files') can live here; `list` finds what changed;
// `copy` (since 1.215.0, gc.media.copy) copies on the folder itself.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { StorageError } = require('../errors');

function create(cfg) {
  const root = cfg.path;
  const full = (key) => {
    const p = path.join(root, ...String(key).split('/'));
    if (!p.startsWith(root + path.sep)) throw new StorageError('failed', 'invalid key');
    return p;
  };

  async function put(key, source) {
    const dest = full(key);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    const tmp = path.join(path.dirname(dest), `.gc-upload-${crypto.randomBytes(6).toString('hex')}`);
    try {
      await pipeline(source.open(0, source.length - 1), fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
      const st = await fs.promises.stat(tmp);
      if (st.size !== source.length) throw new StorageError('length_mismatch', 'the written file has the wrong size');
      await fs.promises.rename(tmp, dest);
    } catch (e) {
      await fs.promises.rm(tmp, { force: true });
      throw StorageError.from(e);
    }
  }

  async function get(key, range) {
    const f = full(key);
    try { await fs.promises.access(f); } catch { throw new StorageError('not_found', 'no such object'); }
    return fs.createReadStream(f, range ? { start: range.start, end: range.end } : {});
  }

  /** Which folder it is now: another disk may be mounted there at any time. */
  async function where() { try { const st = await fs.promises.stat(root); return `${st.dev}:${st.ino}`; } catch { return null; } }

  async function head(key) {
    try {
      const st = await fs.promises.stat(full(key));
      return st.isFile() ? { size: st.size, mtime: st.mtimeMs } : null;
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
      throw StorageError.from(e); // not „it is not there“
    }
  }

  async function remove(key) {
    try { await fs.promises.unlink(full(key)); return true; } catch (e) {
      if (e.code === 'ENOENT') return false;
      throw StorageError.from(e);
    }
  }

  /** Rename; never over an existing object (`exists`). */
  async function move(from, to) {
    const dest = full(to);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    // (not link + unlink: FAT/exFAT disks have no hard links)
    if (await fs.promises.lstat(dest).then(() => true, () => false)) throw new StorageError('exists', 'the destination exists');
    try { await fs.promises.rename(full(from), dest); } catch (e) { throw StorageError.from(e); }
  }

  /**
   * Copy an object on the folder (a reflink where the file system can, else a
   * copy through a temporary file); never over an existing object (`exists`).
   */
  async function copy(from, to) {
    const src = full(from);
    const dest = full(to);
    const taken = () => fs.promises.lstat(dest).then(() => true, () => false);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    if (await taken()) throw new StorageError('exists', 'the destination exists');
    const tmp = path.join(path.dirname(dest), `.gc-upload-${crypto.randomBytes(6).toString('hex')}`);
    try {
      await fs.promises.copyFile(src, tmp, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
      if (await taken()) throw new StorageError('exists', 'the destination exists');
      await fs.promises.rename(tmp, dest);
    } catch (e) {
      await fs.promises.rm(tmp, { force: true });
      throw StorageError.from(e);
    }
  }

  /** The folder `from` under another name; never over something that is there (`exists`). */
  const moveFolder = move;

  /**
   * Every file below `prefix` (recursive) → [{ key, size, mtime }]; [] with `none` when the folder is missing. What cannot be read is an
   * error, never left out: what a list does not name counts as not there.
   * max, within (ms): then it stops and `more` of the list says so — only to show how many there are (plugins/mediaFound.js), never to compare.
   */
  async function list(prefix, { max = Infinity, within = Infinity } = {}) {
    const out = [];
    const end = Date.now() + within;
    const enough = () => { if (out.length >= max || Date.now() > end) out.more = true; return out.more; };
    const base = String(prefix || '').replace(/^\/+|\/+$/g, '');
    const walk = async (dir, rel) => {
      let entries;
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') {
          if (rel === base) { await prepare(); out.none = true; } // the target's own folder is there
          return;
        }
        throw StorageError.from(e);
      }
      for (const e of entries) {
        if (enough()) return;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(path.join(dir, e.name), r);
        else if (e.isFile() && !e.name.startsWith('.gc-upload-')) {
          try { const st = await fs.promises.stat(path.join(dir, e.name)); out.push({ key: r, size: st.size, mtime: Math.floor(st.mtimeMs) }); } catch (err) {
            if (err.code !== 'ENOENT') throw StorageError.from(err); // there, but it cannot be looked at: no list without it
          }
        }
      }
    };
    await walk(base ? full(base) : root, base);
    return out;
  }

  async function space() {
    try {
      const s = await fs.promises.statfs(root);
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    } catch { return { free: null, total: null }; }
  }

  async function prepare() {
    let st;
    try { st = await fs.promises.stat(root); } catch { throw new StorageError('not_found', 'the folder does not exist'); }
    if (!st.isDirectory()) throw new StorageError('not_found', 'not a folder');
  }

  return { kind: 'local', ranges: true, files: true, where, put, get, head, remove, move, moveFolder, copy, list, space, prepare };
}

module.exports = { create };
