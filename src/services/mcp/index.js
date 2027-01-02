'use strict';

// The access for Claude Code (docs/feature-mcp.md), part B: accesses, requests, confirmation, emergency stop. There is
// no way in yet: propose() has no caller but the tests. Everything here is for people; the ways of the access itself
// must never lead to it.

const store = require('./store');
const stage = require('./stage');
const accesses = require('./accesses');
const requests = require('./requests');
const notices = require('./notices');
const factors = require('./factors');
const grants = require('./grants');
const { KINDS, renumbered } = require('./personal');
const { McpError } = require('./errors');
const logger = require('../../utils/logger');

const TICK_MS = 30000;
const RESUME = 'mcp:resume';
const { iso } = requests;

// ─── What the page shows ───

function overview(userId) {
  requests.tidy();
  const stop = accesses.stopped();
  return {
    licensed: accesses.licensed(), stopped: stop ? { by: stop.by, at: iso(stop.at) } : null, factor: factors.view(userId), reachable: grants.reachable(userId),
    areas: Object.entries(stage.AREAS).map(([id, [modes, def]]) => ({ id, modes, default: def, usable: stage.USABLE[id] || [] })),
    accesses: store.accesses().map((a) => accesses.view(a, userId)),
  };
}

/** A request that ended, however: what of it was carried out can be taken back. */
const ENDED = Object.freeze(['done', 'failed', 'changed', 'needs_attention', 'canceled']);

/** A step on trial: how long still, and whether this person can keep it from there (netTrial.js). Also of one that has ended. */
function trialView(r, who) {
  const s = store.steps(r.id).find((x) => (require('./functions').get(x.function) || {}).trial);
  if (!s) return {};
  const v = store.parse(s.result);
  const id = v && Number.isSafeInteger(v.trial) ? v.trial : requests.trialOf(s);
  const t = id === null ? null : require('../netTrial').get(id, who);
  return t ? { trial: t } : {};
}
/** What is personal and runs because of this request: until when. minutes: the page lets the person choose how long. */
function lookView(r) {
  const s = store.steps(r.id).find((x) => (require('./functions').get(x.function) || {}).minutes);
  if (!s) return {};
  const { kind } = store.parse(s.before) || {};
  const g = r.state === 'done' ? grants.view(r.access_id).personal.find((x) => x.kind === kind) : null;
  return { forAWhile: { kind, minutes: [...grants.MINUTES], until: g ? g.endsAt : null } };
}
/** Lines of a step only its person may read (`private` of the entry): everybody else learns what kind of thing stood there. */
const privateOf = (s) => (require('./functions').get(s.function) || {}).private || null;
function textsFor(s, own) {
  const t = store.parse(s.texts);
  const hidden = own || !t ? null : privateOf(s);
  return hidden ? { ...t, lines: t.lines.map((l) => (Object.hasOwn(hidden, l.key) ? { ...l, params: { word: hidden[l.key] } } : l)) } : t;
}
/** Every administrator sees every request; texts are { key, params }, a secret is not in them, and what is private only for its person. */
function view(r, who) {
  const access = store.access(r.access_id);
  const own = r.owner_user_id != null && r.owner_user_id === who.userId;
  const wrong = access ? accesses.wrongPlace(who.ip, access) : null;
  const itself = r.state === 'open' && requests.fromItself(r, who.ip);
  const busy = requests.waitsForTrial(r);
  return {
    id: r.id, state: r.state, code: r.code, stage: r.stage,
    // the sentence of Claude may name what is private, and the digest would prove a guess
    ...(!own && store.steps(r.id).some(privateOf) ? { digest: null, reason: null } : { digest: r.digest, reason: r.reason }),
    access: access ? { id: access.id, cloud: accesses.isCloud(access), ...(accesses.isCloud(access) ? { passkey: require('./cloudDoor').keyName(access), person: (accesses.admin(access.owner_user_id) || {}).name || null } : {}), account: access.account, peerId: access.peer_id, computer: (accesses.peer(access.peer_id) || {}).name || null } : null, byPerson: r.by_person === 1,
    createdAt: iso(r.created_at), expiresAt: iso(r.expires_at), startedAt: iso(r.started_at), endedAt: iso(r.ended_at),
    decision: r.decided_at ? { by: r.decided_name, via: r.via, method: r.method, at: iso(r.decided_at) } : null,
    can: { approve: r.state === 'open' && own && !wrong && !itself && !busy, reject: r.state === 'open' },
    // why there is no button to confirm
    ...(r.state === 'open' && (!own || wrong || itself || busy) ? { whyNot: !own ? 'not_yours' : wrong || (itself ? 'own_device' : 'trial_running') } : {}),
    // `n` is the order it runs in; the page shows the strictest first (`first`)
    first: store.steps(r.id).slice().sort((a, b) => stage.severity(b.effect) - stage.severity(a.effect) || a.n - b.n).map((s) => s.n),
    undoOf: r.undo_of || null, replacedBy: r.replaced_by || null, braked: r.stage === 'ask' && !r.by_person && !!(access && access.brake_at), undone: (store.undoOf(r.id) || {}).state === 'done', undo: ENDED.includes(r.state) && own && !wrong && requests.undoable(r.id).length > 0 && (store.undoOf(r.id) || { state: 'open' }).state === 'open',
    ...trialView(r, who), ...lookView(r),
    steps: store.steps(r.id).map((s) => ({ n: s.n, function: s.function, effect: s.effect, state: s.state, code: s.code, texts: textsFor(s, own), ...factsOf(s) })),
  };
}
/** One request; behindSignIn: the person can ask for a login in front instead. */
async function get(id, who) { requests.tidy(); const r = requests.row(id); const v = view(r, who); return { ...v, notes: await requests.notesOf(r, who), behindSignIn: v.can.approve && (await requests.behindSignIn(r)) !== null }; }
/** „Lieber mit Anmeldung davor“ */
async function behindSignIn(id, who) { return get((await requests.replace(id, who)).id, who); }
/** The person takes back what Claude did: a request like any other, theirs to confirm. */
async function undo(id, who) {
  const r = requests.row(id);
  const a = store.access(r.access_id);
  if (!a || a.owner_user_id !== who.userId || !accesses.admin(who.userId)) throw new McpError('not_yours');
  const wrong = accesses.wrongPlace(who.ip, a); if (wrong) throw new McpError(wrong);
  return get((await requests.undo(r.access_id, id, { byPerson: true })).id, who);
}
function list({ access = null, open = null, limit = 50 }, who) { requests.tidy(); return store.list({ accessId: access, open, limit }).map((r) => view(r, who)); }

/** Requests of Claude Code that wait for a person, for the hints in the menu and the settings. → [{ id, computer }] */
function waiting(now = Date.now()) {
  return store.inState('open').filter((r) => !r.by_person && r.expires_at > now).map((r) => { const a = store.access(r.access_id); const p = a && accesses.peer(a.peer_id); return { id: r.id, computer: p ? p.name : accesses.isCloud(a) ? 'claude.ai' : null }; });
}

/** The Linux computers with the agent, for the way to their pages. → [{ id, name, connected }] */
function computers() {
  const used = new Set(store.accesses().filter((a) => a.enabled === 1).map((a) => a.peer_id));
  return accesses.computers().map((p) => ({ id: p.id, name: p.name, connected: used.has(p.id) }));
}

/** What the head of the page says about one computer. */
async function computer(id) {
  const p = accesses.peer(id);
  if (!p) throw new McpError('not_found');
  const row = require('../../db/connection').getDb().prepare('SELECT client_platform, client_version FROM peers WHERE id = ?').get(id);
  let online = false;
  try { online = (await require('../wireguard').getStatus()).peers.some((x) => x.publicKey === p.public_key && x.isOnline === true); } catch { online = false; }
  const agents = require('./agents');
  const agent = row.client_platform === 'linux' ? row.client_version || null : null;
  const ready = row.client_platform === 'linux' && agents.can(id);
  const old = !ready && agent !== null && agents.old(agent);
  // the one line that updates it (GET /agent.sh); without an https address there is none
  const line = old ? require('../remote/agentScript').agent() : null;
  return { id, name: p.name, online, agent, ready, old, onServer: require('./onServer').about(p), ...(line ? { update: line.wget } : {}) };
}

const LOGGED = ['mcp_access_created', 'mcp_access_changed', 'mcp_access_removed', 'mcp_on_server', 'mcp_stopped', 'mcp_resumed', 'mcp_reads_paused', 'mcp_web_closed', 'mcp_brake', 'mcp_grant_started', 'mcp_grant_ended'];
/** What a step found out, when its entry has words for it. */
function factsOf(s) {
  const fn = s.state === 'done' ? require('./functions').get(s.function) : null;
  const found = fn && fn.facts ? store.parse(s.result) : null;
  return found ? { facts: fn.facts(found) } : {};
}
/** What came of a step, in the words of its entry when it was less than what was wanted. */
function came(s, t) {
  const fn = require('./functions').get(s.function);
  const less = (fn && fn.outcome && fn.outcome(store.parse(s.result) || {})) || {};
  return { did: less.did ? { key: `mcp.did.${less.did}`, params: {} } : t.did, sum: less.sum ? { key: `mcp.did.${less.sum}.sum`, params: (t.sum || {}).params || {} } : t.sum || null };
}
/** A request as the log shows it. */
function entry(r, who) {
  const back = store.undoOf(r.id);
  return {
    at: iso(r.ended_at || r.created_at), kind: 'request', id: r.id, state: r.state, via: r.via, by: r.decided_name, mine: r.decided_by != null && r.decided_by === who.userId, back: !!r.undo_of,
    did: store.steps(r.id).map((s) => { const t = textsFor(s, r.owner_user_id != null && r.owner_user_id === who.userId) || { lines: [] };
      // „changed“ only when it was; before that what it is about
      return s.state === 'done' && t.did ? { done: true, ...came(s, t) } : { done: false, did: t.title, sum: t.lines[0] && t.lines[0].params.value ? { key: 'mcp.ui.plain', params: { value: t.lines[0].params.value } } : null };
    }),
    done: store.steps(r.id).filter((s) => s.state === 'done').length, undone: !!back && back.state === 'done', undo: view(r, who).undo, final: r.state === 'done' && !r.undo_of && !requests.undoable(r.id).length,
  };
}
/** What happened with an access: looked up per hour, and what was changed about the access itself. Newest first. */
function log(id, lang, who) {
  if (!store.access(id)) throw new McpError('not_found');
  const db = require('../../db/connection').getDb();
  const title = (fn) => { const e = require('./catalog').get(fn); return e ? e[lang === 'en' ? 'en' : 'de'] : fn; };
  const looked = require('./reads').list(id).map((r) => ({ at: r.at, kind: 'read', reads: r.functions.reduce((s, f) => s + f.n, 0), areas: new Set(r.functions.map((f) => f.id.split('.')[0])).size, functions: r.functions.map((f) => ({ title: title(f.id), n: f.n })) }));
  const name = db.prepare('SELECT username, display_name FROM users WHERE id = ?');
  const own = db.prepare(`SELECT event_type, details, created_at FROM activity_log WHERE event_type IN (${LOGGED.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1000`).all(...LOGGED)
    .map((r) => ({ type: r.event_type, at: `${r.created_at.replace(' ', 'T')}Z`, d: store.parse(r.details) || {} }))
    .filter((r) => r.d.accessId === id || r.type === 'mcp_stopped' || r.type === 'mcp_resumed')
    .map((r) => {
      const u = Number.isSafeInteger(r.d.userId) && !r.d.reason ? name.get(r.d.userId) : null;
      const kind = r.type === 'mcp_access_changed' ? (r.d.enabled ? 'changed' : (['identity', 'moved', 'over', 'reused', 'returned'].includes(r.d.reason) ? r.d.reason : 'off')) : r.type.replace(/^mcp_(access_)?/, '');
      const looks = ['created', 'changed'].includes(kind) && r.d.areas ? r.d.areas.read : null;
      if (r.type.startsWith('mcp_grant_')) return { at: r.at, kind, grant: String(r.d.kind), ...(r.d.minutes ? { minutes: r.d.minutes } : {}), ...(r.d.reason ? { reason: String(r.d.reason) } : {}), by: Number.isSafeInteger(r.d.userId) ? (name.get(r.d.userId) || {}).display_name || (name.get(r.d.userId) || {}).username || null : null };
      return { at: r.at, kind, ...(kind === 'web_closed' ? { what: String(r.d.domain) } : {}), ...(['alone', 'off'].includes(looks) ? { looks } : {}), by: u ? u.display_name || u.username : null };
    });
  // what it changed or wanted to; `did` and `sum` are written by GateControl when it is laid out
  const asked = store.list({ accessId: id, limit: 100 }).filter((r) => r.state !== 'open' || !r.by_person).map((r) => entry(r, who));
  const all = [...looked, ...asked, ...own].sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? 1 : -1)).slice(0, 100);
  // the way to what the last access for a while changed
  const last = all.find((x) => x.grant === grants.FULL);
  if (last) last.latest = true;
  return all;
}

// ─── Accesses ───

function notFromThere(plan, who) {
  if (!plan.asks) return;
  const access = plan.id === null ? { peer_id: plan.peerId, on_server: plan.onServer ? 1 : 0 } : store.access(plan.id);
  if (accesses.isCloud(access)) { const from = accesses.cloudFrom(who.ip); if (from) throw new McpError('cloud_over_vpn', from); return; }
  const wrong = accesses.wrongPlace(who.ip, access); if (wrong) throw new McpError(wrong);
}
/** The passkey that confirms for an access without a computer; null: any factor that counts. */
const passkeyOf = (id) => { const a = id === null ? null : store.access(id); return accesses.isCloud(a) ? a.passkey_id || 0 : null; };
/** Begin the confirmation of exactly this change. */
async function beginAccess(id, body, who) {
  const plan = accesses.plan(id, body, who.userId);
  notFromThere(plan, who);
  if (!plan.asks) throw new McpError('invalid', { field: 'body' });
  return requests.begin(who, accesses.purposeOf(plan), passkeyOf(id));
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
  if (!plan.enabled) { requests.cancel('off', saved); require('./cloudSignIn').sweep(); }
  for (const kind of [...(plan.enabled ? [] : [grants.FULL]), ...(plan.enabled && plan.areas.personal === 'ask' ? [] : KINDS)]) grants.endAll(plan.enabled ? 'area' : 'off', { accessId: saved, kind, who });
  notices.log(id === null ? 'mcp_access_created' : 'mcp_access_changed', `Access for Claude Code ${id === null ? 'created' : 'changed'}`,
    { accessId: saved, peerId: plan.peerId, account: plan.account, enabled: plan.enabled, areas: plan.areas, ...(plan.sees ? { sees: plan.sees } : {}), webDomain: plan.webDomain || null, userId: who.userId, method }, { ip: who.ip, severity: plan.asks ? 'warning' : 'info' });
  // switched on, new or looser: the person hears of it on every device, whoever sat there
  if (plan.asks) notices.access(store.access(saved), true);
  return accesses.view(store.access(saved), who.userId);
}
/** close: its open web addresses as well. → the names that could not be closed yet; every round tries again */
async function removeAccess(id, who, { close = false } = {}) {
  require('./onServer').holds(store.access(id)); // noted before it goes
  if (!store.revoke(id, Date.now())) throw new McpError('not_found');
  requests.cancel('off', id);
  const a = store.access(id);
  // the address goes as well: the next one is another
  if (accesses.isCloud(a) && a.owner_user_id !== null) require('./cloudSignIn').close(a.owner_user_id);
  require('./cloudSignIn').sweep();
  grants.endAll('off', { accessId: id, who });
  notices.log('mcp_access_removed', 'Access for Claude Code removed', { accessId: id, userId: who.userId }, { ip: who.ip });
  return close ? require('./web').closeAll(id) : [];
}

// ─── For a while (grants.js) ───

/** Everything that speaks against access for a while, but for the confirmation. → { access, purpose } */
function checkFull(id, body, who) {
  const minutes = body ? body.minutes : undefined;
  if (!grants.MINUTES.includes(minutes)) throw new McpError('invalid', { field: 'minutes' });
  const a = store.access(id);
  if (!a || a.revoked_at) throw new McpError('not_found');
  if (accesses.isCloud(a)) throw new McpError('no_access');
  if (!accesses.admin(who.userId) || a.owner_user_id !== who.userId) throw new McpError('not_yours');
  const wrong = accesses.wrongPlace(who.ip, a); if (wrong) throw new McpError(wrong);
  const why = accesses.problemOf(a);
  if (why) throw new McpError(why === 'stopped' ? 'stopped' : 'no_access');
  if (beginning.has(id) || grants.full(id)) throw new McpError('running');
  if (minutes >= grants.LONG && !grants.reachable(who.userId)) throw new McpError('no_device');
  return { access: a, minutes, purpose: `mcp:full:${store.sha(store.canonical({ id, minutes, without: body.without === undefined ? null : String(body.without), areas: accesses.areasOf(a), person: a.person_basis, computer: a.computer_basis }))}` };
}
const beginning = new Set(); // accesses whose backup is being made
async function beginFull(id, body, who) { return requests.begin(who, checkFull(id, body, who).purpose); }
/** The backup that was not complete, for the second confirmation: accessId → { file, missing, sum, at } */
const partly = new Map();
const PARTLY_MS = 10 * 60000;
/**
 * Confirmed, then a backup, then it runs: its time counts from there. Without the backup it stays off. One that lacks something is
 * no silent substitute: the person hears what it lacks (backup_incomplete) and confirms exactly that (without: its sum) once more.
 */
async function startFull(id, body, who) {
  const { purpose } = checkFull(id, body, who);
  const method = await requests.confirmed(who, purpose, body.confirmation);
  checkFull(id, body, who);
  let made = body.without === undefined ? null : partly.get(id);
  if (body.without !== undefined && !(made && made.sum === body.without && Date.now() - made.at < PARTLY_MS)) throw new McpError('confirm_expired');
  if (!made) {
    partly.delete(id);
    beginning.add(id);
    try { made = await grants.backup(); } catch (e) {
      logger.error({ err: e.message }, 'mcp: no backup, access for a while not started');
      throw new McpError('no_backup');
    } finally { beginning.delete(id); }
    if (made.missing.length) {
      const sum = store.sha(store.canonical([made.file, made.missing.map((x) => x.key)]));
      partly.set(id, { ...made, sum, at: Date.now() });
      throw new McpError('backup_incomplete', { missing: made.missing.map(({ name, parts }) => ({ name, parts })), without: sum });
    }
  }
  // stopped, switched off or changed while the backup was made
  const now = checkFull(id, body, who);
  if (now.purpose !== purpose) throw new McpError('confirm_expired');
  partly.delete(id);
  // she has just confirmed it: what was counted before does not end it at once
  require('./brake').release(id);
  grants.start(now.access, grants.FULL, now.minutes, { backup: made.file, missing: made.missing });
  notices.log('mcp_full_confirmed', 'Access for a while for Claude Code confirmed', { accessId: id, userId: who.userId, minutes: now.minutes, method, ...(made.missing.length ? { backupLacks: made.missing.length } : {}) }, { ip: who.ip, severity: 'warning' });
  return accesses.view(store.access(id), who.userId);
}
/** From anywhere and by every administrator, without a confirmation: it only takes away. kind: 'full' or one of KINDS */
function endGrant(id, kind, who) {
  const a = store.access(id);
  if (!a || (kind !== grants.FULL && !KINDS.includes(kind))) throw new McpError('not_found');
  if (!accesses.admin(who.userId)) throw new McpError('not_yours');
  grants.endAll('person', { accessId: id, kind, who });
  return accesses.view(a, who.userId);
}
/** What access for a while did, the one that runs or the last one, newest first. entries: as on the page of a request */
function fullOf(id, who) {
  const a = store.access(id);
  if (!a) throw new McpError('not_found');
  const g = grants.live(id, grants.FULL) || grants.last(id);
  const p = accesses.peer(a.peer_id);
  const access = { id, account: a.account, peerId: p ? a.peer_id : null, computer: p ? p.name : null };
  if (!g) return { access, full: null, entries: [], busy: false };
  return { access, full: { ...grants.shown(g), endedAt: iso(g.ended_at), reason: g.reason, backup: !!g.backup, changes: grants.changes(g).length }, entries: grants.changes(g).reverse().map((r) => entry(r, who)), busy: returning.has(id) };
}
const returning = new Set(); // accesses for which a list is being taken back
/** Which of it she takes back: exactly the ones on the page, or none. → { ids (newest first), purpose } */
function checkUndo(id, body, who) {
  const a = store.access(id);
  if (!a) throw new McpError('not_found');
  if (!accesses.admin(who.userId) || a.owner_user_id !== who.userId) throw new McpError('not_yours');
  const wrong = accesses.wrongPlace(who.ip, a); if (wrong) throw new McpError(wrong);
  if (returning.has(id)) throw new McpError('running');
  const wanted = body && Array.isArray(body.requests) ? body.requests : [];
  const all = fullOf(id, who).entries.filter((x) => x.undo);
  const ids = all.map((x) => x.id).filter((x) => wanted.includes(x));
  if (!ids.length || ids.length !== new Set(wanted).size || ids.length !== wanted.length) throw new McpError('invalid', { field: 'requests' });
  return { ids, purpose: `mcp:undo:${store.sha(store.canonical([id, ids.map((x) => [x, store.request(x).digest])]))}` };
}
async function beginUndoFull(id, body, who) { return requests.begin(who, checkUndo(id, body, who).purpose); }
/** Goes on by itself; the page asks how far it is (busy). */
async function undoFull(id, body, who) {
  const method = await requests.confirmed(who, checkUndo(id, body, who).purpose, body.confirmation);
  const { ids } = checkUndo(id, body, who);
  returning.add(id);
  requests.undoList(id, ids, who, method).catch((e) => logger.error({ err: e.message }, 'mcp: list not taken back')).finally(() => returning.delete(id));
  return fullOf(id, who);
}
/** For the band on every page. → [{ accessId, peerId, computer, secondsLeft }] */
const runningFull = () => grants.everywhere().map((g) => { const a = store.access(g.accessId); const p = accesses.peer(a.peer_id); return { ...g, peerId: a.peer_id, computer: p ? p.name : '–' }; });

// ─── Emergency stop ───

/** From anywhere, without a confirmation. */
function stopAll(who) {
  const person = accesses.admin(who.userId);
  if (!accesses.stopped()) accesses.setStopped({ by: person ? person.name : null, at: Date.now() });
  const canceled = requests.cancel('stopped');
  require('./cloudSignIn').stop();
  // „Wieder erlauben“ brings back the computers, never this: it begins anew with the sign-in of Claude
  for (const a of store.accesses()) if (accesses.isCloud(a)) store.setAccess(a.id, { enabled: false, areas: accesses.areasOf(a) });
  grants.endAll('stopped', { who });
  notices.log('mcp_stopped', 'Claude Code stopped everywhere', { userId: who.userId, canceled }, { ip: who.ip, severity: 'warning' });
}
/** Not from a computer with an access: Claude could sit in the browser there. */
function resumable(who) {
  if (!accesses.stopped()) throw new McpError('not_stopped');
  const wrong = store.accesses().map((a) => accesses.wrongPlace(who.ip, a)).find(Boolean);
  if (wrong) throw new McpError(wrong);
  const from = accesses.serverAt(who.ip); // also for a day after it ended there
  if (from) throw new McpError('over_vpn', from);
}
async function beginResume(who) { resumable(who); return requests.begin(who, RESUME); }
async function resume(body, who) {
  resumable(who);
  const method = await requests.confirmed(who, RESUME, body.confirmation);
  accesses.setStopped(null);
  notices.log('mcp_resumed', 'Claude Code allowed again', { userId: who.userId, method }, { ip: who.ip, severity: 'warning' });
}

// ─── Lifecycle ───

/** „Ablehnen“ on a waiting notice, „Das war ich nicht“ on one about a new factor (routes/api/client/push.js). Only for the person who got it. */
function onAck(changed, action, userId) {
  if (!Number.isSafeInteger(userId)) return 0;
  if (action === factors.NOT_ME) return changed.filter((c) => c.user_id === userId && factors.notMe(userId, notices.factorOfNotice(c.notification_id))).length;
  if (action === notices.END) {
    return changed.filter((c) => {
      const g = c.user_id === userId ? grants.row(notices.grantOfNotice(c.notification_id)) : null;
      return !!g && g.user_id === userId && grants.finish(g, 'person', { userId, ip: null });
    }).length;
  }
  if (action !== notices.REJECT) return 0;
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
  // what was seen last before it may be long ago (onServer.ended)
  try { require('./onServer').watch(); } catch (e) { logger.warn({ err: e.message }, 'mcp: accesses on this server not looked at'); }
  // what ran before the restart is over
  try { grants.tick(); } catch (e) { logger.warn({ err: e.message }, 'mcp: grants not looked at'); }
  const ends = () => { require('./web').sweep().catch((e) => logger.warn({ err: e.message }, 'mcp: web addresses not looked at')); };
  // also what ended while the server was down
  ends();
  if (!timer) {
    timer = setInterval(require('../../utils/loopStall').task('mcp.requests', () => {
      try { require('./onServer').watch(); require('./parts').sweep(); grants.tick(); requests.tidy(); require('./cloudSignIn').sweep(); factors.watch(); if (Date.now() - pruned > 3600000) { pruned = Date.now(); store.prune(pruned); } } catch (e) { logger.warn({ err: e.message }, 'mcp: tick failed'); }
      ends(); // by itself: nothing above may keep an address open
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
  const blocked = factors.blockedBefore();
  const addresses = require('./web').rows();
  return () => {
    if (was && !accesses.stopped()) accesses.setStopped(was);
    for (const a of all) store.setAccess(a.id, { enabled: false, areas: accesses.areasOf(a) });
    require('./cloudSignIn').clear();
    requests.dropAll('restored');
    grants.endAll('restored');
    renumbered();
    require('./web').relink(addresses);
    factors.blockedAfter(blocked);
    // the accounts may be others now: no factor of the last week decides
    require('../../db/connection').getDb().prepare("INSERT INTO mcp_marks (kind, ref, rev, factor_lost_at) SELECT 'user', id, 1, ? FROM users WHERE true ON CONFLICT(kind, ref) DO UPDATE SET rev = rev + 1, factor_lost_at = excluded.factor_lost_at").run(Date.now());
  };
}

module.exports = { McpError, overview, waiting, computers, computer, log, get, list, undo, behindSignIn, beginAccess, saveAccess, removeAccess, stopAll, beginFull, startFull, endGrant, fullOf, beginUndoFull, undoFull, runningFull, beginResume, resume, propose: requests.propose, beginApprove: requests.beginApprove, approve: requests.approve, reject: requests.reject, onAck, start, halt, beforeRestore };
