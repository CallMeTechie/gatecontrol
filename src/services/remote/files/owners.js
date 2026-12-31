'use strict';

// Whose files these are, by name („Als Administrator“, docs/feature-ssh-files.md). The names come from /etc/passwd of
// the device and are only to look at: what is given away goes by number.

const LIMIT = 256 * 1024;

/** file: /etc/passwd or /etc/group, both name the number third. → Map uid → name; no such file (or an odd one): empty, then the numbers are shown. */
async function names(sftp, file = '/etc/passwd') {
  const out = new Map();
  let h;
  try { h = await sftp.openFile(file, 'read'); } catch (e) { if (sftp.closed) throw e; return out; }
  let text = '';
  try {
    if ((await sftp.fstat(h)).type !== 'file') return out;
    const parts = [];
    let at = 0;
    while (at < LIMIT) {
      const d = await sftp.read(h, at, 32 * 1024);
      if (!d || !d.length) break;
      parts.push(d);
      at += d.length;
    }
    text = Buffer.concat(parts).toString('utf8');
  } catch (e) { if (sftp.closed) throw e; } finally { await sftp.closeHandle(h).catch(() => {}); }
  for (const line of text.split('\n')) {
    const [name, , uid] = line.split(':');
    if (/^\d{1,10}$/.test(uid || '') && /^[^\s:]{1,64}$/.test(name) && !out.has(Number(uid))) out.set(Number(uid), name);
  }
  return out;
}

/**
 * Which account the SFTP server runs as → its uid | null (no Linux, no /proc). The owner of the home does not tell: a
 * home can belong to somebody else, and who signs in as root is root.
 */
async function whoami(sftp) {
  let h;
  try { h = await sftp.openFile('/proc/self/status', 'read'); } catch (e) { if (sftp.closed) throw e; return null; }
  try {
    const m = /^Uid:\t\d+\t(\d{1,10})\t/m.exec(((await sftp.read(h, 0, 16 * 1024)) || Buffer.alloc(0)).toString('latin1'));
    return m ? Number(m[1]) : null;
  } catch (e) { if (sftp.closed) throw e; return null; } finally { await sftp.closeHandle(h).catch(() => {}); }
}

module.exports = { names, whoami };
