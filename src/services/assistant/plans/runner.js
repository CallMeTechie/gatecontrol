'use strict';

// Runs what was approved, step by step (docs/feature-ki-assistent-plaene.md
// "Freigabe und Ablauf"). The model has no part in it.
//
//   before a step   stop, switches, daily limit, the person who approved → prepare() → the place compared with the plan
//   the step        apply() through the service of the portal, then verify()
//   it failed       place as before → failed; as wanted → undo() → rolled_back; anything else → attention
//
// Between the comparison and the first line of the service nothing is awaited.
// After every await the plan is looked up again: a restored backup ends it, and
// then the numbers in its steps mean something else (alive()).

const actor = require('../../../utils/actor');
const logger = require('../../../utils/logger');
const actions = require('./actions');
const { planError, midnight } = require('./actions/common');
const { PlanError } = require('./errors');
const live = require('./live');
const notices = require('./notices');
const policy = require('./policy');
const settings = require('./settings');
const store = require('./store');
const text = require('./text');

const QUIET_MS = 30000; // a plan that is through sooner is seen by the person who approved it

const usedToday = (trigger = 'chat', now = Date.now()) => store.usedSince(midnight(now), trigger);

/** The plan while it still is ours to run, null otherwise. */
function alive(id, phase) {
  const p = store.plan(id);
  return p && p.state === 'running' && p.phase === phase ? p : null;
}

const labelOf = (name) => `KI-Assistent, freigegeben von ${name}`.slice(0, 64);
function envOf(plan, step, who) {
  return { hosts: [plan.request_host, plan.approve_host].filter(Boolean), now: Date.now(), planId: plan.id, n: step ? step.n : 0, label: labelOf(who || '') };
}
const errText = (e) => text.make(`assistant.plan.err.${e.code}`, e.params);

function read(action, params) { try { return JSON.parse(JSON.stringify(action.read(params))); } catch (e) { if (!(e instanceof PlanError)) logger.warn({ err: e.message, action: action.id }, 'assistant plan: place not read'); return null; } }

/** What the step changes, without the names around it: the measure for taking back. */
const markOf = (action, params) => (action.mark ? read({ id: action.id, read: action.mark }, params) : read(action, params));

/** Why the next step must not begin, null when it may. */
function gate(plan, step, { counted = false } = {}) {
  if (settings.stopped()) return 'stopped';
  if (!policy.assistantOn()) return 'disabled';
  const who = policy.admin(plan.decided_by);
  if (!who) return 'approver';
  if (policy.decide({ action: actions.get(step.action), trigger: plan.trigger, tainted: !!plan.tainted, actor: who }) !== 'ask') return 'area_off';
  // a step that has begun is in today's number itself
  if (!counted && usedToday(plan.trigger) >= settings.get().perDay) return 'daily_limit';
  return null;
}

function settle(plan, step, state, { result = null, code = null } = {}) {
  store.setStep(plan.id, step.n, { state, code, result, endedAt: Date.now() });
  live.emit(plan.id, 'step', step.n);
  if (state === 'ok') store.count(step.action, result && result.open ? 'unconfirmed' : 'done', plan.trigger);
  else if (['failed', 'rolled_back', 'attention'].includes(state)) store.count(step.action, 'failed', plan.trigger);
  if (['ok', 'failed', 'rolled_back', 'attention'].includes(state)) {
    notices.log('assistant_plan_step', `AI assistant, approved by ${plan.decided_name}: step ${step.n} (${step.action}) ${state === 'ok' ? (result && result.open ? 'done, not confirmed yet' : 'done and checked') : state.replace('_', ' ')}${code ? ` (${code})` : ''}`,
      { planId: plan.id, planStep: step.n, action: step.action, target: step.params, outcome: state, code, approvedBy: plan.decided_name }, { severity: state === 'ok' ? 'info' : 'warning' });
  }
}

/** The plan leaves "running". */
function end(id, state, code, { keepRest = false } = {}) {
  const before = store.plan(id);
  if (!before || !store.move(id, 'running', state, { phase: null, back_to: null, stop_requested: 0, result_code: code, ended_at: Date.now() })) return;
  if (!keepRest) store.setSteps(id, 'waiting', 'skipped');
  live.emit(id, 'ended');
  const plan = store.plan(id);
  notices.log('assistant_plan_ended', `AI assistant: plan ended (${state}${code && code !== state ? `, ${code}` : ''})`, { planId: id, outcome: state, code, approvedBy: plan.decided_name });
  if (state === 'needs_attention') notices.notice('assistant_plan_attention', plan);
  else if (state === 'done') { if (code !== 'undone' && Date.now() - plan.started_at > QUIET_MS) notices.notice('assistant_plan_done', plan); } else if (code !== 'undone') notices.notice('assistant_plan_failed', plan);
}

/** One step. → 'ok' | 'failed' | 'attention' | 'changed' | 'gone' (the plan is not ours any more) | 'stop' („Anhalten“ before it wrote) | why it must not go on */
async function runStep(plan, step) {
  const action = actions.get(step.action);
  const env = envOf(plan, step, plan.decided_name);
  const as = (fn) => actor.run({ approvedBy: plan.decided_name, planId: plan.id, planStep: step.n }, fn);
  store.setStep(plan.id, step.n, { state: 'running', startedAt: Date.now(), approvedBy: plan.decided_name });
  live.emit(plan.id, 'step', step.n);
  const fail = (e) => { settle(plan, step, 'failed', { result: errText(e), code: e.code }); return e.code === 'changed' ? 'changed' : 'failed'; };

  // somebody was there before, also when they did just what the plan wanted; a place that is gone says so in prepare()
  const place = read(action, step.params);
  if (place && !store.same(place, step.stand)) return fail(new PlanError('changed'));
  try { await action.prepare(step.params, env); } catch (e) { return alive(plan.id, 'apply') ? fail(noted(e, step)) : 'gone'; }
  const now = alive(plan.id, 'apply');
  if (!now) return 'gone';
  const why = gate(now, step);
  if (why) { store.setStep(plan.id, step.n, { state: 'waiting', startedAt: null }); return why; }
  // from here to the service nothing waits
  if (!store.same(read(action, step.params), step.stand)) return fail(new PlanError('changed'));

  let applied = null;
  let error = null;
  const was = markOf(action, step.params);
  store.setStep(plan.id, step.n, { countedAt: Date.now(), was });
  let made = null;
  // for an action that waits before it writes: everything once more, in one go with the write. Halted: nothing was written
  env.still = () => {
    const p = alive(plan.id, 'apply');
    const stopped = !p ? 'gone' : (p.stop_requested ? 'stop' : gate(p, step, { counted: true }));
    if (stopped) throw Object.assign(new PlanError('interrupted'), { halted: stopped });
    if (!store.same(read(action, step.params), step.stand)) throw new PlanError('changed');
  };
  env.note = (x) => { made = x; store.setStep(plan.id, step.n, { applied: x }); };
  try { applied = (await as(() => action.apply(step.params, env))) || {}; } catch (e) { error = noted(e, step); applied = (e && e.planApplied) || made; if (applied) store.setStep(plan.id, step.n, { applied }); }
  if (!alive(plan.id, 'apply')) return 'gone';
  if (error && error.halted && !applied) { store.setStep(plan.id, step.n, { state: 'waiting', startedAt: null, countedAt: null, was: null }); return error.halted; }
  const left = markOf(action, step.params);
  if (!error) {
    store.setStep(plan.id, step.n, { applied, left: action.undo ? left : null });
    const now2 = read(action, step.params);
    if (!now2 || !action.reached(step.params, now2, { applied, since: 0, was: step.stand })) error = new PlanError('no_effect');
  }
  let result = null;
  if (!error) { try { result = await action.verify(step.params, applied, env); } catch (e) { error = noted(e, step); } }
  if (!alive(plan.id, 'apply')) return 'gone';
  if (!error) { settle(plan, step, 'ok', { result }); return 'ok'; }
  return takeBack(plan, step, { action, error, as, env, applied, was, left });
}

/** A step did not work: what holds now, and back to what held before. */
async function takeBack(plan, step, { action, error, as, env, applied, was, left }) {
  const now = markOf(action, step.params);
  const place = read(action, step.params);
  const since = store.steps(plan.id).find((s) => s.n === step.n).counted_at;
  store.setStep(plan.id, step.n, { left: null });
  // it notes what it makes: without a note this step has made nothing, whatever is there now
  if (action.notes && !applied) { settle(plan, step, 'failed', { result: errText(error), code: error.code }); return error.code === 'changed' ? 'changed' : 'failed'; }
  if (!action.undo || (now && store.same(now, was))) { settle(plan, step, 'failed', { result: errText(error), code: error.code }); return 'failed'; }
  // still what this step made of it? Somebody else's change is never undone
  if (now && place && store.same(now, left) && action.reached(step.params, place, { applied, since, was: step.stand })) {
    try { await as(() => action.undo(step.params, step.stand, applied || {}, env)); } catch (e) { noted(e, step); }
    if (!alive(plan.id, 'apply')) return 'gone';
    if (store.same(markOf(action, step.params), was)) { settle(plan, step, 'rolled_back', { result: errText(error), code: error.code }); return 'failed'; }
  }
  settle(plan, step, 'attention', { result: errText(error), code: error.code });
  return 'attention';
}

function noted(e, step) {
  const p = planError(e);
  if (p.code === 'service') logger.warn({ action: step.action, err: e && e.message }, 'assistant plan: the service refused');
  return p;
}

/**
 * After the emergency stop: what plans have set for the night is called off. It asks only whether the change still is
 * the one of a plan, not what the gateway is called or reports. → how many; what stays is in zigbeeDiag.assistantPlanned()
 */
function callOff(name) {
  const zigbee = require('../../zigbeeDiag');
  let n = 0;
  for (const x of zigbee.assistantPlanned()) {
    try { if (!zigbee.callOffAssistant(x.gateway, x.plan, { user: name })) continue; } catch (e) { logger.error({ err: e.message, planId: x.plan }, 'assistant plan: a change for the night was not called off'); continue; }
    n += 1;
    const step = store.doneSteps('zigbee_channel').find((s) => s.plan_id === x.plan && s.params.gateway === x.gateway);
    if (!step) continue;
    store.setStep(x.plan, step.n, { left: null });
    store.count(step.action, 'undone', store.plan(x.plan).trigger);
    settle(store.plan(x.plan), step, 'undone', { result: text.make('assistant.plan.ok.undone') });
  }
  return n;
}

async function run(id) {
  await runApproved(id);
  const stop = settings.stopped();
  if (stop) callOff(stop.by || '–');
}

/** Everything approved, in order. Never rejects. */
async function runApproved(id) {
  try {
    for (;;) {
      const plan = alive(id, 'apply');
      if (!plan) return;
      const step = store.steps(id).find((s) => s.state === 'waiting');
      if (!step || step.n > plan.approved_upto) return end(id, 'done', step ? 'partly' : 'done', { keepRest: true });
      if (plan.stop_requested) return end(id, 'done', 'partly', { keepRest: true });
      const why = gate(plan, step);
      if (why) return end(id, 'canceled', why);
      const r = await runStep(plan, step);
      if (r === 'gone') return;
      if (r === 'stop') return end(id, 'done', 'partly', { keepRest: true });
      if (r === 'attention') return end(id, 'needs_attention', 'attention');
      if (r === 'failed' || r === 'changed') return end(id, 'failed', r);
      if (r !== 'ok') return end(id, 'canceled', r);
    }
  } catch (e) {
    // our own fault, not a service's: nobody knows what holds
    logger.error({ err: e && e.message, stack: e && e.stack, planId: id }, 'assistant plan: run broke');
    try { store.setSteps(id, 'running', 'attention'); end(id, 'needs_attention', 'attention'); } catch { /* the start of the server settles it */ }
  }
}

// ─── Taking back ────────────────────────────────

const canUndo = (s) => s.state === 'ok' && s.left != null && !!(actions.get(s.action) || {}).undo;

/** The first step whose place somebody changed since, null when all are as the plan left them. */
function changedSince(steps) {
  for (const s of steps.filter(canUndo).reverse()) if (!store.same(markOf(actions.get(s.action), s.params), s.left)) return s;
  return null;
}

/** One finished step back. → 'undone' | 'attention' | 'gone' */
async function undoStep(plan, step, who, phaseAlive) {
  const action = actions.get(step.action);
  const env = envOf(plan, step, who);
  let error = null;
  if (!store.same(markOf(action, step.params), step.left)) error = new PlanError('changed');
  else {
    try { await actor.run({ approvedBy: who, planId: plan.id, planStep: step.n }, () => action.undo(step.params, step.stand, step.applied || {}, env)); } catch (e) { error = noted(e, step); }
    if (!phaseAlive()) return 'gone';
    // only what holds counts, whatever the service said
    if (store.same(markOf(action, step.params), step.was)) error = null; else error = error || new PlanError('no_effect');
  }
  if (error) { settle(plan, step, 'attention', { result: errText(error), code: error.code }); return 'attention'; }
  store.setStep(plan.id, step.n, { left: null });
  store.count(step.action, 'undone', plan.trigger);
  settle(plan, step, 'undone', { result: text.make('assistant.plan.ok.undone') });
  notices.log('assistant_plan_undone', `AI assistant, asked for by ${who}: step ${step.n} (${step.action}) taken back`, { planId: plan.id, planStep: step.n, action: step.action, target: step.params, approvedBy: who });
  return 'undone';
}

async function undo(id) {
  try {
    for (;;) {
      const plan = alive(id, 'undo');
      if (!plan) return;
      const step = store.steps(id).filter(canUndo).pop();
      if (!step) return end(id, plan.back_to || 'done', 'undone');
      if (!policy.admin(plan.undo_by)) return end(id, plan.back_to || 'done', 'approver');
      store.setStep(id, step.n, { state: 'running' });
      live.emit(id, 'step', step.n);
      const r = await undoStep(plan, step, plan.undo_name, () => alive(id, 'undo'));
      if (r === 'gone') return;
      if (r === 'attention') return end(id, 'needs_attention', 'attention');
    }
  } catch (e) {
    logger.error({ err: e && e.message, planId: id }, 'assistant plan: taking back broke');
    try { store.setSteps(id, 'running', 'attention'); end(id, 'needs_attention', 'attention'); } catch { /* the start of the server settles it */ }
  }
}

// ─── After a restart ────────────────────────────

/** The server ended in the middle: look what holds, write it down, stop. */
function settleInterrupted(plan) {
  let unsure = false;
  for (const step of store.steps(plan.id).filter((s) => s.state === 'running')) {
    const action = actions.get(step.action);
    const now = action ? read(action, step.params) : null;
    const mark = action && now ? markOf(action, step.params) : null;
    const back = () => store.setStep(plan.id, step.n, { state: 'waiting', startedAt: null });
    const unclear = () => { unsure = true; settle(plan, step, 'attention', { result: errText(new PlanError('interrupted')), code: 'interrupted' }); };
    if (plan.phase === 'undo') {
      if (mark && store.same(mark, step.was)) { store.setStep(plan.id, step.n, { left: null }); settle(plan, step, 'undone', { result: text.make('assistant.plan.ok.undone') }); } else if (mark && store.same(mark, step.left)) store.setStep(plan.id, step.n, { state: 'ok' });
      else unclear();
      continue;
    }
    if (!step.counted_at) { back(); continue; } // it had not begun
    const before = !!now && (step.was ? store.same(mark, step.was) : store.same(now, step.stand));
    // a step that changes a place and finds it as before has done nothing, whatever reached() makes of it; the others
    // (a test, a backup, a certificate) leave their place as it is and only reached() knows
    if (action && action.undo && before) back();
    else if (now && action.reached(step.params, now, { applied: step.applied, since: step.counted_at, was: step.stand })) {
      store.setStep(plan.id, step.n, { left: action.undo ? mark : null });
      settle(plan, step, 'ok', { result: { ...text.make('assistant.plan.ok.after_restart'), open: true } });
    } else if (before) back();
    else unclear();
  }
  end(plan.id, unsure ? 'needs_attention' : 'interrupted', unsure ? 'attention' : 'interrupted', { keepRest: !unsure });
}

module.exports = { run, undo, callOff, canUndo, changedSince, settleInterrupted, settle, usedToday, envOf, errText, QUIET_MS };
