'use strict';

// propose_plan, the one tool of the model that is more than reading: it makes a
// plan and nothing else (docs/feature-ki-assistent-plaene.md "Vorschlag der KI").
// It does not stand in the directory of tools (tools/index.js runs 'read' only)
// and it knows no way to approve, run, stop or take back anything.
//
// The model hears codes in fixed sentences, never a value it did not have.

const logger = require('../../../utils/logger');
const schemaLib = require('../../ai/schema');
const i18n = require('../../notify/text');
const { plainForm } = require('../redact');
const { ACTIONS } = require('./actions');
const { planError } = require('./actions/common');
const { PlanError } = require('./errors');
const { targets } = require('./target');
const notices = require('./notices');
const live = require('./live');
const policy = require('./policy');
const settings = require('./settings');
const store = require('./store');
const text = require('./text');

const NAME = 'propose_plan';
const MAX_STEPS = 5;
const MAX_OPEN = 5;      // of one person
const MAX_OPEN_ALL = 20;

/** The actions a plan may hold right now; empty while the emergency stop is on or everything is off. */
function actionsOn(actor, trigger = 'chat') {
  if (settings.stopped()) return [];
  return [...ACTIONS.values()].filter((action) => policy.decide({ action, trigger, tainted: false, actor }) === 'ask');
}

const FIELD = {
  gateway: 'Nummer des Gateways aus gateways_list', device: 'Name des Geräts, genau wie in vpn_devices oder in der Frage', route: 'Domain, der Platzhalter genau wie erhalten, z. B. [Domain-n]', kind: 'nur bei Routen',
  page: 'Domain der Seite', profile: 'Name des DNS-Profils', name: 'neuer Name', problem: 'Titel des Fehlers', channel: 'Zigbee-Kanal',
};

/** What the model is offered, null when nothing may be proposed: { name, description, input }. */
function tool(actor, trigger) {
  const on = actionsOn(actor, trigger).filter((a) => !a.card);
  if (!on.length) return null;
  const fields = {};
  for (const a of on) for (const [k, v] of Object.entries(a.input)) fields[k] = { ...v, description: FIELD[k] };
  const input = {
    type: 'object', required: ['steps'],
    properties: { steps: { type: 'array', maxItems: MAX_STEPS, items: { type: 'object', required: ['action'], properties: { action: { type: 'string', enum: on.map((a) => a.id) }, ...fields } } } },
  };
  schemaLib.check(input);
  return {
    name: NAME, input,
    description: `Einen Plan mit 1 bis ${MAX_STEPS} Schritten vorlegen, wenn der Administrator um eine dieser Änderungen bittet. Ändert selbst nichts: Der Administrator entscheidet im Portal. Umbenennen gehört ans Ende. Aktionen:\n${on.map((a) => `- ${a.id}: ${a.hint}`).join('\n')}`,
  };
}

/** Every check of a step, as it is made and as it is made anew (renew). → the step as it is stored */
async function build(action, params, env) {
  let p;
  try { p = await action.prepare(params, env); } catch (e) { throw planError(e); }
  const stand = JSON.parse(JSON.stringify(action.read(params)));
  // stays with the step when the plan is made anew
  if (params.picked) p.texts.warnings.unshift({ code: 'target_not_named', ...text.make('assistant.plan.warn.target_not_named') });
  return { key: p.key, action: action.id, area: action.area, risk: action.risk, reversible: action.reversible, params, stand, texts: p.texts };
}

/** No flood: the plans of one person never keep the others from theirs. counts: which open plans stay beside the new one */
function checkRoom(userId, counts = () => true) {
  // what the server proposed by itself has its own room (suggest.js)
  const open = store.inState('open').filter((p) => p.requested_by != null).filter(counts);
  if (open.filter((p) => p.requested_by === userId).length >= MAX_OPEN) throw new PlanError('too_many');
  if (open.length >= MAX_OPEN_ALL) throw new PlanError('too_many_all');
}

/** Two steps for one place, or something after its new name, would find another state than the plan shows. */
function checkOrder(steps) {
  const seen = new Set();
  const renamed = new Set();
  for (const s of steps) {
    const id = `${s.key}|${ACTIONS.get(s.action).area}|${s.area === 'checks' ? s.action : ''}`;
    if (seen.has(id)) throw Object.assign(new PlanError('twice'), { n: steps.indexOf(s) + 1 });
    seen.add(id);
    const gateway = s.stand && s.stand.gateway;
    if (gateway && renamed.has(`gateway:${gateway}`)) throw Object.assign(new PlanError('rename_last'), { n: steps.indexOf(s) + 1 });
    if (ACTIONS.get(s.action).renames) renamed.add(s.key);
  }
}

/**
 * One call of the model.
 * @param {{ args, redactor, lang, readAreas, originals: string[], page: number|null, actor, trigger, tainted, conversationId, runId, session, host }} o
 *   originals: what the person wrote in this conversation, newest first; page: the gateway of the open page; session: store.sessionHash()
 * → { plan } or throws PlanError with n (the step, from 1)
 */
async function propose(o) {
  const offer = tool(o.actor, o.trigger);
  if (!offer) throw new PlanError('off');
  const v = schemaLib.validate(offer.input, o.args && typeof o.args === 'object' && !Array.isArray(o.args) ? o.args : {});
  if (!v.ok || !v.value.steps.length) throw new PlanError('bad_input');
  // the open one of this conversation makes room
  const room = () => checkRoom(o.actor.id, (p) => p.conversation_id !== o.conversationId);
  room();
  const originals = o.originals.map(plainForm);
  const find = () => targets({ redactor: o.redactor, areas: o.readAreas, originals, page: o.page, lang: o.lang });
  const env = { hosts: [o.host].filter(Boolean), now: Date.now(), planId: null, n: 0, label: '' };
  const steps = [];
  for (const [i, args] of v.value.steps.entries()) {
    const action = ACTIONS.get(args.action);
    try {
      const own = Object.fromEntries(Object.keys(action.input).filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
      const t = find();
      const params = action.resolve(own, t);
      steps.push(await build(action, t.picked() ? { ...params, picked: true } : params, env));
    } catch (e) {
      const p = planError(e);
      if (p.code === 'service') logger.warn({ action: action.id, err: e && e.message }, 'assistant plan: step not prepared');
      p.n = i + 1;
      throw p;
    }
  }
  checkOrder(steps);
  // preparing took a while: still wanted, still allowed?
  const on = actionsOn(o.actor, o.trigger).filter((a) => !a.card).map((a) => a.id);
  if ((o.over && o.over()) || steps.some((s) => !on.includes(s.action))) throw new PlanError('off');
  room();
  return { plan: save(o, steps) };
}

/** Store it, retire the open one of the same conversation, tell. Synchronous: the checks of the caller still hold. */
function save(o, steps) {
  const now = Date.now();
  const old = o.conversationId ? store.inState('open').filter((p) => p.conversation_id === o.conversationId) : [];
  const plan = store.create({
    trigger: o.trigger, requestedBy: o.actor.id, requestedName: o.actor.name, session: o.session, conversationId: o.conversationId, runId: o.runId, host: o.host,
    tainted: o.tainted, renewedFrom: o.renewedFrom, observationId: o.observationId, origin: o.origin, expiresAt: now + settings.get().validHours * 3600000,
  }, steps, now);
  for (const s of steps) store.experienced(s.action, 'proposed', o.trigger);
  live.emit(plan.id, 'created');
  for (const p of old) if (store.move(p.id, 'open', 'replaced', { replaced_by: plan.id, ended_at: now })) { live.emit(p.id, 'ended'); notices.withdraw(p.id); }
  notices.log('assistant_plan_created', `AI assistant: plan with ${steps.length} step${steps.length === 1 ? '' : 's'} proposed on behalf of ${o.actor.username}`,
    { planId: plan.id, ...(o.observationId ? { observationId: o.observationId } : {}), onBehalfOf: o.actor.username, userId: o.actor.id, trigger: o.trigger, tainted: !!o.tainted, actions: steps.map((s) => s.action), ...(o.renewedFrom ? { renewedFrom: o.renewedFrom } : {}) });
  return plan;
}

const STATE = { open: 'wartet auf Entscheidung', running: 'läuft', done: 'ausgeführt', failed: 'fehlgeschlagen', needs_attention: 'muss angesehen werden', interrupted: 'unterbrochen', canceled: 'abgebrochen', rejected: 'abgelehnt', replaced: 'ersetzt', expired: 'abgelaufen', waiting_human: 'wartet auf den Schritt am Server' };

const stateWord = (state) => STATE[state] || state;

/** The plan as the model reads about it again: its own words of then (data.proposed) and how it went. */
function forHistory(proposed) {
  if (!proposed) return '';
  const p = store.plan(proposed.id);
  return `\n[Plan vorgelegt: ${proposed.said} – ${p ? stateWord(p.state) : 'nicht mehr da'}]`;
}

const said = (args) => args.steps.map((s) => Object.entries(s).filter(([, x]) => x != null).map(([k, x]) => (k === 'action' ? x : `${k}=${x}`)).join(' ')).join('; ').slice(0, 1200);

/** The answer to the call, in fixed German sentences (the language of the instruction). */
const accepted = (plan) => `Vorgelegt: ein Plan mit ${store.steps(plan.id).length} Schritt(en). Noch ist nichts geändert, und ob es dazu kommt, entscheidet der Administrator mit den Knöpfen am Plan. Der Server zeigt ihm den Plan mit allen Werten. Schreibe nur ein oder zwei Sätze dazu.`;
const refused = (e) => `Nicht vorgelegt${e.n ? `, Schritt ${e.n}` : ''}: ${i18n.t('de', `assistant.plan.err.${e.code}`).replace(/\{\{[a-zA-Z]+\}\}/g, '…')}`;

module.exports = { NAME, MAX_STEPS, checkRoom, tool, propose, build, checkOrder, save, stateWord, forHistory, said, accepted, refused, actionsOn };
