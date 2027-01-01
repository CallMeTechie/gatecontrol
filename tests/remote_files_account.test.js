'use strict';

// services/remote/files/account.js without a device: which numbers and groups are let through, and what counts as proof.
// With real accounts and both sudo: remote_files_account_live.test.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const account = require('../src/services/remote/files/account');
const { wayFor } = require('../src/services/remote/files/way');
const { SftpError } = require('../src/services/remote/files/sftp');

const invalid = (e) => e.code === 'invalid';

describe('the channel of an account', () => {
  it('numbers: 1 to 4294967294, not nobody; whatever setpriv would take for „as it is“ never gets that far', () => {
    for (const n of [1, 33, 1000, 65533, 65535, 4294967294]) assert.ok(account.isId(n), String(n));
    for (const n of [0, -1, 65534, 4294967295, 4294967296, 1.5, NaN, Infinity, '1000', null, undefined, [1000], 2 ** 53]) {
      assert.ok(!account.isId(n), String(n));
      for (const who of [{ uid: n, gid: 5, groups: [5] }, { uid: 5, gid: n, groups: [n] }, { uid: 5, gid: 5, groups: [5, n] }]) assert.throws(() => account._lineOf(who), invalid, JSON.stringify(who));
    }
    assert.equal(account._lineOf({ uid: 1000, gid: 1001, groups: [1001, 50] }), '1000 1001 1001,50\n');
    for (const groups of [[], null, '5', [6], [5, 5], [6, 5], [5, 6, 7]]) assert.throws(() => account._lineOf({ uid: 5, gid: 5, groups }), invalid, JSON.stringify(groups));
  });

  it('groups: its own and that of the folder it is a member of, never one that leads to root', () => {
    const list = [{ name: 'kim', gid: 1000, members: [] }, { name: 'team', gid: 50, members: ['kim', 'tom'] }, { name: 'tom', gid: 1001, members: ['tom'] }, { name: 'docker', gid: 999, members: ['kim'] }, { name: 'sudo', gid: 27, members: ['kim'] }, { name: 'zwei', gid: 27, members: ['kim'] }];
    const of = (folder, gid = 1000) => account.groupsFor({ name: 'kim', gid }, folder, list);
    assert.deepEqual([of(1000), of(50), of(1001), of(999), of(27), of(0), of(65534), of(4711)], [[1000], [1000, 50], [1000], [1000], [1000], [1000], [1000], [1000]]);
    for (const own of [0, 999, 27, 65534]) assert.equal(of(50, own), null, String(own));
  });

  it('proof: every single line has to be right', () => {
    const who = { uid: 1000, gid: 1001, groups: [1001, 50] };
    const good = 'Name:\tsftp-server\nUmask:\t0022\nState:\tS (sleeping)\nPid:\t7\nUid:\t1000\t1000\t1000\t1000\nGid:\t1001\t1001\t1001\t1001\nGroups:\t50 1001 \nCapInh:\t0000000000000000\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\nCapBnd:\t0000000000000000\nCapAmb:\t0000000000000000\nNoNewPrivs:\t1\n';
    assert.ok(account._proves(good, who));
    for (const [from, to] of [
      ['Name:\tsftp-server', 'Name:\tsetpriv'], ['Name:\tsftp-server', 'Name:\tsftp-server x'], ['State:\tS (sleeping)', 'State:\tZ (zombie)'], ['State:\tS (sleeping)\n', ''], ['Uid:\t1000', 'Uid:\t0'], ['1000\t1000\nGid', '1000\t0\nGid'], ['\t1000\nGid', '\nGid'], ['Gid:\t1001', 'Gid:\t0'],
      ['1001\t1001\nGroups', '1001\t0\nGroups'], ['Groups:\t50 1001', 'Groups:\t50 999 1001'], ['Groups:\t50 1001', 'Groups:\t1001'], ['Groups:\t50 1001', 'Groups:\t'],
      ...['Inh', 'Prm', 'Eff', 'Bnd', 'Amb'].map((k) => [`Cap${k}:\t0000000000000000`, `Cap${k}:\t0000000000000001`]),
      ['CapEff:\t0000000000000000\n', ''], ['NoNewPrivs:\t1', 'NoNewPrivs:\t0'], ['NoNewPrivs:\t1\n', ''],
    ]) { assert.ok(good.includes(from), from); assert.ok(!account._proves(good.replace(from, to), who), `${from} → ${to}`); }
    assert.ok(!account._proves('', who));
  });

  it('whose folder: only somebody who signs in to the device and whose home is where root put it', async () => {
    const dirs = { '/': [0, 0o755], '/home': [0, 0o755], '/home/kim': [1000, 0o700], '/home/kim/d': [1000, 0o755], '/var': [0, 0o755], '/var/www': [0, 0o755], '/offen': [0, 0o777], '/offen/kim': [1000, 0o755], '/klebrig': [0, 0o1777], '/klebrig/kim': [1000, 0o755] };
    const root = { closed: null, realpath: async (p) => ({ raw: Buffer.from(p) }), lstat: async (p) => { const d = dirs[String(p)]; if (!d) throw new SftpError('not_found'); return { type: 'dir', uid: d[0], gid: d[0], mode: 0o40000 | d[1] }; } };
    const kim = { name: 'kim', uid: 1000, gid: 1000, home: '/home/kim', shell: '/bin/bash' };
    const of = async (users, { shells = ['/bin/sh', '/bin/bash', '/usr/sbin/nologin'], groups = [{ name: 'kim', gid: 1000, members: [] }] } = {}) => {
      const r = await wayFor(Buffer.from('/home/kim/d'), { root, isPrivate: async () => false, known: async () => users && { users, groups, shells }, can: () => true });
      return r.way === 'account' ? r.who.name : r.why;
    };
    assert.equal(await of([kim]), 'kim');
    assert.equal(await of([kim], { shells: null }), 'kim', 'no /etc/shells: the usual ones');
    assert.equal(await of([{ ...kim, home: '/klebrig/kim' }]), 'kim');
    for (const [what, users, o] of [
      ['not listed (LDAP, a container)', []], ['nothing can be read', null], ['two with the same number', [kim, { ...kim, name: 'auch' }]], ['nologin, although it is listed as a shell', [{ ...kim, shell: '/usr/sbin/nologin' }]],
      ['a shell that is none', [{ ...kim, shell: '/home/kim/shell' }]], ['no shell', [{ ...kim, shell: '' }]], ['its home belongs to root', [{ ...kim, home: '/var/www' }]], ['its home is not there', [{ ...kim, home: '/home/weg' }]],
      ['its home is /', [{ ...kim, home: '/' }]], ['its home where everybody may write', [{ ...kim, home: '/offen/kim' }]], ['its group is that of root', [{ ...kim, gid: 0 }]], ['its group is docker', [kim], { groups: [{ name: 'docker', gid: 1000, members: [] }] }],
    ]) assert.equal(await of(users, o), 'service', what);
    // it cannot be told: nobody does it, and never root instead. The account can bring that about itself
    const { lstat, realpath } = root;
    for (const code of ['denied', 'failure', 'invalid', 'timeout']) {
      const bad = async (p) => { if (String(p) === '/home/kim') throw new SftpError(code); return lstat(p); };
      root.lstat = bad;
      await assert.rejects(of([kim]), (e) => e.code === 'account_unclear', code);
      root.lstat = lstat; root.realpath = async () => { throw new SftpError(code); };
      await assert.rejects(of([kim]), (e) => e.code === 'account_unclear', code);
      root.realpath = realpath;
    }
    await assert.rejects(wayFor(Buffer.from('/home/kim/d'), { root, isPrivate: async () => false, known: async () => { throw new SftpError('account_unclear'); }, can: () => true }), (e) => e.code === 'account_unclear');
    // a drive of the account itself lies over its home and says that it is somebody else's
    dirs['/home/kim'] = [1234, 0o755];
    const text = Buffer.from('1 0 8:1 / / rw - ext4 /dev/sda1 rw\n2 1 0:50 / /home/kim rw,nosuid - fuse.eigen eigen rw,user_id=1000\n');
    Object.assign(root, { openFile: async () => 'h', closeHandle: async () => {}, contents: async function* () { yield text; } });
    await assert.rejects(of([kim]), (e) => e.code === 'account_unclear');
    root.contents = async function* () { yield text.subarray(0, text.indexOf('\n') + 1); };
    assert.equal(await of([kim]), 'service');
    // it lies over its home and says that there is none
    const text2 = Buffer.from('1 0 8:1 / / rw - ext4 /dev/sda1 rw\n2 1 0:50 / /home/kim rw,nosuid - fuse eigen rw,user_id=1000\n');
    for (const [t, want] of [[text2, null], [text2.subarray(0, text2.indexOf('\n') + 1), 'service']]) {
      root.contents = async function* () { yield t; };
      root.realpath = async () => { throw new SftpError('not_found'); };
      if (want) assert.equal(await of([kim]), want); else await assert.rejects(of([kim]), (e) => e.code === 'account_unclear');
      root.realpath = realpath;
    }
    root.closed = new SftpError('closed'); root.lstat = async () => { throw root.closed; };
    await assert.rejects(of([kim]), (e) => e.code === 'closed', 'the connection is gone: that is what is said');
  });

  it('the script stands in single quotes, and any shell can read it', () => {
    const s = account._script('START', 'NONE');
    assert.ok(!/['\n]/.test(s));
    assert.equal(spawnSync('/bin/sh', ['-n'], { input: s }).status, 0);
  });
});
