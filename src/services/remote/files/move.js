'use strict';

// Renaming in the file area (docs/feature-ssh-files.md „Fallen anderer Konten“). SFTP knows only paths: whoever may change
// a folder can put a link in its place between two requests, and the rename happens where the link leads.

const paths = require('./paths');
const { SftpError } = require('./sftp');

const parent = (p) => paths.split(p).dir;

/** The folders are still the real ones they were, no link took their place: else "moved". */
async function here(sftp, dirs) {
  const at = await Promise.all(dirs.map((d) => sftp.realpath(d)));
  if (at.some((r, i) => !r.raw.equals(dirs[i]))) throw new SftpError('moved');
}

/**
 * `change()` is one request in folders others may change. It is sent between two looks at where the folders are, without
 * waiting in between → for each folder the places it can have been at that moment: one, or two when it was exchanged just
 * then, or none (nobody can tell). change() fails: its error.
 */
async function watched(sftp, dirs, change) {
  const look = () => dirs.map((d) => sftp.realpath(d).then((r) => r.raw, (e) => { if (sftp.closed) throw e; return null; }));
  const before = look();
  const done = change();
  const after = look();
  for (const p of [...before, done, ...after]) p.catch(() => {}); // awaited one after the other
  await done;
  const [b, a] = [await Promise.all(before), await Promise.all(after)];
  return dirs.map((_, k) => [b[k], a[k]].filter((p, n) => p && !(n && b[k] && b[k].equals(p))));
}

/** Is `b` what `a` was? It may have grown meanwhile (a log). */
const still = (a, b) => !!b && ['type', 'uid', 'gid', 'mode'].every((k) => a[k] === b[k]) && !(b.size < a.size) && !(b.mtime < a.mtime);

/**
 * Rename without ever replacing: the place is looked at first ("exists") and the result afterwards. OpenSSH refuses a
 * name that is taken, but on FAT/exFAT (no hard links) and with other servers a rename may replace.
 *
 * from, to: real paths. "moved": a folder was exchanged, then nothing happened — or, when it was in the very moment of the
 * rename, it was taken back ("changed": the folder is the same, but another file came). That is only done where nobody else can change anything (closed(dir) → boolean): elsewhere
 * the way back could be led astray as well. Then it stays where it is now, and err.stays says so.
 *
 * One of the two folders should be closed: when both are the same open one, nobody can tell afterwards which it was
 * (folder.js rename goes over the bin then).
 */
async function move(sftp, from, to, { closed = async () => false } = {}) {
  const dirs = [parent(from), parent(to)];
  // the last look before: as late as possible
  const [was] = await Promise.all([sftp.lstat(from), free(sftp, to), here(sftp, dirs)]);
  const one = dirs[0].equals(dirs[1]); // looked at once: both are where that one was
  const [sources, targets = sources] = await watched(sftp, one ? [dirs[0]] : dirs, () => sftp.rename(from, to));
  const name = (p) => paths.split(p).name;
  const look = (dir, p) => sftp.lstat(paths.join(dir, name(p))).catch((e) => { if (e.code === 'not_found') return null; throw e; });
  // where did it go? In doubt it is looked for
  let there = targets.length === 1 ? targets[0] : null;
  for (const d of targets) if (!there && !d.equals(dirs[1]) && still(was, await look(d, to))) there = d;
  const got = there && await look(there, to);
  // not found where the link leads: it went to the right folder just before that was exchanged
  if (!there && targets.length && sources.length === 1 && sources[0].equals(dirs[0])) return;
  const right = still(was, got);
  // and where was it? What came tells whether it was the one that was meant
  const source = sources.length === 1 ? sources[0] : sources.find((d) => d.equals(dirs[0]) === right) || null;
  const same = source && there && source.equals(dirs[0]) && there.equals(dirs[1]);
  if (same && right) return;
  // the device said yes and it is not there: it did nothing, or the folder was another one for that very moment
  if (same && !got) throw Object.assign(new SftpError('not_found'), { stays: true });
  const err = Object.assign(new SftpError(same ? 'changed' : 'moved'), { stays: true });
  if (source && there && got && await closed(source) && await closed(there)) {
    try { await free(sftp, paths.join(source, name(from))); await sftp.rename(paths.join(there, name(to)), paths.join(source, name(from))); err.stays = false; } catch (e) { if (sftp.closed) throw e; }
  }
  throw err;
}

/** A new folder at `p`, its folder is the real one. Exchanged in that moment: "moved", and it is gone again where nobody else can change anything. */
async function make(sftp, p, mode, { closed = async () => false } = {}) {
  const dirs = [parent(p)];
  await Promise.all([free(sftp, p), here(sftp, dirs)]);
  const [places] = await watched(sftp, dirs, () => sftp.mkdir(p, mode));
  if (places.length === 1 && places[0].equals(dirs[0])) {
    await sftp.lstat(p).catch((e) => { throw Object.assign(e, { stays: true }); });
    return;
  }
  // only when it is certain that it landed there: else an empty one that was there before would go
  const gone = places.length === 1 && await closed(places[0]) && await sftp.rmdir(paths.join(places[0], paths.split(p).name)).then(() => true, () => false);
  throw Object.assign(new SftpError('moved'), { stays: !gone });
}

async function free(sftp, p) {
  try { await sftp.lstat(p); } catch (e) { if (e.code === 'not_found') return; throw e; }
  throw new SftpError('exists');
}

module.exports = { move, make, free, here };
