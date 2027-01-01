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
// Addresses in the VPN of deleted devices: until the web server has forgotten them, whoever got one next would be let in by a
// list that was meant for somebody else (utils/ip.js does not hand them out).
const RELEASED = 'peers.released_ips';
const released = () => { try { const v = JSON.parse(settings().get(RELEASED, '[]')); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; } catch { return []; } };
/** Inside the transaction that deletes the devices; afterwards syncUntilDone(). */
const release = (ips) => { const all = [...new Set([...released(), ...ips.filter(Boolean)])]; if (all.length) settings().set(RELEASED, JSON.stringify(all)); };
const free = (ips) => { const now = released(); if (now.length) settings().set(RELEASED, JSON.stringify(now.filter((x) => !ips.includes(x)))); };
const isPending = () => settings().get(PENDING, '') === '1';

// ─── Stored, but the web server does not have it ───

// The web server says no without an error (false) when it could not be asked, or belongs to another instance. What was stored
// stays: nothing is loosened again behind anybody's back. Whoever changed it hears of it with the answer (`web_server`).
const { say } = require('../middleware/webServerState');

/** After every sync, with what it gave back. false: tell whoever waits for it, and try on, but not at a web server of another instance. */
function noted(result) {
  if (result === true) {
    say(null);
    // addresses of deleted devices wait for the next try of syncUntilDone(), which hands them out again
    if (isPending()) { settings().set(PENDING, ''); if (retry && !released().length) { clearTimeout(retry); retry = null; } }
    return;
  }
  if (result !== false) return;
  if (require('./caddyConfig').isForeign()) { say('other_instance'); return watch(); }
  say('pending');
  if (!isPending()) settings().set(PENDING, '1');
  if (!retry) later('change', times.firstMs);
}

// The web server of another instance: left alone, but what was changed meanwhile has to get there once it is ours again.
let looking = null;
function watch() {
  if (looking) return;
  looking = setInterval(() => {
    withTask('caddy.ours', async () => {
      if (!await require('./caddyConfig').isOurs()) return;
      clearInterval(looking); looking = null;
      await syncUntilDone('the web server is ours again');
    }).catch((e) => logger.warn({ err: e.message }, 'owner of the web server not looked at'));
  }, times.maxMs);
  looking.unref();
}

/** One try now; when it does not work the rest goes on by itself. → did it work? */
async function syncUntilDone(reason, wait = times.firstMs) {
  if (retry) { clearTimeout(retry); retry = null; }
  let err = null;
  // those of now: what is deleted while it is at work waits for the next one
  const gone = released();
  try {
    // false: the web server could not be asked, or is not ours; nothing was loaded, without an error
    if ((await require('./caddyConfig').syncToCaddy()) === false) err = new Error('Caddy did not take the configuration');
  } catch (e) { err = e; }
  if (!err) {
    free(gone);
    if (retry) { clearTimeout(retry); retry = null; }
    if (isPending()) { settings().set(PENDING, ''); logger.info({ reason }, 'Caddy has the stored configuration now'); }
    return true;
  }
  // never wait for the web server of another instance: it could be free for a moment, and it is not ours to take
  if (require('./caddyConfig').isForeign()) {
    say('other_instance');
    watch();
    free(gone);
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
function resume() { if (isPending() || released().length) later('restart', times.firstMs); }
function stop() { if (retry) clearTimeout(retry); retry = null; if (looking) clearInterval(looking); looking = null; }

module.exports = { requestCaddySync, noted, syncUntilDone, isPending, released, release, resume, stop, _resetForTest: (t) => { stop(); Object.assign(times, t); if (t) for (const k of [PENDING, RELEASED]) settings().set(k, ''); } };
