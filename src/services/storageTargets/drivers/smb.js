'use strict';

// Storage target "NAS über SMB" (kind 'smb'): any Windows share or NAS
// (SMB 2/3), through the `smbclient` of the image (samba-client). One
// smbclient process per operation; its commands go in on stdin (one per
// line — `-c` would split file names at ";"), the file data through a FIFO
// in a private temporary folder (smbclient `put <fifo> …` / `get … <fifo>`),
// so nothing is held in memory or written to the server's disk. The
// password goes into an authentication file (0600) in that folder, never
// onto a command line.
//
// SMB has no ranged read in smbclient: `ranges: false`, a read fetches the
// whole file (the media store keeps a local copy).
//
// `encrypt` (on for new targets): SMB3 encryption required
// (smbclient --client-protection=encrypt, Samba 4.15 and later — the image's
// samba-client is 4.21+). A share that cannot encrypt fails with
// `no_encryption`, never silently in the clear.
//
// config: { host, port, share, folder, username, domain, encrypt } + dial { address, port } (index.js)
// secret: { password }

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { StorageError } = require('../errors');
const { slice } = require('../streams');

const BIN = process.env.GC_SMBCLIENT || 'smbclient';
const OP_TIMEOUT_MS = 60 * 1000;
// how much smbclient may say: an answer, a list of files (about two million)
const SHORT_OUT = 4 * 1024 * 1024;
const LONG_OUT = 256 * 1024 * 1024;

// SMB file names: no " < > | ? * : \ and no control characters
const BAD_SEG_RE = /["<>|?*:\\\u0000-\u001f]/;

function mkfifo(p) {
  return new Promise((resolve, reject) => {
    execFile('mkfifo', ['-m', '600', p], (err) => (err ? reject(new StorageError('failed', 'mkfifo: ' + err.message)) : resolve()));
  });
}

// what smbclient says when encryption is required and the server cannot do it
const NO_ENCRYPTION_RE = /doesn't support SMB3 encryption|server that doesn't support UNIX extensions/i;

/** The arguments that switch on SMB3 encryption (none when `encrypt` is off). */
function encryptArgs(encrypt) { return encrypt ? ['--client-protection=encrypt'] : []; }

/**
 * smbclient's output (stdout + stderr) of a run with encryption required →
 * true when the server cannot encrypt (the text, or NT_STATUS_NOT_SUPPORTED
 * while connecting).
 */
function noEncryption(text, encrypt) {
  if (!encrypt) return false;
  const t = String(text || '');
  return NO_ENCRYPTION_RE.test(t) || (/NT_STATUS_NOT_SUPPORTED/.test(t) && /tree ?connect|do_connect|session setup|negprot|Encryption/i.test(t));
}

/** An NT_STATUS line of smbclient's output → StorageError code. */
function codeOf(status) {
  if (/LOGON_FAILURE|WRONG_PASSWORD|ACCOUNT_(?:DISABLED|LOCKED_OUT|RESTRICTION|EXPIRED)|PASSWORD_(?:EXPIRED|MUST_CHANGE)|NO_SUCH_USER/.test(status)) return 'auth';
  if (/OBJECT_NAME_COLLISION/.test(status)) return 'exists';
  if (/ACCESS_DENIED|MEDIA_WRITE_PROTECTED|SHARING_VIOLATION/.test(status)) return 'denied';
  if (/BAD_NETWORK_NAME|OBJECT_NAME_NOT_FOUND|OBJECT_PATH_NOT_FOUND|NO_SUCH_FILE|NOT_A_DIRECTORY|OBJECT_NAME_INVALID/.test(status)) return 'not_found';
  if (/DISK_FULL|QUOTA_EXCEEDED/.test(status)) return 'full';
  if (/CONNECTION_REFUSED|HOST_UNREACHABLE|NETWORK_UNREACHABLE|IO_TIMEOUT|CONNECTION_(?:RESET|DISCONNECTED)|PORT_UNREACHABLE/.test(status)) return 'unreachable';
  return 'failed';
}

function create(cfg, secret) {
  const dial = cfg.dial || { address: cfg.host, port: cfg.port || 445 };
  const root = String(cfg.folder || '').split('/').filter(Boolean);

  function smbPath(key) {
    const segs = root.concat(String(key).split('/').filter(Boolean));
    for (const s of segs) if (BAD_SEG_RE.test(s)) throw new StorageError('failed', 'a name SMB does not allow');
    return segs.join('\\');
  }

  function q(s) { return `"${s}"`; }

  /**
   * Run smbclient with `commands` (one per line). opts.feed(fifo) / opts.drain(fifo):
   * the data side of a put / get. → { out } (stdout + stderr) or throws StorageError.
   * `allow`: NT_STATUS codes that are no error for this run (a folder that exists).
   * `optional`: lines of extra queries whose failure is no error for this run (their NT_STATUS is not looked at).
   */
  async function run(commands, { feed = null, drain = null, allow = [], optional = null, long = false, within = null } = {}) {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gc-smb-'));
    const authFile = path.join(dir, 'auth');
    const fifo = path.join(dir, 'data');
    let child = null;
    try {
      const lines = [`username=${cfg.username || ''}`, `password=${secret.password || ''}`];
      if (cfg.domain) lines.push(`domain=${cfg.domain}`);
      await fs.promises.writeFile(authFile, lines.join('\n') + '\n', { mode: 0o600 });
      if (feed || drain) await mkfifo(fifo);
      const args = [`//${dial.address}/${cfg.share}`, '-p', String(dial.port || 445), '-A', authFile,
        '--option=client min protocol=SMB2', ...encryptArgs(cfg.encrypt === true), '-t', '60'];
      const out = [];
      child = spawn(BIN, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      let size = 0;
      const keep = (d) => { size += d.length; if (size <= (long ? LONG_OUT : SHORT_OUT)) out.push(d); };
      child.stdout.on('data', keep);
      child.stderr.on('data', keep);
      const exited = new Promise((resolve) => {
        child.on('error', (e) => resolve({ code: -1, err: e }));
        child.on('close', (code) => resolve({ code }));
      });
      const script = commands.map((c) => c.replace(/\$FIFO/g, fifo)).join('\n') + '\nexit\n';
      child.stdin.end(script);
      // the data side: blocks until smbclient opens the FIFO — or until it exits without doing so
      let side = null;
      if (feed) side = feed(fifo);
      else if (drain) side = drain(fifo);
      let cut = false;
      const timer = within ? setTimeout(() => { cut = true; child.kill('SIGKILL'); }, within) : long ? null : setTimeout(() => child.kill('SIGKILL'), OP_TIMEOUT_MS);
      const res = await exited;
      if (timer) clearTimeout(timer);
      if (side) await unblock(fifo, feed ? 'reader' : 'writer', side);
      if (res.err) throw new StorageError('failed', res.err.code === 'ENOENT' ? 'smbclient is not installed' : res.err.message);
      const text = Buffer.concat(out).toString('utf8');
      if (noEncryption(text, cfg.encrypt === true)) throw new StorageError('no_encryption', 'the share cannot encrypt (SMB3)');
      const checked = optional ? text.split('\n').filter((l) => !optional.test(l)).join('\n') : text;
      const statuses = checked.match(/NT_STATUS_[A-Z_]+/g) || [];
      const bad = statuses.find((s) => !allow.includes(s));
      if (bad) throw new StorageError(codeOf(bad), `${bad}`);
      // never half of it: what a list does not name counts as not there
      if (size > (long ? LONG_OUT : SHORT_OUT)) throw new StorageError('protocol', 'smbclient said too much');
      if (cut) return { out: text, side: null, cut };
      if (res.code !== 0) throw new StorageError('failed', `smbclient exited with ${res.code}`);
      return { out: text, side: side ? await side : null };
    } finally {
      if (child && child.exitCode == null) child.kill('SIGKILL');
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * smbclient is gone; when it never opened the FIFO our side still waits in
   * open(): open the other end ourselves (non-blocking) so it returns, then
   * let `side` settle (with an error that the caller ignores).
   */
  async function unblock(fifo, needed, side) {
    let settled = false;
    side.then(() => { settled = true; }, () => { settled = true; });
    await new Promise((r) => setImmediate(r));
    if (settled) return;
    try {
      const flags = needed === 'reader' ? fs.constants.O_RDONLY | fs.constants.O_NONBLOCK : fs.constants.O_WRONLY | fs.constants.O_NONBLOCK;
      const fd = fs.openSync(fifo, flags);
      fs.closeSync(fd);
    } catch { /* the other side is open already */ }
    await side.catch(() => null);
  }

  /** mkdir commands for every folder of `p` (a\b\c → a, a\b), collisions allowed. */
  function mkdirs(p) {
    const segs = p.split('\\').slice(0, -1);
    const cmds = [];
    for (let i = 1; i <= segs.length; i++) cmds.push(`mkdir ${q(segs.slice(0, i).join('\\'))}`);
    return cmds;
  }

  async function put(key, source) {
    const p = smbPath(key);
    let written = 0;
    const feed = (fifo) => new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(fifo);
      const rs = source.open(0, source.length - 1);
      rs.on('data', (c) => { written += c.length; });
      rs.on('error', (e) => { ws.destroy(); reject(e); });
      ws.on('error', (e) => { rs.destroy(); reject(e); });
      ws.on('finish', resolve);
      rs.pipe(ws);
    });
    try {
      await run(mkdirs(p).concat([`put $FIFO ${q(p)}`]), { feed, allow: ['NT_STATUS_OBJECT_NAME_COLLISION'], long: true });
    } catch (e) {
      try { await run([`del ${q(p)}`], { allow: ['NT_STATUS_NO_SUCH_FILE', 'NT_STATUS_OBJECT_NAME_NOT_FOUND'] }); } catch { /* best effort */ }
      throw e;
    }
    if (written !== source.length) {
      try { await run([`del ${q(p)}`]); } catch { /* best effort */ }
      throw new StorageError('length_mismatch', 'not all bytes were sent');
    }
  }

  async function get(key, range) {
    const p = smbPath(key);
    const { PassThrough } = require('node:stream');
    const pass = new PassThrough();
    const drain = (fifo) => new Promise((resolve, reject) => {
      const rs = fs.createReadStream(fifo);
      rs.on('error', reject);
      rs.on('end', resolve);
      // the reader stopped early (a range, a closed connection): close the FIFO so smbclient ends too
      pass.on('close', () => { if (!rs.readableEnded) { rs.destroy(); resolve(); } });
      rs.pipe(pass, { end: false });
    });
    run([`get ${q(p)} $FIFO`], { drain, long: true })
      .then(() => pass.end(), (e) => pass.destroy(e));
    return range ? slice(pass, range.start, range.end) : pass;
  }

  async function head(key) {
    const p = smbPath(key);
    let r;
    // smbclient 4.21+ also asks for the shadow copies of the file and prints e.g.
    // "NT_STATUS_INVALID_DEVICE_REQUEST getting shadow copy data for <name>" on a share without
    // them (most shares) — size and time are there all the same.
    try { r = await run([`allinfo ${q(p)}`], { optional: /^NT_STATUS_[A-Z_]+ getting shadow copy data for / }); } catch (e) {
      if (e.code === 'not_found') return null;
      throw e;
    }
    const size = /stream: \[::\$DATA\], (\d+) bytes/.exec(r.out);
    const wt = /write_time:\s+(.+)/.exec(r.out);
    // something is there, its size is not known
    return { size: size ? Number(size[1]) : null, mtime: wt ? Date.parse(wt[1].trim()) || null : null };
  }

  async function remove(key) {
    const p = smbPath(key);
    try { await run([`del ${q(p)}`]); return true; } catch (e) {
      if (e.code === 'not_found') return false;
      throw e;
    }
  }

  async function move(from, to) {
    const a = smbPath(from);
    const b = smbPath(to);
    const dirs = mkdirs(b);
    if (dirs.length) await run(dirs, { allow: ['NT_STATUS_OBJECT_NAME_COLLISION'] });
    // a collision of the rename itself is an error (the target exists)
    await run([`rename ${q(a)} ${q(b)}`]);
  }

  /** The folder `from` under another name; never over something that is there (`exists`). */
  const moveFolder = move;

  // one line of `ls`: name (may hold spaces), attributes, size, date
  const LS_RE = /^ {2}(.+?)\s+([A-Za-z]*)\s+(\d+)\s+(\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4})\s*$/;

  /**
   * Every file below `prefix` (recurse ls) → [{ key, size, mtime }]; [] with `none` when the folder is missing. Half of a list is an error,
   * never a list: what it does not name counts as not there.
   * max, within (ms): then it stops and `more` of the list says so — only to show how many there are (plugins/mediaFound.js), never to compare.
   */
  async function list(prefix, { max = Infinity, within = null } = {}) {
    const rel = String(prefix || '').replace(/^\/+|\/+$/g, '');
    const start = smbPath(rel);
    let r;
    try {
      r = await run(['recurse ON', 'prompt OFF', `ls ${q((start ? start + '\\' : '') + '*')}`], { long: true, within, allow: ['NT_STATUS_NO_SUCH_FILE'] });
    } catch (e) {
      if (e.code !== 'not_found') throw e;
      const there = (p) => run([`cd ${q(p)}`]).then(() => true, (x) => { if (x.code === 'not_found') return false; throw x; });
      // one of its folders went while it was read
      if (!start || await there(start)) throw new StorageError('failed', 'the list ends early');
      // the share, or the target's own folder in it
      if (root.length ? !(await there(root.join('\\'))) : await run(['ls']).then(() => false)) throw e;
      return Object.assign([], { none: true });
    }
    const rootLen = root.length ? root.join('\\').length + 1 : 0;
    const out = [];
    let cur = start;
    if (r.cut) out.more = true;
    for (const line of r.out.split(/\r?\n/)) {
      if (line.startsWith('\\')) { cur = line.slice(1).trim(); continue; }
      const m = LS_RE.exec(line);
      if (!m) continue;
      const name = m[1].trimEnd();
      if (name === '.' || name === '..' || m[2].includes('D')) continue;
      if (out.length >= max) { out.more = true; break; }
      const full = (cur ? cur + '\\' : '') + name;
      out.push({ key: full.slice(rootLen).split('\\').join('/'), size: Number(m[3]), mtime: Date.parse(m[4]) || null });
    }
    return out;
  }

  async function space() {
    try {
      const r = await run(['du']);
      const m = /(\d+) blocks of size (\d+)\. (\d+) blocks available/.exec(r.out);
      if (!m) return { free: null, total: null };
      return { free: Number(m[3]) * Number(m[2]), total: Number(m[1]) * Number(m[2]) };
    } catch { return { free: null, total: null }; }
  }

  async function prepare() {
    const dirs = [];
    for (let i = 1; i <= root.length; i++) dirs.push(`mkdir ${q(root.slice(0, i).join('\\'))}`);
    await run(dirs.length ? dirs : ['ls'], { allow: ['NT_STATUS_OBJECT_NAME_COLLISION'] });
  }

  return { kind: 'smb', ranges: false, files: true, put, get, head, remove, move, moveFolder, list, space, prepare };
}

module.exports = { create, codeOf, encryptArgs, noEncryption };
