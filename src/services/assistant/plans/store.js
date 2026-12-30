'use strict';

// The plans (migration 179). Apart from the conversation: the proof of what was
// proposed, approved and done outlives it, and the names in it outlive the
// account. Every change of a state compares the old one in the same statement
// (move()); a unique index allows one running plan. Never part of a backup.

const crypto = require('node:crypto');
const { getDb } = require('../../../db/connection');

const db = () => getDb();
const ID_RE = /^plan_[0-9a-f]{24}$/;
// still going on: undecided, being carried out, waiting for the person's step
const LIVE = Object.freeze(['open', 'running', 'waiting_human']);
const isId = (v) => typeof v === 'string' && ID_RE.test(v);
const KEEP_MS = 90 * 86400000;

/** JSON with sorted keys: the same content is the same text. */
function canonical(v) {
  if (v === undefined || v === null) return 'null';
  if (typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}
const same = (a, b) => canonical(a) === canonical(b);

/** What an approval is for: everything the page shows and everything that will run. */
function digestOf(plan, steps) {
  return crypto.createHash('sha256').update(canonical({
    v: 1, id: plan.id, expires: plan.expires_at, tainted: plan.tainted ? 1 : 0,
    steps: steps.map((s) => ({ n: s.n, action: s.action, area: s.area, risk: s.risk, reversible: s.reversible, params: s.params, stand: s.stand, texts: s.texts })),
  })).digest('hex');
}

/** The login a plan was asked for in: only this hash is stored, and it is never given out. */
const sessionHash = (sid) => (typeof sid === 'string' && sid ? crypto.createHash('sha256').update(`assistant-plan\u0000${sid}`).digest('hex') : null);

const parse = (v) => { try { return v == null ? null : JSON.parse(v); } catch { return null; } };
function stepOf(r) {
  return r && { ...r, params: parse(r.params), stand: parse(r.stand), texts: parse(r.texts), result: parse(r.result), applied: parse(r.applied), was: parse(r.was_mark), left: parse(r.left_state) };
}

/** steps: [{ action, area, risk, reversible, params, stand, texts }] → the plan's row. */
function create(p, steps, now = Date.now()) {
  const id = `plan_${crypto.randomBytes(12).toString('hex')}`;
  const list = steps.map((s, i) => ({ ...s, n: i + 1 }));
  // as it is read back: what JSON drops must not count
  const digest = digestOf({ id, expires_at: p.expiresAt, tainted: p.tainted }, JSON.parse(JSON.stringify(list)));
  db().transaction(() => {
    db().prepare(`INSERT INTO assistant_plans (id, "trigger", state, digest, tainted, requested_by, requested_name, request_session, conversation_id, run_id, request_host, renewed_from, created_at, expires_at, observation_id, origin)
      VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, p.trigger, digest, p.tainted ? 1 : 0, p.requestedBy, p.requestedName, p.session || null, p.conversationId || null, p.runId || null, p.host || null, p.renewedFrom || null, now, p.expiresAt, p.observationId || null, p.origin ? JSON.stringify(p.origin) : null);
    const ins = db().prepare('INSERT INTO assistant_plan_steps (plan_id, n, action, area, risk, reversible, params, stand, texts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const s of list) ins.run(id, s.n, s.action, s.area, s.risk, s.reversible, JSON.stringify(s.params), JSON.stringify(s.stand), JSON.stringify(s.texts));
  })();
  return plan(id);
}

function plan(id) { return isId(id) ? db().prepare('SELECT * FROM assistant_plans WHERE id = ?').get(id) || null : null; }
function steps(id) { return db().prepare('SELECT * FROM assistant_plan_steps WHERE plan_id = ? ORDER BY n').all(id).map(stepOf); }

const COLUMNS = new Set(['phase', 'back_to', 'decision', 'decided_by', 'decided_name', 'decided_at', 'decided_via', 'approved_upto', 'approve_host', 'stop_requested', 'result_code', 'replaced_by', 'renewed_as', 'notified_at', 'started_at', 'ended_at', 'undo_by', 'undo_name', 'wait_until', 'wait_since', 'wait_told', 'approve_session']);
function sets(fields) {
  const keys = Object.keys(fields);
  for (const k of keys) if (!COLUMNS.has(k)) throw new Error(`plan column ${k}`);
  return { sql: keys.map((k) => `, ${k} = ?`).join(''), args: keys.map((k) => fields[k]) };
}

/** from → to, only when the plan still is in `from`. → did it? */
function move(id, from, to, fields = {}) {
  const s = sets(fields);
  return db().prepare(`UPDATE assistant_plans SET state = ?${s.sql} WHERE id = ? AND state = ?`).run(to, ...s.args, id, from).changes === 1;
}
function set(id, fields) {
  const s = sets(fields);
  db().prepare(`UPDATE assistant_plans SET id = id${s.sql} WHERE id = ?`).run(...s.args, id);
}

const STEP_COLUMNS = { state: 'state', code: 'code', result: 'result', applied: 'applied', was: 'was_mark', left: 'left_state', approvedBy: 'approved_name', startedAt: 'started_at', countedAt: 'counted_at', endedAt: 'ended_at' };
const JSON_COLUMNS = new Set(['result', 'applied', 'was', 'left']);
function setStep(id, n, fields) {
  const keys = Object.keys(fields);
  db().prepare(`UPDATE assistant_plan_steps SET ${keys.map((k) => `${STEP_COLUMNS[k]} = ?`).join(', ')} WHERE plan_id = ? AND n = ?`)
    .run(...keys.map((k) => (JSON_COLUMNS.has(k) && fields[k] != null ? JSON.stringify(fields[k]) : fields[k])), id, n);
}
function setSteps(id, from, to) { db().prepare('UPDATE assistant_plan_steps SET state = ? WHERE plan_id = ? AND state = ?').run(to, id, from); }

// ─── Lists ──────────────────────────────────────

const GROUP = Object.freeze({ open: "state IN ('open', 'running', 'waiting_human')", done: "state NOT IN ('open', 'running', 'waiting_human', 'expired')", expired: "state = 'expired'" });
function list(group, limit) { return db().prepare(`SELECT * FROM assistant_plans WHERE ${GROUP[group]} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(limit); }
function counts() {
  const out = {};
  for (const [k, w] of Object.entries(GROUP)) out[k] = db().prepare(`SELECT COUNT(*) AS n FROM assistant_plans WHERE ${w}`).get().n;
  return out;
}
const any = () => db().prepare('SELECT EXISTS (SELECT 1 FROM assistant_plans) AS n').get().n === 1;
const inState = (state) => db().prepare('SELECT * FROM assistant_plans WHERE state = ? ORDER BY created_at, rowid').all(state);
/** Ended while a step still says it waits for the person: closing its access was interrupted. */
const leftHuman = () => db().prepare("SELECT * FROM assistant_plans p WHERE state <> 'waiting_human' AND state <> 'running' AND EXISTS (SELECT 1 FROM assistant_plan_steps s WHERE s.plan_id = p.id AND s.state = 'human')").all();
/** Steps that could not see their web address closed. */
const unclosed = (code) => db().prepare("SELECT * FROM assistant_plan_steps WHERE state = 'attention' AND code = ?").all(code).map(stepOf);
const running = () => inState('running')[0] || null;

/** Steps whose service was called since `since`, of the plans of one trigger: what the server proposed takes nothing from the people. */
const usedSince = (since, trigger = 'chat') => db().prepare('SELECT COUNT(*) AS n FROM assistant_plan_steps s JOIN assistant_plans p ON p.id = s.plan_id WHERE s.counted_at >= ? AND p."trigger" = ?').get(since, trigger).n;
/** Steps of an action that ran since `since`, but for the asking step itself. */
function ran(action, since, except = {}) {
  return db().prepare('SELECT * FROM assistant_plan_steps WHERE action = ? AND counted_at >= ? AND NOT (plan_id = ? AND n = ?)').all(action, since, except.planId || '', except.n || 0).map(stepOf);
}
/** Finished steps of an action that could still be taken back. */
const doneSteps = (action) => db().prepare("SELECT * FROM assistant_plan_steps WHERE action = ? AND state = 'ok' AND left_state IS NOT NULL").all(action).map(stepOf);

// ─── Events and experience ──────────────────────

function addEvent(id, type, n, now = Date.now()) {
  const seq = lastSeq(id) + 1;
  db().prepare('INSERT INTO assistant_plan_events (plan_id, seq, type, n, at) VALUES (?, ?, ?, ?, ?)').run(id, seq, type, n == null ? null : n, now);
  return { seq, type, n: n == null ? null : n, at: now };
}
const events = (id, after = 0) => db().prepare('SELECT seq, type, n, at FROM assistant_plan_events WHERE plan_id = ? AND seq > ? ORDER BY seq').all(id, after);
function lastSeq(id) { return db().prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM assistant_plan_events WHERE plan_id = ?').get(id).s; }

const STATS = new Set(['approved', 'rejected', 'done', 'unconfirmed', 'failed', 'undone']);
// assistant_experience: every trigger apart, with the last outcomes as letters (the newest at the end)
const EXPERIENCE = Object.freeze({ proposed: '', approved: '', rejected: 'r', expired: 'x', withdrawn: 'w', done: 'd', unconfirmed: 'o', failed: 'f', undone: 'u', helped: 'h', not_helped: 'n' });
const RECENT = 20;
function experienced(action, what, trigger) {
  if (!Object.hasOwn(EXPERIENCE, what)) throw new Error(`experience ${what}`);
  db().prepare(`INSERT INTO assistant_experience (action, "trigger", ${what}, recent) VALUES (?, ?, 1, ?) ON CONFLICT(action, "trigger") DO UPDATE SET ${what} = ${what} + 1, recent = substr(recent || excluded.recent, -${RECENT})`).run(action, trigger, EXPERIENCE[what]);
}
const experience = () => db().prepare('SELECT * FROM assistant_experience ORDER BY action, "trigger"').all();

/** The counters of step 2 stay those of the conversations. */
function count(action, what, trigger = 'chat') {
  if (!STATS.has(what)) throw new Error(`stat ${what}`);
  experienced(action, what, trigger);
  if (trigger !== 'chat') return;
  db().prepare(`INSERT INTO assistant_action_stats (action, ${what}) VALUES (?, 1) ON CONFLICT(action) DO UPDATE SET ${what} = ${what} + 1`).run(action);
}
const stats = () => db().prepare('SELECT action, approved, rejected, done, unconfirmed, failed, undone FROM assistant_action_stats ORDER BY action').all();

function prune(now = Date.now()) {
  return db().prepare("DELETE FROM assistant_plans WHERE state NOT IN ('open', 'running', 'waiting_human') AND created_at < ?").run(now - KEEP_MS).changes;
}

/** After a restored backup the numbers in old plans may mean something else: nothing can be taken back or proposed again, no account is meant. */
function forgetNumbers() {
  db().prepare('UPDATE assistant_plan_steps SET left_state = NULL').run();
  // a web address still to be closed: its number means another one now, and what is served comes from the backup
  db().prepare("UPDATE assistant_plan_steps SET code = 'interrupted' WHERE state = 'attention' AND code = 'publish_not_closed'").run();
  db().prepare("UPDATE assistant_plans SET requested_by = NULL, decided_by = NULL, undo_by = NULL, request_session = NULL, approve_session = NULL, conversation_id = NULL, run_id = NULL, renewed_as = COALESCE(renewed_as, '')").run();
}

module.exports = { LIVE, isId, same, digestOf, sessionHash, create, plan, steps, move, set, setStep, setSteps, GROUP, list, counts, any, inState, leftHuman, unclosed, running, usedSince, ran, doneSteps, addEvent, events, lastSeq, count, stats, experienced, experience, prune, forgetNumbers };
