'use strict';

// Opens SFTP on a connection of ssh2 (docs/feature-ssh-files.md):
//
//   openPlain(client)              the subsystem "sftp", with the rights of the account
//   openRoot(client, { password }) sftp-server through sudo — „Als Administrator“
//   checkRoot(client, { password }) may this account run commands as root, with this password? (keySetup.js)
//
// The command of openRoot is fixed text plus a random mark, nothing of a person or a device is in it. sudo asks with
// that mark as its prompt, and only then the password is written — to the channel, never to a command line. The mark
// stands in the command in another spelling (%% for %) than sudo prints it: a device that shows the command (set -x, a
// ForceCommand that logs) does not look like a question. An account whose sudo asks nothing never gets the password
// into its SFTP stream. A second question ends the attempt; how often a person may try is limited by tries.js.
//
// Both sudo are meant: the one of sudo.ws and sudo-rs (Ubuntu since 25.10). Where they differ was measured; what was
// understood of a refusal hangs on marks and exit codes where that is possible, on a sentence only where it is not.
// What the device prints before the mark (a greeting in a start file) is dropped and goes nowhere.

const crypto = require('node:crypto');
const { Sftp, SftpError } = require('./sftp');

// Debian/Ubuntu, Arch/Alpine, Fedora/RHEL, openSUSE, BSD
const SERVER_PATHS = ['/usr/lib/openssh/sftp-server', '/usr/lib/ssh/sftp-server', '/usr/libexec/openssh/sftp-server', '/usr/libexec/ssh/sftp-server', '/usr/libexec/sftp-server'];
const START_MS = 20000;
const QUIET_MS = 4000; // a question nobody expected: a line without an end, and nothing after it
const HEAD_MAX = 64 * 1024; // of what comes before the mark
const ERR_MAX = 256 * 1024; // the same on stderr, where a device may be talkative
const PASSWORD_MAX = 512;

/** The command that ends in sftp-server; `start` is printed first (or `none` when there is no sftp-server). */
function serverScript(start, none, paths = module.exports._paths || SERVER_PATHS) {
  return `for p in ${paths.join(' ')}; do if [ -x "$p" ]; then echo ${start}; exec "$p"; fi; done; echo ${none}`;
}

/**
 * Open a channel and hand it to `use` within the callback of ssh2: the end of a short command arrives in the same
 * moment and would be lost a tick later. A channel that opens after `timeoutMs` is closed at once.
 * exec: "exec_refused" only when the device says why it opens no channel (ssh2: err.reason; no more sessions allowed). The channel
 * was there and nothing started in it (no room for another process), or it just closed: "exec_failed", which is no answer.
 */
function channel(client, how, arg, timeoutMs, use) {
  return new Promise((resolve, reject) => {
    let late = false;
    const timer = setTimeout(() => { late = true; reject(new SftpError('timeout')); }, timeoutMs);
    const lost = () => { clearTimeout(timer); reject(new SftpError('closed')); };
    client.once('close', lost);
    const done = () => { clearTimeout(timer); client.removeListener('close', lost); };
    try {
      client[how](arg, (err, ch) => {
        done();
        if (late) { if (ch) { ch.on('error', () => {}); try { ch.close(); } catch { /* closed */ } } return; }
        if (err) reject(new SftpError(how === 'subsys' ? 'no_sftp' : Number.isInteger(err.reason) ? 'exec_refused' : 'exec_failed')); else resolve(use(ch));
      });
    } catch { done(); reject(new SftpError('closed')); }
  });
}

/**
 * SFTP with the rights of the account → Sftp. No subsystem (switched off on the device): "no_sftp" — then it stays off,
 * no other way in is tried. A greeting in a start file of the account that disturbs the subsystem: once more through a
 * command with a mark, where it does no harm.
 */
async function openPlain(client, { timeoutMs = START_MS } = {}) {
  try { return await channel(client, 'subsys', 'sftp', timeoutMs, (ch) => Sftp.open(ch, { timeoutMs })); } catch (e) {
    if (e.code !== 'protocol') throw e;
  }
  const id = crypto.randomBytes(12).toString('hex');
  return channel(client, 'exec', `/bin/sh -c '${serverScript(`GC-START-${id}`, `GC-NONE-${id}`)}'`, timeoutMs, (ch) => begin(ch, { id, timeoutMs }));
}

/**
 * SFTP as root through sudo → { sftp, asked } (`asked`: sudo wanted the password). Errors (SftpError.code):
 *   password_needed   sudo wants a password and there is none
 *   password_wrong    refused                            second_factor     something else is asked (a code, a new password)
 *   no_sudo           the account may not use sudo       sudo_limited      sudo allows other commands only
 *   account_locked    the device says so, or refuses without a question
 *   sudo_tty          sudo only in a terminal            sudo_missing      no sudo on the device
 *   no_sftp           no sftp-server on the device       sudo_failed | timeout | closed | exec_refused | exec_failed
 * err.sent: true — the password was written before it failed. Then the device may have counted a wrong login.
 */
async function openRoot(client, o) {
  const r = await throughSudo(client, o, serverScript, (ch, timeoutMs, head) => Sftp.open(ch, { timeoutMs, head }));
  return { sftp: r.result, asked: r.asked };
}

/** The same start of sudo, the same errors, and then nothing → { asked } */
async function checkRoot(client, o) {
  const { asked } = await throughSudo(client, o, (start) => `echo ${start}`, (ch) => { ch.on('error', () => {}); ch.close(); });
  return { asked };
}

/** The same without sudo, on a connection that is root's own (account.js) → { result } */
async function direct(client, { timeoutMs = START_MS } = {}, script, use) {
  const id = crypto.randomBytes(12).toString('hex');
  return { result: await channel(client, 'exec', `/bin/sh -c '${script(`GC-START-${id}`, `GC-NONE-${id}`)}'`, timeoutMs, (ch) => begin(ch, { id, timeoutMs, use, classify: () => 'protocol' })) }; // ended without a mark: nobody said why
}

async function throughSudo(client, { password = null, timeoutMs = START_MS, quietMs = QUIET_MS } = {}, script, use) {
  let secret = null;
  if (password != null) {
    // one line: a line break would answer a second question as well
    // a Buffer belongs to the caller, who overwrites it when it is not needed any more; the copy here goes with the answer
    if (typeof password !== 'string' && !Buffer.isBuffer(password)) throw new SftpError('invalid');
    secret = Buffer.concat([Buffer.from(password), Buffer.from('\n')]);
    if (secret.length < 2 || secret.length > PASSWORD_MAX + 1 || [0, 10, 13].some((c) => secret.subarray(0, -1).includes(c))) { secret.fill(0); throw new SftpError('invalid'); }
  }
  const given = secret != null;
  let asked = false;
  const id = crypto.randomBytes(12).toString('hex');
  // env: works in csh as well. -k: no remembered sudo login is used or left behind. LC_ALL=C: messages in English.
  // SUDO_PROMPT, not -p: with -p the classic sudo puts the prompt in the place of every question, also the one for a code.
  // Without a password -n: sudo says so without asking. A question broken off counts as a failed login on the device
  const command = `env LC_ALL=C ${given ? `SUDO_PROMPT=GC-PASS-%%${id}: sudo -k -S` : 'sudo -k -n'} -- /bin/sh -c '${script(`GC-START-${id}`, `GC-NONE-${id}`)}'`;
  try {
    const result = await channel(client, 'exec', command, timeoutMs, (ch) => begin(ch, {
      id, timeoutMs, quietMs, use,
      classify: (text, code) => sudoError(text, code, given, asked),
      unexpected: (ownWay) => new SftpError(ownWay && !asked ? 'sudo_failed' : 'second_factor'),
      onQuestion(isPassword) {
        if (!isPassword) throw new SftpError('second_factor');
        if (asked) throw new SftpError('password_wrong');
        asked = true;
        const sent = secret;
        secret = null;
        ch.write(sent, () => sent.fill(0));
        ch.once('close', () => sent.fill(0)); // it never went out
      },
    }));
    return { result, asked };
  } catch (e) {
    if (asked) e.sent = true;
    throw e;
  } finally { if (secret) secret.fill(0); secret = null; }
}

/**
 * Why sudo ended without starting anything; its text goes no further than this function. What is not understood:
 * without a password "password_needed" (the next try tells more), with one "sudo_failed".
 */
function sudoError(text, code, given, sent) {
  if (/account\b.{0,60}\blocked/i.test(text)) return 'account_locked';
  if (/must have a tty/i.test(text)) return 'sudo_tty';
  // sudo-rs has one sentence for both, before it asks for anything
  if (/not in the sudoers|not allowed to run sudo|may not run sudo|afraid I can't do that/i.test(text)) return 'no_sudo';
  if (/not allowed to execute|may not run/i.test(text)) return 'sudo_limited';
  if (code === 127) return 'sudo_missing';
  if (!given) return code === 1 ? 'password_needed' : 'sudo_failed';
  if (!/incorrect|try again|PAM error: (permission denied|authentication)|authentication fail/i.test(text)) return 'sudo_failed';
  return sent ? 'password_wrong' : 'account_locked'; // refused as wrong though nothing was typed: a lock before the question
}

/** Is this question for the password of the account — not for a one-time one, nor for a new one? */
function asksPassword(q) { return /password/i.test(q) && !/new|current|retype|one.?time|\botp\b/i.test(q); }

/**
 * Looks for the question of sudo in what arrives on stderr, piece by piece → 'none' | 'password' | 'other'. Printed by
 *   sudo      GC-PASS-%<id>:                      instead of "Password:", and nothing behind it; another question comes as it
 *                                                 is (unless the sudoers say passprompt_override: then it looks the same)
 *   sudo-rs   [sudo: GC-PASS-%<id>:] Password:    before every hidden question, also one for a code; up to 0.2.8 with %%.
 *                                                 That is how the command spells it, so only in this frame it is a question
 */
function questions(id) {
  const mark = `GC-PASS-%${id}:`;
  const old = `[sudo: GC-PASS-%%${id}:]`;
  let line = ''; // the last line so far, behind the last question
  return {
    next(piece) {
      line += piece;
      if (line.includes(old)) line = line.replace(old, `[sudo: ${mark}]`);
      const at = line.indexOf(mark);
      if (at < 0) { line = line.slice(line.lastIndexOf('\n') + 1).slice(-4096); return 'none'; }
      const behind = line.slice(at + mark.length);
      if (!/\[sudo: $/.test(line.slice(0, at))) {
        line = '';
        return behind.trim() ? this.next(behind) : 'password'; // with something behind it: shown, not asked
      }
      const m = /^\] ([^\n]{0,300}):\s*$/.exec(behind);
      // not whole yet; should it stay so, waiting() is true. One that goes on and on is none of a password
      if (!m) return behind.length > 400 ? 'other' : 'none';
      line = '';
      return asksPassword(m[1]) ? 'password' : 'other';
    },
    waiting: () => /[^\s][ \t]*$/.test(line) && (line.includes(mark) || /[:?>\]][ \t]*$/.test(line)),
    // sudo asks for the password, but not with our mark (sudo-rs before 0.2.8): nothing to answer
    ownWay: () => asksPassword(line.slice(line.lastIndexOf('\n') + 1)),
  };
}

/** Wait for the start mark on a new channel, then `use` it: speak SFTP → Sftp. */
function begin(ch, { id, timeoutMs, use = (c, ms, head) => Sftp.open(c, { timeoutMs: ms, head }), quietMs = 0, onQuestion = null, unexpected = () => new SftpError('second_factor'), classify = () => 'no_sftp' }) {
  return new Promise((resolve, reject) => {
    const start = Buffer.from(`GC-START-${id}\n`);
    const none = Buffer.from(`GC-NONE-${id}\n`);
    const ask = questions(id);
    let out = Buffer.alloc(0);
    let text = '';
    let said = 0;
    let exit = null;
    let quiet = null;
    const timer = setTimeout(() => end(new SftpError('timeout')), timeoutMs);
    function end(e, head) {
      clearTimeout(timer);
      clearTimeout(quiet);
      ch.removeListener('data', onOut);
      ch.stderr.removeListener('data', onErr);
      ch.removeListener('exit', onExit);
      ch.removeListener('close', onClose);
      if (!e) { resolve(use(ch, timeoutMs, head)); ch.removeListener('error', onError); return; }
      try { ch.close(); } catch { /* closed */ }
      reject(e); // the listener for errors stays: the channel is still closing
    }
    function onOut(d) {
      out = Buffer.concat([out, d]);
      const at = out.indexOf(start);
      if (at >= 0) { end(null, out.subarray(at + start.length)); return; }
      if (out.includes(none)) { end(new SftpError('no_sftp')); return; }
      if (out.length > HEAD_MAX) end(new SftpError('protocol'));
    }
    function onErr(d) {
      said += d.length;
      if (said > ERR_MAX) { end(new SftpError('protocol')); return; }
      const piece = d.toString('latin1');
      text = (text + piece).slice(-8192);
      if (!onQuestion) return;
      clearTimeout(quiet);
      const q = ask.next(piece);
      if (q !== 'none') { try { onQuestion(q === 'password'); } catch (e) { end(e); } return; }
      if (ask.waiting()) quiet = setTimeout(() => end(unexpected(ask.ownWay())), quietMs);
    }
    function onExit(code) { exit = code; }
    // no exit code: not sudo ended, the connection did
    function onClose() { end(new SftpError(exit == null ? 'closed' : classify(text, exit))); }
    function onError() { end(new SftpError('closed')); }
    ch.on('data', onOut);
    ch.stderr.on('data', onErr);
    ch.on('exit', onExit);
    ch.on('close', onClose);
    ch.on('error', onError);
    ch.stderr.on('error', () => {});
  });
}

module.exports = { openPlain, openRoot, checkRoot, SERVER_PATHS, _paths: null, _questions: questions, _throughSudo: throughSudo, _direct: direct };
