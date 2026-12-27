'use strict';

// Shared by the tools: the gateway a call means, times, codes.
//
// Everything somebody else wrote goes through ctx (context.js) before a tool puts it into its result:
//   ctx.name(v)      a name of a device, room or gateway
//   ctx.person(id)   an account by its number
//   ctx.text(v, max) any other text: replaced first, cut afterwards
//   ctx.version(v)   a version
// Text of a plugin's package goes through ctx.plugin(signature, v, max), text that
// is the same in every GateControl through ctx.fixed(v, max). Everything else in a result is written in the tool itself.

const { getDb } = require('../../../db/connection');
const text = require('../../notify/text');

function toolError(code, message) { return new (require('./index').ToolError)(code, message); }

const GATEWAY_INPUT = Object.freeze({ type: 'integer', minimum: 1, description: 'Nummer des Gateways aus gateways_list. Weglassen, wenn es nur eines gibt.' });

function gateways() {
  return getDb().prepare(`SELECT p.id, p.name, gm.last_seen_at, gm.last_health, gm.platform FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id
    WHERE p.peer_type = 'gateway' AND p.enabled = 1 ORDER BY p.name COLLATE NOCASE, p.id`).all();
}

/** The gateway of a call (shown: its real name, for the label of the step only): by its number, the only one, else an error that names the choices. */
function pickGateway(id, ctx) {
  const list = gateways();
  const hit = id == null ? (list.length === 1 ? list[0] : null) : list.find((g) => g.id === id);
  if (hit) return { id: hit.id, name: ctx.name(hit.name), shown: hit.name };
  if (!list.length) throw toolError('not_found', 'Es gibt kein Gateway.');
  throw toolError('not_found', `Gateway-Nummer angeben: ${list.slice(0, 40).map((g) => `${g.id} = ${ctx.name(g.name)}`).join(', ')}`);
}

/** Any time value of the services → '2026-12-27 14:15' in the server's time zone, null without one. */
function when(v) {
  if (v == null || v === '' || v === 0) return null;
  let d;
  if (typeof v === 'number') d = new Date(v < 1e11 ? v * 1000 : v);
  else {
    const s = String(v);
    d = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(' ', 'T')}Z` : s);
  }
  if (Number.isNaN(d.getTime())) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** A code of a service in the words of the portal, else the code. */
function say(lang, key, fallback, params) {
  return text.has(lang, key) ? text.t(lang, key, params) : fallback;
}

/** Only known words pass; anything a device invented becomes null. */
function code(v) { return typeof v === 'string' && /^[a-z][a-z0-9_-]{0,40}$/i.test(v) ? v : null; }
/**
 * Two or three numbers, after a dash only rc, beta, alpha or dev with numbers: no room for a word. Four numbers could be an
 * address; no field handed on here has such versions (deCONZ and firmware versions are not passed on).
 */
function version(v) { return typeof v === 'string' && /^\d{1,4}\.\d{1,5}(?:\.\d{1,6})?(?:-(?:rc|beta|alpha|dev)(?:[.-]?\d{1,6}){0,2})?$/.test(v) ? v : null; }

// "none" would read as "there is none": the filter only knows what the model sees
const FILTER_EMPTY = 'Mit diesem Filter nichts gefunden. Das heißt nicht, dass es nichts gibt: ohne filter erneut abfragen.';

module.exports = { toolError, FILTER_EMPTY, GATEWAY_INPUT, gateways, pickGateway, when, say, code, version };
