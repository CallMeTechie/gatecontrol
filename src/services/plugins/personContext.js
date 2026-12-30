'use strict';

// Which person is talking to a plugin right now (since phase 3a).
//
// Some host APIs may only act for the person who is using the plugin at this
// moment — e.g. gc.homeNetwork.presence.setConsent: only the person
// themselves switches the presence over the home network on, never the
// plugin for somebody else, never an administrator for a family member.
// The plugin API routes (routes/api/plugins.js forwarder: admin page, portal,
// app) run the forwarded request inside run(); a host call of that plugin
// while it is in flight sees the person with has().
//
// Only requests of a signed-in person count: the portal without sign-in
// (device trust only) and kiosk devices do not (routes decide via `eligible`).

const marks = require('../remote/accessMarks');

const active = new Map(); // pluginId → Map(userId → { read, write, origins, starts })

function entry(pluginId, userId) {
  let m = active.get(pluginId);
  if (!m) { m = new Map(); active.set(pluginId, m); }
  let e = m.get(userId);
  if (!e) { e = { read: 0, write: 0, origins: [], starts: [] }; m.set(userId, e); }
  return e;
}

function release(pluginId, userId, kind, origin, start) {
  const m = active.get(pluginId);
  const e = m && m.get(userId);
  if (!e) return;
  e[kind] = Math.max(0, e[kind] - 1);
  const i = origin ? e.origins.indexOf(origin) : -1;
  if (i >= 0) e.origins.splice(i, 1);
  e.starts.splice(e.starts.indexOf(start), 1);
  if (!e.read && !e.write) m.delete(userId);
  if (!m.size) active.delete(pluginId);
}

/**
 * Run `fn` while `userId` is the person in a request to `pluginId`.
 * `write`: the request changes something (POST/PUT/PATCH/DELETE). `origin`: where it comes from — the login
 * ('web:<digest>', userSessions.originOf) or the app token ('app:<id>'), for origins().
 */
async function run(pluginId, userId, write, fn, origin = null) {
  if (typeof pluginId !== 'string' || !Number.isSafeInteger(userId) || userId <= 0) return fn();
  const kind = write ? 'write' : 'read';
  const e = entry(pluginId, userId);
  e[kind]++;
  if (origin) e.origins.push(origin);
  const start = marks.now();
  e.starts.push(start);
  try { return await fn(); } finally { release(pluginId, userId, kind, origin, start); }
}

/** Where the requests of `userId` to `pluginId` in flight come from (usually one): the logins and app tokens. */
function origins(pluginId, userId) {
  const m = active.get(pluginId);
  const e = m && m.get(userId);
  return e ? [...new Set(e.origins)] : [];
}

/** Where the access marks (remote/accessMarks.js) stood when the oldest of these requests began; now without one. */
function startedAt(pluginId, userId) {
  const m = active.get(pluginId);
  const e = m && m.get(userId);
  return e && e.starts.length ? Math.min(...e.starts) : marks.now();
}

/** Is a request of `userId` to `pluginId` in flight (with `write`: a changing one)? */
function has(pluginId, userId, { write = false } = {}) {
  const m = active.get(pluginId);
  const e = m && m.get(userId);
  if (!e) return false;
  return write ? e.write > 0 : (e.read + e.write) > 0;
}

/**
 * The people with a changing request (POST/PUT/PATCH/DELETE) to `pluginId`
 * in flight right now, by id (phase 3b: gc.homeNetwork.internet acts on
 * behalf of such a person — the actor — for somebody else, e.g. a parent
 * pausing a child's internet).
 */
function writers(pluginId) {
  const m = active.get(pluginId);
  if (!m) return [];
  return [...m.entries()].filter(([, e]) => e.write > 0).map(([uid]) => uid).sort((a, b) => a - b);
}

/** Has `userId` a changing request in flight to ANY plugin right now (a person who is acting at this moment)? */
function writing(userId) {
  for (const m of active.values()) { const e = m.get(userId); if (e && e.write > 0) return true; }
  return false;
}

function _resetForTest() { active.clear(); }

module.exports = { run, has, origins, startedAt, writers, writing, _resetForTest };
