'use strict';

// A gateway that keeps going away and coming back ("schwankt").
//
//   start   more than MAX_CHANGES changes online ↔ offline within WINDOW_MS:
//           gateway_flap_warning, once per episode
//   end     no change for WINDOW_MS while it answers: gateway_flap_ended
//           (outcome 'stable'), or it stays away: outcome 'offline' — then the
//           normal offline alarm follows (gatewayHealth.releaseHeldAlarms)
//
// While an episode lasts, the offline alarm of a single drop-out is held back
// (gatewayLiveState.holdAlarm): people got the one notice about the episode.
// The hold ends HOLD_MS after the last sign of life. The log, the webhooks and
// the failover run as always.
//
// The changes and the open episode are kept in the settings
// (gateway.flap_state, JSON; never sent to clients), so a restart of the
// server neither repeats the notice nor forgets the episode. Written only on
// a change of the state, not per heartbeat.

const { getDb } = require('../db/connection');
const settings = require('./settings');
const logger = require('../utils/logger');

const K_STATE = 'gateway.flap_state';
const WINDOW_MS = 60 * 60 * 1000;
const MAX_CHANGES = 4;
const HOLD_MS = 5 * 60 * 1000;

/** { "<peer id>": { changes: [ms], since: ms|null, last: 'down'|'up' } } */
function read() {
  try {
    const s = JSON.parse(settings.get(K_STATE, '{}'));
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch { return {}; }
}

function entryOf(state, peerId) {
  const e = state[String(peerId)];
  if (!e || typeof e !== 'object') return { changes: [], since: null, last: null };
  return { changes: Array.isArray(e.changes) ? e.changes.filter(Number.isFinite) : [], since: Number.isFinite(e.since) ? e.since : null, last: e.last === 'down' || e.last === 'up' ? e.last : null };
}

function write(state, peerId, entry) {
  if (entry && (entry.since != null || entry.changes.length)) state[String(peerId)] = entry;
  else delete state[String(peerId)];
  const known = getDb().prepare('SELECT 1 FROM gateway_meta WHERE peer_id = ?');
  for (const id of Object.keys(state)) if (!known.get(Number(id))) delete state[id];
  settings.set(K_STATE, JSON.stringify(state));
}

function nameOf(peerId) {
  const row = getDb().prepare('SELECT name FROM peers WHERE id = ?').get(peerId);
  return row ? row.name : `peer-${peerId}`;
}

/**
 * The gateway went away ('down') or came back ('up'). Told by both watchers —
 * the sliding window (gateways.js) and the heartbeat watchdog (gatewayHealth) —
 * because either can miss a short drop-out; the same direction twice is one
 * change. Never throws.
 */
function noteChange(peerId, direction, now = Date.now()) {
  try {
    // a restart GateControl asked for is no drop-out
    if (require('./gatewayLiveState').restartExpectedFor(peerId, { now })) return;
    const state = read();
    const e = entryOf(state, peerId);
    if (direction === e.last || (direction === 'up' && e.last !== 'down')) return;
    e.last = direction;
    e.changes = e.changes.filter((t) => t > now - WINDOW_MS && t <= now).concat(now).slice(-100);
    write(state, peerId, e);
  } catch (err) { logger.warn({ err: err.message, peerId }, 'gateway flap: change not recorded'); }
}

/** Every heartbeat: does an episode start or end here? online: the gateway also works. Never throws. */
function onHeartbeat(peerId, now = Date.now(), online = true) {
  try {
    const state = read();
    const e = entryOf(state, peerId);
    const recent = e.changes.filter((t) => t > now - WINDOW_MS);
    if (e.since == null) {
      if (recent.length <= MAX_CHANGES) return null;
      write(state, peerId, { changes: recent, since: now, last: e.last });
      const name = nameOf(peerId);
      require('./activity').log('gateway_flap_warning', `Gateway ${name} keeps going away and coming back (${recent.length} changes within an hour)`, {
        source: 'system', severity: 'warning',
        details: { peer_id: peerId, peer_name: name, flap_count: recent.length, window_min: WINDOW_MS / 60000 },
      });
      return 'started';
    }
    if (recent.length || !online) return null;
    end(state, peerId, e, 'stable', now);
    return 'ended';
  } catch (err) {
    logger.warn({ err: err.message, peerId }, 'gateway flap: check failed');
    return null;
  }
}

function end(state, peerId, e, outcome, now) {
  write(state, peerId, null); // the next episode counts anew
  const name = nameOf(peerId);
  require('./activity').log('gateway_flap_ended', outcome === 'stable'
    ? `Gateway ${name} is stable again`
    : `Gateway ${name} stays away after several drop-outs`, {
    source: 'system', severity: outcome === 'stable' ? 'success' : 'warning',
    details: { peer_id: peerId, peer_name: name, outcome, minutes: Math.max(1, Math.round((now - e.since) / 60000)) },
  });
}

function isActive(peerId) {
  try { return entryOf(read(), peerId).since != null; } catch { return false; }
}

/** May the offline alarm of a gateway in an episode still wait? */
function holds(peerId, lastSeenMs, now = Date.now()) {
  return isActive(peerId) && lastSeenMs != null && now - lastSeenMs < HOLD_MS;
}

/** The gateway stays away: the episode is over, the offline alarm takes its place. → was there one? */
function endOffline(peerId, now = Date.now()) {
  try {
    const state = read();
    const e = entryOf(state, peerId);
    if (e.since == null) return false;
    end(state, peerId, e, 'offline', now);
    return true;
  } catch (err) {
    logger.warn({ err: err.message, peerId }, 'gateway flap: end not recorded');
    return false;
  }
}

module.exports = { noteChange, onHeartbeat, isActive, holds, endOffline, K_STATE, WINDOW_MS, MAX_CHANGES, HOLD_MS };
