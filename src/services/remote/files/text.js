'use strict';

// Text files of the file area (docs/feature-ssh-files.md): read whole and small, to be shown and edited in the page. The
// page keeps line ends and encoding (remote-files-kit.js) and sends the bytes as an upload that replaces the file.
//
// stamp: a hash of the contents. Saving compares it: time and size do not tell when somebody else (an editor, Claude Code)
// wrote meanwhile.

const crypto = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const paths = require('./paths');
const { SftpError } = require('./sftp');

const TEXT_MAX = 1024 * 1024;

const stampOf = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const isStamp = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

/** An ordinary file of at most `max` bytes ("too_large") → { bytes, attrs } */
async function contentsOf(sftp, path, max = TEXT_MAX) {
  // the type before opening: a pipe would hang
  if ((await sftp.lstat(path)).type !== 'file') throw new SftpError('not_file');
  const h = await sftp.openFile(path, 'read');
  try {
    const attrs = await sftp.fstat(h);
    if (attrs.type !== 'file') throw new SftpError('not_file');
    if (attrs.size > max) throw new SftpError('too_large');
    const parts = [];
    let n = 0;
    for await (const d of sftp.contents(h)) { n += d.length; if (n > max) throw new SftpError('too_large'); parts.push(d); }
    return { bytes: Buffer.concat(parts), attrs };
  } finally { await sftp.closeHandle(h).catch(() => {}); }
}

/** The hash of a file as it is on the device. */
async function stampAt(sftp, path) { return stampOf((await contentsOf(sftp, path)).bytes); }

/**
 * → { path (the real one), text, latin1, stamp, size, mtime, locked }. locked: nobody may write to it. latin1: no UTF-8, each byte is one character — it goes back the
 * same way. "no_text": a zero byte, that is something else.
 */
async function read(sftp, path) {
  const real = (await sftp.realpath(paths.absolute(path))).raw; // a link: what it leads to is shown and saved
  const { bytes, attrs } = await contentsOf(sftp, real);
  if (bytes.includes(0)) throw new SftpError('no_text');
  const utf8 = isUtf8(bytes);
  return { path: real, text: bytes.toString(utf8 ? 'utf8' : 'latin1'), latin1: !utf8, stamp: stampOf(bytes), size: bytes.length, mtime: attrs.mtime, locked: !(attrs.mode & 0o222) };
}

module.exports = { read, stampAt, stampOf, isStamp, TEXT_MAX };
