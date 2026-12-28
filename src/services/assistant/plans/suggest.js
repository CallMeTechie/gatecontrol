'use strict';

// A plan the server lays out by itself (docs/feature-ki-assistent-beobachten.md
// "Vorschläge"): the action and its target come from a fixed rule
// (watch/sources.js), never from the model and never from a request. No account
// stands behind it. What it can do is this one function: approving, running and
// taking back stay with the people, always with a new confirmation, because the
// plan belongs to no login.

const { ACTIONS } = require('./actions');
const { PlanError } = require('./errors');
const live = require('./live');
const notices = require('./notices');
const policy = require('./policy');
const propose = require('./propose');
const settings = require('./settings');
const store = require('./store');

/** Open plans the server laid out by itself. */
const openOwn = () => store.inState('open').filter((p) => p.trigger === 'watch' && p.requested_by == null);

/** Why not, as a code of planNote; null: go on. */
function barrier(action, maxOpen) {
  const why = policy.suggest(ACTIONS.get(action));
  if (why) return why;
  if (openOwn().length >= maxOpen) return 'room';
  return null;
}

/**
 * @param {{ action: string, params: object, observationId: string, origin: object (a text), maxOpen: number,
 *   actor?: object|null (policy.admin() of a person who asked for it on the observation), alive: () => boolean }} o
 * → the plan; throws PlanError (its code says why not)
 */
async function suggest(o) {
  const action = ACTIONS.get(o.action);
  const check = () => {
    if (!o.alive()) throw new PlanError('off');
    const why = o.actor ? policy.suggest(action) : barrier(o.action, o.maxOpen);
    if (why) throw new PlanError(why);
    // asked for by a person: their room, as for a plan of a conversation
    if (o.actor) propose.checkRoom(o.actor.id);
  };
  check();
  const step = await propose.build(action, o.params, { hosts: [], now: Date.now(), planId: null, n: 0, label: '' });
  check(); // the preliminary check took a while
  if (o.actor) return propose.save({ actor: o.actor, trigger: 'watch', tainted: false, host: null, conversationId: null, runId: null, session: null, observationId: o.observationId, origin: o.origin }, [step]);
  const now = Date.now();
  const plan = store.create({ trigger: 'watch', tainted: false, requestedBy: null, requestedName: null, observationId: o.observationId, origin: o.origin, expiresAt: now + settings.get().validHours * 3600000 }, [step], now);
  store.experienced(step.action, 'proposed', 'watch');
  live.emit(plan.id, 'created');
  notices.log('assistant_plan_created', 'AI assistant: plan with 1 step proposed by itself', { planId: plan.id, observationId: o.observationId, trigger: 'watch', tainted: false, actions: [step.action] });
  return plan;
}

module.exports = { suggest, barrier, openOwn };
