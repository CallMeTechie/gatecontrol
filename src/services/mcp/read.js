'use strict';

// Looking something up for Claude Code: stage, the real endpoint, and of its answer only what the catalogue names.

const catalog = require('./catalog');
const dispatch = require('./dispatch');
const stage = require('./stage');
const store = require('./store');
const accesses = require('./accesses');
const reads = require('./reads');
const slots = require('./slots');
const { shape } = require('./shape');
const { McpError } = require('./errors');
const logger = require('../../utils/logger');

/** The entry, when this access may read it alone and with these parameters. Throws like read(). */
function allowed(accessId, id, params) {
  const access = store.access(accessId);
  const why = accesses.problemOf(access);
  if (why) throw new McpError(why === 'stopped' ? 'stopped' : 'no_access');
  const e = catalog.get(id);
  if (!e) throw new McpError('unknown_function', { function: String(id).slice(0, 100) });
  const may = stage.stageOf(e, accesses.areasOf(access));
  if (may !== 'alone') throw new McpError(may === 'ask' ? 'ask' : 'refused', { function: e.id });
  catalog.parse(e, params); // a mistake in the parameters is not counted
  return { e, access };
}

/**
 * → { function, result, hidden } — hidden: names of fields that are there and not shown. Throws McpError: no_access,
 * stopped, unknown_function, refused, ask (this access has to ask for it: goes the way of a request), params, not_found,
 * failed. The text of an error of the endpoint stays here: it may quote what was sent or stored.
 */
async function read(accessId, id, params, { ip = null, lang = 'de' } = {}) {
  const { e, access } = allowed(accessId, id, params);
  return run(e, params, { accessId, userId: access.owner_user_id, ip, lang }, () => reads.count(accessId, e.id));
}

/** The values of a row as one text, without the names of its fields. */
const shown = (x) => (x !== null && typeof x === 'object' ? Object.values(x).map(shown).join(' ') : String(x)).toLowerCase();

/** Without asking anybody: read() above, and later a confirmed request. */
async function run(e, params, who, count = () => {}) {
  const { q, ...given } = catalog.parse(e, params);
  const free = await slots.place(who.accessId);
  let call;
  // counted only now: whoever was told „busy“ has not looked anything up
  try { count(); call = dispatch.call(e.route, given, who, free); } catch (x) { free(); throw x; }
  const r = await call;
  if (r.status === 404) throw new McpError('not_found', { function: e.id });
  if (r.status < 200 || r.status > 299 || !r.body) {
    logger.warn({ function: e.id, status: r.status, code: r.body && r.body.code }, 'mcp: function not answered');
    throw new McpError(r.status === 400 ? 'params' : 'failed', { function: e.id, status: r.status, ...(typeof (r.body && r.body.code) === 'string' && /^[A-Za-z_]{1,60}$/.test(r.body.code) ? { reason: r.body.code } : {}) });
  }
  const rest = Array.isArray(r.body) ? r.body : { ...r.body };
  delete rest.ok;
  const one = (x, keep) => { const y = x && typeof x === 'object' && keep(x, given.params || {}); return y === true ? x : y || null; };
  for (const [k, keep] of Object.entries(e.rows)) if (rest[k] !== null && typeof rest[k] === 'object') rest[k] = Array.isArray(rest[k]) ? rest[k].map((x) => one(x, keep)).filter(Boolean) : one(rest[k], keep);
  const { value, hidden } = shape(rest, e.out);
  // only now, in what the model sees anyway: a search in the raw rows would answer „is there one with …?“ about the rest
  if (q !== null && value && Array.isArray(value[e.find])) {
    const words = q.toLowerCase();
    value.searched = value[e.find].length;
    value[e.find] = value[e.find].filter((x) => shown(x).includes(words));
  }
  return { function: e.id, result: value, hidden: [...new Set([...hidden])].sort() };
}

module.exports = { read, run, allowed };
