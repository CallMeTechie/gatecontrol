'use strict';

// The hub of the notification center: every message (core event, plugin,
// administrator, test) goes through publish() — rule, recipients, filters,
// queue, immediate delivery to connected devices — see
// docs/feature-notification-center.md "Architektur".
//
//   emitActivity(type, message, opts)  called by activity.log() for every
//                                      catalogue type (and by updateNotify)
//   claimMail(key, mail)               the e-mail senders ask whether the
//                                      mail of the event just emitted waits
//                                      for the fallback (true) or goes now
//   emitPlugin(pluginId, n)            gc.notify() (hostApi)
//   sendManual / sendTest              admin API, devices, portal
//   onAck / markRead                   read-sync between one person's devices
//   tick()                             releases held (delay_s) messages and
//                                      sends due fallback mails
//
// Chats (chatRoutes.js): after the recipients are resolved, people who route
// the topic into a chat (family chat of the household, own chat) are handed
// to the sink plugin instead of getting inbox deliveries; whoever the sink
// does not cover gets the inbox delivery afterwards (deliverLate).
//
// Delay: a held message is stored with release_at and no deliveries; a
// recovery event with the same collapse key inside the delay deletes it and
// nothing is sent at all. Bundling: a new event with the same collapse key
// inside bundle_s updates the existing notification (count, title, body)
// and re-queues it under new seqs — the apps replace the shown one.
// Recovery (gateway/route/resource back): every open alarm of the collapse
// key is revoked (`event: revoke`), then — rule.recovery — a silent
// ('silent') or normal ('normal') "back online" notice follows, or nothing
// ('off'). A recovery without an open alarm sends nothing.

const store = require('./store');
const rules = require('./rules');
const router = require('./router');
const stream = require('./stream');
const config = require('./config');
const text = require('./text');
const sanitize = require('./sanitize');
const chatRoutes = require('./chatRoutes');
const personMail = require('./personMail');
const householdLive = require('./householdLive');
const { PRIORITY_RANK, CORE_TOPICS, ADMIN_ONLY_TOPICS } = require('./constants');
const eventBus = require('../eventBus');
const logger = require('../../utils/logger');

const MAIL_CLAIM_WINDOW_MS = 5000;
const lastEmit = new Map(); // emit key (event type / plugin topic) → { id, at, devices, held, rule }

function licensed() {
  try { return require('../license').hasFeature('email_alerts'); } catch { return false; }
}

function expiresIso(ttlS) {
  const max = config.value('retention_h') * 3600;
  const s = Number.isSafeInteger(ttlS) && ttlS > 0 ? Math.min(ttlS, max) : max;
  return store.iso(store.now() + s * 1000);
}

function publishBus(id) {
  try { eventBus.publish('notify', { id }); } catch { /* best-effort */ }
}

function remember(key, entry) {
  if (!key) return;
  lastEmit.set(key, { ...entry, at: store.now() });
}

// ─── Core events ────────────────────────────────────────────────────────

const NAMED_TYPES = new Set([
  'account_locked', 'waf_ip_banned', 'ip_blocked_day', 'ip_blocked_admin', 'vpn_key_shared', 'vpn_new_country', 'malware_found', 'peer_connected', 'peer_disconnected', 'peer_created', 'peer_deleted',
  'peer_expired', 'gateway_down', 'gateway_alive', 'gateway_offline', 'gateway_recovered', 'route_down',
  'route_up', 'route_created', 'route_deleted', 'resource_alert', 'resource_recovered',
  'support_bundle_uploaded', 'storage_target_unreachable', 'storage_target_recovered', 'storage_files_missing',
  'netwatch_new_device', 'inet_outage', 'ups_on_battery', 'ups_on_line', 'dns_filter_down', 'dns_filter_up',
  'gateway_ssh_started', 'gateway_ssh_denied', 'gateway_ssh_host_key_changed',
  'gateway_update_failed', 'killswitch_freed',
]);
const ROUTE_FOR_EVENT = {
  gateway_update: 'gateways', gateway_flap: 'gateways',
  gateway_state: 'gateways', peer_connection: 'vpn', peer_lifecycle: 'vpn', peer_expired: 'vpn', peer_access_ended: 'vpn', killswitch_freed: 'vpn',
  route_state: 'services', route_lifecycle: 'services', route_list: 'services',
  netwatch_new_device: 'gateways', inet_outage: 'gateways', ups_state: 'gateways', dns_filter: 'gateways', home_choice: 'gateways',
  wlan_attack: 'gateways', wlan_outage: 'gateways',
  uplink_state: 'gateways', uplink_backup: 'gateways',
  dhcp_alarm: 'gateways', dhcp_warn: 'gateways', dhcp_state: 'gateways', dhcp_ha: 'gateways',
  house_state: 'gateways', house_router: 'gateways', house_volume: 'gateways',
  zigbee_device: 'gateways', zigbee_weak: 'gateways', zigbee_service: 'gateways', zigbee_channel: 'gateways',
};
const ALARM_EVENTS = new Set(['gateway_state', 'gateway_flap', 'route_state', 'resources', 'ups_state', 'dns_filter']);

// all-clears whose title names nothing: the opened notice says what it is about
const NEUTRAL_RECOVERY = new Set(['gateway_flap_ended', 'gateway_disk_recovered', 'offsite_backup_recovered', 'tls_recovered']);

const PLAN_ID_RE = /^plan_[0-9a-f]{24}$/;
const OBS_ID_RE = /^obs_[0-9a-f]{24}$/;
const ORDER_ID_RE = /^order_[0-9a-f]{24}$/;
const MCP_REQUEST_RE = /^req_[0-9a-f]{24}$/;
const WEEK_RE = /^\d{4}-W\d{2}$/;
const WATCH_AREAS = new Set(['certs', 'backups', 'gateways', 'zigbee', 'internet', 'devices']);

function num(v) {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** peer id, display name and collapse key of a core event. */
function coreContext(type, details) {
  const d = details && typeof details === 'object' ? details : {};
  const peerId = num(d.peerId != null ? d.peerId : d.peer_id);
  let name = d.peer_name || d.domain || d.identifier || d.ip || d.target_label || (type === 'malware_found' ? d.name : null) || null;
  if (!name && peerId) {
    try {
      const row = require('../../db/connection').getDb().prepare('SELECT name FROM peers WHERE id = ?').get(peerId);
      name = row ? row.name : null;
    } catch { name = null; }
  }
  if (!name && d.resource) name = String(d.resource).toUpperCase();
  let collapseKey = null;
  // „Fernwartung per SSH“: its own key — a gateway coming back must not revoke the notice of a session
  if (type.startsWith('gateway_ssh_') && peerId) collapseKey = `gateway-ssh:${peerId}`;
  // its own key: the gateway being back (gateway_alive) does not settle the failed update
  else if (type === 'gateway_update_failed' && peerId) collapseKey = `gateway-update:${peerId}`;
  // keeps going away / its disk: neither is settled by the gateway being back
  else if (type.startsWith('gateway_flap_') && peerId) collapseKey = `gateway-flap:${peerId}`;
  else if (type.startsWith('gateway_disk_') && peerId) collapseKey = `gateway-disk:${peerId}`;
  else if (type.startsWith('gateway_') && peerId) collapseKey = `gateway:${peerId}`;
  else if ((type === 'route_down' || type === 'route_up') && num(d.routeId)) collapseKey = `route:${num(d.routeId)}`;
  else if (type.startsWith('resource_') && d.resource) collapseKey = `resource:${sanitize.line(d.resource, 20)}`;
  else if (['login_failed', 'login_2fa_failed', 'passkey_login_failed', 'app_signin_failed'].includes(type)) collapseKey = 'login_failed';
  else if (type === 'waf_ip_banned') collapseKey = 'waf_ban';
  else if (type === 'ip_blocked_day' || type === 'ip_blocked_admin' || type === 'ip_block_mass') collapseKey = 'ip_block';
  else if ((type === 'vpn_key_shared' || type === 'vpn_new_country') && peerId) collapseKey = `vpn_misuse:${peerId}`;
  else if (type === 'killswitch_freed' && peerId) collapseKey = `killswitch:${peerId}`;
  else if ((type === 'peer_connected' || type === 'peer_disconnected') && peerId) collapseKey = `peer:${peerId}`;
  else if (type === 'backup_reminder' || type === 'autobackup_failed' || type === 'autobackup_incomplete') collapseKey = 'backup';
  else if (type.startsWith('offsite_backup_') && num(d.target_id)) collapseKey = `offsite:${num(d.target_id)}`;
  else if (['tls_renewal_failed', 'tls_expiring', 'tls_recovered'].includes(type)) collapseKey = 'tls';
  else if (type === 'webserver_down' || type === 'webserver_up') collapseKey = 'webserver';
  else if (type.startsWith('storage_target_') && num(d.targetId)) collapseKey = `storage:${num(d.targetId)}`;
  else if (type === 'storage_files_missing' && num(d.targetId)) collapseKey = `storage_files:${num(d.targetId)}`;
  else if (type === 'netwatch_new_device' && peerId) collapseKey = `netwatch:${peerId}`;
  else if ((type === 'ups_on_battery' || type === 'ups_on_line') && peerId) collapseKey = `ups:${peerId}`;
  else if ((type === 'dns_filter_down' || type === 'dns_filter_up') && peerId) collapseKey = `dns:${peerId}`;
  // Hausalarm (docs/feature-wlan-guard.md): one alarm per gateway, the radio sensor's own beside it
  else if ((type === 'wlan_sensor_down' || type === 'wlan_sensor_up') && peerId) collapseKey = `wlan:${peerId}:sensor`;
  else if (type.startsWith('wlan_') && peerId) collapseKey = `wlan:${peerId}`;
  // Notleitung (docs/feature-uplink-failover.md): one notice per home network for the landline, the backup
  // line's own notices per gateway
  else if ((type === 'uplink_failover' || type === 'uplink_restored') && num(d.home)) collapseKey = `uplink:${num(d.home)}`;
  else if ((type === 'uplink_backup_down' || type === 'uplink_backup_up') && peerId) collapseKey = `uplink-backup:${peerId}`;
  else if (type === 'uplink_unstable' && peerId) collapseKey = `uplink-unstable:${peerId}`;
  else if (type === 'uplink_volume' && peerId) collapseKey = `uplink-volume:${peerId}`;
  // „Adressvergabe (DHCP)“: per gateway and kind (foreign server / not running / warning / state); dhcp_ok ends
  // the notice of its kind (details.dhcpKey)
  // „Haus-Failover“: one notice per home network for the way (LTE / wieder normal), the router address, the volume
  else if ((type === 'house_lte' || type === 'house_normal') && num(d.home)) collapseKey = `house:${num(d.home)}`;
  else if (type === 'home_choice' && num(d.home)) collapseKey = `home-choice:${num(d.home)}`;
  else if (type === 'house_router' && num(d.home)) collapseKey = `house-router:${num(d.home)}`;
  else if (type === 'house_volume' && num(d.home)) collapseKey = `house-volume:${num(d.home)}`;
  // „Zigbee-Funk“: per gateway and kind (devices, deCONZ / power, channel)
  else if ((type === 'zigbee_device_gone' || type === 'zigbee_router_nightly') && peerId) collapseKey = `zigbee-${type === 'zigbee_device_gone' ? 'gone' : 'nightly'}:${peerId}`;
  else if (type === 'zigbee_router_flaky' && peerId) collapseKey = `zigbee-flaky:${peerId}`;
  else if ((type === 'zigbee_deconz_restarted' || type === 'zigbee_undervoltage') && peerId) collapseKey = `zigbee-${type === 'zigbee_undervoltage' ? 'power' : 'deconz'}:${peerId}`;
  else if (type.startsWith('zigbee_channel_') && peerId) collapseKey = `zigbee-channel:${peerId}`;
  // plans of the assistant: one notice per plan, taken back when somebody decided
  else if (type.startsWith('assistant_plan_') && PLAN_ID_RE.test(String(d.planId || ''))) collapseKey = `assistant-plan:${d.planId}`;
  // … also one the server laid out by itself; an observation, several at once, an order, the weekly report
  else if (type === 'assistant_watch_plan' && PLAN_ID_RE.test(String(d.planId || ''))) collapseKey = `assistant-plan:${d.planId}`;
  else if (type === 'assistant_watch_note' && OBS_ID_RE.test(String(d.observationId || ''))) collapseKey = `assistant-obs:${d.observationId}`;
  else if (type === 'assistant_watch_digest') collapseKey = 'assistant-watch:digest';
  else if (type === 'assistant_order_fired' && ORDER_ID_RE.test(String(d.orderId || ''))) collapseKey = `assistant-order:${d.orderId}`;
  else if (type === 'assistant_week_report') collapseKey = 'assistant-report';
  // two gateways of one home: one notice, also when the first of them is gone
  else if (type.startsWith('dhcp_') && d.dhcpKey === 'twice' && num(d.twice)) collapseKey = `dhcp-twice:${num(d.twice)}`;
  else if (type.startsWith('dhcp_') && peerId) collapseKey = `dhcp-${/^[a-z]{1,10}$/.test(String(d.dhcpKey || '')) ? d.dhcpKey : 'state'}:${peerId}`;
  return { peerId, name: name ? sanitize.line(name, 80) : null, collapseKey };
}

function coreTitle(lang, type, name) {
  if (name && NAMED_TYPES.has(type) && text.has(lang, `push.named.${type}`)) {
    return sanitize.title(text.t(lang, `push.named.${type}`, { name }));
  }
  if (text.has(lang, `push.type.${type}`)) return sanitize.title(text.t(lang, `push.type.${type}`));
  return null;
}

// ─── Facts (data.facts) ─────────────────────────────────────────────────
// Short label/value pairs with the context the server has for an event —
// the apps show them under the text. Values in the server language like the
// stored title; times in the server time zone.

function fmtWhen(ms, lang) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  try {
    return new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'de-DE', {
      dateStyle: 'short', timeStyle: 'short', timeZone: router.serverTz(),
    }).format(new Date(ms));
  } catch { return new Date(ms).toISOString().slice(0, 16).replace('T', ' '); }
}

function gatewayFacts(lang, peerId) {
  if (!peerId) return [];
  const db = require('../../db/connection').getDb();
  const out = [];
  let seenMs = null;
  try {
    const meta = db.prepare('SELECT last_seen_at FROM gateway_meta WHERE peer_id = ?').get(peerId);
    if (meta && Number(meta.last_seen_at) > 0) seenMs = Number(meta.last_seen_at);
  } catch { /* table missing in old test databases */ }
  if (seenMs == null) {
    const p = db.prepare('SELECT latest_handshake FROM peers WHERE id = ?').get(peerId);
    if (p && Number(p.latest_handshake) > 0) seenMs = Number(p.latest_handshake) * 1000;
  }
  const when = fmtWhen(seenMs, lang);
  if (when) out.push({ label: text.t(lang, 'push.fact.last_seen'), value: when });
  const routes = db.prepare('SELECT COUNT(*) AS n FROM routes WHERE enabled = 1 AND target_peer_id = ?').get(peerId).n;
  out.push({ label: text.t(lang, 'push.fact.routes'), value: String(routes) });
  // Hausalarm: while the gateway is away its WLAN guard cannot warn (docs/feature-wlan-guard.md, question 11)
  try {
    if (require('../wlanGuard').guards(peerId)) out.push({ label: text.t(lang, 'push.fact.wlan_guard'), value: text.t(lang, 'push.fact.wlan_guard_silent') });
  } catch { /* no guard */ }
  return out;
}

const CLIENT_PRODUCTS = { pro: 'Pro', community: 'Community', android: 'Android' };

function fmtSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return null;
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Support bundle: client (product + version), reason, size. */
function supportBundleFacts(lang, d, f) {
  const product = CLIENT_PRODUCTS[d.clientProduct] || null;
  const client = [product, d.clientVersion ? sanitize.line(d.clientVersion, 40) : null].filter(Boolean).join(' ');
  const reason = d.reason === 'admin_request' || d.reason === 'user' ? text.t(lang, `push.fact.reason_${d.reason}`) : null;
  const diagnosis = ['ok', 'warn', 'fail'].includes(d.diagnosisSummary) ? text.t(lang, `push.fact.diagnosis_${d.diagnosisSummary}`) : null;
  const description = d.hasDescription === true ? text.t(lang, 'push.fact.description_attached') : null;
  return [f('client', client || null), f('reason', reason), f('size', fmtSize(d.sizeBytes)),
    f('diagnosis', diagnosis), f('description', description)].filter(Boolean);
}

/** data.facts of a core event ([] when the server knows nothing useful). */
function coreFacts(lang, type, details, ctx) {
  const d = details && typeof details === 'object' ? details : {};
  const f = (key, value) => (value == null || value === '' ? null : { label: text.t(lang, `push.fact.${key}`), value: String(value) });
  try {
    if (type === 'gateway_down' || type === 'gateway_offline') return gatewayFacts(lang, ctx.peerId);
    if (type === 'waf_ip_banned') {
      return [
        f('ip', d.ip),
        f('hits', num(d.hits)),
        f('route', d.host || d.domain || null),
        f('port', num(d.port)),
        f('duration', num(d.duration_h) ? text.t(lang, 'push.fact.hours', { count: String(num(d.duration_h)) }) : null),
      ].filter(Boolean);
    }
    if (type === 'ip_blocked_admin') {
      return [
        f('ip', d.ip),
        f('hits', num(d.hits)),
        f('duration', num(d.duration_min) ? text.t(lang, 'push.fact.minutes', { count: String(num(d.duration_min)) }) : null),
      ].filter(Boolean);
    }
    if (type === 'ip_blocked_day') {
      return [
        f('ip', d.ip),
        f('hits', num(d.hits)),
        f('duration', num(d.duration_min) ? text.t(lang, 'push.fact.hours', { count: String(Math.round(num(d.duration_min) / 60)) }) : null),
      ].filter(Boolean);
    }
    if (type === 'vpn_key_shared') return [f('ip', Array.isArray(d.ips) ? d.ips.slice(0, 3).join(', ') : null)].filter(Boolean);
    if (type === 'vpn_new_country') return [f('ip', d.ip), f('country', d.country || null)].filter(Boolean);
    if (type === 'malware_found') return [f('finding', d.finding), f('source', d.source ? text.t(lang, 'push.fact.scan_source.' + d.source) : null), f('person', d.user)].filter(Boolean);
    if (type === 'route_down') {
      const ms = Number(d.responseTime);
      return [f('domain', d.domain), f('response_time', Number.isFinite(ms) && ms >= 0 ? `${Math.round(ms)} ms` : null)].filter(Boolean);
    }
    if (type === 'support_bundle_uploaded') return supportBundleFacts(lang, d, f);
    // phase 3a (topic network)
    if (type === 'netwatch_new_device') return [f('devices', num(d.count))].filter(Boolean);
    if (type === 'inet_outage') {
      return [f('outage_duration', num(d.minutes) ? text.t(lang, 'push.fact.minutes', { count: String(num(d.minutes)) }) : null),
        f('cause', ['router', 'isp', 'unknown'].includes(d.cause) ? text.t(lang, 'push.inet.cause_' + d.cause) : null)].filter(Boolean);
    }
    if (type === 'dns_filter_down') return [f('reason', ['offline', 'port_busy'].includes(d.reason) ? text.t(lang, 'push.dns.reason_' + d.reason) : null)].filter(Boolean);
    if (type === 'dns_filter_up') return [f('outage_duration', num(d.minutes) ? text.t(lang, 'push.fact.minutes', { count: String(num(d.minutes)) }) : null)].filter(Boolean);
    if (type === 'ups_on_battery') {
      const c = Number(d.charge);
      return [f('charge', Number.isFinite(c) ? `${Math.round(c)} %` : null),
        f('runtime', Number.isFinite(Number(d.runtime_min)) && d.runtime_min !== null ? text.t(lang, 'push.fact.minutes', { count: String(Math.round(Number(d.runtime_min))) }) : null)].filter(Boolean);
    }
    // „Zigbee-Funk“: the device(s) by name, the gateway, the channel, from … to
    if (type.startsWith('zigbee_')) {
      const z = zigbeeValues(d);
      const daily = type === 'zigbee_router_nightly' || type === 'zigbee_router_flaky';
      return [f(z.count === 1 ? 'zigbee_device' : 'zigbee_devices', z.names || null), f('zigbee_gateway', ctx.name), f('zigbee_channel', num(d.channel)),
        f('zigbee_from', daily ? z.from : null), f('zigbee_to', daily ? z.to : null)].filter(Boolean);
    }
    // certificates: the names only here (the opened notice), never in the title or text of a locked phone
    if (type === 'tls_renewal_failed' || type === 'tls_expiring' || type === 'tls_recovered') {
      const items = (Array.isArray(d.items) ? d.items : []).filter((i) => i && typeof i.host === 'string');
      const left = Math.min(...items.map((i) => (Number.isFinite(i.days_left) ? i.days_left : Infinity)));
      return [f('domain', items.length ? sanitize.line(items.slice(0, 3).map((i) => i.host).join(', ') + (items.length > 3 ? ', …' : ''), 120) : null),
        f('days_left', type !== 'tls_recovered' && Number.isFinite(left) ? String(Math.max(0, left)) : null)].filter(Boolean);
    }
    // the names only here, never in the text of a locked phone
    if (type.startsWith('route_list_')) {
      const hosts = (Array.isArray(d.items) ? d.items : []).filter((i) => i && typeof i.host === 'string').map((i) => i.host);
      return [f('domain', hosts.length ? sanitize.line(hosts.slice(0, 3).join(', ') + (hosts.length > 3 ? ', …' : ''), 120) : null)].filter(Boolean);
    }
    if (type === 'cert_expiring') {
      const days = Number(d.days_left != null ? d.days_left : d.days);
      return [f('domain', d.domain || d.host), f('days_left', Number.isFinite(days) ? String(Math.max(0, Math.floor(days))) : null)].filter(Boolean);
    }
    if (type === 'gateway_flap_warning' || type === 'gateway_flap_ended') return [f('zigbee_gateway', ctx.name)].filter(Boolean);
    if (type.startsWith('gateway_disk_')) return [f('zigbee_gateway', ctx.name), f('disk_used', num(d.percent) ? `${num(d.percent)} %` : null)].filter(Boolean);
    if (type.startsWith('offsite_backup_')) return [f('backup_target', d.target_name ? sanitize.line(d.target_name, 80) : null)].filter(Boolean);
  } catch (err) {
    logger.debug({ err: err.message, type }, 'notify: facts unavailable');
  }
  return [];
}

const HHMM_RE = /^\d{2}:\d{2}$/;

/** The values of a „Zigbee-Funk“ notice (activity details): names (at most 6, then „…“), their count, from, to. */
function zigbeeValues(d) {
  const all = Array.isArray(d.names) ? d.names.filter((x) => typeof x === 'string' && x.trim()) : [];
  const names = all.slice(0, 6).map((x) => sanitize.line(x, 48)).join(', ') + (all.length > 6 ? ', …' : '');
  const devices = Array.isArray(d.devices) ? d.devices.length : 0;
  return {
    names: names || null,
    count: all.length || devices,
    from: typeof d.from === 'string' && HHMM_RE.test(d.from) ? d.from : null,
    to: typeof d.to === 'string' && HHMM_RE.test(d.to) ? d.to : null,
  };
}

/**
 * The text of a core event in the server language: push.body.<type> (with a variant for one device „_one“ and for the
 * reason of a „Zigbee-Funk“ notice) filled with the values of its details; null when the type has no own text.
 */
function coreBody(lang, type, details, ctx) {
  const d = details && typeof details === 'object' ? details : {};
  const base = `push.body.${type}`;
  if (type.startsWith('assistant_plan_')) {
    // numbers only: a locked phone shows this text
    const one = num(d.steps) === 1 && text.has(lang, `${base}_one`) ? '_one' : '';
    return text.has(lang, base) ? text.t(lang, base + one, { count: String(num(d.steps) || 0), risk: text.t(lang, `push.plan.risk_${d.risk === 'medium' ? 'medium' : 'low'}`) }) : null;
  }
  if (type.startsWith('assistant_')) {
    // the area is a word of a fixed list, everything else a number
    const area = WATCH_AREAS.has(d.area) ? text.t(lang, `assistant.watch.area.${d.area}`) : '–';
    const n = type === 'assistant_week_report' ? num(d.open) || 0 : num(d.solved) || 0;
    const key = type === 'assistant_watch_digest' || type === 'assistant_week_report' ? `${base}${n === 0 ? '_none' : (n === 1 ? '_one' : '')}` : base;
    return text.has(lang, key) ? text.t(lang, key, { area, total: String(num(d.count) || 0), count: String(n), risk: text.t(lang, `push.plan.risk_${d.risk === 'medium' ? 'medium' : 'low'}`) }) : null;
  }
  if (type === 'gateway_update_failed') {
    const ver = (v) => (typeof v === 'string' && /^[0-9A-Za-z.-]{1,40}$/.test(v) ? v : '–');
    const why = `push.gateway_update.reason.${/^[a-z_]{1,20}$/.test(String(d.reason || '')) ? d.reason : 'unknown'}`;
    return text.t(lang, base, { target: ver(d.target), running: ver(d.running), reason: text.t(lang, text.has(lang, why) ? why : 'push.gateway_update.reason.unknown') });
  }
  if (type === 'tls_renewal_failed' || type === 'tls_expiring' || type === 'tls_recovered') {
    const n = num(d.count) || 1;
    return text.t(lang, n === 1 ? `${base}_one` : base, { count: String(n) });
  }
  if (type.startsWith('gateway_disk_')) return text.t(lang, base, { percent: String(num(d.percent) || 0), threshold: String(num(d.threshold) || 0) });
  if (!type.startsWith('zigbee_')) return text.has(lang, base) ? text.t(lang, base) : null;
  const z = zigbeeValues(d);
  const dash = '–';
  const reason = typeof d.reason === 'string' && /^[a-z0-9_]{1,40}$/.test(d.reason) ? d.reason : null;
  const params = {
    names: z.names || dash,
    count: String(z.count || 0),
    gateway: ctx.name || dash,
    from: z.from || dash,
    to: z.to || dash,
    minutes: Number.isSafeInteger(d.minutes) && d.minutes > 0 ? String(d.minutes) : dash,
    room: typeof d.room === 'string' && d.room ? sanitize.line(d.room, 40) : dash,
    channel: num(d.channel) ? String(num(d.channel)) : dash,
    reason: reason ? (text.has(lang, `push.zigbee.reason.${reason}`) ? text.t(lang, `push.zigbee.reason.${reason}`) : reason) : dash,
  };
  // the variant: the room check (router_weak_daily), deCONZ lost the radio module; then one device or several
  let key = base;
  if (type === 'zigbee_router_flaky' && d.finding === 'router_weak_daily' && d.room) key += '_room';
  if (type === 'zigbee_deconz_restarted' && (reason === 'rf_lost' || reason === 'auto_reconnect')) key += '_rf';
  if (z.count === 1 && text.has(lang, `${key}_one`)) key += '_one';
  if (!text.has(lang, key)) key = base;
  return text.has(lang, key) ? text.t(lang, key, params) : null;
}

function coreData(lang, eventId, alarm, facts = null) {
  const route = ROUTE_FOR_EVENT[eventId] || 'inbox';
  const data = { route };
  if (Array.isArray(facts) && facts.length) data.facts = facts;
  if (alarm) {
    data.actions = [
      { id: 'details', label: text.t(lang, 'push.action.details'), type: 'open_app_route', target: route },
      { id: 'mute_1h', label: text.t(lang, 'push.action.mute_1h'), type: 'mute_1h' },
    ];
  }
  return sanitize.data(data).data;
}

/** „Ein Plan wartet“: look at it in the browser or reject it. Approving is never a button (docs/feature-ki-assistent-plaene.md). */
function planData(lang, planId, decide = true) {
  return sanitize.data({ route: 'inbox', actions: [
    { id: 'plan_view', label: text.t(lang, 'push.action.plan_view'), type: 'open_portal', target: `/portal/plan/${planId}` },
    // a plan that waits for the step at the computer is approved already: only the way to it
    ...(decide ? [{ id: 'assistant_plan_reject', label: text.t(lang, 'push.action.plan_reject'), type: 'callback' }] : []),
  ] }, { core: true }).data;
}

/** „Ansehen“ on what the assistant noticed: a page of the portal that leads on to the administration. */
function watchData(lang, type, d) {
  const target = { assistant_watch_note: OBS_ID_RE.test(String(d.observationId || '')) ? `/portal/observation/${d.observationId}` : null, assistant_watch_digest: '/portal/observations', assistant_order_fired: '/portal/orders',
    assistant_week_report: WEEK_RE.test(String(d.report || '')) ? `/portal/report/${d.report}` : null }[type];
  return sanitize.data({ route: 'inbox', ...(target ? { actions: [{ id: 'plan_view', label: text.t(lang, 'push.action.plan_view'), type: 'open_portal', target }] } : {}) }, { core: true }).data;
}
const WATCH_NOTES = new Set(['assistant_watch_note', 'assistant_watch_digest', 'assistant_order_fired', 'assistant_week_report']);

/**
 * Hook of activity.log(): a catalogue event becomes a notification when its
 * rule is enabled with the app channel. Returns { id, devices, held } or null.
 * Never throws (the caller logs and goes on).
 */
function emitActivity(type, message, opts = {}) {
  const ev = rules.eventForType(type);
  if (!ev) return null;
  if (!config.value('enabled')) return null;
  const rule = rules.get(ev.eventId);
  if (!rule || !rule.enabled || !rule.ch_app) return null;
  const ctx = coreContext(type, opts.details);
  const lang = text.serverLang();
  const title = coreTitle(lang, type, ctx.name) || sanitize.title(message) || type;
  // A type may bring its own text in the server language (push.body.<type>,
  // e.g. where to look in the admin UI; „Zigbee-Funk“ with the values of its
  // details); otherwise the activity message.
  let own = null;
  try { own = coreBody(lang, type, opts.details, ctx); } catch (err) { logger.debug({ err: err.message, type }, 'notify: own text unavailable'); }
  const body = sanitize.body(own || message);
  if (WLAN_EVENTS.has(ev.eventId)) return wlanAlarm({ type, ev, rule, ctx, lang, title, body, details: opts.details });
  if (UPLINK_EVENTS.has(ev.eventId)) return uplinkNotice({ type, ev, rule, ctx, lang, title, body, details: opts.details });
  // an order is the business of the person who gave it
  const only = type === 'assistant_order_fired' ? [num(opts.details && opts.details.userId)].filter(Boolean) : null;
  // one certificate is fine, others are not yet: the notice stays, no all-clear
  if (type === 'tls_recovered' && num(opts.details && opts.details.open)) { remember(type, { id: null, dropMail: true }); return null; }
  // the gateway did not come to rest, it is gone: the notice goes, the offline alarm follows
  if (type === 'gateway_flap_ended' && opts.details && opts.details.outcome === 'offline') {
    remember(type, { id: null, dropMail: true });
    revokeOpen(ev.eventId, ctx.collapseKey);
    return null;
  }
  if (rules.RECOVERY_TYPES.has(type)) {
    const facts = NEUTRAL_RECOVERY.has(type) ? coreFacts(lang, type, opts.details, ctx) : null;
    return recover({ type, ev, rule, ctx, lang, title, body, data: facts && facts.length ? coreData(lang, ev.eventId, false, facts) : null });
  }
  return publish({
    eventId: ev.eventId, eventType: type, topic: ev.topic, source: 'system', priority: rule.priority,
    title, body, collapseKey: ctx.collapseKey,
    data: ['assistant_plan_waiting', 'assistant_plan_human', 'assistant_watch_plan'].includes(type) && ctx.collapseKey ? planData(lang, opts.details.planId, type !== 'assistant_plan_human') : WATCH_NOTES.has(type) ? watchData(lang, type, opts.details || {}) : coreData(lang, ev.eventId, ALARM_EVENTS.has(ev.eventId), coreFacts(lang, type, opts.details, ctx)),
    target: only ? { users: only } : { recipients: rule.recipients },
  }, { rule, route: only ? { users: only } : { recipients: rule.recipients, peerId: ctx.peerId }, emitKey: type });
}

const MCP_NOTES = Object.freeze({ mcp_request_waiting: 'high', mcp_request_failed: 'normal', mcp_request_attention: 'high', mcp_access_on: 'high', mcp_access_off: 'high', mcp_access_server: 'high', mcp_factor_new_passkey: 'high', mcp_factor_new_totp: 'high', mcp_factor_stays: 'high', mcp_full_on: 'high', mcp_full_still: 'normal', mcp_full_ended: 'normal', mcp_full_brake: 'high' });
/**
 * A notice of the access for Claude Code (services/mcp/notices.js, docs/feature-mcp.md), to one person. It is in no
 * catalogue and has no rule: whoever could switch it off would let Claude work unseen. So it also passes by a
 * switched-off centre, the topics a person or a device turned off and the ways into chats. Only quiet hours count: it
 * arrives, but without a sound. Its buttons only take away
 * (reject, „that was not me“), confirming is never one. The text names nothing.
 * → { id, devices } or null for an unknown type
 */
function emitMcp(type, { userId, requestId, accessId, grantId, n = 0, factor, when, ttlS = null }) {
  const about = type.startsWith('mcp_factor_') ? /^(?:passkey|totp):\d{1,14}$/.test(String(factor || '')) && `mcp-factor:${factor}` : type.startsWith('mcp_full_') ? num(grantId) && `mcp-full:${grantId}` : type.startsWith('mcp_access_') ? num(accessId) && `mcp-access:${accessId}` : MCP_REQUEST_RE.test(String(requestId || '')) && `mcp-request:${requestId}`;
  if (!Object.hasOwn(MCP_NOTES, type) || !num(userId) || !about) return null;
  // it goes to one person: in their language
  const lang = text.userLang(num(userId));
  // nothing about it is said on the way: the page asks for the sign-in of the administration first
  const look = type.startsWith('mcp_request_') ? [{ id: 'mcp_request_view', label: text.t(lang, 'push.action.plan_view'), type: 'open_portal', target: `/portal/claude/${requestId}` }] : [];
  const actions = type === 'mcp_request_waiting' ? [...look, { id: 'mcp_request_reject', label: text.t(lang, 'push.action.plan_reject'), type: 'callback' }] : look;
  if (type.startsWith('mcp_factor_')) {
    if (type !== 'mcp_factor_stays') actions.push({ id: 'mcp_factor_not_me', label: text.t(lang, 'push.action.not_me'), type: 'callback' });
    actions.push({ id: 'mcp_factor_look', label: text.t(lang, 'push.action.sign_in_settings'), type: 'open_portal', target: '/portal/sign-in-settings' });
  }
  if (['mcp_full_on', 'mcp_full_still'].includes(type)) actions.push({ id: 'mcp_full_end', label: text.t(lang, 'push.action.mcp_full_end'), type: 'callback' });
  return publish({
    eventId: 'mcp_request', eventType: type, topic: 'admin_notice', source: 'system', priority: MCP_NOTES[type],
    title: sanitize.title(text.t(lang, `push.type.${type}`)), body: sanitize.body(text.t(lang, `push.body.${type}`, when ? { when: when(lang) } : type === 'mcp_full_still' ? { n: String(n) } : undefined)), collapseKey: about, ttlS,
    data: sanitize.data({ route: 'inbox', ...(actions.length ? { actions } : {}) }, { core: true }).data, target: { users: [num(userId)] },
  }, { route: { users: [num(userId)], unmutable: true } });
}

/** Files of a person are nowhere any more (services/plugins/mediaCheck.js): to them, without names; which ones stands in their profile. */
function emitFilesMissing({ userId, count }) {
  if (!num(userId) || !num(count)) return null;
  const lang = text.userLang(num(userId));
  return publish({
    eventId: 'storage_problem', eventType: 'storage_files_missing', topic: 'admin_notice', source: 'system', priority: 'normal',
    title: sanitize.title(text.t(lang, 'push.files_missing.title')), body: sanitize.body(text.t(lang, count === 1 ? 'push.files_missing.body_one' : 'push.files_missing.body', { n: String(count) })), collapseKey: `files-missing:${userId}`,
    data: sanitize.data({ route: 'inbox', actions: [{ id: 'files_missing_look', label: text.t(lang, 'push.files_missing.look'), type: 'open_portal', target: '/portal' }] }, { core: true }).data, target: { users: [num(userId)] },
  }, { route: { users: [num(userId)], unmutable: true } });
}

const TRIAL_NOTES = Object.freeze({ started: 'high', returned: 'high', changed: 'normal', stuck: 'high', waits: 'high' });
/**
 * A network change on trial (services/netTrial.js), to the person who confirmed it, past every rule: whoever does not hear
 * of it cannot say „Passt so“. The text names no setting. → { id, devices } or null
 */
function emitNetTrial(what, { userId, trialId }) {
  if (!Object.hasOwn(TRIAL_NOTES, what) || !num(userId) || !num(trialId)) return null;
  const lang = text.userLang(num(userId));
  const type = `net_trial_${what}`;
  // the page where „Passt so“ stands, when Claude Code asked for it
  let request = null;
  try { request = require('../mcp/store').requestOfTrial(num(trialId), what === 'started' ? [...require('../mcp/catalog/changes').all().values()].filter((f) => f.trial).map((f) => f.id) : []); } catch { request = null; }
  return publish({
    eventId: 'net_trial', eventType: type, topic: 'admin_notice', source: 'system', priority: TRIAL_NOTES[what],
    title: sanitize.title(text.t(lang, `push.type.${type}`)), body: sanitize.body(text.t(lang, `push.body.${type}`)), collapseKey: `net-trial:${num(trialId)}`, ttlS: what === 'started' ? 180 : null,
    data: sanitize.data({ route: 'inbox', ...(request ? { actions: [{ id: 'mcp_request_view', label: text.t(lang, 'push.action.plan_view'), type: 'open_portal', target: `/portal/claude/${request}` }] } : {}) }, { core: true }).data, target: { users: [num(userId)] },
  }, { route: { users: [num(userId)], unmutable: true } });
}

/** Should the generic webhook go out for this activity type (rule ch_webhook)? */
function webhookAllowed(type) {
  try {
    const ev = rules.eventForType(type);
    if (!ev) return true;
    const rule = rules.get(ev.eventId);
    return !rule || rule.ch_webhook;
  } catch { return true; }
}

// ─── Publishing ─────────────────────────────────────────────────────────

/**
 * n: { eventId, eventType, topic, source, priority, title, body, data,
 *      collapseKey, silent, target, ttlS, image, kind, card }
 *      card: a plugin's chat card (hostApi notifyCard) — kept in meta, only
 *      for the sink (chatRoutes), never part of the device payload
 * o: { rule (delay/bundle; null = none), route (router.resolve input),
 *      emitKey (for claimMail) }
 */
function publish(n, o = {}) {
  const rule = o.rule || null;
  const route = o.route || {};
  const delayS = rule ? rule.delay_s : 0;
  const bundleS = rule ? rule.bundle_s : 0;
  const t0 = store.now();

  if (bundleS > 0 && n.collapseKey) {
    const prev = store.latestByCollapse(n.eventId, n.collapseKey, { sinceIso: store.iso(t0 - bundleS * 1000) });
    if (prev && !rules.RECOVERY_TYPES.has(prev.event_type)) return bundle(prev, n, o);
  }

  const held = delayS > 0 && !!n.collapseKey;
  const id = store.createNotification({
    ...n,
    // what a person must get (route.unmutable) does not end sooner because somebody shortened how long messages are kept
    expiresAt: route.unmutable && n.ttlS ? store.iso(t0 + n.ttlS * 1000) : expiresIso(n.ttlS),
    releaseAt: held ? store.iso(t0 + delayS * 1000) : null,
    meta: { base_title: n.title, route, ttl_s: n.ttlS || null, ...(n.card ? { card: n.card } : {}) },
  });
  publishBus(id);
  if (held) {
    remember(o.emitKey, { id, held: true, devices: 0, rule });
    return { id, held: true, devices: 0, now: 0, later: 0 };
  }
  const r = deliverNew(id, route);
  remember(o.emitKey, { id, held: false, devices: r.devices, rule });
  return { id, held: false, ...r };
}

function resolveFor(notif, route) {
  return router.resolve({ ...route, topic: notif.topic, priority: notif.priority, licensed: licensed(), now: store.now() });
}

function deliverNew(id, route) {
  const notif = store.getNotification(id);
  const targets = resolveFor(notif, route);
  const { inbox, divert } = chatRoutes.split(notif, targets);
  const rows = store.addDeliveries(id, inbox);
  if (divert) chatRoutes.dispatch(notif, divert, (missing) => deliverLate(id, missing));
  sessionNotices(notif, route, divert);
  return { devices: rows.length, ...pushRows(rows), ...(divert ? { routed: divert.users.length } : {}) };
}

/** A person signed in on a household TV sees their new mail / chat message there, live only (householdLive.js). */
function sessionNotices(notif, route, divert) {
  try { return householdLive.notify(notif, route, divert ? divert.users : []); } catch (err) {
    logger.debug({ err: err.message, id: notif && notif.id }, 'household notice failed');
    return 0;
  }
}

/**
 * The inbox delivery of people the sink did not cover (error, timeout, not
 * in `covered`): exactly what deliverNew would have queued for them.
 * replace: re-queue under new seqs (a bundled notification). Nothing for a
 * notification that is gone, revoked or expired meanwhile.
 */
function deliverLate(id, targets, { replace = false } = {}) {
  const notif = store.getNotification(id);
  if (!notif || notif.revoked_at || (notif.expires_at && notif.expires_at <= store.iso())) return null;
  const tokens = new Set(targets.map((t) => t.tokenId));
  const rows = (replace ? store.requeue(id, targets) : store.addDeliveries(id, targets)).filter((r) => tokens.has(r.token_id));
  const r = pushRows(rows);
  publishBus(id);
  return { devices: rows.length, ...r };
}

/** Write queued rows to their connected streams. → { now, later } */
function pushRows(rows) {
  let now = 0;
  let later = 0;
  for (const row of rows) {
    if (row.state !== 'queued') continue;
    const conn = stream.get(row.token_id);
    if (conn && writeDelivery(conn, row.seq)) now++;
    else later++;
  }
  return { now, later };
}

/** One delivery to an open stream; marks it sent. */
function writeDelivery(conn, seq) {
  const full = store.deliveryRow(seq);
  if (!full) return false;
  if (!stream.writeEvent(conn, 'notification', store.payload(full), seq)) return false;
  store.markSent(seq, conn.via);
  return true;
}

function bundle(prev, n, o) {
  const meta = store.parseJson(prev.meta, {}) || {};
  const count = (prev.count || 1) + 1;
  const lang = text.serverLang();
  const title = sanitize.title(text.t(lang, 'push.bundle', { count: String(count), title: meta.base_title || n.title }));
  // data follows the newest event (its facts: the last banned IP, …)
  const fields = { count, title, body: n.body || null, updated_at: store.iso(), expires_at: expiresIso(n.ttlS) };
  if (n.data) fields.data = n.data;
  // the picture follows the newest event too (none → the old one goes)
  if (n.image !== undefined || prev.image_url) {
    fields.image_url = n.image ? n.image.url : null;
    fields.image_expires_at = n.image ? n.image.expiresAt : null;
  }
  // so does a plugin's chat card
  if (n.card || meta.card) {
    const next = { ...meta };
    if (n.card) next.card = n.card; else delete next.card;
    fields.meta = next;
  }
  store.updateNotification(prev.id, fields);
  publishBus(prev.id);
  if (prev.release_at) {
    remember(o.emitKey, { id: prev.id, held: true, devices: 0, rule: o.rule });
    return { id: prev.id, held: true, bundled: true, devices: 0, now: 0, later: 0 };
  }
  const notif = store.getNotification(prev.id);
  const targets = resolveFor(notif, meta.route || o.route || {});
  const { inbox, divert } = chatRoutes.split(notif, targets);
  const rows = store.requeue(prev.id, inbox);
  if (divert) chatRoutes.dispatch(notif, divert, (missing) => deliverLate(prev.id, missing, { replace: true }));
  sessionNotices(notif, meta.route || o.route || {}, divert);
  const r = pushRows(rows);
  remember(o.emitKey, { id: prev.id, held: false, devices: rows.length, rule: o.rule });
  return { id: prev.id, held: false, bundled: true, devices: rows.length, ...r };
}

/** Open alarms (not revoked, not themselves recovery notices) of a collapse key. */
function openAlarms(eventId, collapseKey) {
  const db = require('../../db/connection').getDb();
  return db.prepare(`SELECT * FROM notifications WHERE event_id = ? AND collapse_key = ? AND revoked_at IS NULL ORDER BY id`)
    .all(eventId, collapseKey).filter((r) => !rules.RECOVERY_TYPES.has(r.event_type));
}

/** Withdraw the open notices of a key without an all-clear (what they were about is gone). → count */
function revokeOpen(eventId, collapseKey) {
  if (!collapseKey) return 0;
  const alarms = openAlarms(eventId, collapseKey);
  for (const a of alarms) {
    if (a.release_at) { store.deleteNotification(a.id); publishBus(a.id); } else revoke(a.id);
  }
  return alarms.length;
}

function recover({ type, ev, rule, ctx, title, body, data = null }) {
  if (!ctx.collapseKey) return null;
  const alarms = openAlarms(ev.eventId, ctx.collapseKey);
  if (!alarms.length) return null;
  const held = alarms.filter((a) => a.release_at);
  const shown = alarms.filter((a) => !a.release_at);
  // The "back" mail only follows an alarm mail that actually went out.
  const alarmMailed = alarms.some((a) => a.email_state === 'sent');
  for (const a of held) { store.deleteNotification(a.id); publishBus(a.id); }
  if (!shown.length) {
    remember(type, { id: null, dropMail: true });
    return { id: null, cancelled: held.map((a) => a.id) };
  }
  for (const a of shown) revoke(a.id);
  if (rule.recovery === 'off') {
    remember(type, { id: null, dropMail: !alarmMailed });
    return { id: null, revoked: shown.map((a) => a.id) };
  }
  const meta = store.parseJson(shown[shown.length - 1].meta, {}) || {};
  const silent = rule.recovery === 'silent';
  const r = publish({
    eventId: ev.eventId, eventType: type, topic: ev.topic, source: 'system', priority: silent ? 'info' : 'normal',
    title, body, data: data || coreData(text.serverLang(), ev.eventId, false), collapseKey: ctx.collapseKey, silent,
    target: { recipients: rule.recipients },
  }, { rule: null, route: meta.route || { recipients: rule.recipients, peerId: ctx.peerId }, emitKey: type });
  if (!alarmMailed) lastEmit.set(type, { ...lastEmit.get(type), dropMail: true });
  return r;
}

/**
 * Withdraw a notification: queued copies expire, devices that show it get
 * `event: revoke` now (or on their next connect, store.revokedForToken).
 */
function revoke(id) {
  const t = store.iso();
  store.updateNotification(id, { revoked_at: t });
  const db = require('../../db/connection').getDb();
  db.prepare("UPDATE notification_deliveries SET state = 'expired' WHERE notification_id = ? AND state = 'queued'").run(id);
  for (const row of store.deliveriesOf(id)) {
    if (row.state === 'sent' || row.state === 'delivered') stream.send(row.token_id, 'revoke', { ids: [id] });
  }
  publishBus(id);
}

// ─── Hausalarm (WLAN guard, docs/feature-wlan-guard.md) ─────────────────
// One alarm per collapse key wlan:<gateway> across both rows: "mittel"
// (wlan_outage) and "hoch" (wlan_attack). The text, facts and data.wlan come
// prepared from services/wlanGuard.js (details.push). An event of the same or
// a lower level while an alarm is shown updates that notification in place
// (same id, new seqs — the apps replace it without ringing again); "mittel" →
// "hoch" withdraws the old one and rings anew; wlan_clear / wlan_sensor_up end
// it like a recovery (rule.recovery of the alarm's row, silent by default).

const WLAN_EVENTS = new Set(['wlan_attack', 'wlan_outage']);
const WLAN_RANK = { wlan_outage: 1, wlan_attack: 2 };

function wlanPush(details) {
  const p = details && typeof details === 'object' ? details.push : null;
  return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
}

function wlanData(lang, eventId, p, peerId, recovery) {
  const data = { route: 'gateways' };
  if (Array.isArray(p.facts) && p.facts.length) data.facts = p.facts;
  if (p.wlan && typeof p.wlan === 'object') data.wlan = p.wlan;
  if (!recovery) {
    // no "1 h stumm" on the alarm "hoch"
    data.actions = [
      { id: 'details', label: text.t(lang, 'push.action.details'), type: 'open_app_route', target: 'gateways' },
      peerId ? { id: 'portal', label: text.t(lang, 'push.action.portal'), type: 'open_portal', target: `/gateways#gw/${peerId}/wlan` } : null,
      { id: 'ack', label: text.t(lang, 'push.action.seen'), type: 'ack' },
      eventId === 'wlan_outage' ? { id: 'mute_1h', label: text.t(lang, 'push.action.mute_1h'), type: 'mute_1h' } : null,
    ].filter(Boolean);
  }
  return sanitize.data(data).data;
}

function openWlan(collapseKey) {
  return [...openAlarms('wlan_outage', collapseKey), ...openAlarms('wlan_attack', collapseKey)].sort((a, b) => a.id - b.id);
}

/** Same notification, new text: re-queued under new seqs for its people now. */
function wlanReplace(cur, fields) {
  store.updateNotification(cur.id, { ...fields, updated_at: store.iso() });
  publishBus(cur.id);
  const notif = store.getNotification(cur.id);
  const meta = store.parseJson(cur.meta, {}) || {};
  const rows = store.requeue(cur.id, resolveFor(notif, meta.route || {}));
  return { id: cur.id, updated: true, devices: rows.length, ...pushRows(rows) };
}

function wlanAlarm({ type, ev, rule, ctx, lang, title, body, details }) {
  if (!ctx.collapseKey) return null;
  const p = wlanPush(details);
  const t = p.title ? sanitize.title(p.title) : title;
  const b = p.body ? sanitize.body(p.body) : body;
  const open = openWlan(ctx.collapseKey);
  if (rules.RECOVERY_TYPES.has(type)) {
    if (!open.length) return null;
    const held = open.filter((a) => a.release_at);
    const shown = open.filter((a) => !a.release_at);
    const alarmMailed = open.some((a) => a.email_state === 'sent');
    for (const a of held) { store.deleteNotification(a.id); publishBus(a.id); }
    if (!shown.length) { remember(type, { id: null, dropMail: true }); return { id: null, cancelled: held.map((a) => a.id) }; }
    for (const a of shown) revoke(a.id);
    const last = shown[shown.length - 1];
    const lastRule = rules.get(last.event_id) || rule;
    if (lastRule.recovery === 'off') { remember(type, { id: null, dropMail: !alarmMailed }); return { id: null, revoked: shown.map((a) => a.id) }; }
    const meta = store.parseJson(last.meta, {}) || {};
    const silent = lastRule.recovery === 'silent';
    const r = publish({
      eventId: ev.eventId, eventType: type, topic: ev.topic, source: 'system', priority: silent ? 'info' : 'normal',
      title: t, body: b, data: wlanData(lang, ev.eventId, p, ctx.peerId, true), collapseKey: ctx.collapseKey, silent,
      target: { recipients: lastRule.recipients },
    }, { rule: null, route: meta.route || { recipients: lastRule.recipients, peerId: ctx.peerId }, emitKey: type });
    if (!alarmMailed) lastEmit.set(type, { ...lastEmit.get(type), dropMail: true });
    return r;
  }
  const data = wlanData(lang, ev.eventId, p, ctx.peerId, false);
  const cur = open.length ? open[open.length - 1] : null;
  if (cur && !cur.release_at && WLAN_RANK[cur.event_id] >= WLAN_RANK[ev.eventId]) {
    const r = wlanReplace(cur, { title: t, body: b, data });
    remember(type, { id: null, dropMail: true }); // an update mails nothing
    return r;
  }
  for (const a of open) {
    if (a.release_at) { store.deleteNotification(a.id); publishBus(a.id); } else revoke(a.id);
  }
  return publish({
    eventId: ev.eventId, eventType: type, topic: ev.topic, source: 'system', priority: rule.priority,
    title: t, body: b, data, collapseKey: ctx.collapseKey, target: { recipients: rule.recipients },
  }, { rule: { ...rule, bundle_s: 0 }, route: { recipients: rule.recipients, peerId: ctx.peerId }, emitKey: type });
}

/**
 * The figures of a running alarm changed (services/wlanGuard.js, at most every
 * 60 s): the shown notification of `collapseKey` gets the new text and facts,
 * without an activity entry, mail or ring. → result or null (none shown).
 */
function wlanUpdate(collapseKey, push) {
  if (!config.value('enabled')) return null;
  const open = openWlan(String(collapseKey || '')).filter((a) => !a.release_at);
  if (!open.length) return null;
  const cur = open[open.length - 1];
  const p = push && typeof push === 'object' ? push : {};
  const lang = text.serverLang();
  const fields = { data: wlanData(lang, cur.event_id, p, Number(String(collapseKey).split(':')[1]) || null, false) };
  if (p.title) fields.title = sanitize.title(p.title);
  if (p.body) fields.body = sanitize.body(p.body);
  return wlanReplace(cur, fields);
}

// ─── Notleitung (docs/feature-uplink-failover.md) ────────────────────────
// Text and facts come prepared from services/uplinkFailover.js (details.push, server language, never an
// address). "Internet ausgefallen – Notleitung aktiv" is one notice per home network (collapse key
// uplink:<home>); a second gateway switching updates it in place (updateOpen); "wieder normal" ends it
// like a recovery (rule.recovery, silent by default).

const UPLINK_EVENTS = new Set(['home_choice', 'uplink_state', 'uplink_backup', 'dhcp_alarm', 'dhcp_warn', 'dhcp_state', 'dhcp_ha', 'house_state', 'house_router', 'house_volume']);

function uplinkData(lang, p, peerId, recovery, opts = {}) {
  const data = { route: 'gateways' };
  if (Array.isArray(p.facts) && p.facts.length) data.facts = p.facts;
  if (!recovery) {
    data.actions = [
      { id: 'details', label: text.t(lang, 'push.action.details'), type: 'open_app_route', target: 'gateways' },
      peerId || opts.portal ? { id: 'portal', label: text.t(lang, 'push.action.portal'), type: 'open_portal', target: opts.portal || `/gateways#gw/${peerId}/lte` } : null,
      { id: 'ack', label: text.t(lang, 'push.action.seen'), type: 'ack' },
    ].filter(Boolean);
  }
  return sanitize.data(data).data;
}

function uplinkNotice({ type, ev, rule, ctx, lang, title, body, details }) {
  const p = wlanPush(details);
  const t = p.title ? sanitize.title(p.title) : title;
  const b = p.body ? sanitize.body(p.body) : body;
  if (rules.RECOVERY_TYPES.has(type)) {
    return recover({ type, ev, rule, ctx, lang, title: t, body: b, data: uplinkData(lang, p, ctx.peerId, true) });
  }
  return publish({
    eventId: ev.eventId, eventType: type, topic: ev.topic, source: 'system', priority: rule.priority,
    title: t, body: b, data: uplinkData(lang, p, ctx.peerId, false, type === 'home_choice' ? { portal: `/gateways#gw/${ctx.peerId}/dns` } : {}), collapseKey: ctx.collapseKey,
    target: { recipients: rule.recipients },
  }, { rule, route: { recipients: rule.recipients, peerId: ctx.peerId }, emitKey: type });
}

/**
 * New figures for a shown notice of `eventIds` under `collapseKey` (services/uplinkFailover.js: another
 * gateway of the home network switched): same id, new seqs — without an activity entry, mail or ring.
 * → result or null (none shown).
 */
function updateOpen(eventIds, collapseKey, push, opts = {}) {
  if (!config.value('enabled')) return null;
  const open = [].concat(...(eventIds || []).map((e) => openAlarms(e, String(collapseKey || '')))).filter((a) => !a.release_at).sort((a, b) => a.id - b.id);
  if (!open.length) return null;
  const cur = open[open.length - 1];
  const p = push && typeof push === 'object' ? push : {};
  const lang = text.serverLang();
  const fields = { data: uplinkData(lang, p, null, false, opts) };
  if (p.title) fields.title = sanitize.title(p.title);
  if (p.body) fields.body = sanitize.body(p.body);
  return wlanReplace(cur, fields);
}

// ─── E-mail ─────────────────────────────────────────────────────────────

/**
 * Called by the e-mail senders right after the event was emitted (same
 * tick). true = the hub keeps the mail and sends it only if no device
 * confirmed `delivered` within the rule's email_fallback_s; false = send now
 * (rule without fallback, push off, or no app device to wait for).
 */
function claimMail(key, mail) {
  const e = lastEmit.get(key);
  lastEmit.delete(key);
  if (!e || store.now() - e.at > MAIL_CLAIM_WINDOW_MS) return false;
  if (e.dropMail) {
    if (e.id) store.updateNotification(e.id, { email_state: 'skipped' });
    return true;
  }
  const n = store.getNotification(e.id);
  if (!n) return false;
  const rule = e.rule;
  if (!rule || rule.email_fallback_s == null || (!e.held && !e.devices)) {
    // the caller mails right away — shown in the delivery log
    store.updateNotification(n.id, { email_state: 'sent', email_sent_at: store.iso() });
    return false;
  }
  const meta = store.parseJson(n.meta, {}) || {};
  meta.mail = { subject: String(mail.subject || '').slice(0, 300), text: String(mail.text || '').slice(0, 20000) };
  if (mail.monitoring) meta.mail.monitoring = mail.monitoring;
  const base = n.release_at ? Date.parse(n.release_at) : store.now();
  store.updateNotification(n.id, { meta, email_state: 'pending', email_due_at: store.iso(base + rule.email_fallback_s * 1000) });
  return true;
}

async function sendMailNow(mail) {
  const notifications = require('../notifications');
  const to = notifications.recipient();
  if (!to) return false;
  const email = require('../email');
  if (!email.isSmtpConfigured()) return false;
  // route_down/route_up keep their own mail (target, response time)
  if (mail.monitoring) await email.sendMonitoringAlert({ to, ...mail.monitoring });
  else await email.sendMail({ to, subject: mail.subject, text: mail.text });
  return true;
}

/** Fallback mails that are due: sent unless a device confirmed in time. */
function sweepEmail() {
  const db = require('../../db/connection').getDb();
  const due = db.prepare(`SELECT * FROM notifications WHERE email_state = 'pending' AND email_due_at <= ? AND release_at IS NULL`).all(store.iso());
  const jobs = [];
  for (const n of due) {
    const confirmed = db.prepare(`SELECT 1 FROM notification_deliveries WHERE notification_id = ? AND state IN ('delivered', 'read', 'dismissed') LIMIT 1`).get(n.id);
    const meta = store.parseJson(n.meta, {}) || {};
    if (confirmed || n.revoked_at || !meta.mail) {
      store.updateNotification(n.id, { email_state: 'skipped' });
      continue;
    }
    store.updateNotification(n.id, { email_state: 'sent', email_sent_at: store.iso() });
    jobs.push(sendMailNow(meta.mail).then((sent) => {
      if (!sent) store.updateNotification(n.id, { email_state: 'skipped', email_sent_at: null });
      return sent;
    }).catch((err) => {
      logger.warn({ err: err.message, id: n.id }, 'notification fallback mail failed');
      store.updateNotification(n.id, { email_state: 'failed' });
    }));
  }
  return Promise.all(jobs);
}

/** Held messages whose delay is over are delivered now. */
function releaseHeld() {
  const db = require('../../db/connection').getDb();
  const due = db.prepare('SELECT * FROM notifications WHERE release_at IS NOT NULL AND release_at <= ?').all(store.iso());
  for (const n of due) {
    store.updateNotification(n.id, { release_at: null });
    const meta = store.parseJson(n.meta, {}) || {};
    deliverNew(n.id, meta.route || {});
    publishBus(n.id);
  }
  return due.length;
}

function tick() {
  try { releaseHeld(); } catch (err) { logger.warn({ err: err.message }, 'notify: releasing held messages failed'); }
  return sweepEmail().catch((err) => logger.warn({ err: err.message }, 'notify: e-mail sweep failed'));
}

// ─── Plugins ────────────────────────────────────────────────────────────

/**
 * A plugin message (already validated by hostApi): { topic, title, body,
 * priority, users, devices, silent, collapseKey, ttl, data, allowCritical, image, chat, card }.
 * `devices` (since 1.193.0, token ids of `users`' app devices): only those
 * devices get it. `silent` (since 1.193.0): a data push — stored as kind
 * 'data' with silent set, never bundled, held back, mailed or routed into a
 * chat, not in the inbox; the app hands `data` on and shows nothing. Priority is
 * capped at high unless the topic allows critical. Needs the email_alerts licence
 * ("plugin topics"); without it only the activity row is written. `image`
 * (media.validate()'s result) is stored only when the push goes out — its
 * path becomes imageUrl of the notification (never part of the mail).
 * `chat` (a notifyTopics[].chat topic, docs/plugins.md "Chat notifications"):
 * stored as kind 'message', never bundled or held back (the rule's
 * bundle/delay do not apply; quiet hours still make it silent), never mailed.
 * `card` (hostApi notifyCard): how the message looks in a chat when a person
 * routes the topic there (chatRoutes.js); never on a chat topic.
 * Since 1.225.0 the push may also go to its people by e-mail (personMail.js:
 * their choice per topic, server SMTP, account address) — not for chat
 * topics, silent pushes or pushes to single `devices`; → `mailed`.
 */
function emitPlugin(pluginId, n) {
  if (!config.value('enabled')) return { pushed: false, reason: 'disabled' };
  if (n.signal === true) return emitSignal(pluginId, n);
  if (!licensed()) return { pushed: false, reason: 'unlicensed' };
  const eventId = `plugin:${pluginId}:${n.topic}`;
  const rule = rules.ensurePluginRule(eventId);
  if (!rule || !rule.enabled) return { pushed: false, reason: 'rule_disabled' };
  let r = null;
  if (rule.ch_app) {
    let priority = n.priority || rule.priority;
    // critical only for a topic declared with allowCritical (hostApi.notify)
    if (PRIORITY_RANK[priority] > PRIORITY_RANK.high && n.allowCritical !== true) priority = 'high';
    const users = Array.isArray(n.users) && n.users.length ? n.users : null;
    const tokenIds = users && Array.isArray(n.devices) && n.devices.length ? n.devices : null;
    const dataOnly = n.silent === true && n.chat !== true;
    const image = n.image && !dataOnly ? require('./media').save(n.image, n.ttl) : null;
    const chat = n.chat === true;
    let target = { recipients: rule.recipients };
    if (tokenIds) target = { type: 'devices', ids: tokenIds };
    else if (users) target = { type: 'users', ids: users };
    let route = { recipients: rule.recipients };
    if (tokenIds) route = { tokenIds };
    else if (users) route = { users };
    r = publish({
      eventId, eventType: 'plugin_notice', topic: eventId, source: `plugin:${pluginId}`, priority,
      title: n.title, body: n.body, data: n.data, collapseKey: n.collapseKey ? sanitize.collapseKey(`plugin:${pluginId}:${n.collapseKey}`) : null,
      ttlS: n.ttl, image, target, kind: chat ? 'message' : (dataOnly ? 'data' : null), silent: dataOnly,
      card: !chat && !dataOnly && n.card ? n.card : null,
    }, {
      rule: chat || dataOnly ? { ...rule, delay_s: 0, bundle_s: 0 } : rule,
      route,
      emitKey: chat || dataOnly ? null : eventId,
    });
  }
  if (rule.ch_email && n.chat !== true && n.silent !== true) {
    const mail = { subject: `[GateControl] ${n.title}`, text: [n.title, '', n.body || '', '', '— GateControl'].join('\n') };
    if (!r || !claimMail(eventId, mail)) sendMailNow(mail).catch((err) => logger.warn({ err: err.message, pluginId }, 'plugin notification mail failed'));
  }
  // since 1.225.0: the people the push reaches, by e-mail to their account address — each
  // person's choice per topic, on by default for a topic declared with `email: true` (personMail.js)
  let mailed = 0;
  try {
    let prio = n.priority || rule.priority;
    if (PRIORITY_RANK[prio] > PRIORITY_RANK.high && n.allowCritical !== true) prio = 'high';
    mailed = personMail.send(pluginId, { ...n, topic: eventId, priority: prio }, rule);
  } catch (err) { logger.warn({ err: err.message, pluginId }, 'plugin notification e-mails failed'); }
  return { pushed: !!r, id: r ? r.id : null, mailed };
}

/**
 * A data push on a signal topic (notifyTopics[].signal, hostApi.notify): to the
 * named app devices only, at once — no rule, no topic switch, no device mute,
 * no quiet hours, never mailed or routed into a chat. It is the plugin's
 * channel to its own app (e.g. "Fernzugriff": open the firewall of a PC for one
 * session), not a notification; the plugin's licence decides, not the one of
 * the notification centre.
 */
function emitSignal(pluginId, n) {
  if (!Array.isArray(n.devices) || !n.devices.length) return { pushed: false, reason: 'no_devices' };
  const eventId = `plugin:${pluginId}:${n.topic}`;
  const r = publish({
    eventId, eventType: 'plugin_notice', topic: eventId, source: `plugin:${pluginId}`, priority: 'normal',
    title: n.title, body: n.body, data: n.data, collapseKey: n.collapseKey ? sanitize.collapseKey(`plugin:${pluginId}:${n.collapseKey}`) : null,
    ttlS: n.ttl, image: null, target: { type: 'devices', ids: n.devices }, kind: 'data', silent: true, card: null,
  }, { rule: null, route: { tokenIds: n.devices, bypass: true }, emitKey: null });
  return { pushed: !!r, id: r ? r.id : null, mailed: 0 };
}

// ─── Manual messages and tests ──────────────────────────────────────────

/**
 * Admin "Nachricht senden". target: { type: 'all'|'users'|'groups'|'devices', ids }.
 * → { id, devices_now, devices_later }
 */
function sendManual({ userId, target, title, body, priority, ttlS }) {
  const ids = Array.isArray(target.ids) ? target.ids : [];
  let route;
  if (target.type === 'all') route = { all: true };
  else if (target.type === 'users') route = { users: ids };
  else if (target.type === 'groups') route = { users: [], groups: ids };
  else route = { tokenIds: ids };
  const r = publish({
    eventId: 'manual', eventType: null, topic: 'admin_notice', source: `manual:${userId}`, priority,
    title, body, data: { route: 'inbox' }, collapseKey: null, ttlS, target: { type: target.type, ids },
  }, { rule: null, route });
  return { id: r.id, devices_now: r.now, devices_later: r.later };
}

/**
 * A test message, no filters (quiet hours, mutes): to one device
 * ({ tokenIds }) or to every app device of a person ({ userId }).
 */
function sendTest({ tokenIds = null, userId = null, source = 'system', lang = null }) {
  let ids = tokenIds;
  if (!ids) ids = router.devicesOfUsers([userId]).map((d) => d.token_id);
  const l = lang || text.userLang(userId);
  const r = publish({
    // 'normal', not 'info': the test must ring and reach the lock screen like a
    // real message, otherwise it lands silently in the shade and proves little.
    eventId: 'test', eventType: null, topic: 'admin_notice', source, priority: 'normal',
    title: sanitize.title(text.t(l, 'push.test.title')), body: sanitize.body(text.t(l, 'push.test.body')),
    data: { route: 'inbox' }, collapseKey: null, target: tokenIds ? { type: 'devices', ids: tokenIds } : { type: 'users', ids: [userId] },
  }, { rule: null, route: { tokenIds: ids, bypass: true } });
  return { id: r.id, devices: r.devices, now: r.now, later: r.later };
}

/** Resend: undelivered copies of a notification get new seqs. */
function resend(id) {
  const n = store.getNotification(id);
  if (!n) return null;
  if (n.revoked_at) return { error: 'revoked' };
  const rows = store.deliveriesOf(id).filter((d) => !['delivered', 'read', 'dismissed'].includes(d.state));
  if (!n.expires_at || n.expires_at <= store.iso()) store.updateNotification(id, { expires_at: expiresIso(null) });
  const fresh = store.requeue(id, rows.map((d) => ({ tokenId: d.token_id, userId: d.user_id, silent: d.silent === 1 })));
  const r = pushRows(fresh.filter((f) => rows.some((d) => d.token_id === f.token_id)));
  publishBus(id);
  return { devices: rows.length, ...r };
}

// ─── Read-sync ──────────────────────────────────────────────────────────

/** Send `event: read` to the person's other open streams. */
function syncRead(userId, ids, exceptToken = null) {
  if (userId == null || !ids.length) return;
  for (const c of stream.list()) {
    if (c.userId === userId && c.tokenId !== exceptToken) stream.writeEvent(c, 'read', { ids });
  }
}

/**
 * After a device ack: a real `read` (opened, tapped, a button, "gelesen")
 * reaches the person's other devices. `dismissed` (swiped away, closed)
 * stays on that device: the person has not read it.
 */
function onAck(tokenId, userId, changed, state) {
  if (state !== 'read') return;
  if (userId == null) return;
  const ids = store.readTogether([...new Set(changed.map((c) => c.notification_id))]);
  if (!ids.length) return;
  store.markReadForUser(userId, ids, { exceptToken: tokenId, via: 'device' });
  syncRead(userId, ids, tokenId);
}

/** Portal "gelesen": every device of the person. ids null = all. */
function markRead(userId, ids) {
  const db = require('../../db/connection').getDb();
  // "all" = the inbox: chat notifications are not part of it (store.NOT_CHAT_SQL)
  const list = ids || db.prepare(`SELECT DISTINCT d.notification_id AS id FROM notification_deliveries d JOIN notifications n ON n.id = d.notification_id
     WHERE d.user_id = ? AND d.state IN ('queued', 'sent', 'delivered') AND ${store.NOT_CHAT_SQL}`).all(userId).map((r) => r.id);
  const rows = store.markReadForUser(userId, list, { via: 'portal' });
  const changedIds = [...new Set(rows.map((r) => r.notification_id))];
  syncRead(userId, changedIds);
  return changedIds.length;
}

// ─── Topics ─────────────────────────────────────────────────────────────

/** Topics a person can get: [{ id, label }] in `lang`. */
function topicsForUser(userId, lang) {
  const admin = userId != null && router.isAdmin(userId);
  const out = CORE_TOPICS.filter((t) => admin || !ADMIN_ONLY_TOPICS.has(t)).map((id) => ({ id, label: text.topicLabel(id, lang) }));
  if (licensed()) {
    for (const pt of rules.pluginTopics()) if (pt.signal !== true) out.push({ id: pt.topic, label: text.topicLabel(pt.topic, lang) });
  }
  return out;
}

function _resetForTest() { lastEmit.clear(); }

module.exports = { emitMcp, emitNetTrial, emitFilesMissing,
  emitActivity, webhookAllowed, publish, claimMail, sweepEmail, releaseHeld, tick, revoke, emitPlugin,
  sendManual, sendTest, resend, onAck, markRead, syncRead, topicsForUser, writeDelivery, pushRows, licensed,
  coreContext, coreTitle, coreFacts, coreBody, sendMailNow, deliverLate, fmtWhen, wlanUpdate, updateOpen, revokeOpen, _resetForTest,
};
