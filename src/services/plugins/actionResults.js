'use strict';

// Results that come later (docs/plugins.md "Results that come later", since 1.389.0): a quick action another plugin
// ran with gc.actions.run is only under way when the run answers; the plugin that runs it reports how it ended.
//
//   runQuickAction({ …, runId }) → { ok: true, pending: true, … }     the plugin that runs it
//   gc.actions.run(…)            → { ok: true, pending: true, runId }  the plugin that asked
//   gc.actions.report({ runId, result: 'ok'|'failed'|'unknown', message? }) → { accepted }
//   hook actionResult({ runId, plugin, id, userId, result, message, at })  in the plugin that asked
//
// The runId goes to these two plugins only: never to a browser or an app, never into a log. Only the plugin that runs
// it can report, once, within OPEN_MS; anything else answers { accepted: false }, without saying why.
//
// A run is in memory while the plugin answers, in the table plugin_action_runs once it answered `pending` (a restart
// loses nothing), and gone when the result was handed over, after OPEN_MS, or with either plugin. Handed over only
// while it still holds: the person is there and enabled, the asking plugin may still run actions, and the person is
// still offered this action — otherwise it ends here, and neither plugin hears of it.

const crypto = require('node:crypto');
const logger = require('../../utils/logger');

const OPEN_MS = 2 * 60 * 60 * 1000;
const MAX_OPEN = 100;      // per pair of plugins: one that never reports does not use up the others' share
const SWEEP_MS = 60 * 1000;
const HOOK_MS = 10000;
const MAX_TRIES = 5;       // a hook that fails again and again
const MAX_TEXT = 120;
const SILENT = new Set(['ERR_TIMEOUT', 'ERR_NOT_RUNNING']);
// looks empty although it is no space: Hangul fillers, variation selectors, the empty braille cell …
const BLANK_RE = /[\s\p{Default_Ignorable_Code_Point}\u2800]/gu;
const RESULTS = new Set(['ok', 'failed', 'unknown']);
const RUN_ID_RE = /^[0-9a-f]{32}$/;

const db = () => require('../../db/connection').getDb();
const registry = () => require('./registry');
const runtime = () => require('./runtime');

const answering = new Map(); // runId → { target, report: { result, message, at } | null }: the plugin has not answered yet
const handing = new Set();   // runIds being handed over

/** A run begins: the id for the plugin that runs it. */
function begin(target) {
  const runId = crypto.randomBytes(16).toString('hex');
  answering.set(runId, { target, report: null });
  return runId;
}

/**
 * The plugin answered. With `pending` the run stays open → true: the caller gets the runId. false: no result will
 * come (not pending, or too many open ones).
 */
function answered(runId, { pending, caller, action, userId, interactive }) {
  const run = answering.get(runId);
  answering.delete(runId);
  if (!run || !pending) return false;
  const now = Date.now();
  const r = run.report;
  const made = db().prepare(`INSERT INTO plugin_action_runs (run_id, caller, target, action, user_id, interactive, created_at, result, message, reported_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM plugin_action_runs WHERE caller = ? AND target = ? AND created_at > ?) < ?`)
    .run(runId, caller, run.target, action, userId, interactive ? 1 : 0, now, r && r.result, r && r.message, r && r.at, caller, run.target, now - OPEN_MS, MAX_OPEN);
  if (!made.changes) { logger.warn({ caller, target: run.target }, 'quick action: too many open runs, its result will not be taken'); return false; }
  // after the caller has the answer with the runId
  if (r) setTimeout(() => { handOver(runId).catch(() => {}); }, 1000).unref();
  return true;
}

/** The message: text only, one line. */
function clean(v) {
  if (typeof v !== 'string') return null;
  // control characters, line separators, and what hides or turns text around
  const s = v.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/[\p{Cf}\p{Co}\p{Cs}]/gu, '').replace(/ {2,}/g, ' ').trim();
  const text = [...s].slice(0, MAX_TEXT).join('').trim();
  return text.replace(BLANK_RE, '') ? text : null;
}

/** gc.actions.report of plugin `target` (arguments checked by hostApi.js) → was it taken? */
function report(target, { runId, result, message }) {
  const now = Date.now();
  const text = clean(message);
  const run = answering.get(runId);
  if (run) {
    if (run.target !== target || run.report) return false;
    run.report = { result, message: text, at: now };
    return true;
  }
  const r = db().prepare('UPDATE plugin_action_runs SET result = ?, message = ?, reported_at = ? WHERE run_id = ? AND target = ? AND result IS NULL AND created_at > ?')
    .run(result, text, now, runId, target, now - OPEN_MS);
  if (!r.changes) return false;
  // not awaited: the check below asks the reporting plugin itself
  setImmediate(() => { handOver(runId).catch(() => {}); });
  return true;
}

const drop = (runId) => db().prepare('DELETE FROM plugin_action_runs WHERE run_id = ?').run(runId);

/** May the result go to the caller, as far as GateControl itself knows? { viewer } · false (never again) · null (not now). */
function stands(row) {
  const caller = registry().get(row.caller);
  if (!caller || !registry().get(row.target) || !(caller.manifest && caller.manifest.permissions && caller.manifest.permissions.actions)) return false;
  let viewer;
  try { viewer = require('./hostApi').actionViewer(caller, row.user_id, row.interactive === 1); } catch { return false; }
  return runtime().info(caller.id).state === 'running' && require('./index').evaluate(caller).run ? viewer : null;
}

/**
 * Give a reported result to the plugin that asked. What cannot be told now is tried again by sweep().
 * → the id of a plugin that did not answer (sweep() leaves its other results for the next time), else null.
 */
async function handOver(runId) {
  if (handing.has(runId)) return null;
  handing.add(runId);
  try {
    const find = () => db().prepare('SELECT * FROM plugin_action_runs WHERE run_id = ? AND result IS NOT NULL AND created_at > ?').get(runId, Date.now() - OPEN_MS);
    let row = find();
    if (!row) return null;
    let viewer = stands(row);
    if (viewer) {
      const offered = await require('./quickActions').offers(row.target, row.action, viewer.user, viewer.lang);
      if (offered === null) return row.target;
      if (!offered) { drop(runId); return null; }
      // that took a moment: everything else once more, right before it goes out
      row = find();
      if (!row) return null;
      viewer = stands(row);
    }
    if (viewer === false) { drop(runId); return null; }
    if (viewer === null) return row.caller;
    if (row.tries === 0) logResult(row);
    db().prepare('UPDATE plugin_action_runs SET tries = tries + 1 WHERE run_id = ?').run(runId);
    try {
      await runtime().call(row.caller, 'actionResult', {
        runId, plugin: row.target, id: row.action, userId: row.user_id, result: row.result, message: row.message, at: new Date(row.reported_at).toISOString(),
      }, HOOK_MS);
      drop(runId);
      return null;
    } catch (err) {
      logger.warn({ caller: row.caller, target: row.target, code: (err && err.code) || 'error' }, 'quick action: the result was not taken');
      if (row.tries + 1 >= MAX_TRIES) drop(runId);
      // it answered, with an error: that is about this result only
      return SILENT.has(err && err.code) || runtime().info(row.caller).state !== 'running' ? row.caller : null;
    }
  } finally { handing.delete(runId); }
}

/** One activity row per result: ids and how it ended, no text of the plugin, no runId. */
function logResult(row) {
  try {
    require('../activity').log('plugin_automation_result', `Quick action "${row.action}" of plugin "${row.target}" run via plugin "${row.caller}" ended (${row.result})`, {
      source: 'plugin', severity: row.result === 'ok' ? 'info' : 'warning',
      details: { plugin: row.caller, target: row.target, action: row.action, userId: row.user_id, result: row.result },
    });
  } catch { /* best-effort */ }
}

let sweeping = null;

/** Every minute: what is over goes, what could not be handed over is tried again. One at a time: a second call waits for the first. */
function sweep() {
  if (!sweeping) sweeping = sweepOnce().finally(() => { sweeping = null; });
  return sweeping;
}

async function sweepOnce() {
  db().prepare('DELETE FROM plugin_action_runs WHERE created_at <= ?').run(Date.now() - OPEN_MS);
  const silent = new Set(); // plugins that did not answer this time: one wait each, not one per result
  for (const r of db().prepare('SELECT run_id, caller, target FROM plugin_action_runs WHERE result IS NOT NULL ORDER BY reported_at').all()) {
    if (silent.has(r.caller) || silent.has(r.target)) continue;
    const id = await handOver(r.run_id);
    if (id) silent.add(id);
  }
}

/** A plugin was removed: its runs end, whichever side it was. */
function pluginRemoved(id) {
  for (const [runId, run] of answering) if (run.target === id) answering.delete(runId);
  db().prepare('DELETE FROM plugin_action_runs WHERE caller = ? OR target = ?').run(id, id);
}

/** A backup is being restored: nothing open survives (the accounts may be others), and none is in a backup. */
function dropAll() {
  answering.clear();
  db().prepare('DELETE FROM plugin_action_runs').run();
}

module.exports = { begin, answered, report, sweep, pluginRemoved, dropAll, clean, OPEN_MS, MAX_OPEN, MAX_TRIES, SWEEP_MS, RESULTS, RUN_ID_RE };
