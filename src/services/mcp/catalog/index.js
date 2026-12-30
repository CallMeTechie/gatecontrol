'use strict';

// The catalogue: every administration endpoint Claude Code can name (docs/feature-mcp.md). Part C: what only looks.
// A row of reads/<area>.js:
//
//   id: { route, effect: 'read' | 'personal', de, en, query?, out }
//
//   query    the parameters behind „?“ it may send: { name: 'int' | 'text' | [allowed values] }
//   out      what of the answer goes to the model (shape.js) — written by hand, nothing passes by itself
//
// Changing endpoints nobody has looked at yet stand in pending.json, everything else in exceptions.js.

const { McpError } = require('../errors');

const FILES = ['network', 'services', 'people', 'operation', 'settings'];
const QUERY_MAX = 200;

/** ':id' of a route → the parameter the model fills in. */
const pathParams = (route) => [...route.matchAll(/:(\w+)/g)].map((m) => m[1]);

function build() {
  const out = new Map();
  for (const f of FILES) {
    for (const [id, e] of Object.entries(require(`./reads/${f}`))) {
      if (out.has(id)) throw new Error(`mcp catalogue: ${id} twice`);
      if (!/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(id) || !/^GET \/[\w./:-]+$/.test(e.route) || !['read', 'personal'].includes(e.effect) || !e.de || !e.en || !e.out) throw new Error(`mcp catalogue: ${id} is incomplete`);
      out.set(id, Object.freeze({ id, area: e.effect === 'personal' ? 'personal' : 'read', always: false, query: {}, ...e, path: Object.freeze(pathParams(e.route)) }));
    }
  }
  return out;
}

let entries = null;
const all = () => { if (!entries) entries = build(); return entries; };
const get = (id) => (typeof id === 'string' ? all().get(id) || null : null);

/** JSON schema of the parameters of an entry; unknown ones are refused. */
function schemaOf(e) {
  const properties = {};
  for (const p of e.path) properties[p] = { type: ['string', 'integer'], description: `:${p}` };
  for (const [k, t] of Object.entries(e.query)) properties[k] = Array.isArray(t) ? { type: 'string', enum: t } : (t === 'int' ? { type: 'integer', minimum: 0 } : { type: 'string', maxLength: QUERY_MAX });
  return { type: 'object', properties, required: [...e.path], additionalProperties: false };
}

/** What the model sent → { params, query }. Throws McpError 'params' with the field. */
function parse(e, given) {
  const g = given === undefined || given === null ? {} : given;
  const bad = (field) => new McpError('params', { field });
  if (typeof g !== 'object' || Array.isArray(g)) throw bad('params');
  for (const k of Object.keys(g)) if (!e.path.includes(k) && !Object.hasOwn(e.query, k)) throw bad(k);
  const params = {};
  for (const p of e.path) {
    if (!Object.hasOwn(g, p) || !['string', 'number'].includes(typeof g[p]) || g[p] === '') throw bad(p);
    params[p] = g[p];
  }
  const query = {};
  for (const [k, t] of Object.entries(e.query)) {
    if (!Object.hasOwn(g, k) || g[k] === null) continue;
    const v = g[k];
    if (Array.isArray(t) ? !t.includes(v) : (t === 'int' ? !Number.isSafeInteger(v) || v < 0 : typeof v !== 'string' || v.length > QUERY_MAX)) throw bad(k);
    query[k] = v;
  }
  return { params, query };
}

module.exports = { all, get, parse, schemaOf };
