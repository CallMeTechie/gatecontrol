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

const all = (keys) => (a, b) => !!a && !!b && keys.every((k) => a[k] === b[k]);
const alike = all(['type', 'uid', 'gid', 'mode']);
const exact = all(['type', 'uid', 'gid', 'mode', 'size', 'mtime']);
/** Is `b` what `a` was, or did it only grow meanwhile (a log)? Only where nobody else can put something in its place. */
const grown = (a, b) => alike(a, b) && !(b.size < a.size) && !(b.mtime < a.mtime);

/**
 * Is what lies at `p` the very file that is open as `h`? Told for certain, whatever the two look like: the time of the last
 * reading is changed through the handle and looked for at the path, then it is put back. → boolean; false as well when the
 * device does not let us.
 */
async function isOpen(sftp, h, p) {
  try {
    const { atime, mtime } = await sftp.fstat(h);
    let mark;
    do mark = 1 + Math.floor(Math.random() * 1e9); while (mark === atime);
    await sftp.fsetstat(h, { atime: mark, mtime });
    try { const [x, y] = await Promise.all([sftp.lstat(p), sftp.fstat(h)]); return x.atime === mark && y.atime === mark; } finally { await sftp.fsetstat(h, { atime, mtime }); }
  } catch (e) { if (sftp.closed) throw e; return false; }
}

/**
 * Rename without ever replacing: the place is looked at first ("exists") and the result afterwards. OpenSSH refuses a
 * name that is taken, but on FAT/exFAT (no hard links) and with other servers a rename may replace.
 *
 * from, to: real paths. → true: what was there is where it should be. false: so it seems, but the folder was exchanged
 * just then; nothing may be destroyed because of it. Errors: "moved": a folder was exchanged, "changed": another file came.
 * Then nothing happened, or it was taken back; else err.stays says that it is where it went.
 *
 * closed(dir): can nobody else change anything there; mine(attrs): does it belong to us (trash.js guard). Where others can,
 * the file is held open from before: only the very file that was open is the right one, whatever a stranger has made to
 * look like it. Something is taken back only from or to a closed folder, and only with proof (isOpen, touched).
 */
async function move(sftp, from, to, { closed = async () => false, mine = async () => false } = {}) {
  const dirs = [parent(from), parent(to)];
  const name = (p) => paths.split(p).name;
  const look = (dir, p) => sftp.lstat(paths.join(dir, name(p))).catch((e) => { if (sftp.closed) throw e; return null; });
  const [safe, safeTo, first] = await Promise.all([closed(dirs[0]), closed(dirs[1]), sftp.lstat(from)]);
  // one that cannot be opened has to be the same to the byte and the second
  const h = (safe && safeTo) || !['file', 'dir'].includes(first.type) ? null : await sftp.openFile(from, 'read').catch((e) => { if (sftp.closed) throw e; return null; });
  try {
    // the last look before: as late as possible
    const [was, held] = await Promise.all([sftp.lstat(from), h && sftp.fstat(h), free(sftp, to), here(sftp, dirs)]);
    if (h && !grown(was, held)) throw new SftpError('changed');
    /** Is what lies there the file that was meant? */
    const right = async (dir) => {
      for (let n = 0; ; n++) {
        const [got, now] = await Promise.all([look(dir, to), h && !safe ? sftp.fstat(h) : was]);
        if (safe ? grown(was, got) : exact(now, got)) return { got, ok: true };
        if (!h || safe || n === 2 || !alike(now, got)) return { got, ok: false }; // being written just now: looked at again
      }
    };
    const one = dirs[0].equals(dirs[1]); // looked at once: both are where that one was
    let stamps;
    const [sources, targets = sources] = await watched(sftp, one ? [dirs[0]] : dirs, () => {
      const p = sftp.rename(from, to);
      stamps = dirs.map((d) => sftp.lstat(d).catch(() => null)); // when it happened, by the clock of the device
      return p;
    });
    const sure = [sources, targets].map((l, i) => l.length === 1 && l[0].equals(dirs[i]));
    const other = [sources, targets].map((l, i) => l.find((d) => !d.equals(dirs[i])) || null);
    const back = async (a, b) => { try { await free(sftp, b); await sftp.rename(a, b); return true; } catch (e) { if (sftp.closed) throw e; return false; } };
    // was the folder at the other end of the link changed in that very moment? Nobody but us can do that where it is closed
    const touched = async (d, i) => {
      const [t, x] = [await stamps[i], await sftp.lstat(d).catch(() => null)];
      return !!t && !!x && x.mtime >= t.mtime - 1 && await closed(dirs[i]) && await closed(d);
    };
    if (sure[0] && sure[1]) {
      const { got, ok } = await right(dirs[1]);
      if (ok) return true;
      // the device said yes and it is not there: it did nothing, or the folder was another one for that moment
      if (!got) throw Object.assign(new SftpError('not_found'), { stays: true });
      const gone = safe && await closed(dirs[1]) && await back(to, from);
      throw Object.assign(new SftpError('changed'), { stays: !gone });
    }
    let gone = false;
    if (sure[1]) {
      // where did it come from?
      const got = await look(dirs[1], to);
      const it = !!h && !!got && await isOpen(sftp, h, to);
      if (it && sources.some((d) => d.equals(dirs[0]))) return false;
      const x = other[0];
      // from behind the link: ours, for nobody else to write, never something a stranger would like to have there
      if (x && got && h && !it && await mine(got) && (got.type === 'link' || !(got.mode & 0o022)) && await touched(x, 1)) gone = await back(to, paths.join(x, name(from)));
    } else if (sure[0]) {
      // where did it go?
      const x = other[1];
      const there = x && paths.join(x, name(to));
      const it = !!x && !!h && await isOpen(sftp, h, there);
      if (!it && h && targets.some((d) => d.equals(dirs[1]))) return false;
      if (it && await closed(x) && safe) gone = await back(there, from);
    }
    throw Object.assign(new SftpError('moved'), { stays: !gone });
  } finally { if (h) await sftp.closeHandle(h).catch(() => {}); }
}

/** A new folder at `p`, its folder is the real one. Exchanged in that moment: "moved"; err.stays: it may be there. */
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
