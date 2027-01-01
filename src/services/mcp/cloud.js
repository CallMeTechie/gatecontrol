'use strict';

// What an access without a computer may look up (docs/feature-mcp-cloud.md „Nachsehen“). The person allows it by section.
// Every function is named here by hand: one that is added to the catalogue later does not exist for it until somebody has
// looked at what it says. Answers leave the house for good, so some of what a computer in the VPN may see goes out of them.

const { McpError } = require('./errors');

const SECTIONS = Object.freeze({
  state: ['status.figures', 'status.problems', 'status.updates', 'system.load', 'system.auto_update', 'system.dns', 'system.dns_protection', 'system.whats_new', 'webserver.status',
    'backups.automatic', 'backups.list', 'logs.all', 'logs.errors', 'logs.figures', 'logs.server', 'logs.sources'],
  addresses: ['routes.list', 'routes.get', 'routes.targets', 'routes.zones', 'routes.templates', 'routes.certificates', 'settings.domains', 'settings.monitoring'],
  devices: ['peers.list', 'peers.get', 'peers.groups', 'peers.tags', 'peers.gateway_info', 'gateways.list', 'gateways.features', 'gateways.platform_check', 'gateways.platform_overview', 'gateways.releases',
    'gateways.setup_status', 'pools.list', 'pools.get', 'pools.members', 'pools.state'],
  home: ['home.cache', 'home.dhcp', 'home.house', 'home.internet', 'home.radio', 'home.uplink'],
  plugins: ['plugins.list', 'plugins.get', 'plugins.updates', 'plugins.catalog', 'plugins.catalog_entry'],
});
/**
 * What it may propose to change, by area (stage.js CLOUD), in the same way: not here, not for it. Left out on purpose: who gets in
 * and the sign-in in front (routes/entrance), protection, people and their devices at home, places, sensors, lamps, televisions,
 * joining or removing things of the smart home, and everything for the own computer. A function that leads back is here as well.
 */
const CHANGES = Object.freeze({
  web: ['routes.add', 'routes.add_port', 'routes.switch', 'routes.visible', 'routes.point', 'routes.rename', 'routes.note', 'routes.delete', 'routes.watch', 'routes.check', 'routes.certificate_retry', 'routes.reset_breaker',
    'hosts.create', 'hosts.add_entry', 'hosts.change', 'hosts.switch', 'hosts.follow_domain', 'hosts.delete'],
  devices: ['peers.rename', 'peers.tag', 'peers.hostname', 'peers.switch', 'gateways.check', 'gateways.self_test', 'gateways.down_after', 'gateways.port', 'gateways.update', 'gateways.update_seen',
    'pools.create', 'pools.gateways', 'pools.settings', 'pools.dissolve'],
  home: ['home.switch', 'home.dns_switch', 'home.dns_settings', 'home.dns_standard', 'home.dns_exceptions', 'home.check_domain', 'home.set_cache', 'home.clear_cache', 'home.speedtest', 'home.test_uplink', 'home.backup_line', 'home.backup_line_limits',
    'home.dhcp_prepare', 'home.dhcp_settings', 'home.dhcp_partners', 'home.dhcp_start', 'home.dhcp_stop', 'home.dhcp_take_over', 'home.house_settings', 'home.house_on', 'home.house_off', 'home.house_share_on', 'home.house_share_off',
    'home.wlan_guard_switch', 'home.radio_check', 'home.radio_firmware', 'home.channel_advice', 'home.channel_job', 'home.measure_wifi', 'home.reconnect_zigbee'],
});
let changeable = new Set(Object.values(CHANGES).flat());
const mayChange = (id) => changeable.has(id);
function _changesForTest(ids) { if (process.env.NODE_ENV === 'test') changeable = new Set(ids || Object.values(CHANGES).flat()); }
const NAMES = Object.freeze(Object.keys(SECTIONS));
const OF = new Map(NAMES.flatMap((s) => SECTIONS[s].map((id) => [id, s])));

/** Names of fields that go, per function: which devices of people get in, addresses on the internet, places, things at home. */
const LESS = Object.freeze({
  'routes.get': ['acl_peers', 'group_ids'],
  'settings.domains': ['resolved_ip', 'serverIp', 'serverIpv6'],
  'system.dns_protection': ['by'],
  'gateways.list': ['location'],
  'gateways.features': ['ssh', 'cameras'],
  'home.radio': ['sensors', 'zigbeeDevices'],
});
/** … and what belongs to another section, unless that is allowed as well. */
const UNLESS = Object.freeze({
  'status.problems': [['entry', 'addresses']],
  'status.updates': [['items', 'devices'], ['updates', 'plugins']],
  'logs.server': [['domain', 'addresses']],
});

/** The section a function belongs to, null for one that such an access never gets. */
const sectionOf = (id) => OF.get(id) || null;

/** What is stored, as it counts: known sections in their order. Anything else is none. */
function read(json) {
  let v = null;
  try { v = JSON.parse(json); } catch { v = null; }
  return Array.isArray(v) ? NAMES.filter((s) => v.includes(s)) : [];
}
/** What somebody sent. → in the order of the page */
function check(v) {
  if (!Array.isArray(v) || v.some((s) => !NAMES.includes(s)) || new Set(v).size !== v.length) throw new McpError('invalid', { field: 'sees' });
  return NAMES.filter((s) => v.includes(s));
}

/** Takes it out of an answer, in place, however deep. → names of what went */
function trim(id, value, sees) {
  const out = new Set([...(LESS[id] || []), ...(UNLESS[id] || []).filter(([, s]) => !sees.includes(s)).map(([k]) => k)]);
  const gone = new Set();
  (function walk(x) {
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (x === null || typeof x !== 'object') return;
    for (const k of Object.keys(x)) if (out.has(k)) { delete x[k]; gone.add(k); } else walk(x[k]);
  }(value));
  return [...gone];
}

module.exports = { CHANGES, mayChange, _changesForTest, SECTIONS, NAMES, sectionOf, read, check, trim };
