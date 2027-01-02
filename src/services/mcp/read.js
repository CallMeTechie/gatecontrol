'use strict';

// Looking something up for Claude Code: stage, the real endpoint, and of its answer only what the catalogue names.

const catalog = require('./catalog');
const dispatch = require('./dispatch');
const stage = require('./stage');
const store = require('./store');
const accesses = require('./accesses');
const reads = require('./reads');
const grants = require('./grants');
const personal = require('./personal');
const presence = require('./presence');
const slots = require('./slots');
const cloud = require('./cloud');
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
  if (e.locked) throw new McpError('not_given', { function: e.id });
  // without a computer: by section, and nothing that is not in one; what is personal there is none of
  const sees = accesses.isCloud(access) ? accesses.seesOf(access) : null;
  const may = sees ? (e.effect === 'read' && sees.includes(cloud.sectionOf(e.id)) ? 'alone' : 'refuse') : stage.stageOf(e, accesses.areasOf(access), grants.full(access.id));
  if (may === 'refuse') throw new McpError('refused', { function: e.id });
  catalog.parse(e, params); // a mistake in the parameters is not counted, and nobody is asked because of it
  // what is personal is never allowed by a setting: only by the person, this kind, for a while
  if (e.kind !== null ? !grants.live(access.id, e.kind) : may !== 'alone') throw new McpError('ask', { function: e.id, ...(e.kind !== null ? { kind: e.kind } : {}) });
  return { e, access, sees };
}

/**
 * → { function, result, hidden } — hidden: names of fields that are there and not shown. Throws McpError: no_access,
 * stopped, unknown_function, refused, not_given, ask (kind: what the person has to allow first), params, not_found,
 * failed. The text of an error of the endpoint stays here: it may quote what was sent or stored.
 */
async function read(accessId, id, params, { ip = null, lang = 'de' } = {}) {
  const { e, access, sees } = allowed(accessId, id, params);
  const out = await run(e, params, { accessId, userId: access.owner_user_id, ip, lang, sees }, () => reads.count(accessId, e.id));
  // over while it was looked up: not handed out any more
  allowed(accessId, id, params);
  return out;
}

/** The values of a row as one text, without the names of its fields. */
const shown = (x) => (x !== null && typeof x === 'object' ? Object.values(x).map(shown).join(' ') : String(x)).toLowerCase();

/** Without asking anybody: read() above, and later a confirmed request. */
async function run(e, params, who, count = () => {}) {
  const { q, ...given } = catalog.parse(e, params);
  const free = await slots.place(who.accessId);
  let call;
  // counted only now: whoever was told „busy“ has not looked anything up
  try { count(); call = e.from ? own(e, given, who, free) : dispatch.call(e.route, given, who, free); } catch (x) { free(); throw x; }
  if (e.from) {
    const body = await call;
    return cleaned(e, body, given, q);
  }
  const r = await call;
  if (r.status === 404) throw new McpError('not_found', { function: e.id });
  if (r.status < 200 || r.status > 299 || !r.body) {
    logger.warn({ function: e.id, status: r.status, code: r.body && r.body.code }, 'mcp: function not answered');
    throw new McpError(r.status === 400 ? 'params' : 'failed', { function: e.id, status: r.status, ...(typeof (r.body && r.body.code) === 'string' && /^[A-Za-z_]{1,60}$/.test(r.body.code) ? { reason: r.body.code } : {}) });
  }
  // who is online tells where a person is, also the one it belongs to: from outside nobody is asked about
  const others = presence.others(who.sees ? null : who.userId);
  const body = e.mine ? e.mine(r.body, who, given) : Object.hasOwn(presence.BODIES, e.id) ? await presence.BODIES[e.id](r.body, others) : r.body;
  // asked at the last moment: it may have ended meanwhile
  return cleaned(e, body, given, q, others, who.sees, e.called && !grants.live(who.accessId, 'home') ? e.called : null);
}

/** What is personal, from personal.js: hers and nobody's. Its errors say nothing about what is stored. */
async function own(e, given, who, done) {
  try { return await e.from(given, who); } catch (x) {
    if (x instanceof McpError) throw x;
    logger.warn({ function: e.id, err: x.name }, 'mcp: function not answered');
    throw new McpError('failed', { function: e.id });
  } finally { done(); }
}

const NAMES = 'Names of devices at home are only there while the person allows it. gc_read home.devices asks them. Until then a device is its kind and its address.';
/** Takes the names out of these lists, however deep. */
function nameless(x, lists) {
  if (x === null || typeof x !== 'object') return;
  for (const [k, v] of Object.entries(x)) { if (lists.includes(k) && Array.isArray(v)) for (const d of v) if (d && typeof d === 'object') delete d.name; nameless(v, lists); }
}

function cleaned(e, body, given, q, others = null, sees = null, veiled = null) {
  const rest = Array.isArray(body) ? body : { ...body };
  delete rest.ok;
  const one = (x, keep) => { const y = x && typeof x === 'object' && keep(x, given.params || {}); return y === true ? x : y || null; };
  for (const [k, keep] of Object.entries(e.rows)) if (rest[k] !== null && typeof rest[k] === 'object') rest[k] = Array.isArray(rest[k]) ? rest[k].map((x) => one(x, keep)).filter(Boolean) : one(rest[k], keep);
  const { value, hidden } = shape(rest, e.out);
  // before anything is searched in it
  if (others && e.effect === 'read') presence.hide(value, others);
  if (veiled) nameless(value, veiled);
  const gone = sees ? cloud.trim(e.id, value, sees) : [];
  // only now, in what the model sees anyway: a search in the raw rows would answer „is there one with …?“ about the rest
  if (q !== null && value && Array.isArray(value[e.find])) {
    const words = q.toLowerCase();
    value.searched = value[e.find].length;
    value[e.find] = value[e.find].filter((x) => shown(x).includes(words));
  }
  return { function: e.id, ...(e.effect === 'personal' ? { left_out: personal.LEFT_OUT } : {}), ...(veiled && !sees ? { names: NAMES } : {}), result: value, hidden: [...new Set([...hidden, ...gone])].sort() };
}

module.exports = { read, run, allowed };
