'use strict';

// Notices about requests of Claude Code and their entries in the activity log. A locked phone shows the text to
// everybody: it names nothing and nobody. Only the person the access belongs to gets it. One button rejects, none approves.

const { getDb } = require('../../db/connection');
const activity = require('../activity');
const logger = require('../../utils/logger');

const REJECT = 'mcp_request_reject';
const END = 'mcp_full_end';
const keyOf = (id) => `mcp-request:${id}`;

/** To the person, past every rule of the notification centre (hub.emitMcp). */
function tell(type, r, ttlS = null) {
  try { return require('../notify/hub').emitMcp(type, { userId: r.owner_user_id, requestId: r.id, ttlS }); } catch (e) { logger.warn({ err: e.message, type }, 'mcp: person not told'); return null; }
}

/** A new passkey or 2FA of a person with an access. f: { ref, kind, when(lang), ttlS } */
function factor(userId, f) {
  try { return require('../notify/hub').emitMcp(`mcp_factor_new_${f.kind}`, { userId, factor: f.ref, when: f.when, ttlS: f.ttlS }); } catch (e) { logger.warn({ err: e.message }, 'mcp: person not told'); return null; }
}
/** It counted already when the person said that it is not theirs: what is left to do. */
function factorStays(userId, ref) {
  try { return require('../notify/hub').emitMcp('mcp_factor_stays', { userId, factor: ref, ttlS: 30 * 86400 }); } catch (e) { logger.warn({ err: e.message }, 'mcp: person not told'); return null; }
}
/** The key a notice about a factor is about, null for anything else. */
function factorOfNotice(notificationId) {
  const n = getDb().prepare('SELECT source, event_type, collapse_key FROM notifications WHERE id = ?').get(notificationId);
  return n && n.source === 'system' && /^mcp_factor_new_/.test(n.event_type) ? n.collapse_key : null;
}

/** An access was switched on or loosened, or went off by itself. Never waits behind a request. */
function access(a, on) {
  try { return require('../notify/hub').emitMcp(on ? 'mcp_access_on' : 'mcp_access_off', { userId: a.owner_user_id, accessId: a.id }); } catch (e) { logger.warn({ err: e.message }, 'mcp: person not told'); return null; }
}

/** It works on the server itself: how its requests are confirmed from now on. */
function onServer(a) {
  try { return require('../notify/hub').emitMcp('mcp_access_server', { userId: a.owner_user_id, accessId: a.id }); } catch (e) { logger.warn({ err: e.message }, 'mcp: person not told'); return null; }
}

/** Access for a while: on, still on (n changes so far), ended. */
function full(what, g, n = 0) {
  try { return require('../notify/hub').emitMcp(`mcp_full_${what}`, { userId: g.user_id, grantId: g.id, n }); } catch (e) { logger.warn({ err: e.message }, 'mcp: person not told'); return null; }
}
/** It is over: no phone offers to end it any more. */
function withdrawFull(id) {
  try { for (const n of getDb().prepare("SELECT id FROM notifications WHERE collapse_key = ? AND event_type IN ('mcp_full_on', 'mcp_full_still') AND revoked_at IS NULL").all(`mcp-full:${id}`)) require('../notify/hub').revoke(n.id); } catch (e) { logger.warn({ err: e.message }, 'mcp: notice not withdrawn'); }
}
/** The access for a while a notice is about, null for anything else. */
function grantOfNotice(notificationId) {
  const n = getDb().prepare('SELECT source, event_type, collapse_key FROM notifications WHERE id = ?').get(notificationId);
  const m = n && n.source === 'system' && /^mcp_full_(?:on|still)$/.test(n.event_type) ? /^mcp-full:(\d{1,12})$/.exec(n.collapse_key || '') : null;
  return m ? Number(m[1]) : null;
}

/** Whatever goes wrong here never touches the request. */
function log(type, message, details, { source = 'admin', severity = 'info', ip = null } = {}) {
  try { activity.log(type, message, { source, severity, ipAddress: ip, details }); } catch (e) { logger.warn({ err: e.message, type }, 'mcp: activity not logged'); }
}

function waiting(r, steps) {
  log('mcp_request_waiting', `Claude Code: a request with ${steps} step${steps === 1 ? '' : 's'} waits for a confirmation`, { requestId: r.id, accessId: r.access_id, userId: r.owner_user_id, steps }, { source: 'claude' });
  tell('mcp_request_waiting', r, Math.max(1, Math.round((r.expires_at - Date.now()) / 1000)));
}

const ENDED = {
  done: ['mcp_request_done', 'Claude Code: a request was carried out', 'info'],
  failed: ['mcp_request_failed', 'Claude Code: a request was not carried out completely', 'warning'],
  changed: ['mcp_request_failed', 'Claude Code: a request was not carried out, something had changed', 'warning'],
  canceled: ['mcp_request_failed', 'Claude Code: a request was called off', 'warning'],
  needs_attention: ['mcp_request_attention', 'Claude Code: a request needs a look, the state of a step is not certain', 'error'],
};
function ended(r) {
  const [type, text, severity] = ENDED[r.state] || [];
  if (!type) return;
  log(type, text, { requestId: r.id, accessId: r.access_id, userId: r.owner_user_id, state: r.state, code: r.code }, { source: 'claude', severity });
  // however often something goes wrong: one notice of a kind in a while, the log has them all
  // only what ran without a question: the person waits for what they confirmed, and what nobody is sure about is always said
  const quiet = r.via === 'rule' && r.state !== 'needs_attention';
  // a trial says itself how it ended (netTrial.js)
  const trial = require('./store').steps(r.id).some((s) => /^trial_(?:returned|changed|replaced)/.test(s.code || ''));
  if (r.state !== 'done' && !trial && !(quiet && told(type, r.access_id))) tell(type, r);
}

const QUIET_MS = 10 * 60000;
/** Did the person hear a moment ago that something this access did alone went wrong? */
function told(type, accessId, now = Date.now()) {
  try {
    return getDb().prepare("SELECT 1 FROM notifications n JOIN mcp_requests r ON n.collapse_key = 'mcp-request:' || r.id WHERE r.access_id = ? AND r.via = 'rule' AND n.source = 'system' AND n.event_type = ? AND n.created_at > ? LIMIT 1").get(accessId, type, new Date(now - QUIET_MS).toISOString()) !== undefined;
  } catch { return false; }
}

/** Is there a notice on the phones about an open request of this access? */
function isWaiting(accessId) {
  try {
    return getDb().prepare("SELECT 1 FROM notifications n JOIN mcp_requests r ON n.collapse_key = 'mcp-request:' || r.id WHERE r.access_id = ? AND r.state = 'open' AND n.source = 'system' AND n.event_type = 'mcp_request_waiting' AND n.revoked_at IS NULL LIMIT 1").get(accessId) !== undefined;
  } catch { return false; }
}

/** Decided or over: the question disappears from every phone. */
function withdraw(id) {
  try {
    for (const n of getDb().prepare("SELECT id FROM notifications WHERE collapse_key = ? AND event_type = 'mcp_request_waiting' AND revoked_at IS NULL").all(keyOf(id))) require('../notify/hub').revoke(n.id);
  } catch (e) { logger.warn({ err: e.message }, 'mcp: notice not withdrawn'); }
}

/** The request a waiting notice of the core is about, null for anything else (a plugin can write any key into its own). */
function requestOfNotice(notificationId) {
  const n = getDb().prepare('SELECT source, event_type, collapse_key FROM notifications WHERE id = ?').get(notificationId);
  if (!n || n.source !== 'system' || n.event_type !== 'mcp_request_waiting') return null;
  const id = String(n.collapse_key || '').replace(/^mcp-request:/, '');
  return require('./store').isRequestId(id) ? id : null;
}

module.exports = { REJECT, END, full, withdrawFull, grantOfNotice, keyOf, log, access, onServer, factor, factorStays, factorOfNotice, waiting, ended, withdraw, isWaiting, requestOfNotice };
