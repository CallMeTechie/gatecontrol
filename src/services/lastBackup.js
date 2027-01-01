'use strict';

// The newest backup of this server, and what is known about exactly that one: whether it lies at a storage target, and whether it was
// read back from there. „Checked“ is never said about another one.

const { getDb } = require('../db/connection');

/** From this age on a backup is an old one: before an update it is said. */
const OLD_MS = 24 * 3600 * 1000;

const detail = (r) => { try { return JSON.parse(r.last_verify_detail) || {}; } catch { return {}; } };

/** The check of this one found that it cannot be read → the word for it, or null. An older result does not name the archive: then by the times. */
function badOne(targets, archive, f) {
  for (const t of targets) {
    const d = detail(t);
    const word = t.last_verify_status === 'failed' && { CORRUPT: 'damaged', DECRYPT_FAILED: 'passphrase' }[d.code];
    if (!word || !archive) continue;
    if (d.file ? d.file === archive : t.last_status === 'ok' && Date.parse(t.last_run_at) >= Date.parse(f.created) && Date.parse(t.last_verify_at) >= Date.parse(t.last_run_at)) return word;
  }
  return null;
}

/** → { file, created, size, missing: [name], state: 'complete' | 'partly' | 'damaged' | 'passphrase' | 'unchecked' | 'only_here' } | null when there is none */
async function last() {
  const f = await require('./autobackup').latestBackupInfo();
  if (!f) return null;
  const archive = require('./offsite').remoteNameFor(f.filename);
  const targets = getDb().prepare('SELECT enabled, last_run_at, last_status, last_verify_at, last_verify_status, last_verify_detail FROM backup_targets ORDER BY id').all();
  const read = archive ? targets.map((t) => ({ ...detail(t), status: t.last_verify_status })).find((d) => d.file === archive && ['ok', 'warning'].includes(d.status)) : null;
  const bad = read ? null : badOne(targets, archive, f);
  const missing = (f.incomplete || []).map((p) => p.name || p.id);
  const there = targets.some((t) => t.enabled === 1 && t.last_status === 'ok' && Date.parse(t.last_run_at) >= Date.parse(f.created));
  return { file: f.filename, created: f.created, size: f.size, missing, state: read ? (missing.length || (read.plugins_incomplete || []).length ? 'partly' : 'complete') : bad ? bad : there ? 'unchecked' : 'only_here' };
}

const ageOf = (b, now = Date.now()) => Math.max(0, now - Date.parse(b.created));

module.exports = { OLD_MS, last, ageOf };
