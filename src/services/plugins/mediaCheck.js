'use strict';

// Is what an area keeps at its storage target really there (docs/storage-targets.md "Is everything there")? For sealed areas; the readable ones
// have their scan (mediaAreas.js doScan). Nothing is ever deleted here, no file and no entry:
//   * missing there, still on this server: it goes there again;
//   * missing there and here: the administrator gets its name, the entry stays — a backup may have the file.
// When not one file of the target is found it may be the wrong disk, or one that is not mounted: then nothing goes there before the
// administrator has said so.

const logger = require('../../utils/logger');
const { slicer, walkRowids } = require('../../utils/slice');

const A = () => require('./mediaAreas');
const db = () => require('../../db/connection').getDb();
const parse = (v) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
const DAY = 86400000;
const EVERY_MS = { list: 7 * DAY, head: 30 * DAY }; // one request for a whole folder, or one for each file
const SHOWN = 500;

const ROWS = `SELECT rowid AS rid, * FROM plugin_media WHERE rowid > ? AND rowid <= ? AND plugin = ? AND area = ? AND target_id = ? AND stored_form = 'blocks' AND ref_count > 0`;
const end = () => db().prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM plugin_media').get().m;

const ready = (a) => !!a && a.form === 'blocks' && a.target_id != null && !a.moving && A().usable(a.target_id);
const running = new Set();

/**
 * Look at one area. send: also when nothing at all is found there. → { at, files, missing, sent, lost, none } | null when it cannot be said now
 * (nothing is changed then).
 */
async function check(pluginId, area, { send = false } = {}) {
  const k = `${pluginId}/${area}`;
  const a = A().rowOf(pluginId, area);
  if (!ready(a) || running.has(k)) return null;
  running.add(k);
  try { return await look(a, send); } catch (e) {
    if (A().isTargetError(e)) A().noteFailure(a.target_id, e);
    logger.warn({ plugin: pluginId, area, err: e.message }, 'plugin media areas: the storage target could not be checked');
    return null;
  } finally { running.delete(k); }
}

async function look(a, send) {
  const d = await A().driverFor(a.target_id);
  const sl = slicer();
  let sizes = null;
  if (typeof d.list === 'function') {
    sizes = new Map();
    for (const e of await d.list(A().rootOf(a.plugin, a.area))) { sizes.set(e.key, e.size); await sl.pause(); }
  }
  const missing = [];
  let files = 0;
  const again = [];
  const top = end();
  const q = db().prepare(ROWS);
  const due = db().prepare('SELECT 1 FROM plugin_media_gone WHERE remote_key = ? AND target_id = ? LIMIT 1');
  await walkRowids(top, 500, (lo, hi) => q.all(lo, hi, a.plugin, a.area, a.target_id), async (list) => {
    for (const r of list) {
      await sl.pause();
      files++;
      let there = sizes ? sizes.get(r.remote_key) === A().sizeThere(r) : false;
      // asked itself: a list may be older than the file
      if (!there) { const h = await d.head(r.remote_key); there = !!h && h.size === A().sizeThere(r); }
      if (there) { if (r.lost_at) again.push(r.id); } else if (!due.get(r.remote_key, a.target_id)) missing.push(r);
    }
  });
  // the target answers, and has something of ours: it is the right one
  const none = missing.length > 0 && missing.length === files && !(await othersThere(a));
  const now = new Date().toISOString();
  const found = db().prepare('UPDATE plugin_media SET lost_at = NULL WHERE id = ?');
  const lose = db().prepare('UPDATE plugin_media SET lost_at = ? WHERE id = ? AND target_id = ? AND remote_key = ? AND lost_at IS NULL');
  // not at any target any more: the worker takes it there like a new one
  const free = db().prepare(`UPDATE plugin_media SET target_id = NULL, remote_key = NULL, stored_form = NULL, nonce_prefix = NULL, remote_size = NULL, remote_mtime = NULL,
    missing_since = NULL, push_error = NULL, lost_at = NULL, local = 1 WHERE id = ? AND target_id = ? AND remote_key = ?`);
  for (const id of again) found.run(id);
  const out = { at: now, files, missing: missing.length, sent: 0, here: 0, lost: 0, none };
  for (const r of missing) {
    await sl.pause();
    if (await A().wholeHere(r)) {
      out.here++;
      if (!none || send) out.sent += free.run(r.id, r.target_id, r.remote_key).changes;
    } else { out.lost++; if (!none || send) lose.run(now, r.id, r.target_id, r.remote_key); }
  }
  if (none && send) out.none = false;
  const was = parse(a.check_result);
  db().prepare('UPDATE plugin_media_areas SET checked_at = ?, check_result = ? WHERE plugin = ? AND area = ?').run(now, JSON.stringify(out), a.plugin, a.area);
  if (out.sent) A().kick();
  // once: the same as the last time is no news
  if (!send && (out.sent || out.lost > ((was && was.lost) || 0) || (out.none && !(was && was.none)))) tell(a, out);
  return out;
}

/** Is a file of another area at this target? */
async function othersThere(a) {
  const d = await A().driverFor(a.target_id);
  for (const r of db().prepare('SELECT * FROM plugin_media WHERE target_id = ? AND NOT (plugin = ? AND area IS ?) AND remote_key IS NOT NULL ORDER BY RANDOM() LIMIT 20').all(a.target_id, a.plugin, a.area)) {
    const h = await d.head(r.remote_key);
    if (h && h.size === A().sizeThere(r)) return true;
  }
  return false;
}

function tell(a, out) {
  const label = A().targetLabel(a.target_id);
  const text = out.none ? `none of the ${out.missing} files of area "${a.label}" is on storage target "${label}" — is the right disk there?`
    : `${out.missing} files of area "${a.label}" were not on storage target "${label}": ${out.sent} go there again${out.lost ? `, ${out.lost} are not on this server either` : ''}`;
  try {
    require('../activity').log('storage_files_missing', `Plugin "${a.plugin}": ${text}`, {
      source: 'system', severity: 'warning', details: { plugin: a.plugin, area: a.area, name: a.label, targetId: a.target_id, count: out.missing, sent: out.sent, lost: out.lost },
    });
  } catch { /* best-effort */ }
}

/** Areas whose turn it is, one after another (the worker, after the scans). */
async function run(now = Date.now()) {
  for (const a of db().prepare("SELECT * FROM plugin_media_areas WHERE form = 'blocks' AND target_id IS NOT NULL AND moving = 0").all()) {
    if (!ready(a)) continue;
    const every = A().filesCapable(a.target_id) ? EVERY_MS.list : EVERY_MS.head;
    if (a.checked_at && now - Date.parse(a.checked_at) < every) continue;
    await require('../../utils/loopStall').withTask('plugins.mediaAreas.check', () => check(a.plugin, a.area));
  }
}

const LOST = 'FROM plugin_media WHERE plugin = ? AND area = ? AND lost_at IS NOT NULL';
/** For the administrator's page: the last look, null when there was nothing to say. */
function view(a) {
  if (a.form !== 'blocks' || a.target_id == null) return null;
  const c = parse(a.check_result);
  if (!c) return { at: null, sent: 0, lost: 0, none: false, here: 0, missing: 0 };
  // entries may have been deleted since
  return { at: c.at, sent: c.sent, lost: c.none ? c.lost : db().prepare(`SELECT COUNT(*) AS n ${LOST}`).get(a.plugin, a.area).n, none: !!c.none, here: c.here, missing: c.missing };
}
/** The names of what is neither there nor here. */
function lost(pluginId, area) {
  const files = db().prepare(`SELECT COALESCE(path, version_of, name) AS path, version_at AS version, bytes ${LOST} ORDER BY COALESCE(path, version_of, name) LIMIT ?`).all(pluginId, area, SHOWN + 1);
  return { files: files.slice(0, SHOWN), more: files.length > SHOWN };
}

module.exports = { check, run, view, lost };
