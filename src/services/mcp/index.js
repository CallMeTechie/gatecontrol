'use strict';

// The access for Claude Code (docs/feature-mcp.md), part B: accesses, requests, confirmation, emergency stop. There is
// no way in yet: propose() has no caller but the tests. Everything here is for people; the ways of the access itself
// must never lead to it.

const store = require('./store');
const stage = require('./stage');
const accesses = require('./accesses');
const requests = require('./requests');
const notices = require('./notices');
const { McpError } = require('./errors');
const actor = require('../../utils/actor');
const logger = require('../../utils/logger');

const TICK_MS = 30000;
const RESUME = 'mcp:resume';
const { iso } = requests;

// ─── What the page shows ───

function overview(userId) {
  requests.tidy();
  const stop = accesses.stopped();
  return {
    licensed: accesses.licensed(), stopped: stop ? { by: stop.by, at: iso(stop.at) } : null, factor: require('../reauth').hasFactor(userId),
    areas: Object.entries(stage.AREAS).map(([id, [modes, def]]) => ({ id, modes, default: def })),
    accesses: store.accesses().map((a) => accesses.view(a, userId)),
  };
}

/** Every administrator sees every request; texts are { key, params }, a secret is not in them. */
function view(r, who) {
  const access = store.access(r.access_id);
  const own = r.owner_user_id != null && r.owner_user_id === who.userId;
  const same = !!access && accesses.sameComputer(who.ip, accesses.peer(access.peer_id));
  return {
    id: r.id, state: r.state, code: r.code, digest: r.digest, stage: r.stage, reason: r.reason,
    access: access ? { id: access.id, account: access.account, computer: (accesses.peer(access.peer_id) || {}).name || null } : null,
    createdAt: iso(r.created_at), expiresAt: iso(r.expires_at), startedAt: iso(r.started_at), endedAt: iso(r.ended_at),
    decision: r.decided_at ? { by: r.decided_name, via: r.via, method: r.method, at: iso(r.decided_at) } : null,
    can: { approve: r.state === 'open' && own && !same, reject: r.state === 'open' },
    // why there is no button to confirm
    ...(r.state === 'open' && (!own || same) ? { whyNot: own ? 'same_computer' : 'not_yours' } : {}),
    steps: store.steps(r.id).map((s) => ({ n: s.n, function: s.function, effect: s.effect, state: s.state, code: s.code, texts: store.parse(s.texts) })),
  };
}
function get(id, who) { requests.tidy(); return view(requests.row(id), who); }
function list({ access = null, open = null, limit = 50 }, who) { requests.tidy(); return store.list({ accessId: access, open, limit }).map((r) => view(r, who)); }

// ─── Accesses ───

function notFromThere(plan, who) {
  if (plan.asks && accesses.sameComputer(who.ip, accesses.peer(plan.peerId))) throw new McpError('same_computer');
}
/** Begin the confirmation of exactly this change. */
async function beginAccess(id, body, who) {
  const plan = accesses.plan(id, body, who.userId);
  notFromThere(plan, who);
  if (!plan.asks) throw new McpError('invalid', { field: 'body' });
  return requests.begin(who, accesses.purposeOf(plan));
}
async function saveAccess(id, body, who) {
  let plan = accesses.plan(id, body, who.userId);
  notFromThere(plan, who);
  let method = null;
  if (plan.asks) {
    const purpose = accesses.purposeOf(plan);
    method = await requests.confirmed(who, purpose, body.confirmation);
    plan = accesses.plan(id, body, who.userId);
    if (accesses.purposeOf(plan) !== purpose) throw new McpError('confirm_expired');
  }
  if (!accesses.admin(who.userId)) throw new McpError('not_yours');
  const saved = accesses.save(plan, who.userId);
  if (!plan.enabled) requests.cancel('off', saved);
  notices.log(id === null ? 'mcp_access_created' : 'mcp_access_changed', `Access for Claude Code ${id === null ? 'created' : 'changed'}`,
    { accessId: saved, peerId: plan.peerId, account: plan.account, enabled: plan.enabled, areas: plan.areas, userId: who.userId, method }, { ip: who.ip, severity: plan.asks ? 'warning' : 'info' });
  return accesses.view(store.access(saved), who.userId);
}
function removeAccess(id, who) {
  if (!store.revoke(id, Date.now())) throw new McpError('not_found');
  requests.cancel('off', id);
  notices.log('mcp_access_removed', 'Access for Claude Code removed', { accessId: id, userId: who.userId }, { ip: who.ip });
}

/**
 * Somebody else changed how this person signs in (password, 2FA, passkeys, role, e-mail address): whoever did it could
 * sign in as them and confirm. Their accesses go off. The same when Claude Code did it itself.
 */
function identityChanged(userId, actorId) {
  const a = actor.current();
  if (actorId === userId && !(a && a.kind === 'claude')) return;
  try {
    for (const x of store.accesses().filter((y) => y.owner_user_id === userId && y.enabled === 1)) {
      store.setAccess(x.id, { enabled: false, areas: accesses.areasOf(x) });
      requests.cancel('identity', x.id);
      notices.log('mcp_access_changed', 'Access for Claude Code switched off: somebody else changed the sign-in of its person', { accessId: x.id, userId: actorId, ownerId: userId, enabled: false }, { severity: 'warning' });
    }
  } catch (e) { logger.error({ err: e.message, userId }, 'mcp: accesses not switched off'); }
}

// ─── Emergency stop ───

/** From anywhere, without a confirmation. */
function stopAll(who) {
  const person = accesses.admin(who.userId);
  if (!accesses.stopped()) accesses.setStopped({ by: person ? person.name : null, at: Date.now() });
  const canceled = requests.cancel('stopped');
  notices.log('mcp_stopped', 'Claude Code stopped everywhere', { userId: who.userId, canceled }, { ip: who.ip, severity: 'warning' });
}
/** Not from a computer with an access: Claude could sit in the browser there. */
function resumable(who) {
  if (!accesses.stopped()) throw new McpError('not_stopped');
  if (store.accesses().some((a) => accesses.sameComputer(who.ip, accesses.peer(a.peer_id)))) throw new McpError('same_computer');
}
async function beginResume(who) { resumable(who); return requests.begin(who, RESUME); }
async function resume(body, who) {
  resumable(who);
  const method = await requests.confirmed(who, RESUME, body.confirmation);
  accesses.setStopped(null);
  notices.log('mcp_resumed', 'Claude Code allowed again', { userId: who.userId, method }, { ip: who.ip, severity: 'warning' });
}

// ─── Lifecycle ───

/** „Ablehnen“ on a waiting notice (routes/api/client/push.js). Only for the person who got it. */
function onAck(changed, action, userId) {
  if (action !== notices.REJECT || !Number.isSafeInteger(userId)) return 0;
  let n = 0;
  for (const c of changed) {
    const id = c.user_id === userId ? notices.requestOfNotice(c.notification_id) : null;
    if (!id) continue;
    try { requests.reject(id, { userId }, 'notification'); n += 1; } catch (e) { if (!(e instanceof McpError)) logger.warn({ err: e.message }, 'mcp: not rejected'); }
  }
  return n;
}

let timer = null;
let pruned = 0;
function start() {
  const settled = requests.settle().catch((e) => logger.error({ err: e.message }, 'mcp: requests not settled after the restart'));
  if (!timer) {
    timer = setInterval(require('../../utils/loopStall').task('mcp.requests', () => {
      try { requests.tidy(); if (Date.now() - pruned > 3600000) { pruned = Date.now(); store.prune(pruned); } } catch (e) { logger.warn({ err: e.message }, 'mcp: tick failed'); }
    }), TICK_MS);
    timer.unref();
  }
  return settled;
}
function halt() { if (timer) clearInterval(timer); timer = null; }

/**
 * Restoring a backup (services/backup.js), inside its transaction: const after = beforeRestore(); … ; after();
 * Every access is off afterwards, nothing undecided survives, the emergency stop does.
 */
function beforeRestore() {
  const was = accesses.stopped();
  const all = store.accesses();
  return () => {
    if (was && !accesses.stopped()) accesses.setStopped(was);
    for (const a of all) store.setAccess(a.id, { enabled: false, areas: accesses.areasOf(a) });
    requests.dropAll('restored');
  };
}

module.exports = { McpError, overview, get, list, beginAccess, saveAccess, removeAccess, identityChanged, stopAll, beginResume, resume, propose: requests.propose, beginApprove: requests.beginApprove, approve: requests.approve, reject: requests.reject, onAck, start, halt, beforeRestore };
