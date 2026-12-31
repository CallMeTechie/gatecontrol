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
async function requestCaddySync() {
  if (pendingSync) return pendingSync;
  pendingSync = (async () => {
    // One tick to let a burst of near-simultaneous state changes land
    // before we actually POST /load once for all of them.
    await new Promise(r => setImmediate(r));
    try {
      const { syncToCaddy } = require('./routes');
      await syncToCaddy();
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
    free(gone);
    if (isPending()) settings().set(PENDING, '');
    logger.error({ reason }, 'Caddy belongs to another GateControl instance — not trying again');
    return false;
  }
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
function stop() { if (retry) clearTimeout(retry); retry = null; }

module.exports = { requestCaddySync, syncUntilDone, isPending, released, release, resume, stop, _resetForTest: (t) => { stop(); Object.assign(times, t); if (t) for (const k of [PENDING, RELEASED]) settings().set(k, ''); } };
