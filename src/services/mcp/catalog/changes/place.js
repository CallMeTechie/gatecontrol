'use strict';

// How a place is, for the comparison between what the person was shown and what is there when it runs. Rule for every
// function (docs/feature-mcp.md „Regeln für ändernde Funktionen“): the sum goes over the whole row and all that hangs on
// it. What does not count is named here, so a new column or table counts by itself. What stands at the default of its column
// is left out of the sum: after an update with one more column an older sum still fits, until somebody sets something there.

const crypto = require('node:crypto');
const { getDb } = require('../../../../db/connection');
const config = require('../../../../../config/default');
const { canonical } = require('../../store');

/** Moves by itself, whoever does what: measurements and times of writing. */
const MEASURED = Object.freeze({
  '*': ['created_at', 'updated_at'],
  routes: ['monitoring_status', 'monitoring_last_check', 'monitoring_last_change', 'monitoring_response_time', 'circuit_breaker_status', 'bot_blocker_count', 'waf_mode_changed_at'],
  peers: ['announce_by', 'endpoint', 'transfer_rx', 'transfer_tx', 'latest_handshake', 'total_rx', 'total_tx', 'hostname_reported_at', 'client_version', 'client_product', 'client_platform', 'client_seen_at', 'support_bundle_requested_at', 'keys_fetched_at'],
  gateway_meta: ['last_seen_at', 'last_config_hash', 'last_health', 'alive', 'went_down_at', 'recovered_first_hb_at', 'update_request_id', 'update_requested_at', 'update_target_version', 'update_failure', 'lan_ip', 'first_seen_at', 'going_down_at', 'going_down_reason', 'down_alarm_held_at', 'offline_alarm_held_at', 'cert_not_after'],
  api_tokens: ['last_used_at'],
  route_auth_share_links: ['redeemed_count', 'last_redeemed_at', 'last_redeemed_ip'],
});
/** Hang on a route, but say what happened, not who gets where. */
const EVENTS = Object.freeze(['route_auth_sessions', 'route_auth_otp', 'route_auth_totp_used', 'route_app_tickets', 'route_guard_acks', 'waf_events', 'remote_listeners', 'smarthome_gateways', 'mcp_web']);

const table = (t) => { if (!/^[a-z_][a-z0-9_]*$/.test(t)) throw new Error(`table ${t}`); return t; };
const info = (t) => getDb().prepare(`PRAGMA table_info(${table(t)})`).all();
const columns = (t) => info(t).map((c) => c.name);
/** Sums made up to 1.379 went over every column by name, whatever stood in it. As long as a way back may hold one (90 days). */
// Raise it with every change of how a sum is made, and also when the default of a column changes: what stands at the old one
// would then count, and every older sum would say that somebody changed something (tests/fixtures/mcp-defaults.json).
const NOW = '2.';
let first = false;
/** fn (what it does before it waits) with the sums of then. */
function asFirst(fn) { first = true; try { return fn(); } finally { first = false; } }
/** Is there a sum of then in a stored state? (canonical text: a quotation mark within a value is escaped) */
const isFirst = (after) => /"sum":"(?!2\.)/.test(after);

/** What a column holds when nobody set it, as text; undefined when that cannot be told. */
function unset(c) {
  const d = c.dflt_value;
  if (d === null || /^null$/i.test(d)) return null;
  const s = /^'((?:[^']|'')*)'$/.exec(d);
  return s ? s[1].replace(/''/g, "'") : (/^-?\d+(?:\.\d+)?$/.test(d) ? d : undefined);
}
function strip(t, row) {
  const out = {};
  if (!row) return out;
  const start = first ? null : new Map(info(t).map((c) => [c.name, unset(c)]));
  for (const [k, v] of Object.entries(row)) {
    if ([...MEASURED['*'], ...(MEASURED[t] || [])].includes(k)) continue;
    if (start && start.has(k) && start.get(k) !== undefined && start.get(k) === (v === null ? null : String(v))) continue;
    out[k] = Buffer.isBuffer(v) ? v.toString('hex') : v;
  }
  return out;
}
/** All rows of a table that belong to it. */
const rows = (t, column, id) => getDb().prepare(`SELECT * FROM ${table(t)} WHERE ${table(column)} = ? ORDER BY rowid`).all(id).map((r) => strip(t, r));

/** Every table with a column route_id, except the events. */
const ofRoutes = () => getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((x) => x.name).filter((t) => !EVENTS.includes(t) && columns(t).includes('route_id'));

/** What hangs on a route: { table: rows }. A table without any says nothing, like one that is not there yet. */
const onRoute = (id) => Object.fromEntries(ofRoutes().map((t) => [t, rows(t, 'route_id', id)]).filter(([, r]) => first || r.length));

/** Keyed: in the rows are the sums of passwords. */
const sum = (v) => (first ? '' : NOW) + crypto.createHmac('sha256', `mcp-place\u0000${config.encryption.key}`).update(canonical(v)).digest('hex');

/**
 * A device with all that decides what it is and what it may: its whole row, its part as a gateway, its times and rules, the
 * groups of gateways it is in. For every function that names a device, so that none has a list of its own to forget a column in.
 */
const deviceSum = (id) => (first ? firstDeviceSum(id) : sum({ device: rows('peers', 'id', id), gateway: rows('gateway_meta', 'peer_id', id), rules: rows('access_rules', 'target_id', id).filter((x) => x.target_type === 'peer'), pools: rows('gateway_pool_members', 'peer_id', id) }));
const FIRST = ['name', 'description', 'allowed_ips', 'enabled', 'peer_type', 'user_id', 'group_id', 'hostname', 'tags', 'expires_at'];
function firstDeviceSum(id) { const p = getDb().prepare('SELECT * FROM peers WHERE id = ?').get(id) || {}; return sum(FIRST.map((k) => p[k] ?? null)); }

module.exports = { asFirst, isFirst, onRoute, deviceSum, MEASURED, EVENTS, columns, strip, rows, ofRoutes, sum };
