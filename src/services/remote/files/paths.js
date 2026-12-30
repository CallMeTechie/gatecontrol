'use strict';

// Paths of the file area (docs/feature-ssh-files.md): always absolute, as bytes. A person names an entry by its folder
// and its name; the name may be bytes that are not UTF-8 (base64url of the raw name, `id` of a listed entry).

const { SftpError, MAX_PATH_BYTES } = require('./sftp');

const NAME_MAX = 255;
const SLASH = 0x2f;
// deleting one of these takes the device down: the person has to type the name (the caller asks)
const SYSTEM = new Set(['/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib32', '/lib64', '/media', '/mnt', '/opt', '/proc', '/root', '/run', '/sbin', '/srv', '/sys', '/tmp', '/usr', '/var',
  '/boot/firmware', '/boot/efi', '/usr/bin', '/usr/lib', '/usr/sbin', '/usr/share', '/usr/local', '/etc/ssh', '/etc/systemd', '/var/lib', '/var/log']);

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

/** 'root' ('/': never) | 'system' (type the name) | null — for the real path (real() below). */
function danger(path) {
  const p = absolute(path);
  if (p.length === 1) return 'root';
  return SYSTEM.has(p.toString('latin1')) ? 'system' : null;
}

/** The real path of an entry: links in its folder resolved, the entry itself not (it may be a link). */
async function real(sftp, path) {
  const s = split(path);
  if (!s) return absolute(path);
  return join((await sftp.realpath(s.dir)).raw, s.name);
}

module.exports = { absolute, name, idOf, nameOfId, join, split, isInside, danger, real };
