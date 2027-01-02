'use strict';

// Is what an area keeps at its storage target really there (docs/storage-targets.md "Is everything there")? For sealed areas; the readable ones
// have their scan (mediaAreas.js doScan). Nothing is ever deleted here, no file and no entry:
//   * missing there, still on this server: it goes there again;
//   * missing there and here: the administrator gets its name, the entry stays — a backup may have the file.
// When (nearly) all of it is missing it may be the wrong disk, or one that is not mounted: then nothing goes there before the administrator has
// said so. What is missing is looked at twice, and a disk that changed in between ends the look.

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

const RETRY_MS = { first: 15 * 60000, most: DAY };
/**
 * Look at one area. send: also when (nearly) nothing is found there. → { at, files, missing, unclear, sent, here, lost, none } | null when it
 * cannot be said now: nothing is changed then but check_retry (why, and when the worker tries again).
 */
async function check(pluginId, area, { send = false } = {}) {
  const k = `${pluginId}/${area}`;
  const a = A().rowOf(pluginId, area);
  if (!ready(a) || running.has(k)) return null;
  running.add(k);
  try { return await look(a, send); } catch (e) {
    const n = ((parse(a.check_retry) || {}).n || 0) + 1;
    const next = new Date(Date.now() + Math.min(RETRY_MS.most, RETRY_MS.first * 2 ** Math.min(n - 1, 10))).toISOString();
    db().prepare('UPDATE plugin_media_areas SET check_retry = ? WHERE plugin = ? AND area = ?').run(JSON.stringify({ n, next, error: typeof e.code === 'string' && /^[a-z_]+$/.test(e.code) ? e.code : 'failed' }), pluginId, area);
    logger.warn({ plugin: pluginId, area, tries: n, next, err: e.message }, 'plugin media areas: the storage target could not be checked');
    return null;
  } finally { running.delete(k); }
}

/** One file, asked itself: is it there? null: the target does not say (this one file may not be read). Throws when it is the target. */
async function isThere(d, r) {
  let h;
  try { h = await d.head(r.remote_key); } catch (e) { if (OF_TARGET.includes(e.code)) throw e; return null; }
  if (h && h.size == null) return null;
  return h && h.size === A().sizeThere(r) ? { mtime: h.mtime } : false;
}
const OF_TARGET = ['unreachable', 'auth', 'tls', 'tls_changed', 'blocked_address', 'retired'];
const placeOf = (d) => (typeof d.where === 'function' ? d.where() : null);
const failure = (code, msg) => new (require('../storageTargets').StorageError)(code, msg);

/**
 * What an area has at one target, and what of it is not there. since: the last good look. wrong: it may be the wrong disk — more than half of
 * what was there then is missing; what came after that says nothing about it, it may lie in the empty folder of a disk that is not mounted.
 */
async function atTarget(a, tid, sl, since) {
  const d = await A().driverFor(tid);
  const place = await placeOf(d);
  let list = null;
  if (typeof d.list === 'function') {
    try {
      const all = await d.list(A().rootOf(a.plugin, a.area));
      list = new Map();
      for (const e of all) { list.set(e.key, e); await sl.pause(); }
    } catch (e) { if (OF_TARGET.includes(e.code)) throw e; list = null; } // one folder in it may not be read: each file is asked itself
  }
  const before = (r, mtime) => !since || (Date.parse(r.created_at) <= since && !(Number(mtime) > since));
  const out = { files: 0, missing: [], unclear: 0, again: [], listed: !!list };
  let old = 0;
  const q = db().prepare(ROWS);
  // named for deletion, or it has its second name just now, noted for whatever target (mediaAreas.js removeOld)
  const due = db().prepare('SELECT 1 FROM plugin_media_gone WHERE remote_key = ? AND (target_id = ? OR parked IS NOT NULL) LIMIT 1');
  const sort = (r, is, missing) => {
    if (is === null) out.unclear++;
    else if (is) { if (r.lost_at) out.again.push(r.id); if (before(r, is.mtime)) old++; } else if (!due.get(r.remote_key, tid)) missing.push(r);
  };
  await walkRowids(end(), 500, (lo, hi) => q.all(lo, hi, a.plugin, a.area, tid), async (rows) => {
    for (const r of rows) {
      await sl.pause();
      out.files++;
      const e = list && list.get(r.remote_key);
      // asked itself: a list may be older than the file
      sort(r, e && e.size === A().sizeThere(r) ? e : await isThere(d, r), out.missing);
    }
  });
  // once more at the end: a disk may have been mounted meanwhile
  out.sure = async () => {
    const still = [];
    for (const r of out.missing) { await sl.pause(); sort(r, await isThere(d, r), still); }
    out.missing = still;
    if (out.files && out.unclear === out.files) throw failure('unreadable', 'not one file can be looked at');
  };
  out.wrong = async () => {
    const gone = out.missing.filter((r) => !r.lost_at && before(r)).length; // what is known to be missing says nothing new
    return gone > old && !(await othersThere(a, tid, d, before));
  };
  out.same = async () => { if ((await placeOf(d)) !== place) throw failure('moved_mount', 'another folder is mounted there now'); };
  return out;
}

async function look(a, send) {
  const sl = slicer();
  const was = parse(a.check_result);
  const since = was && was.good ? Date.parse(was.good) : null;
  const started = new Date().toISOString();
  const places = [];
  for (const tid of placesOf(a)) places.push(await atTarget(a, tid, sl, since));
  const here = new Map();
  for (const x of places) for (const r of x.missing) { await sl.pause(); here.set(r.id, await A().wholeHere(r)); }
  let none = false;
  for (const x of places) { await x.sure(); if (await x.wrong()) none = true; }
  for (const x of places) await x.same();
  // ── from here on nothing waits: what was just seen is what is written ──
  const now = new Date().toISOString();
  const missing = places.flatMap((x) => x.missing);
  const sum = (k) => places.reduce((n, x) => n + x[k], 0);
  none = none && !send;
  const out = { at: now, files: sum('files'), missing: missing.length, unclear: sum('unclear'), sent: 0, here: 0, lost: 0, none, each: places.some((x) => !x.listed), good: none ? (was && was.good) || null : started };
  if (was && was.known) out.known = was.known;
  const found = db().prepare('UPDATE plugin_media SET lost_at = NULL WHERE id = ?');
  const lose = db().prepare('UPDATE plugin_media SET lost_at = ? WHERE id = ? AND target_id = ? AND remote_key = ? AND lost_at IS NULL');
  // not at any target any more: the worker takes it there like a new one
  const free = db().prepare(`UPDATE plugin_media SET target_id = NULL, remote_key = NULL, stored_form = NULL, nonce_prefix = NULL, remote_size = NULL, remote_mtime = NULL,
    missing_since = NULL, push_error = NULL, lost_at = NULL, local = 1 WHERE id = ? AND target_id = ? AND remote_key = ?`);
  let news = 0;
  db().transaction(() => {
    for (const x of places) for (const id of x.again) found.run(id);
    for (const r of missing) {
      if (here.get(r.id)) { out.here++; if (!none) out.sent += free.run(r.id, r.target_id, r.remote_key).changes; } else { out.lost++; if (!none) news += lose.run(now, r.id, r.target_id, r.remote_key).changes; }
    }
    db().prepare('UPDATE plugin_media_areas SET checked_at = ?, check_result = ?, check_retry = NULL WHERE plugin = ? AND area = ?').run(now, JSON.stringify(out), a.plugin, a.area);
  })();
  if (out.sent) A().kick();
  // once: the same as the last time is no news
  if (!send && (out.sent || news || (none && !(was && was.none)))) tell(a, out);
  if (news) tellOwners(a, now);
  return out;
}

/** Are files of other areas at this target, at least half of some? */
async function othersThere(a, tid, d, before) {
  let yes = 0;
  let no = 0;
  for (const r of db().prepare('SELECT * FROM plugin_media WHERE target_id = ? AND NOT (plugin = ? AND area IS ?) AND remote_key IS NOT NULL AND lost_at IS NULL ORDER BY RANDOM() LIMIT 20').all(tid, a.plugin, a.area)) {
    if (!before(r)) continue;
    const is = await isThere(d, r);
    if (is && before(r, is.mtime)) yes++; else if (is === false) no++;
  }
  return yes > 0 && yes >= no;
}

function tell(a, out) {
  const label = A().targetLabel(a.target_id);
  const text = out.none ? `${out.missing} of ${out.files} files of area "${a.label}" are not on storage target "${label}" — is the right disk there?`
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
    const again = parse(a.check_retry);
    if (again && now < Date.parse(again.next)) continue;
    const was = parse(a.check_result);
    const listed = at.every((id) => A().filesCapable(id)) && !(was && was.each);
    // an open finding sooner: a disk may be back, a backup too
    const open = !!was && (was.none || was.lost > 0);
    const every = listed ? (open ? DAY : EVERY_MS.list) : (open ? EVERY_MS.list : EVERY_MS.head);
    if (!again && a.checked_at && now - Date.parse(a.checked_at) < every) continue;
    await require('../../utils/loopStall').withTask('plugins.mediaAreas.check', () => check(a.plugin, a.area));
  }
}

const LOST = 'FROM plugin_media WHERE plugin = ? AND area = ? AND lost_at IS NOT NULL';
/** For the administrator's page: the last look, null when there was nothing to say. */
function view(a) {
  if (a.form !== 'blocks' || a.target_id == null) return null;
  const c = parse(a.check_result);
  const again = parse(a.check_retry);
  const error = again ? again.error : null;
  if (!c) return { at: null, sent: 0, lost: 0, none: false, here: 0, missing: 0, files: 0, unclear: 0, error };
  const now = db().prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(lost_at > ?), 0) AS fresh ${LOST}`).get(c.known || '', a.plugin, a.area);
  // entries may have been deleted since
  return { at: c.at, sent: c.sent, lost: c.none ? c.lost : now.n, none: !!c.none, here: c.here, missing: c.missing, files: c.files, unclear: c.unclear || 0, error, known: !c.none && now.n > 0 && !now.fresh };
}
const NAMED = 'SELECT COALESCE(pm.path, pm.version_of, pm.name) AS path, pm.version_at AS version, pm.bytes';
/**
 * What is neither there nor here, for the administrator `viewer`: names only of their own files. Of everybody else's it is how many; of a
 * sealed area always. more: own ones beyond the list. nobody: belongs to no account. Who it belongs to sees it in the portal (ownLost).
 */
function lost(pluginId, area, viewer) {
  const a = A().rowOf(pluginId, area);
  const all = db().prepare(`SELECT COUNT(*) AS n ${LOST}`).get(pluginId, area).n;
  const files = !a || a.sealed || !Number.isSafeInteger(viewer) ? [] : db().prepare(`${NAMED} FROM plugin_media pm WHERE pm.plugin = ? AND pm.area = ? AND pm.lost_at IS NOT NULL AND pm.owner_user_id = ?
    ORDER BY path LIMIT ?`).all(pluginId, area, viewer, SHOWN);
  const own = !a || a.sealed || !Number.isSafeInteger(viewer) ? 0 : db().prepare(`SELECT COUNT(*) AS n ${LOST} AND owner_user_id = ?`).get(pluginId, area, viewer).n;
  const nobody = a && a.sealed ? 0 : db().prepare(`SELECT COUNT(*) AS n ${LOST} AND (owner_user_id IS NULL OR owner_user_id NOT IN (SELECT id FROM users))`).get(pluginId, area).n;
  return { files, count: all, more: own - files.length, others: all - own - nobody, nobody, sealed: !!(a && a.sealed) };
}
const KEEP_NAMES_MS = 365 * DAY;
/** A file goes from the library for good, with the storage target it was on (mediaAreas.js removeStep): its name stays for its owner. */
function keepName(r) {
  if (r.owner_user_id == null || r.area == null || r.ref_count < 1) return;
  const a = A().rowOf(r.plugin, r.area);
  if (!a || a.sealed) return;
  // the account may be gone, its files stay (users.js); and a name is never worth holding up the removal
  try {
    db().prepare('INSERT INTO plugin_media_lost (user_id, plugin, path, version_at, bytes, at) SELECT id, ?, ?, ?, ?, ? FROM users WHERE id = ?')
      .run(pluginName(r.plugin), r.path || r.version_of || r.name || null, r.version_at || null, r.bytes, new Date().toISOString(), r.owner_user_id);
  } catch (e) { logger.warn({ plugin: r.plugin, media: r.id, err: e.message }, 'plugin media areas: name of a lost file not kept'); }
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
  for (const x of db().prepare(`SELECT owner_user_id AS id, COUNT(*) AS n ${LOST} AND lost_at >= ? AND owner_user_id IN (SELECT id FROM users) GROUP BY owner_user_id`).all(a.plugin, a.area, since)) {
    try { require('../notify/hub').emitFilesMissing({ userId: x.id, count: x.n }); } catch (e) { logger.warn({ err: e.message }, 'plugin media areas: person not told'); }
  }
}
/** The administrator knows what is missing: copies of the other files may leave this server again. → how many that are, 0: nothing to know */
function known(pluginId, area) {
  const a = A().rowOf(pluginId, area);
  const c = a && parse(a.check_result);
  const n = db().prepare(`SELECT COUNT(*) AS n ${LOST}`).get(pluginId, area).n;
  if (!c || c.none || !n) return 0;
  db().prepare('UPDATE plugin_media_areas SET check_result = ? WHERE plugin = ? AND area = ?').run(JSON.stringify({ ...c, known: new Date().toISOString() }), pluginId, area);
  return n;
}
/**
 * For evict(): of these areas ("plugin/area") no copy leaves this server, however full it is: never looked at yet, maybe the wrong disk, or
 * files are missing and the administrator has not said that they know. (A file the target does not let us look at stays anyway: confirmed().)
 */
function keeps() {
  const out = new Set();
  const fresh = db().prepare(`SELECT 1 ${LOST} AND lost_at > ? LIMIT 1`); // missing since the administrator last said that they know
  for (const a of db().prepare("SELECT * FROM plugin_media_areas WHERE EXISTS (SELECT 1 FROM plugin_media pm WHERE pm.plugin = plugin_media_areas.plugin AND pm.area = plugin_media_areas.area AND pm.stored_form = 'blocks')").all()) {
    const c = parse(a.check_result);
    if (!a.checked_at || !c || c.none || fresh.get(a.plugin, a.area, c.known || '')) out.add(`${a.plugin}/${a.area}`);
  }
  return out;
}

module.exports = { check, run, view, lost, ownLost, keepName, tellKept, clearGone, known, keeps };
