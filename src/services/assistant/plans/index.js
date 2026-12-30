'use strict';

// Plans of the KI-Assistent, step 2 (docs/feature-ki-assistent-plaene.md — the
// contract with the page). This file is the way of the people: read, approve,
// reject, stop, take back, propose again, the emergency stop. The model has none
// of it (propose.js), the running itself is in runner.js.
//
// Who approves in another login than the one the plan was asked for in confirms
// again (services/reauth.js); an unknown login counts as another one. An action
// with confirm: 'always' (something new is set up) asks in every login.

const logger = require('../../../utils/logger');
const reauth = require('../../reauth');
const i18n = require('../../notify/text');
const { getDb } = require('../../../db/connection');
const actions = require('./actions');
const { planError } = require('./actions/common');
const { PlanError, PlanApiError } = require('./errors');
const live = require('./live');
const notices = require('./notices');
const policy = require('./policy');
const propose = require('./propose');
const runner = require('./runner');
const settings = require('./settings');
const store = require('./store');
const text = require('./text');

const VERSION = 1;
const WAIT_MS = 2 * 60000; // „Ein Plan wartet“ after that
const TICK_MS = 15000;
const HUMAN_WAIT_MS = 4 * 3600000; // „wartet auf deinen Schritt am Server“ after that, once
const RECHECK_MS = 10000;
const CONTINUES = new Set(['done', 'interrupted']);

const watch = () => require('../watch');
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

// ─── Views ──────────────────────────────────────

/** Is this login the one the plan was asked for in? */
const sameLogin = (p, who) => { const h = store.sessionHash(who && who.sid); return !!h && !!p.request_session && h === p.request_session; };

/** Does approving need „Bist du es?“ in this login? Also for the rest of a plan. */
const asks = (p, steps, who) => !sameLogin(p, who) || steps.some((s) => (actions.get(s.action) || {}).confirm === 'always');
/** Was the plan approved in this login? Who else asks for the command confirms first. */
const approvedHere = (p, who) => { const h = store.sessionHash(who && who.sid); return !!h && !!p.approve_session && h === p.approve_session; };
const waitsFor = (steps) => steps.find((s) => s.state === 'human') || null;
/** Does it still go on by itself, or wait? Then it is neither taken back nor laid out again. */
const going = (p) => p.state === 'running' || p.state === 'waiting_human';
/** The person's part of a step: how far it is, never the command. */
function humanView(s, lang) {
  const a = actions.get(s.action);
  if (s.state !== 'human' || !a || !a.live) return null;
  const v = a.live(s.params, s.applied);
  const at = (key) => (i18n.has(lang, key) ? i18n.t(lang, key) : null);
  // ask: what the person is asked to do: 'server' (paste a command) | the kind of phone
  return { ask: v.ask || 'server', phase: v.phase, expiresAt: v.expiresAt, live: v.steps.map((x) => ({ key: x.key, state: x.state, text: text.render(x.text, lang).text })),
    hint: v.hint ? { code: v.hint, title: at(`assistant.plan.hint.${v.hint}`), text: at(`assistant.plan.hint.${v.hint}_help`) } : null };
}
/** Done, not confirmed yet, and there is a way to look once more. */
const rechecks = (s) => s.state === 'ok' && s.left != null && !!s.result && !!s.result.open && !!(actions.get(s.action) || {}).recheck;
/** Is what a step belongs to still switched on? Checking again may ask for a certificate. */
const areaOn = (s) => policy.assistantOn() && settings.get().areas[s.area] === 'ask';
/** The address a confirmed step made, null without one. */
function linkOf(s) {
  const a = actions.get(s.action);
  if (!a || !a.link || s.state !== 'ok' || s.left == null || !s.result || s.result.open) return null;
  try { return a.link(s.params); } catch { return null; }
}

/** The address a step opens to the internet, null for any other step: „Bist du es?“ names it. */
function publishesOf(s) {
  const a = actions.get(s.action);
  if (!a || !a.publishes) return null;
  try { return a.publishes(s.params); } catch { return null; }
}

const heldNow = (s) => { const a = actions.get(s.action); return !!(a && a.held && a.held(s.params, s.applied)); };

const over = (p, now = Date.now()) => now >= p.expires_at;

/** The numbers upTo may have; empty when nothing can be approved. */
function approvable(p, steps, now = Date.now()) {
  if (over(p, now) || (p.state !== 'open' && !CONTINUES.has(p.state))) return [];
  const next = steps.find((s) => s.state === 'waiting');
  if (!next || steps.some((s) => s.n < next.n && s.state !== 'ok')) return [];
  return steps.filter((s) => s.n >= next.n).map((s) => s.n);
}
const renewable = (s) => ['waiting', 'skipped', 'failed', 'rolled_back', 'attention'].includes(s.state);

function resultView(p, steps, lang) {
  if (store.LIVE.includes(p.state)) return null;
  const code = p.result_code || p.state;
  const stuck = [...steps].reverse().find((s) => ['failed', 'rolled_back', 'attention'].includes(s.state));
  const opens = steps.filter((s) => s.state === 'ok' && s.result && s.result.open);
  const unconfirmed = opens.map((s) => s.n);
  const at = (key) => (i18n.has(lang, key) ? text.render({ k: key }, lang) : null);
  return { code, unconfirmed, title: (unconfirmed.length && at(`assistant.plan.result.${code}_open`)) || at(`assistant.plan.result.${code}`) || text.render({ k: 'assistant.plan.result.failed' }, lang), text: stuck ? text.render(stuck.result, lang) : null, help: stuck ? at(`assistant.plan.help.${stuck.code}`) : at(`assistant.plan.help.result_${code}`) || opens.map((s) => s.result.code && at(`assistant.plan.help.open_${s.result.code}`)).find(Boolean) || null };
}

/** Laid out by the server itself: no account asked for it. */
const own = (p) => p.trigger === 'watch' && p.requested_name == null;
/** Why the server laid it out, null for a plan somebody asked for in a conversation. */
function originView(p, lang) {
  if (!p.origin) return null;
  let t = null;
  try { t = JSON.parse(p.origin); } catch { return null; }
  return { observationId: p.observation_id, text: text.render(t, lang) };
}

/** who: { userId, sid } — the person who reads. */
function view(p, who, lang) {
  const steps = store.steps(p.id);
  const open = p.state === 'open';
  const conversation = p.conversation_id && p.requested_by === who.userId && getDb().prepare('SELECT 1 FROM assistant_conversations WHERE id = ? AND user_id = ?').get(p.conversation_id, who.userId);
  const approve = settings.stopped() ? [] : approvable(p, steps);
  const waits = p.state === 'waiting_human' ? waitsFor(steps) : null;
  const used = waits ? ['redeemed', 'vpn'].includes((humanView(waits, lang) || {}).phase) : false;
  return {
    id: p.id, state: p.state, phase: p.phase, trigger: p.trigger,
    requestedBy: own(p) ? { name: i18n.t(lang, 'assistant.watch.actor'), self: false, assistant: true } : { name: text.clean(p.requested_name), self: p.requested_by != null && p.requested_by === who.userId }, origin: originView(p, lang),
    risk: notices.highest(steps), digest: p.digest,
    // the row keeps whether text of others was read at all; the big hint is for a plan in which the model chose something
    tainted: !!p.tainted && steps.some((s) => s.texts.warnings.some((x) => x.code === 'target_not_named' || x.code === 'assistant_value')), createdAt: iso(p.created_at), expiresAt: iso(p.expires_at), startedAt: iso(p.started_at), endedAt: iso(p.ended_at),
    decision: p.decision ? { kind: p.decision, by: text.clean(p.decided_name), at: iso(p.decided_at), via: p.decided_via } : null,
    approvedUpTo: p.approved_upto, stopRequested: !!p.stop_requested, needsConfirm: asks(p, steps, who), confirm: { approve: asks(p, steps, who), undo: !sameLogin(p, who), human: !approvedHere(p, who) }, waitUntil: iso(p.wait_until),
    can: { approve, reject: open, stop: p.state === 'running' && p.phase === 'apply' && !p.stop_requested, undo: !open && !going(p) && steps.some(runner.canUndo), human: !!waits && !used && !settings.stopped() && p.decided_by === who.userId, finish: !!waits,
      renew: !open && !going(p) && p.renewed_as == null && !approvable(p, steps).length && steps.some(renewable),
      recheck: !going(p) && !settings.stopped() && steps.some((s) => rechecks(s) && areaOn(s)) },
    result: resultView(p, steps, lang), replacedBy: p.replaced_by || null, renewedFrom: p.renewed_from || null, renewedAs: p.renewed_as || null, conversationId: conversation ? p.conversation_id : null, lastSeq: store.lastSeq(p.id),
    steps: steps.map((s) => ({
      n: s.n, action: s.action, area: s.area, risk: s.risk, reversible: s.reversible, title: text.render(s.texts.title, lang), before: text.render(s.texts.before, lang), after: text.render(s.texts.after, lang), note: text.render(s.texts.note, lang),
      warnings: s.texts.warnings.map((w) => ({ code: w.code, ...text.render(w, lang) })), state: s.state, result: text.render(s.result, lang), confirmed: s.state === 'ok' ? !(s.result && s.result.open) : null, open: s.state === 'ok' && s.result && s.result.open ? s.result.code || null : null, link: linkOf(s), publishes: publishesOf(s), du: !!(actions.get(s.action) || {}).waits, page: s.state === 'ok' && (actions.get(s.action) || {}).plugin ? `/plugins/${actions.get(s.action).plugin}` : null, human: s.state === 'human' ? { ...humanView(s, lang), yours: p.decided_by === who.userId } : null, approvedBy: s.approved_name ? text.clean(s.approved_name) : null, startedAt: iso(s.started_at), endedAt: iso(s.ended_at),
    })),
  };
}

function need(id) { const p = store.plan(id); if (!p) throw new PlanApiError('not_found'); return p; }
function get(id, who, lang) { tidy(); return view(need(id), who, lang); }
function list({ state = 'open', limit = 50 }, who, lang) {
  tidy();
  if (!Object.hasOwn(store.GROUP, state)) throw new PlanApiError('invalid', { field: 'state' });
  return { plans: store.list(state, limit).map((p) => view(p, who, lang)), counts: store.counts() };
}

/** For GET /api/v1/assistant and every page. */
function summary() {
  const on = policy.assistantOn() && Object.values(settings.get().areas).includes('ask');
  const run = store.running();
  return { version: VERSION, maxSteps: propose.MAX_STEPS, enabled: on, stopped: !!settings.stopped(), open: store.inState('open').filter((p) => !over(p)).length, runningId: run ? run.id : null };
}

// ─── Deciding ───────────────────────────────────

function closed(p) { return new PlanApiError('closed', { state: p.state, by: p.decided_name || null, at: iso(p.decided_at || p.ended_at) }); }

/** Everything an approval needs but the confirmation; throws PlanApiError. Synchronous. */
function checkApprove(id, { digest, upTo }, actor) {
  tidy();
  const p = need(id);
  if (p.state === 'expired') throw new PlanApiError('expired');
  if (p.state !== 'open' && !CONTINUES.has(p.state)) throw closed(p);
  const steps = store.steps(id);
  if (typeof digest !== 'string' || digest !== p.digest || store.digestOf(p, steps) !== p.digest) throw new PlanApiError('digest');
  if (over(p)) throw new PlanApiError('expired');
  const may = approvable(p, steps);
  if (!may.length) throw closed(p);
  if (!Number.isSafeInteger(upTo) || !may.includes(upTo)) throw new PlanApiError('invalid', { field: 'upTo' });
  if (settings.stopped()) throw new PlanApiError('stopped');
  const todo = steps.filter((s) => s.state === 'waiting' && s.n <= upTo);
  if (todo.some((s) => policy.decide({ action: actions.get(s.action), trigger: p.trigger, tainted: !!p.tainted, actor }) !== 'ask')) throw new PlanApiError('area_off');
  const left = Math.max(0, settings.get().perDay - runner.usedToday(p.trigger));
  if (todo.length > left) throw new PlanApiError('daily_limit', { left });
  const other = store.running();
  if (other) throw new PlanApiError('other_running', { planId: other.id });
  return { p, todo };
}

const CONFIRM = { failed: 'confirm_failed', expired: 'confirm_expired', locked: 'confirm_locked' };
/** begun: the id of a confirmation this login began; body: what the person confirmed with. */
async function confirmed(who, purpose, body, needed) {
  if (!needed) return;
  if (!body || typeof body !== 'object') throw new PlanApiError('confirm_required');
  const r = await reauth.finish(who.confirmId, who.userId, purpose, body, { sid: who.sid });
  if (r.method) return;
  // removed or lost between the two requests
  if (r.reason === 'held' || r.reason === 'no_method') throw unavailable(reauth.methodsFor(who.userId));
  const why = r.reason === 'waiting' || r.reason === 'unavailable' ? { reason: r.reason, message: text.make(`confirm.err.${r.reason}`) } : {};
  throw new PlanApiError(CONFIRM[r.code], why);
}
/** Nothing to confirm with (now): methods says why — held, waiting (from when on), none. */
function unavailable(methods) {
  const at = methods && methods.waiting ? { at: Date.parse(methods.waiting) } : null;
  return new PlanApiError('confirm_unavailable', methods ? { methods, ...(at ? { message: text.make(methods.held ? 'confirm.held' : 'confirm.waiting', { time: at }) } : {}) } : {});
}
const purposeOf = (what, id, digest) => `assistant-plan:${what}:${id}:${digest}`;

/** Begin a confirmation → { id (for the session only), methods, passkeyOptions? } */
async function beginConfirm(id, { digest, for: what, upTo }, who) {
  const p = need(id);
  if (!['approve', 'undo', 'human'].includes(what)) throw new PlanApiError('invalid', { field: 'for' });
  if (digest !== p.digest) throw new PlanApiError('digest');
  // what would refuse the approval anyway is said before anybody types a password
  if (what === 'approve' && upTo !== undefined) checkApprove(id, { digest, upTo }, person(who));
  return begin(who, purposeOf(what, id, p.digest));
}
async function begin(who, purpose) {
  const r = await reauth.begin(who.userId, purpose);
  // only a company sign-in without a password here, or the own last factor just removed: nothing they could type would fit
  if (!r || r.methods.none) throw unavailable(r && r.methods);
  return r;
}
const RESUME = 'assistant-plans:resume';
const beginResume = (who) => begin(who, RESUME);

function person(who) { const a = policy.admin(who.userId); if (!a) throw new PlanApiError('not_found'); return a; }

/**
 * „Ausführen“. who: { userId, sid, confirmId, ip, host }
 * The checks come twice: before the confirmation, so that it is not used up for nothing, and after it in one go with the change.
 */
async function approve(id, body, who) {
  checkApprove(id, body, person(who));
  await confirmed(who, purposeOf('approve', id, body.digest), body.confirmation, asks(need(id), store.steps(id), who));
  const actor = person(who);
  const { p, todo } = checkApprove(id, body, actor);
  const now = Date.now();
  let won = false;
  try {
    won = store.move(id, p.state, 'running', { phase: 'apply', back_to: null, decision: 'approved', decided_by: actor.id, decided_name: actor.name, decided_at: now, decided_via: 'portal', approved_upto: body.upTo, approve_host: who.host || null, approve_session: store.sessionHash(who.sid), stop_requested: 0, result_code: null, started_at: now, ended_at: null });
  } catch (e) { if (!/UNIQUE/.test(e.message)) throw e; throw new PlanApiError('other_running', { planId: (store.running() || {}).id || null }); }
  if (!won) throw closed(need(id));
  for (const s of todo) store.count(s.action, 'approved', p.trigger);
  notices.withdraw(id);
  notices.log('assistant_plan_approved', `Plan of the AI assistant approved by ${actor.username}: steps ${todo.map((s) => s.n).join(', ')}`,
    { planId: id, userId: actor.id, user: actor.username, steps: todo.map((s) => ({ n: s.n, action: s.action, target: notices.target(s.params) })), digest: p.digest }, { source: 'admin', ip: who.ip });
  live.emit(id, 'approved', body.upTo);
  // the page has its answer (202) before the first step
  setImmediate(() => { runner.run(id); });
}

/** via: 'portal' | 'notification'. Only an open plan: a running one is stopped, not rejected. */
function reject(id, who, via = 'portal') {
  tidy();
  const p = need(id);
  const actor = person(who);
  if (!store.move(id, 'open', 'rejected', { decision: 'rejected', decided_by: actor.id, decided_name: actor.name, decided_at: Date.now(), decided_via: via, ended_at: Date.now() })) throw p.state === 'expired' ? new PlanApiError('expired') : closed(p);
  store.setSteps(id, 'waiting', 'skipped');
  for (const s of store.steps(id)) store.count(s.action, 'rejected', p.trigger);
  notices.withdraw(id);
  notices.log('assistant_plan_rejected', `Plan of the AI assistant rejected by ${actor.username}${via === 'notification' ? ' (notification)' : ''}`, { planId: id, userId: actor.id, user: actor.username, via }, { source: 'admin', ip: who.ip });
  live.emit(id, 'ended');
}

function stop(id) {
  const p = need(id);
  if (p.state !== 'running' || p.phase !== 'apply') throw closed(p);
  if (!p.stop_requested) { store.set(id, { stop_requested: 1 }); live.emit(id, 'stop'); }
}

function checkUndo(id, digest) {
  const p = need(id);
  if (going(p)) throw new PlanApiError('other_running', { planId: id });
  if (digest !== p.digest) throw new PlanApiError('digest');
  const steps = store.steps(id);
  if (p.state === 'open' || !steps.some(runner.canUndo)) throw new PlanApiError('undo_none');
  // „Erneut prüfen“ is at it: refused before anything moves
  if (steps.filter(runner.canUndo).some(heldNow)) throw new PlanApiError('route_busy');
  const other = runner.changedSince(steps);
  if (other) {
    const a = actions.get(other.action);
    const domain = a && a.exposed ? a.exposed(other.params, other.applied) : null;
    const message = domain ? text.make('assistant.plan.api.undo_open', { domain }) : (a && a.byHand ? a.byHand(other.params, other.applied) : null);
    throw new PlanApiError('undo_changed', { n: other.n, ...(message ? { message } : {}) });
  }
  const run = store.running();
  if (run) throw new PlanApiError('other_running', { planId: run.id });
  return p;
}

/** „Rückgängig machen“: also while everything is stopped or switched off — it only brings back what held before. */
async function undo(id, body, who) {
  person(who);
  checkUndo(id, body.digest);
  await confirmed(who, purposeOf('undo', id, body.digest), body.confirmation, !sameLogin(need(id), who));
  const actor = person(who);
  const p = checkUndo(id, body.digest);
  if (!store.move(id, p.state, 'running', { phase: 'undo', back_to: p.state, undo_by: actor.id, undo_name: actor.name, approve_host: who.host || null, started_at: Date.now(), ended_at: null })) throw closed(need(id));
  live.emit(id, 'undo');
  setImmediate(() => { runner.undo(id); });
}

const HUMAN_MS = 5000;
const asking = new Map(); // plan id → { at, busy }: when a command was asked for last, and whether that one is still being made
/**
 * „Befehl anzeigen“, „Neuen Code erzeugen“: a new code for the step that waits. The command is only the answer to this
 * one request: it stands in no plan, no event, no entry and no notice. → { command: { wget, curl, expiresAt } }, for a phone { kind, qr, … }
 */
async function human(id, body, who) {
  person(who);
  const may = () => {
    const p = need(id);
    if (p.state !== 'waiting_human') throw closed(p);
    if (body.digest !== p.digest) throw new PlanApiError('digest');
    if (settings.stopped()) throw new PlanApiError('stopped');
    const step = waitsFor(store.steps(id));
    const action = step && actions.get(step.action);
    if (!action || !areaOn(step)) throw new PlanApiError('area_off');
    if (action.used(step.applied)) throw new PlanApiError('redeemed');
    if (!policy.admin(p.decided_by)) throw closed(p);
    // the computer will belong to who approved the plan, and so does the code
    if (p.decided_by !== who.userId) throw new PlanApiError('not_yours');
    // the plugin is another one since the approval: only as long as nothing has begun
    if (!(step.applied && step.applied.ticket) && !store.same(action.read(step.params), step.stand)) throw new PlanApiError('not_possible', { n: step.n, reason: 'changed', message: text.make('assistant.plan.err.changed') });
    return { p, step, action };
  };
  may();
  await confirmed(who, purposeOf('human', id, body.digest), body.confirmation, !approvedHere(need(id), who));
  const actor = person(who);
  const now = Date.now();
  const { step, action } = may();
  const last = asking.get(id);
  if (last && (last.busy || now - last.at < HUMAN_MS)) throw new PlanApiError('too_soon');
  for (const [k, x] of asking) if (!x.busy && now - x.at > HUMAN_MS) asking.delete(k);
  // one at a time, however long the plugin takes
  const mine = { at: now, busy: true };
  asking.set(id, mine);
  try { return await newCode(id, { step, action, actor, may, who }); } finally { mine.busy = false; }
}

/** Closed at once in the database; taking it out of the running VPN may fail, the action has logged it then. */
function close(action, step, applied) { const r = action.shut(step.params, applied, 'canceled'); if (r && r.closed) r.closed.catch(() => {}); }

async function newCode(id, { step, action, actor, may, who }) {
  // the code before dies first: there is never more than one for a step
  if (step.applied && step.applied.ticket) {
    close(action, step, step.applied);
    store.setStep(id, step.n, { applied: { ...step.applied, over: true } });
  }
  let r;
  try { r = await action.human(step.params, { person: { id: actor.id }, lang: who.lang, still: may }); } catch (e) {
    if (e instanceof PlanApiError) throw e;
    const err = planError(e);
    throw new PlanApiError('not_possible', { n: step.n, reason: err.code, message: runner.errText(err) });
  }
  // the code belongs to the step or to nobody
  const s = waitsFor(store.steps(id));
  if (need(id).state !== 'waiting_human' || !s || s.n !== step.n || (s.applied && s.applied.ticket && !s.applied.over)) { close(action, step, r.applied); throw closed(need(id)); }
  store.setStep(id, step.n, { applied: r.applied });
  live.emit(id, 'step', step.n);
  notices.log('assistant_plan_code', `AI assistant: code for step ${step.n} made by ${actor.username}`, { planId: id, planStep: step.n, action: step.action, userId: actor.id, user: actor.username }, { source: 'admin', ip: who.ip });
  return { command: r.command };
}

/** „Hier beenden“: what is done stays, the access of the waiting step closes. */
function finish(id, who) {
  person(who);
  const p = need(id);
  if (p.state !== 'waiting_human' || !runner.finish(id)) throw closed(need(id));
}

const checked = new Map(); // plan id → when it was looked at last
/** „Erneut prüfen“: only the check of what is done but not confirmed, asked for by a person. The plan's state stays. */
async function recheck(id, who) {
  person(who);
  const may = () => {
    const p = need(id);
    if (settings.stopped()) throw new PlanApiError('stopped');
    const list = store.steps(id).filter(rechecks);
    if (going(p) || !list.length || runner.changedSince(list)) throw closed(p);
    if (!list.every(areaOn)) throw new PlanApiError('area_off');
    return list;
  };
  const list = may();
  const now = Date.now();
  if (now - (checked.get(id) || 0) < RECHECK_MS) throw new PlanApiError('too_soon');
  for (const [k, at] of checked) if (now - at > RECHECK_MS) checked.delete(k);
  if (list.some(heldNow)) throw new PlanApiError('route_busy');
  checked.set(id, now);
  for (const s of list) {
    const action = actions.get(s.action);
    let result;
    try { result = await action.recheck(s.params, s.applied || {}, { hosts: [who.host].filter(Boolean), now: Date.now(), planId: id, n: s.n, label: '' }); } catch (e) {
      const err = planError(e);
      // the login in front of it did not hold any more: the action has closed the address, a person has to look
      if (err.code === 'publish_open' || err.unsure) { runner.broken(id, s, err); return; }
      result = { ...runner.errText(err), open: true, code: err.code };
    }
    // taken back, changed or stopped while it looked: then this says nothing any more
    if (!may().some((x) => x.n === s.n)) throw closed(need(id));
    store.setStep(id, s.n, { result });
    live.emit(id, 'step', s.n);
  }
}

/** „Als neuen Plan vorlegen“: the steps that are not done, with values read now. Without the model. → the new plan's id */
async function renew(id, who, { replace = false } = {}) {
  tidy();
  const old = need(id);
  const actor = person(who);
  const conversation = old.requested_by === actor.id ? old.conversation_id : null;
  const check = () => {
    const p = need(id);
    if (store.LIVE.includes(p.state) || p.renewed_as != null || approvable(p, store.steps(id)).length || !store.steps(id).some(renewable)) throw new PlanApiError('not_renewable');
    if (settings.stopped()) throw new PlanApiError('stopped');
    const beside = conversation ? store.inState('open').filter((x) => x.conversation_id === conversation) : [];
    if (beside.length && !replace) throw new PlanApiError('would_replace', { planId: beside[0].id });
    try { propose.checkRoom(actor.id, (x) => !beside.some((y) => y.id === x.id)); } catch (e) { throw new PlanApiError('not_possible', { n: null, reason: e.code, message: { k: `assistant.plan.err.${e.code}`, p: {} } }); }
  };
  check();
  // its preliminary check looks at a port in the home network
  if (store.steps(id).filter(renewable).some((s) => (actions.get(s.action) || {}).card) && !require('./actions/place').mayLook(actor.id)) throw new PlanApiError('too_soon');
  const steps = [];
  for (const s of store.steps(id).filter(renewable)) {
    const action = actions.get(s.action);
    if (policy.decide({ action, trigger: old.trigger, tainted: !!old.tainted, actor }) !== 'ask') throw new PlanApiError('area_off');
    try { steps.push(await propose.build(action, s.params, { hosts: [old.request_host, who.host].filter(Boolean), now: Date.now(), planId: null, n: 0, label: '' })); } catch (e) {
      const err = planError(e);
      throw new PlanApiError('not_possible', { n: s.n, reason: err.code, message: runner.errText(err) });
    }
  }
  check();
  const plan = propose.save({ actor, trigger: old.trigger, tainted: !!old.tainted, host: old.request_host || who.host, conversationId: conversation, runId: null, renewedFrom: id, observationId: old.observation_id, origin: old.origin ? JSON.parse(old.origin) : null,
    // the login of the first question stays the one that need not confirm: else this would be a way around it
    session: old.request_session }, steps);
  store.set(id, { renewed_as: plan.id });
  return plan.id;
}

// ─── Switches ───────────────────────────────────

/** Open plans end: test(plan, steps) says which. */
function cancelOpen(code, test = () => true) {
  let n = 0;
  for (const p of store.inState('open')) {
    if (!test(p, store.steps(p.id)) || !store.move(p.id, 'open', 'canceled', { result_code: code, ended_at: Date.now() })) continue;
    if (code === 'resolved') for (const s of store.steps(p.id)) store.experienced(s.action, 'withdrawn', p.trigger);
    store.setSteps(p.id, 'waiting', 'skipped');
    notices.withdraw(p.id);
    live.emit(p.id, 'ended');
    n += 1;
  }
  // what waits for a person's step ends as well; an observation that is gone never ends a plan somebody approved
  if (code !== 'resolved') for (const p of store.inState('waiting_human')) if (test(p, store.steps(p.id).filter((s) => s.state === 'human' || s.state === 'waiting')) && runner.leave(p.id, 'canceled', code)) n += 1;
  return n;
}

function saveSettings(body, { ip } = {}) {
  const { before, after } = settings.save(body, { ip });
  const off = settings.AREAS.filter((a) => before.areas[a] !== 'off' && after.areas[a] === 'off');
  if (off.length) cancelOpen('area_off', (_p, steps) => steps.some((s) => off.includes(s.area)));
}

function settingsView(lang) {
  const s = settings.get();
  const all = actions.all();
  return {
    settings: s, areas: settings.AREAS.filter((a) => all.some((x) => x.area === a)).map((a) => ({ id: a, label: i18n.t(lang, `assistant.plan.area.${a}`), hint: i18n.t(lang, `assistant.plan.area.${a}_hint`), mode: s.areas[a], modes: [...settings.MODES], actions: all.filter((x) => x.area === a).map((x) => x.id) })),
    locked: settings.LOCKED.map((id) => ({ id, label: i18n.t(lang, `assistant.plan.locked.${id}`) })), limits: { perDay: { min: settings.PER_DAY.min, max: settings.PER_DAY.max }, validHours: [...settings.VALID_HOURS] },
    today: { used: runner.usedToday(), limit: s.perDay }, stopped: (() => { const x = settings.stopped(); return x && { by: x.by, at: iso(x.at) }; })(), stats: store.stats(),
    planned: require('../../zigbeeDiag').assistantPlanned().map((x) => ({ planId: x.plan, gateway: text.clean(x.name || `#${x.gateway}`), to: x.to, at: iso(x.at) })),
    sending: require('../../zigbeeDiag').assistantSending().map((x) => ({ planId: x.plan, gateway: text.clean(x.name || `#${x.gateway}`), to: x.to })),
  };
}

/** The emergency stop: open plans end, a running step ends, what is planned for the night is called off. → { calledOff } */
async function stopAll(who) {
  const actor = person(who);
  if (!settings.stopped()) settings.setStopped({ by: actor.name, at: Date.now() });
  // the watching and the orders stop with it, an explanation under way is given up
  watch().halt();
  const canceled = cancelOpen('stopped');
  const calledOff = runner.callOff(actor.name);
  const still = require('../../zigbeeDiag').assistantPlanned().length;
  // under way to the gateway this very moment: nobody can hold it any more, but it is said
  const sending = require('../../zigbeeDiag').assistantSending().length;
  notices.log('assistant_plans_stopped', `AI assistant: all changes stopped by ${actor.username}`, { userId: actor.id, user: actor.username, canceled, calledOff, ...(still ? { notCalledOff: still } : {}), ...(sending ? { sending } : {}) }, { source: 'admin', ip: who.ip, severity: 'warning' });
  return { calledOff };
}

async function resume(body, who) {
  await confirmed(who, RESUME, body && body.confirmation, true);
  const actor = person(who);
  if (!settings.stopped()) return;
  settings.setStopped(null);
  watch().halt();
  notices.log('assistant_plans_resumed', `AI assistant: changes allowed again by ${actor.username}`, { userId: actor.id, user: actor.username }, { source: 'admin', ip: who.ip, severity: 'warning' });
}

// ─── Live ───────────────────────────────────────

const ended = (p) => !store.LIVE.includes(p.state);

/** Events after number `after`, the missed ones at once. send(type, { seq, at, type, n?, plan }); done() once the plan rests. → unsubscribe */
function subscribe(id, { after = 0, who, lang, send, done, allowed = () => true }) {
  need(id);
  const out = (e) => {
    const p = store.plan(id);
    // asked before every event: the login may have ended, the person may be no administrator any more
    if (!p || !allowed()) return done();
    send(e.type, { seq: e.seq, at: iso(e.at), type: e.type, ...(e.n != null ? { n: e.n } : {}), plan: view(p, who, lang) });
    return ended(p) && e.type === 'ended' ? done() : undefined;
  };
  for (const e of store.events(id, after)) { const p = store.plan(id); send(e.type, { seq: e.seq, at: iso(e.at), type: e.type, ...(e.n != null ? { n: e.n } : {}), plan: view(p, who, lang) }); }
  if (ended(store.plan(id))) { done(); return () => {}; }
  return live.listen(id, out);
}

/** „Ablehnen“ on a notification (routes/api/client/push.js): changed = the deliveries of the device that answered. Nothing but rejecting. */
function onAck(changed, action, userId) {
  if (action !== notices.REJECT || !Number.isSafeInteger(userId)) return 0;
  let n = 0;
  for (const c of changed) {
    if (c.user_id !== userId) continue;
    const id = notices.planOfNotice(c.notification_id);
    if (!id || !policy.admin(userId)) continue;
    try { reject(id, { userId }, 'notification'); n += 1; } catch (e) { if (!(e instanceof PlanApiError)) logger.warn({ err: e.message }, 'assistant plan: not rejected'); }
  }
  return n;
}

// ─── Lifecycle ──────────────────────────────────

/** What nobody decided in time is over. */
function tidy(now = Date.now()) {
  for (const p of store.inState('open')) {
    if (!over(p, now) || !store.move(p.id, 'open', 'expired', { ended_at: now })) continue;
    for (const s of store.steps(p.id)) if (s.state === 'waiting') store.experienced(s.action, 'expired', p.trigger);
    store.setSteps(p.id, 'waiting', 'skipped');
    notices.withdraw(p.id);
    live.emit(p.id, 'ended');
  }
}

function tick(now = Date.now()) {
  tidy(now);
  if (!settings.get().notify) return;
  for (const p of store.inState('waiting_human')) if (p.wait_told == null && now - p.wait_since >= HUMAN_WAIT_MS) { store.set(p.id, { wait_told: now }); notices.notice('assistant_plan_human', p); }
  // a plan of the server itself is told by its observation (watch/notices.js), with quiet hours and a limit of its own
  for (const p of store.inState('open')) if (!own(p) && p.notified_at == null && now - p.created_at >= WAIT_MS) { store.set(p.id, { notified_at: now }); notices.notice('assistant_plan_waiting', p); }
}

let timer = null;
let pruned = 0;
/** Server start: a plan that ran when the server ended is looked at, never continued. */
function start() {
  for (const p of store.inState('running')) { try { runner.settleInterrupted(p); } catch (e) { logger.error({ err: e.message, planId: p.id }, 'assistant plan: not settled after the restart'); } }
  // stopped while a step ran and the server ended before it: what the step set for the night goes now
  const stop = settings.stopped();
  if (stop) { try { runner.callOff(stop.by || '–'); } catch (e) { logger.error({ err: e.message }, 'assistant plan: nothing called off'); } }
  try { require('./closing').start(); } catch (e) { logger.error({ err: e.message }, 'assistant plans: closing web addresses not taken up'); }
  try { runner.startWaiting(); } catch (e) { logger.error({ err: e.message }, 'assistant plans: waiting plans not taken up'); }
  if (timer) return;
  timer = setInterval(require('../../../utils/loopStall').task('assistant.plans', () => {
    try { tick(); if (Date.now() - pruned > 3600000) { pruned = Date.now(); store.prune(); } } catch (e) { logger.warn({ err: e.message }, 'assistant plans: tick failed'); }
  }), TICK_MS);
  timer.unref();
}
function halt() { if (timer) clearInterval(timer); timer = null; runner.haltWaiting(); require('./closing').halt(); }

/**
 * Restoring a backup (services/backup.js), inside its transaction. The emergency stop survives: only a person lifts it.
 * const after = beforeRestore(); … ; after();
 */
function beforeRestore() {
  const was = settings.stopped();
  return () => {
    if (was && !settings.stopped()) settings.setStopped(was);
    // an older backup must not switch anything on again that a person had switched off
    settings.allOff();
    // the numbers of the gateways are others now
    for (const x of require('../../zigbeeDiag').assistantPlanned()) require('../../zigbeeDiag').callOffAssistant(x.gateway, x.plan);
    for (const p of [...store.inState('open'), ...store.inState('running'), ...store.inState('waiting_human')]) {
      if (!store.move(p.id, p.state, 'canceled', { phase: null, back_to: null, wait_until: null, result_code: 'restored', ended_at: Date.now() })) continue;
      store.setSteps(p.id, 'waiting', 'skipped');
      // what a running step has done by now is not known any more
      store.setSteps(p.id, 'running', 'attention');
      // the codes are no part of a backup: one that waits dies; what a used one made has another number now
      for (const s of store.steps(p.id).filter((x) => x.state === 'human')) {
        const a = actions.get(s.action);
        const used = a && a.used(s.applied);
        if (a && !used && s.applied && s.applied.ticket) a.shut(s.params, s.applied, 'canceled');
        store.setStep(p.id, s.n, { state: used ? 'attention' : 'skipped' });
      }
      live.emit(p.id, 'ended');
    }
    store.forgetNumbers();
  };
}

module.exports = {
  PlanError, PlanApiError, NAME: propose.NAME, tool: propose.tool, propose: propose.propose, forHistory: propose.forHistory, said: propose.said, accepted: propose.accepted, refused: propose.refused, sessionHash: store.sessionHash, admin: policy.admin, anyAdmin: () => ({ id: 0 }), any: store.any,
  get, list, summary, approve, reject, stop, undo, human, finish, recheck, renew, beginConfirm, beginResume, saveSettings, settingsView, stopAll, resume, cancelOpen, own, subscribe, onAck, start, halt, tick, tidy, beforeRestore, WAIT_MS,
};
