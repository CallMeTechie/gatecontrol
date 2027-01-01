'use strict';

// One after the other: while a gateway updates itself, the ones that take over for it stay as they are — those of its pools and of
// its home. Otherwise nothing would be left there for some minutes: no web addresses, maybe no internet.

const { getDb } = require('../db/connection');

/** Accepted by the endpoint and not written down yet: telling a gateway takes some seconds. */
const starting = new Set();

/** The gateways that take over for this one → [id], sorted. */
function partnersOf(id) {
  const n = Number(id);
  const pools = getDb().prepare('SELECT DISTINCT o.peer_id FROM gateway_pool_members m JOIN gateway_pool_members o ON o.pool_id = m.pool_id WHERE m.peer_id = ?').all(n).map((r) => r.peer_id);
  return [...new Set([...pools, ...require('./homeNetwork').homeOf(n).map(Number)])].filter((x) => x !== n).sort((a, b) => a - b);
}

/** Is an update on there? Also when it says it is done, until it takes over again (at most UPDATE_TIMEOUT_MS). */
function updating(id) {
  if (starting.has(Number(id))) return true;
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

/** From here on this one counts as updating → function that ends it, once it is written down or did not work. */
function begin(id) { starting.add(Number(id)); return () => starting.delete(Number(id)); }

module.exports = { partnersOf, updating, busyPartner, begin };
