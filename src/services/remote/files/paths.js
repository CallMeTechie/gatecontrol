'use strict';

// Paths of the file area (docs/feature-ssh-files.md): always absolute, as bytes. A person names an entry by its folder
// and its name; the name may be bytes that are not UTF-8 (base64url of the raw name, `id` of a listed entry).

const { SftpError, MAX_PATH_BYTES } = require('./sftp');

const NAME_MAX = 255;
const SLASH = 0x2f;
// deleting one of these may take the device down: the person has to type the name (the caller asks)
const SYSTEM = new Set(['/dev', '/media', '/mnt', '/opt', '/proc', '/root', '/run', '/srv', '/sys', '/tmp', '/var', '/usr/local', '/var/log']);
// these, and everything that lies directly in them. /bin, /lib … are links to /usr on most devices
const SYSTEM_ALL = new Set(['/bin', '/sbin', '/etc', '/usr', '/boot', '/boot/firmware', '/boot/efi', '/home', '/var/lib', '/etc/ssh', '/etc/systemd',
  ...['/lib', '/lib32', '/lib64', '/libx32'].flatMap((l) => [l, '/usr' + l])]);

// the libraries of the architecture on Debian: /usr/lib/x86_64-linux-gnu, …
const ARCH = /^(?:\/usr)?\/lib\/[a-z0-9_]+-linux-gnu[a-z0-9_]*$/;
const whole = (t) => SYSTEM_ALL.has(t) || ARCH.test(t);

function bytes(v) {
  if (Buffer.isBuffer(v)) return v;
  if (typeof v !== 'string') throw new SftpError('invalid');
  return Buffer.from(v, 'utf8');
}

/** An absolute path without '.', '..', empty parts or a slash at the end → Buffer. */
function absolute(v) {
  const b = bytes(v);
  if (!b.length || b.length > MAX_PATH_BYTES || b[0] !== SLASH || b.includes(0)) throw new SftpError('invalid');
  if (b.length === 1) return b;
  // latin1 keeps every byte one to one
  for (const part of b.toString('latin1').slice(1).split('/')) if (!part || part === '.' || part === '..') throw new SftpError('invalid');
  return b;
}

/** One name a folder can hold → Buffer. */
function name(v) {
  const b = bytes(v);
  if (!b.length || b.length > NAME_MAX || b.includes(SLASH) || b.includes(0) || b.equals(Buffer.from('.')) || b.equals(Buffer.from('..'))) throw new SftpError('invalid');
  return b;
}

function idOf(raw) { return raw.toString('base64url'); }
function nameOfId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{2,400}$/.test(id)) throw new SftpError('invalid');
  const b = Buffer.from(id, 'base64url');
  if (idOf(b) !== id) throw new SftpError('invalid');
  return name(b);
}

function join(dir, n) {
  const d = absolute(dir);
  const p = Buffer.concat([d, ...(d.length === 1 ? [] : [Buffer.from('/')]), name(n)]);
  if (p.length > MAX_PATH_BYTES) throw new SftpError('invalid');
  return p;
}

/** → { dir, name }; of '/' : null */
function split(path) {
  const p = absolute(path);
  if (p.length === 1) return null;
  const i = p.lastIndexOf(SLASH);
  return { dir: i === 0 ? p.subarray(0, 1) : p.subarray(0, i), name: p.subarray(i + 1) };
}

function isInside(path, folder) {
  const p = absolute(path);
  const f = absolute(folder);
  return p.equals(f) || f.length === 1 || (p.length > f.length && p.subarray(0, f.length).equals(f) && p[f.length] === SLASH);
}

/**
 * 'root' ('/': never) | 'system' (type the name) | null — for the real path (real() below). `also`: folders that count
 * as system on this device, with what lies directly in them and every folder above (the gateway: those of GateControl).
 */
function danger(path, also = []) {
  const p = absolute(path);
  if (p.length === 1) return 'root';
  const t = p.toString('latin1');
  const up = t.slice(0, t.lastIndexOf('/')) || '/';
  // .ssh: without it nobody gets in with a key any more, GateControl neither. What lies in it is free
  if (SYSTEM.has(t) || whole(t) || whole(up) || t.endsWith('/.ssh')) return 'system';
  return also.some((f) => isInside(f, p) || split(p).dir.equals(absolute(f))) ? 'system' : null;
}

/** The real path of an entry: links in its folder resolved, the entry itself not (it may be a link). */
async function real(sftp, path) {
  const s = split(path);
  if (!s) return absolute(path);
  return join((await sftp.realpath(s.dir)).raw, s.name);
}

module.exports = { absolute, name, idOf, nameOfId, join, split, isInside, danger, real };
