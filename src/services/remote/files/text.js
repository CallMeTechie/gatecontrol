'use strict';

// Text files of the file area (docs/feature-ssh-files.md): read whole and small, to be shown and edited in the page. The
// page keeps line ends and encoding (remote-files-kit.js) and sends the bytes as an upload that replaces the file.
//
// stamp: a hash of the contents, the owner and the rights. Saving compares it: time and size do not tell when somebody else
// (an editor, Claude Code) wrote meanwhile, and the same text in a file that others may read is not the same file.

const crypto = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const paths = require('./paths');
const { openSame } = require('./same');
const { SftpError } = require('./sftp');

const TEXT_MAX = 1024 * 1024;

const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
/** Whose the file is and who may do what, as the page hands it back: "uid:gid:mode". */
const rightsOf = (a) => `${a.uid}:${a.gid}:${(a.mode & 0o7777).toString(8)}`;
const rightsIn = (v) => { const m = /^(\d{1,10}):(\d{1,10}):([0-7]{1,4})$/.exec(v); return m ? { uid: Number(m[1]), gid: Number(m[2]), mode: parseInt(m[3], 8) } : null; };
const stampOf = (bytes, a) => sha(`${sha(bytes)}\n${rightsOf(a)}`);
const isStamp = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

/** An ordinary file of at most `max` bytes ("too_large") → { bytes, attrs } */
async function contentsOf(sftp, path, max = TEXT_MAX) {
  const { h, attrs } = await openSame(sftp, path);
  try {
    if (attrs.size > max) throw new SftpError('too_large');
    const parts = [];
    let n = 0;
    for await (const d of sftp.contents(h)) { n += d.length; if (n > max) throw new SftpError('too_large'); parts.push(d); }
    return { bytes: Buffer.concat(parts), attrs };
  } finally { await sftp.closeHandle(h).catch(() => {}); }
}

/** → { stamp, attrs } of a file as it is on the device: both of the very file that was opened, whatever lies at the path a moment later. */
async function stampAt(sftp, path) { const { bytes, attrs } = await contentsOf(sftp, path); return { stamp: stampOf(bytes, attrs), attrs }; }

/**
 * → { path (the real one), text, latin1, stamp, rights, size, mtime, locked }. locked: nobody may write to it. latin1: no UTF-8, each byte is one character — it goes back the
 * same way. "no_text": a zero byte, that is something else.
 */
async function read(sftp, path) {
  const real = (await sftp.realpath(paths.absolute(path))).raw; // a link: what it leads to is shown and saved
  const { bytes, attrs } = await contentsOf(sftp, real);
  if (bytes.includes(0)) throw new SftpError('no_text');
  const utf8 = isUtf8(bytes);
  return { path: real, text: bytes.toString(utf8 ? 'utf8' : 'latin1'), latin1: !utf8, stamp: stampOf(bytes, attrs), rights: rightsOf(attrs), size: bytes.length, mtime: attrs.mtime, locked: !(attrs.mode & 0o222) };
}

module.exports = { read, contentsOf, stampAt, stampOf, isStamp, rightsIn, rightsOf, TEXT_MAX };
