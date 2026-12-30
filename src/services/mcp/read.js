'use strict';

// Looking something up for Claude Code: stage, the real endpoint, and of its answer only what the catalogue names.

const catalog = require('./catalog');
const dispatch = require('./dispatch');
const stage = require('./stage');
const store = require('./store');
const accesses = require('./accesses');
const reads = require('./reads');
const { shape } = require('./shape');
const { McpError } = require('./errors');
const logger = require('../../utils/logger');

/**
 * → { function, result, hidden } — hidden: names of fields that are there and not shown. Throws McpError: no_access,
 * stopped, unknown_function, refused, ask (this access has to ask for it: goes the way of a request), params, not_found,
 * failed. The text of an error of the endpoint stays here: it may quote what was sent or stored.
 */
async function read(accessId, id, params, { ip = null, lang = 'de' } = {}) {
  const access = store.access(accessId);
  const why = accesses.problemOf(access);
  if (why) throw new McpError(why === 'stopped' ? 'stopped' : 'no_access');
  const e = catalog.get(id);
  if (!e) throw new McpError('unknown_function', { function: String(id).slice(0, 100) });
  const may = stage.stageOf(e, accesses.areasOf(access));
  if (may !== 'alone') throw new McpError(may === 'ask' ? 'ask' : 'refused', { function: e.id });
  catalog.parse(e, params); // a mistake in the parameters is not counted
  reads.count(accessId, e.id);
  return run(e, params, { accessId, userId: access.owner_user_id, ip, lang });
}

/** Without asking anybody: read() above, and later a confirmed request. */
async function run(e, params, who) {
  const r = await dispatch.call(e.route, catalog.parse(e, params), who);
  if (r.status === 404) throw new McpError('not_found', { function: e.id });
  if (r.status < 200 || r.status > 299 || !r.body) {
    logger.warn({ function: e.id, status: r.status, code: r.body && r.body.code }, 'mcp: function not answered');
    throw new McpError(r.status === 400 ? 'params' : 'failed', { function: e.id, status: r.status, ...(typeof (r.body && r.body.code) === 'string' && /^[A-Za-z_]{1,60}$/.test(r.body.code) ? { reason: r.body.code } : {}) });
  }
  const rest = Array.isArray(r.body) ? r.body : { ...r.body };
  delete rest.ok;
  const { value, hidden } = shape(rest, e.out);
  return { function: e.id, result: value, hidden: [...new Set([...hidden])].sort() };
}

module.exports = { read, run };
