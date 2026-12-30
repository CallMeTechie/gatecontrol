'use strict';

// The directory of what a plan can hold (docs/feature-ki-assistent-plaene.md
// "Aktionsverzeichnis"). Nothing else can be proposed, approved or run.
//
//   resolve(args, targets)             the words of the model → fixed params (numbers), only when proposed
//   prepare(params, env)               may it be done now? → { key, texts }; throws PlanError
//   read(params)                       the place as it is, synchronous: compared with the plan before the step
//   apply(params, env)                 through the service the portal uses → what verify and undo need
//   reached(params, state, { applied, since })  does the place look like the plan wanted?
//   verify(params, applied, env)       did it really work? → a text; throws PlanError
//   undo(params, before, applied, env) this one change back
//
//   Optional: mark(params) what the step changes, for taking back; recheck(params, applied, env) the check once more; link(params)
//   card: only from a card a person filled in (assistant/setup/), never from the model; confirm: 'always' „Bist du es?“ in every login;
//   notes: apply() notes what it makes at once (env.note) — without a note it has made nothing. An action that waits before it writes calls
//   env.still() right before: may it still, is the place as in the plan? It throws, nothing is written then
//
//   held(params, applied): is its place being worked on right now? closeAgain, print: see closing.js
//   byHand(params, applied): why it cannot be taken back any more, and how a person does it
//   exposed(params, applied): the address that stands open right now without anything in front, null when none
//   publishes(params): the address it opens to the internet, named by the confirmation
//   needs: further areas that must be on as well
//
//   waits: the step needs the person at another computer (actions/plugin.js, actions/phones.js: human, look, live, used, shut)
//
//   env: { hosts, now, planId, n, label } — label: "KI-Assistent, freigegeben von …" for the entries of the services

const { AREAS } = require('../settings');

const FUNCTIONS = ['resolve', 'prepare', 'read', 'apply', 'reached', 'verify'];
const REVERSIBLE = ['yes', 'until', 'no', 'not_needed'];

function define(list) {
  const map = new Map();
  for (const a of list) {
    // 'high' needs typing the name first: there is no such way yet, so such an entry must not exist
    if (!AREAS.includes(a.area) || !['low', 'medium'].includes(a.risk) || !REVERSIBLE.includes(a.reversible)) throw new Error(`action ${a.id}: incomplete entry`);
    for (const f of FUNCTIONS) if (typeof a[f] !== 'function') throw new Error(`action ${a.id}: ${f} is missing`);
    if ((a.reversible === 'yes' || a.reversible === 'until') !== (typeof a.undo === 'function')) throw new Error(`action ${a.id}: undo`);
    if (a.needs !== undefined && !(Array.isArray(a.needs) && a.needs.every((x) => AREAS.includes(x)))) throw new Error(`action ${a.id}: needs`);
    if (a.confirm !== undefined && a.confirm !== 'always') throw new Error(`action ${a.id}: confirm`);
    if (map.has(a.id)) throw new Error(`action ${a.id}: twice`);
    map.set(a.id, Object.freeze(a));
  }
  return map;
}

const ACTIONS = define([...require('./checks'), ...require('./backups'), ...require('./problems'), ...require('./names'), ...require('./dns'), ...require('./routes'), ...require('./certificates'), ...require('./zigbee'), ...require('./webhosts'), ...require('./publish'), ...require('./phones')]);

const plugin = require('./plugin');
const get = (id) => (typeof id === 'string' ? ACTIONS.get(id) || plugin.get(id) : null);
/** The built-in ones and what plugins offer right now. */
const all = () => [...ACTIONS.values(), ...plugin.offered()];

module.exports = { ACTIONS, define, get, all };
