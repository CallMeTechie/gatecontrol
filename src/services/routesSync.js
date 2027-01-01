'use strict';

const logger = require('../utils/logger');

// How long whoever changed something waits for the old state to be there again; after that it goes on by itself.
const PUT_BACK_MS = 5000;
/** What is stored is the old state again: the web server gets it at once. Not there in time: the answer says so. */
async function putBack(label) {
  let t;
  const late = new Promise((r) => { t = setTimeout(() => r(false), PUT_BACK_MS); });
  const there = await Promise.race([require('./caddySync').syncUntilDone(`${label} taken back`), late]);
  clearTimeout(t);
  if (!there) require('../middleware/webServerState').say('putting_back');
}

/**
 * Run an async sync action (typically syncToCaddy) and revert the DB
 * to a known-good state if it fails.
 *
 * The five route-mutation paths (create, update, remove, toggle, batch)
 * all follow the same shape:
 *
 *   1. mutate the DB (insert / update / delete / set enabled flag)
 *   2. await syncToCaddy() — push the new config to the local Caddy
 *   3. on failure: run a path-specific rollback that puts the DB row
 *      back the way it was, then re-throw the original sync error so
 *      the API caller sees "sync failed", not "rollback succeeded".
 *
 * syncToCaddy gives false, without an error, when the web server could not be
 * asked or belongs to another instance. Nothing is rolled back then: what was
 * stored stays, and caddySync.noted() tells the caller and tries on.
 *
 * Rollback failures are LOGGED but do NOT replace the sync error in
 * the propagation chain — the caller cares about the sync failure;
 * the rollback failure is a secondary inconsistency for ops to
 * investigate.
 *
 * `syncFn` is passed as an argument (rather than imported from
 * ./caddyConfig directly) to keep this helper trivially testable
 * with fake functions and no module mocking.
 */
async function withCaddySync(syncFn, rollback, label = 'route mutation') {
  let result;
  try {
    result = await syncFn();
  } catch (err) {
    try {
      await rollback(err);
    } catch (rbErr) {
      logger.error(
        { err: rbErr.message, label, syncErr: err.message },
        'Rollback failed after Caddy sync error — DB may be inconsistent with Caddy',
      );
    }
    // the web server may have taken it all the same (its answer came too late), and it may start anew before the next change
    try {
      require('./caddyConfig').persistStored();
      await putBack(label);
    } catch (e) { logger.warn({ err: e.message, label }, 'the web server is not looked at again by itself'); }
    throw err;
  }
  if (result === false) require('./caddySync').noted(false);
}

// Answer budget of a delete (config.caddy.answerBudgetMs): resolves true when
// `job` settles within `ms` (rejects with its error), false when it is still
// running then — the API answers 202 { pending } and the job finishes in the
// background. ms <= 0: wait for the job.
function settledWithin(job, ms) {
  if (!(ms > 0)) return job.then(() => true);
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  return Promise.race([job.then(() => true), late]).finally(() => clearTimeout(timer));
}

/**
 * Is a delete through within its answer budget? For the access for Claude Code there is none: a „done“ in its log has to be
 * true, and mcp/dispatch.js itself says when it took too long. names: what was deleted, as people know it; what: for the server log.
 */
async function deletedInTime(job, names, what = 'Route delete') {
  const actor = require('../utils/actor').current();
  if (await settledWithin(job, actor && actor.kind === 'claude' ? 0 : require('../../config/default').caddy.answerBudgetMs)) return true;
  // nobody may be looking at the page any more that was told „pending“
  job.catch((err) => {
    logger.error({ names, error: err.message }, `${what}: Caddy sync failed after the answer — restored`);
    try { require('./activity').log('route_delete_failed', `Not deleted, the web server did not take it: ${names.join(', ')}`, { source: 'system', severity: 'error', details: { names } }); } catch { /* the log is best effort */ }
  });
  return false;
}

module.exports = { withCaddySync, settledWithin, deletedInTime };
