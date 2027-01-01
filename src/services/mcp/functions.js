'use strict';

// The changing functions an access can name (docs/feature-mcp.md „Stufe einer Funktion“), from catalog/changes. An entry:
//
//   id, effect, area, always, why, locked  what stage.js decides by; `always: false` needs `why`
//   prepare(params, ctx)  checks the parameters (McpError 'params' with the field; unknown fields refused), changes
//                         nothing → { params, target, before, effect?, always?, undo?, texts: { title, lines, warnings } }. Called when a
//                         request is laid out and again right before the step: `before` has to be the same.
//                         target: what it is about, as a word that stays the same ('route:12').
//                         texts are { key, params } of i18n, written by GateControl, never by the model
//   state(params, ctx)    how the place is now, as in `before`; needed for taking back
//   apply(params, ctx)    does it → result for the model (without secrets)
//   secret                the parameters hold a secret: stored encrypted, deleted afterwards
//
// ctx: { access, userId, requestId }

// part of what is confirmed: after an update an open request is laid out anew, its sentences may read differently now
const VERSION = `${require('../../../package.json').version}/2`;
const entries = new Map();

function get(id) { return typeof id === 'string' ? entries.get(id) || require('./catalog/changes').get(id) : null; }

/**
 * What Claude does without a question when an area is „alone“, as words that change when one is added or does more than
 * before (`rev` of the entry). An access is „alone“ only for what stood here when the person confirmed it.
 */
const OWN = { vpn_own: 'vpn_own' };
// what needs a right nobody can give yet does not run alone yet either: it is asked about when it begins to
const waits = (f) => [f.right, f.aloneWith].some((a) => a && !Object.hasOwn(require('./stage').USABLE, a));
const loosened = (area) => [...require('./catalog/changes').all().values(), ...entries.values()].filter((f) => f.area === area && f.always === false && f.effect === (OWN[area] || 'change') && !waits(f)).map((f) => `${f.id}@${f.rev || 1}`).sort();

module.exports = {
  VERSION, get, loosened,
  _setForTest: (list) => { if (process.env.NODE_ENV === 'test') { entries.clear(); for (const e of list) entries.set(e.id, Object.freeze({ ...e })); } },
};
