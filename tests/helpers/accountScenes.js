'use strict';

// Accounts and folders for „Mit den Rechten des Kontos ändern“ (docs/feature-ssh-files.md): one scene for each row of the
// table there, with accounts of its own. As root, and only where the accounts may be made (CI, a namespace of its own).

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const USERS = { gcwkim: '/bin/sh', gcwtom: '/bin/sh', gcwdienst: '/usr/sbin/nologin', gcwadm: '/bin/sh' };
const TEAM = 'gcwteam';

function make(dir, { password = null } = {}) {
  const home = (u) => path.join(dir, 'home', u);
  fs.mkdirSync(path.join(dir, 'home'));
  for (const [u, shell] of Object.entries(USERS)) execFileSync('useradd', ['-M', '-U', '-d', home(u), '-s', shell, u]);
  execFileSync('groupadd', [TEAM]);
  for (const u of ['gcwkim', 'gcwtom']) execFileSync('usermod', ['-aG', TEAM, u]);
  if (password) execFileSync('chpasswd', [], { input: `gcwadm:${password}\n` });
  const id = Object.fromEntries(Object.keys(USERS).map((u) => [u, { name: u, uid: Number(execFileSync('id', ['-u', u])), gid: Number(execFileSync('id', ['-g', u])) }]));
  id.root = { name: 'root', uid: 0, gid: 0 };
  const team = Number(execFileSync('getent', ['group', TEAM]).toString().split(':')[2]);
  return { id, team, home };
}

function remove() {
  for (const u of Object.keys(USERS)) spawnSync('userdel', ['-f', u], { stdio: 'ignore' });
  for (const g of [TEAM, ...Object.keys(USERS)]) spawnSync('groupdel', [g], { stdio: 'ignore' });
}

/**
 * [{ name, way, dir, owner, own }]: way: „root“ | „move“ | „account“, as in the table. own: may the account change something in there
 * at all. Folders are [path below `dir`, owner, group, mode].
 */
function scenes(dir, { id, team }) {
  const p = (...a) => path.join(dir, ...a);
  const of = (name, way, owner, own, folders) => {
    for (const [f, u, g, mode] of folders) { fs.mkdirSync(p(f)); fs.chownSync(p(f), id[u].uid, typeof g === 'number' ? g : id[g].gid); fs.chmodSync(p(f), mode); }
    const at = p(folders.at(-1)[0]);
    fs.writeFileSync(path.join(at, 'x'), 'mein'); fs.chownSync(path.join(at, 'x'), id[owner].uid, id[owner].gid);
    return { name, way, dir: at, owner: id[owner], own };
  };
  return [
    of('1 only root', 'root', 'root', false, [['r1', 'root', 'root', 0o755]]),
    of('2 of root, everybody may write', 'move', 'root', false, [['r2', 'root', 'root', 0o1777]]),
    of('2 of root, a group may write', 'move', 'root', false, [['r3', 'root', team, 0o775]]),
    of('3 of a service', 'move', 'gcwdienst', true, [['www', 'gcwdienst', 'gcwdienst', 0o755]]),
    of('4 the account does not get there', 'move', 'gcwkim', false, [['zu', 'root', 'root', 0o700], ['zu/k', 'gcwkim', 'gcwkim', 0o755]]),
    of('6 the home', 'account', 'gcwkim', true, [['home/gcwkim', 'gcwkim', 'gcwkim', 0o755]]),
    of('6 in a closed home', 'account', 'gcwtom', true, [['home/gcwtom', 'gcwtom', 'gcwtom', 0o700], ['home/gcwtom/d', 'gcwtom', 'gcwtom', 0o755]]),
    of('6 a group may write as well', 'account', 'gcwkim', true, [['home/gcwkim/team', 'gcwkim', team, 0o2775]]),
    of('6 everybody may write as well', 'account', 'gcwkim', true, [['home/gcwkim/alle', 'gcwkim', 'gcwkim', 0o777]]),
    of('6 below a folder of a third account', 'account', 'gcwkim', true, [['dritte', 'gcwtom', 'gcwtom', 0o755], ['dritte/k', 'gcwkim', 'gcwkim', 0o755]]),
    of('6 the account shut itself out above', 'account', 'gcwkim', false, [['home/gcwkim/selbst', 'gcwkim', 'gcwkim', 0o000], ['home/gcwkim/selbst/d', 'gcwkim', 'gcwkim', 0o755]]),
  ];
}

module.exports = { make, remove, scenes, TEAM };
