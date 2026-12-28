'use strict';

// The KI-Assistent, step 3 (docs/feature-ki-assistent-beobachten.md — the
// contract with the page): GateControl looks by itself, bundles what it finds,
// lays out a plan where one of five actions fits, and tells the administrators.
//
//   tick()  read the log on (journal.js) → what holds now (sources.js) → observations (engine.js)
//           → plans (plans/suggest.js) → an explanation (explain.js) → notices (notices.js) → orders, weekly report
//
// Fixed rules decide. The model explains at most, and only when it is allowed.
// `epoch` ends everything under way: the emergency stop, switching off and a
// restored backup raise it, and what comes back from an await afterwards is
// thrown away.

const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const logger = require('../../../utils/logger');
const loopStall = require('../../../utils/loopStall');
const i18n = require('../../notify/text');
const { getDb } = require('../../../db/connection');
const plans = require('../plans');
const planStore = require('../plans/store');
const planSettings = require('../plans/settings');
const planActions = require('../plans/actions');
const policy = require('../plans/policy');
const runner = require('../plans/runner');
const suggestion = require('../plans/suggest');
const { PlanError } = require('../plans/errors');
const text = require('../plans/text');
const targets = require('../targets');
const assistant = require('../settings');
const { WatchError } = require('./errors');
const engine = require('./engine');
const explain = require('./explain');
const journal = require('./journal');
const notices = require('./notices');
const orders = require('./orders');
const report = require('./report');
const settings = require('./settings');
const sources = require('./sources');
const store = require('./store');
const { Pace } = require('./pace');
const wording = require('./wording');

const VERSION = 1;
const MIN = 60000;
const DAY = 86400000;
const TIMES = { tickMs: MIN, lookMs: 2 * MIN, warmMs: 15 * MIN, jumpMs: 5 * MIN, floodMs: 10 * MIN, tryMs: 60 * MIN };
const FLOOD = 30;
const CHECK_MS = Object.freeze({ zigbee_channel: 3 * DAY });

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

// ─── Alive ──────────────────────────────────────

let epoch = 0;
let armedAt = Date.now(); // the time to warm up counts from here
let lookedAt = 0;
let findings = new Map(); // rule|key → finding of the last look
let news = new Map();     // the different bad news of the last minutes: what → when
let flood = null;         // { since, count, quietSince }
let busy = false;

const active = () => settings.active();
/** For everything that waits in between: is it still the same time, and still wanted? */
function guard() { const mine = epoch; return () => mine === epoch && active(); }

/** The emergency stop, switching off, switching on again: nothing under way counts any more, and it starts anew. */
function halt(now = Date.now()) {
  epoch += 1;
  armedAt = now;
  lookedAt = 0;
  findings = new Map();
  news = new Map();
  flood = null;
  explain.abort();
  settings.clearState();
}
const warming = (now) => now - armedAt < TIMES.warmMs;

// ─── Plans and observations ─────────────────────

const stampOf = (row) => `${row.episodes.length}:${row.level}`;
const note = (row, code, extra) => { if (!row.plan_note || row.plan_note.code !== code) engine.put(row, { plan_note: { code, ...extra } }); };

const hooks = {
  /** What was proposed for it is not needed any more. */
  withdraw(row) {
    notices.withdraw(row);
    if (row.plan_id) plans.cancelOpen('resolved', (p) => p.observation_id === row.id);
  },
  helped(row, yes) { if (row.check_action) planStore.experienced(row.check_action, yes ? 'helped' : 'not_helped', row.check_trigger || 'watch'); },
};

/** What became of the plans (a person decided, one ran out): asked with every look and before anything is shown. */
function syncPlans(now = Date.now()) {
  plans.tidy();
  const rows = getDb().prepare(`SELECT o.id AS oid, p.* FROM assistant_plans p JOIN assistant_observations o ON o.id = p.observation_id
    WHERE p.rowid = (SELECT MAX(q.rowid) FROM assistant_plans q WHERE q.observation_id = o.id) AND (o.plan_id IS NOT p.id OR (o.plan_seen IS NOT p.state AND o.plan_seen IS NOT 'old'))`).all();
  for (const p of rows) {
    const row = store.get(p.oid);
    const seen = { plan_id: p.id, plan_seen: p.state };
    const step = planStore.steps(p.id)[0];
    if (!step || row.state !== 'open') { engine.put(row, seen); continue; }
    if (p.state === 'rejected' && plans.own(p)) {
      const until = now + engine.MUTE_MS;
      const n = store.reject(step.action, row.key, { stamp: stampOf(row), until });
      engine.put(row, { ...seen, plan_note: n >= 2 ? { code: 'paused', until } : { code: 'rejected' } });
    } else if (p.state === 'done' && p.result_code !== 'undone') {
      store.forget(step.action, row.key);
      engine.close(row, 'plan', { now, by: p.decided_name, hooks, extra: { ...seen, held_level: row.level, check_at: now + (CHECK_MS[step.action] || DAY), check_action: step.action, check_trigger: p.trigger } });
    } else {
      const code = { expired: 'expired', failed: 'failed', needs_attention: 'failed', interrupted: 'failed' }[p.state];
      engine.put(row, { ...seen, plan_note: code ? { code } : null });
    }
  }
}

/** The one action of the rule as a plan. actor: a person asked for it on the observation. */
async function propose(row, { now, alive, actor = null }) {
  const a = row.action;
  const plan = await suggestion.suggest({ action: a.id, params: a.params, observationId: row.id, origin: text.make(`assistant.watch.origin.${row.rule}`), maxOpen: settings.get().maxOpen, actor,
    alive: () => { const r = store.get(row.id); return alive() && !!r && r.state === 'open' && !planOpen(r); } });
  engine.put(store.get(row.id), { plan_id: plan.id, plan_seen: 'open', plan_note: null, plan_tried_at: now });
  return plan;
}

/** The switches and limits all rows share, read once for a slice: anew after every pause, somebody may have changed them. */
function rules(now) {
  const s = settings.get();
  const barriers = new Map();
  return { areas: s.areas, used: runner.usedToday('watch', now) >= planSettings.get().perDay, barrier: (action) => { if (!barriers.has(action)) barriers.set(action, suggestion.barrier(action, s.maxOpen)); return barriers.get(action); } };
}

/** Why the rule's action is not proposed by itself for this row, null: try it. Nothing is asked for here. */
function hindrance(row, now, shared) {
  const a = row.action;
  if (shared.areas[row.area] !== 'suggest') return { code: 'watch_only' };
  if (a.note) return { code: a.note };
  const m = store.memory(a.id, row.key);
  if (m && m.until && m.until > now) return { code: 'paused', until: m.until };
  if (m && m.rejected && m.stamp === stampOf(row)) return { code: 'rejected' };
  if (row.plan_seen === 'expired' || row.plan_seen === 'failed' || row.plan_seen === 'needs_attention' || row.plan_seen === 'interrupted') return row.plan_note || { code: 'expired' };
  if (flood) return { code: 'flood' };
  if (shared.used) return { code: 'daily_limit' };
  const why = shared.barrier(a.id);
  return why ? { code: why } : null;
}

async function suggestAll(now, alive) {
  const pace = new Pace();
  let shared = null;
  for (const id of store.ids("state = 'open' AND action IS NOT NULL ORDER BY level DESC, opened_at")) {
    if (await pace.breathe()) { if (!alive()) return; shared = null; }
    const row = store.get(id);
    if (!row || row.state !== 'open' || !row.action) continue;
    const p = row.plan_id && ['open', 'running'].includes(row.plan_seen);
    if (p) continue;
    shared = shared || rules(now);
    const why = hindrance(row, now, shared);
    if (why) { note(row, why.code, why.until ? { until: why.until } : undefined); continue; }
    // the preliminary check asks others (DNS): not with every look, unless the reason of then is gone
    if (row.plan_tried_at && now - row.plan_tried_at < TIMES.tryMs && (!row.plan_note || row.plan_note.tried)) continue;
    shared = null;
    try { await propose(row, { now, alive }); } catch (e) {
      if (!alive()) return;
      const r = store.get(id);
      if (!r || r.state !== 'open') continue;
      if (!(e instanceof PlanError)) logger.warn({ err: e && e.message, rule: row.rule }, 'assistant watch: no plan');
      engine.put(r, { plan_tried_at: now, plan_note: { code: e instanceof PlanError ? e.code : 'service', tried: true, ...(e instanceof PlanError && Object.keys(e.params).length ? { p: text.make('', e.params).p } : {}) } });
    }
    if (!alive()) return;
  }
}

// ─── Explanations ───────────────────────────────

/** One explanation, or why not. Never throws. */
async function explainOne(row, now, alive) {
  const kind = sources.RULES[row.rule].ai;
  engine.put(row, { ai_state: 'waiting', ai_reason: null, ai_tries: row.ai_tries + 1, ai_next_at: null });
  const keep = (fields) => { const r = store.get(row.id); if (r) engine.put(r, fields); };
  const sentOf = (e) => (e ? { ai_sent: { ...e, names: row.names } } : {});
  try {
    const r = await explain.ask('watch', row.facts, { alive: () => alive() && explain.blocked(kind) !== 'not_allowed' && explain.blocked(kind) !== 'read_area_off' });
    keep({ ai_state: 'done', ai_at: Date.now(), ai_text: r.text, ...sentOf(r.sent) });
  } catch (e) {
    if (!e.code) logger.warn({ err: e.message }, 'assistant watch: explanation failed');
    if (e.code === 'aborted') keep({ ai_state: 'none', ...sentOf(e.sent) });
    else if (['budget', 'not_ready', 'day_limit'].includes(e.code)) keep({ ai_state: 'blocked', ai_reason: e.code, ai_tries: row.ai_tries });
    else if (row.ai_tries + 1 >= 2) keep({ ai_state: 'failed', ...sentOf(e.sent) });
    else keep({ ai_state: 'retry', ai_next_at: now + explain.TIMES.retryMs, ...sentOf(e.sent) });
  }
}

async function explainAll(now, alive) {
  const pace = new Pace();
  for (const id of store.ids("state = 'open' AND facts IS NOT NULL AND ai_state IN ('none', 'waiting', 'blocked', 'retry') ORDER BY level DESC, opened_at")) {
    if (await pace.breathe() && !alive()) return;
    const row = store.get(id);
    if (!row || row.state !== 'open' || !row.facts) continue;
    if (row.ai_state === 'retry' && now < row.ai_next_at) continue;
    const why = flood ? 'flood' : explain.blocked(sources.RULES[row.rule].ai, now);
    if (why) { if (row.ai_state !== 'retry' && row.ai_reason !== why) engine.put(row, { ai_state: 'blocked', ai_reason: why }); continue; }
    await explainOne(row, now, alive);
    if (!alive()) return;
  }
}

// ─── The look ───────────────────────────────────

/** Many different troubles within minutes: one notice for all of them, no plans, no requests. */
function countFlood(now) {
  for (const [what, at] of news) if (now - at >= TIMES.floodMs) news.delete(what);
  const n = news.size;
  if (n >= FLOOD) flood = { since: flood ? flood.since : now, count: Math.max(n, flood ? flood.count : 0), last: now, told: !!flood && flood.told };
  else if (flood && now - flood.last >= TIMES.floodMs) flood = null;
}

/** The clock was set: what waits begins again, nothing lies in the future. */
function clockSet(now) {
  armedAt = now;
  const db = getDb();
  db.prepare('UPDATE assistant_observations SET wait_since = ? WHERE wait_since IS NOT NULL').run(now);
  for (const c of ['first_at', 'last_at', 'opened_at', 'ended_at', 'absent_since']) db.prepare(`UPDATE assistant_observations SET ${c} = ? WHERE ${c} > ?`).run(now, now);
  db.prepare('UPDATE assistant_watch_events SET at = ? WHERE at > ?').run(now, now);
}

/** Everything of a minute. now: for tests. Never rejects. */
async function tick(now = Date.now(), { look = false } = {}) {
  if (busy) return;
  if (!active()) { if (settings.state().cursor !== undefined) halt(now); return; }
  if (warming(now)) { if (settings.state().cursor === undefined) settings.setState({ cursor: journal.end(), since: now }); return; }
  busy = true;
  const alive = guard();
  try {
    const s = settings.get();
    const names = new Map(sources.gateways().map((g) => [g.id, g.name]));
    const more = await journal.read({ now, on: s.areas, alive, outage: (o) => engine.passed({ ...o, name: names.get(o.gateway) || names.get(o.reported) || '–' }, now) });
    for (const [what, at] of more) news.set(what, at);
    if (!alive()) return;
    countFlood(now);
    syncPlans(now);
    const looks = look || now - lookedAt >= TIMES.lookMs;
    if (looks) {
      const seen = await sources.collect({ now, areas: s.areas, present: (rule, key) => { const r = store.latest(rule, key); return !!r && r.present === 1; } });
      if (!alive()) return;
      await engine.judge(seen, { now, hooks, alive });
      if (!alive()) return;
      findings = new Map(seen.findings.map((f) => [`${f.rule}|${f.key}`, f]));
      lookedAt = now;
      await suggestAll(now, alive);
      if (!alive()) return;
      await notices.tell({ now, findings, flood, alive });
      if (!alive()) return;
    }
    if (s.orders) { await orders.check(now, { alive, quiet: s.quiet }); if (!alive()) return; }
    // last, what may wait minutes for a provider
    if (looks) { await explainAll(now, alive); if (!alive()) return; }
    if (s.report) await report.make(now, { alive, areas: s.areas, since: settings.state().since });
  } catch (e) { logger.warn({ err: e && e.message, stack: e && e.stack }, 'assistant watch: look failed'); } finally { busy = false; }
}

// ─── Views ──────────────────────────────────────

/** The plan of this time, null without one. */
const planOf = (row) => (row.plan_id && row.plan_seen !== 'old' ? planStore.plan(row.plan_id) : null);

/** What a person sees of it: „Ist erledigt“ is for this and nothing else. */
function revOf(row) {
  const p = planOf(row);
  return crypto.createHash('sha256').update(JSON.stringify([row.id, row.state, row.level, row.variant, row.params, row.episodes.length, p && [p.id, p.state]])).digest('hex').slice(0, 16);
}

const render = (key, p, lang) => text.render(wording(text.make(key, p || {})), lang);
const END = ['plan', 'person', 'solved', 'muted', 'area_off', 'restored', 'aged'];
const areaView = (id, lang) => ({ id, label: i18n.t(lang, `assistant.watch.area.${id}`) });

function noteView(n, lang) {
  if (!n) return null;
  const own = `assistant.watch.note.${n.code}`;
  return { code: n.code, text: i18n.has(lang, own) ? render(own, n.until ? { until: { at: n.until } } : {}, lang) : render(`assistant.plan.err.${i18n.has(lang, `assistant.plan.err.${n.code}`) ? n.code : 'service'}`, n.p || {}, lang) };
}
const explainable = (row) => row.state === 'open' && !!row.facts && ['retry', 'failed'].includes(row.ai_state);
const planOpen = (row) => ['open', 'running'].includes((planOf(row) || {}).state);

/** What the views of one answer share: is it on, which action may be proposed. */
function common() {
  const on = active();
  const may = new Map();
  return { on, may: (id) => { if (!may.has(id)) may.set(id, !policy.suggest(planActions.get(id))); return may.get(id); } };
}

function view(row, lang, shared = common()) {
  const base = `assistant.watch.${row.rule}.${row.variant}`;
  const p = planOf(row);
  const done = row.ai_state === 'done' && !!row.ai_text;
  const [go, object] = sources.RULES[row.rule].go(row);
  return {
    id: row.id, rev: revOf(row), rule: row.rule, area: areaView(row.area, lang), state: row.state, level: row.level, title: render(`${base}.title`, row.params, lang), say: render(`${base}.say`, row.params, lang), by: done ? 'ai' : 'rule',
    explanation: { state: row.ai_state, text: done ? explain.view(row.ai_text, row.names) : null, at: iso(row.ai_at), nextAt: row.ai_state === 'retry' ? iso(row.ai_next_at) : null, reason: row.ai_state === 'blocked' ? row.ai_reason : null },
    evidence: (row.evidence || []).map((e) => text.render(wording(e), lang)).filter(Boolean), count: row.count, episodes: row.episodes.length, again: row.episodes.length >= engine.AGAIN, attached: row.attached,
    firstAt: iso(row.first_at), lastAt: iso(row.last_at), openedAt: iso(row.opened_at), endedAt: row.state === 'open' ? null : iso(row.ended_at),
    end: row.state !== 'open' && END.includes(row.end_code) ? { code: row.end_code, text: render(`assistant.watch.end.${row.end_code}`, { name: row.end_by || '–' }, lang), by: row.end_by ? text.clean(row.end_by) : null, at: iso(row.ended_at) } : null,
    mutedUntil: row.state === 'mute' ? iso((store.muteOf(row.rule, row.key, Date.now()) || {}).until) : null, plan: p ? { id: p.id, state: p.state } : null, planNote: row.state === 'open' && row.action && !planOpen(row) ? noteView(row.plan_note, lang) : null,
    go: targets.resolve(go, object, lang),
    can: { done: row.state === 'open', mute: row.state === 'open', unmute: row.state === 'mute', plan: requestable(row, shared), explain: explainable(row) && shared.on },
  };
}
function requestable(row, shared) { return shared.on && row.state === 'open' && !!(row.action && row.action.id) && !planOpen(row) && shared.may(row.action.id); }

function need(id) { const o = store.get(id); if (!o || o.state === 'pending') throw new WatchError('not_found'); return o; }
/** The observation a person looks at, as long as it is what they saw. */
function shownTo(id, rev, lang) {
  syncPlans();
  const row = need(id);
  if (typeof rev !== 'string' || rev !== revOf(row)) throw new WatchError('changed', { observation: view(row, lang) });
  return row;
}
const get = (id, lang) => { syncPlans(); return view(need(id), lang); };
async function list({ state = 'open', limit = 50 }, lang) {
  if (!store.STATES.includes(state)) throw new WatchError('invalid', { field: 'state' });
  syncPlans();
  const shared = common();
  const pace = new Pace();
  const observations = [];
  for (const o of store.list(state, limit)) { await pace.breathe(); observations.push(view(o, lang, shared)); }
  return { observations, counts: store.counts() };
}
/** „Was wurde gesendet?“ */
function sent(id) {
  const row = need(id);
  const s = row.ai_sent;
  if (!s) throw new WatchError('not_found');
  return { at: iso(s.at), providerName: assistant.NAMES[s.provider] || s.provider, model: s.model, costCents: require('../../ai').chat.centsOf(s.micro), estimated: !!s.estimated, instructions: s.instructions, text: s.text,
    mapping: Object.entries(s.names || {}).filter(([k]) => new RegExp(`${k}(?!\\d)`).test(s.text)).map(([placeholder, original]) => ({ placeholder, original: text.clean(original) })) };
}

/** For GET /api/v1/assistant and every page. */
function summary(now = Date.now()) {
  const on = active();
  return { version: VERSION, enabled: policy.assistantOn() && settings.anything(settings.get()), stopped: !!planSettings.stopped(), warming: on && warming(now), open: store.countOpen(), orders: orders.summary(settings.get().orders),
    flood: flood && on ? { since: iso(flood.since), count: flood.count } : null, hasData: store.any() };
}
const pageState = () => (active() ? store.countOpen() : null);

// ─── What people do ─────────────────────────────

function person(who) { const a = policy.admin(who.userId); if (!a) throw new WatchError('not_found'); return a; }
function mustRun() {
  if (planSettings.stopped()) throw new WatchError('stopped');
  if (!active()) throw new WatchError('disabled');
}

function done(id, { rev }, who, lang) {
  const actor = person(who);
  const row = shownTo(id, rev, lang);
  if (row.state !== 'open') throw new WatchError('closed', { state: row.state });
  engine.close(row, 'person', { now: Date.now(), by: actor.name, hooks, extra: { held_level: row.level } });
  notices.log('assistant_watch_closed', `AI assistant: observation closed by ${actor.username}`, { observationId: id, rule: row.rule, userId: actor.id, user: actor.username }, { source: 'admin', ip: who.ip });
}

function mute(id, { rev, scope }, who, lang) {
  const actor = person(who);
  if (scope !== 'this' && scope !== 'rule') throw new WatchError('invalid', { field: 'scope' });
  const row = shownTo(id, rev, lang);
  if (row.state !== 'open') throw new WatchError('closed', { state: row.state });
  const now = Date.now();
  store.mute(row.rule, scope === 'rule' ? store.ALL : row.key, { level: row.level, until: scope === 'rule' ? null : now + engine.MUTE_MS, by: actor.name, now });
  // the same rule somewhere else: only what is no worse
  for (const o of scope === 'rule' ? store.where("state = 'open' AND rule = ? AND level <= ?", row.rule, row.level) : [row]) engine.close(o, 'muted', { now, by: actor.name, state: 'mute', hooks });
  notices.log('assistant_watch_muted', `AI assistant: observation muted by ${actor.username}`, { observationId: id, rule: row.rule, scope, userId: actor.id, user: actor.username }, { source: 'admin', ip: who.ip });
}

/** It counts again; whether it still holds the next look says. */
function speak(rows, now) {
  for (const o of rows) engine.put(o, o.present ? { state: 'open', opened_at: now, ended_at: null, end_code: null, end_by: null, notice: 'skip', ...(o.plan_id ? { plan_seen: 'old' } : {}), plan_note: null } : { state: 'self', ended_at: now, end_code: 'solved', end_by: null });
}
function unmute(id, who) {
  const actor = person(who);
  const row = need(id);
  if (row.state !== 'mute') throw new WatchError('closed', { state: row.state });
  store.unmute(row.rule, row.key);
  if (store.unmute(row.rule, store.ALL)) return unmuted(row.rule, actor, who);
  speak([row], Date.now());
  return undefined;
}
function unmuted(rule, actor, who) {
  const now = Date.now();
  speak(store.where("state = 'mute' AND rule = ?", rule).filter((o) => !store.muteOf(o.rule, o.key, now)), now);
  notices.log('assistant_watch_unmuted', `AI assistant: „${rule}“ is told again, by ${actor.username}`, { rule, userId: actor.id, user: actor.username }, { source: 'admin', ip: who.ip });
}
function unmuteRule(rule, who) {
  const actor = person(who);
  if (!Object.hasOwn(sources.RULES, rule)) throw new WatchError('invalid', { field: 'rule' });
  if (store.unmute(rule, store.ALL)) unmuted(rule, actor, who);
}

/** „Plan anfordern“: the action and the target of the rule, never of the request. → the plan's id */
async function requestPlan(id, { rev }, who, lang) {
  const actor = person(who);
  mustRun();
  syncPlans();
  // somebody was faster: that says more than „it looks different now“
  const had = need(id);
  if (planOpen(had)) throw new WatchError('plan_open', { planId: had.plan_id });
  const row = shownTo(id, rev, lang);
  if (row.state !== 'open') throw new WatchError('closed', { state: row.state });
  const no = (code, p) => new WatchError('no_plan', { reason: code, message: { code, p } });
  if (!row.action || !row.action.id) throw no(row.action ? row.action.note : 'action');
  const why = policy.suggest(planActions.get(row.action.id));
  if (why) throw no(why);
  try {
    const plan = await propose(row, { now: Date.now(), alive: guard(), actor });
    return plan.id;
  } catch (e) {
    if (!(e instanceof PlanError)) throw e;
    // somebody else, or the server itself, was faster
    const r = store.get(id);
    if (r && planOpen(r)) throw new WatchError('plan_open', { planId: r.plan_id });
    throw no(e.code, text.make('', e.params).p);
  }
}

/** „Jetzt erneut versuchen“. The request goes on by itself. */
function explainAgain(id, who) {
  person(who);
  mustRun();
  const row = need(id);
  if (!explainable(row)) throw new WatchError('explain_off', { reason: row.ai_state === 'done' ? 'done' : 'not_ready' });
  const why = explain.blocked(sources.RULES[row.rule].ai);
  if (why) throw new WatchError('explain_off', { reason: why });
  explainOne(row, Date.now(), guard()).catch((e) => logger.warn({ err: e.message }, 'assistant watch: explanation failed'));
}

function saveSettings(body, who) {
  const actor = person(who);
  const { before, after } = settings.save(body, { ip: who.ip, user: actor.username });
  const now = Date.now();
  for (const a of settings.AREAS) {
    if (before.areas[a] === after.areas[a]) continue;
    if (after.areas[a] === 'off') {
      for (const o of store.where("area = ? AND (state IN ('open', 'pending', 'mute') OR present = 1)", a)) {
        if (o.state === 'open') engine.close(o, 'area_off', { now, hooks, extra: { present: 0 } });
        else if (o.state === 'pending') getDb().prepare('DELETE FROM assistant_observations WHERE id = ?').run(o.id);
        else store.set(o.id, { present: 0, wait_since: null, check_at: null });
      }
    } else if (before.areas[a] === 'suggest') plans.cancelOpen('area_off', (p) => plans.own(p) && (store.get(p.observation_id) || {}).area === a);
    lookedAt = 0;
  }
  if (settings.AI.some((k) => before.ai[k] && !after.ai[k])) explain.abort();
  if (settings.anything(before) && !settings.anything(after)) halt(now);
}

function settingsView(lang) {
  const s = settings.get();
  const plan = planSettings.get();
  const read = assistant.get().areas;
  const stop = planSettings.stopped();
  const max = settings.limitCents();
  return {
    settings: s,
    areas: settings.AREAS.map((a) => ({ ...areaView(a, lang), hint: i18n.t(lang, `assistant.watch.area.${a}_hint`), mode: s.areas[a], modes: settings.modesOf(a),
      actions: settings.ACTIONS[a].map((id) => { const area = planActions.get(id).area; return { id, area, areaLabel: i18n.t(lang, `assistant.plan.area.${area}`), mode: plan.areas[area] }; }) })),
    ai: settings.AI.map((id) => ({ id, label: i18n.t(lang, `assistant.watch.ai.${id}`), hint: i18n.t(lang, `assistant.watch.ai.${id}_hint`), on: s.ai[id], blocked: id !== 'report' && read.gateways !== true ? 'read_area_off' : null })),
    limits: { budgetCents: { min: 0, max }, maxOpen: { min: settings.LIMITS.maxOpen.min, max: settings.LIMITS.maxOpen.max }, maxNotices: { min: settings.LIMITS.maxNotices.min, max: settings.LIMITS.maxNotices.max } },
    budget: explain.budget(s), today: { explained: explain.usedToday(), explainMax: explain.PER_DAY, notices: notices.sentToday(Date.now()), steps: runner.usedToday('watch'), stepsMax: plan.perDay },
    mutedRules: store.mutedRules().filter((r) => Object.hasOwn(sources.RULES, r)).map((rule) => ({ rule, label: i18n.t(lang, `assistant.watch.rule.${rule}`) })), stopped: stop && { by: stop.by, at: iso(stop.at) },
    experience: planStore.experience().map((x) => ({ action: x.action, trigger: x.trigger, proposed: x.proposed, approved: x.approved, rejected: x.rejected, expired: x.expired, withdrawn: x.withdrawn, done: x.done, unconfirmed: x.unconfirmed, failed: x.failed, undone: x.undone, helped: x.helped, notHelped: x.not_helped })),
    // the checks are a licensed feature: without it nobody could take the offer
    offers: require('../../license').hasFeature('email_alerts') ? offers() : [],
  };
}
/** Checks of GateControl nobody has ever set, as PUT /api/v1/settings/alerts takes them: [{ field, suggested }] */
const offers = () => Object.entries(require('../../alertChecks').suggestions()).map(([key, suggested]) => ({ field: key.replace(/^alerts\./, ''), suggested }));

/**
 * For a question about an observation (services/assistant/index.js). text(redactor, lang): what the model reads. Every name is
 * replaced on its own before it gets into a sentence: a list that was cut first would leave half a name nobody recognises.
 */
function forQuestion(id) {
  const row = need(id);
  const area = sources.RULES[row.rule].read;
  const text0 = (redactor, lang) => {
    const cover = (v, domain = false) => redactor.show(domain ? redactor.part(v) : redactor.name(v));
    const names = Object.fromEntries(Object.entries(row.names || {}).map(([k, v]) => [k, cover(v)]));
    const value = (k, v) => {
      if (typeof v !== 'string' || PLAIN_VALUE.has(k)) return v;
      if (k !== 'names') return cover(v, k === 'domain');
      const list = Object.entries(names).filter(([x]) => x.startsWith('Gerät-')).map(([, x]) => x);
      return list.length ? list.slice(0, 5).join(', ') + (list.length > 5 ? ', …' : '') : '–';
    };
    const line = (t) => { const r = text.render(wording({ k: t.k, p: Object.fromEntries(Object.entries(t.p || {}).map(([k, v]) => [k, value(k, v)])) }), lang); return r && r.text; };
    const base = `assistant.watch.${row.rule}.${row.variant}`;
    const said = row.ai_state === 'done' && row.ai_text ? explain.view(row.ai_text, names, (v) => v) : null;
    return [line({ k: `${base}.title`, p: row.params }), line({ k: `${base}.say`, p: row.params }), ...(row.evidence || []).map(line), said && said.text].filter(Boolean).join('\n');
  };
  return { area, text: text0 };
}
// written by the server or checked against a form: times and versions
const PLAIN_VALUE = new Set(['clock', 'from', 'to', 'running', 'wanted']);

// ─── Lifecycle ──────────────────────────────────

let timer = null;
let pruned = 0;
let clock = null; // { wall, mono } of the last turn

function turn() {
  const now = Date.now();
  const mono = performance.now();
  // somebody set the clock while the server ran
  if (clock && Math.abs((now - clock.wall) - (mono - clock.mono)) > TIMES.jumpMs && active()) { logger.info('assistant watch: the clock was set, waiting anew'); clockSet(now); }
  clock = { wall: now, mono };
  if (now - pruned > 3600000) { pruned = now; store.prune(now); orders.prune(now); }
  return tick(now);
}

/** Server start. What waited goes on waiting; nothing is judged while everything still looks gone. */
function start(now = Date.now()) {
  armedAt = now;
  lookedAt = 0;
  // an explanation the server before did not get to the end
  try { for (const o of store.where("ai_state = 'waiting'")) store.set(o.id, o.ai_tries >= 2 ? { ai_state: 'failed' } : { ai_state: 'retry', ai_next_at: now + explain.TIMES.retryMs }); clampFuture(now); } catch (e) { logger.warn({ err: e.message }, 'assistant watch: nothing settled'); }
  if (timer) return;
  timer = setInterval(loopStall.task('assistant.watch', turn), TIMES.tickMs);
  timer.unref();
}
function clampFuture(now) { if (getDb().prepare('SELECT 1 FROM assistant_observations WHERE last_at > ? OR wait_since > ? LIMIT 1').get(now + MIN, now + MIN)) clockSet(now); }
function stop() { if (timer) clearInterval(timer); timer = null; epoch += 1; explain.abort(); }

/** Restoring a backup (services/backup.js), inside its transaction: numbers mean something else now, and nothing switches itself on. */
function afterRestore(now = Date.now()) {
  settings.allOff();
  halt(now);
  const db = getDb();
  for (const o of store.where("state IN ('open', 'mute')")) { notices.withdraw(o); engine.put(o, { state: 'done', ended_at: now, end_code: 'restored', end_by: null, notice: null }); }
  db.prepare("DELETE FROM assistant_observations WHERE state = 'pending'").run();
  // no place of then is found again, no button leads to somebody else's gateway
  db.prepare("UPDATE assistant_observations SET key = 'restored:' || id, gateway = NULL, action = NULL, facts = NULL, present = 0, wait_since = NULL, check_at = NULL").run();
  db.prepare('DELETE FROM assistant_watch_events').run();
  db.prepare('DELETE FROM assistant_watch_memory').run();
  db.prepare('DELETE FROM assistant_watch_mutes WHERE key <> ?').run(store.ALL);
  orders.afterRestore();
}

module.exports = {
  WatchError, tick, start, stop, halt, afterRestore, syncPlans, summary, pageState, any: store.any, get, list, sent, done, mute, unmute, unmuteRule, requestPlan, explainAgain, saveSettings, settingsView, forQuestion, orders, report,
  TIMES, FLOOD, _setForTest: (o) => { if (o.armedAt !== undefined) armedAt = o.armedAt; if (o.lookedAt !== undefined) lookedAt = o.lookedAt; }, _clockSet: clockSet, _flood: () => flood,
};
