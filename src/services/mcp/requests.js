'use strict';

// What Claude Code wants to change (docs/feature-mcp.md „Anfragen und Bestätigung“): laid out by propose(), decided by
// the person the access belongs to, carried out once.
//
//   open → approved → running → done | failed | changed | needs_attention
//        → rejected | expired | canceled          (also canceled from approved)
//
// `approved` without a person (via 'rule') is what the access may do alone. Nothing is ever tried twice: a step that was
// running when the server went down is looked at, not repeated.

const store = require('./store');
const accesses = require('./accesses');
const functions = require('./functions');
const stage = require('./stage');
const notices = require('./notices');
const { McpError } = require('./errors');
const reauth = require('../reauth');
const actor = require('../../utils/actor');
const logger = require('../../utils/logger');

const VALID_MS = 15 * 60000;
const MAX_STEPS = 10;
const MAX_OPEN = 5;
const REJECT_MAX = 3;
const HOUR = 3600000;
const REASON_MAX = 200;
const KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
// control, direction and invisible characters: they could make a text look like another one
const HIDDEN_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}]/gu;

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

function cleanReason(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > 4000) throw new McpError('invalid', { field: 'reason' });
  const text = v.replace(/\s+/g, ' ').replace(HIDDEN_RE, '').trim();
  return text ? [...text].slice(0, REASON_MAX).join('') : null;
}

/** One step as GateControl understands it now. Throws McpError. */
async function prepared(access, step, requestId = null) {
  const fn = functions.get(step.function);
  if (!fn) throw new McpError('unknown_function', { function: String(step.function).slice(0, 100) });
  if (fn.locked) throw new McpError('refused', { function: fn.id });
  const r = await fn.prepare(step.params, { access, userId: access.owner_user_id, requestId });
  return { fn: { ...fn, effect: r.effect || fn.effect }, function: fn.id, effect: r.effect || fn.effect, params: r.params, before: r.before, texts: r.texts, secret: fn.secret === true };
}

/** Works the access, and does nothing more urgent forbid it? */
function need(access) {
  const why = accesses.problemOf(access);
  if (why) throw new McpError(why === 'stopped' ? 'stopped' : 'no_access');
}

/**
 * Claude proposes. body: { steps: [{ function, params }], reason?, request_key } → the request's row: already approved
 * when the access may do all of it alone, else open.
 */
async function propose(accessId, body, now = Date.now()) {
  const b = body && typeof body === 'object' ? body : {};
  need(store.access(accessId));
  if (typeof b.request_key !== 'string' || !KEY_RE.test(b.request_key)) throw new McpError('invalid', { field: 'request_key' });
  if (!Array.isArray(b.steps) || !b.steps.length || b.steps.length > MAX_STEPS) throw new McpError('invalid', { field: 'steps' });
  if (b.steps.some((s) => !s || typeof s !== 'object' || Object.keys(s).some((k) => !['function', 'params'].includes(k)))) throw new McpError('invalid', { field: 'steps' });
  const reason = cleanReason(b.reason);
  const steps = [];
  for (const s of b.steps) steps.push(await prepared(store.access(accessId), s));

  // from here to the insert nothing waits: what is checked is what is stored
  tidy(now);
  const access = store.access(accessId);
  need(access);
  const content = store.contentOf(steps);
  const known = store.byKey(accessId, b.request_key);
  if (known) { if (known.content === content) return known; throw new McpError('key_reused'); }
  const live = store.liveOf(accessId);
  const twin = live.find((r) => r.content === content);
  if (twin) return twin;
  const may = stage.stageOfAll(steps.map((s) => s.fn), accesses.areasOf(access));
  if (may === 'refuse') throw new McpError('refused');
  if (may === 'ask') {
    if (live.filter((r) => r.state === 'open').length >= MAX_OPEN) throw new McpError('too_many', { max: MAX_OPEN });
    if (store.rejections(accessId, content, now - HOUR) >= REJECT_MAX) throw new McpError('paused');
  }
  const quiet = store.waitedSince(accessId, now - HOUR) >= notices.PER_HOUR;
  const r = store.addRequest({ access, stage: may, state: may === 'alone' ? 'approved' : 'open', reason, requestKey: b.request_key, catalogVersion: functions.VERSION, expiresAt: now + VALID_MS }, steps, now);
  if (may === 'alone') { store.move(r.id, 'approved', 'approved', { via: 'rule', decided_at: now }); schedule(r.id); } else if (!quiet) notices.waiting(r, steps.length);
  return store.request(r.id);
}

// ─── Deciding ───

const over = (r, now = Date.now()) => r.state === 'open' && r.expires_at <= now;
const closed = (r) => (r.state === 'expired' ? new McpError('expired') : new McpError('closed', { state: r.state, by: r.decided_name || null, at: iso(r.decided_at || r.ended_at) }));

function row(id) { const r = store.request(id); if (!r) throw new McpError('not_found'); return r; }

/** Everything that speaks against approving, but for the confirmation. who: { userId, ip } */
function checkApprove(id, digest, who) {
  tidy();
  const r = row(id);
  const access = store.access(r.access_id);
  if (!accesses.admin(who.userId) || r.owner_user_id !== who.userId || !access || access.owner_user_id !== who.userId) throw new McpError('not_yours');
  if (accesses.sameComputer(who.ip, accesses.peer(access.peer_id))) throw new McpError('same_computer');
  if (r.state !== 'open') throw closed(r);
  if (typeof digest !== 'string' || digest !== r.digest || !store.intact(r, store.steps(id))) throw new McpError('digest');
  const why = accesses.problemOf(access);
  if (why) throw new McpError(why === 'stopped' ? 'stopped' : 'no_access');
  return r;
}
const purposeOf = (r) => `mcp:approve:${r.id}:${r.digest}`;

const CONFIRM = Object.freeze({ failed: 'confirm_failed', expired: 'confirm_expired', locked: 'confirm_locked' });
const unavailable = (userId) => { const m = reauth.methodsFor(userId); return new McpError('confirm_unavailable', { methods: { passkey: m.passkey, totp: m.totp, password: false, none: true, ...(m.waiting ? { waiting: m.waiting } : {}) } }); };
/** Begin „Bist du es?“ for one purpose: passkey or code, never the password. → { id (for the session only), methods, passkeyOptions? } */
async function begin(who, purpose) {
  const r = await reauth.begin(who.userId, purpose, { factor: true });
  if (r.methods.none) throw unavailable(who.userId);
  return r;
}
/** → the method. body: { passkey } | { code } */
async function confirmed(who, purpose, body) {
  if (!body || typeof body !== 'object') throw new McpError('confirm_required');
  const r = await reauth.finish(who.confirmId, who.userId, purpose, body, { sid: who.sid });
  if (r.method === 'passkey' || r.method === 'totp') return r.method;
  if (r.reason === 'no_method' || r.reason === 'held') throw unavailable(who.userId);
  throw new McpError(CONFIRM[r.code] || 'confirm_failed', r.reason ? { reason: r.reason } : {});
}

const beginApprove = (id, body, who) => begin(who, purposeOf(checkApprove(id, body && body.digest, who)));

async function approve(id, body, who) {
  // twice: before the confirmation, so that it is not used up for nothing, and after it in one go with the change
  const purpose = purposeOf(checkApprove(id, body && body.digest, who));
  const method = await confirmed(who, purpose, body.confirmation);
  const r = checkApprove(id, body.digest, who);
  const person = accesses.admin(who.userId);
  if (!store.move(id, 'open', 'approved', { decided_at: Date.now(), decided_by: person.id, decided_name: person.name, method, via: 'portal' })) throw closed(row(id));
  notices.withdraw(id);
  notices.log('mcp_request_approved', `Request of Claude Code approved by ${person.username}`, { requestId: id, accessId: r.access_id, userId: person.id, method, digest: r.digest, functions: store.steps(id).map((s) => s.function) }, { ip: who.ip });
  schedule(id);
}

/** Every administrator may say no, from anywhere. via: 'portal' | 'notification' */
function reject(id, who, via = 'portal') {
  tidy();
  const r = row(id);
  const person = accesses.admin(who.userId);
  if (!person) throw new McpError('not_yours');
  const now = Date.now();
  if (!store.move(id, 'open', 'rejected', { decided_at: now, decided_by: person.id, decided_name: person.name, via, ended_at: now })) throw closed(row(id));
  store.skipRest(id);
  notices.withdraw(id);
  notices.log('mcp_request_rejected', `Request of Claude Code rejected by ${person.username}`, { requestId: id, accessId: r.access_id, userId: person.id, via }, { ip: who.ip });
}

// ─── Carrying out ───

// one after the other: the state one request was shown must not move because another one is at work
let chain = Promise.resolve();
function schedule(id) {
  chain = chain.then(() => run(id)).catch((e) => logger.error({ err: e.message, requestId: id }, 'mcp: request not carried out'));
  return chain;
}

function end(id, state, code = null) {
  if (!store.move(id, 'running', state, { code, ended_at: Date.now() })) return;
  store.skipRest(id);
  notices.ended(store.request(id));
}

async function run(id) {
  if (!store.move(id, 'approved', 'running', { started_at: Date.now() })) return;
  const r = store.request(id);
  if (!store.intact(r, store.steps(id)) || r.catalog_version !== functions.VERSION) return end(id, 'canceled', 'digest');
  for (const s of store.steps(id)) {
    const access = store.access(r.access_id);
    const why = accesses.problemOf(access);
    if (why) return end(id, 'canceled', why);
    let now;
    const params = store.paramsOf(s);
    try { now = await prepared(access, { function: s.function, params }, id); } catch (e) {
      if (!(e instanceof McpError)) logger.error({ err: e.message, requestId: id }, 'mcp: step not prepared');
      return end(id, 'changed', e instanceof McpError ? e.code : 'internal');
    }
    // asked again with the settings of this moment: an area switched off since then counts
    const may = stage.stageOf(now.fn, accesses.areasOf(store.access(r.access_id)));
    if (accesses.problemOf(store.access(r.access_id)) || may === 'refuse' || (may === 'ask' && r.via !== 'portal')) return end(id, 'canceled', 'refused');
    if (now.effect !== s.effect || store.canonical(now.before) !== s.before || !store.same(now.params, params)) return end(id, 'changed', 'changed');
    if (!store.moveStep(id, s.n, 'waiting', 'running')) return end(id, 'needs_attention', 'state');
    try {
      const result = await actor.run({ kind: 'claude', accessId: r.access_id, requestId: id, step: s.n, approvedBy: r.via === 'portal' ? r.decided_name : null },
        () => now.fn.apply(now.params, { access, userId: access.owner_user_id, requestId: id }));
      store.setResult(id, s.n, result);
      store.moveStep(id, s.n, 'running', 'done');
    } catch (e) {
      logger.warn({ err: e.message, requestId: id, step: s.n }, 'mcp: step failed');
      const untouched = await stillBefore(s, access);
      store.moveStep(id, s.n, 'running', untouched ? 'failed' : 'attention', e instanceof McpError ? e.code : 'failed');
      return end(id, untouched ? 'failed' : 'needs_attention', 'failed');
    }
  }
  return end(id, 'done');
}

/** Is the place of a step exactly as it was before it? What cannot be read is not. */
async function stillBefore(s, access) {
  try { return store.canonical((await prepared(access, { function: s.function, params: store.paramsOf(s) }, s.request_id)).before) === s.before; } catch { return false; }
}

// ─── Time, stop, restart ───

function tidy(now = Date.now()) {
  for (const r of store.inState('open')) {
    if (over(r, now) && store.move(r.id, 'open', 'expired', { ended_at: now })) { store.skipRest(r.id); notices.withdraw(r.id); }
  }
}

/** Nothing undecided and nothing not yet begun goes on; a step at work is finished. accessId null: all of them. */
function cancel(code, accessId = null) {
  let n = 0;
  for (const r of store.inState('open', 'approved')) {
    if (accessId !== null && r.access_id !== accessId) continue;
    if (store.move(r.id, r.state, 'canceled', { code, ended_at: Date.now() })) { store.skipRest(r.id); notices.withdraw(r.id); n += 1; }
  }
  return n;
}

/** After a start of the server: a step that was running is looked at, never run again. Approved, not begun: over. */
async function settle() {
  for (const r of store.inState('approved')) if (store.move(r.id, 'approved', 'canceled', { code: 'restart', ended_at: Date.now() })) store.skipRest(r.id);
  for (const r of store.inState('running')) {
    const s = store.steps(r.id).find((x) => x.state === 'running');
    const access = store.access(r.access_id);
    const untouched = !s || (!!access && await stillBefore(s, access));
    if (s) store.moveStep(r.id, s.n, 'running', untouched ? 'failed' : 'attention', 'restart');
    end(r.id, untouched ? 'failed' : 'needs_attention', 'restart');
  }
}

/** A backup was put in: numbers mean something else now, a running step cannot be looked at any more. */
function dropAll(code) {
  cancel(code);
  for (const r of store.inState('running')) {
    for (const s of store.steps(r.id)) store.moveStep(r.id, s.n, 'running', 'attention', code);
    if (store.move(r.id, 'running', 'needs_attention', { code, ended_at: Date.now() })) store.skipRest(r.id);
  }
}

module.exports = { VALID_MS, MAX_OPEN, MAX_STEPS, propose, beginApprove, approve, reject, begin, confirmed, row, tidy, cancel, settle, dropAll, iso, _idle: () => chain };
