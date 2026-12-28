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
    if (map.has(a.id)) throw new Error(`action ${a.id}: twice`);
    map.set(a.id, Object.freeze(a));
  }
  return map;
}

const ACTIONS = define([...require('./checks'), ...require('./backups'), ...require('./problems'), ...require('./names'), ...require('./dns'), ...require('./routes'), ...require('./certificates'), ...require('./zigbee')]);

const get = (id) => (typeof id === 'string' ? ACTIONS.get(id) || null : null);

module.exports = { ACTIONS, define, get };
