'use strict';

// openRoot (services/remote/files/open.js) against the real sudo: accounts made for the test, on a computer that is
// thrown away. Only as root and with GC_TEST_SUDO=required (own CI step); otherwise skipped.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const wanted = process.env.GC_TEST_SUDO === 'required';
if (wanted && process.getuid() !== 0) throw new Error('GC_TEST_SUDO=required needs root');

describe('sudo itself', { skip: wanted ? false : 'GC_TEST_SUDO is not set' }, () => {
  const real = require('./helpers/sftpServer');
  const bridge = require('./helpers/sshBridge');
  const open = require('../src/services/remote/files/open');
  const PW = `Test'7 "$(id)" ä`;
  const RULES = { gcfask: 'ALL=(ALL:ALL) ALL', gcffree: 'ALL=(ALL:ALL) NOPASSWD: ALL', gcflimit: 'ALL=(ALL:ALL) /usr/bin/true', gcftty: 'ALL=(ALL:ALL) ALL', gcfnone: null };
  const SUDOERS = '/etc/sudoers.d/gc-files-test';
  let dir, secret;
  const as = async (user, fn) => {
    const d = await bridge.start({ wrap: (cmd) => ['runuser', ['-u', user, '--', '/bin/sh', '-c', cmd]] });
    try { return await fn(await d.connect()); } finally { d.stop(); }
  };
  before(() => {
    for (const u of Object.keys(RULES)) execFileSync('useradd', ['-M', '-s', '/bin/sh', u]);
    execFileSync('chpasswd', [], { input: Object.keys(RULES).map((u) => `${u}:${PW}\n`).join('') });
    fs.writeFileSync(SUDOERS, 'Defaults:gcftty requiretty\n' + Object.entries(RULES).filter(([, r]) => r).map(([u, r]) => `${u} ${r}\n`).join(''), { mode: 0o440 });
    execFileSync('visudo', ['-cf', SUDOERS]);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-root-'));
    secret = path.join(dir, 'secret');
    fs.writeFileSync(secret, 'only root', { mode: 0o600 });
    open._paths = [real.bin];
  });
  after(() => {
    open._paths = null;
    fs.rmSync(SUDOERS, { force: true });
    for (const u of Object.keys(RULES)) { try { execFileSync('userdel', [u]); } catch { /* not made */ } }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const [user, asked] of [['gcfask', true], ['gcffree', false]]) {
    it(`${user}: reads a file of root, asked: ${asked}`, () => as(user, async (c) => {
      const r = await open.openRoot(c, { password: PW });
      assert.equal(r.asked, asked);
      const h = await r.sftp.openFile(secret, 'read');
      assert.equal(String(await r.sftp.read(h, 0, 100)), 'only root');
      r.sftp.close();
    }));
  }
  const refused = [['gcfask', 'falsch', 'password_wrong'], ['gcfask', null, 'password_needed'], ['gcfnone', PW, 'no_sudo'], ['gcflimit', PW, 'sudo_limited'], ['gcftty', PW, 'sudo_tty']];
  for (const [user, password, want] of refused) {
    it(`${user} → ${want}`, () => as(user, (c) => assert.rejects(open.openRoot(c, { password }), (e) => e.code === want)));
  }
});
