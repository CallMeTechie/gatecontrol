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
const cloud = require('./cloud');
const stage = require('./stage');
const notices = require('./notices');
const brake = require('./brake');
const grants = require('./grants');
const place = require('./catalog/changes/place');
const { McpError } = require('./errors');
const { BlockList, isIP } = require('node:net');
const reauth = require('../reauth');
const actor = require('../../utils/actor');
const logger = require('../../utils/logger');

const VALID_MS = 15 * 60000;
const MAX_STEPS = 10;
const MAX_OPEN = 5;
const REJECT_SAME = 3; // of one function at one target, in an hour
const REJECT_ALL = 5;  // of anything
// never beside something else in one request: they must not hide
const APART = Object.freeze(['identity', 'outward', 'personal']);
const HOUR = 3600000;
const REASON_MAX = 200;
const KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

function cleanReason(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > 4000) throw new McpError('invalid', { field: 'reason' });
  return require('./plain').said(v, REASON_MAX) || null;
}

/**
 * Places an endpoint is still working at although nobody waits for it any more: it may write there at any moment, so nothing
 * else does until it is through. In memory: with the server the endpoint ends, too.
 */
const held = new Map(); // place → how many
const placesOf = (s) => [s.target, ...s.claims];
const isHeld = (s) => placesOf(s).some((p) => held.has(p));
/** → release() */
function take(s) {
  const all = placesOf(s);
  for (const p of all) held.set(p, (held.get(p) || 0) + 1);
  return () => { for (const p of all) { const n = held.get(p) - 1; if (n) held.set(p, n); else held.delete(p); } };
}
function hold(s, finished, then) {
  const release = take(s);
  finished.then(then).catch((e) => logger.warn({ err: e.message }, 'mcp: late step not looked at')).then(release);
}

/** One step as GateControl understands it now. Throws McpError. */
async function prepared(access, step, requestId = null, undo = false, byPerson = false) {
  const fn = functions.get(step.function);
  if (!fn) throw new McpError('unknown_function', { function: String(step.function).slice(0, 100) });
  if (fn.locked) throw new McpError('refused', { function: fn.id });
  // without a computer much does not exist at all: said before anything is looked at for it
  if (!byPerson && accesses.isCloud(access) && (!cloud.mayChange(fn.id) || stage.stageOf(fn, accesses.areasOf(access)) === 'refuse')) throw new McpError('refused', { function: fn.id });
  const r = await fn.prepare(step.params, { access, userId: access.owner_user_id, requestId, undo });
  if (typeof r.target !== 'string' || !r.target) throw new Error(`function ${fn.id} names no target`);
  if (!byPerson && accesses.isCloud(access)) {
    if (r.unprotects) throw new McpError('refused', { function: fn.id });
    // what somebody on the internet meets afterwards is an opening, whatever the function is about
    if (r.opens) {
      if (stage.stageOf({ ...fn, effect: 'outward' }, accesses.areasOf(access)) === 'refuse') throw new McpError('refused', { function: fn.id });
      Object.assign(r, { effect: 'outward', single: true });
    }
  }
  // said now, not after somebody confirmed it for nothing: what cannot be compared would never run
  try { for (const v of [r.params, r.before, r.texts]) store.canonical(v); } catch (e) {
    logger.error({ err: e.message, function: fn.id }, 'mcp: function lays out what cannot be compared');
    throw new McpError('failed', { function: fn.id });
  }
  // the entry can only be loosened by itself, one case only be made stricter. `timed`: both have to say so
  return { fn: { ...fn, effect: r.effect || fn.effect, ...(r.always === true ? { always: true } : {}), timed: !!fn.timed && r.timed === true && r.always !== true }, undo: r.undo || null, claims: r.claims || [], single: r.single === true, function: fn.id, target: r.target, effect: r.effect || fn.effect, params: r.params, before: r.before, texts: r.texts, secret: fn.secret === true };
}

/** Works the access, and does nothing more urgent forbid it? */
function need(access) {
  const why = accesses.problemOf(access);
  if (why) throw new McpError(why === 'stopped' ? 'stopped' : 'no_access');
}

/** What speaks against a request going on: for what the person began herself only she counts, not how the access is set. */
function problemOf(r, access) {
  if (!r.by_person) return accesses.problemOf(access);
  return access && access.owner_user_id === r.owner_user_id && accesses.admin(r.owner_user_id) ? null : 'owner';
}
/** The stage of a function for a request. The person confirms each of her own, whatever an area says; locked stays locked. */
const stageFor = (r, fn, access) => (r.by_person ? (fn.locked ? 'refuse' : 'ask') : accesses.isCloud(access) && !cloud.mayChange(fn.id) ? 'refuse' : stage.stageOf(fn, accesses.areasOf(access), grants.full(access.id)));

/**
 * Claude proposes. body: { steps: [{ function, params }], reason?, request_key } → the request's row: already approved
 * when the access may do all of it alone, else open.
 */
async function propose(accessId, body, now = Date.now(), { undoOf = null, byPerson = false, instead = null } = {}) {
  const b = body && typeof body === 'object' ? body : {};
  switchOff();
  if (!byPerson) need(store.access(accessId));
  if (typeof b.request_key !== 'string' || !KEY_RE.test(b.request_key)) throw new McpError('invalid', { field: 'request_key' });
  if (!Array.isArray(b.steps) || !b.steps.length || b.steps.length > MAX_STEPS) throw new McpError('invalid', { field: 'steps' });
  if (b.steps.some((s) => !s || typeof s !== 'object' || Object.keys(s).some((k) => !['function', 'params'].includes(k)))) throw new McpError('invalid', { field: 'steps' });
  const reason = cleanReason(b.reason);
  const steps = [];
  let same = null;
  for (const s of b.steps) {
    try { steps.push(await prepared(store.access(accessId), s, null, undoOf !== null, byPerson)); } catch (e) {
      if (!(e instanceof McpError) || e.code !== 'no_change') throw e;
      same = same || e;
    }
  }
  // what has to stand alone is said first: „it is so already“ about one step would else be told without anybody being asked
  if (same) throw b.steps.length > 1 && steps.some((s) => s.single || APART.includes(s.effect)) ? new McpError('apart') : same;

  // from here to the insert nothing waits: what is checked is what is stored
  tidy(now);
  const access = store.access(accessId);
  if (!byPerson) need(access);
  const full = byPerson ? null : grants.live(accessId, grants.FULL);
  const content = store.contentOf(steps);
  const known = store.byKey(accessId, b.request_key);
  if (known) { if (known.content === content) return known; throw new McpError('key_reused'); }
  const live = store.liveOf(accessId).filter((x) => x.id !== instead);
  const twin = live.find((r) => r.content === content && r.undo_of === undoOf && !r.by_person === !byPerson);
  if (twin) return twin;
  let may = byPerson ? (steps.some((s) => s.fn.locked) ? 'refuse' : 'ask') : stage.stageOfAll(steps.map((s) => s.fn), accesses.areasOf(access), !!full);
  if (may === 'refuse') throw new McpError('refused');
  const mixed = steps.filter((s) => APART.includes(s.effect) && steps.some((x) => x.effect !== s.effect));
  // the way back opens what was open before, beside the rest of the same request: always confirmed, the opening comes first
  if (mixed.some((s) => undoOf === null || s.effect !== 'outward')) throw new McpError('apart');
  if (mixed.length) { may = 'ask'; steps.sort((a, b) => (b.effect === 'outward') - (a.effect === 'outward')); }
  // each opening is looked at by itself; only the way back may bring several of them at once, all of which were there before
  if (undoOf === null && steps.length > 1 && steps.some((s) => s.single)) throw new McpError('apart');
  if (steps.length > 1 && steps.some((x) => x.fn.trial)) throw new McpError('alone');
  // the second step would meet a place the first has just changed: nobody was shown that
  const taken = steps.flatMap(placesOf);
  if (new Set(taken).size !== taken.length) throw new McpError('same_target');
  if (steps.some(isHeld)) throw new McpError('held');
  const braked = may === 'alone' && brake.over(access, steps.map((s) => s.fn), now);
  if (braked) {
    may = 'ask';
    // working on its own is over, not only paused: the person decides anew
    grants.endAll('brake', { accessId, kind: grants.FULL });
    if (brake.pull(access, now)) notices.log('mcp_brake', 'Claude Code changed very much in a short time and asks until the person has confirmed something', { accessId, userId: access.owner_user_id }, { source: 'claude', severity: 'warning' });
  }
  if (may === 'ask' && !byPerson) {
    if (live.filter((r) => r.state === 'open' && !r.by_person).length >= MAX_OPEN) throw new McpError('too_many', { max: MAX_OPEN });
    if (store.rejections(accessId, now - HOUR) >= REJECT_ALL || steps.some((s) => store.rejectedAt(accessId, s.function, s.target, now - HOUR) >= REJECT_SAME)) throw new McpError('paused');
  }
  // everything speaks for the new one: only now the old one goes
  if (instead !== null && !stepAside(instead, now)) throw closed(row(instead));
  const r = store.addRequest({ access, stage: may, state: may === 'alone' ? 'approved' : 'open', reason, requestKey: b.request_key, undoOf, byPerson, catalogVersion: functions.VERSION, expiresAt: now + VALID_MS }, steps, now);
  if (may === 'alone') { brake.note(access, steps.map((s) => s.fn), now); store.move(r.id, 'approved', 'approved', { via: 'rule', decided_at: now, ...(full ? { grant_id: full.id } : {}) }); schedule(r.id); } else if (!byPerson) tell(accessId); // she is looking at it already
  return store.request(r.id);
}

/** One notice at a time per access: the next one goes out when the first is decided. */
function tell(accessId) {
  if (notices.isWaiting(accessId)) return;
  const next = store.inState('open').find((r) => r.access_id === accessId && !r.by_person);
  if (next) notices.waiting(next, store.steps(next.id).length);
}
function settled(r) { notices.withdraw(r.id); tell(r.access_id); }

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
  if (fromItself(r, who.ip)) throw new McpError('own_device');
  if (waitsForTrial(r)) throw new McpError('trial_running');
  const why = problemOf(r, access);
  if (why) throw new McpError(why === 'stopped' ? 'stopped' : 'no_access');
  return r;
}
/** One at a time: confirmed now it would only be told so. */
const waitsForTrial = (r) => r.state === 'open' && store.steps(r.id).some((s) => (functions.get(s.function) || {}).trial) && !!require('../netTrial').running();
/** Does this come from a device the request cuts off, or through it? Whoever confirms it there could not take it back. */
function fromItself(r, ip) {
  const plain = String(ip || '').replace(/^::ffff:/i, '');
  return store.steps(r.id).some((s) => {
    const fn = functions.get(s.function);
    return !!(fn && fn.notFrom) && r.state === 'open' && fn.notFrom(store.paramsOf(s)).some((id) => { const p = accesses.peer(id); return !!p && covers(p.allowed_ips, plain); });
  });
}
function covers(ranges, ip) {
  const kind = isIP(ip);
  if (!kind) return false;
  const list = new BlockList();
  for (const x of String(ranges).split(',')) { const [net, bits] = x.trim().split('/'); if (isIP(net)) list.addSubnet(net, bits === undefined ? (isIP(net) === 4 ? 32 : 128) : Number(bits), isIP(net) === 4 ? 'ipv4' : 'ipv6'); }
  return list.check(ip, kind === 4 ? 'ipv4' : 'ipv6');
}
/** What is true for this person right now, beside what they confirm. → words of mcp.warn.* */
async function notesOf(r, who) {
  const access = store.access(r.access_id);
  if (r.state !== 'open' || !access) return [];
  const out = [];
  for (const s of store.steps(r.id)) {
    const fn = functions.get(s.function);
    // the place may be gone meanwhile: the request is still there to be looked at, and running it says what changed
    try { if (fn && fn.notes) out.push(...await fn.notes(store.paramsOf(s), { access, who })); } catch (e) { if (!(e instanceof McpError)) logger.warn({ err: e.message, function: s.function }, 'mcp: notes of a step not made'); }
  }
  return [...new Map(out.map((x) => [JSON.stringify(x), Array.isArray(x) ? { word: x[0], params: x[1] } : x])).values()];
}
/** minutes: what the person chose where a request gives something for a while. They confirm that as well. */
const purposeOf = (r, minutes) => `mcp:approve:${r.id}:${r.digest}${minutes === null ? '' : `:${minutes}`}`;
function minutesOf(r, body) {
  const needs = store.steps(r.id).some((s) => (functions.get(s.function) || {}).minutes);
  const v = body ? body.minutes : undefined;
  if (needs ? !grants.MINUTES.includes(v) : v !== undefined) throw new McpError('invalid', { field: 'minutes' });
  return needs ? v : null;
}

const CONFIRM = Object.freeze({ failed: 'confirm_failed', expired: 'confirm_expired', locked: 'confirm_locked' });
const unavailable = (userId) => { const m = reauth.methodsFor(userId); return new McpError('confirm_unavailable', { methods: { passkey: m.passkey, totp: m.totp, password: false, none: true, ...(m.waiting ? { waiting: m.waiting } : {}) } }); };
/** Begin „Bist du es?“ for one purpose: passkey or code, never the password. → { id (for the session only), methods, passkeyOptions? } */
async function begin(who, purpose, passkey = null) {
  const factors = require('./factors');
  const r = await reauth.begin(who.userId, purpose, { factor: (kind, since) => factors.counts(who.userId, kind, since), passkey });
  if (!r.methods.none) return r;
  if (passkey !== null) throw new McpError('other_passkey');
  // no factor would do: said before anybody takes out a key
  if (!reauth.hasFactor(who.userId)) throw unavailable(who.userId);
  const young = factors.list(who.userId).filter((f) => !f.blocked && f.from !== null);
  throw young.length ? new McpError('factor_new', { from: iso(Math.min(...young.map((f) => f.from))), older: false }) : new McpError('factor_blocked');
}
/** → the method. body: { passkey } | { code } */
async function confirmed(who, purpose, body) {
  if (!body || typeof body !== 'object') throw new McpError('confirm_required');
  const r = await reauth.finish(who.confirmId, who.userId, purpose, body, { sid: who.sid }); // which passkey: as begun
  if (r.method === 'passkey' || r.method === 'totp') {
    const all = require('./factors').list(who.userId);
    if (all.some((f) => f.blocked && f.kind === r.method && f.since === r.factorSince)) throw new McpError('factor_blocked');
    const from = accesses.tooNew(who.userId, r.factorSince);
    if (from !== null) throw new McpError('factor_new', { from: iso(from), older: all.some((f) => f.from === null && !f.blocked) });
    return r.method;
  }
  if (r.reason === 'no_method' || r.reason === 'held') throw unavailable(who.userId);
  throw new McpError(CONFIRM[r.code] || 'confirm_failed', r.reason ? { reason: r.reason } : {});
}

/** For Claude in the cloud only the passkey the person chose for it decides, never a code: nothing else tells them apart from it. */
const passkeyFor = (r) => { const a = store.access(r.access_id); return accesses.isCloud(a) && !r.by_person ? a.passkey_id || 0 : null; };
const beginApprove = (id, body, who) => { const r = checkApprove(id, body && body.digest, who); return begin(who, purposeOf(r, minutesOf(r, body)), passkeyFor(r)); };

async function approve(id, body, who) {
  // twice: before the confirmation, so that it is not used up for nothing, and after it in one go with the change
  const first = checkApprove(id, body && body.digest, who);
  const minutes = minutesOf(first, body);
  const method = await confirmed(who, purposeOf(first, minutes), body.confirmation);
  const r = checkApprove(id, body.digest, who);
  const person = accesses.admin(who.userId);
  if (!store.move(id, 'open', 'approved', { decided_at: Date.now(), decided_by: person.id, decided_name: person.name, method, via: 'portal', ...(minutes === null ? {} : { minutes }) })) throw closed(row(id));
  if (!r.by_person) brake.release(r.access_id);
  settled(r);
  notices.log('mcp_request_approved', `Request of Claude Code approved by ${person.username}`, { requestId: id, accessId: r.access_id, userId: person.id, method, digest: r.digest, ...(minutes === null ? {} : { minutes }), functions: store.steps(id).map((s) => s.function) }, { ip: who.ip });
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
  settled(r);
  notices.log('mcp_request_rejected', `Request of Claude Code rejected by ${person.username}`, { requestId: id, accessId: r.access_id, userId: person.id, via }, { ip: who.ip });
}

// ─── Carrying out ───

// one after the other: the state one request was shown must not move because another one is at work
let chain = Promise.resolve();
// steps that wait for something outside (`slow`), beside the chain; each holds its own places
const aside = new Set();
function schedule(id, work = run) {
  chain = chain.then(() => work(id)).catch((e) => logger.error({ err: e.message, requestId: id }, 'mcp: request not carried out'));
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
  return go(id);
}
/** What of it is still to be done. */
async function go(id) {
  const r = store.request(id);
  for (const s of store.steps(id).filter((x) => x.state !== 'done')) {
    const access = store.access(r.access_id);
    const why = problemOf(r, access);
    if (why) return end(id, 'canceled', why);
    let now;
    let asShown;
    const params = store.paramsOf(s);
    try {
      now = await prepared(access, { function: s.function, params }, id, !!r.undo_of, r.by_person === 1);
      // everything the person saw or that decides: a function that forgets a name in `before` still shows it in its texts
      asShown = now.effect === s.effect && now.target === s.target && store.canonical(now.before) === s.before && store.same(now.params, params) && store.same(now.texts, store.parse(s.texts));
    } catch (e) {
      if (!(e instanceof McpError)) logger.error({ err: e.message, requestId: id }, 'mcp: step not prepared');
      return end(id, 'changed', e instanceof McpError ? e.code : 'internal');
    }
    // asked again with the settings of this moment: an area switched off since then counts
    const may = stageFor(r, now.fn, store.access(r.access_id));
    if (problemOf(r, store.access(r.access_id)) || may === 'refuse') return end(id, 'canceled', 'refused');
    // stricter than it was let through with: nobody agreed to that
    if (may === 'ask' && r.stage === 'alone') return end(id, 'changed', 'stricter');
    if (isHeld(now)) return end(id, 'changed', 'held');
    if (!asShown) return end(id, 'changed', 'changed');
    if (!store.moveStep(id, s.n, 'waiting', 'running')) return end(id, 'needs_attention', 'state');
    if (now.fn.trial || (now.fn.slow && now.fn.slow(params))) {
      const release = take(now);
      const waits = carry(r, s, now, access).catch((e) => { logger.error({ err: e.message, requestId: id }, 'mcp: request not carried out'); return false; }).then((ok) => { release(); aside.delete(waits); if (ok) schedule(id, go); });
      aside.add(waits);
      return undefined;
    }
    if (!await carry(r, s, now, access)) return undefined;
  }
  return end(id, 'done');
}

/** One step, and what became of it. → is the request to go on? */
async function carry(r, s, now, access) {
  const id = r.id;
  // on trial: written down at once, so that it goes on after a restart (resume)
  const begun = (trial) => {
    // the database may be locked for a moment: found by trialOf() until then
    const note = () => { try { if (store.steps(id).some((x) => x.n === s.n && x.state === 'running')) store.setResult(id, s.n, { trial }); } catch (e) { logger.warn({ err: e.message, requestId: id }, 'mcp: trial not noted yet'); setTimeout(note, 1000).unref(); } };
    note();
    if (now.undo) keepUndo(id, s.n, now, access).catch((e) => logger.warn({ err: e.message, requestId: id }, 'mcp: the way back of a trial is not kept'));
  };
  try {
    const result = await actor.run({ kind: 'claude', accessId: r.access_id, requestId: id, step: s.n, approvedBy: r.via === 'portal' ? r.decided_name : null },
      () => now.fn.apply(now.params, { access, userId: access.owner_user_id, requestId: id, undo: !!r.undo_of, begun }));
    store.setResult(id, s.n, result);
    if (now.undo && !now.secret && !now.fn.trial) await keepUndo(id, s.n, now, access);
    store.moveStep(id, s.n, 'running', 'done');
    return true;
  } catch (e) {
    logger.warn({ err: e.message, requestId: id, step: s.n }, 'mcp: step failed');
    // nobody waited for its end: it may still do it, or have done it. „as before“ would be a guess. When it is through and
    // the place is what the step wanted, it can be taken back like any other. Anything else there is somebody else's
    if (e.finished) {
      hold(now, e.finished, async () => { if (!now.secret && now.undo && await wanted(s, now, access)) await keepUndo(id, s.n, now, access); });
      store.moveStep(id, s.n, 'running', 'attention', e.code);
      end(id, 'needs_attention', 'late');
      return false;
    }
    // stored it is as before, but not in the web server yet: „as before“ would not be true
    const untouched = !(e instanceof McpError && e.code === 'putting_back') && await stillBefore(s, access, e);
    // stored as wanted, only the web server does not have it yet: it can be taken back all the same
    if (e instanceof McpError && ['not_served', 'other_web_server', 'login_not_sure', 'gateway_silent'].includes(e.code) && !untouched && now.undo && !now.secret && await wanted(s, now, access)) await keepUndo(id, s.n, now, access);
    store.moveStep(id, s.n, 'running', untouched ? 'failed' : 'attention', e instanceof McpError ? e.code : 'failed');
    end(id, untouched ? 'failed' : 'needs_attention', 'failed');
    return false;
  }
}
async function wanted(s, now, access) {
  if (!now.fn.reached) return false;
  return now.fn.reached(now.params, await now.fn.state(now.params, { access, userId: access.owner_user_id, requestId: s.request_id, undo: !!(store.request(s.request_id) || {}).undo_of }), store.parse(s.before), { access }) === true;
}

/** The trial of a step that is at work, null when it has none. There is only one at a time: not noted yet, it is the one that is on. */
function trialOf(s) {
  if (s.state !== 'running') return null;
  const v = store.parse(s.result);
  if (v && Number.isSafeInteger(v.trial)) return v.trial;
  const fn = functions.get(s.function);
  const t = fn && fn.trial ? require('../netTrial').running() : null;
  return t && t.place === fn.trial && t.until ? t.id : null;
}
/** After a restart: a trial goes on by itself, its request waits for the end of it as before. */
function resume(r, s, trial, access) {
  const release = take({ target: s.target, claims: [] });
  const waits = require('../netTrial').ended(trial).then(async (x) => {
    try {
      store.setResult(r.id, s.n, require('./catalog/changes').kept(x, functions.get(s.function)));
      store.moveStep(r.id, s.n, 'running', 'done');
      end(r.id, 'done');
    } catch (e) {
      const untouched = !!access && await stillBefore(s, access);
      store.moveStep(r.id, s.n, 'running', untouched ? 'failed' : 'attention', e instanceof McpError ? e.code : 'failed');
      end(r.id, untouched ? 'failed' : 'needs_attention', 'failed');
    }
  }).catch((e) => logger.error({ err: e.message, requestId: r.id }, 'mcp: request on trial not finished')).then(() => { release(); aside.delete(waits); });
  aside.add(waits);
}

/** The step is done whatever happens here: at worst it cannot be taken back. */
async function keepUndo(id, n, step, access) {
  try { store.setUndo(id, n, store.canonical(await step.fn.state(step.params, { access, userId: access.owner_user_id, requestId: id, undo: !!(store.request(id) || {}).undo_of })), step.undo); } catch (e) { logger.warn({ err: e.message, requestId: id, step: n }, 'mcp: the way back of a step is not kept'); }
}

/** Did it end by itself, so that there is nothing left to take back? */
function isOver(s, id) { const fn = functions.get(s.function); return !!(fn && fn.isOver) && fn.isOver(store.paramsOf(s), store.request(id).access_id); }
/** What of a request can be taken back, last step first. → [{ n, function, params, after }] */
const undoable = (id) => store.steps(id).filter((s) => ['done', 'attention'].includes(s.state) && s.undo && s.after && !isOver(s, id)).reverse().map((s) => ({ n: s.n, ...store.parse(s.undo), after: s.after }));

/**
 * Takes back what a request did: a request of its own, with the stage of what it leads to. Never over something that
 * was changed since. byPerson: she does it herself on the page, also while the access is off or stopped. Throws McpError: not_found, not_undoable, undone, changed_since, cannot_compare, home_differs, and what propose() throws.
 */
async function undo(accessId, id, { reason = null, byPerson = false } = {}) {
  const r = store.request(id);
  if (!r || r.access_id !== accessId) throw new McpError('not_found');
  const steps = undoable(id);
  if (!steps.length) throw new McpError('not_undoable');
  const known = store.undoOf(id);
  if (known && known.state === 'open' && !known.by_person === !byPerson) return known;
  // hers and Claude's at the same time: whichever is confirmed first counts, the other then finds the place changed
  const other = known && known.state === 'open';
  if (known && !other) throw new McpError('undone');
  const access = store.access(accessId);
  if (!byPerson) need(access);
  for (const s of steps) {
    const version = place.versionIn(s.after);
    const before = version !== null && version !== place.NOW; // from before an update that sums up differently
    let is = null;
    const look = () => functions.get(s.function).state(s.params, { access, userId: access.owner_user_id, requestId: null, undo: true });
    let now = null;
    try { now = await (before ? place.asOf(version, look) : look()); is = store.canonical(now); } catch { is = null; }
    // the gateways of a home are not alike (changes/filter.js): nothing is done until they are, whoever changed what
    if (now && now.differs === true) throw new McpError(now.home && require('../homeChoice').open(now.home[0]) ? 'home_choice' : 'home_differs', { step: s.n });
    // the update may be the reason as well: nobody is told that somebody changed something
    if (is !== s.after) throw new McpError(before ? 'cannot_compare' : 'changed_since', { step: s.n });
  }
  return propose(accessId, { steps: steps.map((s) => ({ function: s.function, params: s.params })), reason, request_key: `undo-${require('node:crypto').randomBytes(12).toString('hex')}` }, Date.now(), { undoOf: id, byPerson });
}

/**
 * Several at once, the newest first: each finds the place as the one after it left it. The person confirmed the list
 * (index.js undoFull); each is a request of its own all the same. What cannot be taken back, or would open something to the
 * internet, stays for her to look at by itself. → how many went back
 */
async function undoList(accessId, ids, who, method) {
  const person = accesses.admin(who.userId);
  let n = 0;
  for (const id of ids) {
    try {
      const r = await undo(accessId, id, { byPerson: true });
      if (r.state !== 'open') continue;
      if (store.steps(r.id).some((s) => s.effect === 'outward')) { cancelOne(r.id); continue; }
      checkApprove(r.id, r.digest, who);
      if (!store.move(r.id, 'open', 'approved', { decided_at: Date.now(), decided_by: person.id, decided_name: person.name, method, via: 'portal' })) continue;
      notices.log('mcp_request_approved', `Request of Claude Code approved by ${person.username}`, { requestId: r.id, accessId, userId: person.id, method, digest: r.digest, functions: store.steps(r.id).map((s) => s.function) }, { ip: who.ip });
      await schedule(r.id);
      for (let i = 0; i < 600 && store.LIVE.includes(store.request(r.id).state); i += 1) await new Promise((ok) => { setTimeout(ok, 300); });
      if (store.request(r.id).state === 'done') n += 1;
    } catch (e) { if (!(e instanceof McpError)) logger.warn({ err: e.message, requestId: id }, 'mcp: not taken back'); }
  }
  return n;
}
function cancelOne(id) { if (store.move(id, 'open', 'canceled', { code: 'refused', ended_at: Date.now() })) store.skipRest(id); }

/** The same request with a login in front of what it opens, null when that cannot be had here. → steps */
async function behindSignIn(r) {
  if (r.state !== 'open' || r.by_person || r.undo_of) return null;
  const list = store.steps(r.id);
  let any = false;
  const steps = list.map((s) => { const fn = functions.get(s.function); const p = store.paramsOf(s); const v = fn && fn.behindSignIn ? fn.behindSignIn(p) : null; any = any || !!v; return { function: s.function, params: v || p }; });
  const a = store.access(r.access_id);
  // the person signs in with a code sent to them by mail
  return any && !!a && require('./web').loginEmail(a.owner_user_id) !== null ? steps : null;
}

function stepAside(id, now) {
  if (!store.move(id, 'open', 'canceled', { code: 'replaced', ended_at: now })) return false;
  store.skipRest(id);
  notices.withdraw(id);
  return true;
}

/** „Lieber mit Anmeldung davor“: a request of its own takes the place of the open one. The person still has to confirm it. */
async function replace(id, who) {
  const r = checkApprove(id, (store.request(id) || {}).digest, who);
  const steps = await behindSignIn(r);
  if (!steps) throw new McpError('invalid', { field: 'login' });
  const next = await propose(r.access_id, { steps, reason: r.reason, request_key: `login-${require('node:crypto').randomBytes(12).toString('hex')}` }, Date.now(), { instead: id });
  stepAside(id, Date.now()); // the same was asked for already
  store.setReplaced(id, next.id);
  return next;
}

/**
 * Is the place of a step exactly as it was before it? What cannot be read is not. Only the place counts, not whether the step
 * could be laid out again right now (a pause may run). error: why it did not work, null when nobody knows
 */
async function stillBefore(s, access, error = null) {
  try {
    const fn = functions.get(s.function);
    if (fn.unseen && fn.unseen(error)) return false;
    const params = store.paramsOf(s);
    const r = store.request(s.request_id) || {};
    const undo = !!r.undo_of;
    const is = fn.state ? await fn.state(params, { access, userId: access.owner_user_id, requestId: s.request_id, undo }) : (await prepared(access, { function: s.function, params }, s.request_id, undo, r.by_person === 1)).before;
    return store.canonical(is) === s.before;
  } catch { return false; }
}

// ─── Time, stop, restart ───

/** An access that lost what it stands on goes off for good, not only until it fits again by chance. */
function switchOff() {
  for (const a of store.accesses()) {
    const why = a.enabled === 1 ? accesses.problemOf(a) : null;
    if (why !== 'identity' && why !== 'moved' && why !== 'over') continue;
    store.setAccess(a.id, { enabled: false, areas: accesses.areasOf(a) });
    cancel(why === 'over' ? 'off' : why, a.id);
    notices.log('mcp_access_changed', `Access for Claude Code switched off: ${why === 'moved' ? 'its computer has another address or person' : why === 'over' ? 'its time is over' : 'the sign-in of its person changed'}`, { accessId: a.id, userId: a.owner_user_id, enabled: false, reason: why }, { source: 'system', severity: 'warning' });
    notices.access(a, false);
  }
}

function tidy(now = Date.now()) {
  switchOff();
  for (const r of store.inState('open')) {
    if (over(r, now) && store.move(r.id, 'open', 'expired', { ended_at: now })) { store.skipRest(r.id); settled(r); }
  }
}

/**
 * Nothing undecided and nothing not yet begun goes on; a step at work is finished. accessId null: all of them. What the
 * person began herself stays: stopping Claude does not stop her. people: that as well (a backup was put in).
 */
function cancel(code, accessId = null, { people = false } = {}) {
  require('./parts').drop(accessId);
  let n = 0;
  for (const r of store.inState('open', 'approved')) {
    if ((accessId !== null && r.access_id !== accessId) || (r.by_person && !people)) continue;
    if (store.move(r.id, r.state, 'canceled', { code, ended_at: Date.now() })) { store.skipRest(r.id); notices.withdraw(r.id); n += 1; }
  }
  return n;
}

/** After a start of the server: a step that was running is looked at, never run again. Approved, not begun: over. */
async function settle() {
  // laid out by another version: its sentences may read differently now
  for (const r of store.inState('open')) if (r.catalog_version !== functions.VERSION && store.move(r.id, 'open', 'canceled', { code: 'updated', ended_at: Date.now() })) { store.skipRest(r.id); settled(r); }
  for (const r of store.inState('approved')) if (store.move(r.id, 'approved', 'canceled', { code: 'restart', ended_at: Date.now() })) store.skipRest(r.id);
  for (const r of store.inState('running')) {
    const s = store.steps(r.id).find((x) => x.state === 'running');
    const access = store.access(r.access_id);
    const trial = s ? trialOf(s) : null;
    if (trial !== null && functions.get(s.function) && require('../netTrial').get(trial)) { resume(r, s, trial, access); continue; }
    const untouched = !s || (!!access && await stillBefore(s, access));
    if (s) store.moveStep(r.id, s.n, 'running', untouched ? 'failed' : 'attention', 'restart');
    end(r.id, untouched ? 'failed' : 'needs_attention', 'restart');
  }
}

/** A backup was put in: numbers mean something else now, a running step cannot be looked at any more. */
function dropAll(code) {
  cancel(code, null, { people: true });
  for (const r of store.inState('running')) {
    for (const s of store.steps(r.id)) store.moveStep(r.id, s.n, 'running', 'attention', code);
    if (store.move(r.id, 'running', 'needs_attention', { code, ended_at: Date.now() })) store.skipRest(r.id);
  }
}

module.exports = { trialOf, waitsForTrial, fromItself, notesOf, VALID_MS, MAX_OPEN, MAX_STEPS, propose, undo, undoList, undoable, behindSignIn, replace, beginApprove, approve, reject, begin, confirmed, row, tidy, cancel, settle, dropAll, iso, _idle: async () => { do { await Promise.all([...aside]); await chain; } while (aside.size); } };
