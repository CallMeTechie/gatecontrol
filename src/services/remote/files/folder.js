'use strict';

// Folders of the file area (docs/feature-ssh-files.md): the list a person sees, new folder, rename.

const paths = require('./paths');
const { PART_RE, PART_AGE_MS } = require('./transfer');
const { SftpError } = require('./sftp');

const LINKS_MAX = 500; // links whose target is looked at

/**
 * → { path, entries: [{ id, name, utf8, type, size, mtime, mode, uid, gid, link? }], more, space }
 * path: the real one. link: { target, type | null } (null: the target is gone or not to be seen). Uploads of
 * GateControl under way are left out; the ones nobody finished within a day are removed.
 */
async function read(sftp, dir, { now = Date.now() } = {}) {
  const path = (await sftp.realpath(paths.absolute(dir))).raw;
  const { entries, more } = await sftp.list(path);
  const out = [];
  const links = [];
  for (const e of entries) {
    if (e.utf8 && PART_RE.test(e.name)) {
      if (e.attrs.type === 'file' && e.attrs.mtime != null && now - e.attrs.mtime * 1000 > PART_AGE_MS) sftp.unlink(paths.join(path, e.raw)).catch(() => {});
      continue;
    }
    const a = e.attrs;
    const x = { id: paths.idOf(e.raw), name: e.name, utf8: e.utf8, type: a.type || 'other', size: a.size, mtime: a.mtime, mode: a.mode == null ? null : a.mode & 0o7777, uid: a.uid, gid: a.gid };
    if (x.type === 'link') { x.link = { target: null, type: null }; if (links.length < LINKS_MAX) links.push([x, e.raw]); }
    out.push(x);
  }
  await Promise.all(links.map(async ([x, raw]) => {
    const p = paths.join(path, raw);
    const [t, a] = await Promise.all([sftp.readlink(p), sftp.stat(p)].map((q) => q.catch(() => null)));
    x.link = { target: t ? t.name : null, type: a ? a.type : null };
  }));
  const space = await sftp.space(path).catch(() => null);
  if (sftp.closed) throw sftp.closed;
  return { path, entries: out, more, space };
}

/** A new folder → its path; the name is taken: "exists". `owner` ({ uid, gid }, as root) needs the bin of root. */
async function create(sftp, dir, name, { owner = null, trash = null } = {}) {
  const p = paths.join((await sftp.realpath(paths.absolute(dir))).raw, name);
  await free(sftp, p);
  if (owner) await trash.folderFor(p, owner, 0o755); else await sftp.mkdir(p, 0o755);
  return p;
}

/** Another name in the same folder → the new path. */
async function rename(sftp, path, name) {
  const from = await paths.real(sftp, path);
  if (paths.danger(from)) throw new SftpError('system');
  await sftp.lstat(from);
  const to = paths.join(paths.split(from).dir, name);
  if (to.equals(from)) return from;
  await free(sftp, to);
  await sftp.rename(from, to);
  return to;
}

async function free(sftp, p) {
  try { await sftp.lstat(p); } catch (e) { if (e.code === 'not_found') return; throw e; }
  throw new SftpError('exists');
}

module.exports = { read, create, rename };
