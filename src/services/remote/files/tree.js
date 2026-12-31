'use strict';

// The only place of the file area that removes something with everything in it (docs/feature-ssh-files.md).
//
// SFTP knows only paths. Whoever may write in a folder can swap an entry of it for a link between two requests, and the
// next request goes where the link leads. So nothing here follows a path another account can change:
//
//   `path` lies in a folder that is closed: nobody else can write in it (trash.js: the bin, or a private folder).
//   A folder of our own is closed first (0700; as root it is taken over as well), then its entries cannot be swapped either.
//   One of somebody else stays theirs: its folders are first moved out into the closed folder `top` and removed there.
//
// Links are removed, never followed.

const crypto = require('node:crypto');
const paths = require('./paths');
const { SftpError } = require('./sftp');

const TOGETHER = 32;

const newName = () => `.gc-${crypto.randomBytes(12).toString('hex')}.part`;

/**
 * me: the uid of the account; root: it is 0. top: a closed folder on the same file system. probe: nobody knows what is
 * mounted — a folder something is mounted on can not be renamed ("mounted"). still(): throws when the access ended;
 * onGone(): one entry is gone.
 */
async function removeTree(sftp, path, { me, root = false, top, probe = false, still = () => {}, onGone = () => {} }) {
  if (me == null || !top) throw new TypeError('removeTree: whose, and where is it closed?');
  const failed = (e) => { throw probe && !sftp.closed && e.code === 'failure' ? new SftpError('mounted') : e; };
  const unlink = async (p) => { still(); await sftp.unlink(p).catch(failed); onGone(); };

  /** The parent of `p` is closed: `p` is what it is until we remove it. */
  async function gone(p) {
    still();
    const a = await sftp.lstat(p);
    if (a.type !== 'dir') { await unlink(p); return; }
    if (probe) {
      const other = paths.join(top, newName());
      await sftp.rename(p, other).catch(failed);
      await sftp.rename(other, p);
    }
    const ours = root || a.uid === me;
    if (root) await sftp.setstat(p, { uid: 0, gid: 0 });
    if (ours && (root || (a.mode & 0o777) !== 0o700)) await sftp.setstat(p, { mode: 0o700 });
    for (;;) {
      const { entries, more } = await sftp.list(p);
      const isDir = (e) => e.attrs.type === 'dir' || e.attrs.type === null;
      const files = entries.filter((e) => !isDir(e));
      let i = 0;
      let bad = null;
      await Promise.all(Array.from({ length: Math.min(TOGETHER, files.length) }, async () => {
        while (!bad && i < files.length) { const e = files[i++]; try { await unlink(paths.join(p, e.raw)); } catch (x) { bad = bad || x; } }
      }));
      if (bad) throw bad;
      for (const e of entries.filter(isDir)) {
        const q = paths.join(p, e.raw);
        if (ours) { await gone(q); continue; }
        const out = paths.join(top, newName());
        try { await sftp.rename(q, out); } catch (x) {
          if (sftp.closed) throw x;
          // not ours to move: an empty one can still be removed, that follows nothing
          await sftp.rmdir(q).catch(() => failed(x));
          onGone();
          continue;
        }
        await gone(out);
      }
      if (!more) break;
    }
    await sftp.rmdir(p);
    onGone();
  }
  await gone(path);
}

module.exports = { removeTree, newName };
