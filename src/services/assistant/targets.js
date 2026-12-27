'use strict';

// Portal pages the assistant knows (docs/feature-ki-assistent.md): the pages a
// question may name as "open page" and the buttons an answer may show. Both are
// fixed lists: the browser and the model give an id, the server builds the rest.

const { getDb } = require('../../db/connection');
const text = require('../notify/text');

const GATEWAY_TABS = Object.freeze({ gateway: '', gateway_features: 'features', gateway_net: 'net', gateway_inet: 'inet', gateway_lte: 'lte', gateway_dns: 'dns', gateway_cache: 'cache',
  gateway_radio: 'radio', gateway_wlan: 'wlan', gateway_edge: 'edge', gateway_mqtt: 'mqtt', gateway_handbook: 'handbook' });

const PLAIN = Object.freeze({
  dashboard: '/dashboard', peers: '/peers', gateways: '/gateways', routes: '/routes', certificates: '/certificates', users: '/users', groups: '/groups', directory: '/directory',
  waf: '/waf', security: '/security', logs: '/logs', support_bundles: '/support-bundles', notifications: '/notifications', settings: '/settings', settings_ai: '/settings/ki',
  settings_backup: '/settings/backup', settings_updates: '/settings/updates', settings_network: '/settings/netzwerk', settings_assistant: '/settings/ki-assistent', plugins: '/settings/plugins', profile: '/profile', other: null,
});

const PAGES = Object.freeze([...Object.keys(PLAIN).filter((k) => k !== 'settings_assistant'), ...Object.keys(GATEWAY_TABS)]);
const TARGETS = Object.freeze(['dashboard', 'peers', 'gateways', 'routes', 'certificates', 'users', 'logs', 'notifications', 'waf', 'security', 'plugins',
  'settings_ai', 'settings_updates', 'settings_backup', 'settings_network', 'settings_assistant',
  'gateway', 'gateway_features', 'gateway_net', 'gateway_inet', 'gateway_lte', 'gateway_dns', 'gateway_radio']);

const needsGateway = (id) => Object.prototype.hasOwnProperty.call(GATEWAY_TABS, id);

function gatewayName(id) {
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const r = getDb().prepare("SELECT name FROM peers WHERE id = ? AND peer_type = 'gateway'").get(id);
  return r ? r.name : null;
}

/** A target of the model or of a source → { id, objectId?, label, href }, null when it is not on the list. */
function resolve(id, objectId, lang) {
  if (!TARGETS.includes(id)) return null;
  const label = text.t(lang, `assistant.target.${id}`);
  if (!needsGateway(id)) return { id, label, href: PLAIN[id] };
  const n = Number(objectId);
  if (gatewayName(n) === null) return null;
  const tab = GATEWAY_TABS[id];
  return { id, objectId: n, label, href: `/gateways#gw/${n}${tab ? `/${tab}` : ''}` };
}

/**
 * The page context of a question: { page, id? } from the fixed list, the object checked.
 * → { page, id, name } | null (none given); throws an Error with code 'invalid'.
 */
function context(v) {
  if (v == null) return null;
  const bad = () => { const e = new Error('context'); e.code = 'invalid'; return e; };
  if (typeof v !== 'object' || Array.isArray(v) || !PAGES.includes(v.page) || Object.keys(v).some((k) => k !== 'page' && k !== 'id')) throw bad();
  if (!needsGateway(v.page)) { if (v.id != null) throw bad(); return { page: v.page, id: null, name: null }; }
  const name = gatewayName(v.id);
  if (name === null) throw bad();
  return { page: v.page, id: v.id, name };
}

/** „Zuhause, Funk“ — name: the gateway's name as it is to be shown (or sent). */
function label(ctx, lang, name) {
  if (!ctx) return null;
  const page = text.t(lang, `assistant.page.${ctx.page}`);
  if (ctx.id == null) return page;
  return ctx.page === 'gateway' ? name : `${name}, ${page}`;
}

// ─── Example questions ──────────────────────────

// id → the area its answer needs (null: the handbook is enough)
const QUESTIONS = Object.freeze({
  problems_now: 'messages', updates: 'messages', certs_expiring: 'domains', what_happened: 'messages',
  gateways_state: 'gateways', selftest: 'gateways', add_gateway: null,
  router_nightly: 'gateways', zigbee_channel: 'gateways', zigbee_devices: 'gateways', gateway_happened: 'messages',
  dhcp_switch: 'homenet', dhcp_missing: 'homenet', backup_line: 'homenet', two_gateways: 'homenet',
  dns_state: 'homenet', dns_setup: null, vpn_offline: 'people', add_device: null, app_outdated: 'people',
  route_down: 'messages', cert_failed: 'domains', add_route: null, invite_user: null, two_factor: null,
  log_errors: 'messages', notifications_rules: null, backup_how: null, restore_how: null, plugins_state: 'messages', update_how: null, names_vpn: null, wifi_guard: null, inet_quality: null, waf_what: null,
});
const BY_PAGE = Object.freeze({
  dashboard: ['problems_now', 'updates', 'certs_expiring', 'what_happened'],
  peers: ['vpn_offline', 'app_outdated', 'add_device', 'names_vpn'],
  gateways: ['gateways_state', 'updates', 'add_gateway', 'two_gateways'],
  gateway: ['gateway_happened', 'selftest', 'backup_line', 'dhcp_switch'],
  gateway_features: ['selftest', 'dns_setup', 'backup_line', 'gateway_happened'],
  gateway_net: ['gateway_happened', 'names_vpn', 'inet_quality', 'dhcp_switch'],
  gateway_inet: ['inet_quality', 'backup_line', 'gateway_happened', 'selftest'],
  gateway_lte: ['dhcp_switch', 'dhcp_missing', 'backup_line', 'two_gateways'],
  gateway_dns: ['dns_state', 'dns_setup', 'gateway_happened', 'dhcp_switch'],
  gateway_radio: ['router_nightly', 'zigbee_channel', 'zigbee_devices', 'gateway_happened'],
  gateway_wlan: ['wifi_guard', 'gateway_happened', 'selftest', 'problems_now'],
  routes: ['route_down', 'cert_failed', 'add_route', 'certs_expiring'],
  certificates: ['certs_expiring', 'cert_failed', 'add_route', 'problems_now'],
  users: ['invite_user', 'two_factor', 'vpn_offline', 'app_outdated'],
  waf: ['waf_what', 'problems_now', 'what_happened', 'log_errors'],
  security: ['problems_now', 'two_factor', 'waf_what', 'what_happened'],
  logs: ['log_errors', 'what_happened', 'problems_now', 'route_down'],
  notifications: ['what_happened', 'notifications_rules', 'problems_now', 'updates'],
  settings_backup: ['backup_how', 'restore_how', 'problems_now', 'what_happened'],
  settings_updates: ['updates', 'update_how', 'problems_now', 'backup_how'],
  settings_network: ['names_vpn', 'certs_expiring', 'dns_state', 'problems_now'],
  plugins: ['plugins_state', 'updates', 'log_errors', 'problems_now'],
});

function suggestions(ctx, areas, lang) {
  const list = (ctx && BY_PAGE[ctx.page]) || BY_PAGE.dashboard;
  const ids = [...list, ...BY_PAGE.dashboard, 'backup_how', 'add_device', 'update_how', 'dhcp_switch'].filter((id, i, a) => a.indexOf(id) === i && (QUESTIONS[id] === null || areas[QUESTIONS[id]] === true));
  return ids.slice(0, 4).map((id) => ({ id, text: text.t(lang, `assistant.q.${id}`) }));
}

/** Is this one of the example questions, word for word? Then everybody can read it. */
function isExample(question) {
  return Object.keys(QUESTIONS).some((id) => ['de', 'en'].some((lang) => text.t(lang, `assistant.q.${id}`) === question));
}

module.exports = { isExample, PAGES, TARGETS, QUESTIONS, BY_PAGE, PLAIN, GATEWAY_TABS, needsGateway, resolve, context, label, suggestions };
