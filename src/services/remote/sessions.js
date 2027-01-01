'use strict';

// Sessions of gc.remote (docs/plugins.md "Remote access"). The plugin decides
// WHO may connect WHERE; the core builds the session and owns the transport:
//
//   1. gc.remote.session({ user, target, protocol, mode, record, credential, options })
//      → a TICKET: a single-use address /remote/session/<ref> of a GateControl
//      page (never the plugin's frame — that one has connect-src 'none'). The
//      plugin hands `ref` to its frame, which opens the page with
//      GC.openSession(ref).
//   2. The person opens the page: only the person named in `user`, signed in
//      (web or portal session), and only in the browser session that opened it
//      first (the ticket is bound to it; another browser gets "not found").
//      Opened within `ttlS` (default 120 s) or never.
//   3. The page asks for a guacamole token (POST …/token): every time a fresh
//      single-use token of 60 s (services/guacToken.js — the same as the old
//      browser sessions), limits checked (config.guac: overall together with
//      the old RDP sessions, per person, per target), the password resolved
//      from the vault only now.
//   4. The tunnel (/api/v1/remote/guac-tunnel, tunnel/guacTunnel.js) checks the
//      token and the ticket again, then runs the session with the heartbeat of
//      the old sessions; each opened tunnel is a row of remote_sessions.
//   5. Hook `remoteSession` of the plugin: { phase: start | end | abort, … }.
//
// Stage 5 (version 4): gc.remote.screen({ viewer, sender: { user, device }, target }) → a screen ticket
// with two sides: `ref` (the viewer: the session page or an app) and `senderRef` (only the phone's own app
// token). Both turn into tokens of the relay gc-screen.v1 (screen.js); nothing goes through guacd.
//
// A ticket lives until gc.remote.end, until its plugin stops or loses its
// licence, until the access behind it is withdrawn (revoke.js: the person, the
// app token, the VPN device), or for maxTicketMs after it was opened (reconnects
// in between mint new tokens; a connection open at that time stays open). Nothing of this is persisted: a restart ends every ticket (the
// rows of the open tunnels are closed as "server_restart").
//
// The core's own tickets (createCore — "Fernwartung per SSH" of the gateways, services/gatewaySsh): the same
// page, token and terminal, but no plugin and no licence. Only services/gatewaySsh/access.js creates them, after
// its own checks (administrator, re-authentication, the gateway, the key). Their owner is a reserved id
// ("core:gateway-ssh") that no plugin id can be (no ":"), so gc.remote.end / sessions / recordings of a plugin
// never see them, and they never go to an app (claimApp). Their activity is logged as gateway_ssh_*.

const crypto = require('node:crypto');
const config = require('../../../config/default');
const logger = require('../../utils/logger');
const marks = require('./accessMarks');
const targets = require('./targets');
const vault = require('./vault');

class SessionError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

const PROTOCOLS = Object.freeze(['rdp', 'vnc', 'ssh', 'telnet']);
const MODES = Object.freeze(['view', 'control']);
// version 3: guac (guacd, every protocol) | term (the SSH terminal of the core, term.js — ssh only)
// version 15: files (the file area of an SSH device without a terminal, files/areas.js — ssh only)
const ENGINES = Object.freeze(['guac', 'term', 'files']);
const PLAY_TTL_S = 60;
const PLAY_MAX_MS = 2 * 60 * 60 * 1000;
const REF_RE = /^[A-Za-z0-9_-]{43}$/;
const TTL_DEFAULT_S = 120;
const TTL_MIN_S = 30;
const TTL_MAX_S = 600;
const MAX_TICKET_MS = 8 * 60 * 60 * 1000;
const TICKETS_MAX = 500;
const PERSON_MAX = 60; // of one person, opened or not
const MANY_TIMES = 2; // times the average: whose tickets make room when all places are taken
const ADMIN_ROOM = 20; // of TICKETS_MAX: for administrators only
const AGAIN_MS = 2 * 60 * 1000; // so long a ticket stays after its last use, whatever comes: reloaded, the network changed
const UNOPENED_MAX = 20; // of one person, made and not opened yet: each goes by itself after its time to open (ttlS)
const WS_PATH = '/api/v1/remote/guac-tunnel';

// options a plugin may set — the columns of the old rdp_routes with the same meaning
// (services/guacSettings.js builds the guacd settings from them, so a target taken over
// from an RDP route connects exactly as before)
const OPTION_RULES = Object.freeze({
  browser_clipboard: 'bool',
  color_depth: [8, 16, 24, 32],
  nla_enabled: 'bool',
  network_profile: ['lan', 'broadband', 'modem', 'auto'],
  disable_wallpaper: 'bool',
  disable_themes: 'bool',
  disable_animations: 'bool',
  redirect_printers: 'bool',
  rdp_disable_audio: 'bool',
  resolution_mode: ['fullscreen', 'fixed', 'dynamic'],
  resolution_width: 'dim',
  resolution_height: 'dim',
  domain: 'text',
  // version 10: the keyboard layout guacd assumes at the RDP server (server-layout); without it the person's language decides
  keyboard_layout: require('../guacSettings').KEYBOARD_LAYOUTS,
});

// owners of the core's own tickets (createCore) — never a plugin id
const CORE_OWNERS = new Set(['core:gateway-ssh']);
// version 11: the credential of a plugin session that uses the GateControl SSH key of the core (never a vault handle)
const CORE_KEY_REF = 'gc:server';
function isCore(t) { return !!(t && t.core && CORE_OWNERS.has(t.pluginId)); }
function coreAccess() { return require('../gatewaySsh/access'); }

const tickets = new Map(); // ref → ticket
const making = new Set(); // tickets that are just being made (create)
const senderRefs = new Map(); // senderRef of a screen ticket → its ref
const live = new Map();    // remote_sessions.id → { close(reason) }

function db() { return require('../../db/connection').getDb(); }

function cleanOptions(o) {
  const out = {};
  if (o == null) return out;
  if (typeof o !== 'object' || Array.isArray(o)) throw new SessionError('invalid', 'options: an object');
  for (const [k, v] of Object.entries(o)) {
    if (k === 'tmux') continue; // the terminal's (create)
    const rule = OPTION_RULES[k];
    if (!rule) throw new SessionError('invalid', `options.${k}: unknown`);
    if (v == null) continue;
    if (rule === 'bool') { if (typeof v !== 'boolean') throw new SessionError('invalid', `options.${k}: true or false`); out[k] = v ? 1 : 0; }
    else if (rule === 'dim') { const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > 7680) throw new SessionError('invalid', `options.${k}: 1…7680`); out[k] = n; }
    else if (rule === 'text') { if (typeof v !== 'string' || v.length > 256) throw new SessionError('invalid', `options.${k}: ≤ 256 characters`); out[k] = v; }
    else if (!rule.includes(v)) throw new SessionError('invalid', `options.${k}: one of ${rule.join(', ')}`);
    else out[k] = v;
  }
  return out;
}

function userOf(id) {
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n <= 0) throw new SessionError('invalid', 'user: a user id');
  const u = db().prepare('SELECT id, username, display_name, enabled FROM users WHERE id = ?').get(n);
  if (!u || u.enabled !== 1) throw new SessionError('not_found', 'no such enabled person');
  return u;
}

function licensed(plugin) {
  try { return !!require('../plugins/licensing').status(plugin).licensed; } catch { return false; }
}

function running(pluginId) {
  try { return require('../plugins/runtime').info(pluginId).state === 'running'; } catch { return false; }
}

function sweep(now = Date.now()) {
  for (const [ref, t] of tickets) {
    let dead;
    if (t.engine === 'screen') dead = now >= t.expiresAt || (!t.claimedBy && !t.senderClaimedAt && now >= t.openBy);
    else dead = t.claimedBy ? now >= t.expiresAt || (!!t.leftAt && now - t.leftAt >= AGAIN_MS) : now >= t.openBy;
    if (dead && !liveOf(ref).length) {
      tickets.delete(ref);
      if (t.senderRef) senderRefs.delete(t.senderRef);
    }
  }
}

const usedAt = (t) => Math.max(t.claimedAt || 0, t.usedAt || 0);
/**
 * The ticket of `list` that was not used for the longest time and that nothing runs through, or null. Never one that is open,
 * that is a screen (a side may be waiting), or that was used just now: the network changed, or its page is only being opened.
 */
function leastUsed(list, now) {
  return list.filter((t) => t.claimedBy && t.engine !== 'screen' && !t.sending && (t.leftAt || now - usedAt(t) >= AGAIN_MS) && !liveOf(t.ref).length)
    .sort((a, b) => usedAt(a) - usedAt(b))[0] || null;
}

/** All places are taken: one of whoever has the most, if that is at least twice what people have on average and it helps; or null. */
function ofTheMany(now, helps) {
  const people = new Map();
  for (const t of tickets.values()) people.set(t.userId, [...(people.get(t.userId) || []), t]);
  const many = [...people.values()].filter((l) => l.length >= MANY_TIMES * tickets.size / people.size).sort((a, b) => b.length - a.length);
  for (const l of many) { const t = leastUsed(l, now); if (t && helps(t)) return t; }
  return null;
}

/**
 * Room for one more ticket of this person (after sweep()): one alone cannot use up what is there for everybody, and the last
 * places are the administrators': what they have of them does not count for the others. With PERSON_MAX tickets the least used
 * one of the person goes. Nothing goes when there is no room afterwards.
 */
function roomFor(userId, now = Date.now()) {
  const mine = [...tickets.values()].filter((t) => t.userId === userId);
  if (mine.filter((t) => !t.claimedBy && !t.senderClaimedAt).length >= UNOPENED_MAX) throw new SessionError('limit', `too many sessions of this person wait to be opened (${UNOPENED_MAX}) — open one, or try again in a few minutes`);
  const full = mine.length >= PERSON_MAX;
  let goes = full ? leastUsed(mine, now) : null;
  if (full && !goes) throw new SessionError('limit', `too many sessions of this person (${PERSON_MAX}) — end one, or try again in a few minutes`);
  const admins = new Set(db().prepare("SELECT id FROM users WHERE role = 'admin'").all().map((u) => u.id));
  const theirs = [...tickets.values()].filter((t) => admins.has(t.userId)).length;
  /** Is there room without the ticket `gone`? */
  const fits = (gone) => {
    const all = tickets.size - (gone ? 1 : 0);
    if (admins.has(userId)) return all < TICKETS_MAX;
    return all - Math.min(theirs - (gone && admins.has(gone.userId) ? 1 : 0), ADMIN_ROOM) < TICKETS_MAX - ADMIN_ROOM;
  };
  if (!goes && !fits(null)) goes = ofTheMany(now, fits);
  if (!fits(goes)) throw new SessionError('limit', 'too_many_tickets');
  if (goes) tickets.delete(goes.ref);
}

/** The page or the app closed the files, and nothing goes on: an app never comes back with this ticket, a page that is loaded again does. */
function left(t) {
  if (!t || t.engine !== 'files' || tickets.get(t.ref) !== t) return;
  if (t.device != null) tickets.delete(t.ref); else t.leftAt = Date.now();
}

function liveOf(ref) {
  const out = [];
  for (const [id, l] of live) if (l.ref === ref) out.push(id);
  return out;
}

// ─── Admission (shared guacd: the old RDP sessions count towards the overall limit) ───

function isStale(lastHeartbeat) {
  if (!lastHeartbeat) return false;
  return Date.now() - Date.parse(lastHeartbeat + 'Z') > config.guac.heartbeatMs * config.guac.heartbeatMisses;
}

function activeRows() {
  try { return db().prepare("SELECT id, plugin_id, target_id, user_id, last_heartbeat, engine FROM remote_sessions WHERE status = 'active'").all(); } catch { return []; }
}

/** Active remote sessions (for the overall limit of guacSessions.admitSession). */
function activeCount() { return activeRows().filter((s) => s.engine !== 'files').length; }

function admit({ pluginId, targetId, userId }) {
  for (const s of activeRows()) if (!live.has(s.id) && isStale(s.last_heartbeat)) end(s.id, 'reclaimed');
  // file areas have limits of their own (files/areas.js): they never take a terminal its place
  const rows = activeRows().filter((s) => s.engine !== 'files');
  let rdp = 0;
  try { rdp = db().prepare("SELECT COUNT(*) AS c FROM rdp_sessions WHERE status = 'active'").get().c; } catch { rdp = 0; }
  // the overall limit is guacd's: terminal sessions of the core (engine term) do not use it
  if (rows.filter((s) => s.engine !== 'term').length + rdp >= config.guac.maxGlobal) return { ok: false, reason: 'global_limit' };
  if (rows.filter((s) => s.plugin_id === pluginId && s.target_id === targetId).length >= config.guac.maxPerRoute) return { ok: false, reason: 'target_limit' };
  if (rows.filter((s) => s.user_id === userId).length >= config.guac.maxPerUser) return { ok: false, reason: 'user_limit' };
  return { ok: true };
}

// ─── Tickets ─────────────────────────────────────

/**
 * `files` of a ticket (version 15): what the plugin allows this person with the files of the device → { mode, sudo } | null.
 * view: look and download only. sudo: „Als Administrator“ may be used (the device still asks for the password).
 */
function cleanFiles(v, engine) {
  if (v == null) { if (engine === 'files') throw new SessionError('invalid', 'engine files: files { mode, sudo? }'); return null; }
  if (engine !== 'files' && engine !== 'term') throw new SessionError('invalid', 'files: engine term or files only');
  if (typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some((k) => k !== 'mode' && k !== 'sudo')) throw new SessionError('invalid', 'files: { mode, sudo? }');
  if (!MODES.includes(v.mode)) throw new SessionError('invalid', 'files.mode: view or control');
  if (v.sudo != null && typeof v.sudo !== 'boolean') throw new SessionError('invalid', 'files.sudo: true or false');
  return Object.freeze({ mode: v.mode, sudo: v.sudo === true });
}

/**
 * gc.remote.session({ user, target, protocol, engine?, mode?, record?, credential?, options?, ttlS? })
 * → { ref, url, expiresAt, mode, protocol, engine, record, from }
 * engine term (ssh only, version 3): the terminal of the core; options.tmux { attach | create: name }.
 * version 15: engine files, or `files: { mode, sudo? }` beside engine term — the file area (files/areas.js).
 * version 16: `device`, an app device of the person (engine term or files): the ticket is this app's from the start, no
 * browser and no other device can open it. Files in an app need it (claimAppFiles).
 * `ctx` (the core's own callers only, facade.js): { since, origin } of askedBy.
 */
async function create(plugin, a, ctx = {}) {
  const o = a && typeof a === 'object' ? a : {};
  if (!licensed(plugin)) throw new SessionError('unlicensed', 'the plugin has no valid licence — no new sessions');
  const user = userOf(o.user);
  const asked = askedBy(plugin.id, user.id, ctx);
  const protocol = String(o.protocol || '');
  if (!PROTOCOLS.includes(protocol)) throw new SessionError('invalid', `protocol: one of ${PROTOCOLS.join(', ')}`);
  const engine = o.engine == null ? 'guac' : String(o.engine);
  if (!ENGINES.includes(engine)) throw new SessionError('invalid', `engine: one of ${ENGINES.join(', ')}`);
  const ssh = engine === 'term' || engine === 'files'; // the core's own ssh2, no guacd
  if (ssh && protocol !== 'ssh') throw new SessionError('invalid', `engine ${engine}: protocol ssh only`);
  const files = cleanFiles(o.files, engine);
  let device = null;
  if (o.device != null) {
    const D = require('../plugins/devices');
    device = D.idOf(o.device);
    if (!ssh || device === null) throw new SessionError('invalid', 'device: an app device id, engine term or files only');
    if (!D.ownedBy([user.id], [device]).has(device)) throw new SessionError('not_allowed', 'device is no app device of user');
    asked.origins = [appOrigin(device)];
  }
  if (engine === 'files' && o.mode != null) throw new SessionError('invalid', 'engine files: the mode is files.mode');
  const mode = engine === 'files' ? files.mode : o.mode == null ? 'control' : String(o.mode);
  if (!MODES.includes(mode)) throw new SessionError('invalid', 'mode: view or control');
  if (o.record != null && typeof o.record !== 'boolean') throw new SessionError('invalid', 'record: true or false');
  const record = o.record === true;
  if (record && engine === 'files') throw new SessionError('invalid', 'engine files: nothing to record');
  if (record) {
    const why = require('./recordings').refusal(engine);
    if (why) throw new SessionError('recording_unavailable', why);
  }
  let tmux = null;
  if (o.options && typeof o.options === 'object' && !Array.isArray(o.options) && o.options.tmux != null) {
    if (!ssh) throw new SessionError('invalid', 'options.tmux: engine term or files only');
    try { tmux = require('./term').cleanTmux(o.options.tmux); } catch (e) { throw new SessionError('invalid', e.message); }
  }
  const target = targets.normalise(o.target);
  // the one wait before there is a ticket: what ends tickets meanwhile has to hit this one as well (endWhere, endFiles)
  const draft = { kind: 'session', ref: null, pluginId: plugin.id, userId: user.id, target, engine, files, device, origins: asked.origins, claimedBy: null, credential: o.credential == null ? null : String(o.credential) };
  making.add(draft);
  let ep;
  try { ep = await targets.endpoint(plugin, target); } finally { making.delete(draft); }
  if (draft.ended) throw new SessionError('not_allowed', 'ended while it was being made — ask again');
  if (!ep.host) throw new SessionError('listener_required', 'a LAN target of a gateway needs a listener (gc.remote.listener)');
  const credential = o.credential == null ? null : String(o.credential);
  if (credential === CORE_KEY_REF) {
    // version 11: the GateControl SSH key of the core — the terminal only, a registered target with a pinned host key
    if (!ssh) throw new SessionError('invalid', 'credential gc:server: engine term or files only');
    require('../gatewaySsh/coreKey').admit(plugin.id, target);
  } else if (credential != null) {
    const meta = vault.isHandle(credential) ? vault.info(plugin.id, credential) : null;
    if (!meta) throw new SessionError('credential_not_found', 'no such vault entry of this plugin');
    if (!meta.readable) throw new SessionError('credential_unreadable', 'the vault entry cannot be read (server key changed) — enter it again');
    if (ssh && !(meta.has.username && (meta.has.password || meta.has.privateKey))) throw new SessionError('credential_required', 'the terminal needs a username and a password or a key');
  } else if (ssh) throw new SessionError('credential_required', 'the terminal needs a vault entry (username and a password or a key)');
  const options = cleanOptions(o.options);
  const ttlS = o.ttlS == null ? TTL_DEFAULT_S : Number(o.ttlS);
  if (!Number.isInteger(ttlS) || ttlS < TTL_MIN_S || ttlS > TTL_MAX_S) throw new SessionError('invalid', `ttlS: ${TTL_MIN_S}…${TTL_MAX_S}`);
  const pre = (engine === 'files' ? require('./files/areas') : module.exports).admit({ pluginId: plugin.id, targetId: target.id, userId: user.id });
  if (!pre.ok) throw new SessionError('limit', pre.reason);
  sweep();
  stillAsked(asked);
  roomFor(user.id);
  const ref = crypto.randomBytes(32).toString('base64url');
  draft.ref = ref;
  const now = Date.now();
  tickets.set(ref, {
    kind: 'session', ref, pluginId: plugin.id, userId: user.id, target, protocol, engine, mode, record, tmux, credential, options, files: draft.files, device,
    origins: asked.origins,
    createdAt: now, openBy: now + ttlS * 1000, claimedBy: null, claimedAt: null, expiresAt: null, tokens: 0,
  });
  // from (version 2): where guacd's connection comes from — the hub address for a direct target, so a
  // Windows PC opens 3389 for exactly it (stage 2); a listener target is reached through its gateway
  // (the terminal of the core connects from the same address)
  const from = target.listener ? null : targets.hubIp();
  return { ref, url: '/remote/session/' + ref, expiresAt: new Date(now + ttlS * 1000).toISOString(), mode, protocol, engine, record, from, files: draft.files };
}

/**
 * CORE ONLY (services/gatewaySsh/access.js, after its own checks) — a terminal ticket of the core: the SSH terminal
 * to `core.host:core.port` as `core.username`, key and host key decided by access.js when the connection is made.
 * { owner, user, target: { id, name }, record, sid?, since?, core: { host, port, username, peerId, idleMs, reauth?: 'page', via? } }
 * → { ref, url, expiresAt, record }
 * reauth 'page' (version 11, a gateway opened from the plugin „Fernzugriff“): the session page asks for the fresh
 * confirmation before the first token (access.js confirmTicket); `via` names the plugin for the activity log.
 * `engine` 'files' (no terminal) and `files` { mode, sudo }: the file area of the gateway (files/areas.js).
 * `sid`: the login that asks (only its digest is kept); with `via` the plugin's request in flight tells it.
 * `since`: accessMarks.now() when the person began (before the confirmation).
 */
function createCore(o) {
  const owner = String(o && o.owner);
  if (!CORE_OWNERS.has(owner)) throw new SessionError('invalid', 'not a core owner');
  const user = userOf(o.user);
  const c0 = o.core && typeof o.core === 'object' ? o.core : {};
  const asked = askedBy(c0.via, user.id, { sid: o.sid, since: o.since });
  stillAsked(asked);
  const tid = String(o.target && o.target.id);
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(tid)) throw new SessionError('invalid', 'target.id');
  const c = c0;
  if (typeof c.host !== 'string' || !c.host || !Number.isInteger(c.port) || typeof c.username !== 'string' || !c.username) throw new SessionError('invalid', 'core endpoint');
  const engine = o.engine === 'files' ? 'files' : 'term';
  const files = cleanFiles(o.files, engine);
  const pre = (engine === 'files' ? require('./files/areas') : module.exports).admit({ pluginId: owner, targetId: tid, userId: user.id });
  if (!pre.ok) throw new SessionError('limit', pre.reason);
  sweep();
  roomFor(user.id);
  const ref = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  const record = o.record === true;
  tickets.set(ref, {
    kind: 'session', ref, pluginId: owner, userId: user.id, target: { id: tid, name: o.target.name ? String(o.target.name).slice(0, 120) : null },
    protocol: 'ssh', engine, mode: 'control', record: record && engine === 'term', tmux: null, credential: null, options: {}, files,
    core: {
      host: c.host, port: c.port, username: c.username, peerId: c.peerId || null, idleMs: Number.isInteger(c.idleMs) && c.idleMs > 0 ? c.idleMs : 0,
      reauth: c.reauth === 'page' ? 'page' : null, reauthedAt: null, via: typeof c.via === 'string' ? c.via.slice(0, 64) : null,
      recordAvailable: c.recordAvailable === true,
    },
    origins: asked.origins,
    createdAt: now, openBy: now + TTL_DEFAULT_S * 1000, claimedBy: null, claimedAt: null, expiresAt: null, tokens: 0,
  });
  return { ref, url: '/remote/session/' + ref, expiresAt: new Date(now + TTL_DEFAULT_S * 1000).toISOString(), record };
}

/**
 * CORE ONLY — end the core's tickets and open terminals of `owner` (optionally one target, optionally only those
 * `filter(ticket)` picks): key revoked, switched off, shared no more.
 */
function endCore(owner, reason = 'ended_by_core', targetId = null, filter = null) {
  if (!CORE_OWNERS.has(owner)) return 0;
  return endWhere((t) => t.pluginId === owner && (!targetId || (t.target && t.target.id === targetId)) && (!filter || filter(t)), reason).ended;
}

/** CORE ONLY — every plugin ticket and terminal that uses the GateControl SSH key ends (revoked, not released any more). */
function endCoreKey(reason = 'key_revoked') {
  return endWhere((t) => t.credential === CORE_KEY_REF && !CORE_OWNERS.has(t.pluginId), reason).ended;
}

/**
 * The one way tickets end from here: every ticket `filter(ticket)` picks goes, opened or not (no token, no reconnect),
 * and what is connected through it closes now with `reason` — whatever transport registered itself with opened({ close })
 * (terminal, guacd; a transport to come only has to do the same, its close(reason) may as well abort a signal) and the
 * screen relay, which also runs while only one side is there. → { tickets, ended } (ended: closed connections)
 */
function endWhere(filter, reason) {
  for (const d of making) if (picks(filter, d)) d.ended = reason;
  const hits = [...tickets.values()].filter((t) => picks(filter, t));
  let ended = 0;
  // all tickets first: nothing connects again while the others close
  for (const t of hits) {
    tickets.delete(t.ref);
    if (t.senderRef) senderRefs.delete(t.senderRef);
    t.ended = reason; // a playback that is being sent stops (routes/remoteSession.js)
  }
  for (const t of hits) {
    for (const id of liveOf(t.ref)) { closeLive(id, reason); ended++; }
    if (t.engine !== 'screen') continue;
    try { if (require('./screen').endRef(t.ref, reason)) ended++; } catch (e) { logger.warn({ err: e.message }, 'remote screen: relay not ended cleanly'); }
  }
  return { tickets: hits.length, ended };
}

/** One ticket that cannot be looked at (a database error) must not keep the others open. */
function picks(filter, t) {
  try { return !!filter(t); } catch (e) { logger.warn({ err: e.message }, 'remote session: a ticket could not be checked'); return false; }
}

/** Connections whose ticket is gone: nothing else would end them any more → how many were closed. */
function endOrphans(reason) {
  let n = 0;
  for (const [id, l] of [...live]) if (!tickets.has(l.ref)) { closeLive(id, reason); n++; }
  return n + require('./screen').endOrphans((ref) => tickets.has(ref), reason);
}

/** The refs of the tickets `filter(ticket)` picks. */
function refsWhere(filter) { return [...tickets.values()].filter((t) => picks(filter, t)).map((t) => t.ref); }

/**
 * What `filter` picks now, to be ended later (revoke.js peers: before and after a change) → (ticket) => boolean, for
 * endWhere. Tickets that are just being made count as well, whether they are one by then or not.
 */
function caught(filter) {
  const hits = new Set([...tickets.values(), ...making].filter((t) => picks(filter, t)));
  const has = (t) => hits.has(t) || [...hits].some((d) => d.ref !== null && d.ref === t.ref);
  has.any = hits.size > 0;
  return has;
}

/**
 * Who asks for a ticket: the logins and app tokens of the person's requests in flight (plugins/personContext.js; or the
 * login `sid`, or `origin`), and where the access marks stood when they began. What the plugin is asked outside of a
 * person's request (its hooks) counts with the oldest call it has not answered yet.
 */
function askedBy(pluginId, userId, { sid = null, origin = null, since = null } = {}) {
  const ctx = require('../plugins/personContext');
  let origins = pluginId ? ctx.origins(pluginId, userId) : [];
  if (sid) origins = [require('../userSessions').originOf(sid)];
  else if (origin) origins = [origin];
  const began = pluginId ? Math.min(ctx.startedAt(pluginId, userId), require('../plugins/runtime').oldestCall(pluginId)) : marks.now();
  return { userId, origins, since: since === null ? began : Math.min(began, since) };
}

/** No ticket when the access was withdrawn after they asked: what allowed it may be gone (a role, the login). */
function stillAsked(a) {
  if (marks.since(a.since, ['user:' + a.userId, ...a.origins])) throw new SessionError('not_allowed', 'the access of this person changed meanwhile — ask again');
}

/** A login was renewed by the same person: its tickets go with it. */
function moveOrigin(from, to, userId) {
  for (const t of tickets.values()) {
    if (t.userId !== userId) continue;
    if (t.claimedBy === from) t.claimedBy = to;
    t.origins = t.origins.map((o) => (o === from ? to : o));
  }
}

/** Where a ticket belongs: who opened it, before that where it was asked for ([]: not known). */
function belongsTo(t) { return t.claimedBy ? [t.claimedBy] : t.origins; }

const appOrigin = (tokenId) => 'app:' + String(tokenId);

/** The app token that opened a ticket or that it was made for, or null (a browser, nobody yet). */
function appTokenOf(t) { return t.device != null ? String(t.device) : typeof t.claimedBy === 'string' && t.claimedBy.startsWith('app:') ? t.claimedBy.slice(4) : null; }

function tokenOwner(tokenId) {
  const row = db().prepare('SELECT user_id FROM api_tokens WHERE id = ?').get(tokenId);
  return row ? row.user_id : undefined;
}

/** The VPN device this app runs on is switched off or ran out (docs/feature-device-access.md): nothing new from there. */
function deviceOff(tokenId) {
  const p = db().prepare('SELECT p.enabled, p.expires_at FROM api_tokens t JOIN peers p ON p.id = t.peer_id WHERE t.id = ?').get(tokenId);
  return !!p && (p.enabled !== 1 || (!!p.expires_at && !(new Date(p.expires_at) > new Date())));
}

/**
 * Is the access behind a ticket still there: its person (and who shares the screen) enabled, the app token it was opened
 * with there and still its owner's? A browser login is not asked for here: one that ran out ends no open session, one
 * that somebody else ended is revoke.js's.
 */
function stillAllowed(t) {
  const enabled = (id) => { const u = db().prepare('SELECT enabled FROM users WHERE id = ?').get(id); return !!u && u.enabled === 1; };
  if (!enabled(t.userId)) return false;
  if (t.sender && (!enabled(t.sender.userId) || tokenOwner(t.sender.deviceId) !== t.sender.userId)) return false;
  // made for one app (version 16): that access still this person's, its device still on — opened or not
  if (t.device != null) return tokenOwner(t.device) === t.userId && !deviceOff(t.device);
  const app = appTokenOf(t);
  return app === null || (t.claimedOwner != null && tokenOwner(app) === t.claimedOwner);
}

/** stillAllowed before a token or a connection: a ticket whose access is gone goes too. */
function admitAccess(t) {
  let ok = false;
  try { ok = stillAllowed(t); } catch (e) { logger.warn({ err: e.message }, 'remote session: access could not be checked'); return false; }
  if (!ok) endWhere((x) => x === t, 'access_revoked');
  return ok;
}

/** What a ticket hangs on, as far as known → { peerIds, addresses, tokenIds }: the target and the device it was opened on. */
function linksOf(t) {
  const g = t.target || {};
  const peerIds = [t.core && t.core.peerId, g.gatewayPeerId];
  if (g.listener) { const l = targets.listenerRow(t.pluginId, g.listener); peerIds.push(l && l.route.target_peer_id); }
  const clean = (a) => a.filter((v) => v != null && v !== '');
  return {
    peerIds: clean(peerIds).map(Number),
    addresses: clean([t.core && t.core.host, g.host, t.endpointHost, t.clientIp]).map((a) => String(a).replace(/^::ffff:/i, '')),
    tokenIds: clean([appTokenOf(t), t.sender && t.sender.deviceId]).map(String),
  };
}

function screenMaxMs() {
  return Math.max(1, Number(config.remoteScreen && config.remoteScreen.maxMinutes) || 240) * 60000;
}

/**
 * gc.remote.screen({ viewer, sender: { user, device }, target: { id, name? }, mode?, record?, ttlS? }) (version 4)
 * → { ref, url, expiresAt, senderRef, senderExpiresAt, mode, protocol: 'screen', engine: 'screen', record: false }
 * A phone shares its screen with one person: `viewer` watches (the session page or an app), the app device
 * `sender.device` of `sender.user` sends. Mode view (default) or, since version 5, control: the viewer's input
 * reaches the phone only while the relay's mode in force is control (screen.js). No recording yet.
 */
function createScreen(plugin, a) {
  const o = a && typeof a === 'object' ? a : {};
  if (!licensed(plugin)) throw new SessionError('unlicensed', 'the plugin has no valid licence — no new sessions');
  const viewer = userOf(o.viewer);
  const s = o.sender && typeof o.sender === 'object' ? o.sender : {};
  const owner = userOf(s.user);
  const asked = askedBy(plugin.id, viewer.id);
  stillAsked(asked);
  stillAsked(askedBy(plugin.id, owner.id, { since: asked.since }));
  const D = require('../plugins/devices');
  const deviceId = D.idOf(s.device);
  if (deviceId === null) throw new SessionError('invalid', 'sender.device: an app device id');
  if (!D.ownedBy([owner.id], [deviceId]).has(deviceId)) throw new SessionError('not_allowed', 'sender.device is no app device of sender.user');
  // version 5 (stage 6): control — the phone's relay still lets input through only while the phone says so
  const mode = o.mode == null ? 'view' : String(o.mode);
  if (!MODES.includes(mode)) throw new SessionError('invalid', 'mode: view or control');
  if (o.record === true) throw new SessionError('recording_unavailable', 'a screen session is not recorded');
  if (o.record != null && typeof o.record !== 'boolean') throw new SessionError('invalid', 'record: true or false');
  const tg = o.target && typeof o.target === 'object' ? o.target : {};
  const tid = tg.id == null ? '' : String(tg.id);
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(tid)) throw new SessionError('invalid', 'target.id: 1…64 of A-Z a-z 0-9 _ . : -');
  const tname = typeof tg.name === 'string' ? tg.name.slice(0, 100) : null;
  const ttlS = o.ttlS == null ? TTL_DEFAULT_S : Number(o.ttlS);
  if (!Number.isInteger(ttlS) || ttlS < TTL_MIN_S || ttlS > TTL_MAX_S) throw new SessionError('invalid', `ttlS: ${TTL_MIN_S}…${TTL_MAX_S}`);
  sweep();
  roomFor(viewer.id);
  const ref = crypto.randomBytes(32).toString('base64url');
  const senderRef = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  tickets.set(ref, {
    kind: 'session', ref, senderRef, pluginId: plugin.id, userId: viewer.id, sender: { userId: owner.id, deviceId },
    target: { id: tid, name: tname }, protocol: 'screen', engine: 'screen', mode, record: false, tmux: null, credential: null, options: {},
    origins: asked.origins,
    createdAt: now, openBy: now + ttlS * 1000, claimedBy: null, claimedAt: null, senderClaimedAt: null, expiresAt: now + screenMaxMs(), tokens: 0,
  });
  senderRefs.set(senderRef, ref);
  const exp = new Date(now + ttlS * 1000).toISOString();
  return { ref, url: '/remote/session/' + ref, expiresAt: exp, senderRef, senderExpiresAt: exp, mode, protocol: 'screen', engine: 'screen', record: false };
}

/**
 * The sending side of a screen ticket for an app request (POST /api/v1/client/remote/screen-token):
 * only the person and the app device the plugin named, within the open time → the ticket or null.
 */
function claimSender(senderRef, userId, tokenId, now = Date.now()) {
  if (typeof senderRef !== 'string' || !REF_RE.test(senderRef) || tokenId == null) return null;
  const ref = senderRefs.get(senderRef);
  const t = ref ? tickets.get(ref) : null;
  if (!t || t.engine !== 'screen' || t.sender.userId !== userId || String(t.sender.deviceId) !== String(tokenId)) return null;
  if (now >= t.expiresAt) return null;
  if (!t.senderClaimedAt) {
    if (now >= t.openBy) return null;
    t.senderClaimedAt = now;
  }
  return t;
}

/** The screen ticket is over (screen.js ended its relay): neither side can connect again. */
function dropScreenTicket(ref) {
  const t = tickets.get(ref);
  if (!t || t.engine !== 'screen') return;
  tickets.delete(ref);
  senderRefs.delete(t.senderRef);
}

/**
 * The mode of a screen session went down (screen.js: the phone's "Nur ansehen", it cannot control, one app shared):
 * the row (once started), the activity log and the plugin's hook remoteSession with phase 'mode'.
 */
function screenMode(t, sid, mode, reason) {
  let row = null;
  if (sid) {
    try {
      db().prepare("UPDATE remote_sessions SET mode = ? WHERE id = ? AND status = 'active'").run(mode, sid);
      row = db().prepare('SELECT * FROM remote_sessions WHERE id = ?').get(sid);
    } catch { row = null; }
  }
  try {
    require('../activity').log('remote_session_mode', `Remote session mode: "${t.target.name || t.target.id}" → ${mode} (${reason}) via plugin "${t.pluginId}"`, {
      source: 'plugin', severity: 'info',
      details: { plugin: t.pluginId, sessionId: sid || null, targetId: t.target.id, userId: t.userId, protocol: 'screen', mode, reason },
    });
  } catch { /* best-effort */ }
  const base = row ? eventOf({ ...row, ref: t.ref }, 'mode') : {
    phase: 'mode', sessionId: null, ref: t.ref, targetId: t.target.id, userId: t.userId, protocol: 'screen', mode, engine: 'screen', via: null,
    record: false, recordingId: null, startedAt: null,
  };
  emit(t.pluginId, { ...base, mode, reason: String(reason || 'sender') });
}

/** A screen session ended before both sides were there (no row): the plugin hears it as an abort. */
function screenAborted(t, reason) {
  emit(t.pluginId, {
    phase: 'abort', sessionId: null, ref: t.ref, targetId: t.target.id, userId: t.userId, protocol: 'screen', mode: t.mode,
    engine: 'screen', via: null, record: false, recordingId: null, startedAt: null, reason: String(reason || 'abort'), durationSeconds: 0, endedAt: new Date().toISOString(),
  });
}

/**
 * A playback ticket of a recording (recordings.stream) → { ref, url, expiresAt, format } — the same
 * page and the same rules as a session: only this person, the first browser session, opened
 * within 60 s, then for two hours (seeking and playing again).
 */
function createPlayback(plugin, { user, recording }) {
  const u = userOf(user);
  const asked = askedBy(plugin.id, u.id);
  stillAsked(asked);
  sweep();
  roomFor(u.id);
  const ref = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  tickets.set(ref, {
    kind: 'play', ref, pluginId: plugin.id, userId: u.id, recording: { id: recording.id, format: recording.format, protocol: recording.protocol, targetId: recording.targetId },
    origins: asked.origins,
    createdAt: now, openBy: now + PLAY_TTL_S * 1000, claimedBy: null, claimedAt: null, expiresAt: null,
  });
  return { ref, url: '/remote/session/' + ref, expiresAt: new Date(now + PLAY_TTL_S * 1000).toISOString(), format: recording.format };
}

/**
 * The ticket behind a page request: `userId` must be its person, `sid` the browser session that
 * opened it first (bound on first use). null for anything else — unknown, expired, another
 * person, another browser — always the same answer.
 */
function claim(ref, userId, sid, now = Date.now()) {
  return sid ? claimBy(ref, userId, require('../userSessions').originOf(sid), now) : null;
}

/** claim() for an origin: 'web:<digest of the login>' or 'app:<token id>' — the session id itself is never kept. */
function claimBy(ref, userId, origin, now) {
  if (typeof ref !== 'string' || !REF_RE.test(ref)) return null;
  const t = tickets.get(ref);
  if (!t || t.userId !== userId || (t.device != null && origin !== appOrigin(t.device))) return null;
  if (!t.claimedBy) {
    if (now >= t.openBy) {
      // a screen ticket whose viewer never came: screen.js ends a waiting sender (peer_timeout)
      if (t.engine !== 'screen') tickets.delete(ref);
      return null;
    }
    t.claimedBy = origin;
    t.claimedAt = now;
    // a screen ticket keeps its end (GC_REMOTE_SCREEN_MAX_MIN from its creation)
    if (t.engine !== 'screen') t.expiresAt = now + (t.kind === 'play' ? PLAY_MAX_MS : MAX_TICKET_MS);
    if (t.kind === 'play') viewed(t);
  } else if (t.claimedBy !== origin || now >= t.expiresAt) return null;
  t.usedAt = now;
  t.leftAt = null;
  return t;
}

/** A session ticket opened by an app (POST /api/v1/client/remote/term-token): bound to that app token. */
function claimApp(ref, userId, tokenId, now = Date.now()) {
  if (tokenId == null) return null;
  // the core's tickets are for the browser only (gateway remote maintenance: apps come later)
  const known = tickets.get(ref);
  if (known && isCore(known)) return null;
  // a token revoked while the request runs opens nothing
  const owner = tokenOwner(tokenId);
  if (owner == null) return null;
  const t = claimBy(ref, userId, appOrigin(tokenId), now);
  if (t && t.claimedOwner === undefined) t.claimedOwner = owner;
  return t && t.kind === 'session' ? t : null;
}

/**
 * The ticket behind a file request of an app (routes/api/client/remoteFiles.js): only one that has files and was made for
 * this very app. One made for a browser is not even touched: it would belong to the app then, and be lost for its page.
 */
function claimAppFiles(ref, userId, tokenId, now = Date.now()) {
  const t = typeof ref === 'string' ? tickets.get(ref) : null;
  return t && t.files && t.device != null ? claimApp(ref, userId, tokenId, now) : null;
}

/** A playback was opened: the activity log and the plugin (hook remoteSession, phase recording_viewed). */
function viewed(t) {
  try {
    require('../activity').log('remote_recording_viewed', `Remote recording viewed via plugin "${t.pluginId}"`, {
      source: 'plugin', severity: 'info', details: { plugin: t.pluginId, recording: t.recording.id, targetId: t.recording.targetId, userId: t.userId },
    });
  } catch { /* best-effort */ }
  emit(t.pluginId, { phase: 'recording_viewed', recordingId: t.recording.id, targetId: t.recording.targetId, userId: t.userId, at: new Date().toISOString() });
}

function pluginOf(pluginId) {
  try { return require('../plugins/registry').get(pluginId); } catch { return null; }
}

/**
 * A guacamole token for a claimed ticket (the session page asks for one per connect / reconnect)
 * → { ok: true, token, wsPath, ttl } | { ok: false, status, code }
 */
async function mint(t, { clientIp, via = 'browser', role = 'viewer', language = null } = {}) {
  if (!t || t.kind !== 'session' || !admitAccess(t)) return { ok: false, status: 404, code: 'not_found' };
  if (role === 'viewer' && clientIp) t.clientIp = clientIp;
  // a file area has no tunnel: its page asks routes/remoteFiles.js
  if (t.engine === 'files') return { ok: false, status: 404, code: 'not_found' };
  if (isCore(t)) {
    // the core's terminal: its own conditions (still allowed, key there), no plugin, no licence
    if (via !== 'browser') return { ok: false, status: 404, code: 'not_found' };
    const why = coreAccess().admitTicket(t);
    if (why) return { ok: false, status: 409, code: why };
    const adm = admit({ pluginId: t.pluginId, targetId: t.target.id, userId: t.userId });
    if (!adm.ok) return { ok: false, status: 429, code: 'limit_reached' };
    let r;
    try { r = require('./term').mintToken(t, { via }); } catch { return { ok: false, status: 429, code: 'limit_reached' }; }
    t.tokens++;
    return { ok: true, ...r, engine: 'term' };
  }
  const plugin = pluginOf(t.pluginId);
  if (!plugin || !running(plugin.id)) return { ok: false, status: 503, code: 'plugin_unavailable' };
  if (!licensed(plugin)) return { ok: false, status: 403, code: 'unlicensed' };
  if (t.engine === 'screen') {
    // the relay of the core (screen.js): its own limits, nothing of guacd
    if (Date.now() >= t.expiresAt) return { ok: false, status: 404, code: 'not_found' };
    const screen = require('./screen');
    const adm = screen.admit(t, role);
    if (!adm.ok) return { ok: false, status: 429, code: 'limit_reached' };
    let r;
    try { r = screen.mintToken(t, { role, via }); } catch { return { ok: false, status: 429, code: 'limit_reached' }; }
    t.tokens++;
    return { ok: true, ...r, engine: 'screen' };
  }
  const adm = admit({ pluginId: t.pluginId, targetId: t.target.id, userId: t.userId });
  if (!adm.ok) return { ok: false, status: 429, code: 'limit_reached' };
  let ep;
  try { ep = await targets.endpoint(plugin, t.target); } catch (e) { return { ok: false, status: 409, code: 'target_' + ((e && e.code) || 'invalid') }; }
  if (!ep.host) return { ok: false, status: 409, code: 'listener_required' };
  if (!t.target.listener) t.endpointHost = ep.host; // a host name resolved: the VPN device behind it (linksOf)
  if (t.engine === 'term') {
    // the terminal of the core: the secret is taken from the vault only when the connection is made
    if (t.credential === CORE_KEY_REF) {
      // version 11: the core's key — still released, the target still registered, its host key pinned
      try { require('../gatewaySsh/coreKey').admit(t.pluginId, t.target); } catch (e) { return { ok: false, status: 409, code: (e && e.code) || 'core_key_off' }; }
    } else {
      const meta = t.credential ? vault.info(t.pluginId, t.credential) : null;
      if (!meta || !meta.readable) return { ok: false, status: 409, code: 'credential_unreadable' };
    }
    let r;
    try { r = require('./term').mintToken(t, { via }); } catch { return { ok: false, status: 429, code: 'limit_reached' }; }
    t.tokens++;
    return { ok: true, ...r, engine: 'term' };
  }
  let secret = {};
  if (t.credential) {
    secret = vault.resolve(t.pluginId, t.credential);
    if (!secret) return { ok: false, status: 409, code: 'credential_unreadable' };
  }
  const route = {
    protocol: t.protocol, host: ep.host, port: ep.port, access_mode: 'internal',
    ...t.options,
    domain: secret.domain || t.options.domain || null,
    language, // version 10: server-layout from the browser's language when the plugin names no keyboard_layout
  };
  const { buildConnectionSettings } = require('../guacSettings');
  const conn = buildConnectionSettings(route, {
    username: secret.username || null, password: secret.password || null,
    ssh_private_key: secret.privateKey || null, ssh_passphrase: secret.passphrase || null,
  });
  if (t.mode === 'view') conn.settings['read-only'] = 'true';
  // a recording: guacd writes it onto the drive (recordings.js); the row comes when the tunnel opens
  let remoteRecording = null;
  if (t.record) {
    let plan;
    try { plan = require('./recordings').planGuac(); } catch { return { ok: false, status: 409, code: 'recording_unavailable' }; }
    Object.assign(conn.settings, plan.settings);
    remoteRecording = plan.id;
  }
  const { token, ttlMs } = require('../guacToken').mint({
    ...conn,
    remoteRef: t.ref, remotePlugin: t.pluginId, remoteTarget: t.target.id, remoteUser: t.userId,
    remoteMode: t.mode, protocol: t.protocol, clientIp: clientIp || null, remoteRecording,
  }, { ttlMs: config.guac.tokenTtlMs });
  t.tokens++;
  return { ok: true, token, wsPath: WS_PATH, ttl: Math.floor(ttlMs / 1000), engine: 'guac' };
}

/** Admission at the tunnel (after the token checked out): the ticket still lives, the limits hold. */
function admitTunnel(conn) {
  const t = tickets.get(conn.remoteRef);
  if (!t || t.kind !== 'session' || t.engine !== 'guac' || t.pluginId !== conn.remotePlugin || !t.claimedBy || Date.now() >= t.expiresAt || !admitAccess(t)) return { ok: false, reason: 'ticket_gone' };
  const plugin = pluginOf(t.pluginId);
  if (!plugin || !running(plugin.id) || !licensed(plugin)) return { ok: false, reason: 'plugin_unavailable' };
  return admit({ pluginId: t.pluginId, targetId: t.target.id, userId: t.userId });
}

/**
 * Admission of the terminal tunnel (tunnel/termTunnel.js) for a used-up token → { ok, ticket } | { ok: false, reason }
 */
function admitTerm(entry) {
  const t = entry ? tickets.get(entry.ref) : null;
  if (!t || t.kind !== 'session' || t.engine !== 'term' || t.userId !== entry.userId || !t.claimedBy || Date.now() >= t.expiresAt || !admitAccess(t)) return { ok: false, reason: 'ticket_gone' };
  if (isCore(t)) {
    if (entry.via !== 'browser' || coreAccess().admitTicket(t)) return { ok: false, reason: 'ticket_gone' };
    const ca = admit({ pluginId: t.pluginId, targetId: t.target.id, userId: t.userId });
    return ca.ok ? { ok: true, ticket: t } : ca;
  }
  const plugin = pluginOf(t.pluginId);
  if (!plugin || !running(plugin.id) || !licensed(plugin)) return { ok: false, reason: 'plugin_unavailable' };
  const a = admit({ pluginId: t.pluginId, targetId: t.target.id, userId: t.userId });
  return a.ok ? { ok: true, ticket: t } : a;
}

/**
 * Admission of the screen relay (tunnel/screenTunnel.js) for a used-up token → { ok, ticket } | { ok: false, reason }
 * The side must still be claimed by the same person (viewer: the ticket's person; sender: the phone's owner).
 */
function admitScreen(entry) {
  const t = entry ? tickets.get(entry.ref) : null;
  if (!t || t.kind !== 'session' || t.engine !== 'screen' || Date.now() >= t.expiresAt || !admitAccess(t)) return { ok: false, reason: 'ticket_gone' };
  if (entry.role === 'viewer' && (t.userId !== entry.userId || !t.claimedBy)) return { ok: false, reason: 'ticket_gone' };
  if (entry.role === 'sender' && (t.sender.userId !== entry.userId || !t.senderClaimedAt)) return { ok: false, reason: 'ticket_gone' };
  const plugin = pluginOf(t.pluginId);
  if (!plugin || !running(plugin.id) || !licensed(plugin)) return { ok: false, reason: 'plugin_unavailable' };
  const a = require('./screen').admit(t, entry.role);
  return a.ok ? { ok: true, ticket: t } : a;
}

/** The file area of a ticket, before every request and every connection → its plugin (true: a gateway, the core's own rules), or null: there is nothing any more. */
function admitFiles(t) {
  if (!t || tickets.get(t.ref) !== t || t.kind !== 'session' || !t.files || !t.claimedBy || Date.now() >= t.expiresAt || !admitAccess(t)) return null;
  if (isCore(t)) return coreAccess().admitFiles(t) ? true : null;
  return pluginOfTicket(t);
}

/** The plugin of a ticket while it runs with a licence, else null. */
function pluginOfTicket(t) {
  const plugin = t ? pluginOf(t.pluginId) : null;
  return plugin && running(plugin.id) && licensed(plugin) ? plugin : null;
}

/** The playback ticket behind a page request (claim() checked person and browser) → its recording or null. */
function playbackOf(t) {
  return t && t.kind === 'play' && Date.now() < t.expiresAt ? t.recording : null;
}

// ─── Lifecycle (tunnel/guacTunnel.js, term.js) ────────────

function eventOf(row, phase, extra = {}) {
  return {
    phase, sessionId: row.id, ref: row.ref || null, targetId: row.target_id, userId: row.user_id, protocol: row.protocol, mode: row.mode,
    engine: row.engine || 'guac', via: row.via || 'browser', record: row.record === 1, recordingId: row.recording_id || null,
    startedAt: row.started_at ? new Date(row.started_at + 'Z').toISOString() : null, ...extra,
  };
}

/** Hook `remoteSession` of the plugin (never awaited; a failure lands in the plugin's log). */
function emit(pluginId, ev) {
  try {
    if (!running(pluginId)) return;
    require('../plugins/runtime').call(pluginId, 'remoteSession', ev, module.exports._hookMs || 5000).catch((e) => {
      try { require('../plugins/registry').addLog(pluginId, e && e.stopped ? 'debug' : 'warn', 'remoteSession failed: ' + String((e && e.message) || e).slice(0, 200)); } catch { /* db closed */ }
    });
  } catch (e) { logger.debug({ err: e.message }, 'remoteSession hook not delivered'); }
}

/**
 * A tunnel opened → the row; `close(reason)` ends it from here (gc.remote.end, plugin stopped).
 * engine term: the terminal (term.js) — it records itself (started); guac with
 * conn.remoteRecording: guacd records, sealed when the row ends.
 */
function opened(conn, { clientIp, close, engine = 'guac', via = 'browser' } = {}) {
  const t = tickets.get(conn.remoteRef) || null;
  // ended between the admission and now: nothing would close it any more
  if (!t) throw new SessionError('not_found', 'the ticket is gone');
  const recId = engine === 'guac' && typeof conn.remoteRecording === 'string' ? conn.remoteRecording : null;
  const r = db().prepare(`INSERT INTO remote_sessions (plugin_id, target_id, target_name, user_id, protocol, mode, record, via, status, client_ip, last_heartbeat, engine, recording_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, datetime('now'), ?, ?)`)
    .run(conn.remotePlugin, conn.remoteTarget, t.target.name || null, conn.remoteUser, conn.protocol, conn.remoteMode || 'control',
      recId ? 1 : 0, via === 'app' ? 'app' : 'browser', clientIp || null, ENGINE_ROWS.includes(engine) ? engine : 'guac', recId);
  const id = Number(r.lastInsertRowid);
  if (recId) {
    try {
      require('./recordings').startGuac(recId, { pluginId: conn.remotePlugin, sessionId: id, targetId: conn.remoteTarget, userId: conn.remoteUser, protocol: conn.protocol });
    } catch (e) { logger.warn({ err: e.message }, 'remote recording row not written'); }
  }
  live.set(id, { ref: conn.remoteRef, engine, close: typeof close === 'function' ? close : () => {} });
  const row = { ...db().prepare('SELECT * FROM remote_sessions WHERE id = ?').get(id), ref: conn.remoteRef };
  if (CORE_OWNERS.has(row.plugin_id)) return id; // the core logs its own start once connected (started → gatewaySsh)
  try {
    require('../activity').log('remote_session_started', `Remote session started: "${row.target_name || row.target_id}" (${row.protocol}, ${row.mode}) via plugin "${row.plugin_id}"`, {
      source: 'plugin', severity: 'info', ipAddress: clientIp || null,
      details: { plugin: row.plugin_id, sessionId: id, targetId: row.target_id, userId: row.user_id, protocol: row.protocol, mode: row.mode, engine: row.engine, via: row.via, record: row.record === 1 },
    });
  } catch { /* best-effort */ }
  // the terminal reports its start once it is ready, the screen relay once both sides are there (started); guacd now
  if (engine === 'guac') emit(row.plugin_id, eventOf(row, 'start'));
  return id;
}

/** The terminal is connected (term.js): its recording (or none) is known now → hook start. */
function started(id, { recordingId = null, hostKey = null } = {}) {
  if (recordingId) {
    try {
      db().prepare('UPDATE remote_sessions SET recording_id = ?, record = 1 WHERE id = ?').run(recordingId, id);
      require('./recordings').setSession(recordingId, id);
    } catch { /* ended */ }
  }
  const row = db().prepare('SELECT * FROM remote_sessions WHERE id = ?').get(id);
  if (!row) return;
  const l = live.get(id);
  if (CORE_OWNERS.has(row.plugin_id)) {
    const tk = l ? tickets.get(l.ref) : null;
    // what really started with this ticket counts, not what it could start: 'term' | 'files'
    const kind = row.engine === 'files' ? 'files' : 'term';
    const told = !!(tk && tk.engine === 'term' && tk.told && tk.told !== kind);
    try { coreAccess().sessionStarted(row, { hostKey, via: tk && tk.core ? tk.core.via : null, told }); if (tk && (!told || kind === 'term')) tk.told = kind; } catch (e) { logger.warn({ err: e.message }, 'gateway ssh start not logged'); }
    return;
  }
  emit(row.plugin_id, eventOf({ ...row, ref: l ? l.ref : null }, 'start', hostKey ? { hostKey } : {}));
}

function heartbeat(id) {
  try { db().prepare("UPDATE remote_sessions SET last_heartbeat = datetime('now') WHERE id = ? AND status = 'active'").run(id); } catch { /* ended */ }
}

// a screen session ends normally by either side (sender: the phone's "Beenden", viewer: the helper); signed_out: the
// person signed out in the browser
const NORMAL_REASONS = new Set(['normal', 'ended_by_plugin', 'sender', 'viewer', 'signed_out']);
const ENGINE_ROWS = ['guac', 'term', 'screen', 'files'];

/** A tunnel closed (or was ended) → the row ends, hook `remoteSession` end | abort. */
function end(id, reason = 'normal') {
  const l = live.get(id); // the ticket: only known while it is open (no column of the row)
  live.delete(id);
  const over = l && tickets.get(l.ref);
  if (over) over.usedAt = Date.now();
  const row = db().prepare('SELECT * FROM remote_sessions WHERE id = ?').get(id);
  if (!row || row.status !== 'active') return null;
  const dur = Math.max(0, Math.floor((Date.now() - Date.parse(row.started_at + 'Z')) / 1000));
  db().prepare("UPDATE remote_sessions SET status = 'ended', ended_at = datetime('now'), duration_seconds = ?, end_reason = ? WHERE id = ?").run(dur, reason, id);
  // guacd's recording of this tunnel is complete now: seal it (one file at a time, in the background)
  if (row.recording_id && row.engine !== 'term') { try { require('./recordings').finishGuac(row.recording_id, { durationSeconds: dur }); } catch { /* best-effort */ } }
  if (CORE_OWNERS.has(row.plugin_id)) {
    try { coreAccess().sessionEnded(row, { durationSeconds: dur, reason }); } catch (e) { logger.warn({ err: e.message }, 'gateway ssh end not logged'); }
    return { id, durationSeconds: dur, reason };
  }
  try {
    require('../activity').log('remote_session_ended', `Remote session ended: "${row.target_name || row.target_id}" (${dur}s, ${reason}) via plugin "${row.plugin_id}"`, {
      source: 'plugin', severity: 'info', details: { plugin: row.plugin_id, sessionId: id, targetId: row.target_id, userId: row.user_id, durationSeconds: dur, reason },
    });
  } catch { /* best-effort */ }
  emit(row.plugin_id, eventOf({ ...row, ref: l ? l.ref : null }, NORMAL_REASONS.has(reason) ? 'end' : 'abort', { reason, durationSeconds: dur, endedAt: new Date().toISOString() }));
  return { id, durationSeconds: dur, reason };
}

// why a plugin may say it ended a session (version 13): the page and the apps tell the person
const END_REASONS = new Set(['ended_by_plugin', 'access_revoked', 'device_blocked']);
function endReason(o) {
  const reason = o.reason == null ? 'ended_by_plugin' : String(o.reason);
  if (!END_REASONS.has(reason)) throw new SessionError('invalid', `reason: one of ${[...END_REASONS].join(', ')}`);
  return reason;
}

/**
 * gc.remote.gatewaySsh.end({ ref }, reason?) (version 14) → { ended, tickets } — a gateway terminal this plugin opened
 * (gatewaySsh.open) whose person it does not allow any more. Only tickets of the core with this plugin as the way in:
 * never one of the gateway page, never another plugin's. Version 15, `files: true`: only its files, the terminal stays.
 */
function endGatewayFor(plugin, a) {
  const o = a && typeof a === 'object' ? a : {};
  const reason = endReason(o);
  if (typeof o.ref !== 'string' || !REF_RE.test(o.ref)) throw new SessionError('invalid', 'invalid ref');
  const mine = (t) => t.ref === o.ref && isCore(t) && t.core.via === plugin.id;
  return o.files === true ? endFiles(mine, reason) : endWhere(mine, reason);
}

/**
 * gc.remote.end({ ref } | { sessionId } | { user?, target? }, reason?) → { ended, tickets } — the ticket goes (no
 * reconnect) and its open tunnels close now. Since version 13 also with sessionId (its ticket goes too), and for
 * everything of this plugin a person opened and / or to one target (target: the id). Version 15, `files: true`: only the
 * file areas of what is picked — a terminal stays open and loses its files; without user and target all of the plugin.
 */
function endFor(plugin, a) {
  const o = a && typeof a === 'object' ? a : {};
  const reason = endReason(o);
  if (o.files != null) {
    if (o.files !== true || o.ref != null || o.sessionId != null) throw new SessionError('invalid', 'files: true, with user and / or target');
    return endFiles((t) => t.pluginId === plugin.id && byPerson(o)(t), reason);
  }
  if (o.ref != null) {
    if (typeof o.ref !== 'string' || !REF_RE.test(o.ref)) throw new SessionError('invalid', 'invalid ref');
    // a screen ticket ends by either of its refs
    const ref = tickets.has(o.ref) ? o.ref : (senderRefs.get(o.ref) || o.ref);
    return endWhere((t) => t.ref === ref && t.pluginId === plugin.id, reason);
  }
  if (o.sessionId == null && (o.user != null || o.target != null)) {
    const mine = byPerson(o);
    return endWhere((t) => t.pluginId === plugin.id && mine(t), reason);
  }
  const id = Number(o.sessionId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new SessionError('invalid', 'ref, sessionId, user or target required');
  const row = db().prepare("SELECT plugin_id FROM remote_sessions WHERE id = ? AND status = 'active'").get(id);
  if (!row || row.plugin_id !== plugin.id) return { ended: 0, tickets: 0 };
  const l = live.get(id);
  const r = l ? endWhere((t) => t.ref === l.ref, reason) : { ended: 0, tickets: 0 };
  if (r.ended === 0) { closeLive(id, reason); r.ended = 1; } // a row nobody serves any more
  return r;
}

function byPerson(o) {
  const user = o.user == null ? null : Number(o.user);
  if (user !== null && (!Number.isSafeInteger(user) || user <= 0)) throw new SessionError('invalid', 'user: a user id');
  const target = o.target == null ? null : String(o.target);
  return (t) => t.kind === 'session' && (user === null || t.userId === user) && (target === null || t.target.id === target);
}

/** The files go, a terminal stays → { ended, tickets } (tickets: those that lost their files). */
function endFiles(filter, reason) {
  for (const d of making) if (d.files && picks(filter, d)) { d.files = null; if (d.engine === 'files') d.ended = reason; }
  const hits = [...tickets.values()].filter((t) => t.files && picks(filter, t));
  let ended = 0;
  for (const t of hits) t.files = null; // first, so that nothing opens again
  for (const t of hits) for (const id of liveOf(t.ref)) if (live.get(id).engine === 'files') { closeLive(id, reason); ended++; }
  for (const t of hits) if (t.engine === 'files') tickets.delete(t.ref);
  return { ended, tickets: hits.length };
}

/** Close first, write then: an error of the database (a full disk) never leaves a connection open. */
function closeLive(id, reason) {
  const l = live.get(id);
  if (l) { try { l.close(reason); } catch (e) { logger.warn({ err: e.message }, 'remote session: not closed cleanly'); } }
  try { end(id, reason); } catch (e) { logger.warn({ err: e.message, sessionId: id }, 'remote session: end not recorded'); }
}

/** gc.remote.sessions({ active?, targetId?, limit? }) → [{ id, targetId, targetName, userId, protocol, mode, status, startedAt, endedAt, durationSeconds, endReason }] */
function list(plugin, a) {
  const o = a && typeof a === 'object' ? a : {};
  const limit = Math.max(1, Math.min(500, Number(o.limit) || 100));
  const where = ['plugin_id = ?'];
  const params = [plugin.id];
  if (o.active === true) where.push("status = 'active'");
  if (o.targetId != null) { where.push('target_id = ?'); params.push(String(o.targetId)); }
  const iso = (v) => (v ? new Date(v + 'Z').toISOString() : null);
  return db().prepare(`SELECT * FROM remote_sessions WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${limit}`).all(...params).map((r) => ({
    id: r.id, targetId: r.target_id, targetName: r.target_name, userId: r.user_id, protocol: r.protocol, mode: r.mode, record: r.record === 1,
    engine: r.engine || 'guac', via: r.via || 'browser', recordingId: r.recording_id || null,
    status: r.status, startedAt: iso(r.started_at), endedAt: iso(r.ended_at), durationSeconds: r.duration_seconds, endReason: r.end_reason,
  }));
}

/** A plugin stopped, lost its licence or went: its tickets and tunnels end. */
function endAllFor(pluginId, reason = 'plugin_stopped') {
  endWhere((t) => t.pluginId === pluginId, reason);
  for (const [id] of [...live]) {
    const row = db().prepare('SELECT plugin_id FROM remote_sessions WHERE id = ?').get(id);
    if (row && row.plugin_id === pluginId) closeLive(id, reason);
  }
}

/** Server start: rows of tunnels of the last run are closed. */
function closeLeftovers() {
  try { db().prepare("UPDATE remote_sessions SET status = 'ended', ended_at = datetime('now'), end_reason = 'server_restart' WHERE status = 'active'").run(); } catch { /* table missing */ }
}

const sweepTimer = setInterval(() => { try { sweep(); } catch { /* db closed */ } }, 60000);
if (sweepTimer.unref) sweepTimer.unref();

function _resetForTest() {
  if (process.env.NODE_ENV !== 'test') return;
  tickets.clear();
  senderRefs.clear();
  live.clear();
}
function _makingForTest() { return making.size; }
function _ticketForTest(ref) { return process.env.NODE_ENV === 'test' ? tickets.get(ref) || null : null; }

module.exports = {
  SessionError, admit, admitFiles, endFiles, cleanFiles, create, createCore, endCore, endCoreKey, endWhere, refsWhere, caught, linksOf, belongsTo, moveOrigin, endOrphans, stillAllowed, CORE_KEY_REF, isCore, CORE_OWNERS, createScreen, claimSender, dropScreenTicket, screenAborted, screenMode, admitScreen, createPlayback, claim, claimApp, claimAppFiles, left, playbackOf, mint, admitTunnel, admitTerm, pluginOfTicket, opened, started, heartbeat, end, endFor, endGatewayFor, endAllFor, list,
  activeCount, closeLeftovers, PROTOCOLS, MODES, ENGINES, WS_PATH, REF_RE, OPTION_RULES, _resetForTest, _ticketForTest, _makingForTest, _hookMs: null,
};
