'use strict';

// Which events of the activity log and the notification center the assistant may
// describe, and how (docs/feature-ki-assistent.md "Freitext je Werkzeug"). The
// stored text is NEVER passed on, for no event: it holds what plugins wrote
// (mail, chat, places), what somebody typed at the login, addresses, messages of
// administrators. A listed event is described in GateControl's own words (i18n
// push.type.<type>) plus the name of the gateway, device or domain, looked up by
// its number. An event that is not listed — a new one too — is only a type, a
// time and a number.
//
//   area    the switch the object belongs to; without it no object is named
//   object  gateway | peer | route: what details.peerId / peer_id / routeId point at

const { getDb } = require('../../../db/connection');

const G = Object.freeze({ area: 'gateways', object: 'gateway' });
const N = Object.freeze({ area: 'homenet', object: 'gateway' });
const D = Object.freeze({ area: 'domains', object: 'route' });
const P = Object.freeze({ area: 'people', object: 'peer' });
const S = Object.freeze({ area: null, object: null });

const EVENTS = Object.freeze({
  gateway_down: G, gateway_offline: G, gateway_alive: G, gateway_recovered: G, gateway_recovery_interrupted: G, gateway_update_restart: G, gateway_update_back: G, gateway_flap_warning: G,
  zigbee_device_gone: G, zigbee_router_nightly: G, zigbee_router_flaky: G, zigbee_deconz_restarted: G, zigbee_undervoltage: G, zigbee_channel_missing: G, zigbee_channel_skipped: G,
  wlan_attack: G, wlan_outage: G, wlan_deauth: G, wlan_sensor_down: G, wlan_clear: G, wlan_sensor_up: G, ups_on_battery: G, ups_on_line: G,
  inet_outage: N, netwatch_new_device: N, dns_filter_down: N, dns_filter_up: N, uplink_failover: N, uplink_restored: N, uplink_backup_down: N, uplink_backup_up: N, uplink_unstable: N, uplink_volume: N,
  dhcp_foreign: N, dhcp_down: N, dhcp_ok: N, dhcp_no_static: N, dhcp_invalid: N, dhcp_started: N, dhcp_stopped: N, dhcp_ha_takeover: N, dhcp_ha_back: N, dhcp_ha_trouble: N, dhcp_ha_ok: N, dhcp_ha_backup: N,
  house_lte: N, house_normal: N, house_router: N, house_volume: N,
  route_down: D, route_up: D, route_created: D, route_deleted: D, circuit_breaker_open: D, circuit_breaker_closed: D,
  peer_connected: P, peer_disconnected: P, peer_created: P, peer_deleted: P, peer_expired: P,
  system_start: S, wg_restart: S, backup_restored: S, backup_reminder: S, autobackup_failed: S, autobackup_incomplete: S, update_installed: S, update_rolled_back: S, update_failed: S,
  resource_alert: S, resource_recovered: S, storage_target_unreachable: S, storage_target_recovered: S, plugin_update_available: S, plugin_auto_updated: S, plugin_update_needs_approval: S,
  ai_budget_warning: S, ai_budget_reached: S, assistant_budget_warning: S, assistant_budget_reached: S, ai_local_unreachable: S,
});

const listed = (type) => (Object.hasOwn(EVENTS, String(type)) ? EVENTS[type] : null);

function details(v) {
  try { const d = JSON.parse(v || 'null'); return d && typeof d === 'object' && !Array.isArray(d) ? d : {}; } catch { return {}; }
}
const id = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);

/** The number of the object an event is about, null when it has none or its area is off. */
function objectId(type, detailsJson, areas) {
  const e = listed(type);
  if (!e || !e.object || areas[e.area] !== true) return null;
  const d = details(detailsJson);
  return e.object === 'route' ? id(d.routeId) || id(d.route_id) : id(d.peerId) || id(d.peer_id);
}

/** The object by its number, as it is called now: a name through ctx, a domain; undefined when it is gone. */
function objectName(type, number, ctx) {
  const e = listed(type);
  if (!e || !number) return undefined;
  if (e.object === 'route') { const r = getDb().prepare('SELECT domain FROM routes WHERE id = ?').get(number); return r && r.domain ? ctx.text(r.domain) : undefined; }
  const r = getDb().prepare(`SELECT name FROM peers WHERE id = ? AND peer_type ${e.object === 'gateway' ? '=' : '<>'} 'gateway'`).get(number);
  return r ? ctx.name(r.name) : undefined;
}

module.exports = { EVENTS, listed, objectId, objectName };
