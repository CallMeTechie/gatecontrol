'use strict';

// Areas of the plugin media store (docs/plugins.md "Media areas"). A plugin
// that declares `media.areas` keeps its files in areas it names itself
// (gc.media.areas.ensure('family', { label: 'Familie' })) and binds each file
// to one when it claims it (gc.media.claim(id, { area, path })). The
// administrator decides per area where the files live: on this server (the
// plugin media folder, as always) or on a storage target (services/
// storageTargets: a folder, a NAS over SMB / WebDAV, an S3 bucket) — and, on
// a folder or a NAS, in which form:
//
//   * 'blocks': the sealed file (encrypted 64 KiB chunks) under an opaque key
//     <plugin>/<area>/<id[0..2]>/<id> — the only form on S3 and the form on
//     this server.
//   * 'files' (since 1.204.1, the default on a folder or NAS): the plain file
//     under the plugin's path, <plugin>/<area>/<path>, so people can open it
//     on the NAS and back it up with the NAS. Versions kept with
//     gc.media.version go to <plugin>/<area>/.gcdrive/versions/…, files
//     without a path to …/.gcdrive/files/…. Changes made on the target are
//     found by a scan (every 15 minutes, scanArea) and reported to the plugin
//     (journal plugin_media_changes, hook mediaChanged).
//   * `sealed` (since the version after 1.276.0, gc.media.areas.ensure(area, { sealed: true })):
//     the plugin keeps files of other people in the area (the messenger's
//     files from bridged chats) — they are never readable on a target, the
//     form is always 'blocks'. The plugin sets it; an administrator cannot
//     choose 'files' for such an area.
//
// How the bytes travel:
//
//   * Every file arrives here first (upload, fetch, hand-over) and is sealed
//     like all plugin media. For an area on a storage target the background
//     worker (tick) copies it there — sealed or plain, by the area's form —
//     under want_key (where the copy belongs now). Only then the remote copy
//     counts (target_id, remote_key, stored_form); the local one stays as
//     cache. A file is "in place" when its copy is on the area's target, in
//     the area's form, under its want_key (IN_PLACE below); everything else
//     is pending.
//   * The cache: local copies of files kept on a target, at most
//     cacheLimit() bytes (setting plugins.media_cache_bytes, default 5 GB),
//     the least recently used go first. Files waiting to be copied are never
//     evicted.
//   * Reading a file without a local copy: a plain file is read straight from
//     the target (the requested range); a sealed one from a target that reads
//     ranges (folder, WebDAV, S3) by its sealed chunks; from SMB a sealed file
//     comes back into the cache first.
//   * Moving an area (setTarget, also a change of its form), a file
//     (gc.media.move) or keeping a version (gc.media.version): the worker
//     renames on the target when it can, else copies and deletes the old copy
//     afterwards (plugin_media_gone keeps the deletions a target could not do
//     yet; a key that a file uses again is never deleted). Until a file is
//     moved it is read from where it was.
//   * A target that fails is retried with a growing pause (30 s … 15 min);
//     after 15 minutes the administrators get storage_target_unreachable
//     (activity log → notification settings), once, and
//     storage_target_recovered when it works again. Since when it fails is
//     kept on its row (storage_targets.failing_since), so a restart neither
//     repeats the message nor forgets the outage.
//   * What is here may be the last copy. evict() drops a local copy only
//     after the target has just confirmed its own, and nothing of a target
//     that fails or is retired. A scan never takes files missing after an
//     outage, or all files of an area at once, for deleted: it stops
//     (mass_missing) and asks (doScan).
//   * A target that is gone for good can be retired (retire(), docs/
//     storage-targets.md "Retired targets"): no access, no scans, no
//     deletions, no messages; its files stay as they are — same media ids, no
//     journal entry, so no client takes anything for deleted. reactivate()
//     only when the files are really there. removeForGood() gets rid of it:
//     what is here stays, the entries of what is not go. restore() puts the bytes of a
//     file back from an upload with the same SHA-256.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const logger = require('../../utils/logger');
const { slicer, walkRowids } = require('../../utils/slice');
const found = require('./mediaFound');

const AREA_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FORMS = ['blocks', 'files'];
const LABEL_MAX = 80;
const MAX_AREAS = 1000;
const PATH_MAX = 1024;
const CACHE_SETTING = 'plugins.media_cache_bytes';
const GB = 1024 * 1024 * 1024;
const CACHE_DEFAULT = 5 * GB;
const CACHE_MIN = 256 * 1024 * 1024;
const CACHE_MAX = 100 * 1024 * GB;
const AREA_QUOTA_MIN = 1024 * 1024;
const AREA_QUOTA_MAX = 1024 * 1024 * GB; // 1 PB
const TICK_MS = 15 * 1000;
const TICK_BUDGET_MS = 60 * 1000;
const ALERT_AFTER_MS = 15 * 60 * 1000;
const BACKOFF_MIN_MS = 30 * 1000;
const BACKOFF_MAX_MS = 15 * 60 * 1000;
const FREE_MARGIN = 512 * 1024 * 1024;
const ACCESS_TOUCH_MS = 60 * 1000;
const SCAN_EVERY_MS = 15 * 60 * 1000;
const SCAN_BUDGET_MS = 10 * 60 * 1000;
const SCAN_MAX_IMPORTS = 1000;
// a file changed less than a minute ago may still be being written: the next scan takes it
const SCAN_SETTLE_MS = 60 * 1000;
// more files gone at once than this needs the administrator's yes (confirmRemovals)
const MASS_MIN = 50;
const MASS_SHARE = 0.2;
// after an outage already so many missing files wait for the administrator (or all of an area, at any time)
const OUTAGE_MIN = 5;
const OUTAGE_SHARE = 0.1;
// files of an area looked for on a target before it is retired / used again
const SAMPLE_FILES = 5;
// a copy the target did not confirm (evict) is asked for again after this time
const UNCONFIRMED_MS = 3600 * 1000;
const CHANGES_KEEP_MS = 30 * 24 * 3600 * 1000;
const CHANGES_PAGE_MAX = 1000;
const MTIME_SLACK_MS = 2000;
const HIDDEN = '.gcdrive';
// control characters and the bidi controls that could disguise a name
const SEG_BAD_RE = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/;
// names a NAS (SMB / Windows) cannot hold — such a file is kept under .gcdrive/files
const NAS_BAD_RE = /["<>|?*:\\]|[. ]$/;

class AreaError extends Error {
  constructor(code, message, status) { super(message || code); this.code = code; this.status = status || 400; }
}

function db() { return require('../../db/connection').getDb(); }
function media() { return require('./media'); }
function targets() { return require('../storageTargets'); }
function settings() { return require('../settings'); }
function nowIso() { return new Date().toISOString(); }

// Where the files of an area (alias a) go now, and whether a file (pm) is there.
const WANT_SQL = '(CASE WHEN a.moving = 1 THEN a.moving_to ELSE a.target_id END)';
const IN_PLACE_SQL = `((${WANT_SQL} IS NULL AND pm.target_id IS NULL)
  OR (${WANT_SQL} IS NOT NULL AND pm.target_id IS ${WANT_SQL} AND pm.remote_key IS pm.want_key AND pm.stored_form IS a.form))`;
// targets whose files may exist nowhere else any more: retired or failing
const AT_RISK_SQL = '(SELECT id FROM storage_targets WHERE retired_at IS NOT NULL OR failing_since IS NOT NULL)';
const RETIRED_SQL = '(SELECT id FROM storage_targets WHERE retired_at IS NOT NULL)';
const JOIN_SQL = 'plugin_media pm JOIN plugin_media_areas a ON a.plugin = pm.plugin AND a.area = pm.area';

// ─── Areas ──────────────────────────────────────

function declared(plugin) {
  const d = media().declOf(plugin);
  return !!(d && d.areas);
}

function rowOf(pluginId, area) {
  return typeof area === 'string' && AREA_RE.test(area)
    ? db().prepare('SELECT * FROM plugin_media_areas WHERE plugin = ? AND area = ?').get(pluginId, area) || null : null;
}

function rows(pluginId) {
  return db().prepare('SELECT * FROM plugin_media_areas WHERE plugin = ? ORDER BY area').all(pluginId);
}

/** Where new files of an area go: the target being moved to, else its target (null = this server). */
function effectiveTarget(a) { return a.moving ? (a.moving_to == null ? null : a.moving_to) : (a.target_id == null ? null : a.target_id); }

function effectiveQuota(a) { return a.admin_quota_bytes != null ? a.admin_quota_bytes : (a.quota_bytes == null ? null : a.quota_bytes); }

function cleanLabel(v, area) {
  const s = v == null ? '' : String(v).replace(/[\u0000-\u001f]/g, '').trim();
  if (s.length > LABEL_MAX) throw new AreaError('invalid', 'label too long');
  return s || area;
}

function quotaArg(v) {
  if (v == null) return null;
  if (!Number.isSafeInteger(v) || v < AREA_QUOTA_MIN || v > AREA_QUOTA_MAX) throw new AreaError('invalid', 'quota must be 1 MB … 1 PB in bytes');
  return v;
}

/** gc.media.areas.ensure(area, { label, quota }) — create or update (label, the plugin's quota). */
function ensure(plugin, area, opts = {}) {
  if (!declared(plugin)) throw new AreaError('no_areas', 'plugin.json declares no media.areas', 403);
  if (typeof area !== 'string' || !AREA_RE.test(area)) throw new AreaError('invalid', 'area: 1 … 64 of a-z 0-9 _ - (starting with a letter or digit)');
  const o = opts && typeof opts === 'object' ? opts : {};
  const label = cleanLabel(o.label, area);
  const quota = quotaArg(o.quota);
  if (o.sealed !== undefined && typeof o.sealed !== 'boolean') throw new AreaError('invalid', 'sealed: a boolean');
  const existing = rowOf(plugin.id, area);
  if (!existing) {
    if (db().prepare('SELECT COUNT(*) AS n FROM plugin_media_areas WHERE plugin = ?').get(plugin.id).n >= MAX_AREAS) throw new AreaError('limit', `at most ${MAX_AREAS} areas`);
    db().prepare('INSERT INTO plugin_media_areas (plugin, area, label, quota_bytes, sealed) VALUES (?, ?, ?, ?, ?)').run(plugin.id, area, label, quota, o.sealed === true ? 1 : 0);
  } else {
    db().prepare("UPDATE plugin_media_areas SET label = ?, quota_bytes = ?, updated_at = datetime('now') WHERE plugin = ? AND area = ?").run(label, quota, plugin.id, area);
    if (o.sealed !== undefined && (existing.sealed ? 1 : 0) !== (o.sealed ? 1 : 0)) {
      db().prepare("UPDATE plugin_media_areas SET sealed = ?, updated_at = datetime('now') WHERE plugin = ? AND area = ?").run(o.sealed ? 1 : 0, plugin.id, area);
      // readable files on a folder or a NAS become sealed ones (the worker moves them like any change of the form)
      if (o.sealed && existing.form === 'files' && effectiveTarget(existing) != null) setTarget(plugin.id, area, effectiveTarget(existing), { form: 'blocks', internal: true });
    }
  }
  return info(plugin.id, area);
}

/** gc.media.areas.remove(area) — only an empty area; its public links end. → true when it existed. */
function remove(plugin, area) {
  const a = rowOf(plugin.id, area);
  if (!a) return false;
  if (db().prepare('SELECT 1 FROM plugin_media WHERE plugin = ? AND area = ? LIMIT 1').get(plugin.id, area)) throw new AreaError('not_empty', 'the area still has files');
  db().transaction(() => {
    require('./publicLinks').revokeForArea(plugin.id, area);
    db().prepare('DELETE FROM plugin_media_areas WHERE plugin = ? AND area = ?').run(plugin.id, area);
    db().prepare('DELETE FROM plugin_media_changes WHERE plugin = ? AND area = ?').run(plugin.id, area);
  })();
  return true;
}

function usageOf(pluginId, area) {
  const r = db().prepare('SELECT COALESCE(SUM(bytes), 0) AS bytes, COUNT(*) AS count FROM plugin_media WHERE plugin = ? AND area = ?').get(pluginId, area);
  return { bytes: r.bytes, count: r.count };
}

/** Files of the area that are not where (or in the form, or under the key) the area wants them. */
function pendingOf(pluginId, area) {
  const r = db().prepare(`SELECT COALESCE(SUM(pm.bytes), 0) AS bytes, COUNT(*) AS count FROM ${JOIN_SQL}
    WHERE pm.plugin = ? AND pm.area = ? AND pm.ref_count > 0 AND NOT ${IN_PLACE_SQL}`).get(pluginId, area);
  return { bytes: r.bytes, count: r.count };
}

/** A target for views: null = this server. `admin` adds the address. */
function targetView(id, admin) {
  if (id == null) return { id: null, kind: 'server', label: null };
  const t = targets().brief(id);
  if (!t) return { id, kind: 'missing', label: null };
  const v = { id: t.id, kind: t.kind, label: t.label };
  if (admin) v.display = t.display;
  return v;
}

/** Can target `id` hold readable files (a folder, SMB, WebDAV — not S3 or a cloud drive, not this server)? */
function filesCapable(id) {
  if (id == null) return false;
  const t = targets().rowOf(id);
  return !!t && !targets().BLOCKS_ONLY.has(t.kind);
}

/** Free bytes where an area's new files go (null when unknown). */
function freeOf(targetId) {
  if (targetId == null) {
    try { const s = fs.statfsSync(media().mediaRoot().replace(/\/plugin-media$/, '') || '/'); return s.bavail * s.bsize; } catch { return null; }
  }
  const t = targets().brief(targetId);
  return t && t.check && t.check.free != null ? t.check.free : null;
}

/** Files of an area that have no copy here and whose target is retired. */
function onlyThereOf(pluginId, area) {
  const r = db().prepare(`SELECT COALESCE(SUM(bytes), 0) AS bytes, COUNT(*) AS count FROM plugin_media
    WHERE plugin = ? AND area = ? AND local = 0 AND target_id IN ${RETIRED_SQL}`).get(pluginId, area);
  return { bytes: r.bytes, count: r.count };
}

function parseStats(v) { try { return v ? JSON.parse(v) : null; } catch { return null; } }

/**
 * gc.media.areas.info(area) / the admin page: { area, label, target, form,
 * moving, bytes, count, quota, pending: { count, bytes }, state, error,
 * encrypted, free, scan }. state: 'ok' | 'pending' (files still being
 * copied) | 'moving' | 'unreachable'. retired: null, or for a target the
 * administrator retired { at, only: { count, bytes } } — the files only that
 * target had (state 'unreachable' then, error 'retired'). scan (form 'files'): { at, error,
 * stats } of the last look for changes made on the target.
 */
function info(pluginId, area, { admin = false, pre = null } = {}) {
  const a = pre ? pre.row : rowOf(pluginId, area);
  if (!a) return null;
  const u = pre ? pre.usage : usageOf(pluginId, area);
  const p = pre ? pre.pending : pendingOf(pluginId, area);
  const eff = effectiveTarget(a);
  const failing = [a.target_id, a.moving_to].filter((t) => t != null).map((t) => healthMap().get(t)).find((h) => h && h.failingSince);
  const retired = [a.target_id, a.moving_to].filter((t) => t != null).map(retiredAt).find(Boolean) || null;
  const lastErr = p.count ? db().prepare(`SELECT push_error FROM plugin_media WHERE plugin = ? AND area = ? AND push_error IS NOT NULL
    ORDER BY created_at DESC LIMIT 1`).get(pluginId, area) : null;
  const form = eff == null ? 'blocks' : a.form;
  return {
    area: a.area, label: a.label, target: targetView(a.target_id, admin), form,
    moving: a.moving ? { to: targetView(a.moving_to, admin), done: u.count - p.count, total: u.count } : null,
    bytes: u.bytes, count: u.count, quota: effectiveQuota(a), quotaDefault: a.quota_bytes == null ? null : a.quota_bytes,
    pending: p, state: failing || retired ? 'unreachable' : (a.moving ? 'moving' : (p.count ? 'pending' : 'ok')),
    retired: retired ? { at: retired, only: onlyThereOf(pluginId, area) } : null,
    error: retired ? 'retired' : failing ? failing.lastError : (lastErr ? lastErr.push_error : null),
    // on this server and in blocks every file is sealed; readable files are plain on the target
    encrypted: form === 'blocks', free: freeOf(eff), sealed: !!a.sealed,
    ...(admin ? { ...found.view(a), check: require('./mediaCheck').view(a) } : {}),
    scan: form === 'files' ? { at: a.scanned_at || null, error: a.scan_error || null, stats: parseStats(a.scan_stats) } : null,
  };
}

/**
 * info() of every area of a plugin. Usage and pending files are counted for
 * all areas together, in rowid ranges with the event loop running in between
 * (a Drive keeps tens of thousands of files; other plugins ask for this list
 * every few minutes) — not by two statements per area.
 */
async function list(pluginId, opts = {}) {
  const q = db().prepare(`SELECT pm.area, COALESCE(SUM(pm.bytes), 0) AS bytes, COUNT(*) AS count,
      COALESCE(SUM(CASE WHEN pm.ref_count > 0 AND NOT ${IN_PLACE_SQL} THEN pm.bytes ELSE 0 END), 0) AS pbytes,
      COALESCE(SUM(CASE WHEN pm.ref_count > 0 AND NOT ${IN_PLACE_SQL} THEN 1 ELSE 0 END), 0) AS pcount
    FROM ${JOIN_SQL} WHERE pm.rowid > ? AND pm.rowid <= ? AND pm.plugin = ? GROUP BY pm.area`);
  const sums = new Map();
  await walkRowids(maxRowid(), ROWS_STEP, (lo, hi) => q.all(lo, hi, pluginId), (list) => {
    for (const r of list) {
      const e = sums.get(r.area) || { usage: { bytes: 0, count: 0 }, pending: { bytes: 0, count: 0 } };
      e.usage.bytes += r.bytes; e.usage.count += r.count; e.pending.bytes += r.pbytes; e.pending.count += r.pcount;
      sums.set(r.area, e);
    }
  });
  const zero = () => ({ usage: { bytes: 0, count: 0 }, pending: { bytes: 0, count: 0 } });
  return rows(pluginId).map((a) => info(pluginId, a.area, { ...opts, pre: { row: a, ...(sums.get(a.area) || zero()) } }));
}

/**
 * Administrator: keep area `area` on target `targetId` (null = this server)
 * in form `form` ('files' | 'blocks'; on this server and S3 always
 * 'blocks'; unset: the area's form when it already is on a folder / NAS,
 * else 'files'). Files move in the background; an empty area changes at once.
 */
function planTarget(pluginId, area, targetId, { form, internal = false } = {}) {
  const a = rowOf(pluginId, area);
  if (!a) throw new AreaError('not_found', 'no such area', 404);
  const tid = targetId == null ? null : Number(targetId);
  if (tid != null && !targets().rowOf(tid)) throw new AreaError('invalid', 'no such storage target');
  if (form != null && !FORMS.includes(form)) throw new AreaError('invalid', "form: 'files' or 'blocks'");
  let f;
  if (a.sealed) {
    // the plugin keeps other people's files here: sealed on every target
    if (form === 'files') throw new AreaError('invalid', 'this area keeps its files sealed');
    f = 'blocks';
  } else if (!filesCapable(tid)) {
    if (form === 'files') throw new AreaError('invalid', 'readable files need a folder or a NAS');
    f = 'blocks';
  } else {
    f = form || (filesCapable(effectiveTarget(a)) ? a.form : 'files');
  }
  if (effectiveTarget(a) === tid && a.form === f) return { a, tid, f, same: true, asks: false };
  // nothing new goes to a retired target (calling off a move away from it is fine)
  if (!internal && tid != null && retiredAt(tid) && (tid !== a.target_id || effectiveTarget(a) === tid)) throw new AreaError('retired', 'the storage target is retired', 409);
  // readable files at a place where the area has not been like that: what lies there would appear in it (mediaFound.js)
  return { a, tid, f, same: false, asks: f === 'files' && !(a.target_id === tid && a.form === 'files' && found.originSettled(a)) };
}

/** look, found: what mediaFound.js knows about the place; without it the worker looks before anything goes there. */
function setTarget(pluginId, area, targetId, { form, internal = false, look = null, found: shown = null } = {}) {
  const { a: was, tid, f, same, asks } = planTarget(pluginId, area, targetId, { form, internal });
  if (same) return info(pluginId, area, { admin: true });
  const empty = !db().prepare('SELECT 1 FROM plugin_media WHERE plugin = ? AND area = ? LIMIT 1').get(pluginId, area);
  if (empty) {
    db().prepare("UPDATE plugin_media_areas SET target_id = ?, form = ?, moving = 0, moving_to = NULL, updated_at = datetime('now') WHERE plugin = ? AND area = ?")
      .run(tid, f, pluginId, area);
  } else {
    // files already where they belong count as moved at once (back to where they were, …)
    db().prepare("UPDATE plugin_media_areas SET moving = 1, moving_to = ?, form = ?, updated_at = datetime('now') WHERE plugin = ? AND area = ?").run(tid, f, pluginId, area);
  }
  db().prepare('UPDATE plugin_media_areas SET look = ?, look_at = ?, found = ?, origin_ok = ? WHERE plugin = ? AND area = ?')
    .run(asks ? (look == null ? found.LOOK.FIRST : look) : found.LOOK.NONE, nowIso(), shown ? JSON.stringify(shown) : null, found.originSettled(was) ? 1 : 0, pluginId, area);
  syncWantKeys(pluginId, area);
  kick();
  return info(pluginId, area, { admin: true });
}

/** Administrator: an area's quota (null = the plugin's). */
function setAdminQuota(pluginId, area, bytes) {
  const a = rowOf(pluginId, area);
  if (!a) throw new AreaError('not_found', 'no such area', 404);
  db().prepare("UPDATE plugin_media_areas SET admin_quota_bytes = ?, updated_at = datetime('now') WHERE plugin = ? AND area = ?")
    .run(bytes == null ? null : quotaArg(bytes), pluginId, area);
  return info(pluginId, area, { admin: true });
}

/** Administrator: the next scan may remove more files than MASS_MIN / MASS_SHARE at once. */
function confirmRemovals(pluginId, area) {
  const a = rowOf(pluginId, area);
  if (!a) throw new AreaError('not_found', 'no such area', 404);
  if (a.target_id != null && retiredAt(a.target_id)) throw new AreaError('retired', 'the storage target is retired', 409);
  db().prepare("UPDATE plugin_media_areas SET confirm_removals = 1, updated_at = datetime('now') WHERE plugin = ? AND area = ?").run(pluginId, area);
  return info(pluginId, area, { admin: true });
}

// ─── Paths, keys ────────────────────────────────

/** A plugin's path of a file ("Fotos/Urlaub/Strand 01.jpg"), normalised, or throws. */
function cleanPath(v) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || v.length > PATH_MAX) throw new AreaError('invalid', 'path too long');
  const segs = v.split('/').filter((s) => s !== '');
  if (!segs.length || segs.length > 64 || segs.some((s) => s === '.' || s === '..' || s.length > 255 || SEG_BAD_RE.test(s))) {
    throw new AreaError('invalid', 'invalid path');
  }
  if (segs[0] === HIDDEN) throw new AreaError('invalid', `paths below ${HIDDEN} are reserved`);
  return segs.join('/');
}

/** Can `p` be a file name on a NAS (SMB / Windows rules)? */
function nasName(p) { return p.split('/').every((s) => !NAS_BAD_RE.test(s)); }

function rootOf(plugin, area) { return `${plugin}/${area}`; }

/** "Fotos/Strand.jpg", at 2026-10-26T12:00:05Z, id ab12… → "Fotos/Strand (2026-10-26 120005 ab12cd).jpg" */
function versionName(p, at, id) {
  const slash = p.lastIndexOf('/');
  const dir = slash >= 0 ? p.slice(0, slash + 1) : '';
  const name = p.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  const stamp = String(at || '').slice(0, 19).replace('T', ' ').replace(/:/g, '');
  return `${dir}${base} (${stamp} ${id.slice(0, 6)})${ext}`;
}

/**
 * Where file `r` of area `a` belongs on a target: sealed under its id
 * (form 'blocks'), or readable under its path / as a version / without a
 * path below .gcdrive (form 'files').
 */
function wantKeyOf(r, a) {
  if (!a) return null;
  const root = rootOf(r.plugin, a.area);
  if (a.form !== 'files') return `${root}/${r.id.slice(0, 2)}/${r.id}`;
  if (r.path != null && nasName(r.path)) return `${root}/${r.path}`;
  if (r.path == null && r.version_of != null && nasName(r.version_of)) return `${root}/${HIDDEN}/versions/${versionName(r.version_of, r.version_at, r.id)}`;
  return `${root}/${HIDDEN}/files/${r.id.slice(0, 2)}/${r.id}`;
}

function freshRow(id) { return db().prepare('SELECT * FROM plugin_media WHERE id = ?').get(id) || null; }

function setWant(id) {
  const r = freshRow(id);
  if (!r || r.area == null) return;
  db().prepare('UPDATE plugin_media SET want_key = ? WHERE id = ?').run(wantKeyOf(r, rowOf(r.plugin, r.area)), id);
}

/** want_key of every file of an area (its form changed). */
function syncWantKeys(pluginId, area) {
  const a = rowOf(pluginId, area);
  if (!a) return;
  const upd = db().prepare('UPDATE plugin_media SET want_key = ? WHERE id = ?');
  const list = db().prepare('SELECT id, plugin, path, version_of, version_at FROM plugin_media WHERE plugin = ? AND area = ?').all(pluginId, area);
  db().transaction(() => { for (const r of list) upd.run(wantKeyOf(r, a), r.id); })();
}

/** Another current file of the area with this path (not `exceptId`)? */
function pathTaken(pluginId, area, p, exceptId) {
  return !!db().prepare('SELECT 1 FROM plugin_media WHERE plugin = ? AND area = ? AND path = ? AND id <> ? LIMIT 1').get(pluginId, area, p, exceptId);
}

// ─── Claiming, moving, versions ─────────────────

/**
 * gc.media.claim(id, { area, path }) for the file row `r` (media.claim): the
 * area must exist; its quota counts the file; a path is unique in the area
 * (409 exists). A file claimed again keeps its area (gc.media.move moves).
 */
function claimInto(plugin, r, opts) {
  if (!declared(plugin)) throw new AreaError('no_areas', 'plugin.json declares no media.areas', 403);
  const a = rowOf(plugin.id, opts.area);
  if (!a) throw new AreaError('invalid', 'unknown area — gc.media.areas.ensure() it first');
  const p = cleanPath(opts.path);
  if (r.area != null && r.area !== a.area) throw new AreaError('invalid', 'the file is in another area — gc.media.move() it');
  if (r.version_of != null) throw new AreaError('invalid', 'the file is a version');
  if (p != null && pathTaken(plugin.id, a.area, p, r.id)) throw new AreaError('exists', 'another file has this path', 409);
  const q = effectiveQuota(a);
  if (q != null && r.area == null && usageOf(plugin.id, a.area).bytes + r.bytes > q) throw new AreaError('quota', 'the area is full', 507);
  db().prepare('UPDATE plugin_media SET area = ?, path = ? WHERE id = ?').run(a.area, p, r.id);
  setWant(r.id);
  kick();
}

/**
 * gc.media.move(id, { path, area }): a new path (unique in the area) and/or
 * another area of the plugin (its quota). On a target the worker renames the
 * readable file (or copies it to the other area's place).
 */
function move(plugin, r, opts) {
  if (!declared(plugin)) throw new AreaError('no_areas', 'plugin.json declares no media.areas', 403);
  if (r.area == null) throw new AreaError('invalid', 'the file is in no area — gc.media.claim() it into one');
  const o = opts && typeof opts === 'object' ? opts : {};
  // since 1.207.0 a version comes back to a path (restore): it is the current file there again
  const restore = r.version_of != null;
  if (restore && (o.path == null || o.path === '')) throw new AreaError('invalid', 'a version moves only to a path (restore)');
  const area = o.area == null ? r.area : String(o.area);
  const a = rowOf(plugin.id, area);
  if (!a) throw new AreaError('invalid', 'unknown area');
  const p = Object.prototype.hasOwnProperty.call(o, 'path') ? cleanPath(o.path) : r.path;
  if (p != null && pathTaken(plugin.id, area, p, r.id)) throw new AreaError('exists', 'another file has this path', 409);
  if (area !== r.area) {
    const q = effectiveQuota(a);
    if (q != null && usageOf(plugin.id, area).bytes + r.bytes > q) throw new AreaError('quota', 'the area is full', 507);
  }
  if (restore) db().prepare('UPDATE plugin_media SET area = ?, path = ?, version_of = NULL, version_at = NULL WHERE id = ?').run(area, p, r.id);
  else db().prepare('UPDATE plugin_media SET area = ?, path = ? WHERE id = ?').run(area, p, r.id);
  setWant(r.id);
  kick();
}

/**
 * gc.media.version(id): keep the file as a version of its path — the path
 * is free for the next file (readable form: the file moves to
 * .gcdrive/versions on the target). The version keeps its media id.
 */
function version(plugin, r) {
  if (!declared(plugin)) throw new AreaError('no_areas', 'plugin.json declares no media.areas', 403);
  if (r.area == null || r.path == null) throw new AreaError('invalid', 'only a file with an area and a path has versions');
  db().prepare('UPDATE plugin_media SET version_of = path, version_at = ?, path = NULL WHERE id = ?').run(nowIso(), r.id);
  setWant(r.id);
  kick();
}

// ─── Copies (gc.media.copy, since 1.215.0, media.js copy) ────

// an object copied on a target before its row exists: deleted by the worker after this
// time unless the row came (the server stopped in between) — longer than any copy runs
const ORPHAN_GRACE_MS = 2 * 3600 * 1000;

/**
 * Where a copy goes: area `areaId` of the plugin (null = none) with path `p`
 * → { a, path } or null. The area must exist, the path be valid and free, the
 * area have room for `bytes` (copyCheck).
 */
function copyPlan(plugin, areaId, p) {
  if (areaId == null) {
    if (p != null && p !== '') throw new AreaError('invalid', 'a path needs an area');
    return null;
  }
  if (!declared(plugin)) throw new AreaError('no_areas', 'plugin.json declares no media.areas', 403);
  const a = rowOf(plugin.id, areaId);
  if (!a) throw new AreaError('invalid', 'unknown area');
  return { a, path: cleanPath(p) };
}

/** The destination of a copy has room for `bytes` more and its path is still free (checked before and right before the row goes in). */
function copyCheck(plugin, plan, bytes) {
  const a = rowOf(plugin.id, plan.a.area);
  if (!a) throw new AreaError('invalid', 'unknown area');
  if (plan.path != null && pathTaken(plugin.id, a.area, plan.path, '')) throw new AreaError('exists', 'another file has this path', 409);
  const q = effectiveQuota(a);
  if (q != null && usageOf(plugin.id, plan.a.area).bytes + bytes > q) throw new AreaError('quota', 'the area is full', 507);
}

/**
 * Copy file `r` on the storage target of area `a` for the new file `n`
 * ({ id, plugin, path, version_of }) — when `r` lies there in the area's form
 * and the target's driver copies (S3, WebDAV, a folder). → { target_id,
 * remote_key, stored_form, nonce_prefix, remote_size, tomb } for the new row,
 * or null when the bytes have to come another way (no error: the caller copies
 * the local file). A tombstone (plugin_media_gone, due in ORPHAN_GRACE_MS)
 * covers the copy until keepCopy(); dropCopy() makes it due at once.
 */
async function copyOnTarget(r, a, n) {
  const want = effectiveTarget(a);
  if (want == null || found.held(rowOf(a.plugin, a.area)) || r.target_id == null || r.target_id !== want || !r.remote_key || r.stored_form !== a.form || !healthy(want)) return null;
  let d;
  try { d = await driverFor(want); } catch { return null; }
  if (typeof d.copy !== 'function' || (a.form === 'files' && !d.files)) return null;
  const key = wantKeyOf(n, a);
  // never where another file lives or a deletion is still due
  if (db().prepare('SELECT 1 FROM plugin_media WHERE target_id = ? AND remote_key = ? LIMIT 1').get(want, key)
    || db().prepare('SELECT 1 FROM plugin_media WHERE plugin = ? AND area = ? AND want_key = ? LIMIT 1').get(n.plugin, a.area, key)) return null;
  if (db().prepare('SELECT 1 FROM plugin_media_gone WHERE target_id = ? AND remote_key = ? LIMIT 1').get(want, key)) return null;
  const size = r.stored_form === 'files' ? r.bytes : media().sealedSize(r.bytes);
  try {
    // a readable file must still be the one that was stored (changed on the NAS: the local way checks it)
    const h = await d.head(r.remote_key);
    if (!h || h.size !== size || (r.stored_form === 'files' && r.remote_mtime != null && h.mtime != null && Math.abs(h.mtime - r.remote_mtime) > MTIME_SLACK_MS)) {
      if (r.stored_form === 'files') requestScan(r.plugin, r.area);
      return null;
    }
  } catch (e) {
    if (isTargetError(e)) noteFailure(want, e);
    return null;
  }
  const tomb = db().prepare('INSERT INTO plugin_media_gone (target_id, remote_key, next_at) VALUES (?, ?, ?)')
    .run(want, key, new Date(Date.now() + ORPHAN_GRACE_MS).toISOString()).lastInsertRowid;
  try {
    await d.copy(r.remote_key, key);
    const h = await d.head(key);
    if (!h || h.size !== size) throw storageError('length_mismatch', 'the copy on the target has the wrong size');
  } catch (e) {
    // a file of that name on the NAS is not ours: never deleted; anything else goes
    if (e && e.code === 'exists') db().prepare('DELETE FROM plugin_media_gone WHERE id = ?').run(tomb);
    else dropCopy({ tomb });
    if (isTargetError(e)) noteFailure(want, e);
    else logger.warn({ plugin: r.plugin, media: r.id, err: e && e.message }, 'plugin media areas: copy on the target failed');
    return null;
  }
  noteSuccess(want);
  return { target_id: want, remote_key: key, stored_form: a.form, nonce_prefix: a.form === 'blocks' ? r.nonce_prefix : null, remote_size: size, tomb };
}

/** The row of a copy on a target is in: its tombstone goes. */
function keepCopy(c) { db().prepare('DELETE FROM plugin_media_gone WHERE id = ?').run(c.tomb); }

/** A copy on a target whose row did not come: the worker deletes it now. */
function dropCopy(c) {
  db().prepare('UPDATE plugin_media_gone SET next_at = ? WHERE id = ?').run(nowIso(), c.tomb);
  kick();
}

/** gc.media.info: where the file is — 'server', 'target' or 'pending' (still being copied / moved). */
function stateOf(r) {
  if (r.area == null) return null;
  const x = db().prepare(`SELECT ${IN_PLACE_SQL} AS ok, ${WANT_SQL} AS want FROM ${JOIN_SQL} WHERE pm.id = ?`).get(r.id);
  if (!x) return null;
  if (!x.ok) return 'pending';
  return x.want == null ? 'server' : 'target';
}

// ─── Targets: drivers and health ────────────────

const drivers = new Map(); // target id → { stamp, driver }
let driverOverride = null;

async function driverFor(targetId) {
  if (retiredAt(targetId)) throw storageError('retired', 'the storage target is retired');
  if (driverOverride) return driverOverride(targetId);
  const row = targets().rowOf(targetId);
  if (!row) throw new (targets().StorageError)('not_found', 'the storage target was deleted');
  const stamp = row.updated_at + '|' + row.secret_enc;
  const hit = drivers.get(targetId);
  if (hit && hit.stamp === stamp) return hit.driver;
  const driver = await targets().driverOf(row);
  drivers.set(targetId, { stamp, driver });
  return driver;
}

const health = new Map(); // target id → { failingSince, lastError, nextTry, backoff, alerted }
let healthLoaded = false;

/** The targets that fail now — after a start those that failed when the server stopped (tried again at once). */
function healthMap() {
  if (!healthLoaded) {
    healthLoaded = true;
    try {
      for (const t of db().prepare('SELECT id, failing_since, failing_alerted, failing_error FROM storage_targets WHERE failing_since IS NOT NULL AND retired_at IS NULL').all()) {
        if (!health.has(t.id)) health.set(t.id, { failingSince: t.failing_since, backoff: 0, nextTry: 0, alerted: t.failing_alerted === 1, lastError: t.failing_error || 'failed' });
      }
    } catch (e) { logger.warn({ err: e.message }, 'plugin media areas: state of the storage targets not read'); }
  }
  return health;
}

/** Since when target `id` is retired, else null. */
function retiredAt(id) {
  if (id == null) return null;
  const t = db().prepare('SELECT retired_at FROM storage_targets WHERE id = ?').get(id);
  return (t && t.retired_at) || null;
}

/** Retired or failing: what is kept here of target `id` may be the last copy. */
function atRisk(id) {
  const h = healthMap().get(id);
  return !!(h && h.failingSince) || !!retiredAt(id);
}

/** May target `id` be used now (not in a pause after a failure, not retired)? */
function healthy(targetId, now = Date.now()) {
  const h = healthMap().get(targetId);
  return (!h || now >= h.nextTry) && !retiredAt(targetId);
}

/** The readable areas of a target that failed: files missing afterwards are not taken for deleted at once (doScan). */
function markOutage(targetId) {
  const upd = db().prepare('UPDATE plugin_media_areas SET scan_stats = ? WHERE plugin = ? AND area = ?');
  for (const a of db().prepare("SELECT plugin, area, scan_stats FROM plugin_media_areas WHERE target_id = ? AND form = 'files'").all(targetId)) {
    upd.run(outageStats(a.scan_stats), a.plugin, a.area);
  }
}

function outageStats(v) {
  return JSON.stringify({ files: 0, added: 0, changed: 0, removed: 0, missing: 0, ...(parseStats(v) || {}), outage: true });
}

function targetLabel(targetId) {
  const t = targets().brief(targetId);
  return t ? t.label : `#${targetId}`;
}

function noteFailure(targetId, err, now = Date.now()) {
  const code = (err && err.code) || 'failed';
  if (retiredAt(targetId)) return; // retired while a call was still running
  const known = healthMap().get(targetId);
  const h = known || { failingSince: now, backoff: 0, alerted: false };
  h.backoff = Math.min(BACKOFF_MAX_MS, h.backoff ? h.backoff * 2 : BACKOFF_MIN_MS);
  h.nextTry = now + h.backoff;
  health.set(targetId, h);
  if (!known) markOutage(targetId);
  if (!known || h.lastError !== code) db().prepare('UPDATE storage_targets SET failing_since = ?, failing_error = ? WHERE id = ?').run(h.failingSince, code, targetId);
  h.lastError = code;
  if (!h.alerted && now - h.failingSince >= ALERT_AFTER_MS) {
    h.alerted = true;
    db().prepare('UPDATE storage_targets SET failing_alerted = 1 WHERE id = ?').run(targetId);
    try {
      require('../activity').log('storage_target_unreachable', `Storage target "${targetLabel(targetId)}" has not been reachable for 15 minutes (${code}) — files wait on this server`, {
        source: 'system', severity: 'warning', details: { targetId, target_label: targetLabel(targetId), code },
      });
    } catch { /* best-effort */ }
  }
}

function noteSuccess(targetId) {
  const h = healthMap().get(targetId);
  if (!h) return;
  health.delete(targetId);
  db().prepare('UPDATE storage_targets SET failing_since = NULL, failing_error = NULL, failing_alerted = 0 WHERE id = ?').run(targetId);
  if (h.alerted) {
    try {
      require('../activity').log('storage_target_recovered', `Storage target "${targetLabel(targetId)}" works again`, {
        source: 'system', severity: 'info', details: { targetId, target_label: targetLabel(targetId) },
      });
    } catch { /* best-effort */ }
  }
}

function anyFailing() { for (const h of healthMap().values()) if (h.failingSince) return true; return false; }

// errors of the target itself (count against its health) vs. of one file
function isTargetError(e) { return e && ['unreachable', 'auth', 'denied', 'tls', 'full', 'blocked_address'].includes(e.code); }

function storageError(code, msg) { return new (targets().StorageError)(code, msg); }

// ─── Local copies ───────────────────────────────

const fetching = new Map(); // media id → Promise

/**
 * Make sure file `r` has a local sealed copy (download the whole object from
 * its target; a readable file is sealed here with the file's key and a fresh
 * nonce prefix, and must still be the file that was stored — else
 * StorageError changed and a scan of its area). → the fresh row. Concurrent
 * callers share one download.
 */
function ensureLocal(r) {
  if (!r || r.local !== 0) return Promise.resolve(r);
  if (fetching.has(r.id)) return fetching.get(r.id);
  const p = (async () => {
    const M = media();
    const d = await driverFor(r.target_id);
    const final = M.fileOf(r.plugin, r.id);
    await fs.promises.mkdir(path.dirname(final), { recursive: true, mode: 0o700 });
    const tmp = path.join(path.dirname(final), `.tmp-${r.id}-${crypto.randomBytes(4).toString('hex')}`);
    try {
      const stream = await d.get(r.remote_key, null);
      if (r.stored_form === 'files') {
        let sha;
        try { ({ sha } = await M._sealInto(tmp, M._unwrapKey(r.key_enc, r.id), stream, r.bytes)); } catch (e) {
          if (e && (e.code === 'length_mismatch' || e.message === 'length_mismatch')) { requestScan(r.plugin, r.area); throw storageError('changed', 'the file on the target has another size'); }
          throw e;
        } finally { if (typeof stream.destroy === 'function') stream.destroy(); }
        if (sha !== r.sha256) { requestScan(r.plugin, r.area); throw storageError('changed', 'the file on the target was changed there'); }
      } else {
        await require('node:stream/promises').pipeline(stream, fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
        const st = await fs.promises.stat(tmp);
        if (st.size !== M.sealedSize(r.bytes)) throw storageError('length_mismatch', 'the stored file has the wrong size');
      }
      await fs.promises.rename(tmp, final);
    } catch (e) {
      await fs.promises.rm(tmp, { force: true });
      throw e;
    }
    db().prepare('UPDATE plugin_media SET local = 1, accessed_at = ? WHERE id = ?').run(nowIso(), r.id);
    noteSuccess(r.target_id);
    return freshRow(r.id);
  })();
  fetching.set(r.id, p);
  p.then(() => fetching.delete(r.id), () => fetching.delete(r.id));
  return p;
}

const lastTouch = new Map();
/** The cache's LRU: a remote file's local copy was read (at most once a minute per file). */
function touch(r, now = Date.now()) {
  if (r.target_id == null) return;
  const t = lastTouch.get(r.id) || 0;
  if (now - t < ACCESS_TOUCH_MS) return;
  lastTouch.set(r.id, now);
  if (lastTouch.size > 10000) lastTouch.clear();
  db().prepare('UPDATE plugin_media SET accessed_at = ? WHERE id = ?').run(new Date(now).toISOString(), r.id);
}

/** How large the file is there. */
function sizeThere(r) { return r.remote_size != null ? r.remote_size : (r.stored_form === 'files' ? r.bytes : media().sealedSize(r.bytes)); }

// "a-b plugin/area" → { at, same | error, of }: asked again after a while, and when one of the targets was changed
const places = new Map();
let blind = false; // tests: the look says „two places“ whatever there is
const PLACE_KEEP_MS = 60 * 1000;
/**
 * Is the folder of an area the same one at two targets, whatever they are called and however they are reached? A small file put there by one of
 * them is seen by the other, tried both ways (one of them may answer from a list of its own). Throws when it cannot be found out.
 * since: an answer from before that does not count.
 */
async function samePlace(a, b, { plugin, area }, since = Date.now() - PLACE_KEEP_MS, beside = `${rootOf(plugin, area)}/${HIDDEN}`) {
  if (a === b) return true;
  if (blind) return false;
  const k = `${Math.min(a, b)}-${Math.max(a, b)} ${rootOf(plugin, area)}`;
  const was = places.get(k);
  const of = JSON.stringify([a, b].sort((x, y) => x - y).map((id) => { const t = targets().rowOf(id); return t && [t.kind, t.config_json, t.secret_enc, t.updated_at]; }));
  if (was && was.at >= since && was.of === of) { if (was.error) throw was.error; return was.same; }
  const same = targets().samePoint(a, b) || await seenByBoth(await driverFor(a), await driverFor(b), beside).catch((error) => { places.set(k, { at: Date.now(), of, error }); throw error; });
  if (places.size > 1000) places.clear();
  places.set(k, { at: Date.now(), of, same });
  return same;
}
async function seenByBoth(x, y, folder) {
  for (const [d, other] of [[x, y], [y, x]]) {
    const key = `${folder}/check-${crypto.randomBytes(8).toString('hex')}`;
    const data = crypto.randomBytes(32);
    try {
      await d.put(key, { length: data.length, open: () => Readable.from([data]) });
      // one that does not show at once what was written there cannot say what is not there
      if (!(await d.head(key))) throw storageError('failed', 'what was just written is not there');
      const h = await other.head(key);
      if (h && h.size !== data.length) throw storageError('failed', 'the size of a file is not clear');
      if (h) return true;
    } finally { await d.remove(key).catch(() => { /* a few bytes stay */ }); }
  }
  return false;
}

/**
 * Plaintext bytes start…end of a file without a local copy: a readable file
 * straight from the target; a sealed one by its chunks (a target that reads
 * ranges) or through the cache.
 * @returns {AsyncGenerator<Buffer>}
 */
async function* readRemote(r, start, end) {
  const M = media();
  const d = await driverFor(r.target_id);
  if (r.stored_form === 'files') {
    const want = end - start + 1;
    const stream = await d.get(r.remote_key, { start, end });
    let got = 0;
    try {
      for await (const piece of stream) {
        const take = piece.length > want - got ? piece.subarray(0, want - got) : piece;
        got += take.length;
        if (take.length) yield take;
        if (got >= want) break;
      }
    } finally {
      if (typeof stream.destroy === 'function') stream.destroy();
    }
    if (got < want) { requestScan(r.plugin, r.area); throw storageError('changed', 'the file on the target is shorter than stored'); }
    return;
  }
  if (!d.ranges || !r.nonce_prefix) {
    const local = await ensureLocal(r);
    yield* M.readRangeRaw(local, start, end);
    return;
  }
  const C = M._sealed;
  const key = M._unwrapKey(r.key_enc, r.id);
  const prefix = Buffer.from(r.nonce_prefix, 'hex');
  const lastIndex = Math.max(0, Math.ceil(r.bytes / C.CHUNK) - 1);
  const plainLen = (i) => (i === lastIndex ? r.bytes - i * C.CHUNK : C.CHUNK);
  const first = Math.floor(start / C.CHUNK);
  const last = Math.floor(end / C.CHUNK);
  const sealedStart = C.HEADER_LEN + first * (C.CHUNK + C.TAG_LEN);
  const sealedEnd = C.HEADER_LEN + last * (C.CHUNK + C.TAG_LEN) + plainLen(last) + C.TAG_LEN - 1;
  const stream = await d.get(r.remote_key, { start: sealedStart, end: sealedEnd });
  let buf = Buffer.alloc(0);
  let i = first;
  try {
    for await (const piece of stream) {
      buf = buf.length ? Buffer.concat([buf, piece]) : piece;
      while (i <= last && buf.length >= plainLen(i) + C.TAG_LEN) {
        const n = plainLen(i) + C.TAG_LEN;
        const plain = M._openChunk(key, prefix, i, i === lastIndex, buf.subarray(0, n));
        buf = buf.subarray(n);
        const from = i * C.CHUNK;
        yield plain.subarray(Math.max(0, start - from), Math.min(plain.length, end - from + 1));
        i++;
      }
      if (i > last) break;
    }
  } finally {
    if (typeof stream.destroy === 'function') stream.destroy();
  }
  if (i <= last) throw storageError('length_mismatch', 'the stored file ended early');
}

// ─── Deletions on targets ───────────────────────

function gone(targetId, key) {
  if (targetId == null || !key) return;
  db().prepare('INSERT INTO plugin_media_gone (target_id, remote_key) VALUES (?, ?)').run(targetId, key);
  kick();
}

// ─── Background worker ──────────────────────────

let timer = null;
let running = null;
let again = false;

/** Run the worker soon (after a claim, a delete, a move). */
function kick() {
  if (!timer) return; // not started (tests call tick() themselves)
  if (running) { again = true; return; }
  setImmediate(() => { tick().catch((e) => logger.warn({ err: e.message }, 'plugin media areas: worker failed')); });
}

/** Is the file of `r` at its target, in its full size and readable? Asked there now. */
async function surelyThere(r) {
  const d = await driverFor(r.target_id);
  const h = await d.head(r.remote_key);
  if (!h || h.size !== sizeThere(r)) return false;
  if (!d.ranges || !h.size) return true;
  let got = 0;
  for await (const x of await d.get(r.remote_key, { start: 0, end: 0 })) got += x.length;
  return got > 0;
}

/** The files that have the key of `g` at other targets: it was moved there. */
function movedTo(g) {
  const at = db().prepare('SELECT * FROM plugin_media WHERE target_id = ? AND remote_key = ? LIMIT 1');
  return db().prepare('SELECT id FROM storage_targets WHERE id <> ?').all(g.target_id).map((t) => at.get(t.id, g.remote_key)).filter(Boolean);
}
const usable = (id) => !!targets().rowOf(id) && healthy(id) && !retiredAt(id);

/** A folder of this server must stay the same one during a run: another disk mounted there meanwhile → `moved_mount`, the run ends. */
async function sameMount(id, d, seen) {
  if (typeof d.where !== 'function') return;
  const is = await d.where();
  if (seen.has(id) && seen.get(id) !== is) { places.clear(); throw storageError('moved_mount', 'another folder is mounted there now'); }
  seen.set(id, is);
}

/** Folders of areas that were proven to be one at two targets: what has the same key there is the file, never an old copy. */
const proven = new Set();
const provenKey = (g, r) => `${Math.min(g.target_id, r.target_id)}-${Math.max(g.target_id, r.target_id)} ${rootOf(r.plugin, r.area)}`;

/**
 * Delete what `g` names at its target. When the same key is a file at another target it was moved there, and the two may be one place: the old
 * one gets another name first (noted before, unpark() finds it after a crash). Only when the file is still at the other target then, it goes;
 * else it gets its name back. → true: done (or there was nothing to do) · false: not clear now, later again
 */
async function removeOld(g, seen) {
  const d = await driverFor(g.target_id);
  const moved = movedTo(g);
  await sameMount(g.target_id, d, seen);
  if (!moved.length) { await d.remove(g.remote_key); return true; }
  if (moved.some((r) => proven.has(provenKey(g, r)))) return true;
  if (moved.some((r) => !usable(r.target_id))) return false;
  const all = async () => {
    for (const r of moved) { await sameMount(r.target_id, await driverFor(r.target_id), seen); if (!(await surelyThere(r))) return false; }
    return true;
  };
  if (typeof d.move !== 'function') {
    // no other name there (cloud storage): a mark beside the file, right before each deletion
    if (!(await all())) return false;
    for (const r of moved) if (await samePlace(g.target_id, r.target_id, r, Infinity, g.remote_key.slice(0, g.remote_key.lastIndexOf('/')))) { proven.add(provenKey(g, r)); return true; }
    await d.remove(g.remote_key);
    return true;
  }
  // a first look once in each run; what it says is never enough to delete something
  for (const r of moved) if (await samePlace(g.target_id, r.target_id, r, seen.since)) { proven.add(provenKey(g, r)); return true; }
  if (!(await all())) return false;
  if (!(await d.head(g.remote_key))) return true; // it is not there any more
  const [plugin, area] = g.remote_key.split('/');
  const parked = `${plugin}/${area}/${HIDDEN}/gone-${crypto.randomBytes(12).toString('hex')}`;
  const note = db().prepare('UPDATE plugin_media_gone SET parked = ? WHERE id = ?');
  note.run(parked, g.id);
  await d.move(g.remote_key, parked);
  let there = false;
  let clear = true;
  try { there = await all(); } catch (e) {
    if (e && e.code === 'moved_mount') throw e; // the name is noted
    clear = false;
    logger.debug({ err: e.message, target: g.target_id }, 'plugin media areas: a deletion waits');
  }
  await sameMount(g.target_id, d, seen);
  if (there) { await d.remove(parked); return true; }
  await d.move(parked, g.remote_key);
  note.run(null, g.id);
  if (!clear || !(await all())) return false;
  // gone with its other name and there again with its own: one place, what was to be deleted is the file
  for (const r of moved) proven.add(provenKey(g, r));
  return true;
}

/** Its target goes for good: looked for at the one the file was moved to, they may be one place. */
function keepParked(id) {
  const to = db().prepare('UPDATE plugin_media_gone SET target_id = ? WHERE id = ?');
  for (const g of db().prepare('SELECT * FROM plugin_media_gone WHERE target_id = ? AND parked IS NOT NULL').all(id)) { const r = movedTo(g)[0]; if (r) to.run(r.target_id, g.id); }
}

const UNPARK_WAIT_MS = 5 * 60 * 1000;
const UNPARK_KEEP_MS = 30 * 86400000;
/**
 * A run ended between: what was renamed gets its name back first, by its target or by one it was moved to (they may be one place). Found
 * nowhere, it is only forgotten when the file is surely at its new place: the disk may not be mounted yet. → is it settled?
 */
async function unpark(g) {
  const forget = () => { db().prepare('UPDATE plugin_media_gone SET parked = NULL WHERE id = ?').run(g.id); return true; };
  const moved = movedTo(g);
  for (const id of [g.target_id, ...moved.map((r) => r.target_id)]) {
    if (!usable(id)) continue;
    const d = await driverFor(id);
    if (typeof d.move !== 'function' || !(await d.head(g.parked))) continue;
    const h = await d.head(g.remote_key);
    if (!h) await d.move(g.parked, g.remote_key);
    // both are there: an old copy, unless somebody has put something else under the name meanwhile
    else if (moved.every((r) => h.size === sizeThere(r))) await d.remove(g.parked);
    else return false;
    return forget();
  }
  if (moved.length) {
    for (const r of moved) if (!usable(r.target_id) || !(await surelyThere(r))) return false;
    return forget(); // deleted already
  }
  // somebody has deleted the file: its old copy must not stay there under the other name
  return g.attempts >= 20 && Date.now() - Date.parse(`${g.created_at.replace(' ', 'T')}Z`) > UNPARK_KEEP_MS ? forget() : false;
}
const retryMs = (attempts) => Math.min(6 * 3600, 60 * 2 ** Math.min(attempts, 9)) * 1000;

async function processGone(deadline) {
  const later = db().prepare('UPDATE plugin_media_gone SET attempts = ?, next_at = ? WHERE id = ?');
  for (const g of db().prepare('SELECT * FROM plugin_media_gone WHERE parked IS NOT NULL AND next_at <= ? LIMIT 1000').all(nowIso())) {
    let ok = false;
    try { ok = await unpark(g); } catch (e) { logger.warn({ err: e.message, target: g.target_id }, 'plugin media areas: a renamed file has not got its name back yet'); }
    if (!ok) later.run(g.attempts + 1, new Date(Date.now() + Math.min(UNPARK_WAIT_MS, retryMs(g.attempts + 1))).toISOString(), g.id);
  }
  const seen = new Map();
  seen.since = Date.now();
  const due = db().prepare(`SELECT * FROM plugin_media_gone WHERE parked IS NULL AND next_at <= ? AND target_id NOT IN ${RETIRED_SQL} ORDER BY id LIMIT 50`).all(nowIso());
  const waiting = db().prepare(`SELECT * FROM plugin_media_areas a WHERE ${found.HELD_SQL}`).all();
  for (const g of due) {
    if (Date.now() > deadline) return;
    if (!targets().rowOf(g.target_id)) { db().prepare('DELETE FROM plugin_media_gone WHERE id = ?').run(g.id); continue; }
    // a file lives under this key again (a readable file put back at its path): never delete it
    if (db().prepare('SELECT 1 FROM plugin_media WHERE target_id = ? AND remote_key = ? LIMIT 1').get(g.target_id, g.remote_key)) {
      db().prepare('DELETE FROM plugin_media_gone WHERE id = ?').run(g.id);
      continue;
    }
    if (!healthy(g.target_id)) continue;
    // its area waits for a decision about what lies there: nothing changes there
    if (waiting.some((a) => effectiveTarget(a) === g.target_id && g.remote_key.startsWith(`${rootOf(a.plugin, a.area)}/`))) continue;
    try {
      if (!(await removeOld(g, seen))) { later.run(g.attempts + 1, new Date(Date.now() + retryMs(g.attempts + 1)).toISOString(), g.id); continue; }
      db().prepare('DELETE FROM plugin_media_gone WHERE id = ?').run(g.id);
      noteSuccess(g.target_id);
    } catch (e) {
      if (e && e.code === 'moved_mount') return;
      // a file that still has the other name is looked after again at once
      const parked = (db().prepare('SELECT parked FROM plugin_media_gone WHERE id = ?').get(g.id) || {}).parked;
      later.run(g.attempts + 1, parked ? nowIso() : new Date(Date.now() + retryMs(g.attempts + 1)).toISOString(), g.id);
      if (isTargetError(e)) noteFailure(g.target_id, e);
    }
  }
}

/** The local sealed file of `r` as a source for driver.put. */
function sealedSource(r) {
  const M = media();
  const file = M.fileOf(r.plugin, r.id);
  return { length: M.sealedSize(r.bytes), open: (s, e) => fs.createReadStream(file, { start: s, end: e }) };
}

/** The plaintext of `r` (decrypted from its local sealed file) as a source for driver.put. */
function plainSource(r) {
  const M = media();
  const local = { ...r, local: 1 };
  return { length: r.bytes, open: (s, e) => Readable.from(M.readRangeRaw(local, s, e)) };
}

/**
 * Bring one file to where its area wants it: `want` (target, null = this
 * server), `form`, r.want_key. A rename on the same target when the form
 * stays, else a copy (old copy deleted afterwards).
 */
async function transfer(r, want, form) {
  const M = media();
  const from = r.target_id == null ? null : r.target_id;
  const fromKey = r.remote_key;
  const wantKey = r.want_key;
  if (want == null) {
    // the copy here becomes the only one: it must really be there, whole
    if (r.local !== 0 && from != null && !(await wholeHere(r))) {
      db().prepare('UPDATE plugin_media SET local = 0 WHERE id = ? AND target_id IS ?').run(r.id, from);
      r = { ...r, local: 0 };
    }
    if (r.local === 0) { try { await ensureLocal(r); } catch (e) { if (e && typeof e === 'object') e.side = 'source'; throw e; } }
    const ok = db().prepare(`UPDATE plugin_media SET target_id = NULL, remote_key = NULL, stored_form = NULL, nonce_prefix = NULL, remote_size = NULL,
      remote_mtime = NULL, missing_since = NULL, local = 1, push_error = NULL WHERE id = ? AND target_id IS ? AND remote_key IS ?`).run(r.id, from, fromKey);
    if (ok.changes) gone(from, fromKey);
    return;
  }
  const d = await driverFor(want);
  if (form === 'files' && !d.files) throw storageError('failed', 'this storage target holds no readable files');
  if (from === want && fromKey && r.stored_form === form && typeof d.move === 'function') {
    // same target, same form: rename (instant, no bytes travel)
    await d.move(fromKey, wantKey);
    const ok = db().prepare(`UPDATE plugin_media SET remote_key = ?, remote_mtime = NULL, missing_since = NULL, push_error = NULL
      WHERE id = ? AND target_id IS ? AND remote_key IS ?`).run(wantKey, r.id, from, fromKey);
    if (!ok.changes) gone(want, wantKey); // deleted meanwhile
    noteSuccess(want);
    return;
  }
  // the other target is the same place: it lies there already. Not known (one of them does not answer): copied as usual
  if (from != null && from !== want && r.stored_form === form && healthy(from) && !retiredAt(from) && await samePlace(from, want, r).catch(() => false) && await settled()) {
    const ok = db().prepare(`UPDATE plugin_media SET target_id = ?, remote_key = ?, missing_since = NULL, push_error = NULL
      WHERE id = ? AND target_id IS ? AND remote_key IS ?`).run(want, wantKey, r.id, from, fromKey);
    if (!ok.changes) gone(want, wantKey); // deleted meanwhile
    noteSuccess(want);
    return;
  }
  // → is it at its key there now?
  async function settled() {
    const h = await d.head(fromKey);
    if (!h || h.size !== sizeThere(r)) return false;
    if (fromKey !== wantKey) { if (typeof d.move !== 'function') return false; await d.move(fromKey, wantKey); }
    return true;
  }
  let cur = r;
  if (cur.local === 0) {
    try { cur = await ensureLocal(cur); } catch (e) { if (e && typeof e === 'object') e.side = 'source'; throw e; }
  }
  if (form === 'files' && await d.head(wantKey)) {
    // somebody put a file there on the target: the next scan takes it in (as a conflict copy)
    requestScan(r.plugin, r.area);
    await outOfTheWay(r, d, want);
  }
  const src = form === 'files' ? plainSource(cur) : sealedSource(cur);
  await d.put(wantKey, src);
  const h = await d.head(wantKey);
  if (!h || h.size !== src.length) throw storageError('length_mismatch', 'the copy on the target has the wrong size');
  let prefix = null;
  if (form === 'blocks') {
    const head = Buffer.alloc(M._sealed.HEADER_LEN);
    const fh = await fs.promises.open(M.fileOf(cur.plugin, cur.id), 'r');
    try { await fh.read(head, 0, head.length, 0); } finally { await fh.close(); }
    prefix = head.subarray(M._sealed.MAGIC_LEN).toString('hex');
  }
  const ok = db().prepare(`UPDATE plugin_media SET target_id = ?, remote_key = ?, stored_form = ?, nonce_prefix = ?, remote_size = ?, remote_mtime = NULL,
    missing_since = NULL, push_error = NULL, accessed_at = COALESCE(accessed_at, ?)
    WHERE id = ? AND target_id IS ? AND remote_key IS ? AND want_key IS ?`).run(want, wantKey, form, prefix, src.length, nowIso(), r.id, from, fromKey, wantKey);
  if (!ok.changes) { gone(want, wantKey); return; } // deleted, moved or changed meanwhile: the copy goes again
  if (from != null && (from !== want || fromKey !== wantKey)) gone(from, fromKey);
  noteSuccess(want);
}

/**
 * A file lies where `r` belongs. An area that is already there leaves it to its scan (processTransfers). One that is still moving is not
 * scanned yet: what was decided to be taken in gets the name of a conflict copy; what shows up only now is asked about first.
 */
async function outOfTheWay(r, d, want) {
  const a = rowOf(r.plugin, r.area);
  const exists = () => storageError('exists', 'a file of the same name is on the target');
  const root = `${rootOf(r.plugin, r.area)}/`;
  if (!a || !a.moving || typeof d.move !== 'function' || r.want_key.startsWith(`${root}${HIDDEN}/`)) throw exists();
  if (a.look === found.LOOK.SCAN) {
    db().prepare('UPDATE plugin_media_areas SET look = ? WHERE plugin = ? AND area = ? AND look = ?').run(found.LOOK.FIRST, a.plugin, a.area, found.LOOK.SCAN);
    throw exists();
  }
  // only what was decided to be taken in, never an area from before this, and never a file of ours: noted at whatever target
  if (a.look !== found.LOOK.TAKEN) throw exists();
  const mine = db().prepare('SELECT 1 FROM plugin_media WHERE target_id = ? AND remote_key = ? LIMIT 1');
  if (db().prepare('SELECT id FROM storage_targets').all().some((t) => mine.get(t.id, r.want_key))) throw exists();
  const h = await d.head(r.want_key);
  if (r.target_id != null && r.remote_key === r.want_key && h && h.size === r.bytes) throw exists();
  await d.move(r.want_key, root + conflictPath(r.want_key.slice(root.length)));
}

/**
 * Is the sealed file of `r` here in its full size? Only "there is no such
 * file" (in a media folder that is there) or another size means no. Any other
 * error (EIO, EACCES, EMFILE …, the folder missing: a volume not mounted) says
 * nothing about the file → StorageError local_io.
 */
async function wholeHere(r) {
  const M = media();
  try { return (await fs.promises.stat(M.fileOf(r.plugin, r.id))).size === M.sealedSize(r.bytes); } catch (e) {
    if (e.code !== 'ENOENT') throw storageError('local_io', e.message);
  }
  try {
    if (!(await fs.promises.stat(M.pluginDir(r.plugin))).isDirectory()) throw new Error('no folder');
  } catch (e) {
    // a plugin without one file here has no folder either (a new server after a restore)
    if (e.code !== 'ENOENT' || db().prepare('SELECT 1 FROM plugin_media WHERE plugin = ? AND local = 1 LIMIT 1').get(r.plugin)) {
      throw storageError('local_io', `the media folder is not there: ${e.message}`);
    }
  }
  return false;
}

/** wholeHere() at once, for a transaction: nothing can come in between. */
function wholeHereSync(r) {
  const M = media();
  let st;
  try { st = fs.statSync(M.fileOf(r.plugin, r.id), { throwIfNoEntry: false }); } catch (e) { throw storageError('local_io', e.message); }
  return !!st && st.size === M.sealedSize(r.bytes);
}

// rows of plugin_media looked at per slice (rowid range) by the worker's scans
const ROWS_STEP = 1000;
const TRANSFERS_MAX = 200;

function maxRowid() { return db().prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM plugin_media').get().m; }

/**
 * Files not where their area wants them (oldest rowid first, at most `max`):
 * the table is walked in rowid ranges with the event loop running in
 * between — never one statement over all files (a Drive has tens of
 * thousands, all in place nearly always). Not while another file still sits
 * under the wanted key, or its deletion is pending there. Files that cannot
 * move now (their place fails or is retired, or the only copy lies there) are
 * left out: they would fill the list and hold up the ones that can.
 */
async function pendingTransfers(max = TRANSFERS_MAX, here = false) {
  const q = db().prepare(`SELECT pm.*, ${WANT_SQL} AS want, a.form AS want_form FROM ${JOIN_SQL}
    WHERE pm.rowid > ? AND pm.rowid <= ? AND pm.ref_count > 0 AND NOT ${IN_PLACE_SQL} AND (${WANT_SQL} IS NULL OR NOT ${found.HELD_SQL}) ORDER BY pm.rowid`);
  // per candidate only (SQLite would look these up for every file of the range)
  const taken = db().prepare('SELECT 1 FROM plugin_media WHERE target_id IS ? AND remote_key = ? AND id <> ? LIMIT 1');
  const dying = db().prepare('SELECT 1 FROM plugin_media_gone WHERE target_id IS ? AND remote_key = ? LIMIT 1');
  const out = [];
  const usable = new Map();
  const ok = (t) => { if (!usable.has(t)) usable.set(t, healthy(t)); return usable.get(t); };
  await walkRowids(maxRowid(), ROWS_STEP, (lo, hi) => q.all(lo, hi), (list) => {
    for (const r of list) {
      if (r.want != null && !ok(r.want)) continue;
      if (here && r.local === 0 && r.want != null) continue; // no room to fetch it
      if (r.local === 0 && r.target_id != null && !ok(r.target_id)) continue;
      if (r.want_key != null && (taken.get(r.want, r.want_key, r.id) || dying.get(r.want, r.want_key))) continue;
      out.push(r);
      if (out.length >= max) return true;
    }
    return false;
  });
  return out;
}

const GROUP = 25;
/**
 * May a file that lies only at its target come here on its way to another one? Never over the limit of the cache or into the room this server
 * needs: else it waits. One that is larger than the whole cache comes alone.
 */
async function roomFor(r) {
  const limit = cacheLimit();
  const over = () => { const c = cachedBytes().cached; return c > 0 && c + r.bytes > limit; };
  if (over()) { await evict(Math.max(0, limit - r.bytes)); if (over() && !(r.bytes > limit)) return false; }
  try { const st = await fs.promises.statfs(media().mediaRoot().replace(/\/plugin-media$/, '') || '/'); return st.bavail * st.bsize >= r.bytes + FREE_MARGIN; } catch { return true; }
}

async function processTransfers(deadline, here = false) {
  const todo = await pendingTransfers(TRANSFERS_MAX, here);
  let wait = false;
  const s = slicer();
  let n = 0;
  for (const r of todo) {
    if (Date.now() > deadline) return;
    // group by group: what has gone to its place leaves this server and the old one before the next
    if (n && n % GROUP === 0) { await processGone(deadline); await evict(); }
    n++;
    await s.pause();
    const want = r.want == null ? null : r.want;
    if (want != null && (!healthy(want) || found.held(rowOf(r.plugin, r.area)))) continue;
    // a readable copy on a target (form 'files') only of a file the virus scan let through
    if (want != null && r.want_form === 'files' && (r.scan_blocked || r.scan_state === 'pending')) continue;
    if (r.local === 0 && r.target_id != null && !healthy(r.target_id)) continue;
    if (r.local === 0 && want != null && !(await roomFor(r))) {
      wait = true;
      if (r.push_error !== 'no_room') db().prepare("UPDATE plugin_media SET push_error = 'no_room' WHERE id = ?").run(r.id);
      continue;
    }
    try {
      await transfer(r, want, want == null ? 'blocks' : r.want_form);
    } catch (e) {
      const which = e && e.side === 'source' ? r.target_id : want;
      db().prepare('UPDATE plugin_media SET push_error = ? WHERE id = ?').run(String((e && e.code) || 'failed'), r.id);
      if (isTargetError(e) && which != null) noteFailure(which, e);
      else logger.warn({ plugin: r.plugin, media: r.id, err: e && e.message }, 'plugin media areas: copy failed');
      // a file in the way on the target: the scan takes it in as a conflict copy, then this one goes there
      if (e && e.code === 'exists') requestScan(r.plugin, r.area);
    }
  }
  // those that wait for room do not hold up what is here
  if (wait && !here) await processTransfers(deadline, true);
}

function finishMoves() {
  const moving = db().prepare('SELECT * FROM plugin_media_areas WHERE moving = 1').all();
  for (const a of moving) {
    if (pendingOf(a.plugin, a.area).count) continue;
    db().prepare("UPDATE plugin_media_areas SET target_id = moving_to, moving = 0, moving_to = NULL, updated_at = datetime('now') WHERE plugin = ? AND area = ? AND moving = 1")
      .run(a.plugin, a.area);
    try {
      require('../activity').log('plugin_media_area_moved', `Plugin "${a.plugin}": area "${a.label}" moved`, {
        source: 'system', severity: 'info', details: { plugin: a.plugin, area: a.area, targetId: a.moving_to, form: a.form },
      });
    } catch { /* best-effort */ }
  }
}

// ─── Cache ──────────────────────────────────────

function cacheLimit() {
  let v = null;
  try { v = settings().get(CACHE_SETTING, null); } catch { v = null; }
  const n = v == null || v === '' ? NaN : Number(v);
  return Number.isSafeInteger(n) && n >= CACHE_MIN ? n : CACHE_DEFAULT;
}

function setCacheLimit(bytes) {
  if (bytes !== null && (!Number.isSafeInteger(bytes) || bytes < CACHE_MIN || bytes > CACHE_MAX)) throw new AreaError('invalid', 'cache limit out of range');
  settings().set(CACHE_SETTING, bytes == null ? '' : String(bytes));
  kick();
  return cacheLimit();
}

/** Bytes of the local copies of remote files: { cached, kept } — `kept` those of a target at risk (never dropped, they do not count). */
function cachedBytes() {
  // idx_plugin_media_cached (local, target_id, bytes): the sums without touching the rows
  const out = { cached: 0, kept: 0 };
  for (const r of db().prepare('SELECT target_id, SUM(bytes) AS b FROM plugin_media WHERE local = 1 AND target_id IS NOT NULL GROUP BY target_id').all()) {
    out[atRisk(r.target_id) ? 'kept' : 'cached'] += r.b;
  }
  return out;
}

const PENDING_SQL = `SELECT COALESCE(SUM(pm.bytes), 0) AS b FROM ${JOIN_SQL} WHERE pm.local = 1 AND NOT ${IN_PLACE_SQL}`;
// without the files waiting for a retired target: they wait for the administrator, not for the network
const PENDING_LIVE_SQL = `${PENDING_SQL} AND (${WANT_SQL} IS NULL OR ${WANT_SQL} NOT IN ${RETIRED_SQL})`;

/**
 * { cached (local copies of remote files), kept (those of a target that fails
 * or is retired — never dropped, not part of `cached`), pending (local files
 * still to be copied), limit } in bytes. For the admin pages and an upload while a
 * target is down — the worker itself never sums the pending files.
 */
function cacheStats() {
  return { ...cachedBytes(), pending: db().prepare(PENDING_SQL).get().b, limit: cacheLimit(), default: CACHE_DEFAULT };
}

/**
 * Drop the least recently used local copies of remote files until the cache
 * fits (asynchronous deletes, the event loop runs between the files). Never
 * one of a target that fails or is retired, and each only after the target has
 * just confirmed its own copy: the one here may be the last. → files dropped.
 */
/** down to `limit` bytes */
async function evict(limit = cacheLimit()) {
  let used = cachedBytes().cached;
  if (used <= limit) return 0;
  // of these areas files are missing, or nobody has looked yet: the copies here may be the last ones
  const keeps = JSON.stringify([...require('./mediaCheck').keeps()]);
  const cands = db().prepare(`SELECT pm.id, pm.plugin, pm.area, pm.bytes, pm.target_id, pm.remote_key, pm.stored_form, pm.remote_size FROM ${JOIN_SQL}
    WHERE pm.local = 1 AND pm.target_id IS NOT NULL AND pm.missing_since IS NULL AND pm.target_id NOT IN ${AT_RISK_SQL} AND ${IN_PLACE_SQL}
      AND NOT (pm.stored_form = 'blocks' AND pm.plugin || '/' || pm.area IN (SELECT value FROM json_each(?)))
    ORDER BY COALESCE(pm.accessed_at, pm.created_at) ASC LIMIT 1000`).all(keeps);
  const drop = db().prepare('UPDATE plugin_media SET local = 0 WHERE id = ?');
  const s = slicer();
  const deadline = Date.now() + TICK_BUDGET_MS;
  const scan = new Set(); // "plugin/area" where a readable file is not on the target: looked at once
  let n = 0;
  for (const c of cands) {
    if (used <= limit || Date.now() > deadline) break;
    if (fetching.has(c.id) || atRisk(c.target_id)) continue;
    await s.pause();
    if (!(await confirmed(c, scan))) continue;
    if (fetching.has(c.id) || atRisk(c.target_id)) continue;
    try { await fs.promises.rm(media().fileOf(c.plugin, c.id), { force: true }); } catch { continue; }
    // read meanwhile (ensureLocal of a request): the copy is back, keep it
    if (fetching.has(c.id)) continue;
    drop.run(c.id);
    used -= c.bytes;
    n++;
    await s.pause();
  }
  for (const k of scan) requestScan(k.slice(0, k.indexOf('/')), k.slice(k.indexOf('/') + 1));
  return n;
}

const unconfirmed = new Map(); // media id → when its target did not have the file (evict)

/** Does the target have the copy of `c` right now, in its full size? (`scan`: areas to look at when not) */
async function confirmed(c, scan, now = Date.now()) {
  if (now - (unconfirmed.get(c.id) || 0) < UNCONFIRMED_MS) return false;
  let h;
  try { h = await (await driverFor(c.target_id)).head(c.remote_key); } catch (e) {
    // „denied“ may be this one file
    if (isTargetError(e) && e.code !== 'denied') { noteFailure(c.target_id, e); return false; }
    h = null;
  }
  if (h && h.size === sizeThere(c)) { unconfirmed.delete(c.id); return true; }
  if (unconfirmed.size > 10000) unconfirmed.clear();
  unconfirmed.set(c.id, now);
  logger.warn({ plugin: c.plugin, media: c.id }, 'plugin media areas: the storage target does not have this file — its copy here stays');
  if (c.stored_form === 'files') scan.add(`${c.plugin}/${c.area}`);
  return false;
}

/**
 * Before an upload of `length` bytes to a plugin with areas: room on this
 * server, and no pile-up while a target is down. Throws AreaError
 * server_full (507) / storage_unavailable (503).
 */
function capacityCheck(plugin, length) {
  if (!declared(plugin)) return;
  try {
    const s = fs.statfsSync(media().mediaRoot().replace(/\/plugin-media$/, '') || '/');
    if (s.bavail * s.bsize < length + FREE_MARGIN) throw new AreaError('server_full', 'not enough free space on this server', 507);
  } catch (e) { if (e instanceof AreaError) throw e; }
  if (anyFailing() && db().prepare(PENDING_LIVE_SQL).get().b + length > cacheLimit()) {
    throw new AreaError('storage_unavailable', 'a storage target is not reachable and the files waiting for it fill the cache', 503);
  }
}

// ─── Changes made on the target (form 'files') ──

const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif',
  bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', svg: 'image/svg+xml', avif: 'image/avif',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo', '3gp': 'video/3gpp',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', xml: 'application/xml',
  html: 'text/html', htm: 'text/html', rtf: 'application/rtf', zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar',
  '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar', doc: 'application/msword', xls: 'application/vnd.ms-excel',
  ppt: 'application/vnd.ms-powerpoint', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet', odp: 'application/vnd.oasis.opendocument.presentation',
};

function extOf(p) { const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(p || '')); return m ? m[1].toLowerCase() : ''; }

/** A file found on the target: its type from the extension (application/octet-stream when unknown). */
function mimeOf(p) { return MIME_BY_EXT[extOf(p)] || 'application/octet-stream'; }

/** "Fotos/a.jpg" → "Fotos/a (Konflikt 2026-10-26 120005).jpg" */
function conflictPath(p, now = new Date()) {
  const slash = p.lastIndexOf('/');
  const dir = slash >= 0 ? p.slice(0, slash + 1) : '';
  const name = p.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  const stamp = now.toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '');
  return dot > 0 ? `${dir}${name.slice(0, dot)} (Konflikt ${stamp})${name.slice(dot)}` : `${dir}${name} (Konflikt ${stamp})`;
}

/**
 * Take a readable file found on the target into the area as a new media
 * file (claimed, read once for size and SHA-256 — no local copy; it is read
 * from the target). `like`: the file it replaces (owner, name, type kept).
 * → the new row, or null when it changed while being read.
 */
async function importRemote(a, d, entry, p, like) {
  const M = media();
  const id = crypto.randomBytes(16).toString('hex');
  const key = crypto.randomBytes(32);
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const stream = await d.get(entry.key, null);
  try {
    for await (const c of stream) { hash.update(c); bytes += c.length; }
  } finally { if (typeof stream.destroy === 'function') stream.destroy(); }
  if (bytes !== entry.size || bytes < 1) return null;
  const mime = like && extOf(like.path || like.version_of) === extOf(p) ? like.mime : mimeOf(p);
  const r = { id, plugin: a.plugin, path: p, version_of: null };
  const now = nowIso();
  db().prepare(`INSERT INTO plugin_media (id, plugin, owner_user_id, mime, bytes, sha256, created_at, ref_count, claimed_at, key_enc, name,
    area, path, target_id, remote_key, want_key, stored_form, remote_size, remote_mtime, local)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'files', ?, ?, 0)`).run(id, a.plugin, like ? like.owner_user_id : null, mime, bytes,
    hash.digest('hex'), now, now, M._wrapKey(key, id), like ? like.name : null, a.area, p, a.target_id, entry.key, wantKeyOf(r, a), bytes,
    entry.mtime == null ? null : entry.mtime);
  return freshRow(id);
}

function journal(a, type, mediaId, previousId, p, lost = false) {
  return db().prepare('INSERT INTO plugin_media_changes (plugin, area, type, media_id, previous_id, path, at, lost) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(a.plugin, a.area, type, mediaId, previousId, p, nowIso(), lost ? 1 : 0).lastInsertRowid;
}

/**
 * A file changed on the target: the new content becomes a new media file
 * at the path; the old one a version of it when its bytes are still here
 * (a local copy; the worker puts it into .gcdrive/versions), else it is gone.
 */
async function takeChanged(a, d, r, entry, out) {
  const p = r.path;
  const keep = r.local === 1 && fs.existsSync(media().fileOf(r.plugin, r.id));
  // free the path and the key first
  db().prepare(`UPDATE plugin_media SET path = NULL, version_of = ?, version_at = ?, target_id = NULL, remote_key = NULL, stored_form = NULL,
    nonce_prefix = NULL, remote_size = NULL, remote_mtime = NULL, missing_since = NULL WHERE id = ?`).run(p, nowIso(), r.id);
  let fresh;
  try { fresh = await importRemote(a, d, entry, p, r); } catch (e) {
    // put the old file back as it was
    db().prepare(`UPDATE plugin_media SET path = ?, version_of = NULL, version_at = NULL, target_id = ?, remote_key = ?, stored_form = 'files',
      remote_size = ?, remote_mtime = ? WHERE id = ?`).run(p, a.target_id, r.remote_key, r.remote_size, r.remote_mtime, r.id);
    throw e;
  }
  if (!fresh) {
    db().prepare(`UPDATE plugin_media SET path = ?, version_of = NULL, version_at = NULL, target_id = ?, remote_key = ?, stored_form = 'files',
      remote_size = ?, remote_mtime = ? WHERE id = ?`).run(p, a.target_id, r.remote_key, r.remote_size, r.remote_mtime, r.id);
    return;
  }
  if (keep) setWant(r.id);
  else media().forget(r.plugin, r.id);
  out.push({ type: 'changed', mediaId: fresh.id, previous: keep ? r.id : null, path: p, seq: journal(a, 'changed', fresh.id, keep ? r.id : null, p) });
}

const BATCH_ROWS = 500;

/** fn(batch) for `list` in batches of BATCH_ROWS, each in one transaction, the event loop running in between. */
async function inBatches(list, fn) {
  for (let i = 0; i < list.length; i += BATCH_ROWS) {
    db().transaction(() => fn(list.slice(i, i + BATCH_ROWS)))();
    if (i + BATCH_ROWS < list.length) await new Promise((r) => setImmediate(r));
  }
}

const scanning = new Map(); // "plugin/area" → Promise

/** A scan of the area soon (a readable file was not what was stored). */
function requestScan(pluginId, area) {
  if (pluginId == null || area == null) return;
  db().prepare('UPDATE plugin_media_areas SET scanned_at = NULL WHERE plugin = ? AND area = ?').run(pluginId, area);
  kick();
}

/**
 * Look for changes made on the target of a readable area (form 'files'):
 *   * a file with another size or time → changed (takeChanged);
 *   * a new file → taken in as a new media file at its path (a file the
 *     area still wants to put there → the new one becomes a conflict copy);
 *   * a missing file → marked, and removed when it is still missing at the
 *     next scan — unless more than MASS_MIN and MASS_SHARE of the area's
 *     files go at once, all of its files do, or, after the target failed,
 *     more than a few (OUTAGE_MIN, OUTAGE_SHARE): an empty or another disk is
 *     no deletion (scan error mass_missing until the administrator confirms).
 *     Nothing of a retired target is scanned.
 * Files changed in the last minute wait for the next scan. Every change goes
 * into the journal (gc.media.areas.changes) and the plugin's hook
 * mediaChanged({ area, seq }) is called. → { files, added, changed, removed,
 * missing } or null when the area is not scanned (other form, moving, …).
 */
function scanArea(pluginId, area) {
  const k = `${pluginId}/${area}`;
  if (scanning.has(k)) return scanning.get(k);
  const p = doScan(pluginId, area).finally(() => scanning.delete(k));
  scanning.set(k, p);
  return p;
}

// what a scan needs of a file (takeChanged and importRemote read the same row)
const SCAN_COLS = 'id, plugin, area, path, version_of, name, mime, owner_user_id, local, remote_key, remote_size, remote_mtime, missing_since';

async function doScan(pluginId, area) {
  const a = rowOf(pluginId, area);
  if (!a || a.form !== 'files' || a.target_id == null || a.moving || found.held(a) || retiredAt(a.target_id)) return null;
  const setScan = (error, stats) => db().prepare(`UPDATE plugin_media_areas SET scanned_at = ?, scan_error = ?, scan_stats = ?
    WHERE plugin = ? AND area = ?`).run(nowIso(), error, stats ? JSON.stringify(stats) : a.scan_stats, pluginId, area);
  let d;
  let entries;
  // files of this area that have another name just now, while it is looked whether they are an old copy (removeOld): not missing, and as long as
  // there is one nothing is removed here
  const renamed = new Set();
  const noteRenamed = () => { for (const g of db().prepare('SELECT remote_key FROM plugin_media_gone WHERE parked IS NOT NULL').all()) if (g.remote_key.startsWith(`${rootOf(pluginId, area)}/`)) renamed.add(g.remote_key); };
  noteRenamed();
  try {
    d = await driverFor(a.target_id);
    if (typeof d.list !== 'function') return null;
    entries = await d.list(rootOf(pluginId, area));
  } catch (e) {
    if (isTargetError(e)) noteFailure(a.target_id, e);
    if (retiredAt(a.target_id)) return null; // retired meanwhile
    // a "yes" to removals was for what was missing then, not for what an outage leaves
    db().prepare('UPDATE plugin_media_areas SET scanned_at = ?, scan_error = ?, scan_stats = ?, confirm_removals = 0 WHERE plugin = ? AND area = ?')
      .run(nowIso(), String((e && e.code) || 'failed'), outageStats(a.scan_stats), pluginId, area);
    return null;
  }
  if (retiredAt(a.target_id)) return null;
  noteSuccess(a.target_id);
  const started = Date.now();
  const root = rootOf(pluginId, area) + '/';
  // one slicer for the whole scan: what each step below reads counts together, and a step never starts in the
  // slice of the listing, of the step before or of the last area's scan
  const sl = slicer();
  await sl.yieldNow();
  // the area's files in rowid ranges (a Drive area holds tens of thousands), only what is needed of them
  const mine = [];
  const byKey = new Map();
  const mineQ = db().prepare(`SELECT ${SCAN_COLS} FROM plugin_media WHERE rowid > ? AND rowid <= ? AND plugin = ? AND area = ? AND target_id = ?
    AND stored_form = 'files' AND remote_key IS NOT NULL`);
  await walkRowids(maxRowid(), ROWS_STEP, (lo, hi) => mineQ.all(lo, hi, pluginId, area, a.target_id), (list) => { for (const r of list) { mine.push(r); byKey.set(r.remote_key, r); } });
  await sl.yieldNow();
  const wanted = new Set();
  const wantQ = db().prepare(`SELECT want_key FROM plugin_media WHERE rowid > ? AND rowid <= ? AND plugin = ? AND area = ? AND want_key IS NOT NULL
    AND NOT (target_id IS ? AND remote_key IS want_key)`).pluck();
  await walkRowids(maxRowid(), ROWS_STEP, (lo, hi) => wantQ.all(lo, hi, pluginId, area, a.target_id), (list) => { for (const k of list) wanted.add(k); });
  await sl.yieldNow();
  // deletions still due below the area's folder, in pages of the index (after the files: one deleted meanwhile is in either)
  const tomb = new Set();
  const tombQ = db().prepare('SELECT remote_key FROM plugin_media_gone WHERE target_id = ? AND remote_key > ? AND remote_key < ? ORDER BY remote_key LIMIT ?').pluck();
  const rootEnd = root.slice(0, -1) + '0'; // '0' follows '/'
  for (let from = root; ;) {
    const page = tombQ.all(a.target_id, from, rootEnd, ROWS_STEP);
    for (const k of page) tomb.add(k);
    if (page.length < ROWS_STEP) break;
    from = page[page.length - 1];
    await sl.pause();
  }
  const seen = new Set();
  const changed = [];
  const added = [];
  const adopt = []; // [mtime, id]: first look after our own upload
  for (const e of entries) {
    await sl.pause();
    if (!e.key.startsWith(root)) continue;
    const r = byKey.get(e.key);
    if (r) seen.add(e.key);
    const rel = e.key.slice(root.length);
    if (rel.startsWith(HIDDEN + '/') || tomb.has(e.key)) continue;
    if (e.mtime != null && started - e.mtime < SCAN_SETTLE_MS) continue;
    if (r) {
      if (r.remote_mtime == null) {
        // first look after our own upload: adopt the target's time
        if (e.size === r.remote_size) adopt.push([e.mtime, r.id]);
        else changed.push([r, e]);
      } else if (e.size !== r.remote_size || (e.mtime != null && Math.abs(e.mtime - r.remote_mtime) > MTIME_SLACK_MS)) {
        changed.push([r, e]);
      }
      continue;
    }
    added.push([e, rel]);
  }
  if (a.look === found.LOOK.SCAN && await found.atFirstScan(a, added)) return null;
  // one transaction per slice instead of a commit per file
  const setMtime = db().prepare('UPDATE plugin_media SET remote_mtime = ? WHERE id = ?');
  await sl.yieldNow();
  await inBatches(adopt, (batch) => { for (const [m, id] of batch) setMtime.run(m, id); });
  await sl.yieldNow();
  // missing: marked now, removed when still missing at the next scan
  noteRenamed();
  const missing = mine.filter((r) => !seen.has(r.remote_key) && !renamed.has(r.remote_key));
  const toRemove = renamed.size ? [] : missing.filter((r) => r.missing_since != null);
  const mark = db().prepare('UPDATE plugin_media SET missing_since = ? WHERE id = ?');
  const clear = db().prepare('UPDATE plugin_media SET missing_since = NULL WHERE id = ?');
  const at = nowIso();
  await sl.pause();
  await inBatches(missing.filter((r) => r.missing_since == null), (batch) => { for (const r of batch) mark.run(at, r.id); });
  await inBatches(mine.filter((r) => r.missing_since != null && seen.has(r.remote_key)), (batch) => { for (const r of batch) clear.run(r.id); });
  await sl.yieldNow();
  const out = [];
  let error = null;
  const massLimit = Math.max(MASS_MIN, Math.floor(mine.length * MASS_SHARE));
  const outage = !!(parseStats(a.scan_stats) || {}).outage;
  // (not even the area's folder is there: another disk, or none)
  const suspicious = toRemove.length > massLimit || !!entries.none || (mine.length > 1 && missing.length === mine.length)
    || (outage && (missing.length > OUTAGE_MIN || missing.length >= mine.length * OUTAGE_SHARE));
  if (toRemove.length && suspicious && !a.confirm_removals) {
    error = 'mass_missing';
    if (a.scan_error !== 'mass_missing') {
      try {
        require('../activity').log('plugin_media_area_missing', `Plugin "${pluginId}": ${missing.length} files of area "${a.label}" are missing on storage target "${targetLabel(a.target_id)}" — nothing was removed; confirm it or bring them back`, {
          source: 'system', severity: 'warning', details: { plugin: pluginId, area, targetId: a.target_id, count: missing.length },
        });
      } catch { /* best-effort */ }
    }
  } else {
    for (const r of toRemove) {
      await sl.pause();
      if (retiredAt(a.target_id)) return null;
      media().forget(pluginId, r.id);
      const pth = r.path != null ? r.path : r.version_of;
      out.push({ type: 'removed', mediaId: r.id, path: pth, version: r.version_of != null, seq: journal(a, 'removed', r.id, null, pth) });
    }
    if (a.confirm_removals) db().prepare('UPDATE plugin_media_areas SET confirm_removals = 0 WHERE plugin = ? AND area = ?').run(pluginId, area);
  }
  let imports = 0;
  for (const [r, e] of changed) {
    if (Date.now() - started > SCAN_BUDGET_MS || imports >= SCAN_MAX_IMPORTS) break;
    try { await takeChanged(a, d, r, e, out); imports++; } catch (err) {
      logger.warn({ plugin: pluginId, area, key: e.key, err: err.message }, 'plugin media areas: taking a changed file failed');
    }
  }
  // gone or taken since the files were read: neither a new file nor in anybody's way
  const goneNow = db().prepare('SELECT 1 FROM plugin_media_gone WHERE target_id = ? AND remote_key = ? LIMIT 1');
  const hereNow = db().prepare('SELECT 1 FROM plugin_media WHERE target_id = ? AND remote_key = ? LIMIT 1');
  for (const [e, rel] of added) {
    await sl.pause();
    if (goneNow.get(a.target_id, e.key) || hereNow.get(a.target_id, e.key)) continue;
    if (Date.now() - started > SCAN_BUDGET_MS || imports >= SCAN_MAX_IMPORTS) break;
    let pth;
    try { pth = cleanPath(rel); } catch { continue; }
    try {
      let entry = e;
      if (wanted.has(e.key) || pathTaken(pluginId, area, pth, '')) {
        // the area still wants to put one of its files there: keep this one as a conflict copy
        const cp = conflictPath(pth);
        if (typeof d.move !== 'function') continue;
        await d.move(e.key, root + cp);
        entry = { ...e, key: root + cp };
        pth = cp;
      }
      const fresh = await importRemote(a, d, entry, pth, null);
      if (!fresh) continue;
      imports++;
      out.push({ type: 'added', mediaId: fresh.id, previous: null, path: pth, seq: journal(a, 'added', fresh.id, null, pth) });
    } catch (err) {
      logger.warn({ plugin: pluginId, area, key: e.key, err: err.message }, 'plugin media areas: taking a new file failed');
    }
  }
  const stats = { files: entries.length, added: out.filter((c) => c.type === 'added').length, changed: out.filter((c) => c.type === 'changed').length,
    removed: out.filter((c) => c.type === 'removed').length, missing: missing.length - toRemove.length + (error ? toRemove.length : 0) };
  // files are still missing since the target failed: the next scan asks as well
  if (outage && stats.missing) stats.outage = true;
  setScan(error, stats);
  // it is the right place once a file of the area is there: an empty folder may be the one a disk is still to be mounted on
  if (a.look === found.LOOK.TAKEN) db().prepare('UPDATE plugin_media_areas SET look = 0 WHERE plugin = ? AND area = ? AND look = ?').run(pluginId, area, found.LOOK.TAKEN);
  if (a.look === found.LOOK.SCAN && (seen.size || stats.added)) db().prepare('UPDATE plugin_media_areas SET look = 0 WHERE plugin = ? AND area = ? AND look = ?').run(pluginId, area, found.LOOK.SCAN);
  db().prepare('DELETE FROM plugin_media_changes WHERE at < ?').run(new Date(Date.now() - CHANGES_KEEP_MS).toISOString());
  if (out.length) {
    const seq = out[out.length - 1].seq;
    require('./runtime').call(pluginId, 'mediaChanged', { area, seq, count: out.length }, 10000).catch(() => { /* not running: the journal waits */ });
    kick();
  }
  return stats;
}

// plugins that ask with `lost: true`: they keep an older version of a file whose newest bytes are lost (removeForGood)
const knowsLost = new Set();

/**
 * gc.media.areas.changes(area, { since, limit, lost }) → { changes: [{ seq, type, mediaId, previous, path, at, lost? }], next, more }.
 * `lost` of a removed file: its bytes went with a storage target, nobody deleted it — versions of it may still be here.
 */
function changes(pluginId, area, { since = 0, limit = 500, lost = false } = {}) {
  if (!rowOf(pluginId, area)) throw new AreaError('invalid', 'unknown area');
  if (lost === true) knowsLost.add(pluginId);
  const s = Number.isSafeInteger(since) && since >= 0 ? since : 0;
  const n = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, CHANGES_PAGE_MAX) : 500;
  const list = db().prepare('SELECT * FROM plugin_media_changes WHERE plugin = ? AND area = ? AND seq > ? ORDER BY seq LIMIT ?').all(pluginId, area, s, n + 1);
  const more = list.length > n;
  const page = list.slice(0, n).map((c) => ({ seq: c.seq, type: c.type, mediaId: c.media_id, previous: c.previous_id, path: c.path, at: c.at,
    ...(c.lost ? { lost: true } : {}) }));
  return { changes: page, next: page.length ? page[page.length - 1].seq : s, more };
}

/** Areas due for a scan (form 'files', on a target, not moving, healthy, last scan ≥ 15 min ago). */
function scansDue(now = Date.now()) {
  const due = db().prepare(`SELECT plugin, area, target_id, scanned_at FROM plugin_media_areas a WHERE form = 'files' AND target_id IS NOT NULL AND moving = 0 AND NOT ${found.HELD_SQL}`).all();
  return due.filter((a) => healthy(a.target_id, now) && (!a.scanned_at || now - Date.parse(a.scanned_at) >= SCAN_EVERY_MS));
}

let scanRun = null;
/** Start the due scans one after another in the background (never awaited by tick). */
function startScans() {
  if (scanRun) return;
  scanRun = (async () => {
    await found.run();
    for (const a of scansDue()) {
      try { await require('../../utils/loopStall').withTask('plugins.mediaAreas.scan', () => scanArea(a.plugin, a.area)); } catch (e) { logger.warn({ plugin: a.plugin, area: a.area, err: e.message }, 'plugin media areas: scan failed'); }
    }
    await require('./mediaCheck').run();
  })().catch((e) => logger.warn({ err: e.message }, 'plugin media areas: scans failed')).finally(() => { scanRun = null; });
}

/** One run of the worker: deletions, copies, finished moves, the cache, due scans. */
async function tick() {
  if (running) { again = true; return running; }
  running = (async () => {
    do {
      again = false;
      const deadline = Date.now() + TICK_BUDGET_MS;
      try { await processGone(deadline); } catch (e) { logger.warn({ err: e.message }, 'plugin media areas: deletions failed'); }
      try { await processTransfers(deadline); } catch (e) { logger.warn({ err: e.message }, 'plugin media areas: copies failed'); }
      try { finishMoves(); } catch (e) { logger.warn({ err: e.message }, 'plugin media areas: finishing moves failed'); }
      try { await evict(); } catch (e) { logger.warn({ err: e.message }, 'plugin media areas: cache clean-up failed'); }
      if (timer) runRemovals().catch((e) => logger.warn({ err: e.message }, 'storage target removal failed'));
      if (timer) { try { startScans(); } catch (e) { logger.warn({ err: e.message }, 'plugin media areas: scans failed'); } }
    } while (again && timer);
  })();
  try { await running; } finally { running = null; }
}

function start() {
  if (timer) return;
  timer = setInterval(() => {
    require('../../utils/loopStall').withTask('plugins.mediaAreas', tick).catch((e) => logger.warn({ err: e.message }, 'plugin media areas: worker failed'));
  }, TICK_MS);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

// ─── Plugin removal, storage target usage ───────

/** "Alles löschen": every remote copy of the plugin goes, its areas too. */
function removeAllOf(pluginId) {
  const remote = db().prepare('SELECT target_id, remote_key FROM plugin_media WHERE plugin = ? AND target_id IS NOT NULL').all(pluginId);
  for (const r of remote) gone(r.target_id, r.remote_key);
  db().prepare('DELETE FROM plugin_media_areas WHERE plugin = ?').run(pluginId);
  db().prepare('DELETE FROM plugin_media_changes WHERE plugin = ?').run(pluginId);
}

function pluginName(id) {
  try { const p = require('./registry').get(id); return p ? p.name : id; } catch { return id; }
}

/** storageTargets.usedBy: the areas kept on (or moving to) a target, and files still stored there. */
function usageProvider(targetId) {
  const out = [];
  const areas = db().prepare('SELECT plugin, area, label FROM plugin_media_areas WHERE target_id = ? OR (moving = 1 AND moving_to = ?)').all(targetId, targetId);
  for (const a of areas) out.push({ kind: 'area', plugin: a.plugin, pluginName: pluginName(a.plugin), area: a.area, label: a.label });
  const files = db().prepare('SELECT plugin, COUNT(*) AS n FROM plugin_media WHERE target_id = ? GROUP BY plugin').all(targetId);
  for (const f of files) if (!out.some((o) => o.plugin === f.plugin)) out.push({ kind: 'files', plugin: f.plugin, pluginName: pluginName(f.plugin), count: f.n });
  return out;
}

// ─── Retired targets (docs/storage-targets.md "Retired targets") ──

/** The driver of a target, also of a retired one (the checks below only). */
async function probeDriver(id) { return driverOverride ? driverOverride(id) : targets().driverOf(targets().rowOf(id)); }

/**
 * Look for a few files of every area stored on target `id`
 * → [{ plugin, area, label, checked, found }]. Throws when it does not answer.
 */
async function sampleFiles(id) {
  const d = await probeDriver(id);
  const groups = db().prepare('SELECT plugin, area FROM plugin_media WHERE target_id = ? GROUP BY plugin, area').all(id);
  const pick = db().prepare('SELECT remote_key FROM plugin_media WHERE target_id = ? AND plugin = ? AND area IS ? ORDER BY RANDOM() LIMIT ?');
  const out = [];
  for (const g of groups) {
    const a = g.area == null ? null : rowOf(g.plugin, g.area);
    const o = { plugin: g.plugin, area: g.area, label: a ? a.label : g.area, checked: 0, found: 0 };
    for (const f of pick.all(id, g.plugin, g.area, SAMPLE_FILES)) {
      o.checked++;
      if (await d.head(f.remote_key)) o.found++;
    }
    out.push(o);
  }
  return out;
}

/** Check target `id` → { check, answers } (answers: connected and its folder is there). */
async function probe(id) {
  const check = await targets().check(id);
  return { check, answers: check.ok || check.steps.some((s) => s.step === 'folder' && s.ok) };
}

/**
 * The administrator retires target `id`: nothing goes there or is read or
 * deleted there any more, no scans, no messages. Only for a target that does
 * not answer, or answers without the files (another or an empty disk). No
 * file, media id or journal entry changes. → the target's view
 * @throws {StorageError} not_found, reachable
 */
async function retire(id) {
  const row = targets().rowOf(id);
  if (!row) throw storageError('not_found', 'no such storage target');
  if (row.retired_at) return targets().get(row.id);
  if ((await probe(row.id)).answers) {
    let s = null;
    try { s = await sampleFiles(row.id); } catch { s = null; }
    if (s && (!s.length || s.some((x) => x.found))) throw storageError('reachable', 'the storage target answers');
  }
  setRetired(row);
  return targets().get(row.id);
}

function setRetired(row) {
  db().prepare('UPDATE storage_targets SET retired_at = ?, failing_since = NULL, failing_error = NULL, failing_alerted = 0 WHERE id = ?').run(nowIso(), row.id);
  db().prepare('UPDATE plugin_media_areas SET confirm_removals = 0 WHERE target_id = ?').run(row.id);
  healthMap().delete(row.id);
  drivers.delete(row.id);
}

/**
 * Use a retired target again: it must answer and still hold files of every
 * area stored there — else an empty disk would count as "everything deleted".
 * Files missing all the same wait for the administrator (outage, doScan).
 * @throws {StorageError} not_found, unreachable (`check`), files_missing (`areas`: labels)
 */
async function reactivate(id) {
  const row = targets().rowOf(id);
  if (!row) throw storageError('not_found', 'no such storage target');
  if (!row.retired_at) return targets().get(row.id);
  const p = await probe(row.id);
  if (row.removing_at) throw storageError('in_use', 'the storage target is being removed');
  if (!p.answers) throw Object.assign(storageError('unreachable', 'the storage target does not answer'), { check: p.check });
  let s;
  try { s = await sampleFiles(row.id); } catch (e) { throw Object.assign(storageError('unreachable', e.message), { check: p.check }); }
  const without = s.filter((x) => x.checked && !x.found);
  if (without.length) throw Object.assign(storageError('files_missing', 'the files stored there are not there'), { areas: without.map((x) => x.label) });
  db().transaction(() => {
    db().prepare('UPDATE storage_targets SET retired_at = NULL WHERE id = ?').run(row.id);
    db().prepare('UPDATE plugin_media SET missing_since = NULL WHERE target_id = ? AND missing_since IS NOT NULL').run(row.id);
    db().prepare('UPDATE plugin_media_areas SET confirm_removals = 0 WHERE target_id = ?').run(row.id);
    markOutage(row.id);
  })();
  kick();
  return targets().get(row.id);
}

/**
 * What keeps target `id` in use, counted: per area { plugin, pluginName, area,
 * label, count, bytes, here, waiting, only } — `here`: a copy lies on this
 * server too; `waiting`: only on this server, not copied yet; `only`: on the
 * target alone (each { count, bytes }). For the page's "Warum?".
 */
async function targetUsage(id) {
  const tid = Number(id);
  const q = db().prepare(`SELECT pm.plugin, pm.area, a.label,
      CASE WHEN pm.target_id IS NULL THEN 'waiting' WHEN pm.local = 1 THEN 'here' ELSE 'only' END AS k, COUNT(*) AS n, SUM(pm.bytes) AS b
    FROM plugin_media pm LEFT JOIN plugin_media_areas a ON a.plugin = pm.plugin AND a.area = pm.area
    WHERE pm.rowid > ? AND pm.rowid <= ? AND (pm.target_id = ? OR (pm.target_id IS NULL AND ${WANT_SQL} = ?)) GROUP BY pm.plugin, pm.area, k`);
  const out = new Map();
  const entry = (plugin, area, label) => {
    const k = `${plugin}/${area}`;
    if (!out.has(k)) {
      const zero = () => ({ count: 0, bytes: 0 });
      out.set(k, { plugin, pluginName: pluginName(plugin), area, label: label || area, count: 0, bytes: 0, here: zero(), waiting: zero(), only: zero() });
    }
    return out.get(k);
  };
  for (const a of db().prepare('SELECT plugin, area, label FROM plugin_media_areas WHERE target_id = ? OR (moving = 1 AND moving_to = ?)').all(tid, tid)) entry(a.plugin, a.area, a.label);
  await walkRowids(maxRowid(), ROWS_STEP, (lo, hi) => q.all(lo, hi, tid, tid), (list) => {
    for (const r of list) {
      const e = entry(r.plugin, r.area, r.label);
      e.count += r.n; e.bytes += r.b;
      e[r.k].count += r.n; e[r.k].bytes += r.b;
    }
  });
  return [...out.values()];
}

// ─── Removing a target for good ─────────────────

const REMOVE_BATCH = 100;

/** A plain folder for "where the areas go on": this server (null) or another target that works. */
function newPlace(id, to) {
  if (to == null) return null;
  const n = Number(to);
  const t = targets().rowOf(n);
  if (!t || n === id || t.retired_at || t.check_ok === 0 || atRisk(n)) throw storageError('bad_place', 'the other storage target does not work');
  return n;
}

/**
 * The administrator removes target `id` although areas use it and it is gone:
 * the areas go on at `to` (null = this server), every file with a copy here
 * stays (same media id), the entries of the files that were only there go
 * (journal `removed` with `lost`, so the plugin removes its own). `name`: the
 * target's label, typed. Runs in the background (runRemovals), also after a
 * restart. No way back. → the target's view (`removing`)
 * Something that answers, but refuses the login or fails in another way, most
 * likely still has the files: `refuses` until the administrator says they are
 * gone (`filesGone`). Called again with `copiesGone` for a removal that
 * stopped because the copies here are missing (copies_missing): it goes on.
 * @throws {StorageError} not_found, name, reachable, unclear, refuses (`reason`), bad_place, no_space, plugin_old (`plugins`)
 */
async function removeForGood(id, { name, to = null, filesGone = false, copiesGone = false } = {}) {
  const row = targets().rowOf(id);
  if (!row) throw storageError('not_found', 'no such storage target');
  if (typeof name !== 'string' || name.trim() !== row.label) throw storageError('name', 'the name does not match');
  if (row.removing_at) {
    if (copiesGone === true && row.removing_error === 'copies_missing') {
      db().prepare("UPDATE storage_targets SET removing_error = 'copies_accepted' WHERE id = ?").run(row.id);
      if (timer) setImmediate(() => { runRemovals().catch((e) => logger.warn({ err: e.message }, 'storage target removal failed')); });
    }
    return targets().get(row.id);
  }
  const place = newPlace(row.id, to);
  await surelyGone(row.id, filesGone === true);
  const usage = await targetUsage(row.id);
  const here = usage.reduce((n, a) => n + a.here.bytes + a.waiting.bytes, 0);
  if (place != null) {
    // on this server the copies stay where they are; another place needs room for them
    const free = freeOf(place);
    if (free != null && free < here) throw storageError('no_space', 'not enough room on the other storage target');
  }
  await needVersionsKept(row.id, usage);
  if (!row.retired_at) setRetired(row);
  const total = usage.reduce((n, a) => n + a.here.count + a.only.count, 0);
  db().transaction(() => {
    for (const a of db().prepare('SELECT * FROM plugin_media_areas WHERE target_id = ? OR (moving = 1 AND moving_to = ?)').all(row.id, row.id)) {
      // on the way from the old target to another one: it goes on there; on the way to it: back to where the files are
      const next = a.target_id !== row.id ? a.target_id : (a.moving && a.moving_to !== row.id && a.moving_to != null && !retiredAt(a.moving_to) ? a.moving_to : place);
      const form = a.sealed || !filesCapable(next) ? 'blocks' : a.form;
      db().prepare(`UPDATE plugin_media_areas SET target_id = ?, form = ?, moving = 0, moving_to = NULL, scan_error = NULL, scan_stats = NULL, scanned_at = NULL,
        confirm_removals = 0, look = ?, look_at = ?, found = NULL, updated_at = datetime('now') WHERE plugin = ? AND area = ?`)
        .run(next, form, form !== 'files' || (next === a.target_id && found.originSettled(a)) ? found.LOOK.NONE : next !== a.target_id && next === a.moving_to ? a.look : found.LOOK.FIRST, a.look_at || nowIso(), a.plugin, a.area);
      syncWantKeys(a.plugin, a.area);
    }
    keepParked(row.id);
    db().prepare('DELETE FROM plugin_media_gone WHERE target_id = ?').run(row.id);
    db().prepare('UPDATE storage_targets SET removing_at = ?, removing_total = ?, removing_kept = 0, removing_lost = 0, removing_error = NULL WHERE id = ?').run(nowIso(), total, row.id);
  })();
  const view = targets().get(row.id);
  if (timer) setImmediate(() => { runRemovals().catch((e) => logger.warn({ err: e.message }, 'storage target removal failed')); });
  return view;
}

/** Is there really nothing left of target `id`? Throws reachable, unclear or refuses (removeForGood) when there may be. */
async function surelyGone(id, filesGone) {
  const p = await probe(id);
  if (p.answers) {
    let s;
    try { s = await sampleFiles(id); } catch (e) { throw storageError('unclear', `the storage target answers, its files cannot be checked: ${e.message}`); }
    if (!s.length || s.some((x) => x.found)) throw storageError('reachable', 'the storage target answers');
    return; // another or an empty disk
  }
  // a login, certificate or folder that is wrong: somebody is there, most likely with the files
  if (p.check.error !== 'unreachable' && !filesGone) throw Object.assign(storageError('refuses', 'the storage target answers with an error'), { reason: p.check.error });
}

/**
 * Areas that lose files but still have older versions here: their plugin must
 * know `lost` (changes()), else it would delete those versions with the file.
 */
async function needVersionsKept(id, usage) {
  const has = db().prepare('SELECT 1 FROM plugin_media WHERE plugin = ? AND area = ? AND version_of IS NOT NULL AND local = 1 LIMIT 1');
  const old = new Set();
  for (const a of usage) {
    if (!a.only.count || a.area == null || knowsLost.has(a.plugin) || !has.get(a.plugin, a.area)) continue;
    // it says so when it reads its journal: ask it to now (after a start it has not yet)
    try { await require('./runtime').call(a.plugin, 'mediaChanged', { area: a.area, seq: 0, count: 0 }, 10000); } catch { /* not running */ }
    if (!knowsLost.has(a.plugin)) old.add(a.pluginName);
  }
  if (old.size) throw Object.assign(storageError('plugin_old', 'a plugin has to be updated first'), { plugins: [...old] });
}

let removals = null;
/** Work off the targets being removed (in batches, the event loop running in between); also started by tick() after a restart. */
function runRemovals() {
  if (removals) return removals;
  const due = db().prepare('SELECT id FROM storage_targets WHERE removing_at IS NOT NULL ORDER BY removing_at').all();
  if (!due.length) return Promise.resolve();
  removals = (async () => { for (const t of due) await removeStep(t.id); })().finally(() => { removals = null; });
  return removals;
}

/** The removal of `id` stops as it is (`code`) and is tried again with the next runs. */
function pauseRemoval(id, code, message) {
  const row = targets().rowOf(id);
  if (!row || row.removing_error === code) return;
  db().prepare('UPDATE storage_targets SET removing_error = ? WHERE id = ?').run(code, id);
  logger.warn({ target: id, code, err: message }, 'storage target removal stopped');
  try {
    require('../activity').log('storage_target_removal_stopped', `Storage target "${row.label}": the removal stopped (${code}) — nothing was removed that is still on this server`, {
      source: 'system', severity: 'warning', details: { id, code },
    });
  } catch { /* best-effort */ }
}

/**
 * One pass over the files of target `id`. An entry goes only when there is
 * surely no file here: looked at again inside the transaction (a restore() or
 * a download may have brought it back meanwhile). An error of the disk, or a
 * batch of which not one copy that should be here is, stops the pass.
 */
async function removeStep(id) {
  const accepted = () => targets().rowOf(id).removing_error === 'copies_accepted';
  const keep = db().prepare(`UPDATE plugin_media SET target_id = NULL, remote_key = NULL, stored_form = NULL, nonce_prefix = NULL, remote_size = NULL,
    remote_mtime = NULL, missing_since = NULL, push_error = NULL, local = 1 WHERE id = ? AND target_id = ?`);
  const next = db().prepare('SELECT * FROM plugin_media WHERE target_id = ? AND rowid > ? ORDER BY rowid LIMIT ?');
  const count = db().prepare('UPDATE storage_targets SET removing_kept = removing_kept + ?, removing_lost = removing_lost + ? WHERE id = ?');
  const touched = new Map(); // "plugin/area" → { plugin, area, seq, count }
  let after = 0;
  for (;;) {
    const batch = next.all(id, after, REMOVE_BATCH);
    if (!batch.length) break;
    after = db().prepare('SELECT rowid AS r FROM plugin_media WHERE id = ?').get(batch[batch.length - 1].id).r;
    const here = new Set();
    try { for (const r of batch) if (await wholeHere(r)) here.add(r.id); } catch (e) {
      if (e.code !== 'local_io') throw e;
      pauseRemoval(id, 'local_io', e.message);
      return;
    }
    // the copies that should be here (rows deleted meanwhile do not count)
    const due = batch.filter((r) => { const now = r.local === 1 && freshRow(r.id); return now && now.target_id === id && now.local === 1; });
    if (due.length && !due.some((r) => here.has(r.id)) && !accepted()) {
      pauseRemoval(id, 'copies_missing', `${due.length} copies are missing`);
      return;
    }
    const work = db().transaction(() => {
      let kept = 0;
      let lost = 0;
      for (const r of batch) {
        if (here.has(r.id)) { kept += keep.run(r.id, id).changes; continue; }
        const now = freshRow(r.id);
        if (!now || now.target_id !== id) continue; // deleted meanwhile
        // its bytes came back while we looked, or are coming: the next run
        if (now.local !== r.local || fetching.has(r.id) || wholeHereSync(r)) continue;
        require('./mediaCheck').keepName(r); // for whoever it belonged to
        media().forget(r.plugin, r.id);
        lost++;
        if (r.area == null || r.ref_count < 1) continue;
        const seq = journal(r, 'removed', r.id, null, r.path != null ? r.path : r.version_of, true);
        const k = `${r.plugin}/${r.area}`;
        const t = touched.get(k) || { plugin: r.plugin, area: r.area, count: 0 };
        t.seq = seq; t.count++;
        touched.set(k, t);
      }
      count.run(kept, lost, id);
    });
    try { work(); } catch (e) {
      if (e.code !== 'local_io') throw e;
      pauseRemoval(id, 'local_io', e.message);
      return;
    }
    await new Promise((r) => setImmediate(r));
  }
  try { require('./mediaCheck').tellKept(); } catch (e) { logger.warn({ err: e.message }, 'plugin media areas: owners of lost files not told'); }
  const row = targets().rowOf(id);
  if (!row) return;
  // the pass went through: an earlier stop is over
  if (row.removing_error && row.removing_error !== 'copies_accepted') db().prepare('UPDATE storage_targets SET removing_error = NULL WHERE id = ?').run(id);
  db().transaction(() => {
    keepParked(id);
    db().prepare('DELETE FROM plugin_media_gone WHERE target_id = ?').run(id);
    if (!usageProvider(id).length) db().prepare('DELETE FROM storage_targets WHERE id = ?').run(id);
  })();
  healthMap().delete(id);
  drivers.delete(id);
  for (const t of touched.values()) {
    require('./runtime').call(t.plugin, 'mediaChanged', { area: t.area, seq: t.seq, count: t.count }, 10000).catch(() => { /* not running: the journal waits */ });
  }
  if (targets().rowOf(id)) return; // a file came back to it meanwhile (a copy just being made): the next run
  try {
    require('../activity').log('storage_target_removed', `Storage target "${row.label}" removed for good: ${row.removing_kept} files kept on this server, ${row.removing_lost} lost files removed`, {
      source: 'system', severity: 'warning', details: { id, kept: row.removing_kept, lost: row.removing_lost },
    });
  } catch { /* best-effort */ }
  kick();
}

/**
 * What is only at target `id`, for the list of the administrator `viewer`: of every area and person how many and how large, names only of their
 * own files (mediaCheck.js lost). onRows gets { plugin, label, person, count, bytes } first, then { plugin, label, path, version, bytes, created_at, sha256 }.
 */
async function lostFiles(id, viewer, onRows) {
  const tid = Number(id);
  const JOIN = 'FROM plugin_media pm LEFT JOIN plugin_media_areas a ON a.plugin = pm.plugin AND a.area = pm.area WHERE pm.rowid > ? AND pm.rowid <= ? AND pm.target_id = ? AND pm.local = 0';
  const sum = db().prepare(`SELECT pm.plugin, pm.area, a.label, pm.owner_user_id AS owner, COUNT(*) AS n, SUM(pm.bytes) AS b ${JOIN} GROUP BY pm.plugin, pm.area, pm.owner_user_id`);
  const sums = new Map();
  await walkRowids(maxRowid(), ROWS_STEP, (lo, hi) => sum.all(lo, hi, tid), (list) => {
    for (const r of list) {
      const k = JSON.stringify([r.plugin, r.area, r.owner]);
      const x = sums.get(k) || { ...r, n: 0, b: 0 };
      x.n += r.n; x.b += r.b;
      sums.set(k, x);
    }
  });
  const nameOf = db().prepare("SELECT COALESCE(NULLIF(display_name, ''), username) AS name FROM users WHERE id = ?").pluck();
  if (sums.size) await onRows([...sums.values()].map((x) => ({ plugin: x.plugin, label: x.label || x.area, person: x.owner == null ? null : nameOf.get(x.owner) || null, count: x.n, bytes: x.b })));
  if (!Number.isSafeInteger(viewer)) return;
  const own = db().prepare(`SELECT pm.plugin, a.label, pm.area, COALESCE(pm.path, pm.version_of, pm.name) AS path, pm.version_at AS version, pm.bytes, pm.created_at, pm.sha256
    ${JOIN} AND pm.owner_user_id = ? AND COALESCE(a.sealed, 0) = 0 ORDER BY pm.rowid`);
  await walkRowids(maxRowid(), ROWS_STEP, (lo, hi) => own.all(lo, hi, tid, viewer), async (list) => { if (list.length) await onRows(list); });
}

/** The bytes of `r` cannot be read: no copy here, and its target is retired. */
function unavailable(r) { return !!r && r.local === 0 && r.target_id != null && !!retiredAt(r.target_id); }

/**
 * gc.media.restore(id, from): the bytes of file `id` — unavailable() — back
 * from the plugin's file `from` with the same size and SHA-256. The file keeps
 * its media id, area, path and versions; its copy here is never dropped while
 * the target is retired. Also while the target is being removed for good: the
 * file then stays, unless its entry has gone already (invalid). `from` stays as it is. → the fresh row
 */
async function restore(plugin, id, fromId) {
  const M = media();
  const r = M.row(plugin.id, id);
  const src = M.row(plugin.id, fromId);
  if (!r || !src || r.id === src.id) throw new AreaError('invalid', 'unknown media id');
  if (r.sha256 !== src.sha256 || r.bytes !== src.bytes) throw new AreaError('exists', 'the files differ', 409);
  if (!unavailable(r)) throw new AreaError('exists', 'the file is there', 409);
  if (src.scan_blocked) throw new AreaError('invalid', 'the file is blocked by the virus scan');
  const final = M.fileOf(r.plugin, r.id);
  await fs.promises.mkdir(path.dirname(final), { recursive: true, mode: 0o700 });
  const tmp = path.join(M.pluginDir(r.plugin), `.tmp-${r.id}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    const { sha } = await M._sealInto(tmp, M._unwrapKey(r.key_enc, r.id), M.readRangeRaw(src, 0, src.bytes - 1), r.bytes);
    if (sha !== r.sha256) throw new AreaError('exists', 'the files differ', 409);
    if (!M.row(plugin.id, r.id)) throw new AreaError('invalid', 'unknown media id'); // deleted meanwhile
    fs.renameSync(tmp, final);
    db().prepare('UPDATE plugin_media SET local = 1, accessed_at = ?, push_error = NULL WHERE id = ?').run(nowIso(), r.id);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true });
    throw e;
  }
  const out = freshRow(r.id);
  require('./mediaPreviews').warm(plugin, out);
  kick();
  return out;
}

let registered = false;
function register() {
  if (registered) return;
  registered = true;
  targets().registerUsage(usageProvider);
}
register();

// ─── Backup (docs/plugins.md "Backup") ──────────

/**
 * The areas of a plugin and the metadata of its area files — never their
 * bytes: { areas: [...], files: [{ id, area, path, target_id, remote_key,
 * stored_form, version_of, …, key }] } (key: the file key encrypted with
 * GC_ENCRYPTION_KEY, like media backups). Always part of the backup (also
 * without "Plugin-Medien im Backup"): the plugin's data names these ids.
 */
async function exportAreas(pluginId) {
  const { encrypt } = require('../../utils/crypto');
  const M = media();
  const areas = rows(pluginId).map((a) => ({ area: a.area, label: a.label, target_id: a.target_id, form: a.form, moving: a.moving, moving_to: a.moving_to,
    quota_bytes: a.quota_bytes, admin_quota_bytes: a.admin_quota_bytes }));
  // in rowid ranges, a key re-encrypted per file: tens of thousands of files never in one go
  const q = db().prepare('SELECT * FROM plugin_media WHERE rowid > ? AND rowid <= ? AND plugin = ? AND area IS NOT NULL AND ref_count > 0');
  const files = [];
  const sl = slicer();
  const one = (r) => ({
    id: r.id, area: r.area, path: r.path, target_id: r.target_id, remote_key: r.remote_key, stored_form: r.stored_form, nonce_prefix: r.nonce_prefix,
    version_of: r.version_of, version_at: r.version_at, remote_size: r.remote_size, remote_mtime: r.remote_mtime,
    owner_user_id: r.owner_user_id, mime: r.mime, bytes: r.bytes, sha256: r.sha256, created_at: r.created_at, claimed_at: r.claimed_at,
    name: r.name == null ? null : r.name, key: encrypt(M._unwrapKey(r.key_enc, r.id).toString('hex')),
  });
  await walkRowids(maxRowid(), ROWS_STEP, (lo, hi) => q.all(lo, hi, pluginId), async (list) => {
    for (const r of list) { files.push(one(r)); await sl.pause(); }
  });
  return { areas, files };
}

/**
 * Restore exportAreas() on this server: the areas, and every file whose
 * bytes are still somewhere — on its storage target, or (area on this
 * server) as the local file that survived. → number of files restored.
 */
function importAreas(pluginId, data) {
  if (!data || typeof data !== 'object') return 0;
  const { decrypt } = require('../../utils/crypto');
  const M = media();
  const insA = db().prepare(`INSERT OR REPLACE INTO plugin_media_areas (plugin, area, label, target_id, form, moving, moving_to, quota_bytes, admin_quota_bytes, look, look_at, origin_ok)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`);
  const int = (v) => (Number.isSafeInteger(v) ? v : null);
  const optPath = (v) => { try { return cleanPath(v); } catch { return null; } };
  for (const a of Array.isArray(data.areas) ? data.areas : []) {
    if (!a || !AREA_RE.test(String(a.area))) continue;
    const tid = int(a.target_id);
    const target = tid != null && targets().rowOf(tid) ? tid : null;
    const form = target != null && a.form === 'files' && filesCapable(target) ? 'files' : 'blocks';
    // what came to the target after the backup is not known here: asked about, never taken in by itself
    insA.run(pluginId, a.area, cleanLabel(a.label, a.area), target, form,
      a.moving ? 1 : 0, int(a.moving_to), int(a.quota_bytes), int(a.admin_quota_bytes), form === 'files' ? found.LOOK.FIRST : found.LOOK.NONE, nowIso());
  }
  let n = 0;
  for (const e of Array.isArray(data.files) ? data.files : []) {
    try {
      if (!e || !M.ID_RE.test(String(e.id)) || !AREA_RE.test(String(e.area)) || typeof e.key !== 'string' || typeof e.mime !== 'string'
        || !Number.isSafeInteger(e.bytes) || e.bytes < 1 || !/^[0-9a-f]{64}$/.test(String(e.sha256))) continue;
      const tid = int(e.target_id);
      const local = fs.existsSync(M.fileOf(pluginId, e.id));
      if (tid == null ? !local : !targets().rowOf(tid)) continue; // the bytes are gone
      const key = Buffer.from(decrypt(e.key), 'hex');
      if (key.length !== 32) continue;
      const form = tid == null ? null : (e.stored_form === 'files' ? 'files' : 'blocks');
      db().prepare(`INSERT OR REPLACE INTO plugin_media (id, plugin, owner_user_id, mime, bytes, sha256, created_at, ref_count, claimed_at, key_enc, name,
        area, path, target_id, remote_key, stored_form, nonce_prefix, version_of, version_at, remote_size, remote_mtime, local)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(e.id, pluginId, int(e.owner_user_id), M.baseType(e.mime), e.bytes, e.sha256, typeof e.created_at === 'string' ? e.created_at : nowIso(),
          typeof e.claimed_at === 'string' ? e.claimed_at : nowIso(), M._wrapKey(key, e.id), M.cleanName(e.name), e.area, optPath(e.path),
          tid, tid == null ? null : String(e.remote_key || ''), form,
          typeof e.nonce_prefix === 'string' && /^[0-9a-f]{16}$/.test(e.nonce_prefix) ? e.nonce_prefix : null,
          e.path == null ? optPath(e.version_of) : null, typeof e.version_at === 'string' ? e.version_at : null,
          tid == null ? null : int(e.remote_size), tid == null ? null : int(e.remote_mtime), local ? 1 : 0);
      setWant(e.id);
      n++;
    } catch (err) {
      logger.warn({ plugin: pluginId, err: err.message }, 'plugin media areas: restore of a file failed');
    }
  }
  kick();
  return n;
}

module.exports = {
  AreaError, AREA_RE, FORMS, CACHE_SETTING, CACHE_DEFAULT, CACHE_MIN, CACHE_MAX, ALERT_AFTER_MS, SCAN_SETTLE_MS, MASS_MIN,
  HIDDEN, rootOf, planTarget, driverFor, isTargetError, storageError, targetLabel,
  declared, rowOf, rows, ensure, remove, info, list, setTarget, setAdminQuota, confirmRemovals, effectiveTarget, cleanPath, claimInto, move, version, stateOf,
  wantKeyOf, versionName, conflictPath, mimeOf, copyPlan, copyCheck, copyOnTarget, keepCopy, dropCopy, ORPHAN_GRACE_MS,
  usable, sizeThere, wholeHere, filesCapable,
  ensureLocal, readRemote, touch, gone, kick, tick, start, stop, transfer, evict, cacheLimit, setCacheLimit, cacheStats, capacityCheck,
  scanArea, changes, requestScan, scansDue,
  removeAllOf, usageProvider, exportAreas, importAreas, healthy, noteFailure, noteSuccess,
  _setDriverForTest: (fn) => { driverOverride = fn; drivers.clear(); },
  retire, reactivate, removeForGood, runRemovals, lostFiles, retiredAt, atRisk, targetUsage, unavailable, restore,
  samePlace, _blindForTest: (v) => { blind = v; }, _resetHealthForTest: () => {
    places.clear(); proven.clear();
    health.clear();
    healthLoaded = true;
    db().prepare('UPDATE storage_targets SET failing_since = NULL, failing_error = NULL, failing_alerted = 0').run();
  },
  /** As after a restart: the state of the targets comes from the database. */
  _forgetHealthForTest: () => { health.clear(); unconfirmed.clear(); healthLoaded = false; },
  _health: health,
};
