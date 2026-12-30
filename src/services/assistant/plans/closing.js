'use strict';

// A step could not see that the web address it opened is closed (publish_not_closed): the web server did not answer or did not load.
// Then it is tried on until it is seen (docs/feature-ki-assistent-einrichten.md „Geschlossen heißt gesehen“), and what the step had
// set goes after that. It is kept in the step itself, so it goes on after a restart, whatever is stopped or switched off:
// closing needs nobody's leave.

const logger = require('../../../utils/logger');
const routeHold = require('../../routeHold');
const actions = require('./actions');
const live = require('./live');
const notices = require('./notices');
const store = require('./store');
const text = require('./text');

const CODE = 'publish_not_closed';
const times = { firstMs: 3000, maxMs: 60000 };
const jobs = new Map(); // plan id:n → { timer, wait }

const keyOf = (planId, n) => `${planId}:${n}`;
const stepOf = (planId, n) => store.steps(planId).find((s) => s.n === n) || null;
const wanted = (s) => !!s && s.state === 'attention' && s.code === CODE && !!s.applied && !!s.applied.route;

/** The step was just left like this. undo: it was being taken back. */
function watch(planId, n, { undo }) {
  const s = stepOf(planId, n);
  const a = s && actions.get(s.action);
  if (!wanted(s) || !a || !a.closeAgain) return;
  store.setStep(planId, n, { applied: { ...s.applied, closing: { undo, print: a.print(s.params) } } });
  later(planId, n, times.firstMs);
}
function later(planId, n, wait) {
  const s = stepOf(planId, n);
  if (!wanted(s)) return;
  routeHold.setClosing(s.applied.route, true);
  const key = keyOf(planId, n);
  if (jobs.has(key)) clearTimeout(jobs.get(key));
  const t = setTimeout(() => { round(planId, n, wait).catch((e) => logger.error({ err: e && e.message, planId }, 'assistant plan: closing a web address broke')); }, wait);
  t.unref();
  jobs.set(key, t);
}

async function round(planId, n, wait) {
  jobs.delete(keyOf(planId, n));
  const s = stepOf(planId, n);
  if (!wanted(s)) return;
  let how;
  try { how = await actions.get(s.action).closeAgain(s.params, s.applied, s.stand); } catch (e) {
    logger.warn({ err: e && e.message, planId }, 'assistant plan: a web address is not closed for sure yet');
    later(planId, n, Math.min(times.maxMs, Math.round(wait * 1.6)));
    return;
  }
  settled(planId, n, how);
}

/** how: 'back' (closed, and the rest taken back) | 'closed' (somebody changed something else: the rest stays) | 'changed' (a person opened it again) */
function settled(planId, n, how) {
  const s = stepOf(planId, n);
  const plan = store.plan(planId);
  if (!wanted(s) || !plan) return;
  routeHold.setClosing(s.applied.route, false);
  const undo = !!(s.applied.closing && s.applied.closing.undo);
  const state = how === 'back' ? (undo ? 'undone' : 'rolled_back') : 'attention';
  const code = { back: 'publish_closed', closed: 'publish_closed', changed: 'changed' }[how];
  store.setStep(planId, n, { state, code, result: how === 'changed' ? text.make('assistant.plan.err.publish_reopened') : text.make(`assistant.plan.ok.publish_closed${how === 'back' ? '' : '_rest'}`), endedAt: Date.now() });
  if (how === 'back' && plan.state === 'needs_attention' && !store.steps(planId).some((x) => x.state === 'attention')) store.move(planId, 'needs_attention', undo ? 'done' : 'failed', { result_code: undo ? 'undone' : 'failed' });
  live.emit(planId, 'step', n);
  live.emit(planId, 'ended');
  if (how !== 'changed') notices.notice('assistant_plan_closed', store.plan(planId));
}

/** Server start: what was still being closed goes on. */
function start() { for (const s of store.unclosed(CODE)) later(s.plan_id, s.n, times.firstMs); }
function halt() { for (const t of jobs.values()) clearTimeout(t); jobs.clear(); }

module.exports = { CODE, watch, start, halt, _resetForTest: (t) => { halt(); Object.assign(times, t); } };
