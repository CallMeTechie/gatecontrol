'use strict';

// The catalogue: every administration endpoint Claude Code can name (docs/feature-mcp.md). Part C: what only looks.
// A row of reads/<area>.js:
//
//   id: { route, effect: 'read' | 'personal', de, en, query?, out }
//
//   query    the parameters behind „?“ it may send: { name: 'int' | 'word' | 'time' | 'cursor' | [allowed values] }. Each only
//            sorts out by what the answer shows, or it is an oracle: „is there an entry with …?“ reads what is hidden
//   find     the list of the answer `q` looks through, after it was cleaned (../read.js), never the endpoint
//   fixed    what is always sent, unless the model chose from the same list
//   rows     { list or object: (row, params) => boolean | row } rows that do not belong to this function, or with something taken out
//   kind     of a personal one: what the person allows for a while (../personal.js). Without it nobody gets it: closed
//   called   lists of devices at home: their `name` is only there while the person allows „home“ (../read.js)
//   from     (given, who) => body  a personal one answers from there instead of the endpoint: only what is hers or nobody's
//   mine     (body, who, given) => body  the same with the answer of the endpoint
//   out      what of the answer goes to the model (shape.js) — written by hand, nothing passes by itself
//
// Changing endpoints nobody has looked at yet stand in pending.json, everything else in exceptions.js.

const { McpError } = require('../errors');

const FILES = ['network', 'services', 'people', 'operation', 'settings'];
const QUERY_MAX = 200;
/** What else a parameter may look like. */
const WORDS = Object.freeze({
  word: /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/,
  time: /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$|^\d{10,13}$/,
  cursor: /^[A-Za-z0-9_|:.=-]{1,120}$/,
});
/** ':id' is a number; a plugin has a name. */
const SLUG = /^[a-z][a-z0-9-]{1,63}$/;
const idKind = (route, name) => (name === 'pluginId' || /^GET \/(?:plugins|plugin-catalog)\//.test(route) ? 'slug' : 'number');

/** ':id' of a route → the parameter the model fills in. */
const pathParams = (route) => [...route.matchAll(/:(\w+)/g)].map((m) => m[1]);

function build() {
  const out = new Map();
  for (const f of FILES) {
    for (const [id, e] of Object.entries(require(`./reads/${f}`))) {
      if (out.has(id)) throw new Error(`mcp catalogue: ${id} twice`);
      if (!/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(id) || !/^GET \/[\w./:-]+$/.test(e.route) || !['read', 'personal'].includes(e.effect) || !e.de || !e.en || !e.out || (e.kind !== undefined && (e.effect !== 'personal' || !(e.from || e.mine || e.nobodys)))) throw new Error(`mcp catalogue: ${id} is incomplete`);
      out.set(id, Object.freeze({ id, area: e.effect === 'personal' ? 'personal' : 'read', always: false, kind: null, ...(e.effect === 'personal' && !e.kind ? { locked: true } : {}), query: {}, fixed: {}, find: null, rows: {}, ...e, path: Object.freeze(pathParams(e.route)) }));
    }
  }
  return out;
}

let entries = null;
const all = () => { if (!entries) entries = build(); return entries; };
const get = (id) => (typeof id === 'string' ? all().get(id) || null : null);

/**
 * Words that stand in the place of ':id' in another endpoint: „history“ as the name of a plugin would call
 * GET /plugins/history. Numbers cannot do that.
 */
let neighbours = null;
function isNeighbour(route, name, value) {
  if (!neighbours) {
    const { OTHER } = require('./exceptions');
    neighbours = [...[...all().values()].map((e) => e.route), ...require('./pending.json'), ...Object.values(OTHER).flat()].map((r) => r.split(' ')[1].split('/'));
  }
  const parts = route.split(' ')[1].split('/');
  const i = parts.indexOf(`:${name}`);
  return neighbours.some((p) => p[i] === value && parts.slice(0, i).every((x, n) => x === p[n]));
}

/** JSON schema of the parameters of an entry; unknown ones are refused. */
function schemaOf(e) {
  const properties = {};
  for (const p of e.path) properties[p] = idKind(e.route, p) === 'slug' ? { type: 'string', pattern: SLUG.source } : { type: 'integer', minimum: 1 };
  for (const [k, t] of Object.entries(e.query)) properties[k] = Array.isArray(t) ? { type: 'string', enum: t } : (t === 'int' ? { type: 'integer', minimum: 0 } : { type: 'string', pattern: WORDS[t].source });
  if (e.find) properties.q = { type: 'string', maxLength: QUERY_MAX, description: `Only rows of "${e.find}" in which this text stands. It looks through what this one answer shows, not further back: go on with the next page.` };
  return { type: 'object', properties, required: [...e.path], additionalProperties: false };
}

/** What the model sent → { params, query, q }. Throws McpError 'params' with the field. */
function parse(e, given) {
  const g = given === undefined || given === null ? {} : given;
  const bad = (field) => new McpError('params', { field });
  if (typeof g !== 'object' || Array.isArray(g)) throw bad('params');
  for (const k of Object.keys(g)) if (!e.path.includes(k) && !Object.hasOwn(e.query, k) && !(k === 'q' && e.find)) throw bad(k);
  const params = {};
  for (const p of e.path) {
    const v = Object.hasOwn(g, p) ? g[p] : null;
    if (idKind(e.route, p) === 'slug' ? typeof v !== 'string' || !SLUG.test(v) || isNeighbour(e.route, p, v) : !(/^[1-9]\d{0,14}$/.test(typeof v === 'number' || typeof v === 'string' ? String(v) : ''))) throw bad(p);
    params[p] = v;
  }
  const query = {};
  for (const [k, t] of Object.entries(e.query)) {
    if (!Object.hasOwn(g, k) || g[k] === null) continue;
    const v = g[k];
    if (Array.isArray(t) ? !t.includes(v) : (t === 'int' ? !Number.isSafeInteger(v) || v < 0 : typeof v !== 'string' || !WORDS[t].test(v))) throw bad(k);
    query[k] = v;
  }
  let q = null;
  if (e.find && Object.hasOwn(g, 'q') && g.q !== null) {
    if (typeof g.q !== 'string' || !g.q.trim() || g.q.length > QUERY_MAX) throw bad('q');
    q = g.q.trim();
  }
  return { params, query: { ...e.fixed, ...query }, q };
}

module.exports = { all, get, parse, schemaOf };
