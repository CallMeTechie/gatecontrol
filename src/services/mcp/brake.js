'use strict';

// The brake (docs/feature-mcp.md „Bremse“): how much an access may change without a question. Counted per access and
// person, in the database, for everything that ran because of a setting. Over the limit everything asks, until the person
// has confirmed something of this access; from then on it counts anew.

const { getDb } = require('../../db/connection');

const HOUR = 3600000;
/** kind → [how many, in which time]; „change“ counts all of them */
const LIMITS = Object.freeze({
  change: [[30, HOUR / 6], [100, 6 * HOUR], [200, 24 * HOUR]],
  outward: [[3, HOUR], [10, 24 * HOUR]],
  delete: [[5, HOUR], [15, 24 * HOUR]],
});

const kindsOf = (fn) => ['change', ...(fn.effect === 'outward' ? ['outward'] : []), ...(fn.deletes ? ['delete'] : [])];

/** Would these steps go over a limit, or is the access paused already? */
function over(access, fns, now = Date.now()) {
  if (access.brake_at) return true;
  const add = {};
  for (const f of fns) for (const k of kindsOf(f)) add[k] = (add[k] || 0) + 1;
  return Object.entries(add).some(([k, n]) => LIMITS[k].some(([most, ms]) => getDb().prepare('SELECT COUNT(*) AS n FROM mcp_actions WHERE access_id = ? AND user_id = ? AND kind = ? AND at > ?')
    .get(access.id, access.owner_user_id, k, Math.max(now - ms, access.brake_from || 0)).n + n > most));
}
/** In one go with laying out: two requests at the same moment both count. */
function note(access, fns, now = Date.now()) {
  const add = getDb().prepare('INSERT INTO mcp_actions (access_id, user_id, at, kind) VALUES (?, ?, ?, ?)');
  for (const f of fns) for (const k of kindsOf(f)) add.run(access.id, access.owner_user_id, now, k);
  getDb().prepare('DELETE FROM mcp_actions WHERE at <= ?').run(now - 24 * HOUR);
}
/** → was it running until now? */
function pull(access, now = Date.now()) { return getDb().prepare('UPDATE mcp_accesses SET brake_at = ? WHERE id = ? AND brake_at IS NULL').run(now, access.id).changes === 1; }
/** The person confirmed something of this access. */
function release(accessId, now = Date.now()) { getDb().prepare('UPDATE mcp_accesses SET brake_at = NULL, brake_from = ? WHERE id = ? AND brake_at IS NOT NULL').run(now, accessId); }

module.exports = { LIMITS, over, note, pull, release };
