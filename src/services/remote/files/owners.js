'use strict';

// Whose files these are, by name („Als Administrator“, docs/feature-ssh-files.md). The names come from /etc/passwd of
// the device and are only to look at: what is given away goes by number.

const { SftpError } = require('./sftp');

const LIMIT = 256 * 1024;

/** The text of a small file; there is none: ''. It is there and cannot be read: `odd`. */
async function textOf(sftp, file, odd = '') {
  let h;
  try { h = await sftp.openFile(file, 'read'); } catch (e) { if (sftp.closed) throw e; return e.code === 'not_found' ? '' : odd; }
  try {
    if ((await sftp.fstat(h)).type !== 'file') return odd;
    const parts = [];
    let at = 0;
    while (at < LIMIT) {
      const d = await sftp.read(h, at, 32 * 1024);
      if (!d || !d.length) break;
      parts.push(d);
      at += d.length;
    }
    return Buffer.concat(parts).toString('utf8');
  } catch (e) { if (sftp.closed) throw e; return odd; } finally { await sftp.closeHandle(h).catch(() => {}); }
}

/** file: /etc/passwd or /etc/group, both name the number third. → Map uid → name; no such file (or an odd one): empty, then the numbers are shown. */
async function names(sftp, file = '/etc/passwd') {
  const out = new Map();
  for (const line of (await textOf(sftp, file)).split('\n')) {
    const [name, , uid] = line.split(':');
    if (/^\d{1,10}$/.test(uid || '') && /^[^\s:]{1,64}$/.test(name) && !out.has(Number(uid))) out.set(Number(uid), name);
  }
  return out;
}

/**
 * Is the account `uid` the only one in the group `gid`, as the device lists them? Not listed, cut off, not to be read, or the device knows
 * accounts from somewhere else as well (LDAP, SSSD, a line with +): no. systemd: only names of services and of homes it
 * keeps itself.
 */
async function alone(sftp, gid, uid) {
  const [group, passwd, from] = await Promise.all(['/etc/group', '/etc/passwd', '/etc/nsswitch.conf'].map((f) => textOf(sftp, f, null)));
  if (group === null || passwd === null || from === null) return false;
  if (Math.max(group.length, passwd.length, from.length) >= LIMIT || /^[+-]/m.test(group) || /^[+-]/m.test(passwd)) return false;
  for (const l of from.split('\n')) {
    const m = /^\s*(?:passwd|group|initgroups)\s*:([^#]*)/.exec(l);
    if (m && m[1].replace(/\[[^\]]*\]/g, ' ').split(/\s+/).some((x) => x && !['files', 'compat', 'systemd'].includes(x))) return false;
  }
  const users = passwd.split('\n').map((l) => l.split(':')).filter((x) => x.length > 3);
  const mine = users.filter((x) => Number(x[2]) === uid).map((x) => x[0]);
  const groups = group.split('\n').map((l) => l.split(':')).filter((x) => x.length > 3 && x[2] !== '' && Number(x[2]) === gid);
  return mine.length > 0 && groups.length > 0
    && groups.every((x) => x[3].split(',').every((n) => !n.trim() || mine.includes(n.trim())))
    && users.every((x) => Number(x[3]) !== gid || Number(x[2]) === uid);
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

/**
 * The accounts and groups of the device as its own files name them → { users: [{ name, uid, gid, home, shell }], groups:
 * [{ name, gid, members }], shells: [path] | null } | null: there is none, or more than is read. It is there and cannot be
 * read: "account_unclear". Whoever comes from
 * somewhere else (LDAP) is not in it.
 */
async function known(sftp) {
  const [passwd, group, shells] = await Promise.all(['/etc/passwd', '/etc/group', '/etc/shells'].map((f) => textOf(sftp, f, null)));
  if (passwd === null || group === null) throw new SftpError('account_unclear');
  if (!passwd || !group || Math.max(passwd.length, group.length) >= LIMIT) return null;
  const rows = (t, n) => t.split('\n').map((l) => l.split(':')).filter((x) => x.length === n && /^[^\s:+-][^\s:]{0,63}$/.test(x[0]) && /^\d{1,10}$/.test(x[2]));
  return {
    users: rows(passwd, 7).filter((x) => /^\d{1,10}$/.test(x[3])).map((x) => ({ name: x[0], uid: Number(x[2]), gid: Number(x[3]), home: x[5], shell: x[6].trim() })),
    groups: rows(group, 4).map((x) => ({ name: x[0], gid: Number(x[2]), members: x[3].split(',').map((m) => m.trim()).filter(Boolean) })),
    shells: shells ? shells.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('/')) : null,
  };
}

module.exports = { names, whoami, alone, known };
