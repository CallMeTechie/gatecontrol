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

// What the two sudo print was measured (docs/feature-ssh-files.md). $MODE: which one, and what happens. Every line that
// is read goes to $SEEN; `drop` keeps the question open.
const SUDO = `#!/bin/sh
RAW=$SUDO_PROMPT
while [ "$1" != "--" ]; do [ "$1" = "-p" ] && { RAW=$2; EVERY=1; shift; }; [ "$1" = "-n" ] && N=1; shift; done; shift
P=$(printf '%s' "$RAW" | sed 's/%%/%/g')
# a question that is not "Password:": the classic sudo puts the prompt of -p in its place, never the one of SUDO_PROMPT
code() { [ -n "$EVERY" ] && say '%s' "$P" || say 'Verification code: '; }
get() { IFS= read -r x || exit 1; printf '%s\\n' "$x" >> "$SEEN"; }
say() { printf "$@" >&2; }
[ "$MODE" = free ] && exec "$@"
[ "$MODE" = hang ] && exec sleep 30
[ "$MODE" = tty ] && { say 'sudo: sorry, you must have a tty to run sudo\\n'; exit 1; }
[ "$MODE" = odd ] && { say 'sudo: something new\\n'; exit 1; }
[ "$MODE" = locked ] && { say 'Sorry, try again.\\nsudo: 3 incorrect password attempts\\n'; exit 1; }
[ "$MODE" = lockedtext ] && { say 'The account is locked due to 3 failed logins.\\n'; exit 1; }
[ "$MODE" = rsnone ] && { say "sudo: I'm sorry x. I'm afraid I can't do that.\\n"; exit 1; }
case $MODE in rs*)
  [ -n "$N" ] && { say 'sudo: interactive authentication is required\\n'; exit 1; }
  case $MODE in
    rsold) P=$RAW;;
    rsoldcode) say '[sudo: %s] Verification code: ' "$RAW"; get; exit 1;;
    rsotp) say '[sudo: %s] OTP Password: ' "$P"; get; exit 1;;
    rscode) say '[sudo: %s] Verification code: ' "$P"; get; exit 1;;
    rsnew) say '[sudo: %s] Password: ' "$P"; get; say '\\n[sudo: %s] New password: ' "$P"; get; exit 1;;
    rsslow) say '[sudo: %s' "$P"; sleep 0.2; say '] Verification code: '; get; exit 1;;
    rsonce) say '[sudo: %s] Password: ' "$P"; get; say '\\nsudo: PAM error: Permission denied\\n'; exit 1;;
  esac
  say '[sudo: %s] Password: ' "$P"; get
  [ "$x" = "$RIGHT" ] && { say '\\n'; exec "$@"; }
  say '\\nsudo: Authentication failed, try again.\\n[sudo: %s] Password: ' "$P"; get; exit 1;;
esac
[ -n "$N" ] && { say 'sudo: a password is required\\n'; exit 1; }
[ "$MODE" = other ] && { code; get; exit 1; }
[ "$MODE" = otp ] && { say 'One-time password (OATH) for x: '; get; exit 1; }
[ "$MODE" = otp2 ] && { say 'OTP Password: '; get; exit 1; }
[ "$MODE" = own ] && { say '[sudo: authenticate] Password: '; get; exit 1; }
[ "$MODE" = slow ] && { say '%s' "$(printf '%s' "$P" | cut -c1-20)"; sleep 0.2; say '%s' "$(printf '%s' "$P" | cut -c21-)"; } || say '%s' "$P"
get
case $MODE in
  drop) exec sleep 30;;
  none) say 'x is not in the sudoers file.\\n'; exit 1;;
  limited) say "Sorry, user x is not allowed to execute '/bin/sh' as root on y.\\n"; exit 1;;
  code) say '\\n'; code; get; exit 1;;
  insult) say 'Das war wohl nichts.\\n%s' "$P"; get; exit 1;;
esac
[ "$x" = "$RIGHT" ] && exec "$@"
say 'Sorry, try again.\\n%s' "$P"; get; exit 1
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
    assert.match(d.log.execs[0], /^env LC_ALL=C sudo -k -n -- /);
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

  // mode, code, was the password sent
  for (const [mode, want, sent] of [['none', 'no_sudo', true], ['limited', 'sudo_limited', true], ['tty', 'sudo_tty', false], ['odd', 'sudo_failed', false], ['other', 'second_factor', false], ['code', 'second_factor', true],
    ['insult', 'password_wrong', true], ['locked', 'account_locked', false], ['lockedtext', 'account_locked', false], ['rsnone', 'no_sudo', false], ['rscode', 'second_factor', false], ['rsslow', 'second_factor', false],
    ['rsnew', 'second_factor', true], ['rsoldcode', 'second_factor', false], ['own', 'sudo_failed', false], ['otp', 'second_factor', false], ['otp2', 'second_factor', false], ['rsotp', 'second_factor', false], ['rsonce', 'password_wrong', true]]) {
    it(`${mode} → ${want}, ${sent ? 'sent' : 'never sent'}`, async () => {
      const d = await sudo(mode);
      const pw = mode === 'insult' ? 'falsch' : PW;
      await assert.rejects(open.openRoot(await d.connect(), { password: pw, quietMs: 300 }), (e) => e.code === want && (e.sent === true) === sent);
      assert.equal(fs.readFileSync(seen, 'utf8'), sent ? pw + '\n' : '');
    });
  }

  for (const mode of ['slow', 'rs', 'rsold']) {
    it(`${mode}: the question in pieces, as sudo-rs asks it`, async () => {
      const d = await sudo(mode);
      const r = await open.openRoot(await d.connect(), { password: PW, quietMs: 1000 });
      assert.equal(r.asked, true);
      assert.equal((await r.sftp.stat('/')).type, 'dir');
      r.sftp.close();
      await assert.rejects(open.openRoot(await d.connect(), { password: 'falsch' }), (e) => e.code === 'password_wrong' && e.sent === true);
      await assert.rejects(open.openRoot(await d.connect()), code('password_needed'));
    });
  }

  for (const [name, wrap] of [
    ['set -x, before a slow sudo that asks nothing', (cmd) => ['/bin/sh', ['-c', 'sudo() { sleep 0.2; command sudo "$@"; }; set -x; eval "$1"', 'x', cmd]]],
    ['prints the command, then runs it', (cmd) => ['/bin/sh', ['-c', 'printf "%s\\n" "$1" >&2; sleep 0.2; eval "$1"', 'x', cmd]]],
    ['only prints the command (ForceCommand)', (cmd) => ['/bin/sh', ['-c', 'printf "%s" "$1" >&2; exec timeout 1 cat > "$SEEN"', 'x', cmd]]],
    ['shows it like a question of the old sudo-rs', (cmd) => ['/bin/sh', ['-c', 'printf "[sudo: %s" "$1" >&2; exec timeout 1 cat > "$SEEN"', 'x', cmd]]],
    ['prints it with every %% as %', (cmd) => ['/bin/sh', ['-c', 'printf "%s" "$1" | sed "s/%%/%/g" >&2; exec timeout 1 cat > "$SEEN"', 'x', cmd]]],
  ]) {
    it(`a device that shows the command: ${name} — that is no question`, async () => {
      const d = await sudo('free', wrap);
      const c = await d.connect();
      const written = [];
      const exec = c.exec.bind(c);
      c.exec = (cmd, cb) => exec(cmd, (e, ch) => { const w = ch.write.bind(ch); ch.write = (b, ...a) => { written.push(String(b)); return w(b, ...a); }; cb(e, ch); });
      await open.openRoot(c, { password: PW, timeoutMs: 1500 }).then((r) => r.sftp.close(), () => {});
      assert.ok(!written.some((x) => x.includes('Geheim') || x.includes("Ge'heim")), 'nothing was asked');
    });
  }

  it('the connection breaks after the password: "closed", and it counts as sent', async () => {
    const d = await sudo('drop');
    const c = await d.connect();
    const gone = assert.rejects(open.openRoot(c, { password: PW }), (e) => e.code === 'closed' && e.sent === true);
    while (!fs.readFileSync(seen, 'utf8')) await new Promise((r) => { setTimeout(r, 10); });
    c.end();
    await gone;
  });

  it('a line without an end is given up, not collected', () => {
    for (const start of ['[sudo: GC-PASS-%ab:', '[sudo: GC-PASS-%ab:] ']) {
      const q = open._questions('ab');
      assert.equal(q.next(start), 'none');
      assert.equal(q.next('x'.repeat(100)), 'none');
      assert.equal(q.next('x'.repeat(32000)), 'other');
    }
  });

  it('a device that talks without end is given up', async () => {
    const d = await sudo('hang', () => ['/bin/sh', ['-c', 'while :; do echo xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx; done >&2']]);
    const c = await d.connect();
    await assert.rejects(open.openRoot(c, { password: PW, timeoutMs: 15000 }), code('protocol'));
    c.end();
  });

  it('no answer after the password: "timeout", and it counts as sent', async () => {
    const d = await sudo('drop');
    await assert.rejects(open.openRoot(await d.connect(), { password: PW, timeoutMs: 400 }), (e) => e.code === 'timeout' && e.sent === true);
  });

  it('a channel that never comes, or too late', async () => {
    let cb;
    let closed = 0;
    const c = Object.assign(new (require('node:events'))(), { exec: (cmd, f) => { cb = f; }, subsys: (n, f) => { cb = f; } });
    for (const go of [() => open.openRoot(c, { password: PW, timeoutMs: 50 }), () => open.openPlain(c, { timeoutMs: 50 })]) {
      await assert.rejects(go(), (e) => e.code === 'timeout' && !e.sent);
      cb(null, { on() {}, close() { closed++; } });
    }
    assert.equal(closed, 2);
    const p = open.openRoot(c, { password: PW });
    c.emit('close');
    await assert.rejects(p, code('closed'));
    assert.equal(c.listenerCount('close'), 0);
  });

  it('a command that ends at once: its end is never missed', async () => {
    const d = await device({ env: { PATH: '/nowhere' }, wrap: () => ['/bin/false', []] });
    for (let i = 0; i < 25; i++) await assert.rejects(open.openRoot(await d.connect(), { password: PW, timeoutMs: 3000 }), code('sudo_failed'));
  });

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
    assert.deepEqual(tries.take(1, 'd1', null, 0), { ok: true, left: 1 });
    assert.deepEqual(tries.take(1, 'd1', null, 1000), { ok: true, left: 0 });
    assert.deepEqual(tries.take(1, 'd1', null, 2000), { ok: false, waitMs: tries.PAUSE_MS - 1000 });
    assert.equal(tries.take(1, 'd2', null, 2000).ok, true);
    assert.equal(tries.take(2, 'd1', null, 2000).ok, true);
    assert.equal(tries.take(1, 'd1', null, 1000 + tries.PAUSE_MS).ok, true);
  });
  it('and per account on the device, whoever tries and by whatever entry', () => {
    assert.deepEqual(tries.take(1, 'd1', 'key demo', 0), { ok: true, left: 1 });
    assert.deepEqual(tries.take(2, 'd2', 'key demo', 0), { ok: true, left: 0 });
    assert.equal(tries.take(3, 'd3', 'key demo', 0).ok, false);
    assert.equal(tries.take(3, 'd3', 'key other', 0).ok, true);
    tries.right(2, 'd2', 'key demo');
    assert.deepEqual(tries.take(3, 'd4', 'key demo', 0), { ok: true, left: 1 });
  });
  it('a right one starts anew, one that was not sent does not count', () => {
    tries.take(1, 'd', 'a', 0); tries.right(1, 'd', 'a');
    tries.take(1, 'd', 'a', 0); tries.giveBack(1, 'd', 'a');
    assert.equal(tries._size(), 0);
    assert.deepEqual(tries.take(1, 'd', 'a', 0), { ok: true, left: 1 });
  });
  it('nobody is forgotten because others try', () => {
    tries.take(1, 'd', null, 0); tries.take(1, 'd', null, 0);
    for (let i = 0; i < tries.KEEP_MAX + 10; i++) tries.take(2, 'x' + i, null, 1);
    assert.ok(tries._size() <= tries.KEEP_MAX);
    assert.equal(tries.take(1, 'd', null, 2).ok, false);
    assert.equal(tries.take(5, 'new', null, 2).ok, false, 'full: refused, not forgotten');
    assert.equal(tries.take(5, 'new', null, tries.PAUSE_MS + 5).ok, true);
  });
});
