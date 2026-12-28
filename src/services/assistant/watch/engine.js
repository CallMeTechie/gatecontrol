'use strict';

// From findings to observations (docs/feature-ki-assistent-beobachten.md
// "Ablauf"): wait, bundle, see again, close. Without the model; the caller (index.js) reads the sources before and proposes, explains
// and tells afterwards.
//
// A row is the memory of one place. `present`: the condition held at the last
// look. A closed row whose condition still holds stays closed until that ends,
// it gets worse, or a finished plan turns out not to have helped.

const eventBus = require('../../eventBus');
const { getDb } = require('../../../db/connection');
const store = require('./store');
const { Pace, turn } = require('./pace');
const { RULES } = require('./sources');

const MIN = 60000;
const DAY = 86400000;
const SAME_MS = 7 * DAY;      // within that time it is the same thing again
const AGAIN = 3;              // from the third time on „immer wieder“
const CLEAR_MS = 5 * MIN;     // gone for that long: over (a gap of one look is none)
const MUTE_MS = 30 * DAY;

const emit = (o) => { eventBus.publish('assistant_observation', { id: o.id, state: o.state }); };

/** Store it and tell the open pages, unless it still waits. */
function put(row, fields) {
  const o = store.set(row.id, fields);
  if (o.state !== 'pending') emit(o);
  return o;
}

const shown = (f, now) => ({ level: f.level, variant: f.variant, params: f.params, evidence: f.evidence, facts: f.facts || null, names: f.names || null, action: f.action || null, attached: f.attached || 0, last_at: Math.min(now, f.lastAt), present: 1, absent_since: null });
const closed = { wait_since: null, held_level: null, check_at: null, check_action: null, check_trigger: null };

/** It is ripe: an open observation somebody should hear of. */
function open(row, f, now) {
  return put(row, { ...shown(f, now), ...closed, state: 'open', opened_at: now, ended_at: null, end_code: null, end_by: null, notice: 'due', notified_at: null, plan_note: null, plan_tried_at: null,
    count: Math.max(f.count || 1, row.episodes.length),
    // a plan of last time belongs to last time; which one it was stays known, so only a newer one counts (syncPlans)
    ...(row.plan_id && row.plan_seen !== 'open' && row.plan_seen !== 'running' ? { plan_seen: 'old' } : {}),
    ...(row.state === 'open' ? {} : { ai_state: 'none', ai_reason: null, ai_tries: 0, ai_next_at: null, ai_at: null, ai_text: null, ai_sent: null }) });
}

/** hooks: { withdraw(row), helped(row, yes) } — plans and experience belong to the caller. */
function close(row, code, { now, by = null, state = 'done', hooks, extra = {} }) {
  hooks.withdraw(row);
  return put(row, { ...closed, state, ended_at: now, end_code: code, end_by: by, notice: null, ...extra });
}

/**
 * One look. Place by place: each is read, judged and written on its own, so a stop in between leaves nothing half done and
 * the next look goes on from what is stored.
 * @param {{ findings, unknown, offline }} seen  sources.collect()
 * @param {{ now: number, hooks, alive: () => boolean }} o
 */
async function judge(seen, { now, hooks, alive }) {
  const list = attach(seen);
  const keys = new Set(list.findings.map((f) => `${f.rule}|${f.key}`));
  const todo = [...list.findings.map((f) => () => one(f, now, hooks)), ...store.heldIds().map((id) => () => gone(store.get(id), { now, hooks, keys, seen, list }))];
  const pace = new Pace();
  const some = getDb().transaction((from) => { let i = from; do { todo[i](); i += 1; } while (i < todo.length && !pace.over); return i; });
  for (let i = 0; i < todo.length;) {
    if (!alive()) return;
    pace.begin();
    i = some(i);
    if (i < todo.length) await turn();
  }
}

/** A row nobody found this time: hidden, unknown, or really over. */
function gone(row, { now, hooks, keys, seen, list }) {
  if (!row || keys.has(`${row.rule}|${row.key}`) || seen.unknown(row.rule, row.key) || list.hidden(row)) return;
  // muted, and it does not hold (any more): with the end of the mute it is history
  if (row.state === 'mute' && !store.muteOf(row.rule, row.key, now)) { put(row, { ...closed, state: 'self', present: 0, ended_at: now, end_code: 'solved', end_by: null }); return; }
  if (!row.present) return;
  const since = row.absent_since || now;
  if (now - since < CLEAR_MS) { if (!row.absent_since) store.set(row.id, { absent_since: now }); return; }
  over(row, now, hooks);
}

/** What hangs on a gateway that is away counts there and is no observation of its own. */
function attach({ findings, offline }) {
  const away = (g) => g && offline.has(g);
  const count = new Map();
  const out = [];
  for (const f of findings) {
    if (f.rule !== 'gateway' && away(f.gateway)) count.set(f.gateway, (count.get(f.gateway) || 0) + 1);
    else out.push(f);
  }
  for (const f of out) if (f.rule === 'gateway') f.attached = (f.attached || 0) + (count.get(f.gateway) || 0);
  return { findings: out, hidden: (row) => row.rule !== 'gateway' && away(row.gateway) };
}

/** The condition is over: solved by itself, by a plan, or the end of what a person closed. */
function over(row, now, hooks) {
  if (row.check_at) hooks.helped(row, true);
  const gone = { present: 0, absent_since: null, wait_since: null };
  if (row.state === 'open' || row.state === 'pending') {
    // nobody ever sorted the new devices: not solved, only old
    const code = row.rule === 'device' && now - row.last_at >= SAME_MS ? 'aged' : 'solved';
    close(row, code, { now, state: code === 'aged' ? 'done' : 'self', hooks, extra: gone });
  } else store.set(row.id, { ...closed, ...gone });
}

function one(f, now, hooks) {
  let row = store.latest(f.rule, f.key);
  const ended = row && (row.state === 'done' || row.state === 'self');
  // long over, or closed because the area was off: a new one
  if (ended && !row.present && (now - row.ended_at > SAME_MS || row.end_code === 'area_off')) row = null;
  const since = Math.min(now, f.since || now);
  if (!row) row = store.insert({ rule: f.rule, area: RULES[f.rule].area, key: f.key, gateway: f.gateway || null, state: 'pending', first_at: since, episodes: [since], wait_since: since, count: f.count || 1, ...shown(f, now) });
  else if (!row.present) {
    // it came back
    const episodes = [...row.episodes.filter((t) => now - t < SAME_MS), since].slice(-20);
    row = store.set(row.id, { ...shown(f, now), episodes, count: Math.max(f.count || 1, episodes.length), wait_since: since });
  } else row = refresh(row, f, now);

  const mute = store.muteOf(f.rule, f.key, now);
  if (mute && f.level <= mute.level) {
    if (row.state !== 'mute') { hooks.withdraw(row); row = put(row, { ...closed, state: 'mute', ended_at: now, end_code: 'muted', end_by: mute.by_name, notice: null }); }
    return;
  }
  if (row.state === 'mute') { // worse than what was muted, or the time is over
    if (mute && mute.key !== store.ALL) store.unmute(mute.rule, mute.key);
    open(row, f, now);
    return;
  }
  if (row.state === 'open') return;
  if (row.wait_since == null) { // closed while it held
    if (row.check_at && now >= row.check_at) {
      const still = row.last_at > row.ended_at;
      hooks.helped(row, !still);
      row = store.set(row.id, { check_at: null, check_action: null, check_trigger: null });
      if (still) { open(row, f, now); return; }
    }
    if (row.held_level != null && f.level > row.held_level) open(row, f, now);
    return;
  }
  if (now - row.wait_since >= f.wait || row.episodes.filter((t) => now - t < SAME_MS).length >= AGAIN) open(row, f, now);
}

/** It still holds. Worse than before: somebody hears of it again. */
function refresh(row, f, now) {
  const worse = row.state === 'open' && f.level > row.level;
  const same = !worse && row.level === f.level && row.variant === f.variant && JSON.stringify([row.params, row.evidence, row.action]) === JSON.stringify([f.params, f.evidence, f.action || null]) && (row.attached || 0) === (f.attached || 0);
  // nothing new to say: no write with every look
  if (same && row.absent_since == null && now - row.last_at < 30 * MIN && f.lastAt <= row.last_at + 30 * MIN) return row;
  const fields = { ...shown(f, now), count: Math.max(row.count, f.count || 1), ...(worse ? { notice: 'due' } : {}) };
  return same ? store.set(row.id, fields) : put(row, fields);
}

/** Short outages of the internet that are over: straight to „von selbst gelöst“. count: several of one home, at: the newest */
function passed({ gateway, name, minutes, at, count = 1 }, now) {
  if (now - at >= SAME_MS) return; // nothing of a week ago is news
  const key = `internet:${gateway}`;
  const row = store.latest('internet', key);
  const f = { level: 1, variant: 'short', params: { gateway: name, minutes }, evidence: [], lastAt: at };
  if (row && (row.present || row.state === 'mute')) return;
  if (row && row.ended_at && now - row.ended_at < SAME_MS && row.variant === 'short') { emit(store.set(row.id, { ...shown(f, now), present: 0, count: row.count + count, ended_at: Math.min(now, at) })); return; }
  const start = at - minutes * MIN;
  emit(store.insert({ rule: 'internet', area: 'internet', key, gateway, state: 'self', first_at: start, episodes: [start], ...shown(f, now), present: 0, ended_at: Math.min(now, at), end_code: 'solved', count }));
}

module.exports = { judge, open, close, over, passed, put, emit, MUTE_MS, SAME_MS, CLEAR_MS, AGAIN };
