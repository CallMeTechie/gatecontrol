'use strict';

// Devices in the VPN, gateways, the home networks behind them. See ../index.js for the form of a row.

const { f, map, PERIOD } = require('../fields');
const personal = require('../../personal');

const RULES = { rules: [f('id target_type target_id mode schedule valid_from valid_until label enabled created_at updated_at')], state: 1 };
// whether it is connected, not since when: the last contact of a phone is when its person was there (gateways.* tell times)
const PEER = f('id name description allowed_ips dns persistent_keepalive enabled created_at tags expires_at group_id hostname hostname_source peer_type '
  + 'update_channel client_version client_product client_platform license_disabled keys_rotated_at isOnline key_kind update_channel_effective client_min_version client_below_min client_latest_version client_update_available has_preshared_key');
const POLICY = f('kill_switch auto_connect autostart lock_settings lock_server', { split_tunnel_modes: [1] });
const LAN_ROUTE = f('id domain route_type target_lan_host target_lan_port l4_listen_port l4_protocol wol_enabled enabled on_demand');
const POOL = f('id name mode lb_policy failback_cooldown_s outage_message enabled created_at updated_at license_disabled', { members: [f('peer_id priority peer_name name')] });
const GW = f('id name');
const CHECK = f('status reason', { hints: [1] });

/** Devices at home by kind and address; what somebody called them only while the person allows „home“ (../../read.js). */
const AT_HOME = Object.freeze(['sensors', 'zigbeeDevices', 'nodes', 'results']);

module.exports = {
  'peers.list': { route: 'GET /peers', effect: 'read', de: 'Geräte im VPN', en: 'Devices in the VPN', query: { limit: 'int', offset: 'int', type: ['client', 'gateway'] },
    out: { peers: [PEER], limit: 1, offset: 1, counts: f('clients gateways total') } },
  'peers.get': { route: 'GET /peers/:id', effect: 'read', de: 'Ein Gerät im VPN', en: 'One device in the VPN', out: { peer: PEER } },
  'peers.access_rules': { route: 'GET /peers/:id/access-rules', effect: 'read', de: 'Zugriffszeiten und Regeln eines Geräts', en: 'Access times and rules of a device', out: RULES },
  'peers.client_policy': { route: 'GET /peers/:id/client-policy', effect: 'read', de: 'App-Richtlinie eines Geräts', en: 'App policy of a device', out: { data: { override: POLICY, inherited: POLICY, effective: POLICY, version: 1 } } },
  'peers.delete_impact': { route: 'GET /peers/:id/delete-impact', effect: 'read', de: 'Was beim Entfernen eines Geräts wegfällt', en: 'What goes when a device is removed',
    out: { peer: f('id name ip peer_type enabled'), httpRoutes: [f('id domain route_type target_lan_host target_lan_port')], rdpRoutes: [f('id name')] } },
  'peers.gateway_info': { route: 'GET /peers/:id/gateway-info', effect: 'read', de: 'Gateway-Angaben eines Geräts', en: 'Gateway facts of a device', out: { gateway: f('peer_id status state reachable offline_since expected_back_by health_status last_seen_at') } },
  'peers.keys': { route: 'GET /peers/:id/keys', effect: 'read', de: 'Alter der Schlüssel eines Geräts', en: 'Age of the keys of a device', out: { keys: f('peer_id name kind enabled has_preshared_key keys_created_at keys_rotated_at online') } },
  'peers.traffic': { route: 'GET /peers/:id/traffic', effect: 'personal', kind: 'traffic', from: personal.deviceTraffic, de: 'Datenverkehr eines Geräts', en: 'Traffic of a device', query: { period: PERIOD }, out: { peer: f('id name'), unit: 1, data: [f('time upload download')] } },
  'peers.support_bundles': { route: 'GET /peers/:id/support-bundles', effect: 'personal', de: 'Diagnosepakete eines Geräts: Liste', en: 'Support bundles of a device: list', out: { bundles: [f('id peer_id created_at size_bytes client_version client_platform os reason is_new description')], requestedAt: 1 } },
  'peers.all_support_bundles': { route: 'GET /support-bundles', effect: 'personal', de: 'Alle Diagnosepakete: Liste', en: 'All support bundles: list', query: { limit: 'int', offset: 'int' },
    out: { bundles: [f('id peer_id peer_name created_at size_bytes client_version client_platform os reason is_new description')], total: 1, unviewed: 1 } },
  'peers.groups': { route: 'GET /peer-groups', effect: 'read', de: 'Gerätegruppen', en: 'Groups of devices', out: { groups: [f('id name color description peer_count created_at')] } },
  'peers.tags': { route: 'GET /tags', effect: 'read', de: 'Schlagwörter', en: 'Tags', out: { tags: [f('id name peer_count registered')] } },
  'network.wireguard': { route: 'GET /wg/status', effect: 'read', de: 'WireGuard: Zustand', en: 'WireGuard: state', out: { running: 1, interface: f('listenPort'), peers: [f('allowedIps isOnline hasPresharedKey')] } },
  'network.egress': { route: 'GET /egress-routes', effect: 'read', de: 'Ausgehende Weiterleitungen', en: 'Outgoing forwardings', out: { data: [f('id name enabled near_peer_id near_pool_id vip_ip lan_listen_port target_route_id allowed_source_ips created_at updated_at')] } },

  'gateways.list': { route: 'GET /gateways', effect: 'read', de: 'Gateways mit Zustand', en: 'Gateways with their state', out: {
    gateways: [f('peer_id name hostname ip kind managed_by transport local_address status state reachable alive offline_since restart_reason health_status last_seen_at latest_handshake update_state update_target_version platform created_at '
      + 'first_seen_at never_connected update_available has_preshared_key keys_created_at keys_rotated_at', {
      routes: [LAN_ROUTE], location: f('id name city country'), update_failure: f('target running reason phase exit_code rolled_back at'), uplink: f('state home'), wlan_guard: f('state armed watched'), features_on: [1],
      l4_listeners: { issues: [f('route_id listen_port reason code domain protocol')] },
      health: f('http_proxy_healthy api_healthy dns_resolve_ok wg_handshake_age_s overall_healthy uptime_s stale', { telemetry: f('gateway_version', { hardware: f('model mem_total platform') }), route_reachability: [f('route_id reachable latency_ms')] }),
    })], latest_version: 1, latest_checked_at: 1, latest_check_failed: 1 } },
  'gateways.features': { route: 'GET /gateways/:id/features', effect: 'read', de: 'Funktionen eines Gateways', en: 'Features of a gateway', out: { gateway: f('id name', {
    features: { netwatch: f('enabled portscan'), inetq: f('enabled speedtest'), presence: f('enabled'), ups: f('enabled host port name'), notify: f('outage ups'), print: f('enabled convert ocr office'), ai: f('enabled source gpu'),
      cameras: f('enabled storagePath', { subnets: [1] }), transcode: f('enabled software trashDays quality', { roots: [1] }), setupPage: f('status'), setupPageVpn: f('enabled'), wlanguard: f('enabled minDown'), uplink: f('enabled router address testIntervalMin limitMb'),
      dhcp: f('stage rangeStart rangeEnd leaseKnownH leaseNewH dns'), house: f('stage vip limitMb dayLimitMb'), ssh: f('enabled user'), radio: f('stack ble thread alexa') },
    hardware: f('model board cores memTotal storageFree'), memory: f('usedMb totalMb level'), dns: f('enabled profiles state'), cache: f('enabled maxBytes path'), timezone: f('tz utc'), home: [GW] }) } },
  'gateways.platform_check': { route: 'GET /gateways/:id/platform-check', effect: 'read', de: 'Was ein Gateway kann', en: 'What a gateway can do', out: { platform: f('capability capable supported minGateway', {
    gateway: f('version platform runtime'), checks: { failoverUplink: CHECK, routing: CHECK, vip: CHECK, dhcp: CHECK, address: CHECK, dhcpHa: CHECK }, dhcpServers: f('status reason count'), run: f('at durationMs running pending') }) } },
  'gateways.platform_overview': { route: 'GET /gateways/platform-check', effect: 'read', de: 'Was die Gateways können', en: 'What the gateways can do', out: { overview: { homes: [{ home: 1, gateways: [f('id name enabled online capable supported version platform checkedAt')] }], checks: [1], minGateway: 1 } } },
  'gateways.releases': { route: 'GET /gateways/releases', effect: 'read', de: 'Gateway-Versionen', en: 'Gateway versions', query: { limit: 'int', offset: 'int' }, out: { available: 1, stale: 1, fetched_at: 1, latest_version: 1, total: 1, has_more: 1, versions: [f('version published_at', { lines: [f('kind text')] })] } },
  'gateways.setup_info': { route: 'GET /gateways/setup-info', effect: 'read', de: 'Angaben für ein neues Gateway', en: 'Facts for a new gateway', out: { latest_version: 1, dns_domain: 1, rpi_image: f('name size') } },
  'gateways.setup_status': { route: 'GET /gateways/:id/setup-status', effect: 'read', de: 'Einrichtung eines Gateways: Stand', en: 'Set-up of a gateway: progress', out: { gateway: f('peer_id name platform enabled created_at first_seen_at last_seen_at connected tunnel_up status state gateway_version hostname lan_ip hardware_supported', {
    pairing: f('expires_at consumed_at'), hardware: f('model arch cpu_cores mem_total storage_free platform') }) } },
  'gateways.update_failure': { route: 'GET /gateways/:id/update-failure', effect: 'personal', kind: 'plugins', nobodys: true, de: 'Gescheitertes Update eines Gateways', en: 'Failed update of a gateway', out: { log: 1 } },
  'gateways.rekey': { route: 'GET /gateways/:id/rekey', effect: 'read', de: 'Schlüsselwechsel eines Gateways: Stand', en: 'Key renewal of a gateway: progress', out: { rekey: f('can_auto reason mode state requested_at expires_at done_at expired_at heartbeat_after_done has_preshared_key keys_created_at keys_rotated_at') } },
  'gateways.discovered': { route: 'GET /gateways/:id/discovered', effect: 'personal', de: 'Im Heimnetz gefundene Dienste', en: 'Services found in the home network', out: { licensed: 1, devices: [f('ip hostname', { ports: [f('port service name')], sources: [1] })], in_flight: 1, done: 1, timed_out: 1, updated_at: 1 } },
  'gateways.locations': { route: 'GET /gateway-locations', effect: 'read', de: 'Standorte der Gateways', en: 'Locations of the gateways', out: { locations: [f('id name city country gateway_count', { gateways: [f('peer_id name')] })] } },
  'gateways.ssh_state': { route: 'GET /gateways/:id/ssh', effect: 'read', de: 'Fernwartung per SSH: Stand eines Gateways', en: 'Maintenance over SSH: state of a gateway', out: { ssh: f('peerId name allowed mode platform enabled user online linePresent canOpen', {
    reported: f('state listen error at'), key: f('readable rotating', { fingerprint: 'key' }), hostKey: f('alg source pinnedAt', { fingerprint: 'key' }) }) } },
  'gateways.ssh_key': { route: 'GET /gateway-ssh', effect: 'read', de: 'SSH-Schlüssel für Gateways: Zustand', en: 'SSH key for gateways: state', out: { ssh: f('enabled remote share rotatedAt remindDays', { key: f('type createdAt readable ageDays remind', { fingerprint: 'key' }),
    gateways: [f('peerId name mode state online')], usage: { counts: f('gateways agents devices') } }) } },
  'pools.list': { route: 'GET /gateway-pools', effect: 'read', de: 'Gateway-Verbünde', en: 'Gateway pools', out: [POOL] },
  'pools.get': { route: 'GET /gateway-pools/:id', effect: 'read', de: 'Ein Gateway-Verbund', en: 'One gateway pool', out: POOL },
  'pools.members': { route: 'GET /gateway-pools/:id/members', effect: 'read', de: 'Mitglieder eines Gateway-Verbunds', en: 'Members of a gateway pool', out: [f('peer_id priority peer_name')] },
  'pools.migration_candidates': { route: 'GET /gateway-pools/migration-candidates', effect: 'read', de: 'Routen, die in einen Verbund können', en: 'Routes that could move into a pool',
    out: { routes: [f('id domain target_peer_id target_lan_host target_lan_port peer_name')], pools: [f('id name mode')] } },
  'pools.state': { route: 'GET /gateway-pools/state', effect: 'read', de: 'Gateway-Verbünde: Zustand', en: 'Gateway pools: state', out: { threshold_s: 1, routes_total: 1, routes_pooled: 1, licensed: f('failover load_balancing'),
    pools: [f('id name mode enabled status last_switch_at', { active_peer_ids: [1], members: [f('peer_id priority name state live_state reachable offline_since last_seen_at went_down_at failback_at')], routes: [LAN_ROUTE],
      history: [f('at kind from_peer_id from_name to_peer_id to_name duration_ms')] })] } },

  'home.cache': { route: 'GET /gateways/:id/cache', effect: 'read', de: 'Heim-Zwischenspeicher eines Gateways', en: 'Home cache of a gateway', out: { gateway: GW, settings: f('enabled maxBytes', { kinds: map() }), state: f('state running port reachable error'), usage: f('usedBytes maxBytes reportAt'),
    today: f('hits misses hitPct bytesServed bytesFetched'), month: f('bytesServed'), storage: [f('mount fs sizeBytes freeBytes removable')], freeBytes: 1 } },
  'home.cameras': { route: 'GET /gateways/:id/cameras', effect: 'read', de: 'Kameras eines Gateways: Zustand, ohne Bilder', en: 'Cameras of a gateway: state, without pictures', out: { cameras: f('enabled supported count service state storageState', { gateway: GW, storage: f('free total used'), plugin: f('installed enabled cameras') }) } },
  'home.dhcp': { route: 'GET /gateways/:id/dhcp', effect: 'read', de: 'Adressvergabe (DHCP) eines Gateways', en: 'Address assignment (DHCP) of a gateway', out: { dhcp: f('capability capable supported protected dnsFilter setupAt', {
    settings: f('stage rangeStart rangeEnd leaseKnownH leaseNewH dns', { excludes: [f('start end')], dnsServers: [1], net: f('subnet router self') }), net: f('subnet router self'),
    status: f('service mode applied state reason since startedAt'), pools: f('size'), leases: { at: 1 },
    ha: f('role primaryName configured homeSize', { members: [f('id name role online state active serving')], sync: f('state at') }) }) } },
  'home.dhcp_events': { route: 'GET /gateways/:id/dhcp/events', effect: 'read', de: 'Adressvergabe: Ereignisse', en: 'Address assignment: events', query: { limit: 'int', before: 'int' }, out: { events: [f('id kind at', { data: f('phase count role state prev') })], more: 1 } },
  'home.dhcp_suggest': { route: 'GET /gateways/:id/dhcp/suggest', effect: 'read', de: 'Adressvergabe: Vorschlag', en: 'Address assignment: suggestion', out: { suggest: { net: f('subnet router self'), range: f('start end') } } },
  'home.dns': { route: 'GET /gateways/:id/dns', effect: 'personal', de: 'Werbefilter eines Gateways mit Abfragen je Gerät', en: 'DNS filter of a gateway with queries per device', out: { gateway: GW, settings: f('enabled logQueries', { upstream: f('provider fallbackRouter'), allowAll: [1] }),
    today: f('day queries blocked blockedPct cachedPct avgMs clients'), top: [f('domain count profileId profileName')], profiles: [f('id name safeSearch deviceCount', { lists: [1], allow: [1], deny: [1], people: [GW], stats: f('queries blocked'),
      schedules: [f('from to block', { days: [1], categories: [1] })] })], devices: [f('id name ip ownerName online profileId')], router: f('state asking online missingCount'), reportAt: 1 } },
  'home.house': { route: 'GET /gateways/:id/house', effect: 'read', de: 'Haus-Failover eines Gateways', en: 'House failover of a gateway', out: { house: f('capability capable supported member homeSize', { owner: GW, settings: f('stage vip allowGuests limitMb dayLimitMb rateKbit lb'), net: f('subnet router dhcpOn'),
    status: f('split path pathSince exhausted allOffline', { members: [f('id name priority main online lastSeen state role holds path')], holder: GW, bytes: f('today month') }), ready: { problems: [1] } }) } },
  'home.internet': { route: 'GET /gateways/:id/inetq', effect: 'read', de: 'Internetqualität an einem Gateway', en: 'Internet quality at a gateway', query: { range: ['24h', '7d', '30d'] }, out: { gateway: GW, range: 1, from: 1, to: 1, now: f('state at rttInetMs lossInetPct rttRouterMs rttServerMs outageSince outageCause'),
    speed: f('at downMbps upMbps'), speedBudget: f('usedBytes limitBytes exhausted resetAt'), ups: f('status state charge runtimeSec model at'), outages: [f('start end cause minutes')], lastReportAt: 1 } },
  'home.devices': { route: 'GET /gateways/:id/netwatch', effect: 'personal', kind: 'home', mine: personal.home, de: 'Geräte im Heimnetz mit Anwesenheit', en: 'Devices in the home network with presence', find: 'devices', out: { gateway: GW,
    devices: [f('id mac ip vendor hostname randomMac online firstSeen lastSeen name status profile yours', { ports: [f('port service')], risks: [f('port key')] })], total: 1 } },
  'home.radio': { route: 'GET /gateways/:id/radio', effect: 'read', called: AT_HOME, de: 'Funk (Zigbee, Thread, Bluetooth) eines Gateways', en: 'Radio (Zigbee, Thread, Bluetooth) of a gateway', out: { radio: f('supported live', { gateway: f('id name version model platform'), settings: f('ble stack thread alexa'),
    radio: f('stack', { zigbee: f('mode service state model firmware channel devices error'), zigbee2mqtt: f('service state adapter version channel devices error'), ble: f('enabled state sensors'), thread: f('service state role routers error') }),
    sensors: [f('mac name model rssi online')], zigbeeDevices: [f('ieee name model vendor kind type power available online')], diag: { summary: f('score findings worst at') } }) } },
  'home.zigbee_map': { route: 'GET /gateways/:id/radio/zigbee/netmap', effect: 'read', called: AT_HOME, de: 'Zigbee-Netzkarte', en: 'Zigbee network map', out: { netmap: f('state at error', { nodes: [f('ieee name kind')], links: [f('from to source target lqi quality')] }) } },
  'home.touchlink': { route: 'GET /gateways/:id/radio/zigbee/touchlink', effect: 'read', called: AT_HOME, de: 'Touchlink: gefundene Lampen', en: 'Touchlink: lamps found', out: { touchlink: f('state scannedAt error', { results: [f('ieee channel rssi signal factoryNew own manufacturer model name')] }) } },
  'home.uplink': { route: 'GET /gateways/:id/uplink', effect: 'read', de: 'Notleitung eines Gateways', en: 'Backup line of a gateway', out: { uplink: f('capability capable supported', { settings: f('enabled router address testIntervalMin limitMb'),
    status: f('enabled state active since lostAt cause unstable exhausted problem', { backup: f('state reason lastTestAt lastTestOk lastTestMs nextTestAt'), bytes: f('today month') }), home: { gateways: [f('id name enabled active')], onBackup: 1 } }) } },
  'home.uplink_events': { route: 'GET /gateways/:id/uplink/events', effect: 'read', de: 'Notleitung: Ereignisse', en: 'Backup line: events', query: { limit: 'int', before: 'int' }, out: { events: [f('id kind at', { data: f('path role reason ms active switches level bytes limitBytes') })], more: 1 } },
  'home.wlan_guard': { route: 'GET /gateways/:id/wlan', effect: 'personal', de: 'WLAN-Wächter eines Gateways', en: 'WLAN guard of a gateway', out: { wlan: f('supported', { gateway: f('id name version'), settings: f('enabled minDown'), state: f('level running lastCheckAt watched down'),
    devices: [f('mac name vendor online watched state since dropouts')], sensor: f('state gatewayName chip monitor channel') }) } },
  'home.wlan_events': { route: 'GET /gateways/:id/wlan/events', effect: 'personal', de: 'WLAN-Wächter: Ereignisse', en: 'WLAN guard: events', query: { limit: 'int', before: 'int' }, out: { events: [f('id kind level at end_at', { data: f('duration_ms maxDown watched cause mac name') })], more: 1 } },
};
