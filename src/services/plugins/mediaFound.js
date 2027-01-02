'use strict';

// Files GateControl does not know in the folder of a media area on a storage target (docs/storage-targets.md "Files that are there
// already"). An area of readable files takes in what lies in its folder (mediaAreas.js doScan), everybody with access to the area sees it.
// So the administrator is asked before an area begins at a target — they may be the person's own, or from an earlier server:
//   * taken: the scan takes them in;
//   * put aside: the folder there gets another name. Nothing is deleted, nothing written over.
// Changing the place on the page looks at once and asks there (setTargetAsked). Where that is not possible — the target does not answer, a
// backup was put in, a disk shows up only later — the area waits: what is there does not appear, and nothing is written to the target; new
// files stay on this server. Only how many, how large and how new is ever shown, never a name.
//
// plugin_media_areas.look: what the area still has to find out about its target (0: nothing, an area from before this is never asked).
// plugin_media_areas.origin_ok, while it moves: is that settled for the target it comes from? An open question stays when it goes back there.

const logger = require('../../utils/logger');

const LOOK = Object.freeze({
  NONE: 0,
  FIRST: 1,  // not looked yet: nothing goes there
  SCAN: 2,   // nothing was there; until a file of the area is, the scans tell what is older than that (a disk that was not mounted)
  WAITS: 3,  // found something: the administrator decides
  ASIDE: 4,  // decided, the worker does it
  TAKE: 5,
  TAKEN: 6,  // decided, not scanned yet: what lies in the way of a file that moves there becomes a conflict copy
});
const HELD = Object.freeze([LOOK.FIRST, LOOK.WAITS, LOOK.ASIDE, LOOK.TAKE]);
/** For statements with the area as `a`: nothing is written to its target now. */
const HELD_SQL = `a.look IN (${HELD.join(', ')})`;
// while the administrator waits at the page: so many files, so long; above, „more than“ is said
const MAX = 20000;
const WITHIN_MS = 15000;
const ASIDE_BUDGET_MS = 10 * 60 * 1000;
const SLACK_MS = 60 * 1000;
const ASIDE_KEEP = 5;

const A = () => require('./mediaAreas');
const db = () => require('../../db/connection').getDb();
const parse = (v) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
const held = (a) => !!a && HELD.includes(a.look);
/** Is it settled what lies at the target the area has now? */
const settled = (a) => [LOOK.NONE, LOOK.TAKEN].includes(a.look);
/** … at the one it comes from while it moves, else at the one it has. In blocks nobody was ever asked about readable files there. */
const originSettled = (a) => (a.moving ? a.origin_ok === 1 : a.form === 'files' && settled(a));
const now = () => new Date().toISOString();

/** The area's own files, whatever target they are noted for. → Map key → sizes */
async function own(a) {
  const { walkRowids } = require('../../utils/slice');
  const q = db().prepare('SELECT remote_key, remote_size, bytes, target_id FROM plugin_media WHERE rowid > ? AND rowid <= ? AND plugin = ? AND area = ? AND remote_key IS NOT NULL');
  const out = new Map();
  const end = db().prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM plugin_media').get().m;
  await walkRowids(end, 1000, (lo, hi) => q.all(lo, hi, a.plugin, a.area), (list) => { for (const r of list) out.set(r.remote_key, r); });
  return out;
}

/** What of `entries` is not the area's. → { foreign: entries, mine: is anything of the area's there } */
async function sort(a, tid, entries) {
  const root = `${A().rootOf(a.plugin, a.area)}/`;
  const known = await own(a);
  const gone = db().prepare('SELECT 1 FROM plugin_media_gone WHERE target_id = ? AND remote_key = ? LIMIT 1');
  const sl = require('../../utils/slice').slicer();
  let mine = false;
  const foreign = [];
  for (const e of entries) {
    await sl.pause();
    if (!e.key.startsWith(root)) continue;
    const r = known.get(e.key);
    // the same place may be set up a second time as another target
    if ((r && (r.target_id === tid || e.size === (r.remote_size == null ? r.bytes : r.remote_size))) || gone.get(tid, e.key)) { mine = true; continue; }
    // versions of an earlier server stay where they are, an empty file never appears
    if (e.key.slice(root.length).startsWith(`${A().HIDDEN}/`) || !(e.size > 0)) continue;
    foreign.push(e);
  }
  return { foreign, mine };
}

/** What is shown of them, and a word for exactly this. */
function facts(foreign, more) {
  let bytes = 0;
  let newest = null;
  for (const e of foreign) { bytes += e.size; if (e.mtime != null && (newest == null || e.mtime > newest)) newest = e.mtime; }
  const f = { count: foreign.length, bytes, newest: newest == null ? null : new Date(newest).toISOString(), more: !!more };
  // counted to the end or not: an incomplete count may end elsewhere the next time
  return { ...f, token: more ? 'more' : `${f.count}-${f.bytes}-${newest == null ? 0 : Math.floor(newest / 1000)}` };
}

async function look(a, tid, d, limits) {
  let entries;
  try { entries = await d.list(A().rootOf(a.plugin, a.area), limits); } catch (e) {
    // the target's own folder: on a NAS the first upload makes it; a folder of this server that is not there is a disk that is missing
    if (e.code !== 'not_found' || d.kind === 'local') throw e;
    entries = [];
  }
  const s = await sort(a, tid, entries);
  // stopped before the end and nothing found so far: not known, never „nothing there“
  return { ...s, facts: s.foreign.length ? facts(s.foreign, entries.more) : null, unknown: !s.foreign.length && !!entries.more };
}

// ─── Putting aside ──────────────────────────────

const day = () => new Date().toISOString().slice(0, 10);
/** The folder of area `a` gets a name that is free there. → its path on the target */
async function rename(a, d) {
  const root = A().rootOf(a.plugin, a.area);
  for (let i = 1; i <= 100; i++) {
    const to = `${root} (${day()}${i > 1 ? ` ${i}` : ''})`;
    try { await d.moveFolder(root, to); return to; } catch (e) { if (e.code !== 'exists') throw e; }
  }
  throw A().storageError('exists', 'no free name');
}
/** A new folder beside the area's: for single files, when others in it are the area's. */
async function freeFolder(a, d) {
  const root = A().rootOf(a.plugin, a.area);
  for (let i = 1; i <= 100; i++) {
    const to = `${root} (${day()}${i > 1 ? ` ${i}` : ''})`;
    const there = await d.list(to, { max: 1, within: WITHIN_MS });
    if (there.more && !there.length) throw A().storageError('unreachable', 'the target is too slow');
    if (!there.length) return to;
  }
  throw A().storageError('exists', 'no free name');
}
/** Kept with the area, so that the name is still there later. */
function noteAside(a, tid, name) {
  const row = A().rowOf(a.plugin, a.area);
  const was = (parse(row.aside) || []).filter((x) => x.name !== name);
  db().prepare('UPDATE plugin_media_areas SET aside = ? WHERE plugin = ? AND area = ?').run(JSON.stringify([...was, { name, target: tid, at: now() }].slice(-ASIDE_KEEP)), a.plugin, a.area);
}

// ─── The place is changed on the page ───────────

const busy = new Set(); // "plugin/area": one look or decision at a time

/**
 * setTarget() of the administrator. `found`: { what: 'take' | 'aside', token } for what was shown before. Files there that GateControl does not
 * know, and nobody decided about exactly them: AreaError `found` (409) with `.found` — nothing has changed.
 */
async function setTargetAsked(pluginId, area, targetId, { form, found = null } = {}) {
  const plan = A().planTarget(pluginId, area, targetId, { form });
  if (!plan.asks) return A().setTarget(pluginId, area, targetId, { form });
  const k = `${pluginId}/${area}`;
  if (busy.has(k)) throw new (A().AreaError)('busy', 'the place is being looked at', 409);
  busy.add(k);
  try {
    const { a, tid } = plan;
    const set = (to, facts_) => A().setTarget(pluginId, area, targetId, { form, look: to, found: facts_ });
    let d;
    let x;
    try {
      d = await A().driverFor(tid);
      x = await look(a, tid, d, { max: MAX, within: WITHIN_MS });
    } catch (e) {
      // decided for what was shown: without seeing it again nothing happens
      if (found || !(A().isTargetError(e) || e.code === 'not_found')) throw e;
      return set(LOOK.FIRST);
    }
    if (!x.facts) return set(x.unknown ? LOOK.FIRST : LOOK.SCAN);
    if (!found || found.token !== x.facts.token || !['take', 'aside'].includes(found.what)) {
      throw Object.assign(new (A().AreaError)('found', 'there are files already', 409), { found: { ...x.facts, changed: !!found } });
    }
    if (found.what === 'take') return set(LOOK.TAKEN);
    // some of them are the area's own (it was there before): the others one by one, by the worker
    if (x.mine) return set(LOOK.ASIDE, x.facts);
    const name = await rename(a, d);
    const view = set(LOOK.SCAN);
    noteAside(a, tid, name);
    return { ...view, ...A().info(pluginId, area, { admin: true }) };
  } finally { busy.delete(k); }
}

// ─── An area waits ──────────────────────────────

/** The administrator decides about what the area shows (info().found). The worker looks again and does it. */
function decide(pluginId, area, { what, token } = {}) {
  const a = A().rowOf(pluginId, area);
  const f = a && a.look === LOOK.WAITS ? parse(a.found) : null;
  if (!f) throw new (A().AreaError)('not_found', 'nothing to decide', 404);
  if (!['take', 'aside'].includes(what)) throw new (A().AreaError)('invalid', "what: 'take' or 'aside'");
  if (token !== f.token) throw Object.assign(new (A().AreaError)('found', 'there are other files now', 409), { found: { ...f, changed: true } });
  db().prepare('UPDATE plugin_media_areas SET look = ?, found = ? WHERE plugin = ? AND area = ? AND look = ?')
    .run(what === 'take' ? LOOK.TAKE : LOOK.ASIDE, JSON.stringify({ ...f, changed: false, error: null }), pluginId, area, LOOK.WAITS);
}

function wait(a, f) {
  const r = db().prepare('UPDATE plugin_media_areas SET look = ?, found = ? WHERE plugin = ? AND area = ? AND look = ?').run(LOOK.WAITS, JSON.stringify(f), a.plugin, a.area, a.look);
  if (!r.changes || [LOOK.ASIDE, LOOK.TAKE].includes(a.look)) return;
  try {
    require('../activity').log('plugin_media_area_found', `Plugin "${a.plugin}": the folder of area "${a.label}" on storage target "${A().targetLabel(A().effectiveTarget(a))}" has ${f.count} files nobody knows here — it waits for a decision`, {
      source: 'system', severity: 'warning', details: { plugin: a.plugin, area: a.area, targetId: A().effectiveTarget(a), count: f.count },
    });
  } catch { /* best-effort */ }
}
/** Nothing in the way (any more). → the look that is left */
function clear(a, to) {
  db().prepare('UPDATE plugin_media_areas SET look = ?, look_at = ?, found = NULL, scanned_at = NULL WHERE plugin = ? AND area = ? AND look = ?').run(to, now(), a.plugin, a.area, a.look);
  A().kick();
}

/** Put the files `foreign` aside one by one; those that are aside stay there, the next run goes on. → all? */
async function single(a, tid, d, foreign) {
  const root = A().rootOf(a.plugin, a.area);
  const f = parse(a.found) || {};
  const to = f.aside || await freeFolder(a, d);
  db().prepare('UPDATE plugin_media_areas SET found = ? WHERE plugin = ? AND area = ? AND look = ?').run(JSON.stringify({ ...f, aside: to }), a.plugin, a.area, a.look);
  noteAside(a, tid, to);
  const end = Date.now() + ASIDE_BUDGET_MS;
  for (const e of foreign) {
    if (Date.now() > end) return false;
    const r = A().rowOf(a.plugin, a.area);
    if (!r || r.look !== a.look || A().effectiveTarget(r) !== tid) return false; // moved elsewhere meanwhile
    await d.move(e.key, to + e.key.slice(root.length));
  }
  return true;
}

/** What area `a` still has to find out or do at its target. */
async function work(pluginId, area) {
  const k = `${pluginId}/${area}`;
  if (busy.has(k)) return;
  busy.add(k);
  try {
    const a = A().rowOf(pluginId, area);
    const tid = a ? A().effectiveTarget(a) : null;
    if (!a || tid == null || ![LOOK.FIRST, LOOK.ASIDE, LOOK.TAKE].includes(a.look) || !A().healthy(tid)) return;
    let x;
    let d;
    const was = parse(a.found) || {};
    try {
      d = await A().driverFor(tid);
      x = await look(a, tid, d);
      A().noteSuccess(tid);
      if (!x.facts) { clear(a, LOOK.SCAN); return; }
      // once it has begun to put aside there are fewer of them than were shown
      if (a.look === LOOK.FIRST || (!was.aside && !was.more && was.token !== x.facts.token)) { wait(a, { ...x.facts, changed: a.look !== LOOK.FIRST }); return; }
      if (a.look === LOOK.TAKE) { clear(a, LOOK.TAKEN); return; }
      if (x.mine || was.aside) { if (await single(a, tid, d, x.foreign)) clear(a, LOOK.SCAN); return; }
      const name = await rename(a, d);
      noteAside(a, tid, name);
      clear(a, LOOK.SCAN);
    } catch (e) {
      if (A().isTargetError(e) && e.code !== 'denied') { A().noteFailure(tid, e); return; } // decided stays decided, tried again
      if (e.code === 'not_found') return;
      logger.warn({ plugin: pluginId, area, err: e.message }, 'plugin media areas: the folder on the target could not be dealt with');
      if (a.look === LOOK.FIRST || !x || !x.facts) return;
      // some may be aside already: what is left
      try { x = await look(a, tid, d); } catch { /* as it was seen before */ }
      if (x.facts) wait(a, { ...x.facts, error: String(e.code || 'failed') }); else clear(a, LOOK.SCAN);
    }
  } finally { busy.delete(k); }
}

/** Areas with something to do, one after another. */
async function run() {
  for (const a of db().prepare(`SELECT plugin, area FROM plugin_media_areas WHERE look IN (${LOOK.FIRST}, ${LOOK.ASIDE}, ${LOOK.TAKE})`).all()) await work(a.plugin, a.area);
}

/** The first scan: files that were there before the area came. → true: it waits now, the scan ends */
async function atFirstScan(a, added) {
  const since = Date.parse(a.look_at) - SLACK_MS;
  const old = added.map(([e]) => e).filter((e) => e.size > 0 && (e.mtime == null || !(e.mtime >= since)));
  if (!old.length) return false;
  // all that is not known is shown, also what came since
  wait(a, facts(added.map(([e]) => e).filter((e) => e.size > 0), false));
  return true;
}

/** For the administrator's page. */
function view(a) {
  const f = a.look === LOOK.WAITS ? parse(a.found) : null;
  const tid = A().effectiveTarget(a);
  return {
    found: f ? { count: f.count, bytes: f.bytes, newest: f.newest, more: !!f.more, token: f.token, changed: !!f.changed, error: f.error || null } : null,
    deciding: a.look === LOOK.ASIDE || a.look === LOOK.TAKE,
    aside: (parse(a.aside) || []).filter((x) => x.target === tid).map(({ name, at }) => ({ name, at })),
  };
}

module.exports = { LOOK, HELD_SQL, held, settled, originSettled, setTargetAsked, decide, work, run, atFirstScan, view, MAX };
