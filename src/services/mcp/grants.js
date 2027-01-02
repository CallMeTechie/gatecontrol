'use strict';

// What an access may for a while (docs/feature-mcp.md „Persönliches“, „Zugriff auf Zeit“): look at one kind of what is
// personal (personal.js), or make everyday changes without a question ('full'). Given by the person with a passkey or code,
// for 24 hours at most, never longer once it runs.
//
// Whether it still counts is asked anew every time (live), never remembered: it is over at its time, by the clock on the wall
// or by the one of the process, whichever comes first; when that clock jumped; after a restart; and as soon as the access does
// not work. So no place that switches something off has to think of it — those that do only say it sooner.

const { getDb } = require('../../db/connection');
const store = require('./store');
const accesses = require('./accesses');
const notices = require('./notices');
const logger = require('../../utils/logger');
const { McpError } = require('./errors');

const MINUTES = Object.freeze([15, 60, 480, 1440]);
const FULL = 'full';
/** From here on GateControl reports in between, so a device has to be there that gets it. */
const LONG = 480;
const MINUTE = 60000;
const JUMP_MS = MINUTE;
const TELL_MS = 3 * 60 * MINUTE;
const BACKUP_MS = 6 * 60 * MINUTE;
const KEEP_BACKUP_MS = 7 * 86400000;
const KEEP_MS = 90 * 86400000;

/** The two clocks; tests put their own here. The second one stands still while the machine sleeps: that is a jump, too. */
const clock = { now: () => Date.now(), up: () => performance.now() };
/** What this process started. A row that is not here is from before a restart. id → { now, up, timer } */
const running = new Map();

const row = (id) => getDb().prepare('SELECT * FROM mcp_grants WHERE id = ?').get(id) || null;
const open = (accessId = null) => (accessId === null ? getDb().prepare('SELECT * FROM mcp_grants WHERE ended_at IS NULL ORDER BY id').all() : getDb().prepare('SELECT * FROM mcp_grants WHERE ended_at IS NULL AND access_id = ? ORDER BY id').all(accessId));

/** Why it does not count any more, null while it does. */
function over(g) {
  const r = running.get(g.id);
  if (!r) return 'restart';
  const now = clock.now();
  const passed = clock.up() - r.up;
  if (now >= g.ends_at || passed >= g.minutes * MINUTE) return 'time';
  if (Math.abs(now - r.now - passed) > JUMP_MS) return 'clock';
  const a = store.access(g.access_id);
  const why = accesses.problemOf(a);
  if (why) return why;
  if (a.owner_user_id !== g.user_id) return 'owner';
  return g.kind !== FULL && accesses.areasOf(a).personal !== 'ask' ? 'area' : null;
}

/** The grant when it counts at this moment, else null. */
function live(accessId, kind) {
  const g = getDb().prepare('SELECT * FROM mcp_grants WHERE access_id = ? AND kind = ? AND ended_at IS NULL').get(accessId, kind);
  // without a computer there is nothing for a while, whatever is stored
  if (!g || accesses.isCloud(store.access(accessId))) return null;
  const why = over(g);
  if (why) finish(g, why);
  return why ? null : g;
}
const full = (accessId) => live(accessId, FULL) !== null;

/** → was it still on? by: the person who ended it */
function finish(g, reason, who = null) {
  const r = running.get(g.id);
  if (r) { clearTimeout(r.timer); running.delete(g.id); }
  if (getDb().prepare('UPDATE mcp_grants SET ended_at = ?, reason = ? WHERE id = ? AND ended_at IS NULL').run(Math.min(clock.now(), g.ends_at), reason, g.id).changes !== 1) return false;
  // parts of an answer that are still waiting to be fetched
  require('./parts').drop(g.access_id);
  notices.log('mcp_grant_ended', g.kind === FULL ? 'Access for a while of Claude Code ended' : 'Claude Code does not see a kind of personal data any more', { accessId: g.access_id, kind: g.kind, reason, ...(who ? { userId: who.userId } : {}) }, { ip: who ? who.ip : null, source: who ? 'admin' : 'system' });
  // whoever ended it knows; without the person, she hears that it is over and what stays
  if (g.kind === FULL) notices.withdrawFull(g.id);
  if (g.kind === FULL && !(who && who.userId === g.user_id)) notices.full(reason === 'brake' ? 'brake' : 'ended', g);
  return true;
}
/** All that run for an access, or everywhere. reason as in over(). */
function endAll(reason, { accessId = null, kind = null, who = null } = {}) {
  return open(accessId).filter((g) => kind === null || g.kind === kind).filter((g) => finish(g, reason, who)).length;
}

/** Hands it out. Only after the person confirmed exactly this. Throws McpError running. */
function start(access, kind, minutes, { backup = null, missing = [] } = {}) {
  if (!MINUTES.includes(minutes)) throw new McpError('invalid', { field: 'minutes' });
  const why = accesses.problemOf(access);
  if (why) throw new McpError(why === 'stopped' ? 'stopped' : 'no_access');
  if (accesses.isCloud(access)) throw new McpError('no_access');
  if (live(access.id, kind)) throw new McpError('running');
  const now = clock.now();
  const id = Number(getDb().prepare('INSERT INTO mcp_grants (access_id, user_id, kind, minutes, started_at, ends_at, backup, backup_at, missing) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(access.id, access.owner_user_id, kind, minutes, now, now + minutes * MINUTE, backup, backup ? now : null, JSON.stringify(missing.map((x) => x.key))).lastInsertRowid);
  // to say at the minute that it is over; that it is, over() decides
  const timer = setTimeout(() => { try { live(access.id, kind); } catch (e) { logger.warn({ err: e.message }, 'mcp: end of a grant not noted'); } }, minutes * MINUTE + 50);
  timer.unref();
  running.set(id, { now, up: clock.up(), timer });
  notices.log('mcp_grant_started', kind === FULL ? 'Claude Code works for a while without asking' : 'Claude Code sees a kind of personal data for a while', { accessId: access.id, kind, minutes, userId: access.owner_user_id }, { severity: 'warning' });
  const g = row(id);
  if (kind === FULL) notices.full('on', g);
  return g;
}

/** What it changed without a question in that time. → rows of mcp_requests */
const changes = (g) => getDb().prepare('SELECT * FROM mcp_requests WHERE grant_id = ? ORDER BY rowid').all(g.id);

/** A backup that can be read again, or an error. → { file, missing: [{ key, name, parts: [part] }] } what it does not hold */
async function backup() {
  const auto = require('../autobackup');
  const file = await auto.runBackup();
  const made = auto.filesWithInfo().find((f) => f.filename === file);
  if (!made || !(made.size > 0) || made.incomplete === null) throw new Error('the backup cannot be read');
  return { file, missing: made.incomplete.map((x) => ({ key: `${x.id}:${(x.parts || []).map((y) => y.part).sort().join()}`, name: String(x.name || x.id).slice(0, 80), parts: (x.parts || []).map((y) => y.part) })) };
}
let saving = false;
async function again(g) {
  if (saving) return;
  saving = true;
  try {
    const { missing } = await backup();
    const agreed = new Set(store.parse(g.missing) || []);
    // less than what the person agreed to: nobody is there to ask
    if (missing.some((x) => !agreed.has(x.key))) throw new Error('the backup is not complete');
    getDb().prepare('UPDATE mcp_grants SET backup_at = ? WHERE id = ?').run(clock.now(), g.id);
  } catch (e) {
    logger.error({ err: e.message }, 'mcp: no backup during an access for a while, it ends');
    finish(g, 'backup');
  } finally { saving = false; }
}
/** Files that stay although there are newer ones. */
const backups = () => new Set(getDb().prepare('SELECT backup FROM mcp_grants WHERE backup IS NOT NULL AND (ended_at IS NULL OR ended_at > ?)').all(clock.now() - KEEP_BACKUP_MS).map((r) => r.backup));

/** Every round: what is over is said to be, long ones report, and get another backup when something changed. */
function tick() {
  for (const g of open()) {
    const why = over(g);
    if (why) { finish(g, why); continue; }
    if (g.kind !== FULL) continue;
    const now = clock.now();
    if (g.minutes >= LONG && now - (g.told_at || g.started_at) >= TELL_MS) {
      getDb().prepare('UPDATE mcp_grants SET told_at = ? WHERE id = ?').run(now, g.id);
      notices.full('still', g, changes(g).length);
    }
    if (now - g.backup_at >= BACKUP_MS && changes(g).some((r) => r.decided_at > g.backup_at)) again(g);
  }
  getDb().prepare('DELETE FROM mcp_grants WHERE ended_at < ?').run(clock.now() - KEEP_MS);
}

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
/** What is left by the clock that is through first: a page counts from there, its own clock may be wrong. */
const secondsLeft = (g) => { const r = running.get(g.id); return r ? Math.max(0, Math.ceil(Math.min(g.ends_at - clock.now(), g.minutes * MINUTE - (clock.up() - r.up)) / 1000)) : 0; };
const shown = (g) => ({ kind: g.kind, minutes: g.minutes, startedAt: iso(g.started_at), endsAt: iso(g.ends_at), secondsLeft: secondsLeft(g) });
/** Access for a while, wherever it runs: for the band on every page. */
const everywhere = () => open().filter((g) => g.kind === FULL && live(g.access_id, FULL)).map((g) => ({ accessId: g.access_id, secondsLeft: secondsLeft(g) }));
/** For the page: what runs for an access. */
function view(accessId) {
  const all = open(accessId).filter((g) => live(accessId, g.kind));
  const f = all.find((g) => g.kind === FULL);
  return { full: f ? { ...shown(f), changes: changes(f).length } : null, personal: all.filter((g) => g.kind !== FULL).map(shown) };
}
/** The last access for a while that is over, null without one. */
const last = (accessId) => getDb().prepare("SELECT * FROM mcp_grants WHERE access_id = ? AND kind = 'full' AND ended_at IS NOT NULL ORDER BY id DESC LIMIT 1").get(accessId) || null;

/** Gets the person word of it? Without a device the long ones are not to be had. */
const reachable = (userId) => require('../notify/router').devicesOfUsers([userId]).length > 0;

module.exports = { MINUTES, FULL, LONG, live, full, start, finish, endAll, changes, everywhere, backup, backups, tick, view, shown, last, row, reachable, _clock: clock, _forgetForTest: () => { for (const r of running.values()) clearTimeout(r.timer); running.clear(); } };
