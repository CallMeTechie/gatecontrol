'use strict';

// Removing a folder GateControl made itself under a name of its own (.gc-<id>.part) and nobody else uses: an unfinished
// copy. Never for anything of a person: that goes through trash.js.

const paths = require('./paths');
const { SftpError } = require('./sftp');

const OURS = /\/\.gc-[0-9a-f]{24}\.part$/;
const TOGETHER = 16;

async function removeTree(sftp, path) {
  if (!OURS.test(paths.absolute(path).toString('latin1'))) throw new SftpError('invalid');
  await gone(sftp, path);
}

async function gone(sftp, path) {
  const a = await sftp.lstat(path).catch((e) => { if (e.code === 'not_found') return null; throw e; });
  if (!a) return;
  if (a.type !== 'dir') { await sftp.unlink(path); return; } // a link goes itself, not what it leads to
  await sftp.setstat(path, { mode: 0o700 }); // may be finished already
  for (;;) {
    const { entries, more } = await sftp.list(path);
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(TOGETHER, entries.length) }, async () => { while (i < entries.length) await gone(sftp, paths.join(path, entries[i++].raw)); }));
    if (!more) break;
  }
  await sftp.rmdir(path);
}

module.exports = { removeTree };
