'use strict';

/**
 * Ownership of routes (docs/feature-con10er-integration.md E5).
 *
 * A route with routes.managed_by belongs to a CON10ER installation: domain,
 * target, type, ports, on/off and external_enabled are CON10ER's and locked
 * in GateControl's own route API and pages (409 locked_field). The protection
 * (route login, WAF, IP/geo filter, rate limit, bot blocker, mTLS, headers …)
 * stays GateControl's and is edited as usual.
 *
 * The editors send the whole form, locked fields included: a locked field is
 * only refused when its value CHANGES. Values are compared normalised
 * (domain case, number vs string, 1 vs true).
 */

const LOCKED_FIELDS = [
  'domain', 'route_type', 'target_kind', 'target_peer_id', 'target_pool_id',
  'target_lan_host', 'target_lan_port', 'target_port',
  'l4_protocol', 'l4_listen_port', 'l4_tls_mode',
  'enabled', 'external_enabled', 'paths',
];

const BOOL_FIELDS = new Set(['enabled', 'external_enabled']);
const NUM_FIELDS = new Set(['target_peer_id', 'target_pool_id', 'target_lan_port', 'target_port', 'l4_listen_port']);

function isManaged(route) {
  return !!(route && route.managed_by != null && route.managed_by !== '');
}

function flag(v) {
  if (v === true || v === 1) return true;
  if (typeof v === 'string') return ['1', 'true', 'on', 'yes'].includes(v.trim().toLowerCase());
  return false;
}

function norm(field, v) {
  if (BOOL_FIELDS.has(field)) return flag(v);
  if (v === undefined || v === null || v === '') return null;
  if (NUM_FIELDS.has(field)) {
    const n = Number(v);
    return Number.isFinite(n) ? n : String(v).trim();
  }
  if (field === 'paths') {
    const list = require('./routePaths').parse(v);
    return list.length ? JSON.stringify(list) : null;
  }
  const s = String(v).trim();
  return field === 'domain' || field === 'target_lan_host' ? s.toLowerCase().replace(/\.$/, '') : s;
}

/** Stored value of a locked field (route_type defaults to http; target_port of a gateway route is its LAN port). */
function storedValue(route, field) {
  if (field === 'route_type') return route.route_type || 'http';
  if (field === 'target_kind') return route.target_kind || 'peer';
  if (field === 'target_port' && (route.target_kind || 'peer') === 'gateway') return route.target_lan_port;
  return route[field];
}

/**
 * The first locked field `changes` would change on a managed route, or null.
 * `changes` is a request body (field → value); absent fields keep their value.
 */
function lockedChange(route, changes) {
  if (!isManaged(route) || !changes || typeof changes !== 'object') return null;
  for (const field of LOCKED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(changes, field) || changes[field] === undefined) continue;
    if (norm(field, changes[field]) !== norm(field, storedValue(route, field))) return field;
  }
  return null;
}

/** The 409 answer of GateControl's own API for a locked field. */
function lockedResponse(req, res, field) {
  const msg = typeof req.t === 'function'
    ? req.t('error.routes.locked_field')
    : 'This field is managed in CON10ER';
  return res.status(409).json({
    ok: false,
    error: msg && msg !== 'error.routes.locked_field' ? msg : 'This field is managed in CON10ER',
    code: 'locked_field',
    field,
  });
}

/** Managed routes among these ids → [{ id, managed_by }]. */
function managedAmong(db, ids) {
  const list = (Array.isArray(ids) ? ids : []).map((x) => parseInt(x, 10)).filter(Number.isInteger);
  if (!list.length) return [];
  return db.prepare(`SELECT id, managed_by FROM routes WHERE managed_by IS NOT NULL AND id IN (${list.map(() => '?').join(',')})`).all(...list);
}

module.exports = { LOCKED_FIELDS, isManaged, lockedChange, lockedResponse, managedAmong };
