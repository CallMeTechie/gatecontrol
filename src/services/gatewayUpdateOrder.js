'use strict';

// One after the other: while a gateway updates itself, the ones that take over for it stay as they are — those of its pools and of
// its home. Otherwise nothing would be left there for some minutes: no web addresses, maybe no internet.

const { getDb } = require('../db/connection');

/** The gateways that take over for this one → [id], sorted. */
function partnersOf(id) {
  const n = Number(id);
  const pools = getDb().prepare('SELECT DISTINCT o.peer_id FROM gateway_pool_members m JOIN gateway_pool_members o ON o.pool_id = m.pool_id WHERE m.peer_id = ?').all(n).map((r) => r.peer_id);
  return [...new Set([...pools, ...require('./homeNetwork').homeOf(n).map(Number)])].filter((x) => x !== n).sort((a, b) => a - b);
}

/** Is an update on there? Also when it says it is done, until it takes over again (at most UPDATE_TIMEOUT_MS). */
function updating(id) {
  const g = getDb().prepare('SELECT alive, last_health, update_request_id, update_requested_at, update_target_version FROM gateway_meta WHERE peer_id = ?').get(id);
  if (!g || !g.update_request_id) return false;
  const gateways = require('./gateways');
  let tel = {};
  try { tel = (JSON.parse(g.last_health || '{}') || {}).telemetry || {}; } catch { /* it said nothing that can be read */ }
  const { state } = gateways._deriveUpdateState(g, tel);
  return state === 'updating' || (state === 'done' && g.alive !== 1 && Date.now() - g.update_requested_at < gateways.UPDATE_TIMEOUT_MS);
}

/** The partner that updates itself right now → { id, name } | null */
function busyPartner(id) {
  const x = partnersOf(id).find(updating);
  return x === undefined ? null : getDb().prepare('SELECT id, name FROM peers WHERE id = ?').get(x);
}

/** Is one of those that take over at work right now? Else nobody does while this one updates itself. */
function hasReserve(id) {
  const q = getDb().prepare('SELECT 1 FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id WHERE gm.peer_id = ? AND gm.alive = 1 AND p.enabled = 1');
  return partnersOf(id).some((x) => !!q.get(x));
}

module.exports = { partnersOf, updating, busyPartner, hasReserve };
