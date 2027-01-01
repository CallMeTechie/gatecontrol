'use strict';

// What is mounted where on the device (Linux: /proc/self/mountinfo, read through SFTP), for the file area
// (docs/feature-ssh-files.md). Deleting a folder must never empty a drive or a second view of another folder (bind
// mount) in it, and a system folder stays one when it is reached through such a second view.

const paths = require('./paths');

const FILE = '/proc/self/mountinfo';
const MAX = 4 * 1024 * 1024;

const unescape = (s) => Buffer.from(s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8) & 0xff)), 'latin1');

/** → [{ dev, root, at, type }] in the order they were mounted | null: the device does not tell (no Linux, no /proc). */
async function read(sftp) {
  const parts = [];
  let size = 0;
  try {
    const h = await sftp.openFile(FILE, 'read');
    try { for await (const d of sftp.contents(h)) { parts.push(d); size += d.length; if (size > MAX) return null; } } finally { await sftp.closeHandle(h).catch(() => {}); }
  } catch (e) { if (sftp.closed) throw e; return null; }
  const out = [];
  for (const line of Buffer.concat(parts).toString('latin1').split('\n')) {
    if (!line) continue;
    const [, , dev, root, at] = line.split(' ');
    // a line nobody understands: better none than half of them
    try { out.push({ dev, root: unescape(root), at: paths.absolute(unescape(at)), type: (/ - (\S+)/.exec(line) || [])[1] || '' }); } catch { return null; }
  }
  return out.length ? out : null;
}

/** Something is mounted at `p` or below. */
const below = (list, p) => list.some((m) => paths.isInside(m.at, p));

/** The mount that holds `p` */
function holder(list, p) {
  let best = null;
  for (const m of list) if (paths.isInside(p, m.at) && (!best || m.at.length >= best.at.length)) best = m;
  return best;
}

const rest = (p, base) => (base.length === 1 ? p : p.subarray(base.length)); // '' or '/…'
const plus = (base, tail) => (base.length === 1 ? (tail.length ? tail : base) : Buffer.concat([base, tail]));

/** Every path the folder `p` has on the device: itself and the ones through other mounts of its file system. */
function names(list, p) {
  const m = holder(list, p);
  if (!m || m.root[0] !== 0x2f) return [p];
  const inner = plus(m.root, rest(p, m.at));
  const out = [p];
  for (const o of list) {
    if (o.dev !== m.dev) continue;
    try { if (paths.isInside(inner, o.root)) out.push(paths.absolute(plus(o.at, rest(inner, o.root)))); } catch { /* no path of a folder (net:[…], a deleted one) */ }
  }
  return out;
}

/** paths.danger() for every name of `p`: 'root' | 'system' | null */
function danger(list, p, also) {
  const all = (list ? names(list, p) : [p]).map((x) => paths.danger(x, also));
  return all.includes('root') ? 'root' : all.find(Boolean) || null;
}

/** Both are reached through the same mount (rename works only within one); null: unknown. */
const same = (list, a, b) => (list ? holder(list, a) === holder(list, b) : null);

module.exports = { read, below, holder, names, danger, same, FILE };
