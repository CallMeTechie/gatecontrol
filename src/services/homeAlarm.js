'use strict';

// Hausalarm for plugins (permissions.homeAlarm, docs/plugins.md "Home alarm",
// docs/feature-wlan-guard.md "Plugins").
//
// The WLAN-Wächter (services/wlanGuard.js) classifies an incident on the server:
// "hoch" (radio flood and a watched device gone within ± 2 min), "mittel" (one
// stage alone, or the radio sensor down) and the all-clear. Every transition is
// recorded here and handed to the plugins with the permission:
//
//   raised    a new incident, or a higher level (mittel → hoch)   wlanGuard.announce(), onSensorDown()
//   cleared   the all-clear (wlan_clear, wlan_sensor_up)            wlanGuard.finish()
//
// New figures of a running alarm (wlanGuard.refresh(), at most every 60 s) are
// no transition: no hook. The hook homeAlarm is best-effort like homePresence,
// devicesChanged and cameraEvent (never awaited, errors in the plugin's log).
// So that nothing is lost across a restart, every transition is stored with a
// cursor (`seq`, rising, never reused) for 24 hours: gc.homeAlarm.events({ after })
// returns what a plugin missed, `id` deduplicates. Payloads carry counters and
// the gateway's name only — never a MAC address, a BSSID or a device name.

const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const HOOK_MS = 10000;
const KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_ROWS = 5000;
const EVENTS_DEFAULT = 100;
const EVENTS_MAX = 500;
// line: landline gone (cause "router", services/uplinkFailover.js) and watched devices gone within ± 2 min
const KINDS = ['attack', 'outage', 'deauth', 'sensor', 'line'];

class HomeAlarmError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

function db() { return getDb(); }
function iso(ms) { return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null; }
function json(s, d = null) { try { return s ? JSON.parse(s) : d; } catch { return d; } }
function count(list) { return Array.isArray(list) ? list.length : 0; }

function gatewayName(peerId) {
  try {
    const r = db().prepare('SELECT name FROM peers WHERE id = ?').get(Number(peerId));
    return r ? r.name : null;
  } catch { return null; }
}

/** The kind of an incident when no push type is at hand: 'sensor' | 'attack' | 'deauth' | 'outage'. */
function kindOf(inc) {
  if (inc.kind === 'sensor') return 'sensor';
  try {
    const r = db().prepare("SELECT kind FROM home_alarm_events WHERE incident_id = ? AND type = 'raised' ORDER BY id DESC LIMIT 1").get(inc.id);
    if (r && KINDS.includes(r.kind)) return r.kind;
  } catch { /* table missing: computed below */ }
  const d = inc.data || {};
  if (inc.level === 'high') return d.line && !d.deauth ? 'line' : 'attack';
  return d.deauth && !d.maxDown && !count(d.down) ? 'deauth' : 'outage';
}

/** The hook's payload of one transition (seq is set once stored). */
function payloadOf(inc, type, kind, now) {
  const sensor = inc.kind === 'sensor';
  const d = inc.data || {};
  const gatewayId = Number(inc.peer_id);
  const level = type === 'cleared' ? 'clear' : (inc.level === 'high' ? 'high' : 'medium');
  return {
    id: `wa:${gatewayId}:${inc.id}:${level}`,
    seq: null,
    type,
    level,
    kind,
    cause: sensor ? null : (inc.cause || null),
    incidentId: inc.id,
    gatewayId,
    gateway: gatewayName(gatewayId),
    startedAt: iso(inc.started_at),
    endedAt: type === 'cleared' ? iso(inc.ended_at) : null,
    at: iso(now),
    // counters only — the incident's lists hold addresses and never leave the server
    watched: sensor ? null : count(d.watched),
    down: sensor ? null : (type === 'cleared' ? 0 : count(d.down)),
  };
}

function prune(now = Date.now()) {
  try {
    db().prepare('DELETE FROM home_alarm_events WHERE at < ?').run(now - KEEP_MS);
    db().prepare('DELETE FROM home_alarm_events WHERE id NOT IN (SELECT id FROM home_alarm_events ORDER BY id DESC LIMIT ?)').run(MAX_ROWS);
  } catch (e) { logger.debug({ err: e.message }, 'home alarm: prune failed'); }
}

/**
 * Store one transition and hand it to the plugins. Never throws (the guard goes on whatever happens here).
 * A transition already stored (same id) is not announced again. → the payload | null
 */
function record(inc, type, kind, now = Date.now()) {
  try {
    if (!inc || !Number.isInteger(Number(inc.id))) return null;
    const ev = payloadOf(inc, type, KINDS.includes(kind) ? kind : kindOf(inc), now);
    const stored = { ...ev };
    delete stored.seq;
    const r = db().prepare(`INSERT OR IGNORE INTO home_alarm_events (uid, peer_id, incident_id, type, level, kind, at, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(ev.id, ev.gatewayId, inc.id, ev.type, ev.level, ev.kind, now, JSON.stringify(stored));
    if (!r.changes) return null;
    ev.seq = Number(r.lastInsertRowid);
    prune(now);
    emit(ev);
    return ev;
  } catch (e) {
    logger.warn({ err: e.message, incident: inc && inc.id }, 'home alarm: transition not recorded');
    return null;
  }
}

/** wlanGuard.announce() / onSensorDown(): a new incident or a higher level. kind: attack | outage | deauth | sensor | line */
function raised(inc, kind, now) { return record(inc, 'raised', kind, now); }

/** wlanGuard.finish(): the all-clear of an incident. */
function cleared(inc, now) { return record(inc, 'cleared', null, now); }

// ─── Plugins (hook homeAlarm) ──────────────────────────────────────────

function hasPermission(p) {
  return !!(p && p.manifest && p.manifest.permissions && p.manifest.permissions.homeAlarm === true);
}

function alarmPlugins() {
  try {
    const registry = require('./plugins/registry');
    const runtime = require('./plugins/runtime');
    const plugins = require('./plugins');
    return registry.list().filter(hasPermission).filter((p) => {
      try { return plugins.evaluate(p).run && runtime.info(p.id).state === 'running'; } catch { return false; }
    });
  } catch { return []; }
}

/** A transition → hook homeAlarm of every running plugin with the permission (never awaited). */
function emit(ev) {
  for (const p of alarmPlugins()) {
    try {
      require('./plugins/runtime').call(p.id, 'homeAlarm', ev, module.exports._hookMs || HOOK_MS).catch((e) => {
        try { require('./plugins/registry').addLog(p.id, e && e.stopped ? 'debug' : 'warn', 'homeAlarm failed: ' + String((e && e.message) || e).slice(0, 200)); } catch { /* db closed */ }
      });
    } catch (e) { logger.debug({ err: e.message }, 'homeAlarm hook not delivered'); }
  }
}

// ─── Host API (gc.homeAlarm) ───────────────────────────────────────────

function rowOut(r) {
  const p = json(r.payload, {}) || {};
  return { ...p, seq: r.id };
}

/**
 * gc.homeAlarm.events({ after, limit }) — the transitions after the cursor `after` (seq), oldest first, at most
 * 24 hours back. → { events, cursor, more } — cursor: the last seq returned, or the newest seq there is when
 * nothing is newer (a plugin without a cursor stores it and starts from there).
 */
function events({ after = 0, limit = EVENTS_DEFAULT } = {}, now = Date.now()) {
  if (after != null && (!Number.isSafeInteger(after) || after < 0)) throw new HomeAlarmError('invalid', 'after must be a seq (an integer ≥ 0)');
  if (limit != null && (!Number.isInteger(limit) || limit < 1 || limit > EVENTS_MAX)) throw new HomeAlarmError('invalid', `limit must be 1…${EVENTS_MAX}`);
  const from = after || 0;
  const n = limit || EVENTS_DEFAULT;
  const rows = db().prepare('SELECT * FROM home_alarm_events WHERE id > ? AND at >= ? ORDER BY id LIMIT ?').all(from, now - KEEP_MS, n + 1);
  const out = rows.slice(0, n).map(rowOut);
  let cursor;
  if (out.length) cursor = out[out.length - 1].seq;
  else {
    const top = db().prepare('SELECT MAX(id) AS m FROM home_alarm_events').get();
    cursor = top && top.m ? Number(top.m) : 0;
    // nothing newer: the newest seq there is — lower than `after` only when the store was reset (backup restored)
  }
  return { events: out, cursor, more: rows.length > n };
}

/**
 * gc.homeAlarm.state() — the open incidents of every gateway with the guard, newest first:
 * [{ incidentId, gatewayId, gateway, kind, level, cause, startedAt, clearPending, watched, down }]
 */
function state() {
  const rows = db().prepare('SELECT * FROM wlan_incidents WHERE ended_at IS NULL ORDER BY started_at DESC, id DESC').all();
  return rows.map((r) => {
    const inc = { ...r, data: json(r.data, {}) || {} };
    const sensor = inc.kind === 'sensor';
    return {
      incidentId: inc.id, gatewayId: inc.peer_id, gateway: gatewayName(inc.peer_id), kind: kindOf(inc),
      level: inc.level === 'high' ? 'high' : 'medium', cause: sensor ? null : (inc.cause || null), startedAt: iso(inc.started_at),
      clearPending: !!inc.clear_pending_at, watched: sensor ? null : count(inc.data.watched), down: sensor ? null : count(inc.data.down),
    };
  });
}

/**
 * gc.homeAlarm.gateways() — the gateways whose WLAN-Wächter can raise an alarm (for a plugin's editor):
 * [{ id, name, watcher, sensor }] — watcher: the outage watcher runs there; sensor: the radio sensor runs there.
 */
function gateways() {
  const rows = db().prepare("SELECT p.id, p.name FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id WHERE p.peer_type = 'gateway' ORDER BY p.name COLLATE NOCASE, p.id").all();
  const out = [];
  for (const r of rows) {
    let w = null;
    try { w = require('./gatewayFeatures').get(r.id).wlanguard; } catch { w = null; }
    if (!w) continue;
    const watcher = w.enabled === true;
    const sensor = !!(w.sensor && w.sensor.enabled === true);
    if (watcher || sensor) out.push({ id: r.id, name: r.name, watcher, sensor });
  }
  return out;
}

module.exports = {
  HomeAlarmError, HOOK_MS, KEEP_MS, EVENTS_MAX, KINDS,
  raised, cleared, record, events, state, gateways, hasPermission, emit, prune, _hookMs: null,
};
