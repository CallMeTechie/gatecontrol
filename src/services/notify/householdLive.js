'use strict';

// Live notices for a person signed in on a household device (services/householdSignin.js).
//
// A household TV belongs to nobody: no personal push is ever queued for it
// (notify/router.js). While a person is signed in on it, that person's new
// mails and chat messages appear on the TV as a short overlay — like on the
// phone, with the sender and the subject / short text the push carries, and
// only on the push stream that is open right now:
//
//   event: household_notice   { id, kind: 'mail'|'chat', title, body, at, sid }
//
// Never stored (no delivery row, no inbox, no SSE id, no replay after a
// reconnect, dropped under backpressure), never a system notification on the
// TV. `sid` is the start of the SHA-256 of the session the server holds for
// that TV: the TV shows the notice only while exactly this session is its own.
// Without a session nothing goes out; a session that ended, expired or whose
// person may no longer sign in reaches nothing (householdSignin.activeFor).
// During the person's quiet hours (notify_user_prefs quiet_from / quiet_to in
// their time zone, else the server's — router.inQuietHours) no notice goes to
// the TV: on the phone the push still arrives, silently. Only a critical push
// with "Kritische trotzdem" on (critical_bypass) still shows, as it rings on
// the phone too.
//
// The plugins' realtime events of Mail and the messenger (gc.events.emit for
// the person) reach the TV's stream the same way, so an open Nachrichten page
// follows along (plugins/events.js).

const stream = require('./stream');
const store = require('./store');
const sanitize = require('./sanitize');
const logger = require('../../utils/logger');

/** Push topics shown on the TV during a session → the kind of the notice. */
const SESSION_TOPICS = Object.freeze({
  'plugin:gatecontrol-mail:mail': 'mail',
  'plugin:gatecontrol-messenger:message': 'chat',
});

/** Plugins whose realtime events for the person also reach the TV during a session. */
const SESSION_EVENT_PLUGINS = Object.freeze(['gatecontrol-mail', 'gatecontrol-messenger']);

const TITLE_MAX = 120;
const BODY_MAX = 160;
const SID_LEN = 16;
const EVENT = 'household_notice';

function signin() { return require('../householdSignin'); }

function kindOf(topic) {
  return Object.prototype.hasOwnProperty.call(SESSION_TOPICS, topic) ? SESSION_TOPICS[topic] : null;
}

/** Running sessions of these people on household TVs: [{ tokenId, userId, sid }]. */
function sessionsOf(userIds) {
  const ids = [...new Set((userIds || []).filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (!ids.length) return [];
  return signin().activeFor(ids).map((s) => ({ tokenId: s.tokenId, userId: s.userId, sid: String(s.hash).slice(0, SID_LEN) }));
}

/** Only the first line(s) a phone shows: plain text, short. */
function clip(value, max) {
  const s = sanitize.line(String(value == null ? '' : value).replace(/\s+/g, ' '), max * 4);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** In the person's quiet hours, the TV stays silent (only a critical push with critical_bypass on goes through). */
function quiet(router, userId, ms, critical) {
  const prefs = router.userPrefs(userId);
  if (!router.inQuietHours(prefs, ms)) return false;
  return !(critical && prefs.critical_bypass !== 0);
}

/**
 * A notification that just went out (hub.deliverNew / bundle): a notice on the TVs where one of its people is signed
 * in. Only plugin pushes to named people (route.users) of a session topic; people whose push was routed into a chat
 * (`skip`) get the chat message instead. Respects the person's topic switch and quiet hours. → number of TVs written to
 */
function notify(notif, route, skip = []) {
  if (!notif || notif.kind === 'data' || notif.revoked_at) return 0;
  const kind = kindOf(notif.topic);
  if (!kind || !route || !Array.isArray(route.users) || !route.users.length) return 0;
  const router = require('./router');
  const skipped = new Set(skip || []);
  const ms = store.now();
  const critical = notif.priority === 'critical';
  const people = route.users.filter((u) => !skipped.has(u) && router.topicOn(u, notif.topic) && !quiet(router, u, ms, critical));
  const sessions = sessionsOf(people);
  if (!sessions.length) return 0;
  const title = clip(notif.title, TITLE_MAX);
  if (!title) return 0;
  const base = { id: notif.id, kind, title, body: clip(notif.body, BODY_MAX), at: new Date().toISOString() };
  let n = 0;
  for (const s of sessions) {
    const conn = stream.get(s.tokenId);
    if (conn && stream.writeEvent(conn, EVENT, { ...base, sid: s.sid })) n += 1;
  }
  if (n) logger.debug({ id: notif.id, kind, tvs: n }, 'household notice sent');
  return n;
}

/** A plugin's realtime event for `users` (plugins/events.js): also to the TVs where one of them is signed in. */
function pluginEvent(pluginId, users, payload) {
  if (!SESSION_EVENT_PLUGINS.includes(pluginId)) return 0;
  let n = 0;
  for (const s of sessionsOf(users)) {
    const conn = stream.get(s.tokenId);
    if (conn && !conn.closed && stream.writeEvent(conn, 'plugin', payload)) n += 1;
  }
  return n;
}

module.exports = { SESSION_TOPICS, SESSION_EVENT_PLUGINS, EVENT, TITLE_MAX, BODY_MAX, SID_LEN, kindOf, sessionsOf, notify, pluginEvent };
