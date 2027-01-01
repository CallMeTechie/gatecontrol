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

/** The targets that hold sealed files of an area: two while it moves. */
const placesOf = (a) => db().prepare("SELECT DISTINCT target_id AS id FROM plugin_media WHERE plugin = ? AND area = ? AND target_id IS NOT NULL AND stored_form = 'blocks'").all(a.plugin, a.area).map((x) => x.id);
const ready = (a) => !!a && placesOf(a).every((id) => A().usable(id));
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
    logger.warn({ plugin: pluginId, area, err: e.message }, 'plugin media areas: the storage target could not be checked');
    return null;
  } finally { running.delete(k); }
}

/** What an area has at one target, and what of it is not there. */
async function atTarget(a, tid, sl) {
  const d = await A().driverFor(tid);
  let sizes = null;
  if (typeof d.list === 'function') {
    sizes = new Map();
    for (const e of await d.list(A().rootOf(a.plugin, a.area))) { sizes.set(e.key, e.size); await sl.pause(); }
  }
  const missing = [];
  const again = [];
  let files = 0;
  const top = end();
  const q = db().prepare(ROWS);
  const due = db().prepare('SELECT 1 FROM plugin_media_gone WHERE remote_key = ? AND target_id = ? LIMIT 1');
  await walkRowids(top, 500, (lo, hi) => q.all(lo, hi, a.plugin, a.area, tid), async (list) => {
    for (const r of list) {
      await sl.pause();
      files++;
      let there = sizes ? sizes.get(r.remote_key) === A().sizeThere(r) : false;
      // asked itself: a list may be older than the file
      if (!there) { const h = await d.head(r.remote_key); there = !!h && h.size === A().sizeThere(r); }
      if (there) { if (r.lost_at) again.push(r.id); } else if (!due.get(r.remote_key, tid)) missing.push(r);
    }
  });
  return { files, missing, again };
}

async function look(a, send) {
  const sl = slicer();
  const missing = [];
  let files = 0;
  const again = [];
  let none = false;
  for (const tid of placesOf(a)) {
    const x = await atTarget(a, tid, sl);
    files += x.files; missing.push(...x.missing); again.push(...x.again);
    // the target answers, and has something of ours: it is the right one
    if (x.missing.length && x.missing.length === x.files && !(await othersThere(a, tid))) none = true;
  }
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
  if (was && was.known && out.lost <= was.known) out.known = was.known;
  db().prepare('UPDATE plugin_media_areas SET checked_at = ?, check_result = ? WHERE plugin = ? AND area = ?').run(now, JSON.stringify(out), a.plugin, a.area);
  if (out.sent) A().kick();
  // once: the same as the last time is no news
  if (!send && (out.sent || out.lost > ((was && was.lost) || 0) || (out.none && !(was && was.none)))) tell(a, out);
  if (!none || send) tellOwners(a, now);
  return out;
}

/** Is a file of another area at this target? */
async function othersThere(a, tid) {
  const d = await A().driverFor(tid);
  for (const r of db().prepare('SELECT * FROM plugin_media WHERE target_id = ? AND NOT (plugin = ? AND area IS ?) AND remote_key IS NOT NULL ORDER BY RANDOM() LIMIT 20').all(tid, a.plugin, a.area)) {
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
  db().prepare('DELETE FROM plugin_media_lost WHERE at < ?').run(new Date(now - KEEP_NAMES_MS).toISOString());
  for (const a of db().prepare('SELECT * FROM plugin_media_areas').all()) {
    const at = placesOf(a);
    if (!at.length || !ready(a)) continue;
    const every = at.every((id) => A().filesCapable(id)) ? EVERY_MS.list : EVERY_MS.head;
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
  return { at: c.at, sent: c.sent, lost: c.none ? c.lost : db().prepare(`SELECT COUNT(*) AS n ${LOST}`).get(a.plugin, a.area).n, none: !!c.none, here: c.here, missing: c.missing, known: !c.none && c.lost > 0 && (c.known || 0) >= c.lost };
}
const NAMED = 'SELECT COALESCE(pm.path, pm.version_of, pm.name) AS path, pm.version_at AS version, pm.bytes';
/**
 * What is neither there nor here, for the administrator `viewer`: names only of their own files. Of everybody else's it is how many; of a
 * sealed area always. nobody: belongs to no account. Who it belongs to sees it in the portal (ownLost).
 */
function lost(pluginId, area, viewer) {
  const a = A().rowOf(pluginId, area);
  const all = db().prepare(`SELECT COUNT(*) AS n ${LOST}`).get(pluginId, area).n;
  const files = !a || a.sealed || !Number.isSafeInteger(viewer) ? [] : db().prepare(`${NAMED} FROM plugin_media pm WHERE pm.plugin = ? AND pm.area = ? AND pm.lost_at IS NOT NULL AND pm.owner_user_id = ?
    ORDER BY path LIMIT ?`).all(pluginId, area, viewer, SHOWN);
  const nobody = a && a.sealed ? 0 : db().prepare(`SELECT COUNT(*) AS n ${LOST} AND owner_user_id IS NULL`).get(pluginId, area).n;
  return { files, count: all, others: all - files.length - nobody, nobody, sealed: !!(a && a.sealed) };
}
const KEEP_NAMES_MS = 365 * DAY;
/** A file goes from the library for good, with the storage target it was on (mediaAreas.js removeStep): its name stays for its owner. */
function keepName(r) {
  if (r.owner_user_id == null || r.area == null || r.ref_count < 1) return;
  const a = A().rowOf(r.plugin, r.area);
  if (!a || a.sealed) return;
  db().prepare('INSERT INTO plugin_media_lost (user_id, plugin, path, version_at, bytes, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(r.owner_user_id, pluginName(r.plugin), r.path || r.version_of || r.name || null, r.version_at || null, r.bytes, new Date().toISOString());
}
function pluginName(id) { const p = require('./registry').get(id); return p ? p.name : id; }
/** … and they hear of it, once for all of them. */
function tellKept() {
  for (const x of db().prepare('SELECT user_id AS id, COUNT(*) AS n FROM plugin_media_lost WHERE told = 0 GROUP BY user_id').all()) {
    try { require('../notify/hub').emitFilesMissing({ userId: x.id, count: x.n }); } catch (e) { logger.warn({ err: e.message }, 'plugin media areas: person not told'); }
    db().prepare('UPDATE plugin_media_lost SET told = 1 WHERE user_id = ?').run(x.id);
  }
}

/**
 * The person's own files that are nowhere, of every plugin: those with an entry, and the names of those that went with their storage target
 * (gone: how many of the latter, they can be cleared). → { files: [{ plugin, path, version, bytes, goneAt? }], count, gone }
 */
function ownLost(userId) {
  if (!Number.isSafeInteger(userId)) return { files: [], count: 0, gone: 0 };
  const from = 'FROM plugin_media pm JOIN plugin_media_areas a ON a.plugin = pm.plugin AND a.area = pm.area WHERE pm.owner_user_id = ? AND pm.lost_at IS NOT NULL AND a.sealed = 0';
  const names = new Map();
  const nameOf = (id) => { if (!names.has(id)) names.set(id, pluginName(id)); return names.get(id); };
  const now = db().prepare(`${NAMED}, pm.plugin ${from} ORDER BY pm.plugin, path LIMIT ?`).all(userId, SHOWN).map((f) => ({ ...f, plugin: nameOf(f.plugin) }));
  const was = db().prepare('SELECT path, version_at AS version, bytes, plugin, at AS goneAt FROM plugin_media_lost WHERE user_id = ? ORDER BY plugin, path LIMIT ?').all(userId, SHOWN - now.length);
  const gone = db().prepare('SELECT COUNT(*) AS n FROM plugin_media_lost WHERE user_id = ?').get(userId).n;
  return { files: [...now, ...was], count: db().prepare(`SELECT COUNT(*) AS n ${from}`).get(userId).n + gone, gone };
}
/** The person has seen them: the names of what is gone for good go. */
const clearGone = (userId) => (Number.isSafeInteger(userId) ? db().prepare('DELETE FROM plugin_media_lost WHERE user_id = ?').run(userId).changes : 0);
/** Everybody whose files were not missing at the last look hears of it: how many, no names. */
function tellOwners(a, since) {
  if (a.sealed) return;
  for (const x of db().prepare(`SELECT owner_user_id AS id, COUNT(*) AS n ${LOST} AND lost_at >= ? AND owner_user_id IS NOT NULL GROUP BY owner_user_id`).all(a.plugin, a.area, since)) {
    try { require('../notify/hub').emitFilesMissing({ userId: x.id, count: x.n }); } catch (e) { logger.warn({ err: e.message }, 'plugin media areas: person not told'); }
  }
}
/** The administrator knows what is missing: copies of the other files may leave this server again. → how many that are, 0: nothing to know */
function known(pluginId, area) {
  const a = A().rowOf(pluginId, area);
  const c = a && parse(a.check_result);
  if (!c || c.none || !c.lost) return 0;
  db().prepare('UPDATE plugin_media_areas SET check_result = ? WHERE plugin = ? AND area = ?').run(JSON.stringify({ ...c, known: c.lost }), pluginId, area);
  return c.lost;
}
/**
 * For evict(): of these areas ("plugin/area") no copy leaves this server, however full it is: never looked at yet, maybe the wrong disk, or
 * files are missing and the administrator has not said that they know.
 */
function keeps() {
  const out = new Set();
  for (const a of db().prepare("SELECT * FROM plugin_media_areas WHERE EXISTS (SELECT 1 FROM plugin_media pm WHERE pm.plugin = plugin_media_areas.plugin AND pm.area = plugin_media_areas.area AND pm.stored_form = 'blocks')").all()) {
    const c = parse(a.check_result);
    if (!a.checked_at || !c || c.none || c.lost > (c.known || 0)) out.add(`${a.plugin}/${a.area}`);
  }
  return out;
}

module.exports = { check, run, view, lost, ownLost, keepName, tellKept, clearGone, known, keeps };
