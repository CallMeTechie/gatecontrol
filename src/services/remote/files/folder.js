'use strict';

// Folders of the file area (docs/feature-ssh-files.md): the list a person sees, new folder, rename.

const paths = require('./paths');
const parts = require('./parts');
const mounts = require('./mounts');
const { move, make, here } = require('./move');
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
 * path: the real one. links: a file with so many names (hard links), only when more than one. link: { target, type | null }
 * (null: the target is gone or not to be seen). Uploads of GateControl under way are left out. `write`: files nobody
 * finished within a day are removed. Looking removes nothing else: an unfinished folder that was left behind is shown, the
 * person can delete it.
 */
async function read(sftp, dir, { now = Date.now(), write = false } = {}) {
  const path = (await sftp.realpath(paths.absolute(dir))).raw;
  const { entries, more } = await sftp.list(path);
  const out = [];
  const links = [];
  for (const e of entries) {
    if (parts.isPart(e)) {
      // one name goes, whatever it is by now (never what a link leads to, never what is in a folder)
      if (write && e.attrs.type === 'file' && parts.stale(e, now)) sftp.unlink(paths.join(path, e.raw)).catch(() => {});
      if (e.attrs.type !== 'dir' || parts.known(e)) continue;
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

/** A new folder in the real folder `dir` → its path; the name is taken: "exists", `dir` is another one by now: "moved". `owner` ({ uid, gid }, as root) needs the bin of root. */
async function create(sftp, dir, name, { owner = null, trash = null, onRoot = () => {} } = {}) {
  const at = paths.absolute(dir);
  const p = paths.join(at, name);
  await here(sftp, [at]);
  if (owner) { if (await trash.folderFor(p, owner, 0o755)) onRoot(); } else await make(sftp, p, 0o755, trash ? trash.guard() : {});
  return p;
}

/** Another name in the same folder → the new path. `system`, `also`: as in trash.js. */
async function rename(sftp, path, name, { system = false, also = [], trash = null } = {}) {
  const from = await paths.real(sftp, path);
  if (!from.equals(paths.absolute(path))) throw new SftpError('moved');
  const danger = mounts.danger(await mounts.read(sftp), from, also);
  if (danger === 'root' || (danger && !system)) throw new SftpError('system');
  await sftp.lstat(from);
  const to = paths.join(paths.split(from).dir, name);
  if (to.equals(from)) return from;
  if (trash && await trash.shared(paths.split(from).dir)) {
    // no bin there: an account does it at once, root does not
    try { await trash.rename(from, to, { system }); return to; } catch (e) { if (e.code !== 'no_trash' || trash.root) throw e; }
  }
  await move(sftp, from, to, trash ? trash.guard() : {});
  return to;
}

module.exports = { read, create, rename, entryOf, seeLink };
