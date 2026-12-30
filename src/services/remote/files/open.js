'use strict';

// Opens SFTP on a connection of ssh2 (docs/feature-ssh-files.md):
//
//   openPlain(client)              the subsystem "sftp", with the rights of the account
//   openRoot(client, { password }) sftp-server through sudo — „Als Administrator“
//
// The command of openRoot is fixed text plus a random mark, nothing of a person or a device is in it. sudo asks with
// that mark as its prompt, and only then the password is written — to the channel, never to a command line. An account
// whose sudo asks nothing never gets the password into its SFTP stream. A second prompt ends the attempt: exactly one
// try per call; how often a person may try is the caller's to limit (tries.js).
//
// What the device prints before the mark (a greeting in a start file) is dropped and goes nowhere.

const crypto = require('node:crypto');
const { Sftp, SftpError } = require('./sftp');

// Debian/Ubuntu, Arch/Alpine, Fedora/RHEL, openSUSE, BSD
const SERVER_PATHS = ['/usr/lib/openssh/sftp-server', '/usr/lib/ssh/sftp-server', '/usr/libexec/openssh/sftp-server', '/usr/libexec/ssh/sftp-server', '/usr/libexec/sftp-server'];
const START_MS = 20000;
const HEAD_MAX = 64 * 1024; // of what comes before the mark
const PASSWORD_MAX = 512;

/** The command that ends in sftp-server; `start` is printed first (or `none` when there is no sftp-server). */
function serverScript(start, none, paths = module.exports._paths || SERVER_PATHS) {
  return `for p in ${paths.join(' ')}; do if [ -x "$p" ]; then echo ${start}; exec "$p"; fi; done; echo ${none}`;
}

function channel(client, how, arg) {
  return new Promise((resolve, reject) => {
    try {
      client[how](arg, (err, ch) => { if (err) reject(new SftpError(how === 'subsys' ? 'no_sftp' : 'exec_refused')); else resolve(ch); });
    } catch { reject(new SftpError('closed')); }
  });
}

/**
 * SFTP with the rights of the account → Sftp. No subsystem (switched off on the device): "no_sftp" — then it stays off,
 * no other way in is tried. A greeting in a start file of the account that disturbs the subsystem: once more through a
 * command with a mark, where it does no harm.
 */
async function openPlain(client, { timeoutMs = START_MS } = {}) {
  const ch = await channel(client, 'subsys', 'sftp');
  try { return await Sftp.open(ch, { timeoutMs }); } catch (e) {
    if (e.code !== 'protocol') throw e;
  }
  const { stream, head } = await marked(client, (start, none) => `/bin/sh -c '${serverScript(start, none)}'`, { timeoutMs });
  return Sftp.open(stream, { timeoutMs, head });
}

/**
 * SFTP as root through sudo → { sftp, asked } (`asked`: sudo wanted the password). Errors (SftpError.code):
 *   password_needed   sudo asks and there is none        password_wrong   refused
 *   second_factor     sudo asks for something more        no_sudo          the account may not use sudo
 *   sudo_limited      sudo allows other commands only     sudo_tty         sudo only in a terminal (requiretty)
 *   sudo_missing      no sudo on the device               no_sftp          no sftp-server on the device
 *   sudo_failed | timeout | closed
 */
async function openRoot(client, { password = null, timeoutMs = START_MS } = {}) {
  let secret = null;
  if (password != null) {
    // one line: a line break would answer a second question as well
    if (typeof password !== 'string' || !password || Buffer.byteLength(password) > PASSWORD_MAX || /[\r\n\0]/.test(password)) throw new SftpError('invalid');
    secret = password;
  }
  let asked = false;
  const { stream, head } = await marked(client, (start, none, prompt) =>
    // -k: no remembered sudo login is used or left behind; LC_ALL=C: the messages below in English.
    // Without a password -n: sudo says so without asking. A question broken off counts as a failed login on the device
    `LC_ALL=C sudo -k ${secret == null ? '-n' : `-S -p ${prompt}`} -- /bin/sh -c '${serverScript(start, none)}'`, {
    timeoutMs,
    classify: (err, code) => sudoError(err, code, asked),
    onPrompt(ch, n, err) {
      if (n > 1) throw new SftpError(/try again/i.test(err) ? 'password_wrong' : 'second_factor');
      asked = true;
      ch.write(secret + '\n');
      secret = null;
    },
  }).finally(() => { secret = null; });
  return { sftp: await Sftp.open(stream, { timeoutMs, head }), asked };
}

/** What sudo said when it ended without starting anything (its text goes no further than this function). */
function sudoError(err, code, asked) {
  if (/must have a tty/i.test(err)) return 'sudo_tty';
  if (/not in the sudoers|not allowed to run sudo|may not run sudo/i.test(err)) return 'no_sudo';
  if (/not allowed to execute/i.test(err)) return 'sudo_limited';
  if (code === 127) return 'sudo_missing';
  if (!asked && /a password is required/i.test(err)) return 'password_needed';
  if (/incorrect password|try again/i.test(err)) return 'password_wrong';
  return 'sudo_failed';
}

/** Run a command that prints a mark and then speaks SFTP → { stream, head } — head: the bytes behind the mark. */
async function marked(client, build, { timeoutMs, onPrompt = null, classify = () => 'no_sftp' }) {
  const id = crypto.randomBytes(12).toString('hex');
  const start = `GC-START-${id}`;
  const none = `GC-NONE-${id}`;
  const prompt = `GC-PASS-${id}:`;
  const ch = await channel(client, 'exec', build(start, none, prompt));
  return new Promise((resolve, reject) => {
    let out = Buffer.alloc(0);
    let err = '';
    let prompts = 0;
    let exit = null;
    const timer = setTimeout(() => end(new SftpError('timeout')), timeoutMs);
    const quiet = () => {};
    function end(e, v) {
      clearTimeout(timer);
      ch.removeListener('data', onOut);
      ch.stderr.removeListener('data', onErr);
      ch.removeListener('exit', onExit);
      ch.removeListener('close', onClose);
      if (!e) { ch.pause(); ch.removeListener('error', onError); resolve(v); return; }
      try { ch.close(); } catch { /* closed */ }
      reject(e);
    }
    function onOut(d) {
      out = Buffer.concat([out, d]);
      const at = out.indexOf(start + '\n');
      if (at >= 0) { end(null, { stream: ch, head: out.subarray(at + start.length + 1) }); return; }
      if (out.includes(none + '\n')) { end(new SftpError('no_sftp')); return; }
      if (out.length > HEAD_MAX) end(new SftpError('protocol'));
    }
    function onErr(d) {
      err = (err + d.toString('utf8')).slice(-8192);
      const n = err.split(prompt).length - 1;
      while (onPrompt && prompts < n) {
        prompts++;
        try { onPrompt(ch, prompts, err); } catch (e) { end(e); return; }
      }
    }
    function onExit(code) { exit = code; }
    function onClose() { end(new SftpError(classify(err, exit))); }
    function onError() { end(new SftpError('closed')); }
    ch.on('data', onOut);
    ch.stderr.on('data', onErr);
    ch.on('exit', onExit);
    ch.on('close', onClose);
    ch.on('error', onError);
    ch.stderr.on('error', quiet);
  });
}

module.exports = { openPlain, openRoot, SERVER_PATHS, _paths: null };
