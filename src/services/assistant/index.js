'use strict';

// The KI-Assistent, step 1 (docs/feature-ki-assistent.md): explains the handbook
// and looks up what is going on — it changes nothing. This file is the run:
//
//   trigger ('chat') → checks (switch, provider, limit, one run per person, questions per hour)
//   → rounds: ask the provider, run the tools it wants (level 'read' only, at most MAX_STEPS);
//     propose_plan makes a plan for a person to approve and changes nothing (plans/, step 2)
//   → the answer, checked (answer.js) → history (store.js), activity log, limit notice
//
// The run lives in the server: a closed connection or another page does not end
// it. It ends early when the person cancels, their session ends, the assistant
// is switched off, or at the time limit. Its events are numbered, so a page can
// pick up where it left (subscribe() with `after`). After a restart open runs
// read failed / server_restarted.
//
// Prepared for later steps, not built here: other triggers, tools of other
// levels with their own gate. `trigger`, `tainted` (the run
// read text of others) and "on behalf of" in the activity log are kept already.

const { getDb } = require('../../db/connection');
const logger = require('../../utils/logger');
const ai = require('../ai');
const activity = require('../activity');
const text = require('../notify/text');
const settings = require('./settings');
const store = require('./store');
const tools = require('./tools');
const { when } = require('./tools/common');
const toolContext = require('./tools/context');
const targets = require('./targets');
const prompt = require('./prompt');
const answer = require('./answer');
const { Redactor, cut, withoutSecrets } = require('./redact');
const plans = require('./plans');
const watching = require('./watch');
const setup = require('./setup');

const MAX_STEPS = 8;
const QUESTION_MAX = 4000;
const TIMES = { runMs: 10 * 60000, callMs: 280000, toolMs: 30000, watchMs: 2000 };
const HISTORY_RUNS = 8;
const HISTORY_CHARS = 24000;
const TRIGGERS = Object.freeze(['chat']);
const PRUNE_MS = 3600000;

class AssistantError extends Error {
  constructor(code, extra) { super(code); this.code = code; Object.assign(this, extra); }
}

const active = new Map();   // run id → live run
const starting = new Set(); // user ids between the check and the first event
const asked = new Map();    // user id → times of the last hour
let watcher = null;

// ─── Who may keep a run going ───────────────────

function sessionAlive(sid, userId) {
  try {
    const db = getDb();
    const s = db.prepare('SELECT data, expires_at FROM sessions WHERE sid = ?').get(sid);
    if (!s || s.expires_at < Date.now() || JSON.parse(s.data).userId !== userId) return false;
    const u = db.prepare('SELECT role, enabled FROM users WHERE id = ?').get(userId);
    return !!u && u.enabled === 1 && u.role === 'admin';
  } catch { return false; }
}

/** Why a live run has to stop now, null when it may go on. */
function stopReason(run) {
  if (run.stop) return run.stop;
  if (!ai.enabled() || !settings.get().enabled) return 'disabled';
  if (!sessionAlive(run.sid, run.userId)) return 'session_ended';
  if (Date.now() > run.deadline) return 'timeout';
  return null;
}

function halt(run, code) {
  if (run.stop) return;
  run.stop = code;
  run.abort.abort();
}

function watch() {
  if (watcher) return;
  watcher = setInterval(() => {
    if (!active.size) { clearInterval(watcher); watcher = null; return; }
    for (const run of active.values()) { const why = stopReason(run); if (why) halt(run, why); }
  }, TIMES.watchMs);
  watcher.unref();
}

// ─── Starting ───────────────────────────────────

function takeRate(userId, perHour) {
  const now = Date.now();
  const list = (asked.get(userId) || []).filter((t) => now - t < 3600000);
  if (list.length >= perHour) { asked.set(userId, list); return false; }
  list.push(now);
  asked.set(userId, list);
  return true;
}

function runningOf(userId) {
  for (const r of active.values()) if (r.userId === userId) return r;
  return null;
}

/**
 * Ask a question.
 * @param {{ trigger?: 'chat', userId, sid, lang, question, conversationId?, observationId?, context?, retryOf?, observed?, host? }} o  observed: the text of an observation as an earlier try sent it; host: the address the person uses GateControl under
 * → { conversationId, runId }; the run goes on by itself.
 */
async function ask(o) {
  const trigger = o.trigger || 'chat';
  if (!TRIGGERS.includes(trigger)) throw new AssistantError('invalid', { field: 'trigger' });
  const question = typeof o.question === 'string' ? o.question.trim() : '';
  if (!question || question.length > QUESTION_MAX) throw new AssistantError('invalid', { field: 'question' });
  let page;
  try { page = targets.context(o.context); } catch { throw new AssistantError('invalid', { field: 'context' }); }
  // an observation belongs to the first question of a conversation; later ones carry it with the history
  if (o.observationId != null && o.conversationId != null) throw new AssistantError('invalid', { field: 'observationId' });
  let about = null;
  if (o.observationId != null) { try { about = watching.forQuestion(o.observationId); } catch (e) { if (e instanceof watching.WatchError) throw new AssistantError('not_found'); throw e; } }
  if (o.conversationId != null && !store.conversation(o.userId, o.conversationId)) throw new AssistantError('not_found');
  const s = settings.get();
  const why = settings.reason(s, { limit: false });
  if (why) throw new AssistantError(why);
  if (settings.usedUp(s)) { settings.budgetNotice(true); throw new AssistantError('budget'); }
  const busy = runningOf(o.userId);
  if (busy || starting.has(o.userId)) throw new AssistantError('busy', { runId: busy ? busy.id : null });
  starting.add(o.userId);
  try {
    const choice = await settings.choice(s);
    // now the list of models is there, and with it the price
    if (settings.usedUp(s)) { settings.budgetNotice(true); throw new AssistantError('budget'); }
    if (!takeRate(o.userId, s.perHour)) throw new AssistantError('rate_limit');
    const conversationId = o.conversationId || store.createConversation(o.userId);
    const conv = store.conversation(o.userId, conversationId);
    if (!conv) throw new AssistantError('not_found');
    const redactor = new Redactor(store.open(conv.map_encrypted), { replaceDeviceNames: s.replaceDeviceNames, cover: !!about });
    const example = targets.isExample(question);
    const data = {
      // question: the wording that goes out; original: what the person wrote (without passwords), for their own eyes only
      v: 1, lang: o.lang, original: withoutSecrets(question), example, question: example ? question : redactor.text(question), names: redactor.knownNames(),
      context: page ? { page: page.page, id: page.id, name: page.name ? redactor.show(redactor.name(page.name)) : null, shown: page.name || null } : null,
      ...(o.observed || (about && about.area && s.areas[about.area] === true) ? { observation: o.observed || about.text(redactor, o.lang) } : {}),
      steps: [], refs: [], events: [], sent: { parts: [], requests: [] }, answer: null, truncated: false, retryOf: o.retryOf || null, retriedBy: null,
    };
    const id = store.createRun({ conversationId, userId: o.userId, trigger, provider: choice.provider, model: choice.model, effort: choice.effort }, data);
    store.saveConversation(conversationId, { title: cut(data.original, 120), map: redactor.toJSON() });
    const run = {
      id, conversationId, userId: o.userId, sid: o.sid, trigger, lang: o.lang, ...choice, data, redactor, abort: new AbortController(), stop: null, listeners: new Set(),
      host: o.host || null, startedAt: Date.now(), deadline: Date.now() + TIMES.runMs, lookups: 0, tainted: false, micro: 0, estimated: false, errorCode: null, state: 'running',
    };
    run.ended = new Promise((resolve) => { run.resolve = resolve; });
    active.set(id, run);
    watch();
    // the page has its answer (202) before the first round starts
    setImmediate(() => { work(run).catch((e) => logger.error({ err: e.message }, 'assistant: run ended unexpectedly')); });
    return { conversationId, runId: id };
  } catch (e) {
    if (e instanceof settings.SettingsError) throw new AssistantError(e.code, { field: e.field });
    throw e;
  } finally { starting.delete(o.userId); }
}

/** „Noch einmal versuchen“: the same question and page with the settings of now. */
async function retry(userId, id, { sid, lang, host }) {
  const row = store.run(userId, id);
  if (!row) throw new AssistantError('not_found');
  if (active.has(id) || !['failed', 'canceled'].includes(row.state)) throw new AssistantError('not_retryable');
  const data = store.open(row.data_encrypted);
  if (!data) throw new AssistantError('not_retryable');
  let context = data.context ? { page: data.context.page, ...(data.context.id != null ? { id: data.context.id } : {}) } : null;
  try { targets.context(context); } catch { context = null; } // the gateway is gone meanwhile
  const r = await ask({ userId, sid, lang, host, question: data.original.slice(0, QUESTION_MAX), conversationId: row.conversation_id, context, retryOf: id, observed: data.observation });
  data.retriedBy = r.runId;
  store.saveRun(id, fieldsOf(row), data);
  return r;
}

// ─── The run ────────────────────────────────────

function emit(run, type, body = {}) {
  const e = { seq: run.data.events.length + 1, type, at: new Date().toISOString(), ...body };
  run.data.events.push(e);
  persist(run);
  for (const l of run.listeners) l(e);
}

function persist(run) {
  try {
    store.saveRun(run.id, run, run.data);
    store.saveConversation(run.conversationId, { map: run.redactor.toJSON() });
  } catch (e) { logger.warn({ err: e.message }, 'assistant: run not stored'); }
}

function history(run) {
  const done = store.runsOf(run.conversationId).filter((r) => r.id !== run.id && r.state === 'done').slice(-HISTORY_RUNS);
  const out = [];
  let chars = 0;
  for (const r of done.reverse()) {
    const d = store.open(r.data_encrypted);
    if (!d || !d.answer) continue;
    const a = answer.forHistory(d.answer);
    chars += d.question.length + a.length;
    if (chars > HISTORY_CHARS || !a) break;
    out.unshift(['history_question', { role: 'user', text: aboutText(run, d) + (d.example ? d.question : run.redactor.partAgain(d.question, { typed: true })), fixed: d.example && !d.observation }], ['history_answer', { role: 'assistant', text: run.redactor.answerAgain(a + plans.forHistory(d.proposed) + (d.ordered ? '\n[Entwurf eines Auftrags vorgelegt]' : '') + setup.forHistory(d.setup), d.names) }]);
  }
  return out;
}

/** The observation a question is about, marked as text of others. */
const aboutText = (run, d) => (d.observation ? prompt.observation(run.redactor.replaced(d.observation)) : '');

function part(run, role, body) {
  run.data.sent.parts.push({ n: run.data.sent.parts.length + 1, role, ...body });
}

const toolsText = (list) => list.map((t) => `${t.name}: ${t.description}${Object.keys(t.input.properties).length ? `\n  Eingabe: ${JSON.stringify(t.input)}` : ''}`).join('\n');

async function work(run) {
  const { data, redactor } = run;
  try {
    emit(run, 'started');
    const s = settings.get();
    run.planTool = plans.tool(plans.admin(run.userId), run.trigger);
    run.orderTool = watching.orders.tool();
    run.setupTool = setup.tool(plans.admin(run.userId));
    const offered = tools.offered(s.areas).concat(run.planTool || [], run.orderTool || [], run.setupTool || []);
    const system = redactor.system(prompt.system({ lang: run.lang, maxSteps: MAX_STEPS, plans: !!run.planTool, orders: !!run.orderTool, setup: !!run.setupTool }));
    part(run, 'instructions', { text: system.text });
    part(run, 'tools', { text: toolsText(offered) });
    const messages = [];
    const add = (role, m, body) => {
      const sealed = redactor.message(m);
      messages.push(sealed);
      // what the person sees under „Das wurde gesendet“ is the sealed text itself
      if (role) part(run, role, body ? body(sealed) : { text: sealed.text });
    };
    for (const [role, m] of history(run)) add(role, m);
    const c = data.context;
    if (data.observation) run.tainted = true;
    add('question', { role: 'user', text: aboutText(run, data) + prompt.question({ now: when(Date.now()), page: targets.label(c, run.lang, c && c.name && redactor.partAgain(c.name)), gateway: c && c.id, text: data.example ? data.question : redactor.partAgain(data.question, { typed: true }) }) });

    let calls = 0;
    for (let n = 1; n <= MAX_STEPS + 2; n++) {
      const why = stopReason(run);
      if (why) throw new AssistantError(why);
      emit(run, 'thinking', { round: n });
      const last = calls >= MAX_STEPS || n > MAX_STEPS;
      const r = await round(run, { system, messages, tools: offered, toolChoice: last ? 'none' : 'auto' });
      if (r.finish === 'refused') throw new AssistantError('refused');
      const wanted = last || r.finish !== 'tools' ? [] : r.calls;
      if (!wanted.length) {
        if (!r.text.trim()) throw new AssistantError(r.finish === 'length' ? 'answer_cut' : 'answer_empty');
        data.answer = r.text;
        data.truncated = r.finish === 'length';
        run.state = 'done';
        return;
      }
      add(null, { role: 'assistant', text: r.text, calls: r.calls, raw: r.raw });
      if (r.text.trim()) part(run, 'assistant', { text: r.text });
      for (const call of wanted) part(run, 'tool_call', { tool: known(call.name), text: JSON.stringify(call.args || {}) });
      const results = [];
      for (const call of wanted) {
        const why2 = stopReason(run);
        if (why2) throw new AssistantError(why2);
        results.push(calls < MAX_STEPS ? await lookup(run, call) : { id: call.id, name: call.name, error: true, text: prompt.REFUSED.limit });
        calls += 1;
      }
      add(null, { role: 'tool', results });
      for (const x of messages[messages.length - 1].results) part(run, 'tool_result', { tool: known(x.name), text: x.text });
    }
    throw new AssistantError('answer_empty');
  } catch (e) {
    const code = codeOf(run, e);
    run.state = code === 'canceled' ? 'canceled' : 'failed';
    run.errorCode = code;
    if (code === 'internal') logger.error({ err: e && e.message, stack: e && e.stack }, 'assistant: run failed');
  } finally { finish(run); }
}

const known = (name) => (tools.TOOLS.has(name) || [plans.NAME, watching.orders.NAME, setup.NAME].includes(name) ? name : 'unknown');

/** One request at the provider, noted with who got what up to where. */
async function round(run, o) {
  const s = settings.get();
  const entry = { n: run.data.sent.requests.length + 1, at: new Date().toISOString(), provider: run.provider, model: run.model, effort: run.effort, via: null, outcome: 'open', upTo: run.data.sent.parts.length };
  run.data.sent.requests.push(entry);
  const left = run.deadline - Date.now();
  try {
    const r = await ai.chat.round({ userId: run.userId, provider: run.provider, model: run.model, info: run.info, effort: run.effort, ...o, limitCents: s.limitCents,
      timeoutMs: Math.max(1000, Math.min(TIMES.callMs, left)), signal: run.abort.signal, strictRouting: s.openrouterStrict });
    entry.outcome = 'ok';
    entry.via = r.via;
    if (r.opaque) entry.opaque = true;
    run.micro += r.micro;
    run.estimated = run.estimated || r.estimated;
    return r;
  } catch (e) {
    entry.outcome = e.code === 'ERR_AI_BUDGET' || e.code === 'ERR_AI_NOT_CONFIGURED' || e.code === 'ERR_AI_UNSEALED' ? 'not_sent' : 'failed';
    if (e.micro) { run.micro += e.micro; run.estimated = run.estimated || !!e.estimated; }
    if (e.code === 'ERR_AI_BUDGET') settings.budgetNotice(true);
    throw e;
  }
}

/** What the person wrote in this conversation, this question first: where a new value in a plan comes from. */
function wordsOf(run) {
  const before = store.runsOf(run.conversationId).filter((r) => r.id !== run.id).reverse().map((r) => store.open(r.data_encrypted)).filter(Boolean);
  return [run.data, ...before].map((d) => d.original || '');
}

/** propose_plan: a plan for a person to decide on. At most one per question; nothing is changed here. */
async function propose(run, call) {
  const started = Date.now();
  const step = { n: run.data.steps.length + 1, tool: plans.NAME, label: { key: 'assistant.tool.propose_plan' }, state: 'running', foreignText: false, at: new Date().toISOString(), durationMs: null };
  run.data.steps.push(step);
  emit(run, 'step', { step: { ...step } });
  let answer;
  let error = false;
  let late = false;
  try {
    if (run.data.proposed || run.data.setup) throw new plans.PlanError('one_per_question');
    const args = call.args;
    const { plan } = await within(plans.propose({
      args, redactor: run.redactor, lang: run.lang, readAreas: settings.get().areas, originals: wordsOf(run), page: run.data.context ? run.data.context.id : null, actor: plans.admin(run.userId), trigger: run.trigger,
      // what an earlier question of the conversation read still speaks through its answer
      tainted: run.tainted || store.runsOf(run.conversationId).some((r) => r.tainted === 1), conversationId: run.conversationId, runId: run.id, session: plans.sessionHash(run.sid), host: run.host,
      // canceled or out of time meanwhile: then no plan turns up afterwards
      over: () => late || !!stopReason(run),
    }), TIMES.toolMs);
    run.data.proposed = { id: plan.id, said: plans.said(args) };
    step.state = 'ok';
    step.planId = plan.id;
    step.label = { key: 'assistant.step.propose_plan' };
    answer = plans.accepted(plan);
  } catch (e) {
    late = true;
    const mine = e instanceof plans.PlanError;
    if (!mine) logger.warn({ err: e && e.message }, 'assistant: plan not made');
    step.state = 'refused';
    error = true;
    answer = mine ? plans.refused(e) : prompt.REFUSED.failed;
  }
  step.durationMs = Date.now() - started;
  emit(run, 'step', { step: { ...step } });
  return { id: call.id, name: call.name, error, text: answer };
}

/** propose_order: a draft for the person to confirm. At most one per question; nothing is looked at yet. */
function proposeOrder(run, call) {
  const step = { n: run.data.steps.length + 1, tool: watching.orders.NAME, label: { key: 'assistant.tool.propose_order' }, state: 'running', foreignText: false, at: new Date().toISOString(), durationMs: 0 };
  run.data.steps.push(step);
  let answer;
  try {
    if (run.data.ordered) throw new watching.orders.OrderError('one_per_question');
    const runs = store.runsOf(run.conversationId);
    const tainted = run.tainted || runs.some((r) => r.tainted === 1);
    const { order } = watching.orders.propose({ args: call.args, redactor: run.redactor, lang: run.lang, readAreas: settings.get().areas, originals: wordsOf(run), page: run.data.context ? run.data.context.id : null, actor: plans.admin(run.userId), conversationId: run.conversationId, tainted, refused: runs.some((r) => (store.open(r.data_encrypted) || {}).orderRefused === true), over: () => !!stopReason(run) });
    run.data.ordered = order.id;
    step.state = 'ok';
    step.orderId = order.id;
    step.label = { key: 'assistant.step.propose_order' };
    answer = watching.orders.accepted();
  } catch (e) {
    const mine = e instanceof watching.orders.OrderError;
    if (!mine) logger.warn({ err: e && e.message }, 'assistant: order not drafted');
    // a wish nobody may order: the conversation keeps that, however the next sentence is put
    if (mine && e.code.startsWith('topic_')) run.data.orderRefused = true;
    step.state = 'refused';
    answer = mine ? watching.orders.refused(e) : prompt.REFUSED.failed;
  }
  emit(run, 'step', { step: { ...step } });
  return { id: call.id, name: call.name, error: step.state !== 'ok', text: answer };
}

/** ask_setup: a card for the person to fill in. At most one per question and none beside a plan; the model never hears what is in it. */
function openSetup(run, call) {
  const step = { n: run.data.steps.length + 1, tool: setup.NAME, label: { key: 'assistant.tool.ask_setup' }, state: 'running', foreignText: false, at: new Date().toISOString(), durationMs: 0 };
  run.data.steps.push(step);
  let answer;
  try {
    if (run.data.proposed || run.data.setup) throw new plans.PlanError('one_per_question');
    if (stopReason(run)) throw new plans.PlanError('off');
    run.data.setup = setup.open({ args: call.args, redactor: run.redactor, originals: wordsOf(run), actor: plans.admin(run.userId) });
    step.state = 'ok';
    step.label = { key: 'assistant.step.ask_setup' };
    answer = setup.ACCEPTED;
  } catch (e) {
    const mine = e instanceof plans.PlanError;
    if (!mine) logger.warn({ err: e && e.message }, 'assistant: setup card not opened');
    step.state = 'refused';
    answer = mine ? plans.refused(e) : prompt.REFUSED.failed;
  }
  emit(run, 'step', { step: { ...step } });
  return { id: call.id, name: call.name, error: step.state !== 'ok', text: answer };
}

/** One tool call of the model → its result message. The server decides, the call only asks. */
async function lookup(run, call) {
  if (call.name === plans.NAME && run.planTool) return propose(run, call);
  if (call.name === watching.orders.NAME && run.orderTool) return proposeOrder(run, call);
  if (call.name === setup.NAME && run.setupTool) return openSetup(run, call);
  const started = Date.now();
  const tool = tools.TOOLS.get(call.name);
  // until the result is there: the plain name of the tool (assistant.step.* needs its values, the gateway or the section)
  const step = { n: run.data.steps.length + 1, tool: known(call.name), label: { key: `assistant.tool.${known(call.name)}` }, state: 'running', foreignText: tool ? tool.foreignText : false, at: new Date().toISOString(), durationMs: null };
  run.data.steps.push(step);
  emit(run, 'step', { step: { ...step } });
  const ctx = toolContext(run.redactor, { lang: run.lang, areas: settings.get().areas, now: started });
  const settle = (state, label) => {
    step.state = state;
    if (label) step.label = label;
    step.durationMs = Date.now() - started;
    emit(run, 'step', { step: { ...step } });
  };
  try {
    const r = await within(tools.run(call.name, call.args, ctx), TIMES.toolMs);
    run.lookups += 1;
    if (r.foreignText) run.tainted = true;
    step.foreignText = r.foreignText;
    const refs = (r.sources || []).map((src) => addRef(run, src, r.label));
    settle('ok', r.label);
    return { id: call.id, name: call.name, error: false, own: r.own, text: prompt.result({ tool: step.tool, text: r.text, foreignText: r.foreignText, refs }) };
  } catch (e) {
    const mine = e instanceof tools.ToolError;
    const refused = mine && ['unknown_tool', 'not_allowed', 'area_off', 'bad_input'].includes(e.code);
    if (!mine) logger.warn({ tool: step.tool, err: e && e.message }, 'assistant: tool failed');
    settle(refused ? 'refused' : 'failed', mine && e.label);
    const why = refused ? prompt.REFUSED[e.code] + (e.code === 'bad_input' ? ` (${e.message})` : '') : (mine ? e.message : prompt.REFUSED.failed);
    return { id: call.id, name: call.name, error: true, text: why };
  }
}

/** A source of this run and its number for the model. Labels, titles and names in it are for the person: they never go out. */
function addRef(run, src, label) {
  const key = src.kind === 'handbook' ? `h:${src.handbook.book}:${src.handbook.section}` : `t:${label.key}:${JSON.stringify(label.params || {})}`;
  const at = src.at ? new Date(src.at).toISOString() : new Date().toISOString();
  run.data.refs.push({
    q: run.data.refs.length + 1, key, kind: src.kind,
    ...(src.kind === 'handbook' ? { title: src.title, chapter: src.chapter, handbook: src.handbook }
      : { label, at, target: src.target || null }),
  });
  return run.data.refs.length;
}

function within(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new tools.ToolError('unavailable', prompt.REFUSED.failed)), ms); })])
    .finally(() => clearTimeout(timer));
}

function codeOf(run, e) {
  if (run.stop) return run.stop;
  if (e instanceof AssistantError) return e.code;
  if (!(e instanceof ai.AiError)) return 'internal';
  switch (e.code) {
    case 'ERR_AI_BUDGET': return 'budget';
    case 'ERR_TIMEOUT': return 'timeout';
    case 'ERR_AI_ABORTED': return 'canceled';
    case 'ERR_AI_NOT_CONFIGURED': return ai.enabled() ? 'provider_auth' : 'disabled';
    case 'ERR_AI_PROVIDER':
      if (e.kind === 'auth') return 'provider_auth';
      if (e.reason === 'no_route') return 'no_private_route';
      if (e.kind === 'client') return e.status === 404 ? 'model_gone' : 'provider_rejected';
      return 'provider_unavailable';
    default: return 'internal';
  }
}

function finish(run) {
  run.endedAt = Date.now();
  try { emit(run, 'end'); } finally { active.delete(run.id); run.listeners.clear(); run.resolve(); }
  logRun({ ...run, tools: run.data.steps.filter((s) => s.state === 'ok').map((s) => s.tool) });
  try { settings.budgetNotice(run.errorCode === 'budget'); } catch (e) { logger.warn({ err: e.message }, 'assistant: limit notice failed'); }
}

/** „KI-Assistent, im Auftrag von …“ in the activity log: that it ran and what it looked at, never the question or the answer. */
function logRun(run) {
  try {
    const u = getDb().prepare('SELECT username FROM users WHERE id = ?').get(run.userId);
    const who = u ? u.username : null;
    activity.log('assistant_run', `AI assistant on behalf of ${who || 'a deleted account'}: ${run.lookups} lookups, nothing changed`, {
      source: 'assistant', severity: 'info',
      details: { actor: 'assistant', onBehalfOf: who, userId: run.userId, trigger: run.trigger, runId: run.id, outcome: run.state === 'done' ? 'done' : run.errorCode, lookups: run.lookups, changes: 0,
        tools: [...new Set(run.tools)], provider: run.provider, model: run.model, effort: run.effort || null, costCents: ai.chat.centsOf(run.micro) },
    });
  } catch (e) { logger.warn({ err: e.message }, 'assistant: activity not logged'); }
}

/** „Abbrechen“: waits a moment for the run to end, so the answer shows it. */
async function cancel(userId, id) {
  if (!store.run(userId, id)) throw new AssistantError('not_found');
  const run = active.get(id);
  if (!run) return;
  halt(run, 'canceled');
  let timer;
  await Promise.race([run.ended, new Promise((resolve) => { timer = setTimeout(resolve, 2000); })]);
  clearTimeout(timer);
}

/** Every live run ends: the assistant was switched off, the server stops. */
function haltAll(code) { for (const run of active.values()) halt(run, code); }

// ─── Live progress ──────────────────────────────

/**
 * Events of a run after number `after`: the missed ones at once, then live.
 * send({ seq, type, … }) with real values; done() after the end event.
 * → unsubscribe (the run goes on without listeners)
 */
function subscribe(userId, id, { after = 0, lang, send, done }) {
  const row = settleInterrupted(store.run(userId, id));
  if (!row) throw new AssistantError('not_found');
  const run = active.get(id);
  const data = run ? run.data : store.open(row.data_encrypted);
  const events = data ? data.events : [];
  const out = (e) => {
    const body = { seq: e.seq, at: e.at };
    if (e.type === 'thinking') body.round = e.round;
    if (e.type === 'step') body.step = stepView(e.step, lang);
    if (e.type === 'end') body.run = view(userId, id, lang);
    send(e.type, body);
    if (e.type === 'end') done();
  };
  for (const e of [...events]) if (e.seq > after || (!run && e.type === 'end')) out(e);
  if (!run) { if (!events.some((e) => e.type === 'end')) out({ seq: events.length + 1, type: 'end', at: new Date(row.ended_at || row.created_at).toISOString() }); return () => {}; }
  run.listeners.add(out);
  return () => run.listeners.delete(out);
}

// ─── Views ──────────────────────────────────────

const NOBODY = Object.freeze({ users: [], domains: [], devices: [] });

/** The mapping of a conversation, only to read it back. */
function readerOf(conversationId, userId) {
  const live = [...active.values()].find((r) => r.conversationId === conversationId);
  if (live) return live.redactor;
  const conv = store.conversation(userId, conversationId);
  return new Redactor(conv ? store.open(conv.map_encrypted) : null, { known: NOBODY });
}

const labelText = (label, lang) => text.t(lang, label.key, label.params);

function stepView(s, lang) {
  return { n: s.n, tool: s.tool, label: labelText(s.label, lang), state: s.state, foreignText: !!s.foreignText, at: s.at, durationMs: s.durationMs, ...(s.planId ? { planId: s.planId } : {}), ...(s.orderId ? { orderId: s.orderId } : {}) };
}

const RETRY = new Set(['canceled', 'session_ended', 'disabled', 'server_restarted', 'timeout', 'provider_unavailable', 'provider_rejected', 'refused', 'answer_empty', 'answer_cut', 'internal', 'no_private_route', 'model_gone', 'provider_auth', 'budget']);
const ACTION = { budget: 'limit', provider_auth: 'provider', model_gone: 'model', no_private_route: 'model', answer_cut: 'model', disabled: null };

function errorView(code, lang) {
  if (!code) return null;
  return { code, message: text.t(lang, `assistant.run_err.${code}`), retryable: RETRY.has(code), action: Object.prototype.hasOwnProperty.call(ACTION, code) ? ACTION[code] : 'retry' };
}

function answerView(data, back, lang) {
  if (!data.answer) return null;
  const refs = new Map(data.refs.map((r) => [r.q, r]));
  const a = answer.parse(data.answer, { refs, restore: (s) => back.restore(s), lang, linkRemoved: text.t(lang, 'assistant.link_removed'), truncated: data.truncated });
  a.sources = a.sources.map((r) => (r.kind === 'handbook'
    ? { n: r.n, kind: 'handbook', title: text.t(lang, 'assistant.source_handbook', { chapter: r.chapter, title: r.title }), handbook: r.handbook }
    : { n: r.n, kind: 'tool', title: labelText(r.label, lang), at: r.at, target: r.target ? targets.resolve(r.target.id, r.target.objectId, lang) : null }));
  return a;
}

/** A row that says "running" without a live run: the server was restarted in between. */
function settleInterrupted(row) {
  if (!row || row.state !== 'running' || active.has(row.id)) return row;
  const data = store.open(row.data_encrypted) || { v: 1, original: '', question: '', names: [], context: null, steps: [], refs: [], events: [], sent: { parts: [], requests: [] }, answer: null };
  for (const s of data.steps) if (s.state === 'running') s.state = 'failed';
  for (const r of data.sent.requests) if (r.outcome === 'open') r.outcome = 'failed';
  const now = Date.now();
  data.events.push({ seq: data.events.length + 1, type: 'end', at: new Date(now).toISOString() });
  const f = { ...fieldsOf(row), state: 'failed', errorCode: 'server_restarted', endedAt: now, lookups: data.steps.filter((s) => s.state === 'ok' && ![plans.NAME, watching.orders.NAME, setup.NAME].includes(s.tool)).length };
  store.saveRun(row.id, f, data);
  logRun({ ...f, id: row.id, userId: row.user_id, trigger: row.trigger, provider: row.provider, model: row.model, effort: row.effort, tools: data.steps.filter((s) => s.state === 'ok').map((s) => s.tool) });
  return store.run(row.user_id, row.id);
}

function fieldsOf(row) {
  return { state: row.state, errorCode: row.error_code, lookups: row.lookups, tainted: !!row.tainted, micro: row.cost_microcents, estimated: !!row.estimated, endedAt: row.ended_at };
}

/** The plan of a run: the model's proposal, or what came of its card. */
function planOf(data) {
  if (data.proposed) return data.proposed.id;
  if (!data.setup || !data.setup.planId) return null;
  const p = setup.latest(data.setup.planId);
  return p ? p.id : data.setup.planId;
}

function runView(row0, back, lang) {
  const live = active.get(row0.id);
  const row = live ? row0 : settleInterrupted(row0);
  const data = live ? live.data : store.open(row.data_encrypted);
  const f = live || fieldsOf(row);
  const base = {
    id: row.id, conversationId: row.conversation_id, trigger: row.trigger, state: f.state,
    provider: row.provider, providerName: settings.NAMES[row.provider] || row.provider, model: row.model, effort: row.effort || null,
    lookups: f.lookups, changes: 0, maxSteps: MAX_STEPS, costCents: ai.chat.centsOf(f.micro), estimated: !!f.estimated,
    createdAt: new Date(row.created_at).toISOString(), endedAt: f.endedAt ? new Date(f.endedAt).toISOString() : null, error: errorView(f.errorCode, lang),
    planId: data ? planOf(data) : null, setup: data && data.setup ? { state: data.setup.state } : null, orderId: (data && data.ordered) || null,
  };
  // another server key: the entry stays in the list, its text cannot be read
  if (!data) return { ...base, question: '', context: null, steps: [], answer: null, lastSeq: 0, retryOf: null, retriedBy: null, unreadable: true };
  const c = data.context;
  return {
    ...base, question: data.original, context: c ? { page: c.page, id: c.id, label: targets.label(c, lang, c.shown) } : null,
    steps: data.steps.map((s) => stepView(s, lang)), answer: f.state === 'done' ? answerView(data, back, lang) : null, lastSeq: data.events.length, retryOf: data.retryOf, retriedBy: data.retriedBy,
  };
}

function view(userId, id, lang) {
  const row = store.run(userId, id);
  if (!row) throw new AssistantError('not_found');
  return runView(row, readerOf(row.conversation_id, userId), lang);
}

/** „Das wurde gesendet“: the wording as it left, who got it, and what stands for what. */
function sent(userId, id) {
  const row = settleInterrupted(store.run(userId, id));
  if (!row) throw new AssistantError('not_found');
  const live = active.get(id);
  const data = live ? live.data : store.open(row.data_encrypted);
  if (!data) throw new AssistantError('not_found');
  const back = readerOf(row.conversation_id, userId);
  return {
    question: data.original,
    requests: data.sent.requests.map((r) => ({ ...r, providerName: settings.NAMES[r.provider] || r.provider, opaque: !!r.opaque })),
    parts: data.sent.parts, mapping: back.mapping(data.sent.parts.map((p) => p.text)), forwarding: row.provider === 'openrouter' ? 'openrouter' : null,
  };
}

function conversationView(conv, userId, lang) {
  const back = readerOf(conv.id, userId);
  const title = store.open(conv.title_encrypted);
  return { id: conv.id, title: title || '', createdAt: new Date(conv.created_at).toISOString(), updatedAt: new Date(conv.updated_at).toISOString(),
    runs: store.runsOf(conv.id).map((r) => runView(r, back, lang)) };
}

function conversation(userId, id, lang) {
  const conv = store.conversation(userId, id);
  if (!conv) throw new AssistantError('not_found');
  return conversationView(conv, userId, lang);
}

/** The conversation a page opens with after a reload: the latest one, its running run included. */
function current(userId, lang) {
  const conv = store.latestConversation(userId);
  return conv ? conversationView(conv, userId, lang) : null;
}

function list(userId, limit) {
  return store.conversations(userId, limit).map((c) => {
    const title = store.open(c.title_encrypted);
    return { id: c.id, title: title || '', runs: c.runs, createdAt: new Date(c.created_at).toISOString(), updatedAt: new Date(c.updated_at).toISOString(), running: c.running > 0 };
  });
}

function remove(userId, id) {
  if (!store.conversation(userId, id)) throw new AssistantError('not_found');
  for (const r of active.values()) if (r.conversationId === id) halt(r, 'canceled');
  store.deleteConversation(userId, id);
}

function removeAll(userId, { ip } = {}) {
  for (const r of active.values()) if (r.userId === userId) halt(r, 'canceled');
  const deleted = store.deleteAll(userId);
  if (deleted) activity.log('assistant_history_deleted', `AI assistant: ${deleted} conversations deleted by their owner`, { source: 'user', ipAddress: ip, severity: 'info', details: { userId, deleted } });
  return deleted;
}

function status(userId) {
  const s = settings.get();
  const why = settings.reason(s);
  const running = runningOf(userId);
  const info = s.provider && s.model ? ai.chat.cachedModel(s.provider, s.model) : null;
  return {
    feature: { version: 1, stage: 1, maxSteps: MAX_STEPS, questionMaxChars: QUESTION_MAX },
    enabled: s.enabled && ai.enabled(), ready: !why, reason: why, provider: s.provider, providerName: s.provider ? settings.NAMES[s.provider] : null,
    model: s.model, modelName: info ? info.name : s.model, effort: s.effort || (info ? info.effortDefault : null), budget: settings.budget(s), activeRunId: running ? running.id : null, plans: plans.summary(), watch: watching.summary(),
  };
}

/**
 * For every admin page (middleware/locals.js): is the button shown, does a run go on? One settings row and the live runs, nothing is decrypted.
 * openObservations and hasWatchData: the same for what the server noticed by itself, for orders and weekly reports.
 * hasPlans, for administrators only and also while the assistant is off: „Freigaben“ stays reachable, a plan can still be taken back.
 */
function pageState(userId) {
  let enabled = false;
  try { enabled = ai.enabled() && require('../settings').get(settings.K.enabled, '0') === '1'; } catch { enabled = false; }
  const run = enabled ? runningOf(userId) : null;
  let open = null;
  if (enabled) { try { const p = plans.summary(); open = p.enabled || p.open ? p.open : null; } catch { open = null; } }
  let has = null;
  try { has = plans.admin(userId) ? plans.any() : null; } catch { has = null; }
  // the watching (docs/feature-ki-assistent-beobachten.md): what is open while it is on; anything to read, for administrators also while it is off
  let seen = null;
  let data = null;
  try { seen = watching.pageState(); data = has !== null ? watching.any() : null; } catch { data = null; }
  return { enabled, activeRunId: run ? run.id : null, ...(open !== null ? { openPlans: open } : {}), ...(has !== null ? { hasPlans: has } : {}), ...(seen !== null ? { openObservations: seen } : {}), ...(data !== null ? { hasWatchData: data } : {}) };
}

async function saveSettings(b, opts) {
  const was = settings.get().enabled;
  const after = await settings.save(b, opts);
  // switched off or on again: the watching begins anew
  if (was !== after.enabled) watching.halt();
  if (!after.enabled) { haltAll('disabled'); plans.cancelOpen('disabled'); }
  prune();
  return after;
}

// ─── Lifecycle ──────────────────────────────────

let timer = null;

function prune() {
  try { return store.prune(settings.get().historyDays); } catch (e) { logger.warn({ err: e.message }, 'assistant: history not pruned'); return 0; }
}

/** Server start: runs of the server before are over, old history goes. */
function start() {
  try { ai.chat.settleOpen(); } catch (e) { logger.warn({ err: e.message }, 'assistant: open requests not settled'); }
  for (const row of store.interrupted([...active.keys()])) settleInterrupted(row);
  plans.start();
  watching.start();
  prune();
  if (timer) return;
  timer = setInterval(require('../../utils/loopStall').task('assistant.prune', () => prune()), PRUNE_MS);
  timer.unref();
}

function stop() {
  haltAll('server_restarted');
  plans.halt();
  watching.stop();
  if (timer) clearInterval(timer);
  if (watcher) clearInterval(watcher);
  timer = null;
  watcher = null;
}

module.exports = {
  AssistantError, ask, retry, cancel, haltAll, subscribe, view, sent, conversation, current, list, remove, removeAll, status, pageState, saveSettings, sessionAlive, start, stop, prune,
  MAX_STEPS, QUESTION_MAX, TRIGGERS, TIMES, _active: active, _resetForTest: () => { asked.clear(); },
};
