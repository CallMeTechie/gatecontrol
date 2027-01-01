'use strict';

// Who changes something in a folder „Als Administrator“ (docs/feature-ssh-files.md „Mit den Rechten des Kontos ändern“): root as
// it is, root with the care for folders others may change (move.js), or the account the folder belongs to, with its own rights.
//
// It is decided before anything happens, only by what root sees over its own channel, and as far as possible by nothing the
// account can change itself: else it would choose the way that suits it. What it shuts or opens in its own folders therefore
// makes no difference here, it only gets a refusal later.

const paths = require('./paths');
const mounts = require('./mounts');
const { groupsFor, isId } = require('./account');
const { SftpError } = require('./sftp');

/** No /etc/shells on the device: what usually stands in it. */
const SHELLS = ['/bin/sh', '/bin/bash', '/bin/dash', '/bin/zsh', '/bin/ash', '/usr/bin/sh', '/usr/bin/bash', '/usr/bin/dash', '/usr/bin/zsh', '/usr/bin/fish'];
const NO_SHELL = /\/(nologin|false|true|sync|shutdown|halt)$/;

const above = (p) => { const out = []; for (let at = paths.split(p); at; at = paths.split(at.dir)) out.push(at.dir); return out; };

/**
 * The account a person signs in to with this number → { name, uid, gid, home } | null: a service, one of a container, nobody at
 * all, or several with the same number. It cannot be told: "account_unclear", never null.
 */
async function personOf(root, uid, known) {
  if (!known || !isId(uid)) return null;
  const all = known.users.filter((u) => u.uid === uid);
  if (all.length !== 1) return null;
  const [u] = all;
  if (!isId(u.gid) || NO_SHELL.test(u.shell) || !(known.shells || SHELLS).includes(u.shell) || !/^\/[^/]/.test(u.home)) return null;
  /** An account may mount a drive of its own over its home (FUSE), and that one says what it likes. */
  const itsOwnDrive = async (p) => { const m = mounts.holder(await mounts.read(root) || [], p); return !!m && /^fuse/.test(m.type); };
  try {
    const home = (await root.realpath(u.home)).raw;
    const [own, ...up] = await Promise.all([home, ...above(home)].map((p) => root.lstat(p)));
    if (own.type !== 'dir' || own.uid !== uid) {
      if (await itsOwnDrive(home)) throw new SftpError('account_unclear');
      return null;
    }
    // nobody but root says where the home is. How open the home itself is does not count: the account could change it
    if (!up.length || up.some((a) => a.type !== 'dir' || a.uid !== 0 || ((a.mode & 0o022) && !(a.mode & 0o1000)))) return null;
    return { name: u.name, uid, gid: u.gid, home };
  } catch (e) {
    // no home: only root can take that away. Everything else that goes wrong the account may have done itself: then nobody does it
    if (e.code === 'not_found' && !root.closed && !(await itsOwnDrive(paths.absolute(u.home)))) return null;
    throw root.closed ? e : new SftpError('account_unclear');
  }
}

/** Does the account get as far as the folder whose folders above are `up` ([attrs])? One of its own counts as open. */
const getsThere = (up, { uid, groups }) => up.every((a) => a.uid === uid || !!(a.mode & (groups.includes(a.gid) ? 0o010 : 0o001)));

/**
 * dir: a real folder. root: the Sftp of root. isPrivate: trash.js. known: owners.js. can(uid): is there, or could there be, a
 * channel for this account; lost(uid): there was one, or it was tried.
 * → { way: 'root' | 'move' | 'account' | 'lost', why, who? }. who: { name, uid, gid, home, groups } for account.js; why, with
 * „move“: 'shared' | 'service' | 'closed' | 'none'.
 */
async function wayFor(dir, { root, isPrivate, known, can = () => false, lost = () => false }) {
  let all;
  try {
    if (await isPrivate(dir)) return { way: 'root', why: 'root' };
    all = await Promise.all([dir, ...above(dir)].map((p) => root.lstat(p)));
  } catch (e) { throw root.closed || e.code === 'not_found' ? e : new SftpError('account_unclear'); }
  const [own, ...up] = all;
  if (own.type !== 'dir') throw new SftpError('moved');
  if (own.uid === 0) return { way: 'move', why: 'shared' };
  const list = await known();
  const person = await personOf(root, own.uid, list);
  const groups = person && groupsFor(person, own.gid, list.groups);
  if (!groups) return { way: 'move', why: 'service' };
  const who = { ...person, groups };
  if (!getsThere(up, who)) return { way: 'move', why: 'closed' };
  if (lost(who.uid)) return { way: 'lost', why: 'lost', who };
  return can(who.uid) ? { way: 'account', why: 'account', who } : { way: 'move', why: 'none', who };
}

module.exports = { wayFor, personOf };
