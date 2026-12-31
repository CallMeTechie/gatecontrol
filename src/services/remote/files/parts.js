'use strict';

// What uploads and copies are made in (.gc-<id>.part, a file or a folder): which of them are under way, and removing what was left behind.

const paths = require('./paths');
const { removeTree } = require('./tree');

const PART_RE = /^\.gc-([0-9a-f]{24})\.part$/;
const PART_AGE_MS = 24 * 60 * 60 * 1000;

const running = new Map(); // id → the upload: { busy, used }

const alive = (u, now) => u.busy || now - u.used < PART_AGE_MS;

function add(u) {
  const now = Date.now();
  for (const [id, x] of running) if (!alive(x, now)) running.delete(id); // given up without a word
  running.set(u.id, u);
}

const isPart = (e) => e.utf8 && PART_RE.test(e.name);

/** A listed part nobody goes on with: a day old by the clock of the device, and not one of an upload under way here. */
function stale(e, now) {
  const u = running.get(PART_RE.exec(e.name)[1]);
  if (u && alive(u, Date.now())) return false;
  return (e.attrs.type === 'file' || e.attrs.type === 'dir' || e.attrs.type === 'link') && e.attrs.mtime != null && now - e.attrs.mtime * 1000 > PART_AGE_MS;
}

/** Remove the ones left behind in the folder `dir`. */
async function sweepParts(sftp, dir, now) {
  for (const e of (await sftp.list(dir)).entries) if (isPart(e) && stale(e, now)) await removeTree(sftp, paths.join(dir, e.raw)).catch(() => {});
}

module.exports = { add, done: (u) => running.delete(u.id), isPart, stale, sweepParts };
