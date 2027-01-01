'use strict';

// How the server is doing: start page, logs, security, notifications, system. See ../index.js for the form of a row.
// Logs. What is `read` tells nothing about a person: only the server's own log and those of the plugins, free text without
// addresses, and of the fields of an entry only those named in FIELDS — anything else is told by name. What somebody did,
// opened or when they signed in is `personal`. No parameter searches in the raw entries: whoever may ask „is there one with
// …?“ reads what the answer hides. `find` looks through the answer, after it was cleaned (../../read.js).

const { f, all, map, PERIOD } = require('../fields');
const personal = require('../../personal');

const LEVEL = Object.freeze(['error', 'warn']); // the rest is what somebody did: `people: '0'` leaves it out
const SOURCE = Object.freeze(['server', 'plugins']);
const EVENT = { ...f('source ts time level levelName plugin pluginName code'), msg: 'trace' };
const EVENTS = { level: LEVEL, source: SOURCE, plugin: 'word', from: 'time', to: 'time' };
const FIELDS = { ...all('trace', 'code status count action kind type state step phase task provider plugin pluginId peerId gatewayId routeId poolId domainId directoryId planId port interface version toVersion durationMs ms intervalMs timeoutMs attempt tries exitCode domain area op why cause topic bytes'),
  err: 'error', error: 'error', reason: 'trace' };
/** What a plugin writes is not ours and may be anything: that it did, when and which known error it is, but not the text. */
const own = (x) => (x.source === 'plugins' ? { ...x, msg: undefined, text_of_plugin: true } : x);
const PROBLEM = f('code known level count first last status mutedUntil notifyOnReturn guarded', { title: 'trace', sources: map(), plugins: map(), samples: [EVENT], flags: f('new returned quiet') });
const NOTE = f('id event_type priority source created_at title body');

module.exports = {
  'status.problems': { route: 'GET /dashboard/problems', effect: 'read', de: 'Störungen und Hinweise', en: 'Problems and notices', out: { generated_at: 1, summary: f('total error warning on_demand'),
    problems: [f('id kind reason since severity', { evidence: 'trace', entry: f('id label fqdn proto listen target lan_host external on_demand') })] } },
  'status.figures': { route: 'GET /dashboard/stats', effect: 'read', de: 'Zahlen der Startseite', en: 'Figures of the start page', out: { peers: f('total online', { clients: f('total online'), gateways: f('total online') }), routes: f('active'), monitoring: f('total up down'), wireguard: f('running'), latency: 1 } },
  'status.security': { route: 'GET /dashboard/security-summary', effect: 'read', de: 'Sicherheit in Kürze', en: 'Security at a glance', out: { generated_at: 1, check: f('pass fail info total critical', { open: [f('id severity title')] }) } },
  'status.top_devices': { route: 'GET /dashboard/top-peers', effect: 'personal', kind: 'traffic', from: personal.topDevices, de: 'Geräte mit dem meisten Verkehr', en: 'Devices with the most traffic', query: { limit: 'int', period: PERIOD }, out: { period: 1, peers: [f('peer_id name peer_type upload download total')] } },
  'status.traffic': { route: 'GET /dashboard/traffic', effect: 'personal', kind: 'traffic', from: personal.traffic, de: 'Datenverkehr im Verlauf', en: 'Traffic over time', query: { period: PERIOD }, out: { period: 1, unit: 1, data: [f('time upload download')] } },
  'status.updates': { route: 'GET /dashboard/updates', effect: 'read', de: 'Verfügbare Updates', en: 'Available updates', out: { state: 1, updates: 1, checked_at: 1, server: f('state running_version latest_version update_available checked_at check_failed', { auto: f('status mode age_s last_action') }),
    plugins: f('state installed', { updates: [f('id name from to')] }), gateways: f('state total outdated latest_version', { items: [f('id name version update_available')] }), apps: f('state total outdated unknown', { products: [f('product channel latest_version total outdated')] }) } },
  'security.check': { route: 'GET /security/check', effect: 'read', de: 'Sicherheitsprüfung', en: 'Security check', out: { generated_at: 1, summary: f('pass fail info'), checks: [f('id severity status count mode pending last_action', { items: [f('kind id label why')] })] } },
  'security.exposure': { route: 'GET /security/exposure', effect: 'read', de: 'Was aus dem Internet erreichbar ist', en: 'What the internet can reach', out: { entries: [f('route_id host zone type target health listen_port protocol', { protections: f('auth mtls ip_filter waf hsts rate_limit tls_min') })] } },

  'logs.all': { route: 'GET /logs/events', effect: 'read', de: 'Protokoll des Servers und der Plugins', en: 'Log of the server and the plugins', query: { ...EVENTS, limit: 'int', before: 'cursor' }, fixed: { source: 'server,plugins', people: '0' }, find: 'entries', rows: { entries: own }, out: { entries: [EVENT], next: 1, more: 1 } },
  'logs.figures': { route: 'GET /logs/events/stats', effect: 'read', de: 'Protokolle: Zahlen im Verlauf', en: 'Logs: figures over time', query: EVENTS, fixed: { source: 'server,plugins', people: '0' }, out: { total: 1, counts: { levels: f('error warn'), sources: f('server plugins'), plugins: [f('id name count')] } } },
  'logs.sources': { route: 'GET /logs/meta', effect: 'read', de: 'Protokolle: Quellen und Filter', en: 'Logs: sources and filters', out: { sources: [1], levels: [1], plugins: [f('id name version')], knownCodes: [1] } },
  'logs.activity': { route: 'GET /logs/activity', effect: 'personal', kind: 'activity', from: personal.activity, de: 'Aktivitätsprotokoll: wer was getan hat', en: 'Activity log: who did what', query: { page: 'int', limit: 'int', severity: ['info', 'success', 'warning', 'error'], event: 'word', from: 'time', to: 'time' }, find: 'entries',
    out: { entries: [f('event_type source ip_address severity created_at message')], total: 1, page: 1, limit: 1, totalPages: 1 } },
  'logs.recent': { route: 'GET /logs/recent', effect: 'personal', de: 'Letzte Aktivitäten', en: 'Recent activity', query: { limit: 'int', category: ['login', 'peer', 'route', 'security'] }, out: { entries: [f('event_type source ip_address severity created_at category message')] } },
  'logs.requests': { route: 'GET /logs/access', effect: 'personal', kind: 'requests', from: personal.requests, de: 'Zugriffe auf Webadressen, ohne Abfrageteil', en: 'Requests to web addresses, without the query', query: { page: 'int', limit: 'int', domain: 'word', status: ['200', '300', '400', '500'], method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'], from: 'time', to: 'time' },
    out: { entries: [{ ...f('timestamp time ts status method host domain remote_ip client_ip ip duration size'), uri: 'log', path: 'log', url: 'log' }], total: 1, page: 1, limit: 1, totalPages: 1 } },
  'logs.server': { route: 'GET /logs/server', effect: 'read', de: 'Server-Protokoll mit Einzelheiten', en: 'Server log with details', fixed: { people: '0' }, query: { limit: 'int', before: 'cursor' }, find: 'entries', out: { enabled: 1, entries: [{ ...f('ts time level levelName'), msg: 'trace', fields: FIELDS }], next: 1, more: 1 } },
  // those of the server and the plugins; the title of the others may name a person
  'logs.errors': { route: 'GET /logs/problems', effect: 'read', de: 'Wiederkehrende Fehler', en: 'Recurring errors', fixed: { people: '0' }, query: { status: ['open', 'watch', 'resolved', 'muted'], sort: ['last', 'count', 'severity'] }, find: 'problems',
    rows: { problems: (p) => Array.isArray(p.samples) && p.samples.length > 0 && p.samples.every((x) => SOURCE.includes(x.source)) 
      && !['activity', 'access', 'sessions'].some((x) => Object.hasOwn(p.sources || {}, x)) && { ...p, title: p.samples.some((x) => x.source === 'plugins') ? undefined : p.title, samples: p.samples.map(own) } }, out: { problems: [PROBLEM] } },
  'logs.saved_views': { route: 'GET /logs/saved', effect: 'read', de: 'Gespeicherte Protokollansichten', en: 'Saved log views', out: { saved: [f('id kind name createdAt')] } },

  'notices.devices': { route: 'GET /notify/devices', effect: 'personal', kind: 'notices', from: personal.noticeDevices, de: 'Geräte, die Mitteilungen bekommen', en: 'Devices that get notifications', out: { devices: [f('token_id name platform app_version state via connected_since last_seen queued')] } },
  'notices.history': { route: 'GET /notify/history', effect: 'personal', kind: 'notices', from: personal.notices, de: 'Mitteilungsverlauf', en: 'History of notifications', query: { limit: 'int', before: 'int', days: 'int' }, out: { items: [NOTE], next_before: 1 } },
  'notices.get': { route: 'GET /notify/history/:id', effect: 'personal', kind: 'notices', from: personal.notice, de: 'Eine Mitteilung', en: 'One notification', out: { notification: NOTE, deliveries: [f('device_name state via queued_at delivered_at read_at')] } },
  'notices.overview': { route: 'GET /notify/overview', effect: 'read', de: 'Mitteilungszentrale: Überblick', en: 'Notification centre: overview', out: { kpis: f('devices_total'), hub: f('enabled retention_h max_queue allow_direct') } },
  'notices.rules': { route: 'GET /notify/rules', effect: 'read', de: 'Mitteilungszentrale: Regeln', en: 'Notification centre: rules', out: { rules: [f('event_id group label priority ch_app ch_email ch_webhook delay_s bundle_s recovery enabled plugin_id', { recipients: f('admins owner subscribers', { users: [1], groups: [1], person_groups: [1] }) })] } },
  'notices.settings': { route: 'GET /notify/settings', effect: 'read', de: 'Mitteilungszentrale: Einstellungen', en: 'Notification centre: settings', out: f('enabled retention_h history_days max_queue allow_direct email_fallback_s') },

  'system.load': { route: 'GET /system/resources', effect: 'read', de: 'Auslastung des Servers', en: 'Load of the server', out: { cpu: f('percent cores model'), memory: f('total free used percent'), uptime: f('seconds formatted bootTime'), disk: f('total used available percent') } },
  'system.auto_update': { route: 'GET /system/auto-update', effect: 'read', de: 'Automatisches Update des Servers', en: 'Automatic update of the server', out: f('status mode mode_mismatch age_s last_action running_version window_open checked_at bad_version', { window: f('enabled start end tz') }) },
  'system.dns_protection': { route: 'GET /system/dns/protection', effect: 'read', de: 'DNS-Schutz der VPN-Geräte', en: 'DNS protection of the VPN devices', out: { notice: f('state plugin kind until openEnd by since') } },
  'system.dns': { route: 'GET /system/dns/status', effect: 'read', de: 'DNS des Servers: Zustand', en: 'DNS of the server: state', out: { enabled: 1, domain: 1, domains: [1], primary: 1, peers: f('total with_hostname'), chain: f('provider state since checkedAt') } },
  'system.whats_new': { route: 'GET /system/whats-new', effect: 'read', de: 'Was ist neu', en: 'What is new', out: { current: 1, sections: [f('version date', { groups: [{ title: 1, items: [[f('t v')]] }] })] } },
  'system.license': { route: 'GET /license', effect: 'read', de: 'Lizenz und Funktionsumfang', en: 'Licence and features', out: { plan: 1, features: map(), valid: 1, unlicensed: 1, expires_at: 1, updates_until: 1, activations: 1, max_activations: 1, nextCheckAt: 1, fallback_reason: 1 } },
};
