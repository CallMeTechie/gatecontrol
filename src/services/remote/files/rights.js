'use strict';

// Who may do what with one entry (docs/feature-ssh-files.md): shown, and changed (chmod). One file or one folder at a
// time, never what lies in it.
//
// Changed is the very entry the person saw: it is opened, compared with what was shown, and its rights are set through the
// open handle. Whatever is put in its place afterwards does not matter. Only an account that may not even read its own file
// goes by the path, with lsetstat: a link is never followed.

const paths = require('./paths');
const mounts = require('./mounts');
const owners = require('./owners');
const { openSame } = require('./same');
const { here, watched, isOpen } = require('./move');
const { SftpError } = require('./sftp');

const SETUID = 0o4000;
const SETGID = 0o2000;

const isMode = (v) => Number.isInteger(v) && v >= 0 && v <= 0o7777;

/** → { path (its folder is the one that was shown, else "moved"), attrs }: "is_link" for a link, "not_file" for a pipe or a device. */
async function look(sftp, path) {
  const p = await paths.real(sftp, path);
  if (!p.equals(paths.absolute(path))) throw new SftpError('moved');
  const attrs = await sftp.lstat(p);
  if (attrs.type === 'link') throw new SftpError('is_link');
  if (attrs.type !== 'file' && attrs.type !== 'dir') throw new SftpError('not_file');
  if (attrs.mode == null) throw new SftpError('unsupported');
  return { path: p, attrs };
}

/** → { path, type, mode, owner, group, mine } — mine: the account may change them (as root always). */
async function read(sftp, path, { uid, root }) {
  const { path: p, attrs: a } = await look(sftp, path);
  const [users, groups] = await Promise.all([owners.names(sftp), owners.names(sftp, '/etc/group')]);
  const of = (m, n) => (n == null ? null : m.get(n) || String(n));
  return { path: p, type: a.type, mode: a.mode & 0o7777, owner: of(users, a.uid), group: of(groups, a.gid), mine: root || a.uid === uid };
}

/**
 * With other rights for these three, the SSH server of the device refuses the key: nobody gets in any more, GateControl
 * neither. (sshd, StrictModes: nobody else may write on the way to authorized_keys, and it must be readable.)
 */
function locksOut(p, mode, home) {
  const [ssh, keys] = [paths.join(home, '.ssh'), paths.join(paths.join(home, '.ssh'), 'authorized_keys')];
  if (p.equals(home) || p.equals(ssh)) return (mode & 0o022) !== 0 || (mode & 0o500) !== 0o500;
  return p.equals(keys) && ((mode & 0o022) !== 0 || !(mode & 0o400));
}

/**
 * mode: the new one; seen: the one the person saw. The person has to agree to: `system` (a folder of the system),
 * `special` (setuid or setgid that was not there: whoever runs it gets the rights of its owner or group), `login`
 * (locksOut; homes: of root and of the account that signs in) — else an error of that name, before anything is changed. → { path, mode, was }
 */
async function change(sftp, path, { mode, seen, uid, root, homes, also = [], agreed = {}, closed = async () => false }) {
  if (!isMode(mode) || !isMode(seen)) throw new SftpError('invalid');
  const { path: p, attrs: a } = await look(sftp, path);
  const was = a.mode & 0o7777;
  if (was !== seen) throw new SftpError('changed');
  if (!root && a.uid !== uid) throw new SftpError('denied');
  const danger = mounts.danger(await mounts.read(sftp), p, also);
  if (danger === 'root') throw new SftpError('invalid');
  if (danger && !agreed.system) throw new SftpError('system');
  if (mode & ~was & (SETUID | SETGID) && !agreed.special) throw new SftpError('special');
  if (homes.some((h) => locksOut(p, mode, h)) && !agreed.login) throw new SftpError('login');
  if (mode === was) return { path: p, mode, was };
  const now = await set(sftp, p, a, mode, root, closed);
  // a drive that knows no rights (FAT) takes it without a word; Linux takes setgid away from who is not in the group
  if ((now.mode & 0o7777) !== mode) throw new SftpError((now.mode & 0o7777) === was ? 'no_rights' : 'partly');
  return { path: p, mode, was };
}

/** The mode of the entry `a` that lies at `p` → what it is then. */
async function set(sftp, p, a, mode, root, closed) {
  let h;
  try { ({ h } = await openSame(sftp, p, a, a.type)); } catch (e) {
    if (root || e.code !== 'denied') throw e;
    // by the path: the folder and the entry are looked at right before and right after
    const { dir } = paths.split(p);
    const [now] = await Promise.all([sftp.lstat(p), here(sftp, [dir])]);
    if (['type', 'uid', 'gid', 'mode'].some((k) => now[k] !== a[k])) throw new SftpError('changed');
    const [places] = await watched(sftp, [dir], () => sftp.lsetstat(p, { mode }));
    const after = await sftp.lstat(p).catch((x) => { if (sftp.closed) throw x; return null; });
    // exchanged in that moment: something of that name elsewhere may have got the rights. That is said (workspace.js astray)
    if (places.length !== 1 || !places[0].equals(dir) || !after || (after.mode & 0o7777) === (a.mode & 0o7777)) throw Object.assign(new SftpError('moved'), { stays: true });
    return after;
  }
  try {
    // where others may exchange it: is what is open the very file that lies there? One can look like the other in everything
    // null: a drive that keeps no such times keeps no rights either (FAT)
    if (!await closed(paths.split(p).dir)) { const it = await isOpen(sftp, h, p); if (!it) throw new SftpError(it === null ? 'no_rights' : 'changed'); }
    await sftp.fsetstat(h, { mode });
    return await sftp.fstat(h);
  } finally { await sftp.closeHandle(h).catch(() => {}); }
}

module.exports = { read, change, locksOut };
