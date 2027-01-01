'use strict';

const { randomBytes } = require('node:crypto');
const path = require('node:path');
const licenseDefaults = require('./licenseDefaults');

function env(key, fallback) {
  const val = process.env[key];
  if (val === undefined || val === '') return fallback;
  return val;
}

function envInt(key, fallback) {
  const val = process.env[key];
  if (val === undefined || val === '') return fallback;
  const n = parseInt(val, 10);
  return Number.isNaN(n) ? fallback : n;
}

// Licence server addresses: ACTIV.8 only; a former website default in the
// environment is replaced by the ACTIV.8 address (licenseDefaults.js).
const licenseReplaced = [];
function licenseUrls(key) {
  const r = licenseDefaults.resolve(key, process.env[key]);
  if (r.replaced) licenseReplaced.push(key);
  return r.value;
}

function envList(key, fallback) {
  const val = process.env[key];
  if (val === undefined || val === '') return fallback;
  return val.split(',').map(s => s.trim()).filter(Boolean);
}

const config = {
  app: {
    name: env('GC_APP_NAME', 'GateControl'),
    // Loopback by default: the shipped compose runs with `network_mode: host`,
    // so binding 0.0.0.0 would put the admin UI on every interface in plain
    // HTTP — past Caddy, TLS and HSTS. Caddy reaches the app on 127.0.0.1
    // (see caddyConfig.js upstreams). Deployments that publish the port from a
    // bridge network must set GC_HOST=0.0.0.0 explicitly.
    host: env('GC_HOST', '127.0.0.1'),
    port: envInt('GC_PORT', 3000),
    baseUrl: env('GC_BASE_URL', 'http://localhost:3000'),
    secret: env('GC_SECRET', ''),
    dbPath: env('GC_DB_PATH', path.join(__dirname, '..', 'data', 'gatecontrol.db')),
    logLevel: env('GC_LOG_LEVEL', 'info'),
  },

  auth: {
    adminUser: env('GC_ADMIN_USER', 'admin'),
    adminPassword: env('GC_ADMIN_PASSWORD', ''),
    sessionMaxAge: envInt('GC_SESSION_MAX_AGE', 86400000),
    rateLimitLogin: envInt('GC_RATE_LIMIT_LOGIN', 5),
    rateLimitApi: envInt('GC_RATE_LIMIT_API', 100),
    // Per-gateway budget for /api/v1/gateway/* (keyed by peer, not IP, so
    // gateways behind the admin's NAT don't share the dashboard's bucket).
    // Idle load is ~33 req/15 min per gateway at GC_HEARTBEAT_INTERVAL_S=30.
    rateLimitGateway: envInt('GC_RATE_LIMIT_GATEWAY', 300),
    // Own per-gateway budgets (15 min) that do not count against the one
    // above: the home cache (want, one request per blob, stock report – a
    // first fill of Drive previews is thousands of small blobs) and file
    // transfers (print/scan/OCR pages, edge packages, speed test, camera events).
    rateLimitGatewayCache: envInt('GC_RATE_LIMIT_GATEWAY_CACHE', 10000),
    rateLimitGatewayBulk: envInt('GC_RATE_LIMIT_GATEWAY_BULK', 3000),
    // Public app setup-code redeem (POST /api/v1/client/enroll), per IP / 5 min.
    rateLimitEnroll: envInt('GC_RATE_LIMIT_ENROLL', 10),
    // CON10ER integration API (/api/v1/integrations/con10er, contract §11):
    // per installation (or token) and 5 minutes — an installation with two
    // gateways polls ~6 requests/min when idle, a PUT /routes burst comes on top.
    rateLimitIntegration: envInt('GC_RATE_LIMIT_INTEGRATION', 600),
    // …and requests without a valid token, per IP and 15 minutes (brute force on tokens).
    rateLimitIntegrationAuth: envInt('GC_RATE_LIMIT_INTEGRATION_AUTH', 20),
  },

  wireguard: {
    interface: env('GC_WG_INTERFACE', 'wg0'),
    configPath: env('GC_WG_CONFIG_PATH', '/etc/wireguard/wg0.conf'),
    host: env('GC_WG_HOST', 'gate.example.com'),
    port: envInt('GC_WG_PORT', 51820),
    subnet: env('GC_WG_SUBNET', '10.8.0.0/24'),
    gatewayIp: env('GC_WG_GATEWAY_IP', '10.8.0.1'),
    // Defaults to the internal dnsmasq running on the VPN gateway IP so
    // peers resolve GC_WG_HOST to the VPN-internal address and reach the
    // API through the tunnel. Override via GC_WG_DNS if you need a
    // different resolver (e.g. public DNS for peers that bypass split-
    // horizon).
    dns: envList('GC_WG_DNS', ['10.8.0.1']),
    allowedIps: env('GC_WG_ALLOWED_IPS', '0.0.0.0/0'),
    persistentKeepalive: envInt('GC_WG_PERSISTENT_KEEPALIVE', 25),
    postUp: env('GC_WG_POST_UP', ''),
    postDown: env('GC_WG_POST_DOWN', ''),
    mtu: env('GC_WG_MTU', '1420'),
  },

  caddy: {
    // development only: in the container the administration is a socket (GC_RUN_DIR, services/caddyAdminClient.js)
    adminUrl: env('GC_CADDY_ADMIN_URL', 'http://127.0.0.1:2019'),
    dataDir: env('GC_CADDY_DATA_DIR', '/data/caddy'),
    email: env('GC_CADDY_EMAIL', ''),
    acmeCa: env('GC_CADDY_ACME_CA', ''),
    // How long upgraded connections (WebSockets: web terminal, RDP tunnel)
    // survive a config reload before Caddy closes them. Without it, every
    // POST /load drops all of them. Trade-off: a stream opened before a
    // route was disabled or got auth keeps running on the old config until
    // this delay expires. '0' restores Caddy's close-immediately default.
    streamCloseDelay: env('GC_CADDY_STREAM_CLOSE_DELAY', '1h'),
    // DELETE /api/routes/:id, DELETE /api/v1/hosts/:id and POST
    // /api/routes/batch (delete) wait this long for the Caddy sync. Is it not
    // done by then, the answer is 202 { pending: true } and the sync finishes
    // in the background (a failed sync still restores the rows and announces
    // it on the routes event). 0 = always wait (the old behaviour).
    answerBudgetMs: envInt('GC_CADDY_ANSWER_BUDGET_MS', 3000),
    // The Caddy binary for `caddy gc-dnstest` (connection test of the DNS
    // provider behind the wildcard certificate of the VPN zone, services/vpnCert.js).
    bin: env('GC_CADDY_BIN', 'caddy'),
    // Public resolvers for the DNS-01 challenge of that certificate (zone
    // lookup, propagation check) and for its connection test. Never the own
    // dnsmasq: it answers the VPN zone itself and does not know the TXT record.
    dnsResolvers: envList('GC_VPN_CERT_RESOLVERS', ['9.9.9.9:53', '1.1.1.1:53']),
  },

  // Internal DNS — dnsmasq-backed per-peer hostname resolution inside the
  // VPN subnet. See docs/phase-0-internal-dns-preflight.md and
  // services/dns.js. The hostsFile is written atomically by the Node
  // process and reloaded into dnsmasq via SIGHUP.
  dns: {
    enabled: env('GC_DNS_ENABLED', 'true') !== 'false',
    // The zone that always exists. A second, primary zone for the device
    // names can be chosen in the settings (services/vpnNames.js).
    domain: env('GC_DNS_DOMAIN', 'gc.internal'),
    hostsFile: env('GC_DNS_HOSTS_FILE', '/data/dns/peers.hosts'),
    // dnsmasq `servers-file=`: the internal names (routes, portal, API host)
    // are answered by dnsmasq for every record type (services/dns.js).
    // Next to the hosts file unless set (entrypoint.sh does the same).
    serversFile: env('GC_DNS_SERVERS_FILE',
      path.join(path.dirname(env('GC_DNS_HOSTS_FILE', '/data/dns/peers.hosts')), 'internal.servers')),
    // Debounce window for coalescing rapid peer mutations into a single
    // hosts-file rebuild + SIGHUP.
    rebuildDebounceMs: envInt('GC_DNS_REBUILD_DEBOUNCE_MS', 1000),
  },

  l4: {
    // Ports the server itself needs — cannot be used as L4 listen-ports
    // because Caddy's layer4 plugin would fail to bind with EADDRINUSE.
    //   22    = SSH daemon on nearly every Linux VPS
    //   53    = systemd-resolved / dnsmasq on host (container shares NS)
    //   80    = Caddy Auto-HTTPS challenge
    //   443   = Caddy HTTPS server
    //   2019  = Caddy admin API
    //   3000  = GateControl Node app (Caddy upstream)
    //   51820 = WireGuard server endpoint
    // Override with GC_L4_BLOCKED_PORTS if any of these are remapped on
    // your host. Trimming 22 is risky — you'd need to move sshd first.
    blockedPorts: (process.env.GC_L4_BLOCKED_PORTS || '22,53,80,443,2019,3000,51820')
      .split(',').map(p => parseInt(p.trim(), 10)).filter(Boolean),
    maxPortRange: parseInt(process.env.GC_L4_MAX_PORT_RANGE, 10) || 100,
  },

  i18n: {
    defaultLanguage: env('GC_DEFAULT_LANGUAGE', 'en'),
    availableLanguages: envList('GC_AVAILABLE_LANGUAGES', ['en', 'de']),
  },

  // Aurora is the only theme (docs/feature-aurora-only.md). GC_DEFAULT_THEME
  // is ignored on purpose: existing .env files still carry it (e.g. =default)
  // and it must not change anything any more.
  theme: {
    defaultTheme: 'aurora',
  },

  network: {
    interface: env('GC_NET_INTERFACE', 'eth0'),
  },

  encryption: {
    key: env('GC_ENCRYPTION_KEY', ''),
  },

  intervals: {
    trafficCollector: envInt('GC_TRAFFIC_INTERVAL', 60000),        // Traffic snapshot interval (ms)
    peerPoller: envInt('GC_PEER_POLL_INTERVAL', 30000),            // Peer status poll interval (ms)
    caddySyncDelay: envInt('GC_CADDY_SYNC_DELAY', 5000),           // Delay before initial Caddy sync (ms)
    shutdownTimeout: envInt('GC_SHUTDOWN_TIMEOUT', 10000),         // Graceful shutdown timeout (ms)
  },

  timeouts: {
    wgCommand: envInt('GC_WG_COMMAND_TIMEOUT', 10000),             // WireGuard CLI command timeout (ms)
    caddyApi: envInt('GC_CADDY_API_TIMEOUT', 10000),               // Caddy admin API timeout (ms)
    webhookDelivery: envInt('GC_WEBHOOK_TIMEOUT', 10000),          // Webhook delivery timeout (ms)
    monitorHttp: envInt('GC_MONITOR_HTTP_TIMEOUT', 10000),         // HTTP health check timeout (ms)
    monitorTcp: envInt('GC_MONITOR_TCP_TIMEOUT', 5000),            // TCP health check timeout (ms)
  },

  webhooks: {
    // Webhooks an private Ziele (RFC1918, CGNAT, IPv6-ULA, WireGuard-Subnetz)
    // nur nach ausdrücklichem Opt-in — z. B. für Home Assistant im LAN.
    // Loopback, Link-Local/Cloud-Metadaten, Multicast und die eigene
    // WireGuard-Adresse bleiben auch dann gesperrt (src/utils/outboundGuard.js).
    allowPrivate: /^(1|true|yes|on)$/i.test(env('GC_WEBHOOK_ALLOW_PRIVATE', 'false')),
    maxRedirects: Math.max(0, Math.min(5, envInt('GC_WEBHOOK_MAX_REDIRECTS', 3))),
  },

  // Updates and downloads (server check, apps, gateways, plugin catalogue) come
  // from ACTIV.8 only — no GitHub fallback (src/services/delivery.js reads
  // GC_RELEASES_URL itself; a comma-separated list names mirrors; "off" is no
  // longer supported and counts as not set). GC_CLIENT_GITHUB_TOKEN,
  // GC_CLIENT_REPO_* and GC_SERVER_REPO are no longer read.
  releases: {
    url: env('GC_RELEASES_URL', 'https://dl.activ8.dev/callmetechie'),
    products: {
      community: env('GC_RELEASES_PRODUCT_COMMUNITY', 'GateControl-Community-Client'),
      pro: env('GC_RELEASES_PRODUCT_PRO', 'gatecontrol-client-pro'),
      android: env('GC_RELEASES_PRODUCT_ANDROID', 'gatecontrol-android'),
      server: env('GC_RELEASES_PRODUCT_SERVER', 'gatecontrol'),
      gateway: env('GC_RELEASES_PRODUCT_GATEWAY', 'gatecontrol-gateway'),
    },
  },

  // Support bundles (POST /api/v1/client/support-bundle, docs/feature-support-bundle.md):
  // redacted diagnostics a client uploads after the user confirmed it.
  // Stored as <dir>/<peerId>/<file>.json.gz plus a support_bundles row.
  supportBundles: {
    dir: env('GC_SUPPORT_BUNDLE_DIR', path.join(env('GC_DATA_PATH', '/data'), 'support')),
    maxUploadBytes: envInt('GC_SUPPORT_BUNDLE_MAX_BYTES', 5 * 1024 * 1024),       // request body (gzip)
    maxJsonBytes: envInt('GC_SUPPORT_BUNDLE_MAX_JSON_BYTES', 20 * 1024 * 1024),   // after gunzip
    perHour: envInt('GC_SUPPORT_BUNDLE_PER_HOUR', 3),                             // uploads per peer and hour
    keepPerPeer: envInt('GC_SUPPORT_BUNDLE_KEEP', 10),                            // newest N per peer
    maxAgeDays: envInt('GC_SUPPORT_BUNDLE_MAX_AGE_DAYS', 30),
    maxViewBytes: envInt('GC_SUPPORT_BUNDLE_MAX_VIEW_BYTES', 8 * 1024 * 1024),    // viewer (JSON in the browser); larger → download only
  },

  // Speed test of the apps' diagnosis screen (GET/POST /api/v1/client/speedtest*,
  // docs/feature-client-diagnosis.md): the largest download / upload one
  // request may move, and the requests per token and 10 minutes.
  speedtest: {
    maxDownloadBytes: envInt('GC_SPEEDTEST_MAX_DOWNLOAD_BYTES', 25 * 1024 * 1024),
    maxUploadBytes: envInt('GC_SPEEDTEST_MAX_UPLOAD_BYTES', 25 * 1024 * 1024),
    rateLimit: envInt('GC_SPEEDTEST_RATE_LIMIT', 30),
  },

  rdp: {
    publicHost: env('GC_RDP_PUBLIC_HOST', ''),
    healthCheckInterval: envInt('GC_RDP_HEALTH_CHECK_INTERVAL', 60000),
    healthCheckTimeout: envInt('GC_RDP_HEALTH_CHECK_TIMEOUT', 5000),
    wolTimeout: envInt('GC_RDP_WOL_TIMEOUT', 60000),
    wolPollInterval: envInt('GC_RDP_WOL_POLL_INTERVAL', 3000),
    maxSessionDuration: envInt('GC_RDP_MAX_SESSION_DURATION', 86400),
    sessionHeartbeatTimeout: envInt('GC_RDP_HEARTBEAT_TIMEOUT', 300),
    wolBroadcastAddress: env('GC_RDP_WOL_BROADCAST', '255.255.255.255'),
  },

  license: {
    key: env('GC_LICENSE_KEY', ''),
    signingKey: env('GC_LICENSE_SIGNING_KEY', ''),
    // Address lists (comma separated, tried in order), by default ACTIV.8
    // only — defaults and the rule for configured values in
    // config/licenseDefaults.js.
    server: licenseUrls('GC_LICENSE_SERVER'),
    // v2: Ed25519-signed tokens. Base URL of /validate and /deactivate.
    serverV2: licenseUrls('GC_LICENSE_SERVER_V2'),
    jwksUrl: licenseUrls('GC_LICENSE_JWKS_URL'),
    // Optional pinned JWKS (JSON). When set, these are the only accepted keys.
    pubkeys: env('GC_LICENSE_PUBKEYS', ''),
    tokenPath: path.join(env('GC_DATA_PATH', '/data'), '.license-token'),
    // End-of-life file (docs/feature-license-eol.md): signed with a key of the
    // JWKS above. Read from this path at start, and fetched from eolUrl
    // (comma separated, tried in order; 404 = none published) while a licence
    // key is configured. The release asset keeps working if the licence server is gone.
    eolFile: env('GC_LICENSE_EOL_FILE', path.join(env('GC_DATA_PATH', '/data'), 'eol.json')),
    eolUrl: licenseUrls('GC_LICENSE_EOL_URL'),
    // GC_LICENSE_* variables whose former website address was replaced by the ACTIV.8 address (logged at start)
    replaced: licenseReplaced,
  },
};

config.guac = {
  tokenTtlMs:      envInt('GC_GUAC_TOKEN_TTL_MS', 60000),
  heartbeatMs:     envInt('GC_GUAC_HEARTBEAT_MS', 15000),
  heartbeatMisses: envInt('GC_GUAC_HEARTBEAT_MISSES', 2),
  idleTimeoutMs:   envInt('GC_GUAC_IDLE_MS', 300000),
  maxGlobal:       envInt('GC_GUAC_MAX_GLOBAL', 10),
  maxPerUser:      envInt('GC_GUAC_MAX_PER_USER', 2),
  maxPerRoute:     envInt('GC_GUAC_MAX_PER_ROUTE', 2),
};

// gc.remote stage 3 (services/remote/recordings.js, docs/feature-remote-access.md): the drive of the
// recordings — the volume remote-recordings of docker-compose.yml, mounted at the same path in this
// container and in guacd. Without it nothing is recorded. maxGb: all recordings together; days: the
// longest a recording is kept (the plugin may delete earlier).
config.remoteRecordings = {
  dir:   env('GC_REMOTE_REC_DIR', '/recordings'),
  maxGb: envInt('GC_REMOTE_REC_MAX_GB', 10),
  days:  envInt('GC_REMOTE_REC_DAYS', 30),
};

// gc.remote stage 5 (services/remote/screen.js, docs/feature-remote-access.md): the relay gc-screen.v1 of
// the screen sharing of the phones. The core only passes H.264 frames on (no decoding, no transcoding,
// nothing on the disk): max relayed sessions at once, maxMinutes the longest one.
config.remoteScreen = {
  max:        envInt('GC_REMOTE_SCREEN_MAX', 8),
  maxMinutes: envInt('GC_REMOTE_SCREEN_MAX_MIN', 240),
};

// The file areas of SSH devices (services/remote/files/areas.js, docs/feature-ssh-files.md), apart from the limits of
// the terminals: open at once in all, per device, per person; closed when nobody uses one for idleMinutes.
config.remoteFiles = {
  max:          envInt('GC_REMOTE_FILES_MAX', 50),
  maxPerTarget: envInt('GC_REMOTE_FILES_MAX_PER_TARGET', 8),
  maxPerUser:   envInt('GC_REMOTE_FILES_MAX_PER_USER', 4),
  idleMinutes:  envInt('GC_REMOTE_FILES_IDLE_MIN', 30),
};

// gc.remote version 7 (services/remote/targets.js, docs/feature-remote-access.md): the range a listener
// with listenPort 'auto' takes its port from — the L4 port on the server behind „Gerät hinzufügen“ of the
// plugin „Fernzugriff“ (internal only, nobody has to pick it).
config.remoteListeners = {
  autoMin: envInt('GC_REMOTE_AUTO_PORT_MIN', 40000),
  autoMax: envInt('GC_REMOTE_AUTO_PORT_MAX', 40999),
};

// Source ranges allowed to reach an internal-only route (HTTP gate in
// services/caddyConfig.js, L4 gate in services/l4.js). Derived from the
// resolved VPN subnet so it can never drift from `subnet`. The
// GC_HUB_PUBLIC_IP contingency (full-tunnel via hub public IP) adds a /32.
config.wireguard.internalOnlyRanges = [config.wireguard.subnet]
  .concat(process.env.GC_HUB_PUBLIC_IP ? [`${process.env.GC_HUB_PUBLIC_IP}/32`] : []);

// In test environment, auto-generate secret; in production, fail loudly
if (!config.app.secret) {
  if (process.env.NODE_ENV === 'test') {
    config.app.secret = randomBytes(48).toString('hex');
  } else {
    throw new Error('GC_SECRET is not set. The entrypoint must generate and export a session secret.');
  }
}

module.exports = config;
