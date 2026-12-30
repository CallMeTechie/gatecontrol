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
/** Why, in a sentence: of GateControl, or of the package of the plugin whose step it is. */
const errText = (e) => e.text || text.make(`assistant.plan.err.${e.code}`, e.params);

function read(action, params) { try { return JSON.parse(JSON.stringify(action.read(params))); } catch (e) { if (!(e instanceof PlanError)) logger.warn({ err: e.message, action: action.id }, 'assistant plan: place not read'); return null; } }

/** What the step changes, without the names around it: the measure for taking back. */
const markOf = (action, params, applied) => (action.mark ? read({ id: action.id, read: (p) => action.mark(p, applied) }, params) : read(action, params));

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
  else if (['failed', 'rolled_back', 'attention'].includes(state) && code !== 'halted') store.count(step.action, 'failed', plan.trigger);
  if (['ok', 'failed', 'rolled_back', 'attention'].includes(state)) {
    notices.log('assistant_plan_step', `AI assistant, approved by ${plan.decided_name}: step ${step.n} (${step.action}) ${state === 'ok' ? (result && result.open ? 'done, not confirmed yet' : 'done and checked') : state.replace('_', ' ')}${code ? ` (${code})` : ''}`,
      { planId: plan.id, planStep: step.n, action: step.action, target: notices.target(step.params), outcome: state, code, approvedBy: plan.decided_name }, { severity: state === 'ok' ? 'info' : 'warning' });
  }
}

/** The plan leaves "running". */
function end(id, state, code, { keepRest = false } = {}) {
  const before = store.plan(id);
  if (!before || !store.move(id, 'running', state, { phase: null, back_to: null, stop_requested: 0, result_code: code, ended_at: Date.now() })) return;
  if (!keepRest) store.setSteps(id, 'waiting', 'skipped');
  told(id, state, code);
}
function told(id, state, code, { asked = false } = {}) {
  live.emit(id, 'ended');
  const plan = store.plan(id);
  notices.log('assistant_plan_ended', `AI assistant: plan ended (${state}${code && code !== state ? `, ${code}` : ''})`, { planId: id, outcome: state, code, approvedBy: plan.decided_name });
  // who ended it knows
  if (code === 'halted' || code === 'halted_back' || asked) return;
  if (state === 'needs_attention') notices.notice('assistant_plan_attention', plan);
  else if (state === 'done') { if (code !== 'undone' && Date.now() - plan.started_at > QUIET_MS) notices.notice('assistant_plan_done', plan); } else if (code !== 'undone') notices.notice('assistant_plan_failed', plan);
}

const closing = () => require('./closing');

/** One step. → 'ok' | 'failed' | 'attention' | 'changed' | 'gone' (the plan is not ours any more) | 'stop' („Anhalten“ before it wrote) | 'parked' (waits for the person) | why it must not go on */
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
  // from here on it is the person's turn, at another computer
  if (action.waits) { park(plan, step); return 'parked'; }
  let made = null;
  // for an action that waits before it writes: everything once more, in one go with the write. Halted: nothing was written
  // may(): only whether it still may, for one that has written already and goes on
  env.may = () => {
    const p = alive(plan.id, 'apply');
    const stopped = !p ? 'gone' : (p.stop_requested ? 'stop' : gate(p, step, { counted: true }));
    if (stopped) throw Object.assign(new PlanError('halted'), { halted: stopped });
  };
  env.still = () => {
    env.may();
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
  // the action itself cannot say what holds: a person has to look, nothing more is touched
  if (error.unsure) { store.setStep(plan.id, step.n, { left: null }); settle(plan, step, 'attention', { result: errText(error), code: error.code }); closing().watch(plan.id, step.n, { undo: false }); return 'attention'; }
  const now = markOf(action, step.params);
  const place = read(action, step.params);
  const since = store.steps(plan.id).find((s) => s.n === step.n).counted_at;
  store.setStep(plan.id, step.n, { left: null });
  // stopped by a person, not failed: how the plan ends says why
  const over = error.halted || 'failed';
  if (error.halted && now && store.same(now, was)) { store.setStep(plan.id, step.n, { state: 'waiting', startedAt: null, countedAt: null, was: null, applied: null }); return over; }
  // it notes what it makes: without a note this step has made nothing, whatever is there now
  if (action.notes && !applied) { settle(plan, step, 'failed', { result: errText(error), code: error.code }); return error.code === 'changed' ? 'changed' : 'failed'; }
  if (!action.undo || (now && store.same(now, was))) { settle(plan, step, 'failed', { result: errText(error), code: error.code }); return 'failed'; }
  // still what this step made of it? Somebody else's change is never undone
  if (now && place && store.same(now, left) && action.reached(step.params, place, { applied, since, was: step.stand })) {
    let kept = null;
    try { await as(() => action.undo(step.params, step.stand, applied || {}, env)); } catch (e) { kept = noted(e, step); }
    if (!alive(plan.id, 'apply')) return 'gone';
    if (!(kept && kept.unsure) && store.same(markOf(action, step.params), was)) { settle(plan, step, 'rolled_back', { result: error.halted ? text.make('assistant.plan.ok.halted_back') : errText(error), code: error.code }); return over; }
    // why it could not be taken back says more than why it was to be
    if (kept && (kept.unsure || kept.code === 'publish_others')) { settle(plan, step, 'attention', { result: errText(kept), code: kept.code }); if (kept.unsure) closing().watch(plan.id, step.n, { undo: false }); return 'attention'; }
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

/** Stopped by a person between two steps. With nothing done there is nothing „erledigt und geprüft“: the plan is over, it can be laid out again. */
const tookBack = (id) => store.steps(id).some((s) => s.state === 'rolled_back');
const someDone = (id) => store.steps(id).some((s) => s.state === 'ok');
function halted(id) {
  if (tookBack(id)) return end(id, 'canceled', 'halted_back');
  return someDone(id) ? end(id, 'done', 'partly', { keepRest: true }) : end(id, 'canceled', 'halted');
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
      if (plan.stop_requested) return halted(id);
      const why = gate(plan, step);
      if (why) return end(id, 'canceled', why);
      const r = await runStep(plan, step);
      if (r === 'gone' || r === 'parked') return;
      if (r === 'stop') return halted(id);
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

// ─── Waiting for the person's step ──────────────
// (docs/feature-ki-assistent-einrichten.md „waiting_human“) The plan leaves „running“, so others can run. It goes on
// only when look() has seen that the computer signed in, and every other way out closes the access first.

const WAIT_MS = 24 * 3600000;
const LOOK_MS = 3000;
const looking = new Set();
let looker = null;

const humanStep = (id) => store.steps(id).find((s) => s.state === 'human') || null;

function park(plan, step) {
  const now = Date.now();
  store.setStep(plan.id, step.n, { state: 'human' });
  if (!store.move(plan.id, 'running', 'waiting_human', { wait_since: now, wait_until: now + WAIT_MS, wait_told: null })) return;
  live.emit(plan.id, 'human', step.n);
  notices.log('assistant_plan_step', `AI assistant, approved by ${plan.decided_name}: step ${step.n} (${step.action}) waits for a person at the computer`, { planId: plan.id, planStep: step.n, action: step.action, outcome: 'waiting_human', approvedBy: plan.decided_name });
  watchWaiting();
}

/** A waiting plan ends without having got there. → false when it does not wait any more */
function leave(id, state, code) {
  const step = humanStep(id);
  if (!store.move(id, 'waiting_human', state, { phase: null, back_to: null, wait_until: null, result_code: code, ended_at: Date.now() })) return false;
  store.setSteps(id, 'waiting', 'skipped');
  notices.withdraw(id);
  if (step) shutStep(id, step, state, code); else told(id, state, code);
  return true;
}

/** Closes what the step may have let in, then says how it stands. Never rejects; after a restart it is done once more (start). */
async function shutStep(id, step, state, code) {
  const action = actions.get(step.action);
  let made = false;
  let error = false;
  try { const r = action.shut(step.params, step.applied, 'canceled'); made = r.made; await r.closed; } catch (e) { error = true; logger.error({ err: e && e.message, planId: id }, 'assistant plan: access not closed'); }
  const plan = store.plan(id);
  if (!plan) return;
  let open = true;
  try { open = !store.same(markOf(action, step.params, step.applied), step.was || { access: null }); } catch { open = true; }
  if (open || error) {
    store.set(id, { result_code: 'attention' });
    if (plan.state === state) store.move(id, state, 'needs_attention', {});
    settle(plan, step, 'attention', { result: errText(new PlanError('remote_open')), code: 'remote_open' });
    told(id, 'needs_attention', 'attention');
    return;
  }
  if (made) settle(plan, step, 'rolled_back', { result: text.make('assistant.plan.ok.remote_closed'), code: 'remote_closed' });
  else settle(plan, step, 'skipped', { code: ['partly', 'halted'].includes(code) ? null : code });
  told(id, state, code, { asked: code === 'partly' });
}

/** Why a waiting plan must not go on waiting, null when it may. */
function overdue(plan, step, now = Date.now()) {
  const why = gate(plan, step, { counted: true });
  return why || (now >= plan.wait_until ? 'wait_over' : null);
}

/** One look at one waiting plan. */
async function lookAt(plan) {
  const step = humanStep(plan.id);
  if (!step) { leave(plan.id, 'needs_attention', 'attention'); return; }
  const why = overdue(plan, step);
  if (why) { leave(plan.id, 'canceled', why); return; }
  if (!step.applied || !step.applied.ticket) return;
  const action = actions.get(step.action);
  const r = await action.look(step.params, step.applied);
  // another code was asked for, or the plan ended meanwhile
  const p = store.plan(plan.id);
  const s = p && p.state === 'waiting_human' ? humanStep(plan.id) : null;
  if (!s || !s.applied || s.applied.ticket !== step.applied.ticket) return;
  if (!store.same(r.applied, s.applied)) { store.setStep(p.id, s.n, { applied: r.applied }); live.emit(p.id, 'step', s.n); }
  if (r.registered) await resume(p.id);
}

/** The computer has signed in: check it, then the rest of the plan. */
async function resume(id) {
  const now = Date.now();
  try { if (!store.move(id, 'waiting_human', 'running', { phase: 'apply', wait_until: null })) return; } catch (e) { if (!/UNIQUE/.test(e.message)) throw e; return; } // another plan runs: the next look tries again
  const plan = store.plan(id);
  const step = humanStep(id);
  store.setStep(id, step.n, { state: 'running' });
  notices.withdraw(id);
  live.emit(id, 'resume', step.n);
  const action = actions.get(step.action);
  const env = envOf(plan, step, plan.decided_name);
  const as = (fn) => actor.run({ approvedBy: plan.decided_name, planId: id, planStep: step.n }, fn);
  let result = null;
  let error = null;
  const why = overdue({ ...plan, wait_until: now + 1000 }, step);
  if (why) error = new PlanError('remote_closed');
  else { try { result = await as(() => action.verify(step.params, step.applied, env)); } catch (e) { error = noted(e, step); } }
  if (!alive(id, 'apply')) { const r = action.shut(step.params, step.applied, 'canceled'); r.closed.catch(() => {}); return; }
  if (!error) {
    store.setStep(id, step.n, { left: markOf(action, step.params, step.applied) });
    settle(plan, step, 'ok', { result });
    await run(id);
    return;
  }
  try { await as(() => action.undo(step.params, step.stand, step.applied, env)); } catch (e) { noted(e, step); }
  if (!alive(id, 'apply')) return;
  const shut = store.same(markOf(action, step.params, step.applied), step.was);
  settle(plan, step, shut ? 'rolled_back' : 'attention', { result: errText(error), code: error.code });
  if (shut) end(id, why ? 'canceled' : 'failed', why || 'failed'); else end(id, 'needs_attention', 'attention');
}

/** Looks after every waiting plan as long as there is one. */
function watchWaiting() {
  if (looker) return;
  looker = setInterval(require('../../../utils/loopStall').task('assistant.plans.wait', () => {
    let list = [];
    try { list = store.inState('waiting_human'); } catch { list = []; }
    if (!list.length) { clearInterval(looker); looker = null; return; }
    for (const p of list) lookSoon(p);
  }), times.lookMs);
  looker.unref();
}
function lookSoon(p) {
  if (looking.has(p.id)) return;
  looking.add(p.id);
  lookAt(p).catch((e) => logger.error({ err: e && e.message, planId: p.id }, 'assistant plan: look at a waiting plan failed')).finally(() => looking.delete(p.id));
}
const times = { lookMs: LOOK_MS };
function haltWaiting() { clearInterval(looker); looker = null; }

/** Server start: waiting goes on; what ended while its access was being closed is closed now. */
function startWaiting() {
  for (const p of store.leftHuman()) shutStep(p.id, humanStep(p.id), p.state, p.result_code);
  if (store.inState('waiting_human').length) watchWaiting();
}

// ─── Taking back ────────────────────────────────

const canUndo = (s) => s.state === 'ok' && s.left != null && !!(actions.get(s.action) || {}).undo;

/** The first step whose place somebody changed since, null when all are as the plan left them. */
function changedSince(steps) {
  for (const s of steps.filter(canUndo).reverse()) if (!store.same(markOf(actions.get(s.action), s.params, s.applied), s.left)) return s;
  return null;
}

/** One finished step back. → 'undone' | 'attention' | 'gone' */
async function undoStep(plan, step, who, phaseAlive) {
  const action = actions.get(step.action);
  const env = envOf(plan, step, who);
  let error = null;
  if (!store.same(markOf(action, step.params, step.applied), step.left)) error = new PlanError('changed');
  else {
    try { await actor.run({ approvedBy: who, planId: plan.id, planStep: step.n }, () => action.undo(step.params, step.stand, step.applied || {}, env)); } catch (e) { error = noted(e, step); }
    if (!phaseAlive()) return 'gone';
    // only what holds counts, whatever the service said
    if (!(error && error.unsure) && store.same(markOf(action, step.params, step.applied), step.was)) error = null; else error = error || new PlanError('no_effect');
  }
  if (error) { settle(plan, step, 'attention', { result: errText(error), code: error.code }); if (error.unsure) closing().watch(plan.id, step.n, { undo: true }); return 'attention'; }
  store.setStep(plan.id, step.n, { left: null });
  store.count(step.action, 'undone', plan.trigger);
  settle(plan, step, 'undone', { result: action.undone ? action.undone(step.params) : text.make('assistant.plan.ok.undone') });
  notices.log('assistant_plan_undone', `AI assistant, asked for by ${who}: step ${step.n} (${step.action}) taken back`, { planId: plan.id, planStep: step.n, action: step.action, target: notices.target(step.params), approvedBy: who });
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
    const mark = action && now ? markOf(action, step.params, step.applied) : null;
    const back = () => store.setStep(plan.id, step.n, { state: 'waiting', startedAt: null });
    const unclear = () => { unsure = true; settle(plan, step, 'attention', { result: errText(new PlanError('interrupted')), code: 'interrupted' }); };
    if (plan.phase === 'undo') {
      if (mark && store.same(mark, step.was)) { store.setStep(plan.id, step.n, { left: null }); settle(plan, step, 'undone', { result: text.make('assistant.plan.ok.undone') }); } else if (mark && store.same(mark, step.left)) store.setStep(plan.id, step.n, { state: 'ok' });
      else unclear();
      continue;
    }
    if (!step.counted_at) { back(); continue; } // it had not begun
    // it had begun to wait, or was being checked after: it waits on and is looked at again
    if (action && action.waits && plan.phase === 'apply') {
      store.setStep(plan.id, step.n, { state: 'human' });
      const at = Date.now();
      if (store.move(plan.id, 'running', 'waiting_human', { wait_since: plan.wait_since || at, wait_until: (plan.wait_since || at) + WAIT_MS })) live.emit(plan.id, 'human', step.n);
      return;
    }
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

/** A finished step turned out not to hold and was closed by its action: it is a person's now. */
function broken(id, step, err) {
  const plan = store.plan(id);
  store.move(id, plan.state, 'needs_attention', { result_code: 'attention' });
  store.setStep(id, step.n, { left: null });
  settle(plan, step, 'attention', { result: errText(err), code: err.code });
  told(id, 'needs_attention', 'attention');
  if (err.unsure) closing().watch(id, step.n, { undo: false });
}

/** „Hier beenden“. → false when the plan does not wait any more */
const finish = (id) => (someDone(id) ? leave(id, 'done', 'partly') : leave(id, 'canceled', 'halted'));

module.exports = { finish, broken, WAIT_MS, times, humanStep, leave, lookAt, startWaiting, haltWaiting, run, undo, callOff, canUndo, changedSince, settleInterrupted, settle, usedToday, envOf, errText, QUIET_MS };
