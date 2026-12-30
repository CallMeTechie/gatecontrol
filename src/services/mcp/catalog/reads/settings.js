'use strict';

// Settings, backups, mail, webhooks. See ../index.js for the form of a row. Whatever is set but secret (password, key,
// passphrase) is told as „set“, never itself.

const { f, map } = require('../fields');

const POLICY = f('kill_switch auto_connect autostart lock_settings lock_server', { split_tunnel_modes: [1] });
const TV = f('id name role pinned peer tv lastUsedAt', { owner: f('id name') });
const COUNTS = f('routes peers users settings');

module.exports = {
  'settings.overview': { route: 'GET /settings/overview', effect: 'read', de: 'Einstellungen im Überblick', en: 'Settings at a glance', out: { data: { version: 1, tiles: { domains: f('total verified pending failed'), backup: f('last offsite failing', { auto: f('enabled schedule') }), license: f('plan unlicensed expiresAt') }, updates: f('lastAction mode'),
    attention: [f('id kind tone section')] } } },
  'settings.app': { route: 'GET /settings/app', effect: 'read', de: 'Allgemeine Einstellungen', en: 'General settings', out: { config: f('appName defaultLanguage defaultTheme wgHost wgPort wgSubnet', { availableLanguages: [1] }) } },
  'settings.certificate_contact': { route: 'GET /settings/acme-email', effect: 'read', de: 'Kontaktadresse für Zertifikate', en: 'Contact address for certificates', out: { data: f('email') } },
  'settings.alerts': { route: 'GET /settings/alerts', effect: 'read', de: 'Warnungen per E-Mail', en: 'Alerts by e-mail', out: { data: f('email backup_reminder_days resource_cpu_threshold resource_ram_threshold resource_disk_threshold', { events: [1], smtp: f('configured host') }) } },
  'settings.app_layout': { route: 'GET /settings/client-layout', effect: 'read', de: 'Anordnung in den Apps', en: 'Layout in the apps', out: { data: f('scope', { scopes: [1] }) } },
  'settings.app_policy': { route: 'GET /settings/client-policy', effect: 'read', de: 'Richtlinien für die Apps', en: 'Policies for the apps', out: { data: { global: POLICY, defaults: POLICY, groups: [f('id name', { policy: map() })], split_tunnel_preset: f('mode locked') } } },
  'settings.app_updates': { route: 'GET /settings/client-updates', effect: 'read', de: 'Updates der Apps', en: 'Updates of the apps', out: { data: { default_channel: 1, min_versions: map(), channels: [1], overview: { products: [f('product min_version total below_min', { versions: [f('version count last_seen below_min')] })], unreported: 1 } } } },
  'settings.retention': { route: 'GET /settings/data', effect: 'read', de: 'Aufbewahrung von Daten', en: 'Retention of data', out: { data: f('retention_traffic_days retention_activity_days retention_waf_days peer_online_timeout') } },
  'settings.dns': { route: 'GET /settings/dns', effect: 'read', de: 'DNS der VPN-Geräte', en: 'DNS of the VPN devices', out: { data: f('dns is_custom default_dns') } },
  'settings.domains': { route: 'GET /settings/domains', effect: 'read', de: 'Domains', en: 'Domains', out: { data: { domains: [f('id domain status resolved_ip last_error verified_at last_checked_at created_at gateway_kind gateway_peer_id gateway_pool_id default_external_enabled hsts_default tls_min_version waf_default')], serverIp: 1, serverIpv6: 1, serverIpWarning: 1 } } },
  'settings.gateway_failover': { route: 'GET /settings/gateway-failover', effect: 'read', de: 'Ausfallschutz der Gateways', en: 'Failover of the gateways', out: { data: f('gateway_down_threshold_s') } },
  'settings.household': { route: 'GET /settings/household', effect: 'read', de: 'Fernseher als Haushaltsgeräte', en: 'TVs as household devices', out: { data: { enabled: 1, devices: [TV], personal: [TV] } } },
  'settings.ip_block': { route: 'GET /settings/ip-block', effect: 'read', de: 'IP-Sperre', en: 'IP block', out: { config: f('enabled threshold window_min unknown_user_weight notify', { sources: map(), lists: map(), durations_min: [1] }), exceptions: [f('ip label kind')],
    bans: [f('ip manual level reason hits targetCount note country createdAt expiresAt')], stats: f('blocked blockedDay blockedManual failures24h failureIps24h blockedHits24h exceptions'), engine: 1, licensed: 1 } },
  'settings.countries': { route: 'GET /settings/ip2location', effect: 'read', de: 'Länder von Adressen', en: 'Countries of addresses', out: { data: f('has_api_key') } },
  'settings.lockout': { route: 'GET /settings/lockout', effect: 'read', de: 'Gesperrte Anmeldungen', en: 'Locked sign-ins', out: { locked: [f('identifier type attempts lastIp remainingSeconds')] } },
  'settings.machine_binding': { route: 'GET /settings/machine-binding', effect: 'read', de: 'Bindung an Rechner', en: 'Binding to machines', out: { data: f('mode') } },
  'settings.metrics': { route: 'GET /settings/metrics', effect: 'read', de: 'Messwerte für Prometheus', en: 'Metrics for Prometheus', out: { data: f('enabled') } },
  'settings.monitoring': { route: 'GET /settings/monitoring', effect: 'read', de: 'Überwachung der Webadressen', en: 'Monitoring of web addresses', out: { data: f('interval emailAlerts') } },
  'settings.portal': { route: 'GET /settings/portal', effect: 'read', de: 'Portal: Einstellungen', en: 'Portal: settings', out: { data: f('enabled autoappear base_domain prefix effectiveHost isPublic internalHost vpnHost', { widgets: map() }) } },
  'settings.route_block': { route: 'GET /settings/route-block-default', effect: 'read', de: 'Vorgabe für gesperrte Webadressen', en: 'Default for blocked web addresses', out: { data: { action: 1, redirect_url: 'url' } } },
  'settings.route_guard': { route: 'GET /settings/route-guard', effect: 'read', de: 'Routenschutz', en: 'Route guard', out: { routes: [f('id host label type enabled access auth geo rateLimit waf risk', { target: f('host port via'), reasons: [1] })], stats: f('total vpn login open waf http high check'), defaults: f('access waf countries rate_limit') } },
  'settings.scan': { route: 'GET /settings/scan', effect: 'read', de: 'Virenscan', en: 'Virus scan', out: { config: f('engine unreachable action unscannable notify max_mb archive_depth rescan', { sources: map() }), licensed: 1, scanner: f('engine reachable licensed error version daily dailyAt updateAvailable signaturesOld'),
    stats: f('checked30d external30d found30d quarantined deleted30d unscannable30d pending') } },
  'settings.scan_history': { route: 'GET /settings/scan/history', effect: 'personal', de: 'Virenscan: Verlauf mit Dateinamen', en: 'Virus scan: history with file names', out: { history: [f('id plugin source name mime bytes finding engine state createdAt expiresAt resolvedAt')] } },
  'settings.security': { route: 'GET /settings/security', effect: 'read', de: 'Sicherheitseinstellungen', en: 'Security settings', out: { data: { lockout: f('enabled max_attempts duration'), password: f('complexity_enabled min_length require_uppercase require_number require_special'), require_2fa: 1 } } },
  'settings.split_tunnel': { route: 'GET /settings/split-tunnel', effect: 'read', de: 'Aufteilung des VPN-Verkehrs', en: 'Split of the VPN traffic', out: { mode: 1, networks: [f('cidr label')], locked: 1 } },
  'settings.tls': { route: 'GET /settings/tls', effect: 'read', de: 'TLS-Einstellungen', en: 'TLS settings', out: f('max_attempts') },
  'settings.vpn_certificate': { route: 'GET /settings/vpn-cert', effect: 'read', de: 'Zertifikat für die VPN-Namen', en: 'Certificate for the VPN names', out: { data: f('licensed zone wildcard provider state enabled saved_at', { certificate: f('state not_after days_left issuer attempts max_attempts last_attempt_at next_retry_at paused_reason last_error_code last_error'), links: f('enabled new_host old_host public_portal') }) } },
  'settings.vpn_names': { route: 'GET /settings/vpn-names', effect: 'read', de: 'Namen im VPN', en: 'Names in the VPN', out: { data: f('base_domain sub custom primary legacy licensed enabled', { zones: [1] }) } },
  'settings.vpn_names_state': { route: 'GET /settings/vpn-names/status', effect: 'read', de: 'Namen im VPN: Zustand', en: 'Names in the VPN: state', out: { data: f('service written stale', { entries: f('total devices routes portal'), zones: [1] }) } },
  'settings.waf': { route: 'GET /settings/waf', effect: 'read', de: 'Web-Firewall: Einstellungen', en: 'Web firewall: settings', out: { trusted_ips: [1], trusted_bypass: 1, autoban: f('enabled threshold window_min duration_h') } },
  'settings.mail': { route: 'GET /smtp/settings', effect: 'read', de: 'Mailserver, ohne Passwort', en: 'Mail server, without the password', out: { data: f('host port from secure hasPassword') } },
  'settings.webhooks': { route: 'GET /webhooks', effect: 'read', de: 'Webhooks, Adressen gekürzt', en: 'Webhooks, addresses shortened', out: { webhooks: [{ ...f('id events description enabled created_at updated_at'), url: 'origin' }] } },
  'backups.automatic': { route: 'GET /settings/autobackup', effect: 'read', de: 'Automatische Sicherung: Einstellungen', en: 'Automatic backup: settings', out: { data: f('enabled schedule retention lastRun') } },
  'backups.list': { route: 'GET /settings/autobackup/list', effect: 'read', de: 'Vorhandene Sicherungen', en: 'Backups there are', out: { files: [f('filename size created', { incomplete: [f('id name')] })] } },
  'backups.before_updates': { route: 'GET /settings/backup/pre-migration', effect: 'read', de: 'Sicherungen vor Updates', en: 'Backups before updates', out: { files: [f('name size from_version to_version created_at')] } },
  'backups.offsite': { route: 'GET /settings/backup/offsite', effect: 'read', de: 'Sicherung außer Haus', en: 'Off-site backup', out: f('passphrase_set include_key') },
  'backups.ssh_key': { route: 'GET /settings/backup/ssh-key', effect: 'read', de: 'SSH-Schlüssel der Sicherung (öffentlicher Teil)', en: 'SSH key of the backup (public part)', out: f('public_key') },
  'backups.targets': { route: 'GET /settings/backup/targets', effect: 'read', de: 'Sicherungsziele', en: 'Backup targets', out: { targets: [f('id name type enabled keep config_error last_run_at last_status last_error last_verify_at last_verify_status created_at', {
    config: { ...f('host port share path bucket prefix region encrypt has_password has_secret_access_key'), url: 'url', endpoint: 'url' }, last_verify: f('file size created_at gc_version', { counts: COUNTS, warnings: [1] }) })] } },
  'backups.target_files': { route: 'GET /settings/backup/targets/:id/files', effect: 'read', de: 'Dateien auf einem Sicherungsziel', en: 'Files on a backup target', out: { files: [f('name size modified')] } },
  'backups.target_ways': { route: 'GET /settings/backup/targets/l4-candidates', effect: 'read', de: 'Wege zu einem Sicherungsziel', en: 'Ways to a backup target', out: { routes: [f('route_id label listen_port target internal enabled suggested_type connect_host connect_port')] } },
  'backups.storage_sources': { route: 'GET /settings/backup/targets/storage-sources', effect: 'read', de: 'Speicherziele für Sicherungen', en: 'Storage targets for backups', out: { sources: [f('id kind label display has_password')] } },
};
