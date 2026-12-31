'use strict';

// How a place is, for the comparison between what the person was shown and what is there when it runs. Rule for every
// function (docs/feature-mcp.md „Regeln für ändernde Funktionen“): the sum goes over the whole row and all that hangs on
// it. What does not count is named here, so a new column or table counts by itself.

const crypto = require('node:crypto');
const { getDb } = require('../../../../db/connection');
const config = require('../../../../../config/default');
const { canonical } = require('../../store');

/** Moves by itself, whoever does what: measurements and times of writing. */
const MEASURED = Object.freeze({
  '*': ['created_at', 'updated_at'],
  routes: ['monitoring_status', 'monitoring_last_check', 'monitoring_last_change', 'monitoring_response_time', 'circuit_breaker_status', 'bot_blocker_count', 'waf_mode_changed_at'],
  route_auth_share_links: ['redeemed_count', 'last_redeemed_at', 'last_redeemed_ip'],
});
/** Hang on a route, but say what happened, not who gets where. */
const EVENTS = Object.freeze(['route_auth_sessions', 'route_auth_otp', 'route_auth_totp_used', 'route_app_tickets', 'route_guard_acks', 'waf_events', 'remote_listeners', 'smarthome_gateways', 'mcp_web']);

const table = (t) => { if (!/^[a-z_][a-z0-9_]*$/.test(t)) throw new Error(`table ${t}`); return t; };
const columns = (t) => getDb().prepare(`PRAGMA table_info(${table(t)})`).all().map((c) => c.name);
function strip(t, row) {
  const out = {};
  for (const [k, v] of Object.entries(row || {})) if (![...MEASURED['*'], ...(MEASURED[t] || [])].includes(k)) out[k] = Buffer.isBuffer(v) ? v.toString('hex') : v;
  return out;
}
/** All rows of a table that belong to it. */
const rows = (t, column, id) => getDb().prepare(`SELECT * FROM ${table(t)} WHERE ${table(column)} = ? ORDER BY rowid`).all(id).map((r) => strip(t, r));

/** Every table with a column route_id, except the events. */
const ofRoutes = () => getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((x) => x.name).filter((t) => !EVENTS.includes(t) && columns(t).includes('route_id'));

/** Keyed: in the rows are the sums of passwords. */
const sum = (v) => crypto.createHmac('sha256', `mcp-place\u0000${config.encryption.key}`).update(canonical(v)).digest('hex');

module.exports = { MEASURED, EVENTS, columns, strip, rows, ofRoutes, sum };
