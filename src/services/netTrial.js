'use strict';

// A network change on trial (docs/feature-net-trial.md): it counts for three minutes, and unless the person says „Passt
// so“, the server puts back what was there before. By itself: no page, no phone and no sign-in is needed for it.
//
//   applying → trial → kept | returned | changed | replaced        returning: put back, its effects not yet
//
// What was there is written down before anything changes. Putting back has two parts: the values, in one go with the new
// state, then what follows from them. So the old state holds even when the server goes down in between.
//
// Claude Code starts one (services/mcp/catalog/changes/network.js); run() is not made for it alone.

const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs');
const os = require('node:os');
const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const TRIAL_MS = 3 * 60000;
const RETRY_MS = 30000;
const EFFECT_MS = 30000; // what follows from putting back: longer means it hangs
const TICK_MS = 5000; // a timer that sleeps with the machine is never late by more
const LIVE = Object.freeze(['applying', 'trial', 'returning']);
const ofGateway = require('./netTrialGateway');

const control = () => require('./notify/control');
/**
 * What can be on trial: exactly these settings are put back, nothing beside them. vpn: it may cut the VPN, so „Passt so“
 * counts only from there. effects(): what saving it by hand does as well; may throw, is then tried again. fetch: how an app
 * gets the new state ('config' | 'split', fetched()); „Passt so“ over an old one would prove nothing. apps, takes(peer): only these take it over.
 * gateway: settings of a gateway instead (netTrialGateway.js); „Passt so“ counts when the gateway has them, and one that is away has not begun.
 */
const PLACES = {
  // the Linux agent and a config put in by hand never take it over, nor does a device with DNS servers of its own
  vpn_dns: { keys: ['custom_dns'], vpn: true, fetch: 'config', apps: ['android', 'android-tv', 'windows'], takes: (peer) => !peer.dns, effects: () => { control().configChanged({ all: true }); } },
  gateway_dns: { gateway: 'dns' },
  gateway_uplink: { gateway: 'uplink' },
  // not here: the split tunnel. Putting it back on the server does not put it back on the devices (docs/feature-net-trial.md)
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
const all = () => db().prepare(`SELECT * FROM net_trials WHERE state IN (${LIVE.map(() => '?').join(',')}) ORDER BY id`).all(...LIVE);
const live = () => all().pop() || null;
/** A place another version of the server knew: what was there says which settings it is about. */
const placeOf = (t) => { const p = PLACES[t.place]; if (!p || !p.gateway) return p || unknown(t); const keys = Object.keys(JSON.parse(t.before)); return { ...p, keys, effects: () => ofGateway.tell(keys) }; };
const unknown = (t) => ( { keys: Object.keys(JSON.parse(t.before)), vpn: true, fetch: null, effects: () => { control().configChanged({ all: true }); control().policyChanged({ all: true }); return require('./caddyConfig').syncToCaddy(); } });
/** The gateway lives on what is on trial: nothing goes back by itself before its main line is there again. */
const onLine = (t) => t.state === 'trial' && !!placeOf(t).gateway && ofGateway.onBackupLine(placeOf(t).keys);
/** The three minutes are over, and it waits for that. */
const held = (t) => t.state === 'trial' && left(t) <= 0 && onLine(t);
const row = (id) => db().prepare('SELECT * FROM net_trials WHERE id = ?').get(id) || null;
function values(keys) {
  const get = db().prepare('SELECT value FROM settings WHERE key = ?');
  // null: not set, which is not the same as empty
  return JSON.stringify(Object.fromEntries(keys.map((k) => { if (ofGateway.is(k)) return [k, ofGateway.read(k)]; const r = get.get(k); return [k, r ? r.value : null]; })));
}
function write(json) {
  const was = JSON.parse(json);
  ofGateway.write(Object.fromEntries(Object.entries(was).filter(([k]) => ofGateway.is(k))));
  for (const k of Object.keys(was).filter((x) => !ofGateway.is(x))) {
    if (was[k] === null) db().prepare('DELETE FROM settings WHERE key = ?').run(k);
    else require('./settings').set(k, was[k]);
  }
}
const move = (id, from, to, code = null) => { const done = moved(id, from, to, code); if (done && !LIVE.includes(to)) over(id); return done; };
const moved = (id, from, to, code) => db().prepare('UPDATE net_trials SET state = ?, code = ?, ended_at = ? WHERE id = ? AND state = ?').run(to, code, LIVE.includes(to) ? null : Date.now(), id, from).changes === 1;

/** Who waits for the end of a trial: id → [resolve]. */
const waiting = new Map();
function over(id) {
  // after the write that is going on: it may still be taken back
  if (waiting.has(id)) setImmediate(() => { try { const t = row(id); if (t && LIVE.includes(t.state)) return; const list = waiting.get(id) || []; waiting.delete(id); for (const ok of list) ok(t ? { state: t.state, code: t.code } : null); } catch { setTimeout(() => over(id), 1000).unref(); } });
}
/** → { state: 'kept' | 'returned' | 'changed' | 'replaced', code } when it is over, null when there is no such trial. Also after a restart. */
function ended(id) {
  const t = row(id);
  if (!t || !LIVE.includes(t.state)) return Promise.resolve(t ? { state: t.state, code: t.code } : null);
  return new Promise((ok) => { waiting.set(id, [...(waiting.get(id) || []), ok]); });
}

// ─── Who writes ───

/**
 * While a change is at work somebody else may save the same setting by hand. What the change writes stands in its own
 * context, everything else is theirs: it stays, or is what is gone back to. id → { keys, base: { key: value of theirs }, last: Map key → 'own' | 'theirs' }
 */
const context = new AsyncLocalStorage();
const works = new Map();
let off = null;
function watch(id, keys) {
  works.set(id, { keys, base: {}, last: new Map() });
  off = off || require('./settings').onSet(noted);
}
function noted(key, value) {
  const by = context.getStore();
  if (by === 'back') return;
  for (const [n, h] of works) if (h.keys.includes(key)) { if (by === n) h.last.set(key, 'own'); else { h.base[key] = value; h.last.set(key, 'theirs'); } }
}
/** Settings of a gateway were saved (homeDns.js, gatewayFeatures.js): who wrote counts here as well. Never throws. */
function wrote(kind, id, before, after) {
  if (!works.size) return;
  try { for (const [key, value] of ofGateway.changed(kind, id, before, after)) noted(key, value); } catch (e) { logger.warn({ err: e.message }, 'net trial: a change of a gateway not noted'); }
}
function unwatch(id) { works.delete(id); if (!works.size && off) { off(); off = null; } }
const isTheirs = (id) => { const h = works.get(id); return !!h && [...h.last.values()].includes('theirs'); };
/** What is gone back to: what was there before, or what somebody has saved since. */
const beforeOf = (t) => { const h = works.get(t.id); return h && Object.keys(h.base).length ? JSON.stringify({ ...JSON.parse(t.before), ...h.base }) : t.before; };

// ─── Telling ───

const WORDS = { started: 'on trial', kept: 'kept', returned: 'put back', changed: 'ended, somebody changed the same setting', stuck: 'not put back completely yet', waits: 'not put back yet, the gateway is on its backup line' };
/** To whom: the person who confirmed it, every administrator when they are not there any more. */
function people(t) {
  const is = (id) => db().prepare("SELECT 1 FROM users WHERE id = ? AND enabled = 1 AND role = 'admin'").get(id);
  return is(t.user_id) ? [t.user_id] : db().prepare("SELECT id FROM users WHERE enabled = 1 AND role = 'admin' ORDER BY id").all().map((u) => u.id);
}
let untold = []; // what could not be said (the database was locked): said later, whatever became of the trial
/** Names the place, never its values. Whatever goes wrong here does not touch the trial. */
function tell(t, what, { ip = null, userId = null, code = null } = {}) {
  untold.push(() => require('./activity').log(`net_trial_${what}`, `Network change (${t.place}) ${WORDS[what]}`, {
    source: userId ? 'admin' : (what === 'started' ? t.source : 'system'), ipAddress: ip, severity: ['kept', 'started'].includes(what) ? 'info' : 'warning', details: { trialId: t.id, place: t.place, userId: userId || t.user_id, ...(code ? { code } : {}) },
  }));
  if (what !== 'kept') untold.push(() => { for (const u of people(t)) require('./notify/hub').emitNetTrial(what, { userId: u, trialId: t.id }); });
  say();
}
function say() {
  const list = untold;
  untold = [];
  for (const f of list) { try { f(); } catch (e) { untold.push(f); logger.warn({ err: e.message }, 'net trial: not said yet'); } }
}

// ─── Putting back ───

/** The values, without what follows from them. A step that broke off (applying) goes back whatever it had done. */
function putBack(t, code) {
  return db().transaction(() => {
    const now = row(t.id);
    if (!now || !['applying', 'trial'].includes(now.state)) return null;
    if (now.state === 'trial' && values(placeOf(now).keys) !== now.after) { move(now.id, 'trial', 'changed'); return 'changed'; }
    if (now.state === 'applying' && isTheirs(now.id)) { move(now.id, 'applying', 'changed'); return 'changed'; }
    const to = beforeOf(now);
    context.run('back', () => write(to));
    // from here on only what a change writes that is still at work
    if (works.has(now.id)) works.get(now.id).last.clear();
    // which gateway has it is asked anew: now about the old state
    db().prepare(`UPDATE net_trials SET before = ?${placeOf(now).gateway ? ", fetched = '[]'" : ''} WHERE id = ?`).run(to, now.id);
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

/** fn, or an error when it takes too long: what hangs must not hold up everything else. */
function within(ms, fn) {
  let t;
  return Promise.race([Promise.resolve().then(fn), new Promise((_, no) => { t = setTimeout(() => no(new Error('took too long')), ms); })]).finally(() => clearTimeout(t));
}

let working = null;
/** Puts back what is over and does what follows from it. Never throws; what fails is tried again. */
async function look() {
  while (working) await working;
  working = (async () => {
    say();
    let list = [];
    try { list = all(); } catch (e) { logger.error({ err: e.message }, 'net trial: not looked at, trying again'); }
    for (const t of list) await one(t);
  })();
  try { await working; } finally { working = null; arm(); }
}
async function one(t) {
  try {
    // of this run of the server and still at work: run() ends it
    if (t.state === 'applying' && mine.has(t.id)) return;
    if (t.state === 'trial' && left(t) > 0) return;
    if (held(t) && values(placeOf(t).keys) === t.after) {
      // said once, also over a restart: they were told that the old state counts after three minutes
      if (db().prepare("UPDATE net_trials SET code = 'main_line' WHERE id = ? AND state = 'trial' AND code IS NULL").run(t.id).changes === 1) tell(t, 'waits');
      return;
    }
    if (t.state !== 'returning') {
      const r = putBack(t, t.state === 'applying' ? 'broke_off' : 'time');
      if (r === 'changed') { tell(t, 'changed'); return; }
      if (!r) return;
    }
    await within(EFFECT_MS, placeOf(t).effects);
    const { code } = row(t.id);
    if (move(t.id, 'returning', 'returned', code)) { failing.delete(t.id); tell(t, 'returned', { code }); }
  } catch (e) { failed(t, e); }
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
    const list = all();
    if (!list.length && !untold.length) return;
    for (const t of list) {
      if (failing.has(t.id)) continue;
      if (t.state === 'trial') wait = Math.min(wait, held(t) ? TICK_MS : left(t) + 50, TICK_MS);
      else if (t.state === 'applying') wait = Math.min(wait, TICK_MS);
    }
  } catch { /* the database is not there for a moment: again later */ }
  timer = setTimeout(() => { look(); }, wait);
  timer.unref(); // the server keeps the process
}

/** entrypoint.sh, before the configuration of the web server is made: the values only. Never keeps the server from starting. */
function beforeStart() {
  try {
    const t = live();
    if (!t || t.state === 'returning' || (t.state === 'trial' && (left(t) > 0 || held(t)))) return null;
    // somebody changed it by hand: stays, and look() says so after the start
    if (t.state === 'trial' && values(placeOf(t).keys) !== t.after) return null;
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
// place → a change that did not end in time: it may still write
const late = new Map();
/**
 * Carries out `change` (saves the settings of `place`, throws when it cannot) and begins the three minutes.
 * It settles only when nothing of it is at work any more. Does it take longer than a trial, everything is put back without
 * waiting for it, and once more when it ends after all.
 * gateway: whose settings, for a place of a gateway.
 * userId: the person who confirmed it, the only one who can keep it. source: 'claude' | 'admin'
 * begun(id): right after the three minutes began, before anybody is told.
 * → the trial (`changed`: somebody saved the same setting meanwhile, theirs stays), null when it changed nothing. Throws TrialError trial_running { until }, too_long, and what change() throws:
 * then all is as it was.
 */
async function run({ place, gateway = null, userId, source = 'admin', change, begun: note = () => {} }) {
  if (!Object.hasOwn(PLACES, place)) throw new Error(`net trial: unknown place ${place}`);
  if (!Number.isSafeInteger(userId)) throw new Error('net trial: whose is it?');
  const keys = PLACES[place].gateway ? ofGateway.keysOf(PLACES[place].gateway, gateway) : PLACES[place].keys;
  const id = db().transaction(() => {
    const other = live();
    if (other) throw new TrialError('trial_running', whenOver(other));
    if (late.has(place)) throw new TrialError('trial_running', {});
    db().prepare('DELETE FROM net_trials WHERE id NOT IN (SELECT id FROM net_trials ORDER BY id DESC LIMIT 20)').run();
    const at = clock.now();
    return Number(db().prepare("INSERT INTO net_trials (place, state, user_id, source, before, started_at, up, boot) VALUES (?, 'applying', ?, ?, ?, ?, ?, ?)").run(place, userId, source, values(keys), at.wall, at.up, at.boot).lastInsertRowid);
  })();
  mine.add(id);
  on = true;
  watch(id, keys);
  try {
    const work = context.run(id, () => Promise.resolve().then(change));
    let ended = false;
    work.then(() => { ended = true; }, () => { ended = true; });
    try { await within(TRIAL_MS, () => work); } catch (e) {
      if (ended) throw e;
      late.set(place, id);
      work.catch(() => {}).then(() => again(place, id));
      throw new TrialError('too_long');
    }
    const begun = db().transaction(() => {
      const after = values(keys);
      if (isTheirs(id)) return move(id, 'applying', 'changed') ? 'changed' : false;
      const before = beforeOf(row(id));
      if (after === before) { db().prepare('DELETE FROM net_trials WHERE id = ?').run(id); return false; }
      const at = clock.now();
      return db().prepare("UPDATE net_trials SET state = 'trial', before = ?, after = ?, started_at = ?, up = ?, boot = ? WHERE id = ? AND state = 'applying'").run(before, after, at.wall, at.up, at.boot, id).changes === 1;
    })();
    if (begun === 'changed') { tell(row(id), 'changed'); return view(row(id)); }
    if (!begun) return null;
    // whatever goes wrong with writing it down there: the trial itself goes on, and back by itself
    try { note(id); } catch (e) { logger.warn({ err: e.message, trialId: id }, 'net trial: not noted by who asked for it'); }
    tell(row(id), 'started');
    // the endpoint told the apps while this was not on trial yet: whoever was quick has to fetch it once more to count
    within(EFFECT_MS, placeOf(row(id)).effects).catch((e) => logger.warn({ err: e.message, trialId: id }, 'net trial: apps not told again'));
    return view(row(id));
  } catch (e) {
    mine.delete(id);
    // it did nothing: nothing to put back and nothing to tell. Else back at once
    let nothing = false;
    try { nothing = !late.has(place) && db().prepare("DELETE FROM net_trials WHERE id = ? AND state = 'applying' AND before = ?").run(id, values(keys)).changes === 1; } catch { /* locked: look() does it later */ }
    if (!nothing) await look();
    // somebody saved theirs meanwhile: it holds, not „the old state“
    if (!nothing && (row(id) || {}).state === 'changed') throw new TrialError('changed');
    throw e;
  } finally { mine.delete(id); if (late.get(place) !== id) unwatch(id); arm(); }
}
/** A change that took too long has ended after all: what it wrote since goes back as well. What somebody saved by hand meanwhile stays. */
async function again(place, id) {
  try {
    db().transaction(() => {
      const t = row(id);
      if (t && ['returned', 'returning'].includes(t.state) && [...works.get(id).last.values()].includes('own')) {
        const to = beforeOf(t);
        if (values(placeOf(t).keys) !== to) { context.run('back', () => write(to)); db().prepare("UPDATE net_trials SET state = 'returning', code = 'late', before = ?, ended_at = NULL WHERE id = ?").run(to, id); }
      }
    })();
    late.delete(place);
    unwatch(id);
  } catch (e) {
    logger.error({ err: e.message, trialId: id }, 'net trial: late change not looked at, trying again');
    setTimeout(() => again(place, id), RETRY_MS).unref();
    return;
  }
  await look();
}

/** For whoever has to wait for it: until when, or what it waits for itself. */
const whenOver = (t) => (held(t) ? { waits: 'main_line' } : { until: until(t) });
const until = (t) => new Date(Date.now() + left(t)).toISOString();

// ─── The person ───

/** The device with this address in the VPN. */
const peerAt = (ip) => { const plain = String(ip || '').replace(/^::ffff:/i, ''); return db().prepare('SELECT id, allowed_ips, client_platform, dns FROM peers WHERE enabled = 1').all().find((p) => String(p.allowed_ips).split(',').some((x) => x.trim().split('/')[0] === plain)) || null; };
/** An app has fetched its settings (kind: PLACES.fetch). Only what it got since the trial began counts. */
function fetched(peerId, kind) {
  try {
    const t = live();
    if (!t || t.state !== 'trial' || placeOf(t).fetch !== kind || !Number.isSafeInteger(peerId)) return;
    const list = JSON.parse(t.fetched || '[]');
    if (!list.includes(peerId)) db().prepare("UPDATE net_trials SET fetched = ? WHERE id = ? AND state = 'trial'").run(JSON.stringify([...list, peerId].slice(-1000)), t.id);
  } catch (e) { logger.debug({ err: e.message }, 'net trial: fetch not noted'); }
}
/** Is the gateway there? What it last said is not older than its heartbeat allows. */
const online = (id) => { const m = db().prepare('SELECT alive, last_seen_at FROM gateway_meta WHERE peer_id = ?').get(id); return !!m && m.alive === 1 && m.last_seen_at !== null; };
/** A gateway works with the settings of right now: it has just fetched them, or has asked and had them already. */
function gatewayHas(peerId) {
  try {
    // also the ones that ended before: with the settings of now it is past the state each of them went back to
    for (const t of db().prepare("SELECT * FROM net_trials WHERE state IN ('trial', 'returning', 'returned')").all()) {
      const list = JSON.parse(t.fetched || '[]');
      if (list.includes(peerId) || !placeOf(t).gateway || !ofGateway.gatewaysOf(placeOf(t).keys).includes(peerId)) continue;
      db().prepare('UPDATE net_trials SET fetched = ? WHERE id = ?').run(JSON.stringify([...list, peerId]), t.id);
    }
  } catch (e) { logger.debug({ err: e.message }, 'net trial: gateway not noted'); }
}
/** For a place of a gateway → [{ name, has, online }] — has: it works with what holds now (on trial the new state, afterwards the old one) */
function gateways(t) {
  const list = JSON.parse(t.fetched || '[]');
  return ofGateway.gatewaysOf(placeOf(t).keys).map((id) => ({ name: (db().prepare('SELECT name FROM peers WHERE id = ?').get(id) || { name: '–' }).name, has: list.includes(id), online: online(id) }));
}
/** Why this person cannot keep it from there, null when they can. */
function whyNot(t, who) {
  // while it waits for the main line nothing is over: it can be kept, or given back
  if (t.state !== 'trial' || (left(t) <= 0 && !held(t))) return 'over';
  if (t.user_id !== who.userId) return 'not_yours';
  if (claudeAt(who.ip)) return 'same_computer';
  // what Claude changed from the server itself (services/mcp/onServer.js); given back it is from anywhere
  if (t.source === 'claude' && require('./mcp/accesses').serverAt(who.ip)) return 'over_vpn';
  const { vpn, fetch, apps, takes, gateway } = placeOf(t);
  if (gateway) {
    const all = gateways(t);
    // one that is away does not hold up the others; but while none has it, nothing was tried out
    if (all.some((g) => g.online && !g.has)) return 'gateway_waits';
    if (!all.some((g) => g.has)) return 'gateway_offline';
  }
  if (vpn && !require('../utils/fromVpn')(who.ip)) return 'not_in_vpn';
  if (fetch) {
    const p = peerAt(who.ip);
    // it works with the settings somebody put into it once: nothing it does says anything about the new ones
    if (!p || !p.client_platform) return 'no_app';
    if ((apps && !apps.includes(p.client_platform)) || (takes && !takes(p))) return 'not_affected';
    if (!JSON.parse(t.fetched || '[]').includes(p.id)) return 'not_fetched';
  }
  return null;
}
/** Does Claude Code work on the computer the browser is on? */
function claudeAt(ip) {
  const accesses = require('./mcp/accesses');
  return require('./mcp/store').accesses().some((a) => accesses.sameComputer(ip, accesses.peer(a.peer_id)));
}
function view(t, who = null) {
  const why = who ? whyNot(t, who) : null;
  const waits = held(t);
  return {
    id: t.id, place: t.place, state: t.state, code: t.code, stuck: failing.has(t.id), needsVpn: placeOf(t).vpn === true,
    ...(placeOf(t).gateway ? { gateways: gateways(t) } : {}),
    ...(t.state !== 'trial' ? {} : (waits ? { waits: 'main_line' } : { until: until(t), secondsLeft: Math.ceil(left(t) / 1000) })), ...(onLine(t) ? { onBackupLine: true } : {}), endedAt: t.ended_at ? new Date(t.ended_at).toISOString() : null,
    ...(who ? { can: { keep: why === null, return: t.state === 'trial' && (left(t) > 0 || waits) && !claudeAt(who.ip) }, ...(why && t.state === 'trial' ? { whyNot: why } : {}) } : {}),
  };
}
/** The one that is on, also while its change is being made. → { id, place, until? } | null */
function running() {
  const t = live();
  if (t) return { id: t.id, place: t.place, ...(t.state === 'trial' ? whenOver(t) : {}) };
  return late.size ? { id: null, place: [...late.keys()][0] } : null;
}
/** One of them, for the page of its request. */
function get(id, who) { const t = Number.isSafeInteger(id) ? row(id) : null; return t ? view(t, who) : null; }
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
    if (left(t) <= 0 && !held(t)) return 'over';
    if (values(placeOf(t).keys) !== t.after) return move(id, 'trial', 'changed') ? 'changed' : 'over';
    return move(id, 'trial', 'kept') ? null : 'over';
  })();
  if (r === 'changed') tell(t, 'changed');
  if (r) throw new TrialError(r);
  tell(t, 'kept', { ip: who.ip, userId: who.userId });
  arm();
  return view(row(id), who);
}
/** „Jetzt zurückstellen“: every administrator. anyway: they know that the gateway is on the backup line this is about. */
async function giveBack(id, who, { anyway = false } = {}) {
  const t = need(id);
  if (claudeAt(who.ip)) throw new TrialError('same_computer');
  if (t.state !== 'trial') throw new TrialError('over');
  if (!anyway && onLine(t)) throw new TrialError('on_backup_line');
  const r = putBack(t, 'person');
  if (r === 'changed') { tell(t, 'changed'); arm(); throw new TrialError('changed'); }
  if (!r) throw new TrialError('over');
  await look();
  return view(row(id), who);
}

// ─── Backups ───

/**
 * The settings for a backup: of what is on trial the values before it, unless somebody has changed them by hand since.
 * Whatever goes wrong here never prevents a backup. rows: [{ key, value }]
 */
function untried(rows) {
  try {
    const t = live();
    if (!t || t.state === 'returning' || (t.state === 'trial' && values(placeOf(t).keys) !== t.after)) return rows;
    const was = JSON.parse(t.before);
    return [...rows.filter((r) => !Object.hasOwn(was, r.key)), ...Object.keys(was).filter((k) => was[k] !== null && !ofGateway.is(k)).map((k) => ({ key: k, value: was[k] }))];
  } catch (e) { logger.warn({ err: e.message }, 'net trial: backup made with the settings as they are'); return rows; }
}
/** … and of a gateway on trial: 'dns:<id>' | 'uplink:<id>' → { field: value before it } */
function gatewayBefore() {
  const t = live();
  if (!t || t.state === 'returning' || !placeOf(t).gateway || (t.state === 'trial' && values(placeOf(t).keys) !== t.after)) return {};
  return ofGateway.fieldsOf(JSON.parse(t.before));
}
/** Not while a change is at work: it would write into what was just put in. Throws. */
function mayRestore() {
  if (late.size || all().some((t) => t.state === 'applying')) throw Object.assign(new Error('A network change is being made right now. Try again in a few minutes.'), { code: 'trial_running', statusCode: 409 });
}
/** A backup was put in: what is in it counts. The settings of gateways are not in it: what is on trial there goes back first, unless the gateway lives on it right now. */
function dropAll() {
  let code = 'restored';
  try {
    const t = live();
    if (t && t.state === 'trial' && placeOf(t).gateway && values(placeOf(t).keys) === t.after) {
      if (onLine(t)) code = 'line_kept'; else { context.run('back', () => write(t.before)); ofGateway.tell(placeOf(t).keys); }
    }
  } catch (e) { logger.warn({ err: e.message }, 'net trial: gateway not put back before a backup is put in'); }
  db().prepare("UPDATE net_trials SET state = 'replaced', code = ?, ended_at = ? WHERE state IN ('trial', 'returning')").run(code, Date.now()); for (const id of [...waiting.keys()]) over(id); }

/** For the problem list: put back, but what follows from it does not work. */
function stuck() { const t = all().find((x) => x.state === 'returning' && failing.has(x.id)); return t ? { id: t.id, place: t.place, since: new Date(t.started_at).toISOString() } : null; }

const WAITS_LONG_MS = 3600000;
/** For the problem list: for more than an hour it waits for the main line of a gateway. → { id, since, request: of Claude Code | null } | null */
function waitsLong() {
  const t = live();
  if (!t || !held(t) || TRIAL_MS + WAITS_LONG_MS > clock.now().wall - t.started_at) return null;
  return { id: t.id, since: new Date(t.started_at + TRIAL_MS).toISOString(), request: require('./mcp/store').requestOfTrial(t.id) };
}

/** A config handed out now, by hand: it keeps the DNS servers that are on trial for good. → until when, null for no trial */
function dnsUntil() { const t = live(); return t && t.place === 'vpn_dns' && t.state === 'trial' && left(t) > 0 ? until(t) : null; }

module.exports = { waitsLong, wrote, gatewayHas, dnsUntil, running, ended, get, TRIAL_MS, EFFECT_MS, PLACES, TrialError, run, fetched, mayRestore, keep, giveBack, current, beforeStart, start, stop, untried, gatewayBefore, dropAll, stuck, _clock: clock, _look: look };
