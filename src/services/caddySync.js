'use strict';

const logger = require('../utils/logger');
const { withTask } = require('../utils/loopStall');

// Coalesce rapid syncToCaddy() calls from parallel callers (monitor check
// cycles, the access reconciler, etc.). Without this a flapping upstream
// would trigger one Caddy admin-API POST /load per circuit-breaker state
// transition, and a batchSize=10 parallel check could push 10 syncs at once
// that racily overwrite each other's config. Shared so the reconciler +
// monitor + any future caller funnel through one coalesced entry point.
let pendingSync = null;
/** Whoever joins one that is under way hears of its end as well. */
const requestCaddySync = async () => { noted(await shared()); };
async function shared() {
  if (pendingSync) return pendingSync;
  pendingSync = (async () => {
    // One tick to let a burst of near-simultaneous state changes land
    // before we actually POST /load once for all of them.
    await new Promise(r => setImmediate(r));
    try {
      const { syncToCaddy } = require('./routes');
      return await syncToCaddy();
    } finally {
      pendingSync = null;
    }
  })();
  return pendingSync;
}

// What is stored must reach the web server although it does not answer right now, as after restoring a backup: there is no
// „next change“ to wait for, and until then it goes on serving what it had. Tried on in growing intervals until it works,
// after a restart as well (caddy_sync_pending in the settings).
const PENDING = 'caddy_sync_pending';
const times = { firstMs: 3000, maxMs: 60000 };
let retry = null;

const settings = () => require('./settings');
const isPending = () => settings().get(PENDING, '') === '1';

// ─── Stored, but the web server does not have it ───

// The web server says no without an error (false) when it could not be asked, or belongs to another instance. What was stored
// stays: nothing is loosened again behind anybody's back. Whoever changed it hears of it with the answer (`web_server`).
const { AsyncLocalStorage } = require('node:async_hooks');
const asked = new AsyncLocalStorage();
const say = (state) => { const box = asked.getStore(); if (box) box.state = state; };

/** After every sync, with what it gave back. false: tell whoever waits for it, and try on, but not at a web server of another instance. */
function noted(result) {
  if (result === true) {
    say(null);
    if (isPending()) { settings().set(PENDING, ''); if (retry) { clearTimeout(retry); retry = null; } }
    return;
  }
  if (result !== false) return;
  if (require('./caddyConfig').isForeign()) return say('other_instance');
  say('pending');
  if (!isPending()) settings().set(PENDING, '1');
  if (!retry) later('change', times.firstMs);
}
/** For the API: a change that is stored, but not in the web server yet, says so in its answer. */
function answers(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const box = { state: null };
  const { json } = res;
  res.json = function told(body) { return json.call(this, box.state && res.statusCode < 400 && body && typeof body === 'object' && !Array.isArray(body) ? { ...body, web_server: box.state } : body); };
  return asked.run(box, next);
}

/** One try now; when it does not work the rest goes on by itself. → did it work? */
async function syncUntilDone(reason, wait = times.firstMs) {
  if (retry) { clearTimeout(retry); retry = null; }
  let err = null;
  try {
    // false: the web server could not be asked, or is not ours; nothing was loaded, without an error
    if ((await require('./caddyConfig').syncToCaddy()) === false) err = new Error('Caddy did not take the configuration');
  } catch (e) { err = e; }
  if (!err) {
    if (retry) { clearTimeout(retry); retry = null; }
    if (isPending()) { settings().set(PENDING, ''); logger.info({ reason }, 'Caddy has the stored configuration now'); }
    return true;
  }
  // never wait for the web server of another instance: it could be free for a moment, and it is not ours to take
  if (require('./caddyConfig').isForeign()) {
    say('other_instance');
    if (isPending()) settings().set(PENDING, '');
    logger.error({ reason }, 'Caddy belongs to another GateControl instance — not trying again');
    return false;
  }
  say('pending');
  if (!isPending()) settings().set(PENDING, '1');
  logger.warn({ reason, error: err.message, nextTryMs: wait }, 'Caddy does not have the stored configuration yet — trying again');
  later(reason, wait);
  return false;
}
function later(reason, wait) {
  if (retry) clearTimeout(retry);
  retry = setTimeout(() => {
    retry = null;
    withTask('caddy.retry', () => syncUntilDone(reason, Math.min(times.maxMs, Math.round(wait * 1.6)))).catch((e) => logger.error({ err: e.message }, 'Caddy sync retry broke'));
  }, wait);
  retry.unref();
}
/** Server start: what did not get there before goes on. */
function resume() { if (isPending()) later('restart', times.firstMs); }
function stop() { if (retry) clearTimeout(retry); retry = null; }

module.exports = { requestCaddySync, noted, answers, syncUntilDone, isPending, resume, stop, _resetForTest: (t) => { stop(); Object.assign(times, t); if (t) settings().set(PENDING, ''); } };
