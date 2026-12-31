'use strict';

// What Claude Code can change (docs/feature-mcp.md „Stufe einer Funktion“), one file per area. An entry is written by
// hand; from it come the function (../../functions.js) and the schema the model reads:
//
//   route    'PUT /peers/:id' the endpoint that does it, with its own checks, licence and rights (../../dispatch.js)
//   partial  this endpoint can do more than the entry: it stays in pending.json until the rest is described, too
//   de, en   title      area, effect, always, why   ../../stage.js; `always: false` needs `why`
//   params   { name: { type: 'id' | 'int' | 'boolean' | 'text' | 'choice', min?, max?, of?, optional?, say } }
//   state(params, ctx)       how the place is now: everything the person is shown and everything that decides. McpError not_found
//   plan(params, now, ctx)   → { target, lines, did, warnings?, effect?, always?, undo? } — nothing is changed here
//                            lines: [[word of mcp.line.*, value or { word of mcp.word.* }, 'warn'?]]; undo: { function, params } leads back
//                            did: [word of mcp.did.*, { values of its .sum }], for the log; mcp.ask.* is the title it is asked with
//   call(params, now)        → { params, body } for the endpoint
//   run(params, now, ctx)    instead of call, when it takes several steps; ctx.call(route, { params, body }) is an endpoint
//   clean(params)            the same in one spelling, throws McpError params
//   withLogin(params)        the same with a login in front, null when it has one or needs none
//   deletes, rev             ../../brake.js; ../../functions.js loosened()
//   out(body)                → what the model gets, named by hand
//
// Texts come from here and from what GateControl has stored, never from the model alone: a value it sent stands behind a
// word that says what it is.

const { McpError } = require('../../errors');

const FILES = ['devices', 'web'];
// control, direction and invisible characters: they could make a text look like another one
const HIDDEN_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}]/gu;

/** A value as the person sees it. Nothing that decides is ever cut off: what is too long is refused in params. */
const shown = (v) => String(v ?? '').toWellFormed().replace(HIDDEN_RE, '\ufffd');

/** What the model sent, checked. A field nobody named is a mistake, not passed on. */
function parse(entry, given) {
  const g = given === undefined || given === null ? {} : given;
  const bad = (field, reason) => new McpError('params', { field, ...(reason ? { reason } : {}) });
  if (typeof g !== 'object' || Array.isArray(g)) throw bad('params');
  for (const k of Object.keys(g)) if (!Object.hasOwn(entry.params, k)) throw bad(k.slice(0, 50), 'unknown');
  const out = {};
  for (const [k, t] of Object.entries(entry.params)) {
    const v = Object.hasOwn(g, k) ? g[k] : undefined;
    if (v === undefined || v === null) { if (t.optional) continue; throw bad(k, 'missing'); }
    if (t.type === 'id' || t.type === 'int' ? !Number.isSafeInteger(v) || v < (t.min || 1) || v > (t.max || Number.MAX_SAFE_INTEGER)
      : (t.type === 'boolean' ? typeof v !== 'boolean'
        : (t.type === 'choice' ? !t.of.includes(v)
          // a text with a hidden character is refused: what is shown has to be what is written
          : typeof v !== 'string' || v.length > t.max || !v.isWellFormed() || v.search(HIDDEN_RE) >= 0))) throw bad(k);
    out[k] = t.type === 'text' ? v.trim() : v;
  }
  return entry.clean ? entry.clean(out) : out;
}

const TYPE = { int: (t) => ({ type: 'integer', minimum: t.min || 1, ...(t.max ? { maximum: t.max } : {}), description: t.say }), id: (t) => ({ type: 'integer', minimum: 1, description: t.say }), boolean: (t) => ({ type: 'boolean', description: t.say }), text: (t) => ({ type: 'string', maxLength: t.max, description: t.say }), choice: (t) => ({ type: 'string', enum: [...t.of], description: t.say }) };
const schemaOf = (entry) => ({
  type: 'object', properties: Object.fromEntries(Object.entries(entry.params).map(([k, t]) => [k, TYPE[t.type](t)])), required: Object.keys(entry.params).filter((k) => !entry.params[k].optional), additionalProperties: false,
});

function functionOf(id, e) {
  return Object.freeze({
    ...e, id,
    state: async (p, ctx) => e.state(parse(e, p), ctx),
    async prepare(given, ctx) {
      const params = parse(e, given);
      const now = await e.state(params, ctx);
      const r = await e.plan(params, now, ctx);
      return {
        params, before: now, target: r.target, effect: r.effect, always: r.always, undo: r.undo || null,
        texts: { title: { key: `mcp.ask.${r.did[0]}`, params: {} }, lines: r.lines.map(([word, value, kind]) => ({ key: `mcp.line.${word}`, params: value !== null && typeof value === 'object' ? { ...value, word: `mcp.word.${value.word}` } : { value: shown(value) }, ...(kind ? { kind } : {}) })), warnings: (r.warnings || []).map((w) => ({ key: `mcp.warn.${w}`, params: {} })),
          did: { key: `mcp.did.${r.did[0]}`, params: {} }, sum: { key: `mcp.did.${r.did[0]}.sum`, params: Object.fromEntries(Object.entries(r.did[1]).map(([k, v]) => [k, shown(v)])) } },
      };
    },
    async apply(params, ctx) {
      const now = await e.state(params, ctx);
      const call = async (route, given) => {
        const r = await require('../../dispatch').call(route, given, { accessId: ctx.access.id, userId: ctx.userId, requestId: ctx.requestId });
        if (r.status >= 200 && r.status <= 299 && r.body && r.body.ok === true) return r.body;
        // the text of the error stays here: it may quote what is stored
        if (r.status === 403 && r.body && r.body.feature) throw new McpError('license_limit');
        const reason = r.body && typeof r.body.code === 'string' && /^[A-Za-z_]{1,60}$/.test(r.body.code) ? r.body.code : null;
        throw new McpError('failed', { status: r.status, ...(reason ? { reason } : {}) });
      };
      return e.run ? e.run(params, now, { ...ctx, call }) : e.out(await call(e.route, e.call(params, now)));
    },
  });
}

let built = null;
function all() {
  if (built) return built;
  const out = new Map();
  for (const f of FILES) {
    for (const [id, e] of Object.entries(require(`./${f}`))) {
      if (out.has(id)) throw new Error(`mcp catalogue: ${id} is there twice`);
      if (!/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(id) || !/^(?:POST|PUT|PATCH|DELETE) \/[\w./:-]+$/.test(e.route) || !e.de || !e.en || !e.area || !e.effect || (e.always === false && !e.why)) throw new Error(`mcp catalogue: ${id} is incomplete`);
      out.set(id, functionOf(id, e));
    }
  }
  built = out;
  return out;
}
const get = (id) => (typeof id === 'string' ? all().get(id) || null : null);

module.exports = { all, get, parse, schemaOf, shown };
