'use strict';

// Opening a file that is really the one at its path (docs/feature-ssh-files.md „Fallen anderer Konten“). Between two requests
// somebody who may write in the folder can put a link to another file in its place, and take it away again. What is open is
// compared with what lies at the path: another file has another time or size. A file that only grows meanwhile is the same.

const { SftpError } = require('./sftp');

const between = (a, x, b) => x == null || a == null || b == null || (Math.min(a, b) <= x && x <= Math.max(a, b));

/**
 * kind: 'dir' opens a folder, only to look at it and to change its rights. path: the real one. listed: what a list said about it ({ uid, gid, mode }), when there is one → { h, attrs }. Errors:
 * "not_file"; "changed": it is another one than was listed, or somebody exchanged it just now.
 */
async function openSame(sftp, path, listed = null, kind = 'file') {
  // the type before opening: a pipe would hang, opening a device can do anything
  if ((await sftp.lstat(path)).type !== kind) throw new SftpError('not_file');
  const h = await sftp.openFile(path, 'read');
  try {
    // in one go: the server answers them in this order
    const gone = (e) => { if (sftp.closed || e.code !== 'not_found') throw e; return null; };
    const [a, real, there, b] = await Promise.all([sftp.fstat(h), sftp.realpath(path).catch(gone), sftp.lstat(path).catch(gone), sftp.fstat(h)]);
    if (a.type !== kind) throw new SftpError('not_file');
    const is = real && real.raw.equals(Buffer.from(path)) && there && there.type === kind
      && ['uid', 'gid', 'mode'].every((k) => there[k] === a[k] && (!listed || listed[k] == null || listed[k] === a[k]))
      && between(a.size, there.size, b.size) && between(a.mtime, there.mtime, b.mtime);
    if (!is) throw new SftpError('changed');
    return { h, attrs: b };
  } catch (e) { await sftp.closeHandle(h).catch(() => {}); throw e; }
}

module.exports = { openSame };
