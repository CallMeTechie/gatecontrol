'use strict';

// Folders of the file area (docs/feature-ssh-files.md): the list a person sees, new folder, rename.

const paths = require('./paths');
const parts = require('./parts');
const mounts = require('./mounts');
const { move, free } = require('./move');
const { removeTree } = require('./tree');
const { SftpError } = require('./sftp');

const LINKS_MAX = 500; // links whose target is looked at

/** An entry as sftp.list() gives it → the one of a list */
function entryOf(e) {
  const a = e.attrs;
  const x = { id: paths.idOf(e.raw), name: e.name, utf8: e.utf8, type: a.type || 'other', size: a.size, mtime: a.mtime, mode: a.mode == null ? null : a.mode & 0o7777, uid: a.uid, gid: a.gid };
  if (x.type === 'file' && e.links > 1) x.links = e.links;
  if (x.type === 'link') x.link = { target: null, type: null };
  return x;
}

/** Where the link `x` at `p` leads: only looked at, never followed further. */
async function seeLink(sftp, p, x) {
  const [t, a] = await Promise.all([sftp.readlink(p), sftp.stat(p)].map((q) => q.catch(() => null)));
  x.link = { target: t ? t.name : null, type: a ? a.type : null };
}

/**
 * → { path, entries: [{ id, name, utf8, type, size, mtime, mode, uid, gid, link?, links? }], more, space }
 * path: the real one. links: a file with so many names (hard links), only when more than one. link: { target, type | null } (null: the target is gone or not to be seen). Uploads of
 * GateControl under way are left out; the ones nobody finished within a day are removed.
 */
async function read(sftp, dir, { now = Date.now(), root = false } = {}) {
  const path = (await sftp.realpath(paths.absolute(dir))).raw;
  const { entries, more } = await sftp.list(path);
  const out = [];
  const links = [];
  for (const e of entries) {
    if (parts.isPart(e)) {
      // as root a folder lies only in the closed bin (trash.js sweep): what looks like one here may be somebody's trap
      if (parts.stale(e, now) && !(root && e.attrs.type === 'dir')) removeTree(sftp, paths.join(path, e.raw)).catch(() => {});
      continue;
    }
    const x = entryOf(e);
    if (x.type === 'link' && links.length < LINKS_MAX) links.push([x, e.raw]);
    out.push(x);
  }
  await Promise.all(links.map(([x, raw]) => seeLink(sftp, paths.join(path, raw), x)));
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

/** Another name in the same folder → the new path. `system`, `also`: as in trash.js. */
async function rename(sftp, path, name, { system = false, also = [] } = {}) {
  const from = await paths.real(sftp, path);
  const danger = mounts.danger(await mounts.read(sftp), from, also);
  if (danger === 'root' || (danger && !system)) throw new SftpError('system');
  await sftp.lstat(from);
  const to = paths.join(paths.split(from).dir, name);
  if (to.equals(from)) return from;
  await move(sftp, from, to);
  return to;
}

module.exports = { read, create, rename, entryOf, seeLink };
