'use strict';

const { SftpError } = require('./sftp');

/**
 * Rename without ever replacing: the place is looked at first ("exists") and the result afterwards. OpenSSH refuses a
 * name that is taken, but on FAT/exFAT (no hard links) and with other servers a rename may replace.
 */
async function move(sftp, from, to) {
  await free(sftp, to);
  await sftp.rename(from, to);
  await sftp.lstat(to);
}

async function free(sftp, p) {
  try { await sftp.lstat(p); } catch (e) { if (e.code === 'not_found') return; throw e; }
  throw new SftpError('exists');
}

module.exports = { move, free };
