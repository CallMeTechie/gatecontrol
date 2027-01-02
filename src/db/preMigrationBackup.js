'use strict';

// Pre-migration database snapshot (docs/feature-release-b.md §4).
//
// Before the migration runner applies pending migrations to an existing
// database file, it takes a consistent copy with `VACUUM INTO` (reads the
// WAL too, no lock gymnastics) into
//   <dataDir>/backups/pre-migration/gatecontrol-v<from>-v<to>-<ts>.db
// where <dataDir> is the directory of the database file (/data in the image).
// Files are 0600, the directory 0700; the newest KEEP files survive.
//
// A failed snapshot aborts the start: the runner throws, the health check
// never goes green and update.sh rolls the image back — better than migrating
// a database nobody can go back to. Emergency exit for an admin who knows
// what they are doing: GC_SKIP_PRE_MIGRATION_BACKUP=1.
//
// The same copy is taken before a backup is restored (snapshotBeforeRestore, services/backup.js):
//   …/pre-migration/gatecontrol-restore-v<schema>-<ts>.db, the newest KEEP of these as well.
//
// Kept free of app services (settings, logger config beyond the shared
// logger): it runs from src/bin/export-caddy-config.js in the entrypoint too.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ensurePrivateDir, PRIVATE_FILE_MODE } = require('../utils/fileModes');

const KEEP = 3;
const NAME_RE = /^gatecontrol-v(\d{1,6})-v(\d{1,6})-(\d{8}-\d{6})\.db$/;
const RESTORE_RE = /^gatecontrol-restore-v(\d{1,6})-(\d{8}-\d{6})\.db$/;
const PARTIAL_RE = /^\.gatecontrol-(?:restore|v\d{1,6})-v\d{1,6}-\d{8}-\d{6}\.db\.[0-9a-f]{12}\.partial$/;

function isFileDb(dbPath) {
  return typeof dbPath === 'string' && dbPath !== '' && dbPath !== ':memory:' && !dbPath.startsWith('file:');
}

function preMigrationDir(dbPath) {
  return path.join(path.dirname(path.resolve(dbPath)), 'backups', 'pre-migration');
}

function utcStamp(date = new Date()) {
  const iso = date.toISOString(); // 2026-09-14T03:15:00.000Z
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

function stampToIso(ts) {
  return `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T${ts.slice(9, 11)}:${ts.slice(11, 13)}:${ts.slice(13, 15)}.000Z`;
}

/**
 * @param {string} name
 * @returns {null|{kind:string,from_version:number,to_version:number,created_at:string}} kind: 'update' | 'restore'
 */
function parseName(name) {
  if (typeof name !== 'string') return null;
  const r = RESTORE_RE.exec(name);
  if (r) return { kind: 'restore', from_version: Number(r[1]), to_version: Number(r[1]), created_at: stampToIso(r[2]) };
  const m = NAME_RE.exec(name);
  if (!m) return null;
  return { kind: 'update', from_version: Number(m[1]), to_version: Number(m[2]), created_at: stampToIso(m[3]) };
}

/**
 * Snapshots in the directory, newest first.
 * @param {string} dbPath
 */
function listSnapshots(dbPath) {
  if (!isFileDb(dbPath)) return [];
  const dir = preMigrationDir(dbPath);
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    const meta = parseName(name);
    if (!meta) continue;
    let st;
    try { st = fs.lstatSync(path.join(dir, name)); } catch { continue; }
    if (!st.isFile()) continue;
    out.push({ name, size: st.size, ...meta });
  }
  // Timestamp in the name first, then name (same second: higher to_version last applied).
  out.sort((a, b) => (b.created_at.localeCompare(a.created_at)) || b.name.localeCompare(a.name));
  return out;
}

/**
 * Absolute path of a snapshot for download or removal, or null. The name asked for is only compared: the path is made of the name
 * read from the directory itself (listSnapshots: strict names, regular files only).
 */
function snapshotPath(dbPath, name) {
  const found = listSnapshots(dbPath).find((f) => f.name === name);
  return found ? path.join(preMigrationDir(dbPath), found.name) : null;
}

function prune(dir, keep, logger, kind = 'update', made = null) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  // Leftovers of an interrupted snapshot (crash mid-VACUUM).
  for (const n of names) {
    if (PARTIAL_RE.test(n)) { try { fs.unlinkSync(path.join(dir, n)); } catch { /* best effort */ } }
  }
  const snaps = names.map((n) => ({ n, m: parseName(n) })).filter((x) => x.m && x.m.kind === kind)
    .sort((a, b) => (b.n === made) - (a.n === made) || b.m.created_at.localeCompare(a.m.created_at) || b.n.localeCompare(a.n));
  for (const s of snaps.slice(keep)) {
    try {
      fs.unlinkSync(path.join(dir, s.n));
      if (logger) logger.info({ file: s.n }, 'Old pre-migration backup removed');
    } catch (err) {
      if (logger) logger.warn({ file: s.n, err: err.message }, 'Could not remove old pre-migration backup');
    }
  }
}

// Never part of a copy: the conversations with the assistant (docs/feature-ki-assistent.md "Verlauf") and its plans
// (docs/feature-ki-assistent-plaene.md: an open plan must not come back with an old database).
// … and what it noticed, its orders and reports (docs/feature-ki-assistent-beobachten.md).
// … and the accesses for Claude Code with their requests (docs/feature-mcp.md): an old database must not switch one on.
// … and the keys of the VPN services (services/serviceKeys.js): a replaced or revoked one must not come back.
const LEFT_OUT = ['client_service_keys', 'mcp_cloud_tokens', 'mcp_cloud_codes', 'mcp_cloud_links', 'mcp_cloud', 'mcp_grants', 'mcp_device_since', 'mcp_freed_names', 'mcp_actions', 'mcp_web', 'mcp_tokens', 'mcp_reads', 'mcp_agents', 'mcp_request_steps', 'mcp_requests', 'mcp_accesses', 'mcp_marks', 'mcp_factors', 'assistant_observations', 'assistant_watch_events', 'assistant_watch_mutes', 'assistant_watch_memory', 'assistant_orders', 'assistant_reports', 'assistant_runs', 'assistant_conversations', 'assistant_plan_events', 'assistant_plan_steps', 'assistant_plans'];

/** Empty those tables in the copy (only when they hold anything), without a trace left in its free pages. */
function dropPrivateHistory(db, copyPath) {
  const filled = LEFT_OUT.filter((t) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) && db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get());
  if (!filled.length) return;
  const copy = new (require('better-sqlite3'))(copyPath);
  try {
    copy.pragma('journal_mode = DELETE');
    copy.pragma('secure_delete = ON');
    copy.pragma('foreign_keys = OFF');
    for (const t of filled) copy.prepare(`DELETE FROM ${t}`).run();
  } finally { copy.close(); }
}

/**
 * Take the snapshot. Throws (with an operator-facing message) on failure.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {object} opts
 * @param {string} opts.dbPath
 * @param {number} opts.fromVersion  highest applied migration (0 = none)
 * @param {number} opts.toVersion    highest pending migration
 * @param {object} [opts.logger]
 * @param {Date}   [opts.now]
 * @returns {null|{name:string,path:string,size:number}}
 */
function snapshotBeforeMigrations(db, { dbPath, fromVersion, toVersion, logger, now } = {}) {
  if (!isFileDb(dbPath)) return null;
  if (process.env.GC_SKIP_PRE_MIGRATION_BACKUP === '1') {
    if (logger) logger.warn({ fromVersion, toVersion }, 'GC_SKIP_PRE_MIGRATION_BACKUP=1 — migrating WITHOUT a pre-migration database backup');
    return null;
  }
  const dir = preMigrationDir(dbPath);
  const name = `gatecontrol-v${Number(fromVersion) || 0}-v${Number(toVersion) || 0}-${utcStamp(now)}.db`;
  const finalPath = path.join(dir, name);
  const tmpPath = path.join(dir, `.${name}.${crypto.randomBytes(6).toString('hex')}.partial`);
  try {
    ensurePrivateDir(dir);
    // VACUUM INTO accepts an existing EMPTY file and keeps its mode → the copy
    // is owner-only from the first byte (SQLite would create it 0644).
    fs.closeSync(fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, PRIVATE_FILE_MODE));
    db.prepare('VACUUM INTO ?').run(tmpPath);
    dropPrivateHistory(db, tmpPath);
    fs.chmodSync(tmpPath, PRIVATE_FILE_MODE);
    fs.renameSync(tmpPath, finalPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* not created */ }
    const e = new Error(
      `Pre-migration database backup failed (${err.code || 'error'}: ${err.message}). ` +
      `Start aborted so that migrations v${fromVersion}→v${toVersion} do not run without a way back. ` +
      `Check free disk space and permissions of ${dir}. To start anyway WITHOUT a backup, set GC_SKIP_PRE_MIGRATION_BACKUP=1.`
    );
    e.code = 'PRE_MIGRATION_BACKUP_FAILED';
    e.cause = err;
    throw e;
  }
  const size = fs.statSync(finalPath).size;
  if (logger) logger.info({ file: finalPath, size, fromVersion, toVersion }, 'Pre-migration database backup written');
  prune(dir, KEEP, logger);
  return { name, path: finalPath, size };
}

/**
 * The same before a backup goes in: in steps, for the server is running (`db.backup`). Throws { code: 'copy_failed' | 'no_space' },
 * then nothing is restored. → null without a database file. The older ones go only after the restore (pruneRestores): one that fails
 * takes its copy away again (removeSnapshot) and pushes none out.
 */
async function snapshotBeforeRestore(db, { logger, now } = {}) {
  const dbPath = db.name;
  if (!isFileDb(dbPath)) return null;
  const dir = preMigrationDir(dbPath);
  const version = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM migration_history').get().v;
  // never over one that is there
  let at = now || new Date();
  let name = `gatecontrol-restore-v${version}-${utcStamp(at)}.db`;
  while (fs.existsSync(path.join(dir, name))) { at = new Date(at.getTime() + 1000); name = `gatecontrol-restore-v${version}-${utcStamp(at)}.db`; }
  const finalPath = path.join(dir, name);
  const tmpPath = path.join(dir, `.${name}.${crypto.randomBytes(6).toString('hex')}.partial`);
  try {
    ensurePrivateDir(dir);
    const need = db.pragma('page_count', { simple: true }) * db.pragma('page_size', { simple: true }) + 64 * 1024 * 1024;
    let free = null;
    try { const st = await fs.promises.statfs(dir); free = Number(st.bavail) * Number(st.bsize); } catch { /* not known: the copy tells */ }
    if (free !== null && free < need) throw Object.assign(new Error(`not enough free disk space: ${need} bytes needed, ${free} free`), { code: 'no_space' });
    fs.closeSync(fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, PRIVATE_FILE_MODE));
    let last = Infinity;
    let restarts = 0;
    // somebody writes all the time: after a few new beginnings the rest in one piece
    await db.backup(tmpPath, { progress: ({ remainingPages }) => { if (remainingPages > last) restarts++; last = remainingPages; return restarts >= 5 ? 0x7fffffff : 1000; } });
    dropPrivateHistory(db, tmpPath);
    fs.chmodSync(tmpPath, PRIVATE_FILE_MODE);
    try {
      fs.linkSync(tmpPath, finalPath); // fails when somebody else has the name by now
      fs.unlinkSync(tmpPath);
    } catch (err) {
      // a disk without hard links (exFAT, some network shares): only one restore runs at a time, so a look is enough
      if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'].includes(err.code) || fs.existsSync(finalPath)) throw err;
      fs.renameSync(tmpPath, finalPath);
    }
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* not created */ }
    throw Object.assign(new Error(`copy of the database before the restore failed: ${err.message}`), { code: err.code === 'no_space' || err.code === 'ENOSPC' || err.code === 'SQLITE_FULL' ? 'no_space' : 'copy_failed', cause: err });
  }
  const size = fs.statSync(finalPath).size;
  if (logger) logger.info({ file: finalPath, size }, 'Database copy before a restore written');
  return { name, path: finalPath, size };
}
/** The newest KEEP copies before a restore stay, and the one just made in any case: the clock may have been set back. */
function pruneRestores(dbPath, { logger, made } = {}) { if (isFileDb(dbPath)) prune(preMigrationDir(dbPath), KEEP, logger, 'restore', made); }
/** → false when there is none of that name */
function removeSnapshot(dbPath, name) {
  const p = snapshotPath(dbPath, name);
  if (!p) return false;
  fs.unlinkSync(p);
  return true;
}

module.exports = {
  KEEP,
  NAME_RE,
  preMigrationDir,
  parseName,
  listSnapshots,
  snapshotPath,
  snapshotBeforeMigrations,
  snapshotBeforeRestore,
  pruneRestores,
  removeSnapshot,
  _utcStamp: utcStamp,
};
