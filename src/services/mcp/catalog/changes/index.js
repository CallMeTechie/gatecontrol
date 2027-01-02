'use strict';

// What Claude Code can change (docs/feature-mcp.md „Stufe einer Funktion“), one file per area. An entry is written by
// hand; from it come the function (../../functions.js) and the schema the model reads:
//
//   route    'PUT /peers/:id' the endpoint that does it, with its own checks, licence and rights (../../dispatch.js)
//   partial  this endpoint can do more than the entry: it stays in pending.json until the rest is described, too
//   de, en   title      area, effect, always, why   ../../stage.js; `always: false` needs `why`
//   params   { name: { type: 'id' | 'int' | 'boolean' | 'text' | 'choice', min?, max?, of?, optional?, say } }
//   state(params, ctx)       how the place is now: everything the person is shown and everything that
//                            decides, with a sum over the whole row and what hangs on it (place.js). McpError not_found.
//                            The function that leads back has the same state for the same place: they are compared
//   plan(params, now, ctx)   → (warnings: words of mcp.warn.*, or [word, { values }])
//                            → { target, lines, did, warnings?, effect?, always?, undo? } — nothing is changed here
//                            lines: [[word of mcp.line.*, value (valueOf), 'warn'?]]; a device always as
//                            { device: names.deviceOf(id) }, so that a name Claude gave it stands beside the old one undo: { function, params } leads back
//                            claims: ['name:…'] what two steps of one request must not both take
//                            did: [word of mcp.did.*, { values of its .sum }], for the log; mcp.ask.* is the title it is asked with
//   call(params, now)        → { params, body, bare? } for the endpoint; bare: it answers with the thing itself, or with nothing (204), without `ok`
//   run(params, now, ctx)    instead of call, when it takes several steps; ctx.call(route, { params, body }) is an endpoint
//   clean(params, ctx)       the same in one spelling, throws McpError params. ctx.undo: it leads back, take it as it is
//   notFrom(params)          numbers of devices nobody may confirm it from: it would cut off their own way back
//   notes(params, { access, who })  what is true for whoever looks right now, as words of mcp.warn.*; shown, not confirmed;
//                            [word, { values }] when it says something about a value
//   behindSignIn(params)        the same with a login in front, null when it has one or needs none
//   reached(params, now, before, { access })  does the place hold what the step wanted? Asked when its answer came too late: without a
//                            yes nobody can say whose change is there, and it cannot be taken back. Needed with `undo`
//   slow(params)             it waits for something outside (a certificate): others go on meanwhile, its place stays taken
//   trial                    a place of netTrial.js (of a gateway: params.gateway says which): it counts for three minutes and goes back unless the person keeps it. Alone in its request
//   opens (from plan)        it touches an address on the internet although it is about something else (behind.js openOf): for Claude in the
//                            cloud that is `outward` and stands alone
//   unprotects (from plan)   in this case it takes protection away: not for Claude in the cloud
//   single (from plan)       it opens something to the internet: nothing else in its request, not even another opening
//   isOver(params, accessId)  what it made ended by itself: nothing to take back
//   patience                 how long the endpoint may take (ms), longer than what it waits for itself; else TIMEOUT_MS of dispatch.js
//   unseen(error)            it did not work, and state() cannot show what it left behind (error null: nobody knows why):
//                            true → „bitte nachsehen“ instead of „as before“
//   facts(result)            → lines like those of plan(): what it found out, for the page of the request once it is done
//   private                  { 'mcp.line.x': 'mcp.word.y' }: lines only the person of the request reads; for everybody else the word stands there
//   outcome(result)          → { did?, sum? } other words for the log, when less came of it than `did` says
//   right                    a kind of what is personal (../../personal.js) the person has to have allowed when it is laid out
//                            („home“: it would say who is at home). Until then every call answers the same (clean)
//   closed                   described, but not to be had: what it answers would say who is at home, allowed or not
//   timed                    why it may run without a question during access for a while (../../grants.js), in the cases in which
//                            plan() says `timed: true`
//   aloneWith                the same only for running alone: without it, it asks
//   deletes, rev             ../../brake.js; ../../functions.js loosened()
//   out(body)                → what the model gets, named by hand
//
// Texts come from here and from what GateControl has stored, never from the model alone: a value it sent stands behind a
// word that says what it is.

const { McpError } = require('../../errors');
const plain = require('../../plain');

const FILES = ['devices', 'gateways', 'web', 'addresses', 'hosts', 'entrance', 'network', 'home', 'filter', 'household', 'uplink', 'dhcp', 'house', 'wlan', 'pools', 'updates', 'backups', 'radio'];
/** A value as the person sees it. Nothing that decides is ever cut off: what is too long is refused in params. */
const { shown } = plain;

/** What the model sent, checked. A field nobody named is a mistake, not passed on. */
function parse(entry, given, ctx = null) {
  const g = given === undefined || given === null ? {} : given;
  const bad = (field, reason) => new McpError('params', { field, ...(reason ? { reason } : {}) });
  if (typeof g !== 'object' || Array.isArray(g)) throw bad('params');
  for (const k of Object.keys(g)) if (!Object.hasOwn(entry.params, k)) throw bad(k.slice(0, 50), 'unknown');
  const out = {};
  for (const [k, t] of Object.entries(entry.params)) {
    const v = Object.hasOwn(g, k) ? g[k] : undefined;
    if (v === undefined || v === null) { if (t.optional) continue; throw bad(k, 'missing'); }
    if (t.type === 'id' || t.type === 'int' ? !Number.isSafeInteger(v) || v < (t.min ?? 1) || v > (t.max || Number.MAX_SAFE_INTEGER)
      : (t.type === 'boolean' ? typeof v !== 'boolean'
        : (t.type === 'choice' ? !t.of.includes(v)
          // a text with a hidden character is refused: what is shown has to be what is written
          : typeof v !== 'string' || v.length > t.max || !v.isWellFormed() || plain.has(v)))) throw bad(k);
    out[k] = t.type === 'text' ? v.trim() : v;
  }
  return entry.clean ? entry.clean(out, ctx) : out;
}

const TYPE = { int: (t) => ({ type: 'integer', minimum: t.min ?? 1, ...(t.max ? { maximum: t.max } : {}), description: t.say }), id: (t) => ({ type: 'integer', minimum: 1, description: t.say }), boolean: (t) => ({ type: 'boolean', description: t.say }), text: (t) => ({ type: 'string', maxLength: t.max, description: t.say }), choice: (t) => ({ type: 'string', enum: [...t.of], description: t.say }) };
const schemaOf = (entry) => ({
  type: 'object', properties: Object.fromEntries(Object.entries(entry.params).map(([k, t]) => [k, TYPE[t.type](t)])), required: Object.keys(entry.params).filter((k) => !entry.params[k].optional), additionalProperties: false,
});

/** 'text' | { word, n?, to?, days?: [1 = Monday], what?: [words mcp.word.what_*] } one of ours | { device: names.deviceOf(id), rest? } */
function valueOf(v) {
  if (v === null || typeof v !== 'object') return { value: shown(v) };
  // zone: shown by the clocks of that time zone, not by those of whoever looks
  const at = { ...(v.at ? { at: v.at } : {}), ...(v.zone ? { zone: shown(v.zone) } : {}) };
  if (v.word) return { word: `mcp.word.${v.word}`, ...at, ...(v.n === undefined ? {} : { n: v.n }), ...(v.to === undefined ? {} : { to: shown(v.to) }), ...(v.counts ? Object.fromEntries(Object.entries(v.counts).map(([k, n]) => [k, Number(n) || 0])) : {}), ...(v.days ? { days: v.days.join(',') } : {}), ...(v.what ? { what: v.what.join(',') } : {}) };
  const d = v.device;
  return { value: shown(d.name), ...(v.rest ? { rest: shown(v.rest) } : {}), ...(v.owner === undefined ? {} : { owner: v.owner }), ...(d.was ? { was: shown(d.was), since: new Date(d.since).toISOString() } : {}) };
}

/** Saves it on trial and waits until it is kept. ctx.begun(trial): the three minutes run. Throws trial_* when it did not stay. */
async function onTrial(e, params, now, ctx, call) {
  const trials = require('../../../netTrial');
  let t;
  try {
    t = await trials.run({ place: e.trial, gateway: params.gateway ?? null, userId: ctx.userId, source: 'claude', begun: ctx.begun,
      // through only when nothing of the endpoint is at work any more
      change: async () => { try { await call(e.route, e.call(params, now)); } catch (x) { if (x.finished) { await x.finished; delete x.finished; } throw x; } } });
  } catch (x) {
    if (x instanceof trials.TrialError) throw new McpError({ trial_running: 'trial_running', changed: 'trial_changed' }[x.code] || 'trial_too_long', over(x.extra));
    throw x;
  }
  if (!t) throw new McpError('no_change');
  if (t.state === 'changed') throw new McpError('trial_changed');
  return kept(await trials.ended(t.id), e);
}
const ofGateway = (place) => !!require('../../../netTrial').PLACES[place].gateway;
/** How a trial ended (netTrial.js ended()) → the result for the model, or why it did not stay. */
function kept(end, e) {
  if (end && end.state === 'kept') return e.out({});
  if (end && end.code === 'person') throw new McpError('trial_returned_now');
  if (end && end.code === 'line_kept') throw new McpError('trial_line_kept');
  throw new McpError(end && ['changed', 'replaced'].includes(end.state) ? `trial_${end.state}` : 'trial_returned');
}

/** Is there a trial on already? Throws trial_running { until }. */
function free() { const t = require('../../../netTrial').running(); if (t) throw new McpError('trial_running', over(t)); }
const over = (t) => ({ ...(t.until ? { until: t.until } : {}), ...(t.waits ? { say: 'That one is put back only when the main line of a gateway works again. Nobody knows when; the person can end it on its page.' } : {}) });

const linesOf = (lines) => lines.map(([word, value, kind]) => ({ key: `mcp.line.${word}`, params: valueOf(value), ...(kind ? { kind } : {}) }));

function functionOf(id, e) {
  return Object.freeze({
    ...e, id,
    ...(e.facts ? { facts: (result) => linesOf(e.facts(result)) } : {}),
    state: async (p, ctx) => e.state(parse(e, p, ctx), ctx),
    async prepare(given, ctx) {
      const params = parse(e, given, ctx);
      // laid out now it would be confirmed for nothing; when it runs, run() of netTrial.js says it
      if (e.trial && !ctx.requestId) free();
      const now = await e.state(params, ctx);
      const r = await e.plan(params, now, ctx);
      return {
        params, before: now, target: r.target, effect: r.effect, always: r.always, timed: r.timed === true, single: r.single === true, opens: r.opens === true, unprotects: r.unprotects === true, claims: r.claims || [], undo: r.undo || null,
        texts: { title: { key: `mcp.ask.${r.did[0]}`, params: {} }, lines: linesOf(r.lines), warnings: [...(e.trial ? ['trial_first', ofGateway(e.trial) ? 'trial_gateway' : 'trial_device'] : []), ...(r.warnings || [])].map((w) => (Array.isArray(w) ? { key: `mcp.warn.${w[0]}`, params: Object.fromEntries(Object.entries(w[1]).map(([k, v]) => [k, shown(v)])) } : { key: `mcp.warn.${w}`, params: {} })),
          did: { key: `mcp.did.${r.did[0]}`, params: {} }, sum: { key: `mcp.did.${r.did[0]}.sum`, params: Object.fromEntries(Object.entries(r.did[1]).map(([k, v]) => [k, shown(v)])) } },
      };
    },
    async apply(params, ctx) {
      const now = await e.state(params, ctx);
      const call = async (route, given) => {
        // whatever an entry was written to do: nothing leads to what is locked (its limits, sign-ins, a new computer)
        const no = require('../exceptions').exceptionOf(route);
        if (no && no.locked) throw new McpError('refused');
        let through;
        const finished = new Promise((ok) => { through = ok; });
        let r;
        try { r = await require('../../dispatch').call(route, given, { accessId: ctx.access.id, userId: ctx.userId, requestId: ctx.requestId }, () => through(), e.patience); } catch (x) {
          // the endpoint may still be at work: nobody can say what holds (../../requests.js run)
          if (x instanceof McpError && ['timeout', 'too_large'].includes(x.code)) x.finished = finished;
          throw x;
        }
        if (r.status >= 200 && r.status <= 299 && ((r.body && r.body.ok === true) || (given.bare && (r.status === 204 || (r.body && typeof r.body === 'object' && r.body.ok !== false))))) return r.body;
        // refused and taken back, but the web server may still run it
        if (r.body && r.body.web_server === 'putting_back') throw new McpError('putting_back');
        // the text of the error stays here: it may quote what is stored
        if (r.status === 403 && r.body && r.body.feature) throw new McpError('license_limit');
        const reason = r.body && typeof r.body.code === 'string' && /^[A-Za-z_]{1,60}$/.test(r.body.code) ? r.body.code : null;
        throw new McpError('failed', { status: r.status, ...(reason ? { reason } : {}) });
      };
      if (e.trial) return onTrial(e, params, now, ctx, call);
      return e.run ? e.run(params, now, { ...ctx, call }) : e.out(await call(e.route, e.call(params, now)));
    },
  });
}

/** Throws for an entry with a right nobody can give (a name from before, a slip): it would be closed for good, or open. */
function rights(id, e) {
  const { KINDS } = require('../../personal');
  for (const k of ['right', 'aloneWith']) if (Object.hasOwn(e, k) && !KINDS.includes(e[k])) throw new Error(`mcp catalogue: ${id} needs a right that is not there: ${e[k]}`);
  if (e.area === 'personal' || e.effect === 'personal') throw new Error(`mcp catalogue: ${id} changes something, so it is not personal`);
}

let built = null;
function all() {
  if (built) return built;
  const out = new Map();
  for (const f of FILES) {
    for (const [id, e] of Object.entries(require(`./${f}`))) {
      if (out.has(id)) throw new Error(`mcp catalogue: ${id} is there twice`);
      if (!/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(id) || !/^(?:POST|PUT|PATCH|DELETE) \/[\w./:-]+$/.test(e.route) || !e.de || !e.en || !e.area || !e.effect || (e.always === false && !e.why)) throw new Error(`mcp catalogue: ${id} is incomplete`);
      rights(id, e);
      out.set(id, functionOf(id, e));
    }
  }
  built = out;
  return out;
}
const get = (id) => (typeof id === 'string' ? all().get(id) || null : null);

module.exports = { rights, kept, free, all, get, functionOf, parse, schemaOf, shown };
