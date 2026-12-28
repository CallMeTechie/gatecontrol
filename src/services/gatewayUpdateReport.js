'use strict';

// Why the self-update of a gateway failed (docs/feature-gateway-auto-update.md "Bericht nach einem
// gescheiterten Update"). Two sources:
//
//   heartbeat   last_pull_ok / gateway_version (every gateway): that it failed and which version runs now
//   report      POST /api/v1/gateway/update-report (gateway with src/update/report.js): phase, reason and log —
//               source 'start': the new version itself, right before it stops; 'host': the version that runs
//               again, with what update.sh kept
//
// One failure per gateway, in gateway_meta.update_failure (JSON). It stays until the gateway runs the target
// version, a new update is requested or an administrator dismisses it. A gateway that never sends a report
// still gets the failure, without a log.

const { getDb } = require('../db/connection');
const { compareVersions } = require('../utils/version');
const { redactText } = require('../utils/supportRedact');
const logger = require('../utils/logger');

const MAX_LOG = 20_000;
const MAX_AGE_MS = 7 * 24 * 3600_000;
const REASONS = new Set(['pull_failed', 'no_space', 'up_failed', 'start_crash', 'unhealthy', 'health_timeout', 'out_of_memory', 'interrupted', 'not_changed', 'unknown']);
const PHASES = new Set(['pull', 'up', 'health', 'start', 'unknown']);

const version = (v) => (typeof v === 'string' && /^v?\d{1,6}(\.\d{1,6}){0,2}(-[0-9A-Za-z.]{1,32})?$/.test(v.trim()) ? v.trim().replace(/^v/i, '') : null);
const count = (v) => (Number.isSafeInteger(v) && v >= 0 && v < 1e6 ? v : null);
const requestId = (v) => (typeof v === 'string' && /^[0-9A-Za-z_-]{1,64}$/.test(v) ? v : null);

/** Second pass after the gateway's own: secrets, and the name of this server */
function cleanLog(v) {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  let s = redactText(v.slice(0, MAX_LOG).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''));
  try {
    const host = new URL(process.env.GC_BASE_URL || '').hostname;
    if (host && host !== 'localhost') s = s.split(host).join('***');
  } catch { /* no base URL */ }
  return s.trim();
}

function load(peerId) {
  const row = getDb().prepare(`SELECT p.name, gm.update_request_id, gm.update_requested_at, gm.update_target_version, gm.update_failure, gm.last_health
    FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id WHERE gm.peer_id = ?`).get(peerId);
  if (!row) return null;
  let failure = null;
  try { failure = row.update_failure ? JSON.parse(row.update_failure) : null; } catch { failure = null; }
  return { row, failure };
}
function save(peerId, failure) {
  getDb().prepare('UPDATE gateway_meta SET update_failure = ? WHERE peer_id = ?').run(failure ? JSON.stringify(failure) : null, peerId);
}
const reached = (running, target) => !!(version(running) && version(target) && compareVersions(version(running), version(target)) >= 0);

function announce(peerId, name, f) {
  require('./activity').log('gateway_update_failed',
    `Update of gateway "${name}" to ${f.target || 'the newest version'} failed (${f.reason})${f.running ? `, it runs ${f.running}` : ''}`,
    { source: 'system', severity: 'warning', details: { peer_id: peerId, peer_name: name, target: f.target, running: f.running, reason: f.reason, request_id: f.request_id } });
}

/** Every heartbeat (after last_health was stored). Never throws. */
function onHeartbeat(peerId, telemetry) {
  try {
    const t = telemetry || {};
    const cur = load(peerId);
    if (!cur) return;
    const { row } = cur;
    let { failure } = cur;
    if (failure && failure.confirmed && reached(t.gateway_version, failure.target)) { save(peerId, null); failure = null; }
    if (!row.update_request_id) return;
    const { state } = require('./gateways')._deriveUpdateState(row, t);
    if (state === 'done') { if (failure) save(peerId, null); return; }
    if (state !== 'failed') return;
    const same = failure && failure.request_id === row.update_request_id;
    if (same && failure.confirmed) return;
    const base = same ? failure : { request_id: row.update_request_id, phase: 'unknown', reason: 'unknown', log: '', at: Date.now() };
    const f = {
      ...base,
      confirmed: true,
      target: row.update_target_version || base.target || null,
      running: version(t.gateway_version),
      // ok=true with the old version: the download failed, nothing was rolled back (update.sh before the report)
      reason: base.reason === 'unknown' && t.last_pull_ok === true ? 'not_changed' : base.reason,
    };
    save(peerId, f);
    announce(peerId, row.name, f);
  } catch (err) { logger.warn({ err: err.message, peerId }, 'gateway update outcome not recorded'); }
}

/** The report of a gateway → { accepted } ; throws { code: 'invalid' } on a wrong shape. */
function ingest(peerId, body) {
  const b = body && typeof body === 'object' ? body : {};
  const rid = requestId(b.request_id);
  if (!rid) throw Object.assign(new Error('request_id_required'), { code: 'invalid' });
  const cur = load(peerId);
  if (!cur) return { accepted: false };
  const { row, failure } = cur;
  const source = b.source === 'start' ? 'start' : 'host';
  const known = failure && failure.request_id === rid;
  const at = Number.isSafeInteger(b.at) && b.at > 0 && b.at <= Date.now() + 86_400_000 ? b.at : Date.now();
  // Another update runs or failed since: too late. Neither known: only what a gateway reports by itself soon after
  if (!known && row.update_request_id !== rid && (row.update_request_id || failure || source === 'start' || Date.now() - at > MAX_AGE_MS)) return { accepted: false };
  const log = cleanLog(b.log);
  const prev = known ? failure : null;
  const reason = REASONS.has(b.reason) ? b.reason : 'unknown';
  // the report of the version that failed says more than what the old one can derive from its files
  const keepReason = prev && prev.reason !== 'unknown' && prev.reason !== 'not_changed' && reason === 'unknown';
  const f = {
    request_id: rid,
    confirmed: source === 'host' || !!(prev && prev.confirmed),
    target: (known && failure.target) || row.update_target_version || version(b.target_version),
    running: source === 'host' ? version(b.running_version) || (prev && prev.running) || null : (prev && prev.running) || null,
    phase: keepReason ? prev.phase : (PHASES.has(b.phase) ? b.phase : 'unknown'),
    reason: keepReason ? prev.reason : reason,
    exit_code: count(b.exit_code) ?? (prev ? prev.exit_code ?? null : null),
    restarts: count(b.restarts) ?? (prev ? prev.restarts ?? null : null),
    oom: b.oom === true || !!(prev && prev.oom),
    rolled_back: typeof b.rolled_back === 'boolean' ? b.rolled_back : (prev ? prev.rolled_back ?? null : null),
    at,
    log,
  };
  // keep the error of the new version when the later report does not have it
  if (prev && prev.log && source === 'start' && prev.confirmed) f.log = prev.log;
  else if (prev && prev.start_log && !log.includes(prev.start_log.slice(0, 200))) f.log = `${prev.start_log}\n\n${log}`.slice(0, MAX_LOG);
  if (source === 'start') f.start_log = log.slice(0, 6000); else if (prev && prev.start_log) f.start_log = prev.start_log;
  if (f.running && reached(f.running, f.target)) return { accepted: false };
  save(peerId, f);
  if (f.confirmed && !(prev && prev.confirmed)) announce(peerId, row.name, f);
  return { accepted: true };
}

/** For the list of the gateways: without the log; null = nothing to show. `state` = _deriveUpdateState */
function summary(json, state) {
  let f = null;
  try { f = json ? JSON.parse(json) : null; } catch { f = null; }
  // reported by the starting version only: shown once the update is over
  if (!f || state === 'updating' || state === 'done') return null;
  return {
    target: f.target || null, running: f.running || null, reason: REASONS.has(f.reason) ? f.reason : 'unknown', phase: f.phase || 'unknown',
    exit_code: f.exit_code ?? null, rolled_back: f.rolled_back ?? null, at: f.at || null, has_log: !!f.log,
  };
}

function logOf(peerId) {
  const cur = load(peerId);
  return cur && cur.failure ? String(cur.failure.log || '') : null;
}

function clear(peerId) { save(peerId, null); }

module.exports = { onHeartbeat, ingest, summary, logOf, clear, MAX_LOG };
