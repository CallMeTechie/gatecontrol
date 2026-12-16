'use strict';

// The hooks of „GateControl-Schlüssel im Fernzugriff“ to the plugins with permissions.remote (docs/plugins.md
// "Remote access", gc.remote version 11) — batched (≤ 1×/s), never awaited, a failure lands in the plugin's log:
//
//   gatewaySshChanged { changed: [{ peerId, name, enabled, mode, reason }] }
//       reason: switched_on | switched_off | renamed | gateway_deleted | gateway_disabled | gateway_enabled |
//               not_allowed | allowed | key_created | key_revoked | key_rotated | share_changed | line_changed
//       (the SDK: gc.remote.on('gatewaySsh', handler)) — the plugin reconciles its devices of kind "gateway"
//   coreKeyChanged { phase, fingerprint, next, allowed }
//       phase: created | started | finished | revoked | allowed | not_allowed
//       (the SDK: gc.remote.on('coreKey', handler)) — the plugin re-reads gc.remote.coreKey.info()
//
// Never an address, never a key: names, ids, fingerprints.

const logger = require('../../utils/logger');

const HOOK_MS = 10000;
const BATCH_MS = 1000;
const MAX = 500;
const GW_REASONS = new Set(['switched_on', 'switched_off', 'renamed', 'gateway_deleted', 'gateway_disabled', 'gateway_enabled', 'not_allowed', 'allowed',
  'key_created', 'key_revoked', 'key_rotated', 'share_changed', 'line_changed']);
const KEY_PHASES = new Set(['created', 'started', 'finished', 'revoked', 'allowed', 'not_allowed']);

let pendingGw = new Map(); // peerId → entry (the last reason wins)
let pendingKey = [];
let timer = null;

function remotePlugins() {
  const runtime = require('../plugins/runtime');
  let rows;
  try { rows = require('../plugins/registry').list(); } catch { return []; }
  return rows.filter((p) => p.manifest && p.manifest.permissions && p.manifest.permissions.remote === true)
    .filter((p) => { try { return runtime.info(p.id).state === 'running'; } catch { return false; } });
}

function schedule() {
  if (timer) return;
  timer = setTimeout(flush, module.exports._batchMs != null ? module.exports._batchMs : BATCH_MS);
  if (timer.unref) timer.unref();
}

/** One gateway changed (peerId, reason). Never throws. */
function gateway(peerId, reason, extra = {}) {
  try {
    const id = Number(peerId);
    if (!Number.isSafeInteger(id) || id <= 0 || !GW_REASONS.has(reason)) return;
    let row = null;
    try { row = require('./gateway').gatewayRow(id); } catch { row = null; }
    let enabled = false;
    let mode = null;
    if (row) {
      try {
        const gw = require('./gateway');
        enabled = !!(gw.settingsOf(id).enabled && require('./keys').enabled());
        mode = gw.modeOf(row, gw.telemetryOf(row));
      } catch { /* row gone meanwhile */ }
    }
    pendingGw.set(id, { peerId: id, name: extra.name || (row ? row.name : null), enabled, mode, reason });
    schedule();
  } catch (e) { logger.debug({ err: e.message }, 'gatewaySshChanged not queued'); }
}

/** Every gateway whose switch is on (key or global switch changed). */
function allGateways(reason) {
  try {
    const gw = require('./gateway');
    const ids = require('../../db/connection').getDb().prepare("SELECT id FROM peers WHERE peer_type = 'gateway'").all().map((r) => r.id);
    for (const id of ids) { if (gw.settingsOf(id).enabled) gateway(id, reason); }
  } catch (e) { logger.debug({ err: e.message }, 'gatewaySshChanged (all) not queued'); }
}

/** The key changed (phase). Never throws. */
function coreKey(phase) {
  try {
    if (!KEY_PHASES.has(phase)) return;
    const keys = require('./keys');
    const s = keys.state();
    pendingKey.push({ phase, fingerprint: s.current ? 'SHA256:' + s.current.fingerprint : null, next: s.next ? 'SHA256:' + s.next.fingerprint : null, allowed: keys.remoteAllowed() });
    if (pendingKey.length > 20) pendingKey = pendingKey.slice(-20);
    schedule();
  } catch (e) { logger.debug({ err: e.message }, 'coreKeyChanged not queued'); }
}

function deliver(p, name, payload, ms) {
  let call;
  try { call = require('../plugins/runtime').call(p.id, name, payload, ms); } catch (e) { call = Promise.reject(e); }
  Promise.resolve(call).catch((e) => {
    try { require('../plugins/registry').addLog(p.id, e && e.stopped ? 'debug' : 'warn', name + ' failed: ' + String((e && e.message) || e).slice(0, 200)); } catch { /* db closed */ }
  });
}

function flush() {
  if (timer) { clearTimeout(timer); timer = null; }
  const changed = [...pendingGw.values()].slice(0, MAX);
  const phases = pendingKey;
  pendingGw = new Map();
  pendingKey = [];
  if (!changed.length && !phases.length) return;
  let plugins;
  try { plugins = remotePlugins(); } catch { return; }
  const ms = module.exports._hookMs || HOOK_MS;
  for (const p of plugins) {
    // the key first: a plugin that hears "revoked" knows why its gateways went
    for (const k of phases) deliver(p, 'coreKeyChanged', k, ms);
    if (changed.length) deliver(p, 'gatewaySshChanged', { changed }, ms);
  }
}

module.exports = { gateway, allGateways, coreKey, flush, GW_REASONS, KEY_PHASES, _batchMs: null, _hookMs: null };
