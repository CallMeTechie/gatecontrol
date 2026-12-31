'use strict';

// A network change on trial (docs/feature-net-trial.md): it counts for three minutes, and unless the person says „Passt
// so“, the server puts back what was there before. By itself: no page, no phone and no sign-in is needed for it.
//
//   applying → trial → kept | returned | changed | replaced        returning: put back, its effects not yet
//
// What was there is written down before anything changes. Putting back has two parts: the values, in one go with the new
// state, then what follows from them. So the old state holds even when the server goes down in between.
//
// Nothing starts a trial yet. Whoever will calls run(); it is not made for Claude Code alone.

const fs = require('node:fs');
const os = require('node:os');
const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const TRIAL_MS = 3 * 60000;
const RETRY_MS = 30000;
const TICK_MS = 5000; // a timer that sleeps with the machine is never late by more
const LIVE = Object.freeze(['applying', 'trial', 'returning']);

const control = () => require('./notify/control');
/**
 * What can be on trial: exactly these settings are put back, nothing beside them. vpn: it may cut the VPN, so „Passt so“
 * counts only from there. effects(): what saving it by hand does as well; may throw, is then tried again.
 */
const PLACES = {
  vpn_dns: { keys: ['custom_dns'], vpn: true, effects: () => { control().configChanged({ all: true }); } },
  split_tunnel: { keys: ['split_tunnel_preset'], vpn: true, effects: () => { control().configChanged({ all: true }); control().policyChanged({ all: true }); } },
};

class TrialError extends Error {
  constructor(code, extra = {}) { super(code); this.name = 'TrialError'; this.code = code; this.extra = extra; }
}

// ─── Time ───

let bootId;
function boot() {
  if (bootId === undefined) { try { bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; } catch { bootId = null; } }
  return bootId;
}
/** wall: may jump. up: since the machine started, does not; it means nothing after it was started again (boot). */
const clock = { now: () => ({ wall: Date.now(), up: Math.round(os.uptime() * 1000), boot: boot() }) };
/** What is left of the three minutes, 0 when they are over or nobody can say. */
function left(t, at = clock.now()) {
  // the same start of the machine: only the clock that does not jump counts
  const gone = t.boot && t.boot === at.boot ? at.up - t.up : at.wall - t.started_at;
  return gone < 0 ? 0 : Math.max(0, TRIAL_MS - gone);
}

// ─── Table ───

const db = () => getDb();
const live = () => db().prepare(`SELECT * FROM net_trials WHERE state IN (${LIVE.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`).get(...LIVE) || null;
const row = (id) => db().prepare('SELECT * FROM net_trials WHERE id = ?').get(id) || null;
function values(place) {
  const get = db().prepare('SELECT value FROM settings WHERE key = ?');
  // null: not set, which is not the same as empty
  return JSON.stringify(Object.fromEntries(PLACES[place].keys.map((k) => { const r = get.get(k); return [k, r ? r.value : null]; })));
}
function write(place, json) {
  const was = JSON.parse(json);
  for (const k of PLACES[place].keys) {
    if (was[k] === null || was[k] === undefined) db().prepare('DELETE FROM settings WHERE key = ?').run(k);
    else require('./settings').set(k, was[k]);
  }
}
const move = (id, from, to, code = null) => db().prepare('UPDATE net_trials SET state = ?, code = ?, ended_at = ? WHERE id = ? AND state = ?').run(to, code, LIVE.includes(to) ? null : Date.now(), id, from).changes === 1;

// ─── Telling ───

const WORDS = { started: 'on trial', kept: 'kept', returned: 'put back', changed: 'ended, somebody changed the same setting', stuck: 'not put back completely yet' };
/** Names the place, never its values. Whatever goes wrong here does not touch the trial. */
function tell(t, what, { ip = null, userId = null, code = null } = {}) {
  try {
    require('./activity').log(`net_trial_${what}`, `Network change (${t.place}) ${WORDS[what]}`, {
      source: userId ? 'admin' : (what === 'started' ? t.source : 'system'), ipAddress: ip, severity: ['kept', 'started'].includes(what) ? 'info' : 'warning', details: { trialId: t.id, place: t.place, userId: userId || t.user_id, ...(code ? { code } : {}) },
    });
  } catch (e) { logger.warn({ err: e.message }, 'net trial: activity not logged'); }
  if (what === 'kept') return;
  try { require('./notify/hub').emitNetTrial(what, { userId: t.user_id, trialId: t.id }); } catch (e) { logger.warn({ err: e.message }, 'net trial: person not told'); }
}

// ─── Putting back ───

/** The values, without what follows from them. A step that broke off (applying) goes back whatever it had done. */
function putBack(t, code) {
  return db().transaction(() => {
    const now = row(t.id);
    if (!now || !['applying', 'trial'].includes(now.state)) return null;
    if (now.state === 'trial' && values(now.place) !== now.after) { move(now.id, 'trial', 'changed'); return 'changed'; }
    write(now.place, now.before);
    move(now.id, now.state, 'returning', code);
    return 'returning';
  })();
}

const failing = new Set(); // trials the person was told about, in this run of the server
function failed(t, err) {
  logger.error({ err: err.message, trialId: t.id, place: t.place }, 'net trial: not put back completely, trying again');
  if (failing.has(t.id)) return;
  failing.add(t.id);
  tell(t, 'stuck');
}

let working = null;
/** Puts back what is over and does what follows from it. Never throws; what fails is tried again. */
async function look() {
  while (working) await working;
  working = (async () => {
    let t = null;
    try {
      t = live();
      if (!t) return;
      // of this run of the server and still at work: run() ends it
      if (t.state === 'applying' && mine.has(t.id)) return;
      if (t.state === 'trial' && left(t) > 0) return;
      if (t.state !== 'returning') {
        const r = putBack(t, t.state === 'applying' ? 'broke_off' : 'time');
        if (r === 'changed') { tell(t, 'changed'); return; }
        if (!r) return;
      }
      await PLACES[t.place].effects();
      if (move(t.id, 'returning', 'returned', row(t.id).code)) { failing.delete(t.id); tell(t, 'returned', { code: row(t.id).code }); }
    } catch (e) { if (t) failed(t, e); else logger.error({ err: e.message }, 'net trial: not looked at, trying again'); }
  })();
  try { await working; } finally { working = null; arm(); }
}

let timer = null;
let on = false;
/** The next look. Only while there is something to look at. */
function arm() {
  clearTimeout(timer);
  timer = null;
  if (!on) return;
  let wait = RETRY_MS;
  try {
    const t = live();
    if (!t) return;
    if (failing.has(t.id)) wait = RETRY_MS;
    else if (t.state === 'trial') wait = Math.min(left(t) + 50, TICK_MS);
    else if (t.state === 'applying') wait = TICK_MS;
  } catch { /* the database is not there for a moment: again later */ }
  timer = setTimeout(() => { look(); }, wait);
  timer.unref(); // the server keeps the process
}

/** entrypoint.sh, before the configuration of the web server is made: the values only. Never keeps the server from starting. */
function beforeStart() {
  try {
    const t = live();
    if (!t || t.state === 'returning' || (t.state === 'trial' && left(t) > 0)) return null;
    // somebody changed it by hand: stays, and look() says so after the start
    if (t.state === 'trial' && values(t.place) !== t.after) return null;
    return putBack(t, t.state === 'applying' ? 'broke_off' : 'time');
  } catch (e) { logger.error({ err: e.message }, 'net trial: not looked at before the start'); return null; }
}
/** After the start of the server: the three minutes go on, they do not begin anew. */
function start() {
  on = true;
  try {
    const t = live();
    const at = clock.now();
    // the machine was started again: what is left was told by the clock on the wall, from here on by the one that does not jump
    if (t && t.state === 'trial' && t.boot !== at.boot && left(t, at) > 0) { const gone = TRIAL_MS - left(t, at); db().prepare('UPDATE net_trials SET started_at = ?, up = ?, boot = ? WHERE id = ?').run(at.wall - gone, at.up - gone, at.boot, t.id); }
  } catch (e) { logger.error({ err: e.message }, 'net trial: not looked at after the start'); }
  return look();
}
function stop() { on = false; clearTimeout(timer); timer = null; }

// ─── A change on trial ───

const mine = new Set(); // changes at work in this run of the server
/**
 * Carries out `change` (saves the settings of `place`, throws when it cannot) and begins the three minutes.
 * It settles only when nothing of it is at work any more: a late write would come after everything was put back.
 * userId: the person who confirmed it, the only one who can keep it. source: 'claude' | 'admin'
 * → the trial, null when it changed nothing. Throws TrialError trial_running { until }, and what change() throws: then all
 * is as it was.
 */
async function run({ place, userId, source = 'admin', change }) {
  if (!Object.hasOwn(PLACES, place)) throw new Error(`net trial: unknown place ${place}`);
  if (!Number.isSafeInteger(userId)) throw new Error('net trial: whose is it?');
  const id = db().transaction(() => {
    const other = live();
    if (other) throw new TrialError('trial_running', { until: until(other) });
    db().prepare('DELETE FROM net_trials WHERE id NOT IN (SELECT id FROM net_trials ORDER BY id DESC LIMIT 20)').run();
    const at = clock.now();
    return Number(db().prepare("INSERT INTO net_trials (place, state, user_id, source, before, started_at, up, boot) VALUES (?, 'applying', ?, ?, ?, ?, ?, ?)").run(place, userId, source, values(place), at.wall, at.up, at.boot).lastInsertRowid);
  })();
  mine.add(id);
  try {
    await change();
    const begun = db().transaction(() => {
      const after = values(place);
      if (after === row(id).before) { db().prepare('DELETE FROM net_trials WHERE id = ?').run(id); return false; }
      const at = clock.now();
      // not there any more: a backup was put in meanwhile
      return db().prepare("UPDATE net_trials SET state = 'trial', after = ?, started_at = ?, up = ?, boot = ? WHERE id = ? AND state = 'applying'").run(after, at.wall, at.up, at.boot, id).changes === 1;
    })();
    if (!begun) return null;
    tell(row(id), 'started');
    return view(row(id));
  } catch (e) {
    mine.delete(id);
    // it did nothing: nothing to put back and nothing to tell. Else back at once
    if (!db().prepare("DELETE FROM net_trials WHERE id = ? AND state = 'applying' AND before = ?").run(id, values(place)).changes) await look();
    throw e;
  } finally { mine.delete(id); on = true; arm(); }
}

const until = (t) => new Date(Date.now() + left(t)).toISOString();

// ─── The person ───

/** Why this person cannot keep it from there, null when they can. */
function whyNot(t, who) {
  if (t.state !== 'trial') return 'over';
  if (t.user_id !== who.userId) return 'not_yours';
  if (claudeAt(who.ip)) return 'same_computer';
  if (PLACES[t.place].vpn && !require('../utils/fromVpn')(who.ip)) return 'not_in_vpn';
  return null;
}
/** Does Claude Code work on the computer the browser is on? */
function claudeAt(ip) {
  const accesses = require('./mcp/accesses');
  return require('./mcp/store').accesses().some((a) => accesses.sameComputer(ip, accesses.peer(a.peer_id)));
}
function view(t, who = null) {
  const why = who ? whyNot(t, who) : null;
  return {
    id: t.id, place: t.place, state: t.state, code: t.code, stuck: t.state === 'returning' && failing.has(t.id), needsVpn: PLACES[t.place].vpn === true,
    ...(t.state === 'trial' ? { until: until(t), secondsLeft: Math.ceil(left(t) / 1000) } : {}), endedAt: t.ended_at ? new Date(t.ended_at).toISOString() : null,
    ...(who ? { can: { keep: why === null, return: t.state === 'trial' && !claudeAt(who.ip) }, ...(why && t.state === 'trial' ? { whyNot: why } : {}) } : {}),
  };
}
/** The one that is on, else the last one. */
function current(who) {
  const t = live() || db().prepare('SELECT * FROM net_trials ORDER BY id DESC LIMIT 1').get() || null;
  return t ? view(t, who) : null;
}
function need(id) { const t = row(id); if (!t) throw new TrialError('not_found'); return t; }

/** „Passt so“. who: { userId, ip } */
function keep(id, who) {
  const t = need(id);
  const why = whyNot(t, who);
  if (why) throw new TrialError(why);
  const r = db().transaction(() => {
    // asked in one go with the change: a second too late is too late
    if (left(t) <= 0) return 'over';
    if (values(t.place) !== t.after) return move(id, 'trial', 'changed') ? 'changed' : 'over';
    return move(id, 'trial', 'kept') ? null : 'over';
  })();
  if (r === 'changed') tell(t, 'changed');
  if (r) throw new TrialError(r);
  tell(t, 'kept', { ip: who.ip, userId: who.userId });
  arm();
  return view(row(id), who);
}
/** „Jetzt zurückstellen“: every administrator. */
async function giveBack(id, who) {
  const t = need(id);
  if (claudeAt(who.ip)) throw new TrialError('same_computer');
  if (t.state !== 'trial') throw new TrialError('over');
  const r = putBack(t, 'person');
  if (r === 'changed') { tell(t, 'changed'); arm(); throw new TrialError('changed'); }
  if (!r) throw new TrialError('over');
  await look();
  return view(row(id), who);
}

// ─── Backups ───

/** The settings for a backup: of what is on trial the values before it. rows: [{ key, value }] */
function untried(rows) {
  let t = null;
  try { t = live(); } catch { return rows; }
  if (!t || t.state === 'returning') return rows;
  const was = JSON.parse(t.before);
  const keys = PLACES[t.place].keys;
  return [...rows.filter((r) => !keys.includes(r.key)), ...keys.filter((k) => was[k] !== null).map((k) => ({ key: k, value: was[k] }))];
}
/** A backup was put in: what is in it counts. */
function dropAll() { db().prepare(`UPDATE net_trials SET state = 'replaced', code = 'restored', ended_at = ? WHERE state IN (${LIVE.map(() => '?').join(',')})`).run(Date.now(), ...LIVE); }

/** For the problem list: put back, but what follows from it does not work. */
function stuck() { const t = live(); return t && t.state === 'returning' && failing.has(t.id) ? { id: t.id, place: t.place, since: new Date(t.started_at).toISOString() } : null; }

module.exports = { TRIAL_MS, PLACES, TrialError, run, keep, giveBack, current, beforeStart, start, stop, untried, dropAll, stuck, _clock: clock, _look: look };
