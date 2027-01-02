'use strict';

const { getDb } = require('../../../../db/connection');

const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

/** What is not reachable without it: every forwarding that leads to it, also as one of several or through a group. By number: one more or another one counts. */
function behind(id) {
  const has = (json) => { const l = parse(json); return Array.isArray(l) && l.some((t) => t && t.peer_id === id); };
  const pools = getDb().prepare('SELECT g.id, g.name FROM gateway_pools g JOIN gateway_pool_members m ON m.pool_id = g.id WHERE m.peer_id = ? ORDER BY g.id').all(id)
    .map((g) => ({ ...g, others: getDb().prepare('SELECT p.id FROM gateway_pool_members m JOIN peers p ON p.id = m.peer_id WHERE m.pool_id = ? AND m.peer_id <> ? AND p.enabled = 1 ORDER BY p.id').all(g.id, id).map((x) => x.id) }));
  const routes = getDb().prepare('SELECT id, peer_id, target_peer_id, original_peer_id, target_pool_id, backends, mirror_targets FROM routes WHERE enabled = 1 ORDER BY id').all()
    .filter((r) => [r.peer_id, r.target_peer_id, r.original_peer_id].includes(id) || pools.some((g) => g.id === r.target_pool_id) || has(r.backends) || has(r.mirror_targets)).map((r) => r.id);
  return { routes, pools };
}

/**
 * Which of these forwardings somebody on the internet reaches. What puts another place behind one of them, or wakes what it leads to,
 * opens that place: plan() says so with `opens`, and with the warning that names them.
 */
function openOf(ids) {
  const { routeState, isPublic, nameOf } = require('./webstate');
  return ids.map(routeState).filter(isPublic).map(nameOf);
}
const warnOpen = (open) => (open.length ? [['behind_open', { names: `${open.slice(0, 5).join(', ')}${open.length > 5 ? ', …' : ''}` }]] : []);

module.exports = { behind, openOf, warnOpen };
