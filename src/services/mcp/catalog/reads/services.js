'use strict';

// Web addresses, domains, certificates, the web firewall, plugins, AI. See ../index.js for the form of a row.

const { f, map } = require('../fields');
const personal = require('../../personal');

const RULES = { rules: [f('id target_type target_id mode schedule valid_from valid_until label enabled created_at updated_at')], state: 1 };
// left out on purpose: basic_auth_user, custom_headers (carry keys), mirror_targets and backends (raw JSON), PEMs
const ROUTE = f('id domain target_ip target_port description peer_id https_enabled basic_auth_enabled enabled backend_https route_type l4_protocol l4_listen_port l4_tls_mode created_at updated_at ip_filter_enabled ip_filter_mode '
  + 'monitoring_enabled monitoring_status monitoring_last_check monitoring_last_change monitoring_response_time acl_enabled compress_enabled rate_limit_enabled rate_limit_requests rate_limit_window retry_enabled sticky_enabled circuit_breaker_enabled '
  + 'circuit_breaker_status mirror_enabled debug_enabled bot_blocker_enabled bot_blocker_mode target_kind target_peer_id target_lan_host target_lan_port wol_enabled target_pool_id bundle_id external_enabled external_block_action hsts_enabled '
  + 'backend_tls_verify max_body_mb mtls_enabled mtls_mode waf_enabled waf_mode waf_paranoia on_demand label license_disabled managed_by peer_name peer_enabled peer_ip target_peer_name target_peer_ip target_peer_enabled route_auth_type '
  + 'route_auth_2fa route_auth_enabled bundle_name bundle_domain health', { tls: f('state last_error_code not_after days_left') });
const TARGET = f('kind peer_id pool_id name ip online udp');
const HOST = f('id domain_id subdomain fqdn alias_mode name description template managed_by lan_host gateway_override entry_count enabled_count health tls_problem', { aliases: [1], alias_fqdns: [1], target: TARGET, entries: [ROUTE] });
const PLUGIN = f('id name version publisher description verified signature enabled status reason requires compatible settingsCount installedAt updatedAt errors7d events24h storageBytes', {
  process: f('state crashes startedAt'), license: f('kind required state licensed expiresAt'), notices: [f('id since title text state')], pages: [f('id title')] });
const LATEST = f('version gatecontrol compatible prerelease licenseRequired size publishedAt notes');
const CATALOG = f('id name description publisher category summary audience state installedVersion', { keywords: [1], latest: LATEST });
const ASSIGNED = [f('id label multiple', { protocols: [1], assigned: [f('kind routeId display host port scheme missing')] })];
const PROVIDER = f('id name local enabled configured keySet keyState modelText checkedAt checkError use', { capabilities: [1], models: [f('id name')], gateway: f('id name online supported state') });

module.exports = {
  'routes.list': { route: 'GET /routes', effect: 'read', de: 'Webadressen (Routen)', en: 'Web addresses (routes)', query: { limit: 'int', offset: 'int' }, out: { routes: [ROUTE], limit: 1, offset: 1 } },
  'routes.get': { route: 'GET /routes/:id', effect: 'read', de: 'Eine Webadresse', en: 'One web address', out: { route: { ...ROUTE, group_ids: [1], acl_peers: [f('id name')] } } },
  'routes.access_rules': { route: 'GET /routes/:id/access-rules', effect: 'read', de: 'Zugriffszeiten und Regeln einer Webadresse', en: 'Access times and rules of a web address', out: RULES },
  'routes.sign_in': { route: 'GET /routes/:id/auth', effect: 'read', de: 'Anmeldung vor einer Webadresse', en: 'Sign-in in front of a web address', out: { data: f('id route_id auth_type two_factor_enabled two_factor_method session_max_age created_at updated_at app_login has_password has_totp') } },
  'routes.guest_links': { route: 'GET /routes/:id/share-links', effect: 'read', de: 'Freigabe-Links einer Webadresse, ohne Link', en: 'Share links of a web address, without the link', out: { links: [f('id label one_time expires_at created_at')] } },
  'routes.targets': { route: 'GET /routes/peers', effect: 'read', de: 'Geräte als Ziel einer Webadresse', en: 'Devices as target of a web address', out: { peers: [f('id name ip enabled isOnline peer_type')] } },
  'routes.zones': { route: 'GET /zones', effect: 'read', de: 'Domains mit ihren Webadressen', en: 'Domains with their web addresses', out: {
    zones: [f('domain_id domain verification default_external_enabled hsts_default tls_min_version health', { gateway: TARGET, counts: f('hosts entries http l4 disabled'), hosts: [HOST] })], unassigned: [HOST], gateways: [f('id name ip online')], pools: [f('id name')] } },
  'routes.templates': { route: 'GET /host-templates', effect: 'read', de: 'Vorlagen für Webadressen', en: 'Templates for web addresses', out: { templates: [f('id name', { entries: [f('type target_port backend_https listen_port tls_mode')] })] } },
  'routes.certificates': { route: 'GET /tls/status', effect: 'read', de: 'Zertifikate: Zustand', en: 'Certificates: state', out: { hosts: [f('host route_id host_id domain_id kind state attempts max_attempts last_error last_error_code last_attempt_at next_retry_at paused_at paused_reason not_after days_left issuer alias_of wildcard', {
    preflight: f('code detail checked_at caa_status') })], summary: f('total issued expiring failed paused pending') } },
  'webserver.status': { route: 'GET /caddy/status', effect: 'read', de: 'Webserver: Zustand', en: 'Web server: state', out: f('running httpRoutes l4Routes') },
  'waf.status': { route: 'GET /waf/status', effect: 'read', de: 'Web-Firewall: Zustand', en: 'Web firewall: state', out: { licensed: 1, engine_available: 1,
    routes: [f('route_id host enabled mode paranoia', { exclusions: { rule_ids: [1], paths: ['log'] } })] } },
  'waf.events': { route: 'GET /waf/events', effect: 'personal', kind: 'requests', from: personal.firewall, de: 'Web-Firewall: Ereignisse', en: 'Web firewall: events', query: { limit: 'int', route_id: 'int', rule_id: 'int', action: ['blocked', 'detected'], host: 'word', from: 'time', to: 'time', cursor: 'cursor' },
    out: { events: [f('id ts host route_id method rule_id severity action trusted rule_excluded', { uri: 'log', message: 'trace' })], next_cursor: 1 } },
  'waf.bans': { route: 'GET /waf/bans', effect: 'personal', de: 'Web-Firewall: Sperren', en: 'Web firewall: bans', out: { bans: [f('ip reason_code hits first_seen banned_at expires_at manual', { reason: 1 })] } },
  'waf.suggestions': { route: 'GET /waf/assistant', effect: 'personal', de: 'Web-Firewall: Vorschläge', en: 'Web firewall: suggestions', query: { route_id: 'int' }, out: { routes: [f('route_id host mode paranoia detect_since observed_hours events_total events_external readiness', {
    top_rules: [f('rule_id hits ips verdict reason_code', { message: 'trace', paths: ['log'] })], suggestion: { exclude_rules: [1], exclude_paths: ['log'] } })] } },

  'plugins.list': { route: 'GET /plugins', effect: 'read', de: 'Installierte Plugins', en: 'Installed plugins', out: { allowUnsigned: 1, autoUpdate: 1, catalogCheck: 1, serverVersion: 1, plugins: [PLUGIN] } },
  'plugins.get': { route: 'GET /plugins/:id', effect: 'read', de: 'Ein Plugin', en: 'One plugin', out: { plugin: PLUGIN } },
  'plugins.logs': { route: 'GET /plugins/:id/logs', effect: 'personal', kind: 'plugins', from: personal.pluginLogs, de: 'Protokoll eines Plugins', en: 'Log of a plugin', out: { logs: [{ level: 1, message: 'trace', created_at: 1, text_of_plugin: 1 }] } },
  'plugins.settings': { route: 'GET /plugins/:id/settings', effect: 'read', de: 'Einstellungen eines Plugins, Geheimes verborgen', en: 'Settings of a plugin, secrets hidden', out: { defs: [f('key type label help min max group')], groups: [f('id label')], values: map('flat'), status: [f('group tone text')] } },
  'plugins.legacy': { route: 'GET /plugins/:id/legacy', effect: 'read', de: 'Übernahme alter Daten in ein Plugin', en: 'Taking old data into a plugin', out: { legacy: f('dataset eligible reason available running dismissed', { counts: map() }) } },
  'plugins.storage_areas': { route: 'GET /plugins/:id/media/areas', effect: 'read', de: 'Dateibereiche eines Plugins', en: 'File areas of a plugin', out: { areas: [f('area label form bytes count quota state error encrypted free', { target: f('id kind label') })] } },
  'plugins.storage': { route: 'GET /plugins/:id/media/settings', effect: 'read', de: 'Speicher eines Plugins', en: 'Storage of a plugin', out: { media: f('maxBytes quotaDefault quota areas', { usage: f('bytes count') }) } },
  'plugins.notices': { route: 'GET /plugins/:id/notices', effect: 'read', de: 'Hinweise eines Plugins', en: 'Notices of a plugin', out: { notices: [f('id since title text state')] } },
  'plugins.page_targets': { route: 'GET /plugins/:id/page-targets', effect: 'read', de: 'Wohin die Seite eines Plugins darf', en: 'Where the page of a plugin may go', out: { targets: ASSIGNED } },
  'plugins.targets': { route: 'GET /plugins/:id/targets', effect: 'read', de: 'Ziele, die ein Plugin erreichen darf', en: 'Targets a plugin may reach', out: { declared: ASSIGNED, discovery: f('granted') } },
  'plugins.public_links': { route: 'GET /plugins/:id/public-links', effect: 'read', de: 'Öffentliche Links eines Plugins: Einstellung', en: 'Public links of a plugin: setting', out: { publicLinks: f('allowed unlimited active') } },
  'plugins.contributions': { route: 'GET /plugins/contributions', effect: 'read', de: 'Schnellaktionen der Plugins', en: 'Quick actions of the plugins', out: { counts: map(f('actions widgets')) } },
  'plugins.history': { route: 'GET /plugins/history', effect: 'read', de: 'Installierte und entfernte Plugins', en: 'Plugins installed and removed', out: { history: [f('at action id name from to source mode')] } },
  'plugins.catalog': { route: 'GET /plugin-catalog', effect: 'read', de: 'Plugin-Katalog', en: 'Plugin catalogue', out: { enabled: 1, available: 1, fetchedAt: 1, plugins: [CATALOG], code: 1 } },
  'plugins.catalog_entry': { route: 'GET /plugin-catalog/:id', effect: 'read', de: 'Ein Plugin im Katalog', en: 'One plugin of the catalogue', out: { plugin: { ...CATALOG, versions: [LATEST] } } },
  'plugins.updates': { route: 'GET /plugin-catalog/updates', effect: 'read', de: 'Plugin-Updates', en: 'Plugin updates', out: { enabled: 1, autoUpdate: 1, available: 1, fetchedAt: 1, updates: [f('id name from to kind size verified needsApproval', { notes: [f('version publishedAt notes')] })] } },
  'edge.gateways': { route: 'GET /edge/gateways', effect: 'read', de: 'Plugin-Teile auf den Gateways', en: 'Plugin parts on the gateways', out: { gateways: [f('id name edgeEnabled mqttEnabled mqttTls allowUnsignedEdge', { connection: f('online lastSeen reason'), plugins: f('assigned enabled attention'), mqtt: { accounts: 1, status: f('running clients') } })] } },
  'edge.gateway': { route: 'GET /edge/gateways/:id', effect: 'read', de: 'Plugin-Teile eines Gateways', en: 'Plugin parts of a gateway', out: { gateway: f('id name', { settings: f('edgeEnabled mqttEnabled mqttTls allowUnsignedEdge'), connection: f('online connectedAt lastSeen reason'),
    plugins: [f('id name version verified enabled', { assignment: f('enabled state reason', { status: f('state version rssMb restarts at') }) })], mqtt: { status: f('running clients') } }) } },
  'edge.logs': { route: 'GET /edge/gateways/:id/logs', effect: 'personal', kind: 'plugins', from: personal.edgeLogs, de: 'Protokoll der Plugin-Teile eines Gateways', en: 'Log of the plugin parts of a gateway', query: { limit: 'int', before: 'int', plugin: 'word', kind: 'word' }, out: { entries: [{ ...f('id pluginId kind level at text_of_plugin'), message: 'trace' }] } },
  'edge.mqtt_accounts': { route: 'GET /edge/gateways/:id/mqtt/accounts', effect: 'read', de: 'MQTT-Konten eines Gateways, ohne Passwort', en: 'MQTT accounts of a gateway, without the password', out: { accounts: [f('id gatewayId username label pluginId locked createdAt', { acl: [f('access topic')] })] } },
  'edge.plugin': { route: 'GET /edge/plugins/:pluginId', effect: 'read', de: 'Gateway-Teil eines Plugins', en: 'Gateway part of a plugin', out: { plugin: f('id name version verified enabled', { gateways: [f('id name edgeEnabled online reason', { assignment: f('enabled state reason') })] }) } },

  'ai.overview': { route: 'GET /ai', effect: 'read', de: 'KI-Dienst: Anbieter und Grenzen', en: 'AI service: providers and limits', out: { enabled: 1, providers: [PROVIDER], defaults: f('provider fallback'), mediaAllowed: 1, perHour: 1, budget: f('cents') } },
  'ai.local': { route: 'GET /ai/local', effect: 'read', de: 'Lokale KI: Einstellungen', en: 'Local AI: settings', out: { provider: PROVIDER, use: 1, gateways: [f('id name online supported version memMb cores arch state hint chosen')], current: f('peerId source gpu model keySet') } },
  'ai.local_status': { route: 'GET /ai/local/status', effect: 'read', de: 'Lokale KI: Zustand', en: 'Local AI: state', query: { peer: 'int' }, out: { status: f('enabled source service state version error', { models: [f('name size')], loaded: [f('name size vram')] }), online: 1 } },
  'ai.plugins': { route: 'GET /ai/plugins', effect: 'read', de: 'KI-Dienst: Plugins', en: 'AI service: plugins', out: { plugins: [f('id name purpose allowed provider enabled', { capabilities: [1] })] } },
  'ai.requests': { route: 'GET /ai/requests', effect: 'personal', kind: 'ai', from: personal.aiRequests, de: 'KI-Dienst: letzte Anfragen', en: 'AI service: recent requests', query: { limit: 'int', plugin: 'word' }, out: { requests: [f('id at plugin task provider model kind inputTokens outputTokens costCents durationMs outcome')] } },
  'ai.usage': { route: 'GET /ai/usage', effect: 'personal', kind: 'ai', from: personal.aiUsage, de: 'KI-Dienst: Verbrauch', en: 'AI service: usage', query: { month: 'word' }, out: { usage: f('month requests costCents estimated budgetCents', { byPlugin: [f('plugin requests costCents inputTokens outputTokens')], byProvider: [f('provider requests costCents')], byDay: [f('day requests costCents')] }) } },
};
