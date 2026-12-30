'use strict';

// The functions an access can name (docs/feature-mcp.md „Stufe einer Funktion“). Empty until the catalogue comes
// (part C): then every administration endpoint has an entry here. An entry:
//
//   id, effect, area, always, why, locked  what stage.js decides by; `always: false` needs `why`
//   prepare(params, ctx)  checks the parameters (McpError 'params' with the field; unknown fields refused), changes
//                         nothing → { params, target, before, effect?, texts: { title, lines, warnings } }. Called when a
//                         request is laid out and again right before the step: `before` has to be the same.
//                         target: what it is about, as a word that stays the same ('route:12').
//                         texts are { key, params } of i18n, written by GateControl, never by the model
//   apply(params, ctx)    does it → result for the model (without secrets)
//   secret                the parameters hold a secret: stored encrypted, deleted afterwards
//
// ctx: { access, userId, requestId }

// part of what is confirmed: after an update an open request is laid out anew, its sentences may read differently now
const VERSION = `${require('../../../package.json').version}/0`;
const entries = new Map();

function get(id) { return typeof id === 'string' ? entries.get(id) || null : null; }

module.exports = {
  VERSION, get,
  _setForTest: (list) => { if (process.env.NODE_ENV === 'test') { entries.clear(); for (const e of list) entries.set(e.id, Object.freeze({ ...e })); } },
};
