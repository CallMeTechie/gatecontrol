'use strict';

// services/remote/files/open.js against the real sudo — both of them: the one of sudo.ws and sudo-rs. Needs root and
// makes accounts of its own, so only with GC_TEST_SUDO=classic,rs (CI): every one named must be there, nothing is
// skipped. GC_TEST_SUDO_RS=path[:path] names further sudo-rs. The other tests: remote_files_open.test.js.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const wanted = (process.env.GC_TEST_SUDO || '').split(',').filter(Boolean);
if (wanted.length && process.getuid() !== 0) throw new Error('GC_TEST_SUDO needs root');

const version = (bin) => { const r = spawnSync(bin, ['--version'], { encoding: 'utf8' }); return r.status === 0 ? (r.stdout || r.stderr).split('\n')[0] : null; };
const isRs = (v) => /sudo-rs/.test(v);
function find() {
  const all = [...['sudo', 'sudo.ws', 'sudo-rs'].flatMap((n) => ['/usr/bin/', '/usr/lib/cargo/bin/'].map((d) => d + n)), '/usr/lib/cargo/bin/sudo', ...(process.env.GC_TEST_SUDO_RS || '').split(':').filter(Boolean)];
  const found = new Map();
  for (const bin of all) { const v = version(bin); if (v && ![...found.values()].includes(v)) found.set(bin, v); }
  for (const w of wanted) if (![...found.values()].some((v) => isRs(v) === (w === 'rs'))) throw new Error(`GC_TEST_SUDO: no ${w} sudo on this computer`);
  return [...found].filter(([, v]) => wanted.includes(isRs(v) ? 'rs' : 'classic'));
}

/** The rules of the test: checked as a file sudo does not read (a dot in its name), then put in place in one step. */
const SUDOERS = '/etc/sudoers.d/gc-files-test';
function rules(text, rs) {
  const tmp = SUDOERS + '.new';
  // each sudo has a visudo of its own; where sudo-rs is the usual one, the other is visudo.ws
  const visudo = !rs && fs.existsSync('/usr/sbin/visudo.ws') ? 'visudo.ws' : 'visudo';
  try {
    fs.writeFileSync(tmp, text, { mode: 0o440 });
    execFileSync(visudo, ['-cf', tmp]);
    fs.renameSync(tmp, SUDOERS);
  } finally { fs.rmSync(tmp, { force: true }); }
}

if (!wanted.length) describe('sudo itself', { skip: 'GC_TEST_SUDO is not set' }, () => {});
else for (const [bin, v] of find()) {
  describe(`sudo itself: ${v} (${bin})`, () => {
    const rs = isRs(v);
    const real = require('./helpers/sftpServer');
    const bridge = require('./helpers/sshBridge');
    const open = require('../src/services/remote/files/open');
    const PW = `Test'7 "$(id)" ä`;
    const RULES = { gcfask: 'ALL=(ALL:ALL) ALL', gcffree: 'ALL=(ALL:ALL) NOPASSWD: ALL', gcflimit: 'ALL=(ALL:ALL) /usr/bin/true', gcfnone: null, ...(rs ? {} : { gcftty: 'ALL=(ALL:ALL) ALL', gcfinsult: 'ALL=(ALL:ALL) ALL' }) };
    let dir, secret;
    const as = async (user, fn, shell = ['/bin/sh', '-c']) => {
      const d = await bridge.start({ env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, wrap: (cmd) => ['runuser', ['-u', user, '--', ...shell, cmd]] });
      try { return await fn(await d.connect()); } finally { d.stop(); }
    };
    function clean() {
      open._paths = null;
      fs.rmSync(SUDOERS, { force: true });
      for (const u of Object.keys(RULES)) { try { execFileSync('userdel', ['-f', u], { stdio: 'ignore' }); } catch { /* not made */ } }
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
    before(() => {
      try {
        for (const u of Object.keys(RULES)) execFileSync('useradd', ['-M', '-s', '/bin/sh', u]);
        execFileSync('chpasswd', [], { input: Object.keys(RULES).map((u) => `${u}:${PW}\n`).join('') });
        // settings sudo-rs does not know would be an error there
        rules((rs ? '' : 'Defaults:gcftty requiretty\nDefaults:gcfinsult insults\n') + Object.entries(RULES).filter(([, r]) => r).map(([u, r]) => `${u} ${r}\n`).join(''), rs);
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-root-'));
        fs.chmodSync(dir, 0o755);
        fs.symlinkSync(bin, path.join(dir, 'sudo'));
        secret = path.join(dir, 'secret');
        fs.writeFileSync(secret, 'only root', { mode: 0o600 });
        open._paths = [real.bin];
      } catch (e) { clean(); throw e; }
    });
    after(clean);

    const works = async (c, asked) => {
      const r = await open.openRoot(c, { password: PW });
      assert.equal(r.asked, asked);
      const h = await r.sftp.openFile(secret, 'read');
      assert.equal(String(await r.sftp.read(h, 0, 100)), 'only root');
      r.sftp.close();
    };
    it('with the password: reads a file of root', () => as('gcfask', (c) => works(c, true)));
    it('without being asked: reads a file of root', () => as('gcffree', (c) => works(c, false)));
    it('a shell that shows every command (set -x)', () => as('gcfask', (c) => works(c, true), ['/bin/bash', '-xc']));

    it('only asked whether it may (the key set-up)', async () => {
      await as('gcfask', async (c) => assert.deepEqual(await open.checkRoot(c, { password: PW }), { asked: true }));
      await as('gcffree', async (c) => assert.deepEqual(await open.checkRoot(c), { asked: false }));
      await as('gcflimit', (c) => assert.rejects(open.checkRoot(c, { password: PW }), (e) => e.code === (rs ? 'no_sudo' : 'sudo_limited')));
    });

    // user, password, code, was it sent
    for (const [user, password, want, sent] of [
      ['gcfask', 'falsch', 'password_wrong', true], ['gcfask', null, 'password_needed', false],
      ['gcfnone', PW, 'no_sudo', !rs], ['gcflimit', PW, rs ? 'no_sudo' : 'sudo_limited', !rs],
      ...(rs ? [['gcfnone', null, 'no_sudo', false]] : [['gcftty', PW, 'sudo_tty', false], ['gcfinsult', 'falsch', 'password_wrong', true]]),
    ]) {
      it(`${user}, ${password == null ? 'no' : password === PW ? 'the right' : 'a wrong'} password → ${want}`, () => as(user, (c) => assert.rejects(open.openRoot(c, { password }), (e) => e.code === want && (e.sent === true) === sent)));
    }
  });
}
