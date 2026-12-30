'use strict';

// services/remote/files/open.js and tries.js (docs/feature-ssh-files.md): the file channel with the rights of the
// account and through sudo. Here a script plays sudo; the real one: remote_files_sudo_live.test.js.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const real = require('./helpers/sftpServer');
const bridge = require('./helpers/sshBridge');
const open = require('../src/services/remote/files/open');
const tries = require('../src/services/remote/files/tries');

const PW = `Ge'heim "7" $(id) ä`;
const code = (c) => (e) => e.code === c;

// what sudo does: -p <prompt> on stderr, a line from stdin, 'try again' and the prompt once more when wrong
const SUDO = `#!/bin/sh
while [ "$1" != "--" ]; do [ "$1" = "-p" ] && { P=$2; shift; }; [ "$1" = "-n" ] && N=1; shift; done; shift
[ -n "$N" ] && [ "$MODE" != free ] && [ "$MODE" != tty ] && [ "$MODE" != hang ] && { echo "sudo: a password is required" >&2; exit 1; }
case $MODE in
  free) exec "$@";;
  none) printf '%s' "$P" >&2; read -r x; echo "x is not in the sudoers file." >&2; exit 1;;
  limited) printf '%s' "$P" >&2; read -r x; echo "Sorry, user x is not allowed to execute '/bin/sh' as root on y." >&2; exit 1;;
  tty) echo "sudo: sorry, you must have a tty to run sudo" >&2; exit 1;;
  code) printf '%s' "$P" >&2; read -r x; printf '%s' "$P" >&2; read -r x; exit 1;;
  hang) sleep 30;;
esac
printf '%s' "$P" >&2
IFS= read -r x
printf '%s\\n' "$x" >> "$SEEN"
if [ "$x" = "$RIGHT" ]; then exec "$@"; fi
echo "Sorry, try again." >&2; printf '%s' "$P" >&2; IFS= read -r x; exit 1
`;

describe('the file channel', { skip: real.skip }, () => {
  let dir, seen;
  const started = [];
  const device = async (o = {}) => { const d = await bridge.start(o); started.push(d); return d; };
  const sudo = (MODE, wrap) => device({ env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, MODE, SEEN: seen, RIGHT: PW }, ...(wrap ? { wrap } : {}) });
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-sudo-'));
    seen = path.join(dir, 'seen');
    fs.writeFileSync(path.join(dir, 'sudo'), SUDO, { mode: 0o755 });
    open._paths = ['/does/not/exist', real.bin];
  });
  beforeEach(() => fs.writeFileSync(seen, ''));
  after(() => { open._paths = null; for (const d of started) d.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('the subsystem', async () => {
    const d = await device();
    const s = await open.openPlain(await d.connect());
    assert.equal((await s.stat('/')).type, 'dir');
    assert.deepEqual(d.log.execs, []);
    s.close();
  });

  it('a greeting in a start file: once more through a command with a mark', async () => {
    const d = await device({ subsystem: (ch) => ch.write('Willkommen\r\n'), wrap: (cmd) => ['/bin/sh', ['-c', `echo Willkommen; echo noch was >&2; ${cmd}`]] });
    const s = await open.openPlain(await d.connect());
    assert.equal((await s.stat('/')).type, 'dir');
    s.close();
  });

  it('switched off on the device: stays off, no command is tried', async () => {
    const d = await device({ subsystem: false });
    await assert.rejects(open.openPlain(await d.connect()), code('no_sftp'));
    assert.deepEqual(d.log.execs, []);
  });

  it('sudo with the password — once, never in the command, special characters unchanged', async () => {
    const d = await sudo('ask');
    const r = await open.openRoot(await d.connect(), { password: PW });
    assert.equal(r.asked, true);
    assert.equal((await r.sftp.stat('/')).type, 'dir');
    r.sftp.close();
    assert.equal(fs.readFileSync(seen, 'utf8'), PW + '\n');
    assert.equal(d.log.execs.length, 1);
    assert.ok(!d.log.execs[0].includes('Ge'), 'no password in the command');
  });

  it('sudo that asks nothing: the password never enters the stream', async () => {
    const d = await sudo('free');
    const r = await open.openRoot(await d.connect(), { password: PW });
    assert.equal(r.asked, false);
    assert.equal((await r.sftp.stat('/')).type, 'dir');
    r.sftp.close();
  });

  it('without a password: sudo is not made to ask, that would count as a failed login', async () => {
    const d = await sudo('ask');
    await assert.rejects(open.openRoot(await d.connect()), code('password_needed'));
    assert.match(d.log.execs[0], /^LC_ALL=C sudo -k -n -- /);
    const f = await sudo('free');
    const r = await open.openRoot(await f.connect());
    assert.equal(r.asked, false);
    assert.equal((await r.sftp.stat('/')).type, 'dir');
    r.sftp.close();
  });

  it('what is printed before the mark does no harm', async () => {
    const d = await sudo('ask', (cmd) => ['/bin/sh', ['-c', `echo hallo; echo hm >&2; ${cmd}`]]);
    const r = await open.openRoot(await d.connect(), { password: PW });
    assert.equal((await r.sftp.stat('/')).type, 'dir');
    r.sftp.close();
  });

  it('a wrong password is one try, not three', async () => {
    const d = await sudo('ask');
    await assert.rejects(open.openRoot(await d.connect(), { password: 'falsch' }), (e) => e.code === 'password_wrong' && !JSON.stringify([e.message, e.detail, e.stack]).includes('falsch'));
    assert.equal(fs.readFileSync(seen, 'utf8'), 'falsch\n');
  });

  for (const [mode, want] of [['ask', 'password_needed'], ['none', 'no_sudo'], ['limited', 'sudo_limited'], ['tty', 'sudo_tty'], ['code', 'second_factor']]) {
    it(`${mode} → ${want}`, async () => {
      const d = await sudo(mode);
      await assert.rejects(open.openRoot(await d.connect(), { password: mode === 'ask' ? null : PW }), code(want));
    });
  }

  it('no sudo, no sftp-server, no answer', async () => {
    const none = await device({ env: { PATH: '/nowhere' } });
    await assert.rejects(open.openRoot(await none.connect(), { password: PW }), code('sudo_missing'));
    const d = await sudo('free');
    open._paths = ['/does/not/exist'];
    try { await assert.rejects(open.openRoot(await d.connect()), code('no_sftp')); } finally { open._paths = ['/does/not/exist', real.bin]; }
    const h = await sudo('hang');
    await assert.rejects(open.openRoot(await h.connect(), { timeoutMs: 200 }), code('timeout'));
  });

  it('a password that could answer more than one question is refused before anything is sent', async () => {
    for (const bad of ['', 'a\nb', 'a\rb', 'a\0b', 'x'.repeat(600), 5]) await assert.rejects(open.openRoot(null, { password: bad }), code('invalid'));
  });
});

describe('tries', () => {
  beforeEach(() => tries._reset());
  it('two wrong ones, then a pause — per person and device', () => {
    assert.deepEqual(tries.take(1, 'd1', 0), { ok: true, left: 1 });
    assert.deepEqual(tries.take(1, 'd1', 1000), { ok: true, left: 0 });
    assert.deepEqual(tries.take(1, 'd1', 2000), { ok: false, waitMs: tries.PAUSE_MS - 1000 });
    assert.equal(tries.take(1, 'd2', 2000).ok, true);
    assert.equal(tries.take(2, 'd1', 2000).ok, true);
    assert.equal(tries.take(1, 'd1', 1000 + tries.PAUSE_MS).ok, true);
  });
  it('a right one starts anew, one that never reached the password does not count', () => {
    tries.take(1, 'd', 0); tries.right(1, 'd');
    tries.take(1, 'd', 0); tries.giveBack(1, 'd');
    assert.deepEqual(tries.take(1, 'd', 0), { ok: true, left: 1 });
  });
});
