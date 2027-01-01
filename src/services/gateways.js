'use strict';

const crypto = require('node:crypto');
const { getDb } = require('../db/connection');
const { encrypt, decrypt } = require('../utils/crypto');
const { hashToken } = require('../middleware/gatewayAuth');
const { isLoopbackHost } = require('../utils/validate');
const license = require('./license');
const peers = require('./peers');
const activity = require('./activity');
const webhook = require('./webhook');
const { StateMachine } = require('./gatewayHealth');
const logger = require('../utils/logger');
const {
  computeConfigHash: libComputeConfigHash,
  CONFIG_HASH_VERSION,
} = require('@callmetechie/gatecontrol-config-hash');

/** Extract the bare IP (drop CIDR) from peers.allowed_ips. */
// A fingerprint that does not match this never reaches the gateway config
// (config-hash >= 1.3.0 would reject the whole payload).
const GATEWAY_FINGERPRINT_RE = /^[0-9a-f]{64}$/;

function _peerIp(allowedIps) {
  return (allowedIps || '').split('/')[0].split(',')[0].trim();
}

// Decrypt a gateway push token without ever throwing. A corrupt/partial-enrollment
// row (undecryptable push_token_encrypted) must not crash the server when an admin
// triggers a push action — callers treat null as "gateway unreachable".
function _decryptPushToken(encrypted, peerId) {
  try {
    return decrypt(encrypted);
  } catch (err) {
    logger.warn({ err: err.message, peerId }, 'Gateway push token decrypt failed — treating gateway as unreachable');
    return null;
  }
}

/**
 * Connection to a gateway's management API (push, status, probe, …) along
 * its transport (services/gatewayEndpoint.js): tunnel and local plain HTTP to
 * <address>:<api_port>, direct HTTPS with the client certificate of the
 * gateway CA and SNI api.gw.internal. `row` needs allowed_ips, transport,
 * endpoint_host, endpoint_port, local_address and api_port.
 * conn.request(options, cb) works like http.request without host/port; a
 * gateway without a usable address yields a request that fails with an
 * 'error' event — the callers' "unreachable" path.
 */
function _mgmtConn(row) {
  const { endpointOf, requestOptions } = require('./gatewayEndpoint');
  const ep = row ? endpointOf(row, 'api') : null;
  return {
    ep,
    request(options, cb) {
      if (!ep) return _deadRequest();
      let r;
      try { r = requestOptions(ep, options); } catch (err) { return _deadRequest(err.message); }
      return r.mod.request(r.options, cb);
    },
  };
}

/**
 * GET /api/status of a gateway's management API along its transport, for the
 * check of CON10ER (contract §10.3). → { ok, latency_ms, error } — never throws.
 */
function mgmtStatus(peerId, timeoutMs = 10000) {
  const row = getDb().prepare(`
    SELECT p.allowed_ips, gm.transport, gm.endpoint_host, gm.endpoint_port, gm.local_address, gm.api_port, gm.push_token_encrypted
    FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id WHERE gm.peer_id = ?`).get(peerId);
  if (!row) return Promise.resolve({ ok: false, latency_ms: null, error: 'not_a_gateway' });
  const pushToken = _decryptPushToken(row.push_token_encrypted, peerId);
  if (!pushToken) return Promise.resolve({ ok: false, latency_ms: null, error: 'no_gateway_token' });
  const conn = _mgmtConn(row);
  if (!conn.ep) return Promise.resolve({ ok: false, latency_ms: null, error: 'no_address' });
  const t0 = Date.now();
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v); };
    const req = conn.request({ path: '/api/status', method: 'GET', timeout: timeoutMs, headers: { 'X-Gateway-Token': pushToken } }, (res) => {
      res.resume();
      res.on('end', () => finish({ ok: res.statusCode === 200, latency_ms: Date.now() - t0, error: res.statusCode === 200 ? null : 'http_' + res.statusCode }));
      res.on('error', () => finish({ ok: false, latency_ms: null, error: 'connection_lost' }));
    });
    const timer = setTimeout(() => { req.destroy(); finish({ ok: false, latency_ms: null, error: 'timeout' }); }, timeoutMs);
    req.on('error', (err) => finish({ ok: false, latency_ms: null, error: err.code || err.message }));
    req.on('timeout', () => { req.destroy(); finish({ ok: false, latency_ms: null, error: 'timeout' }); });
    req.end();
  });
}

function _deadRequest(message = 'gateway has no address for its transport') {
  const { EventEmitter } = require('node:events');
  const req = new EventEmitter();
  req.destroyed = false;
  req.end = () => { setImmediate(() => req.emit('error', new Error(message))); return req; };
  req.destroy = () => { req.destroyed = true; return req; };
  req.setTimeout = () => req;
  req.write = () => true;
  return req;
}

const _smCache = new Map(); // peerId → StateMachine
const _lastProbe = new Map(); // peerId → when it was looked at last, by a clock that does not jump

function _getSm(peerId) {
  let sm = _smCache.get(peerId);
  if (!sm) {
    sm = new StateMachine();
    _smCache.set(peerId, sm);
  }
  return sm;
}

const DEFAULT_API_PORT = 9876;

/**
 * Generate cryptographically-random tokens and hashes.
 */
function generateTokens() {
  const apiTokenRaw = crypto.randomBytes(32).toString('hex');
  const apiToken = `gc_gw_${apiTokenRaw}`;
  const apiTokenHash = hashToken(apiToken);

  const pushToken = crypto.randomBytes(32).toString('hex');
  const pushTokenEncrypted = encrypt(pushToken);

  return { apiToken, apiTokenHash, pushToken, pushTokenEncrypted };
}

/**
 * Create a Gateway-Peer with its metadata. Enforces license limit gateway_peers.
 * Returns { peer, apiToken, pushToken } (plaintext tokens only shown ONCE at creation
 * for inclusion in gateway.env file).
 *
 * ASYNC because peers.create() generates WireGuard keys asynchronously.
 */
// Where a gateway runs (gateway assistant, docs/feature-gateway-wizard.md);
// NULL for gateways created before it.
// 'con10er': a container gateway CON10ER runs on one of its hosts (docs/feature-con10er-integration.md).
const PLATFORMS = ['rpi', 'synology', 'proxmox', 'linux', 'con10er'];
// gateway_meta.kind: 'home' (the home gateway, every gateway before) | 'container' (CON10ER)
const KINDS = ['home', 'container'];
function normalizePlatform(v) {
  return PLATFORMS.includes(v) ? v : null;
}

async function createGateway({ name, apiPort = DEFAULT_API_PORT, proxyPort = 8080, platform = null, groupId = null, locationId = null,
  kind = 'home', managedBy = null, externalRef = null, transport = 'tunnel', endpointHost = null, endpointPort = null }) {
  const db = getDb();

  const limit = license.getFeatureLimit('gateway_peers');
  const current = db.prepare("SELECT COUNT(*) AS n FROM peers WHERE peer_type='gateway'").get().n;
  if (limit !== -1 && current >= limit) {
    throw new Error(`License limit reached: gateway_peers=${limit} (current=${current})`);
  }

  // peers.create() is the existing async factory — we extend its param list to accept peerType
  const peer = await peers.create({ name, peerType: 'gateway', ...(groupId ? { groupId } : {}) });

  const { apiToken, apiTokenHash, pushToken, pushTokenEncrypted } = generateTokens();

  const gwKind = KINDS.includes(kind) ? kind : 'home';
  const gwTransport = require('./gatewayEndpoint').TRANSPORTS.includes(transport) ? transport : 'tunnel';
  db.prepare(`
    INSERT INTO gateway_meta (peer_id, api_port, proxy_port, api_token_hash, push_token_encrypted, created_at, platform, location_id,
                              kind, managed_by, external_ref, transport, endpoint_host, endpoint_port)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(peer.id, apiPort, proxyPort, apiTokenHash, pushTokenEncrypted, Date.now(), normalizePlatform(platform), locationId || null,
    gwKind, managedBy || null, externalRef || null, gwTransport,
    gwTransport === 'direct' ? (endpointHost || null) : null, gwTransport === 'direct' ? (endpointPort || null) : null);

  // Only a tunnel gateway is a WireGuard peer: peers.create wrote the new peer
  // into wg0.conf before its gateway_meta row existed — take it out again.
  if (gwTransport !== 'tunnel') await peers.rewriteWgConfig();

  logger.info({ peerId: peer.id, peerName: name, apiPort, proxyPort, platform: normalizePlatform(platform), locationId: locationId || null, kind: gwKind, transport: gwTransport }, 'Gateway created');

  return { peer, apiToken, pushToken };
}

// The gateway a pinned route belongs to: where it returns to after a failover.
const HOME_PEER = 'COALESCE(r.original_peer_id, r.target_peer_id)';
// A route pinned to another member of an enabled pool this gateway (@me) is in.
// gatewayHealth pivots such a route to an alive sibling of the pool when its
// gateway goes down — whatever the pool's mode.
const PARTNER_PINNED = `(r.target_pool_id IS NULL AND ${HOME_PEER} IN (
          SELECT m2.peer_id FROM gateway_pool_members m1
          JOIN gateway_pools gp ON gp.id = m1.pool_id AND gp.enabled = 1
          JOIN gateway_pool_members m2 ON m2.pool_id = m1.pool_id AND m2.peer_id != m1.peer_id
          WHERE m1.peer_id = @me))`;

/**
 * Build the gateway-config payload sent to a Gateway on poll.
 * Includes all HTTP + L4 routes with target_peer_id=peerId, the routes of its
 * pools and the routes pinned to its pool partners.
 */
function getGatewayConfig(peerId) {
  const db = getDb();

  // Failover for peer-pinned routes happens via DB pivot in gatewayHealth:
  // when the pinned peer goes offline the route's target_peer_id is moved
  // to the alive sibling. By the time a companion polls, target_peer_id
  // already names whoever is currently serving the route. target_pool_id
  // (explicit pool routing for load-balancing) surfaces in every pool
  // member's config.
  //
  // Reserve check: a member of an enabled pool also gets the routes pinned
  // to its partners (PARTNER_PINNED) — like the pool's own routes. Caddy only
  // sends it their traffic after the pivot, but with the route in its config
  // the gateway probes the LAN target with every heartbeat
  // (route_reachability), so the pool page can say BEFORE an outage whether
  // the reserve reaches it (gatewayPoolState.reserveOf).
  const httpRoutes = db.prepare(`
    SELECT r.id, r.domain, r.target_kind, r.target_lan_host, r.target_lan_port,
           r.backend_https, r.backend_tls_fingerprint, r.wol_enabled, r.wol_mac, r.paths,
           ${HOME_PEER} AS home_peer_id, gm_home.lan_ip AS home_lan_ip
    FROM routes r
    LEFT JOIN gateway_meta gm_home ON gm_home.peer_id = ${HOME_PEER}
    WHERE r.target_kind = 'gateway' AND r.enabled = 1
      AND (r.route_type = 'http' OR r.route_type IS NULL)
      AND (
        r.target_peer_id = @me
        OR r.target_pool_id IN (SELECT pool_id FROM gateway_pool_members WHERE peer_id = @me)
        OR ${PARTNER_PINNED}
      )
    ORDER BY r.id
  `).all({ me: peerId });

  const l4Routes = db.prepare(`
    SELECT r.id, r.l4_listen_port AS listen_port, r.target_lan_host, r.target_lan_port,
           r.l4_protocol,
           ${HOME_PEER} AS home_peer_id, gm_home.lan_ip AS home_lan_ip,
           r.wol_enabled, r.wol_mac
    FROM routes r
    LEFT JOIN gateway_meta gm_home ON gm_home.peer_id = ${HOME_PEER}
    WHERE r.target_kind = 'gateway' AND r.enabled = 1
      AND r.route_type = 'l4'
      AND (
        r.target_peer_id = @me
        OR r.target_pool_id IN (SELECT pool_id FROM gateway_pool_members WHERE peer_id = @me)
        OR ${PARTNER_PINNED}
      )
    ORDER BY r.id
  `).all({ me: peerId });

  // A gateway on the server's own host (gatewayColocation.js): Caddy dials
  // the LAN targets of its TCP/UDP routes itself, and Caddy's listener holds
  // their ports on this host — a listener of the gateway could never bind
  // (EADDRINUSE) and is not asked for.
  const me = db.prepare(`SELECT p.allowed_ips, gm.kind, gm.transport, gm.endpoint_port
    FROM peers p LEFT JOIN gateway_meta gm ON gm.peer_id = p.id WHERE p.id = ?`).get(peerId);
  const l4ServedByServer = !!(me && (me.transport || 'tunnel') === 'tunnel'
    && require('./gatewayColocation').isColocatedTunnelIp(me.allowed_ips));
  // Container gateway (CON10ER, docs/feature-con10er-integration.md §5.1): its
  // profile and transport travel in the config; a home gateway's config stays as it was.
  const container = !!(me && me.kind === 'container');
  const transport = container ? (me.transport || 'tunnel') : null;

  // A loopback target (127.0.0.1) means the host of the route's HOME gateway.
  // On any other gateway — the sibling serving it after a failover, or a
  // partner that only checks it as a reserve — it is the home gateway's LAN
  // IP. Unknown (the home never reported one): the route is left out (fail
  // closed; Caddy serves the maintenance page for the HTTP case).
  // A home gateway in a network without IPv4 has a ULA as its LAN IP: only a
  // gateway with the capability `ipv6-lan` gets it — an older one would put
  // the address into a backend URL without brackets and never connect.
  let ipv6Lan = null;
  const homeLanIp = (ip) => {
    if (!ip) return null;
    if (!String(ip).includes(':')) return ip;
    if (ipv6Lan === null) ipv6Lan = require('./gatewayUdp').peerHasCapability(peerId, 'ipv6-lan', db);
    return ipv6Lan ? ip : null;
  };
  const lanHostFor = (r) => {
    if (!isLoopbackHost(r.target_lan_host) || r.home_peer_id == null || r.home_peer_id === peerId) return r.target_lan_host;
    return homeLanIp(r.home_lan_ip);
  };

  // UDP entries (docs/feature-domain-zones.md "UDP über ein Gateway"): only a
  // gateway that forwards UDP (capability udp-routes, services/gatewayUdp.js)
  // gets them — as their own list `udp_routes`, never in l4_routes (an older
  // gateway would open a TCP listener for them). Without the capability the
  // field is left out, so an older gateway's config and hash stay as before.
  // The gateway's first heartbeat after its update names the capability, the
  // hash changes and the gateway pulls its UDP entries — no step needed.
  const isUdp = (r) => r.l4_protocol === 'udp';
  const udpCapable = require('./gatewayUdp').peerSupportsUdp(peerId, db);
  const l4Listener = (r) => {
    // Loopback L4 target on a gateway that is not the route's home (failed
    // over to this sibling, or checked by it as a reserve): the home
    // gateway's LAN IP. If the home LAN IP is unknown, omit the listener
    // (fail closed — no header / 502 possible at layer 4; a missing
    // listener = connection refused).
    const lanHost = lanHostFor(r);
    if (lanHost == null) return null;
    return {
      id: r.id,
      // SQLite stores l4_listen_port as TEXT (so Caddy-side range syntax
      // like "8000-8100" fits). The shared config-hash schema however
      // requires a plain number — ranges don't apply to gateway L4
      // anyway (a Node net.createServer listener binds a single port).
      // Coerce to number; fall through to the original value if that
      // fails so a misuse surfaces loudly instead of silently hashing
      // wrong data.
      listen_port: Number.isFinite(Number(r.listen_port)) ? Number(r.listen_port) : r.listen_port,
      target_lan_host: lanHost,
      target_lan_port: r.target_lan_port,
      wol_enabled: !!r.wol_enabled,
      ...(r.wol_mac ? { wol_mac: r.wol_mac } : {}),
    };
  };
  const l4Served = l4ServedByServer ? [] : l4Routes;

  return {
    config_hash_version: CONFIG_HASH_VERSION,
    peer_id: peerId,
    routes: httpRoutes.map(r => ({ ...r, target_lan_host: lanHostFor(r) })).filter(r => r.target_lan_host != null).map(r => ({
      id: r.id,
      domain: r.domain,
      target_kind: r.target_kind,
      target_lan_host: r.target_lan_host,
      target_lan_port: r.target_lan_port,
      // LAN-side scheme. When set, the gateway speaks https:// to the
      // LAN target (with cert verification disabled — self-signed is
      // the LAN norm). Omitted from the JSON when false so config-hash
      // stays byte-identical for the common case and older gateways
      // without support don't diverge.
      ...(r.backend_https ? { backend_https: true } : {}),
      // Derive protocol strictly from backend_https — never read
      // l4_protocol here even if the row has a stale value from a
      // route_type=l4 → http transition. The shared config-hash schema
      // requires 'http'|'https' for HTTP routes; a leftover 'tcp' would
      // throw ZodError, /api/v1/gateway/config returns 500, and the
      // gateway never picks up the new route → "No route for domain X".
      protocol: r.backend_https ? 'https' : 'http',
      // Pinned SHA-256 of the LAN certificate (docs/feature-release-b.md
      // §13b), only when set. Since config-hash 1.3.0 the schema KNOWS the
      // field: a route without it hashes exactly as before, a route with it
      // hashes differently (that is what makes the gateway re-fetch). The
      // schema also REJECTS a malformed value now — the whole gateway-config
      // response would throw — so the shape is checked here as well. Writes
      // normalise to 64 lowercase hex (routesValidation), this guards a row
      // that came from a hand-edited database or an old restore.
      ...(r.backend_https && GATEWAY_FINGERPRINT_RE.test(String(r.backend_tls_fingerprint || ''))
        ? { backend_tls_fingerprint: r.backend_tls_fingerprint }
        : {}),
      wol_enabled: !!r.wol_enabled,
      ...(r.wol_mac ? { wol_mac: r.wol_mac } : {}),
      // Path routes (§5.3): only when the entry has any — the gateway picks the
      // longest matching prefix, else the default target above.
      ...(() => { const paths = require('./routePaths').configPaths(r.paths); return paths.length ? { paths } : {}; })(),
    })),
    l4_routes: l4Served.filter(r => !isUdp(r)).map(l4Listener).filter(Boolean),
    // { id, listen_port, target_lan_host, target_lan_port } — the gateway's
    // UDP listener needs no WoL fields. Not in the shared config-hash schema:
    // hashOfConfig adds it after `features`.
    ...(udpCapable ? {
      udp_routes: l4Served.filter(isUdp).map(l4Listener).filter(Boolean)
        .filter(r => Number.isInteger(r.listen_port) && r.listen_port > 0 && r.listen_port <= 65535)
        .map(({ id, listen_port, target_lan_host, target_lan_port }) => ({ id, listen_port, target_lan_host, target_lan_port })),
    } : {}),
    egress_routes: require('./egressRoutes').resolveForPeer(peerId, db),
    // Phase 3a: network watch, internet quality, presence, UPS (services/gatewayFeatures.js).
    // Not part of the shared config-hash schema — computeConfigHash adds it to the hash itself.
    features: require('./gatewayFeatures').configPayload(peerId),
    ...(container ? {
      profile: 'container',
      transport,
      ...(transport === 'direct' ? { direct: { port: Number(me.endpoint_port) || DEFAULT_DIRECT_PORT } } : {}),
    } : {}),
  };
}

/**
 * The routes a gateway only stands by for: pinned to a partner of one of its
 * (enabled) pools, in its config for the reserve check (PARTNER_PINNED) —
 * [{ id, domain, route_type, target_lan_host, target_lan_port, l4_listen_port,
 * peer_id, peer_name }] with the gateway the route belongs to. The gateways
 * page marks them in "Routen über dieses Gateway".
 */
function reserveRoutesFor(peerId) {
  return getDb().prepare(`
    SELECT r.id, r.domain, r.route_type, r.target_lan_host, r.target_lan_port, r.l4_listen_port,
           ${HOME_PEER} AS peer_id, hp.name AS peer_name
    FROM routes r
    LEFT JOIN peers hp ON hp.id = ${HOME_PEER}
    WHERE r.target_kind = 'gateway' AND r.enabled = 1
      AND (r.target_peer_id IS NULL OR r.target_peer_id != @me)
      AND ${PARTNER_PINNED}
    ORDER BY r.domain COLLATE NOCASE, r.id
  `).all({ me: peerId });
}

// Why a gateway could not open the listener of a TCP/UDP route — the reasons a
// gateway reports in its heartbeat (l4_listener_issues[].reason).
const L4_ISSUE_REASONS = ['port_in_use', 'permission_denied', 'address_unavailable', 'error'];
const L4_NOTES_MAX = 20;

/**
 * What a gateway's heartbeat says about the listeners of its TCP/UDP routes,
 * checked and with the route it means:
 *   { issues: [{ route_id, listen_port, reason, code, domain, protocol, reserve_of }],
 *     direct: [{ route_id, listen_port, reachable, domain, protocol, reserve_of }] }
 * issues: listeners it could not open (it counts them in l4_listeners_missing
 * and reports overall_healthy false). direct: routes that point at the gateway
 * itself on their own listen port — the target service holds the port and
 * answers the server directly, nothing is missing. reserve_of: the name of the
 * gateway the route belongs to when this one only stands by for it.
 * A gateway before these fields (or a malformed list) gives two empty lists.
 */
function l4ListenerNotes(peerId, health) {
  const h = health && typeof health === 'object' ? health : {};
  const port = (v) => (Number.isInteger(v) && v > 0 && v <= 65535 ? v : null);
  const rows = (list) => (Array.isArray(list) ? list : [])
    .filter((e) => e && typeof e === 'object' && Number.isSafeInteger(e.route_id)).slice(0, L4_NOTES_MAX);
  const routeStmt = getDb().prepare(`
    SELECT r.domain, r.l4_protocol, r.l4_listen_port, ${HOME_PEER} AS home_peer_id, hp.name AS home_name
    FROM routes r LEFT JOIN peers hp ON hp.id = ${HOME_PEER}
    WHERE r.id = ? AND r.route_type = 'l4'
  `);
  const withRoute = (e, extra) => {
    const r = routeStmt.get(e.route_id);
    return {
      route_id: e.route_id,
      listen_port: port(e.listen_port) || (r ? port(Number(r.l4_listen_port)) : null),
      ...extra,
      domain: r ? (r.domain || null) : null,
      protocol: r ? (r.l4_protocol === 'udp' ? 'udp' : 'tcp') : null,
      reserve_of: r && r.home_peer_id != null && r.home_peer_id !== peerId ? (r.home_name || null) : null,
    };
  };
  return {
    issues: rows(h.l4_listener_issues).map((e) => withRoute(e, {
      reason: L4_ISSUE_REASONS.includes(e.reason) ? e.reason : 'error',
      code: typeof e.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(e.code) ? e.code : null,
    })),
    direct: rows(h.l4_listeners_direct).map((e) => withRoute(e, { reachable: e.reachable !== false })),
  };
}

/**
 * Compute SHA-256 hash of the gateway config for a peer. Delegates to the
 * shared library for byte-identical results with the Gateway side.
 */
function computeConfigHash(peerId) {
  return hashOfConfig(getGatewayConfig(peerId));
}

/** JSON with object keys sorted at every level, no whitespace (arrays keep their order). */
function stableJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
}

/**
 * Hash of a config payload. The shared library strips keys its schema does
 * not know, so `features` (phase 3a) would not change the hash: it is folded
 * in here — sha256(libHash + "\n" + stableJson(features)). Without
 * `features` the hash is exactly the library's (older gateways and configs
 * without the key stay byte-identical). The gateway computes the same.
 */
function hashOfConfig(cfg) {
  const { features, udp_routes: udpRoutes, ...rest } = cfg || {};
  let h = libComputeConfigHash(rest);
  if (features !== undefined && features !== null) {
    h = 'sha256:' + crypto.createHash('sha256').update(h + '\n' + stableJson(features), 'utf8').digest('hex');
  }
  // UDP entries (only for a gateway with udp-routes; gatecontrol-gateway
  // src/features/config.js configHash computes the same)
  if (udpRoutes !== undefined && udpRoutes !== null) {
    h = 'sha256:' + crypto.createHash('sha256').update(h + '\nudp_routes\n' + stableJson(udpRoutes), 'utf8').digest('hex');
  }
  // CON10ER (docs/feature-con10er-integration.md §5.1/§5.3): `paths` of the
  // HTTP entries and `profile`, `transport`, `direct` at the top are part of the
  // shared schema since config-hash 1.4.0 (nullish, no default: a config without
  // them — every home gateway — keeps its hash).
  return h;
}

/**
 * Record a heartbeat from a Gateway. Updates last_seen_at and last_health,
 * and feeds the sliding-window health state-machine (Task 15/16).
 * On status transitions fires activity.log (its e-mail as chosen in the settings) + webhooks.
 */
/**
 * Decide whether a heartbeat represents a healthy gateway.
 *
 * Liveness ≠ reachability. The gateway is "healthy" if its own process is
 * up and its TCP listeners are bound. Whether individual LAN targets answer
 * (`route_reachability`) is per-route information for the UI; it must NOT
 * gate the gateway's own status. Otherwise one bad target behind the
 * gateway makes the whole gateway look down — exact opposite of intent.
 *
 * Definition:
 *   unhealthy ⇔ malformed payload OR any tcp_listener with status='listener_failed'
 *   healthy   otherwise (heartbeat arrived + no broken listener)
 *
 * Notes:
 * - `http_proxy_healthy:false` alone (NAS1-style self-check noise) is
 *   tolerated. It only counts when accompanied by a real listener_failed.
 * - `route_reachability` is intentionally ignored here. It is surfaced
 *   verbatim through `/api/v1/gateways` for per-route UI badges and is
 *   force-marked stale by the API layer when the gateway is offline.
 */
function _isHeartbeatHealthy(health) {
  if (!health || typeof health !== 'object') return false;

  const tcp = Array.isArray(health.tcp_listeners) ? health.tcp_listeners : [];
  if (tcp.some((l) => l && l.status === 'listener_failed')) return false;

  return true;
}

/**
 * Container gateway fields of a heartbeat (docs/feature-con10er-integration.md
 * §6.4): profile, transport, networks, local_address, capabilities — at the
 * top level, or (like the home gateway's fields) under `telemetry`. Everything
 * but local_address is read from last_health (handleHeartbeat stores the whole
 * body). local_address is the dial target of the transport `local`: stored
 * only when it is a private IPv4 / ULA, cleared when the gateway reports none;
 * a change re-syncs Caddy for a local gateway. Never throws.
 */
function recordContainerHeartbeat(peerId, body) {
  try {
    const b = body && typeof body === 'object' ? body : {};
    const tel = b.telemetry && typeof b.telemetry === 'object' ? b.telemetry : {};
    const pick = (k) => (b[k] !== undefined ? b[k] : tel[k]);
    const profile = pick('profile');
    const raw = pick('local_address');
    if (profile !== 'container' && raw === undefined) return;
    const db = getDb();
    const meta = db.prepare('SELECT kind, transport, local_address FROM gateway_meta WHERE peer_id = ?').get(peerId);
    if (!meta) return;
    const { isUsableLocalAddress } = require('./gatewayEndpoint');
    let next = null;
    if (typeof raw === 'string' && raw.length <= 45 && isUsableLocalAddress(raw.trim())) next = raw.trim().toLowerCase();
    if ((meta.local_address || null) === next) return;
    db.prepare('UPDATE gateway_meta SET local_address = ? WHERE peer_id = ?').run(next, peerId);
    if (meta.transport === 'local') {
      logger.info({ peerId, local_address: next }, 'Local address of a container gateway changed — rebuilding the Caddy config');
      require('./caddySync').requestCaddySync().catch((err) => logger.warn({ err: err.message, peerId }, 'Caddy sync after a local address change failed'));
    }
  } catch (err) {
    logger.debug({ err: err.message, peerId }, 'container heartbeat fields not recorded');
  }
}

/** Container fields of the stored heartbeat → { profile, transport, networks, capabilities }. */
function containerTelemetry(lastHealth) {
  let h = lastHealth;
  if (typeof h === 'string') { try { h = JSON.parse(h); } catch { h = null; } }
  const b = h && typeof h === 'object' ? h : {};
  const tel = b.telemetry && typeof b.telemetry === 'object' ? b.telemetry : {};
  const pick = (k) => (b[k] !== undefined ? b[k] : tel[k]);
  const strList = (v, max) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.length <= 128).slice(0, max) : []);
  return {
    profile: typeof pick('profile') === 'string' ? pick('profile').slice(0, 32) : null,
    transport: typeof pick('transport') === 'string' ? pick('transport').slice(0, 16) : null,
    networks: strList(pick('networks'), 64),
    capabilities: strList(pick('capabilities'), 64),
    version: typeof tel.gateway_version === 'string' ? tel.gateway_version : (typeof b.version === 'string' ? b.version : null),
  };
}

function handleHeartbeat(peerId, health) {
  const db = getDb();
  const now = Date.now();
  db.prepare(`
    UPDATE gateway_meta
    SET last_seen_at = ?, last_health = ?, first_seen_at = COALESCE(first_seen_at, ?)
    WHERE peer_id = ?
  `).run(now, JSON.stringify(health || {}), now, peerId);
  require('./gatewayUpdateReport').onHeartbeat(peerId, health && health.telemetry);

  const sm = _getSm(peerId);
  const prevStatus = sm.status;
  const healthy = _isHeartbeatHealthy(health);
  // direct: the gateway's own word — a healthy one ends 'offline' at once
  sm.recordHeartbeat(healthy, { direct: true });

  if (sm.status !== prevStatus) {
    _onStatusTransition(peerId, prevStatus, sm.status, health);
  }
  // it answers (healthy or not): its routes are no case for the offline page
  _setOfflinePage(peerId, false);

  // A gateway on the server's host appeared or went since the last Caddy
  // config (gatewayColocation.js): its TCP/UDP routes are dialled differently.
  try {
    const me = db.prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(peerId);
    if (me && require('./gatewayColocation').changedSinceBuild(me.allowed_ips)) {
      logger.info({ peerId }, 'Gateway on this host appeared or went — rebuilding the Caddy config for its TCP/UDP routes');
      require('./caddySync').requestCaddySync().catch((err) => logger.warn({ err: err.message, peerId }, 'Caddy sync for a gateway on this host failed'));
    }
  } catch (err) { logger.debug({ err: err.message, peerId }, 'gateway co-location check failed'); }

  // it keeps going away and coming back: one notice per episode (gatewayFlap.js)
  require('./gatewayFlap').onHeartbeat(peerId, Date.now(), sm.status !== 'offline');
}

// ─── Offline page of a gateway in no pool ─────────────────────────────
// The routes of these gateways serve the offline page (caddyConfig:
// route.gateway_offline, templates/gateway-offline.njk) while the gateway is
// away: on when the sliding window says 'offline' and a probe of the server
// fails, off with the first heartbeat (or when the window is back online).
// Pool members never get here: gatewayHealth moves their routes to a sibling.
//
// It used to be a partial PATCH of the route's handlers on the window's
// transitions. That kept the page for the window's five-minute cooldown after
// the gateway was back, and the restoring PATCH carried the bare word `revert`,
// which the Caddy admin API refuses as a body (not JSON) — the page then stayed
// until the next full sync. Now the set below is the state, buildCaddyConfig
// reads it, and a change asks for one coalesced sync like every other change
// of the routing.
const _offlinePage = new Set(); // peerId

function _inPool(peerId) {
  // Late-require to avoid circular import at module-load.
  try {
    return require('./gatewayPool').isPeerInAnyPool(peerId);
  } catch (err) {
    // Logged at warn so a broken gatewayPool module doesn't silently
    // route every pool-member peer through the legacy path.
    logger.warn({ err: err.message, peerId }, 'gatewayPool require failed in legacy transition path; falling through to legacy');
    return false;
  }
}

function _setOfflinePage(peerId, on) {
  const want = !!on && !_inPool(peerId);
  if (want === _offlinePage.has(peerId)) return false;
  if (want) _offlinePage.add(peerId); else _offlinePage.delete(peerId);
  logger.info({ peerId, offline: want }, want ? 'Gateway away — its routes show the offline page' : 'Gateway answers again — offline page taken back');
  try {
    require('./caddySync').requestCaddySync().catch((err) => logger.warn({ err: err.message, peerId }, 'Caddy sync for the gateway offline page failed'));
  } catch (err) {
    logger.debug({ err: err.message }, 'caddy sync not available');
  }
  return true;
}

/** Gateways (in no pool) whose routes serve the offline page right now — for buildCaddyConfig. */
function offlinePagePeerIds() {
  const out = new Set();
  // a gateway that joined a pool in the meantime: its routes are the pool's business now
  for (const id of _offlinePage) if (!_inPool(id)) out.add(id);
  return out;
}

function _onStatusTransition(peerId, from, to, health) {
  // counted for every gateway, in a pool or not ('unknown' = the server just started)
  if (from !== 'unknown') require('./gatewayFlap').noteChange(peerId, to === 'offline' ? 'down' : 'up');

  // Pool-member peers are managed by the new gatewayHealth.evaluatePeer
  // system (threshold-based, with pool-specific cooldown). Skip the
  // legacy sliding-window transition path entirely for them — otherwise
  // we get double Caddy renders and duplicate activity-log/webhook events.
  if (_inPool(peerId)) return;

  const peer = getDb().prepare('SELECT name FROM peers WHERE id=?').get(peerId);
  const peerName = peer ? peer.name : `peer-${peerId}`;

  const liveState = require('./gatewayLiveState');
  if (to === 'offline') {
    // An update GateControl asked for is under way: hold the alarm back
    // (gatewayHealth logs the expected restart; gatewayLiveState sends it late
    // when the gateway does not come back in time). The Caddy patch above runs
    // either way.
    if (liveState.restartExpectedFor(peerId)) {
      liveState.holdAlarm(peerId, 'legacy');
      return;
    }
    // It keeps going away and coming back: people know (gatewayFlap.js). The
    // log and the webhooks get it; releaseHeldAlarms sends the alarm when the
    // gateway stays away.
    if (require('./gatewayFlap').isActive(peerId)) {
      liveState.holdAlarm(peerId, 'legacy');
      activity.log('gateway_offline', `Gateway ${peerName} went offline`, {
        source: 'system', severity: 'warning', quiet: true,
        details: { peer_id: peerId, peer_name: peerName, last_health: health, flapping: true },
      });
      _offlineWebhook(peerId, peerName, health);
      return;
    }
    _sendLegacyOfflineAlarm(peerId, peerName, health, false);
  } else if (to === 'online') {
    // back from an expected restart whose alarm was held: no "back online" alarm
    if (liveState.takeHeldAlarm(peerId, 'legacy') != null) {
      if (require('./gatewayFlap').isActive(peerId)) {
        activity.log('gateway_recovered', `Gateway ${peerName} is back online`, {
          source: 'system', severity: 'info', quiet: true, details: { peer_id: peerId, peer_name: peerName, flapping: true },
        });
        _recoveredWebhook(peerId, peerName);
      }
      return;
    }
    activity.log('gateway_recovered', `Gateway ${peerName} is back online`, {
      source: 'system',
      severity: 'info',
      details: { peer_id: peerId, peer_name: peerName },
    });
    _recoveredWebhook(peerId, peerName);
  }
}

function _recoveredWebhook(peerId, peerName) {
  try {
    if (typeof webhook.notify === 'function') {
      webhook.notify('gateway.recovered', { peer_id: peerId, peer_name: peerName }).catch((err) => { logger.debug({ err: err.message, peerId }, 'gateway recovered webhook failed'); });
    }
  } catch (err) { logger.warn({ err: err.message, peerId }, 'gateway recovered webhook failed'); }
}

function _offlineWebhook(peerId, peerName, health) {
  try {
    if (typeof webhook.notify === 'function') {
      webhook.notify('gateway.offline', { peer_id: peerId, peer_name: peerName, health }).catch((err) => { logger.debug({ err: err.message, peerId }, 'gateway offline webhook failed'); });
    }
  } catch (err) { logger.warn({ err: err.message, peerId }, 'gateway offline webhook failed'); }
}

/** late: false | 'update' | 'flap' — why the alarm waited */
function _sendLegacyOfflineAlarm(peerId, peerName, health, late) {
  const why = late === 'flap' ? ' and stays away' : late ? ' (did not come back after its update)' : '';
  activity.log('gateway_offline', `Gateway ${peerName} went offline${why}`, {
    source: 'system',
    severity: 'warning',
    details: { peer_id: peerId, peer_name: peerName, last_health: health, ...(late === 'flap' ? { after_flapping: true } : late ? { after_update: true } : {}) },
  });
  _offlineWebhook(peerId, peerName, health);
}

/**
 * A legacy offline alarm held for an expected restart that is over without
 * the gateway coming back (gatewayHealth.releaseHeldAlarms). Sent only when the
 * sliding window still says offline — after a server restart it starts from
 * 'unknown' and raises its own alarm when it gets there.
 */
function _releaseLegacyOfflineAlarm(peerId, why = 'update') {
  if (_getSm(peerId).status !== 'offline') return false;
  const peer = getDb().prepare('SELECT name FROM peers WHERE id=?').get(peerId);
  const row = getDb().prepare('SELECT last_health FROM gateway_meta WHERE peer_id=?').get(peerId);
  let health = null; try { health = row && row.last_health ? JSON.parse(row.last_health) : null; } catch { health = null; }
  _sendLegacyOfflineAlarm(peerId, peer ? peer.name : `peer-${peerId}`, health, why);
  return true;
}

/** Store where a gateway runs (assistant: a gateway created before it gets one on "Einrichtung fortsetzen"). */
function setPlatform(peerId, platform) {
  const p = normalizePlatform(platform);
  if (!p) throw new Error('invalid_platform');
  const r = getDb().prepare('UPDATE gateway_meta SET platform = ? WHERE peer_id = ?').run(p, peerId);
  return r.changes > 0;
}

function getHealthStatus(peerId) {
  return _getSm(peerId).status;
}

// Testing helpers — not for production use
function _forceCooldownExhaustedForTest(peerId) {
  const sm = _getSm(peerId);
  sm._lastTransitionAt = Date.now() - 10 * 60 * 1000;
}

function _resetSmCacheForTest() {
  _smCache.clear();
  _offlinePage.clear();
}

/**
 * Record traffic counters reported by a Gateway. Stores latest snapshot in
 * gateway_meta.last_health JSON. Historisierung erfolgt später über peerStatus.
 */
function recordTrafficSnapshot(peerId, { rx_bytes, tx_bytes, active_connections }) {
  const db = getDb();
  const existing = db.prepare('SELECT last_health FROM gateway_meta WHERE peer_id=?').get(peerId);
  const health = existing && existing.last_health ? JSON.parse(existing.last_health) : {};
  health.rx_bytes = rx_bytes;
  health.tx_bytes = tx_bytes;
  health.active_connections = active_connections;
  health.traffic_updated_at = Date.now();
  db.prepare('UPDATE gateway_meta SET last_health=? WHERE peer_id=?').run(JSON.stringify(health), peerId);
}

/**
 * Best-effort push to notify a Gateway that its config changed.
 * Gateway will pull fresh config on receipt (debounced 500ms).
 * Failures are logged but NOT retried aggressively — next Gateway poll covers it.
 */
async function notifyConfigChanged(peerId) {
  const db = getDb();
  const row = db.prepare(`
    SELECT p.allowed_ips, gm.transport, gm.endpoint_host, gm.endpoint_port, gm.local_address, gm.api_port, gm.push_token_encrypted
    FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id
    WHERE gm.peer_id = ?
  `).get(peerId);
  if (!row) return;

  const pushToken = _decryptPushToken(row.push_token_encrypted, peerId);
  if (!pushToken) return;
  const conn = _mgmtConn(row);

  await new Promise((resolve) => {
    const req = conn.request({
      path: '/api/config-changed',
      method: 'POST',
      timeout: 2000,
      headers: {
        'X-Gateway-Token': pushToken,
        'Content-Length': 0,
      },
    }, (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('error', (err) => {
      logger.warn({ err: err.message, peerId }, 'Gateway push failed (best-effort)');
      resolve();
    });
    req.on('timeout', () => { req.destroy(); resolve(); });
    req.end();
  });
}

/**
 * Push a WoL trigger to a Gateway, which will send the magic packet on LAN.
 * Returns the Gateway's response body ({ success, elapsed_ms }) or null on error.
 */
async function notifyWol(peerId, { mac, lan_host, timeout_ms = 60000 }) {
  const db = getDb();
  const row = db.prepare(`
    SELECT p.allowed_ips, gm.transport, gm.endpoint_host, gm.endpoint_port, gm.local_address, gm.api_port, gm.push_token_encrypted
    FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id
    WHERE gm.peer_id = ?
  `).get(peerId);
  if (!row) return null;

  const pushToken = _decryptPushToken(row.push_token_encrypted, peerId);
  if (!pushToken) return null;
  const conn = _mgmtConn(row);
  const payload = JSON.stringify({ mac, lan_host, timeout_ms });

  return new Promise((resolve) => {
    const req = conn.request({
      path: '/api/wol',
      method: 'POST',
      timeout: timeout_ms + 5000,
      headers: {
        'X-Gateway-Token': pushToken,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
    });
    req.on('error', (err) => {
      logger.warn({ err: err.message, peerId, mac }, 'Gateway WoL trigger failed');
      resolve(null);
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end(payload);
  });
}

/**
 * Push a LAN scan command to a Gateway over the tunnel.
 * Returns the Gateway's response body or null on error.
 */
async function notifyLanScan(peerId, { request_id, subnets, category_mode, categories, active_scan, timeout_ms = 45000 }) {
  const db = getDb();
  const row = db.prepare(`
    SELECT p.allowed_ips, gm.transport, gm.endpoint_host, gm.endpoint_port, gm.local_address, gm.api_port, gm.push_token_encrypted
    FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id
    WHERE gm.peer_id = ?
  `).get(peerId);
  if (!row) return null;
  const pushToken = _decryptPushToken(row.push_token_encrypted, peerId);
  if (!pushToken) return null;
  const conn = _mgmtConn(row);
  const payload = JSON.stringify({ request_id, subnets, category_mode, categories, active_scan, timeout_ms });
  return new Promise((resolve) => {
    const req = conn.request({
      path: '/api/lan-scan', method: 'POST', timeout: 7000,
      headers: { 'X-Gateway-Token': pushToken, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      let body = ''; res.on('data', c => body += c);
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    });
    req.on('error', (err) => { logger.warn({ err: err.message, peerId }, 'Gateway lan-scan trigger failed'); resolve(null); });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end(payload);
  });
}

/**
 * POST a management call to a gateway over the tunnel (phase 3a: "Jetzt
 * scannen" → /api/netwatch/scan, "Jetzt messen" → /api/inetq/speedtest),
 * X-Gateway-Token like the other calls. → { status, body } or null when the
 * gateway cannot be reached (no token, network error, timeout).
 */
/** Management call: POST JSON to the gateway's API (tunnel, X-Gateway-Token) → { status, body } or null. maxBytes: the answer kept (16 KB). */
async function mgmtCall(peerId, path, payload = {}, timeoutMs = 7000, { maxBytes = 16384 } = {}) {
  const db = getDb();
  const row = db.prepare(`
    SELECT p.allowed_ips, gm.transport, gm.endpoint_host, gm.endpoint_port, gm.local_address, gm.api_port, gm.push_token_encrypted
    FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id
    WHERE gm.peer_id = ?
  `).get(peerId);
  if (!row) return null;
  const pushToken = _decryptPushToken(row.push_token_encrypted, peerId);
  if (!pushToken) return null;
  const conn = _mgmtConn(row);
  const data = JSON.stringify(payload || {});
  return new Promise((resolve) => {
    const req = conn.request({
      path, method: 'POST', timeout: timeoutMs,
      headers: { 'X-Gateway-Token': pushToken, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < maxBytes) body += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(body); } catch { j = null; } resolve({ status: res.statusCode, body: j }); });
    });
    req.on('error', (err) => { logger.warn({ err: err.message, peerId, path }, 'Gateway management call failed'); resolve(null); });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end(data);
  });
}

/**
 * A streamed management call (phase 3c, step 3 — the local AI, the gateway's
 * docs/local-ai.md): POST JSON, the answer is NDJSON, one object per line to
 * onLine. Long answers (CPU inference takes minutes) are fine as long as lines
 * keep coming: idleMs without a line, totalMs overall, connectMs to connect
 * (a gateway that is offline fails fast). A gateway that answers anything but
 * 200 gives { status, body } (JSON, ≤ 16 KB). Never follows a redirect, never
 * leaves the gateway's tunnel address.
 * → { status, body? }; rejects with code unreachable | timeout | too_large | bad_response | aborted.
 */
function mgmtStream(peerId, path, payload, { totalMs = 600000, idleMs = 120000, connectMs = 5000, maxBytes = 2 * 1024 * 1024, onLine, signal } = {}) {
  const fail = (code, message) => Object.assign(new Error(message || code), { code });
  const row = getDb().prepare(`
    SELECT p.allowed_ips, gm.transport, gm.endpoint_host, gm.endpoint_port, gm.local_address, gm.api_port, gm.push_token_encrypted
    FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id
    WHERE gm.peer_id = ?
  `).get(peerId);
  if (!row) return Promise.reject(fail('unreachable', 'not a gateway'));
  const pushToken = _decryptPushToken(row.push_token_encrypted, peerId);
  if (!pushToken) return Promise.reject(fail('unreachable', 'no gateway token'));
  const conn = _mgmtConn(row);
  const data = JSON.stringify(payload || {});
  return new Promise((resolve, reject) => {
    let done = false;
    let idle = null;
    const timers = [];
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      clearTimeout(idle);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(v);
    };
    const stop = (code, message) => { req.destroy(); finish(reject, fail(code, message)); };
    const kick = () => { clearTimeout(idle); idle = setTimeout(() => stop('timeout', 'no progress from the gateway'), idleMs); };
    const req = conn.request({
      path, method: 'POST', agent: false,
      headers: { 'X-Gateway-Token': pushToken, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Accept: 'application/x-ndjson' },
    }, (res) => {
      if (res.statusCode !== 200) {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (body.length < 16384) body += c; });
        res.on('end', () => { let j = null; try { j = JSON.parse(body); } catch { j = null; } finish(resolve, { status: res.statusCode, body: j }); });
        res.on('error', () => finish(reject, fail('unreachable', 'gateway connection lost')));
        return;
      }
      let size = 0;
      let buf = '';
      res.setEncoding('utf8');
      kick();
      const line = (l) => {
        const t = l.trim();
        if (!t) return;
        let o;
        try { o = JSON.parse(t); } catch { throw fail('bad_response', 'the gateway sent no JSON line'); }
        if (o && typeof o === 'object') onLine(o);
      };
      res.on('data', (c) => {
        if (done) return;
        size += Buffer.byteLength(c);
        if (size > maxBytes) { stop('too_large', 'answer too large'); return; }
        kick();
        buf += c;
        let i;
        try {
          while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); line(l); }
        } catch (e) { req.destroy(); finish(reject, e.code ? e : fail('bad_response', e.message)); }
      });
      res.on('end', () => {
        if (done) return;
        try { line(buf); } catch (e) { finish(reject, e.code ? e : fail('bad_response', e.message)); return; }
        finish(resolve, { status: 200 });
      });
      res.on('error', () => finish(reject, fail('unreachable', 'gateway connection lost')));
    });
    timers.push(setTimeout(() => stop('timeout', 'the gateway did not answer in time'), totalMs));
    req.on('socket', (sock) => {
      if (!sock.connecting) return;
      const t = setTimeout(() => stop('unreachable', 'the gateway does not answer'), connectMs);
      timers.push(t);
      sock.once('connect', () => clearTimeout(t));
    });
    const onAbort = () => stop('aborted', 'aborted');
    if (signal) { if (signal.aborted) { onAbort(); return; } signal.addEventListener('abort', onAbort, { once: true }); }
    req.on('error', (err) => { logger.debug({ err: err.message, peerId, path }, 'Gateway stream call failed'); finish(reject, fail('unreachable', 'the gateway does not answer')); });
    req.end(data);
  });
}

/**
 * A raw management request (phase 3c, step 4 — the cameras, the gateway's docs/cameras.md §3):
 * GET or POST to the gateway's API over the tunnel; resolves with the answer stream (http.IncomingMessage)
 * as soon as the headers are there — the caller buffers it (mgmtBinary) or pipes it on (live video, clips)
 * and must consume or destroy it. Never follows a redirect, never leaves the gateway's tunnel address.
 * opts: { method, body (JSON), headers (only Range / Accept), connectMs, headerMs, signal }.
 * Rejects with code unreachable | timeout | aborted.
 */
function mgmtRequest(peerId, path, { method = 'GET', body = null, headers = {}, connectMs = 5000, headerMs = 15000, signal } = {}) {
  const fail = (code, message) => Object.assign(new Error(message || code), { code });
  const row = getDb().prepare(`
    SELECT p.allowed_ips, gm.transport, gm.endpoint_host, gm.endpoint_port, gm.local_address, gm.api_port, gm.push_token_encrypted
    FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id
    WHERE gm.peer_id = ?
  `).get(peerId);
  if (!row) return Promise.reject(fail('unreachable', 'not a gateway'));
  const pushToken = _decryptPushToken(row.push_token_encrypted, peerId);
  if (!pushToken) return Promise.reject(fail('unreachable', 'no gateway token'));
  const conn = _mgmtConn(row);
  const data = body == null ? null : JSON.stringify(body);
  const extra = {};
  if (typeof headers.range === 'string' && /^bytes=\d*-\d*$/.test(headers.range)) extra.Range = headers.range;
  return new Promise((resolve, reject) => {
    let done = false;
    const timers = [];
    const finish = (fn, v) => { if (done) return; done = true; for (const t of timers) clearTimeout(t); fn(v); };
    const req = conn.request({
      path, method, agent: false,
      headers: { 'X-Gateway-Token': pushToken, ...extra, ...(data != null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, (res) => finish(resolve, res));
    timers.push(setTimeout(() => { req.destroy(); finish(reject, fail('timeout', 'the gateway did not answer in time')); }, headerMs));
    req.on('socket', (sock) => {
      if (!sock.connecting) return;
      const t = setTimeout(() => { req.destroy(); finish(reject, fail('unreachable', 'the gateway does not answer')); }, connectMs);
      timers.push(t);
      sock.once('connect', () => clearTimeout(t));
    });
    if (signal) {
      if (signal.aborted) { req.destroy(); finish(reject, fail('aborted')); return; }
      signal.addEventListener('abort', () => { req.destroy(); finish(reject, fail('aborted')); }, { once: true });
    }
    req.on('error', (err) => { logger.debug({ err: err.message, peerId, path }, 'Gateway request failed'); finish(reject, fail('unreachable', 'the gateway does not answer')); });
    req.end(data == null ? undefined : data);
  });
}

/** mgmtRequest buffered: → { status, type, headers, body (Buffer) }; rejects with too_large over maxBytes. */
async function mgmtBinary(peerId, path, opts = {}) {
  const { maxBytes = 4 * 1024 * 1024, totalMs = 20000 } = opts;
  const res = await mgmtRequest(peerId, path, opts);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    const t = setTimeout(() => { res.destroy(); reject(Object.assign(new Error('timeout'), { code: 'timeout' })); }, totalMs);
    res.on('data', (c) => {
      n += c.length;
      if (n > maxBytes) { clearTimeout(t); res.destroy(); reject(Object.assign(new Error('answer too large'), { code: 'too_large' })); return; }
      chunks.push(c);
    });
    res.on('end', () => { clearTimeout(t); resolve({ status: res.statusCode, type: String(res.headers['content-type'] || ''), headers: res.headers, body: Buffer.concat(chunks) }); });
    res.on('error', () => { clearTimeout(t); reject(Object.assign(new Error('gateway connection lost'), { code: 'unreachable' })); });
  });
}

/**
 * Ask a gateway to TCP-probe a target host:port inside its physical LAN.
 * Returns the parsed gateway response (with `probed_target` + `probe_result`)
 * or null on any failure. Used by rdpMonitor for true end-to-end health of
 * gateway-mode RDP routes (the local L4 listener cannot tell a dead host
 * from a live one).
 */
async function probeGatewayTarget(peerId, host, port) {
  const db = getDb();
  const row = db.prepare(`
    SELECT p.allowed_ips, gm.transport, gm.endpoint_host, gm.endpoint_port, gm.local_address, gm.api_port, gm.push_token_encrypted
    FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id
    WHERE gm.peer_id = ?
  `).get(peerId);
  if (!row) return null;
  const pushToken = _decryptPushToken(row.push_token_encrypted, peerId);
  if (!pushToken) return null;
  const conn = _mgmtConn(row);
  const payload = JSON.stringify({ host, port });
  return new Promise((resolve) => {
    const req = conn.request({
      path: '/api/probe', method: 'POST', timeout: 5000,
      headers: { 'X-Gateway-Token': pushToken, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      let body = ''; res.on('data', c => body += c);
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    });
    req.on('error', (err) => { logger.warn({ err: err.message, peerId }, 'Gateway probe failed'); resolve(null); });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end(payload);
  });
}

/**
 * Get the LAN discovery settings for a gateway peer.
 * Returns the parsed settings object or null if not found.
 */
function getDiscoverySettings(peerId) {
  const db = getDb();
  const r = db.prepare(`SELECT discovery_enabled, discovery_active_scan, discovery_subnets, discovery_category_mode, discovery_categories FROM gateway_meta WHERE peer_id=?`).get(peerId);
  if (!r) return null;
  const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
  return {
    enabled: r.discovery_enabled, active_scan: r.discovery_active_scan,
    subnets: parse(r.discovery_subnets) || [],
    category_mode: r.discovery_category_mode || 'include',
    categories: parse(r.discovery_categories) || [],
  };
}

/**
 * Persist LAN discovery settings for a gateway peer.
 */
function setDiscoverySettings(peerId, { enabled, active_scan, subnets, category_mode, categories }) {
  const db = getDb();
  db.prepare(`UPDATE gateway_meta SET discovery_enabled=?, discovery_active_scan=?, discovery_subnets=?, discovery_category_mode=?, discovery_categories=? WHERE peer_id=?`)
    .run(enabled ? 1 : 0, active_scan ? 1 : 0, JSON.stringify(subnets || []), category_mode === 'exclude' ? 'exclude' : 'include', JSON.stringify(categories || []), peerId);
}

/**
 * Build the gateway.env file content from peer data + tokens.
 * Shared helper used by createGateway (on initial creation) and
 * rotateGatewayTokens (on re-pairing).
 */
/**
 * Get the server's own WireGuard public key.
 * Tries (in order):
 *   1. Env GC_WG_SERVER_PUBLIC_KEY (explicit override)
 *   2. `wg show <interface> public-key` via execFileSync (runtime, most accurate)
 *   3. Empty string (causes Gateway bootstrap to reject — deliberate fail-loud)
 */
function _getServerWgPublicKey() {
  if (process.env.GC_WG_SERVER_PUBLIC_KEY) return process.env.GC_WG_SERVER_PUBLIC_KEY.trim();
  try {
    const { execFileSync } = require('node:child_process');
    const iface = (process.env.GC_WG_INTERFACE || 'wg0').replace(/[^a-zA-Z0-9_-]/g, '');
    const key = execFileSync('wg', ['show', iface, 'public-key'], { encoding: 'utf8', timeout: 3000 }).trim();
    if (key) return key;
  } catch (e) {
    logger.warn({ err: e.message }, 'Could not get server WireGuard public key via wg command');
  }
  return '';
}

/**
 * Get the server's WireGuard endpoint (host:port) for peer config.
 */
function _getServerWgEndpoint() {
  if (process.env.GC_WG_ENDPOINT) return process.env.GC_WG_ENDPOINT.trim();
  const host = process.env.GC_WG_HOST || '';
  const port = process.env.GC_WG_PORT || '51820';
  return host ? `${host}:${port}` : '';
}

// Container port of the direct (mTLS) listener when no endpoint port is known.
const DEFAULT_DIRECT_PORT = 8443;

function buildEnvContent(row, apiToken, pushToken) {
  if (row.kind === 'container') return buildContainerEnvContent(row, apiToken, pushToken);
  const ip = _peerIp(row.allowed_ips);
  const privateKey = row.private_key_encrypted ? decrypt(row.private_key_encrypted) : '';
  const presharedKey = row.preshared_key_encrypted ? decrypt(row.preshared_key_encrypted) : '';
  const lines = [
    `# GateControl Home Gateway — Pairing Config`,
    `# Generated: ${new Date().toISOString()}`,
    `# Peer: ${row.name} (ID: ${row.id})`,
    ``,
    `GC_SERVER_URL=${process.env.GC_BASE_URL || 'https://gatecontrol.example.com'}`,
    `GC_API_TOKEN=${apiToken}`,
    `GC_GATEWAY_TOKEN=${pushToken}`,
    `GC_TUNNEL_IP=${ip}`,
    `GC_PROXY_PORT=${row.proxy_port || 8080}`,
    `GC_API_PORT=${row.api_port}`,
    `GC_HEARTBEAT_INTERVAL_S=30`,
    `GC_POLL_INTERVAL_S=300`,
    ``,
    `# WireGuard config inline`,
    `WG_PRIVATE_KEY=${privateKey}`,
    `WG_PUBLIC_KEY=${row.public_key || ''}`,
    `WG_PRESHARED_KEY=${presharedKey}`,
    `WG_ENDPOINT=${_getServerWgEndpoint()}`,
    `WG_SERVER_PUBLIC_KEY=${_getServerWgPublicKey()}`,
    // Use /32 for both Address and AllowedIPs so the gateway's WG
    // interface doesn't add a blanket 10.8.0.0/24 route. Many gateway
    // hosts already run a regular WireGuard client for the same
    // tunnel (NAS with gatecontrol-client + gatecontrol-gateway side
    // by side) — two /24 routes on the same host cause the kernel to
    // pick the wrong interface for return traffic, and TCP from the
    // server to the gateway's proxy port silently times out. With a
    // /32 route for the server IP, the gateway tunnel is always the
    // most-specific match and always wins the routing lookup.
    `WG_ADDRESS=${ip}/32`,
    `WG_ALLOWED_IPS=10.8.0.1/32`,
    `WG_DNS=10.8.0.1`,
  ];
  return lines.concat(setupExtrasLines(row.setup_extras)).join('\n') + '\n';
}

/**
 * gateway.env of a container gateway (docs/feature-con10er-integration.md §4.3):
 * the keys of the home gateway plus GC_PROFILE=container and GC_TRANSPORT;
 * GC_DIRECT_PORT with `direct`. WireGuard keys and the tunnel IP only with
 * `tunnel` — a direct or local gateway has no WireGuard peer on the server.
 */
function buildContainerEnvContent(row, apiToken, pushToken) {
  const transport = require('./gatewayEndpoint').TRANSPORTS.includes(row.transport) ? row.transport : 'tunnel';
  const lines = [
    `# GateControl Container Gateway (CON10ER) — Pairing Config`,
    `# Generated: ${new Date().toISOString()}`,
    `# Peer: ${row.name} (ID: ${row.id})`,
    ``,
    `GC_SERVER_URL=${process.env.GC_BASE_URL || 'https://gatecontrol.example.com'}`,
    `GC_API_TOKEN=${apiToken}`,
    `GC_GATEWAY_TOKEN=${pushToken}`,
    `GC_PROFILE=container`,
    `GC_TRANSPORT=${transport}`,
    // the name of the gateway for its probe answer (probe.gw.internal, contract §10.3);
    // peer names are [A-Za-z0-9 ._-], nothing that could break the env file
    `GC_GATEWAY_NAME=${String(row.name || '').replace(/[^A-Za-z0-9 ._-]/g, '')}`,
    `GC_PROXY_PORT=${row.proxy_port || 8080}`,
    `GC_API_PORT=${row.api_port}`,
    `GC_HEARTBEAT_INTERVAL_S=30`,
    `GC_POLL_INTERVAL_S=300`,
  ];
  if (transport === 'direct') lines.push(`GC_DIRECT_PORT=${Number(row.endpoint_port) || DEFAULT_DIRECT_PORT}`);
  if (transport === 'tunnel') {
    const ip = _peerIp(row.allowed_ips);
    const privateKey = row.private_key_encrypted ? decrypt(row.private_key_encrypted) : '';
    const presharedKey = row.preshared_key_encrypted ? decrypt(row.preshared_key_encrypted) : '';
    lines.push(
      `GC_TUNNEL_IP=${ip}`,
      ``,
      `# WireGuard config inline`,
      `WG_PRIVATE_KEY=${privateKey}`,
      `WG_PUBLIC_KEY=${row.public_key || ''}`,
      `WG_PRESHARED_KEY=${presharedKey}`,
      `WG_ENDPOINT=${_getServerWgEndpoint()}`,
      `WG_SERVER_PUBLIC_KEY=${_getServerWgPublicKey()}`,
      `WG_ADDRESS=${ip}/32`,
      `WG_ALLOWED_IPS=10.8.0.1/32`,
      `WG_DNS=10.8.0.1`,
    );
  }
  return lines.join('\n') + '\n';
}

// ─── Settings of the assistant for a Pi that pairs by code ────────────────
// A Raspberry Pi with a LAN port is set up without a setup file: server address + setup code on
// its setup page. What step 2 chose beyond that ("Erweitert": host name, time zone, SSH key;
// Zigbee "Aus") is stored here and travels in the gateway.env of the pairing — the Pi image
// (gatecontrol-start) takes it like settings.txt; a settings.txt on the card wins. GC_HOSTNAME is
// the key every gateway already knows; the GC_PI_* keys an older image ignores.

/** Validated → { hostname?, timezone?, ssh_key?, zigbee? } or throws { code: 'invalid', field }. */
function normalizeSetupExtras(input) {
  const kit = require('../../public/js/gateway-kit');
  const o = input && typeof input === 'object' ? input : {};
  const out = {};
  const bad = (field) => { const e = new Error('invalid_setup_extras'); e.code = 'invalid'; e.field = field; throw e; };
  const hostname = String(o.hostname == null ? '' : o.hostname).trim().toLowerCase();
  if (hostname) { if (kit.checkHostname(hostname)) bad('hostname'); out.hostname = hostname; }
  const timezone = String(o.timezone == null ? '' : o.timezone).trim();
  if (timezone) {
    let known = [];
    try { known = Intl.supportedValuesOf('timeZone'); } catch { known = []; }
    if (kit.checkTimezone(timezone, known)) bad('timezone');
    out.timezone = timezone;
  }
  const ssh = String(o.ssh_key == null ? '' : o.ssh_key).trim();
  if (ssh) {
    if (kit.checkSshKey(ssh)) bad('ssh_key');
    // type and key only: the comment is free text and has no use on the Pi
    out.ssh_key = ssh.split(/\s+/).slice(0, 2).join(' ');
  }
  if (o.zigbee != null && o.zigbee !== '') {
    if (o.zigbee !== 'auto' && o.zigbee !== 'off') bad('zigbee');
    if (o.zigbee === 'off') out.zigbee = 'off';
  }
  return out;
}

/** Store (or clear with {}) the settings of a gateway → the stored object. */
function setSetupExtras(peerId, input) {
  const extras = normalizeSetupExtras(input);
  const json = Object.keys(extras).length ? JSON.stringify(extras) : null;
  const r = getDb().prepare('UPDATE gateway_meta SET setup_extras = ? WHERE peer_id = ?').run(json, peerId);
  if (!r.changes) throw new Error('not_a_gateway');
  return extras;
}

function setupExtrasOf(raw) {
  if (!raw) return {};
  try {
    // stored only through setSetupExtras — checked again, a bad row adds nothing
    return normalizeSetupExtras(JSON.parse(raw));
  } catch { return {}; }
}

/** The gateway.env lines of the stored settings ([] without any). */
function setupExtrasLines(raw) {
  const x = setupExtrasOf(raw);
  const lines = [];
  if (x.hostname) lines.push(`GC_HOSTNAME=${x.hostname}`);
  if (x.timezone) lines.push(`GC_PI_TIMEZONE=${x.timezone}`);
  if (x.zigbee) lines.push(`GC_PI_ZIGBEE=${x.zigbee}`);
  if (x.ssh_key) lines.push(`GC_PI_SSH_AUTHORIZED_KEY=${x.ssh_key}`);
  if (!lines.length) return [];
  return ['', '# Einstellungen aus dem Gateway-Assistenten (Raspberry Pi; settings.txt auf der Karte hat Vorrang)'].concat(lines);
}

/**
 * Get the full gateway.env content for an EXISTING gateway with known tokens
 * (used by createGateway to include the env content in its response without
 * a second rotate-step).
 */
function buildEnvForPeer(peerId, apiToken, pushToken) {
  const db = getDb();
  const row = db.prepare(`
    SELECT p.*, gm.api_port, gm.proxy_port, gm.setup_extras, gm.kind, gm.transport, gm.endpoint_port FROM peers p
    JOIN gateway_meta gm ON gm.peer_id = p.id
    WHERE p.id=? AND p.peer_type='gateway'
  `).get(peerId);
  if (!row) throw new Error('not_a_gateway');
  return buildEnvContent(row, apiToken, pushToken);
}

/**
 * Regenerate both api_token and push_token for a gateway. Returns
 * { apiToken, pushToken, envContent } — old tokens are invalidated.
 */
function rotateGatewayTokens(peerId) {
  const db = getDb();
  const row = db.prepare(`
    SELECT p.*, gm.api_port, gm.proxy_port, gm.setup_extras, gm.kind, gm.transport, gm.endpoint_port FROM peers p
    JOIN gateway_meta gm ON gm.peer_id = p.id
    WHERE p.id=? AND p.peer_type='gateway'
  `).get(peerId);
  if (!row) throw new Error('not_a_gateway');

  const { apiToken, apiTokenHash, pushToken, pushTokenEncrypted } = generateTokens();
  db.prepare('UPDATE gateway_meta SET api_token_hash=?, push_token_encrypted=?, needs_repair=0 WHERE peer_id=?')
    .run(apiTokenHash, pushTokenEncrypted, peerId);

  // Security-relevant operation — leave an audit trail, never the token
  // plaintext. Mirrors the peer_created audit entry so post-incident
  // review can see who rotated what and when.
  try {
    const activity = require('./activity');
    activity.log('gateway_tokens_rotated',
      `Gateway tokens rotated for peer "${row.name}"`,
      { source: 'admin', severity: 'warning', details: { peerId, peerName: row.name } });
  } catch (err) { logger.warn({ err: err.message, peerId }, 'activity log write failed (gateway_tokens_rotated)'); }

  const envContent = buildEnvContent(row, apiToken, pushToken);
  return { apiToken, pushToken, envContent };
}

/**
 * Feed a probe result into a gateway's health state machine WITHOUT
 * updating last_seen_at. Unlike handleHeartbeat — which treats the
 * arrival as fresh traffic from the gateway — a probe is initiated by
 * the server and tells us only whether the gateway's TCP port is
 * reachable. Keeping last_seen_at untouched preserves the "gateway is
 * stale" signal that drives the probe in the first place.
 *
 * Used by the gatewayProbe background poller to catch silently-dead
 * gateways (crashed without farewell heartbeat) and to detect recovery
 * before the next real heartbeat arrives.
 */
function recordProbeResult(peerId, healthy) {
  _lastProbe.set(peerId, performance.now());
  const sm = _getSm(peerId);
  const prevStatus = sm.status;
  sm.recordHeartbeat(!!healthy);
  if (sm.status !== prevStatus) {
    _onStatusTransition(peerId, prevStatus, sm.status, null);
  }
  // Offline page: on while the window says offline and the gateway does not
  // answer the probe. A probe that gets through takes it back only together
  // with the window (handleHeartbeat does it with the first heartbeat) — single
  // probes going either way must not reload Caddy every 15 seconds.
  if (sm.status !== 'offline') _setOfflinePage(peerId, false);
  else if (!healthy) _setOfflinePage(peerId, true);
}

// ─── Pairing codes (one-shot bootstrap for install-pve.sh) ────────────

const PAIRING_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes — hardcoded

// 16 hex chars (64 bits) formatted XXXX-XXXX-XXXX-XXXX. Cleartext only,
// hashed before persisting. Capital letters because that's what the
// installer regex expects.
function _generatePairingCodePlaintext() {
  const hex = crypto.randomBytes(8).toString('hex').toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

function _hashPairingCode(code) {
  return crypto.createHash('sha256').update(code).digest('hex');
}

/**
 * Generate a single-active pairing code for a gateway peer. The cleartext
 * code is returned ONCE and never persisted — only its SHA-256 hash hits
 * the DB. Any existing code for this peer is invalidated atomically so
 * "regenerate" really does revoke the old one.
 *
 * Returns the full token in `code@host` form (the installer parses on @
 * to know which server to redeem against).
 */
function createPairingCode(peerId) {
  const db = getDb();
  const peer = db.prepare("SELECT id, name, peer_type FROM peers WHERE id=?").get(peerId);
  if (!peer || peer.peer_type !== 'gateway') throw new Error('not_a_gateway');

  // Single active code per peer — wipe any previous unconsumed entries.
  db.prepare('DELETE FROM gateway_pairing_codes WHERE peer_id=?').run(peerId);

  const code = _generatePairingCodePlaintext();
  const codeHash = _hashPairingCode(code);
  const expiresAt = Date.now() + PAIRING_CODE_TTL_MS;

  db.prepare(`
    INSERT INTO gateway_pairing_codes (code_hash, peer_id, expires_at)
    VALUES (?, ?, ?)
  `).run(codeHash, peerId, expiresAt);

  // Compose the cleartext token with the public hostname suffix so the
  // installer learns where to redeem without a separate prompt.
  const config = require('../../config/default');
  let host;
  try { host = new URL(config.app.baseUrl).host; } catch { host = require('os').hostname(); }
  const token = `${code}@${host}`;
  // The setup page of the gateway (gateway docs/setup-page.md) takes the two
  // parts in separate fields: the address as the admin opens GateControl.
  const server = host;

  try {
    activity.log('gateway_pairing_code_created',
      `Pairing code generated for gateway "${peer.name}"`,
      { source: 'admin', severity: 'info', details: { peerId, peerName: peer.name, expires_at: expiresAt } });
  } catch (err) { logger.warn({ err: err.message, peerId }, 'activity log write failed (gateway_pairing_code_created)'); }

  return { code, token, server, expiresAt };
}

/**
 * "Zugang erneuern": the access of the gateway ends now (tokens rotated, the
 * new ones are thrown away) and a pairing code is issued. The running gateway
 * gets `invalid_token`, opens the code entry of its setup page and redeems
 * the code there — which rotates once more and hands the gateway its new
 * gateway.env. Nothing with access data leaves the server here.
 */
function renewAccess(peerId, { keepPendingKeys = false } = {}) {
  rotateGatewayTokens(peerId);
  // plain "Zugang erneuern": keys still waiting for the gateway are dropped (its old
  // tokens are gone, it can no longer fetch them); "Neu koppeln mit neuen Schlüsseln"
  // (startRekey mode 'pairing') keeps them for redeemPairingCode
  if (!keepPendingKeys) _clearPendingKeys(peerId);
  const { code, server, expiresAt } = createPairingCode(peerId);
  return { code, server, expiresAt };
}

// ─── "Schlüssel erneuern" for a gateway (docs/feature-key-rotation.md) ─────────
// A new key pair + PresharedKey waits in gateway_meta.rekey_* until the gateway
// takes it:
//   'auto'     the gateway fetches it itself (POST /api/v1/gateway/rekey with its API
//              token): it hears `rekey: true` in the config push / config poll / heartbeat
//              answer. Only offered for a gateway that reports it can (heartbeat:
//              telemetry.capabilities contains "rekey" and telemetry.config_writable is
//              true). Not taken within REKEY_TIMEOUT_MS → dropped, the old key stays
//              valid, activity gateway_keys_rotation_expired.
//   'pairing'  fallback "Neu koppeln mit neuen Schlüsseln": renewAccess + setup code;
//              the keys become active when the code is redeemed (redeemPairingCode).

const REKEY_TIMEOUT_MS = Number(process.env.GC_REKEY_TIMEOUT_MS || 15 * 60 * 1000);
const REKEY_CAPABILITY = 'rekey';

function _rekeyError(code) { const err = new Error(code); err.code = code; return err; }

function _clearPendingKeys(peerId) {
  getDb().prepare(`UPDATE gateway_meta SET rekey_public_key = NULL, rekey_private_key_encrypted = NULL,
    rekey_preshared_key_encrypted = NULL, rekey_mode = NULL, rekey_requested_at = NULL WHERE peer_id = ?`).run(peerId);
}

/**
 * Can this gateway fetch new keys itself? From its last heartbeat.
 * → { auto: boolean, reason: 'ok' | 'no_capability' | 'config_readonly' }
 */
function rekeySupport(lastHealth) {
  let health = lastHealth;
  if (typeof health === 'string') { try { health = JSON.parse(health); } catch { health = null; } }
  const t = (health && health.telemetry) || {};
  const caps = Array.isArray(t.capabilities) ? t.capabilities.filter((c) => typeof c === 'string') : [];
  if (!caps.includes(REKEY_CAPABILITY)) return { auto: false, reason: 'no_capability' };
  if (t.config_writable !== true) return { auto: false, reason: 'config_readonly' };
  return { auto: true, reason: 'ok' };
}

function _rekeyRow(peerId) {
  return getDb().prepare(`
    SELECT p.id, p.name, p.peer_type, p.public_key, p.private_key_encrypted, p.preshared_key_encrypted,
           p.keys_rotated_at, p.created_at, p.enabled,
           gm.last_health, gm.last_seen_at, gm.api_token_hash, gm.push_token_encrypted,
           gm.rekey_public_key, gm.rekey_private_key_encrypted, gm.rekey_preshared_key_encrypted,
           gm.rekey_mode, gm.rekey_requested_at, gm.rekey_done_at, gm.rekey_expired_at
    FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id
    WHERE p.id = ? AND p.peer_type = 'gateway'
  `).get(peerId);
}

/** Drop auto keys the gateway did not take in time. → true when it expired now. */
function _expireIfDue(row, now = Date.now()) {
  if (!row || row.rekey_mode !== 'auto' || !row.rekey_public_key || !row.rekey_requested_at) return false;
  if (now - row.rekey_requested_at < REKEY_TIMEOUT_MS) return false;
  const changed = getDb().prepare(`UPDATE gateway_meta SET rekey_public_key = NULL, rekey_private_key_encrypted = NULL,
    rekey_preshared_key_encrypted = NULL, rekey_expired_at = ?
    WHERE peer_id = ? AND rekey_mode = 'auto' AND rekey_requested_at = ?`).run(now, row.id, row.rekey_requested_at).changes;
  if (!changed) return false;
  try {
    activity.log('gateway_keys_rotation_expired',
      `Gateway "${row.name}" did not fetch its new keys within ${Math.round(REKEY_TIMEOUT_MS / 60000)} min — the old key stays valid`,
      { source: 'system', severity: 'warning', details: { peerId: row.id, peerName: row.name, requestedAt: row.rekey_requested_at } });
  } catch (err) { logger.warn({ err: err.message, peerId: row.id }, 'activity log write failed (gateway_keys_rotation_expired)'); }
  logger.warn({ peerId: row.id }, 'Gateway did not fetch its new keys in time — dropped, old key stays valid');
  return true;
}

/** Periodic sweep (src/server.js, every minute). → number of expired rekeys. */
function expireRekeys(now = Date.now()) {
  const rows = getDb().prepare(`SELECT p.id, p.name, gm.rekey_mode, gm.rekey_public_key, gm.rekey_requested_at
    FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id WHERE gm.rekey_mode = 'auto' AND gm.rekey_public_key IS NOT NULL`).all();
  let n = 0;
  for (const r of rows) if (_expireIfDue(r, now)) n++;
  return n;
}

/** Keys wait for THIS gateway to fetch them (config/heartbeat answers carry `rekey: true`). */
function rekeyPending(peerId, now = Date.now()) {
  const row = _rekeyRow(peerId);
  if (!row || row.rekey_mode !== 'auto' || !row.rekey_public_key) return false;
  return !_expireIfDue(row, now);
}

/**
 * State for the dialog and the gateway list. No secret.
 * → { can_auto, reason, mode, state: 'none' | 'pending' | 'pairing' | 'done' | 'expired',
 *     requested_at, expires_at, done_at, expired_at, heartbeat_after_done,
 *     has_preshared_key, keys_created_at, keys_rotated_at }
 */
function rekeyState(peerId, now = Date.now()) {
  let row = _rekeyRow(peerId);
  if (!row) return null;
  if (_expireIfDue(row, now)) row = _rekeyRow(peerId);
  const sup = rekeySupport(row.last_health);
  let state = 'none';
  if (row.rekey_public_key && row.rekey_mode === 'auto') state = 'pending';
  else if (row.rekey_public_key && row.rekey_mode === 'pairing') state = 'pairing';
  else if (row.rekey_done_at && (!row.rekey_expired_at || row.rekey_done_at > row.rekey_expired_at)) state = 'done';
  else if (row.rekey_expired_at) state = 'expired';
  return {
    can_auto: sup.auto,
    reason: sup.reason,
    mode: row.rekey_mode || null,
    state,
    requested_at: row.rekey_requested_at || null,
    expires_at: state === 'pending' && row.rekey_requested_at ? row.rekey_requested_at + REKEY_TIMEOUT_MS : null,
    done_at: row.rekey_done_at || null,
    expired_at: row.rekey_expired_at || null,
    heartbeat_after_done: !!(row.rekey_done_at && row.last_seen_at && row.last_seen_at > row.rekey_done_at),
    has_preshared_key: !!row.preshared_key_encrypted,
    keys_created_at: row.keys_rotated_at || row.created_at || null,
    keys_rotated_at: row.keys_rotated_at || null,
  };
}

/**
 * Admin: start "Schlüssel erneuern" for a gateway.
 *   mode 'auto'     keys wait for the gateway (only when rekeySupport says so,
 *                   else _rekeyError('rekey_unsupported')); push config-changed
 *   mode 'pairing'  keys wait for the setup code: renewAccess (the access ends now)
 *                   → { code, server, expiresAt }; setupCode false: no code, the keys
 *                   wait for the next gateway.env of the file way
 */
async function startRekey(peerId, { mode = 'auto', setupCode = true } = {}) {
  if (mode !== 'auto' && mode !== 'pairing') throw _rekeyError('invalid_mode');
  const row = _rekeyRow(peerId);
  if (!row) throw _rekeyError('not_a_gateway');
  // WireGuard keys exist only with the transport tunnel; a direct/local container
  // gateway renews its certificate itself (POST /api/v1/gateway/cert)
  const tr = getDb().prepare('SELECT transport FROM gateway_meta WHERE peer_id = ?').get(peerId);
  if (tr && tr.transport && tr.transport !== 'tunnel') throw _rekeyError('not_tunnel');
  if (mode === 'auto' && !rekeySupport(row.last_health).auto) throw _rekeyError('rekey_unsupported');
  const keys = await peers.newKeys();
  const now = Date.now();
  getDb().prepare(`UPDATE gateway_meta SET rekey_public_key = ?, rekey_private_key_encrypted = ?, rekey_preshared_key_encrypted = ?,
    rekey_mode = ?, rekey_requested_at = ?, rekey_done_at = NULL, rekey_expired_at = NULL WHERE peer_id = ?`)
    .run(keys.publicKey, encrypt(keys.privateKey), encrypt(keys.presharedKey), mode, now, peerId);
  try {
    activity.log('gateway_keys_rotation_requested',
      `New keys for gateway "${row.name}" ready (${mode === 'auto' ? 'the gateway fetches them' : 'active with the setup code'})`,
      { source: 'admin', severity: 'info', details: { peerId, peerName: row.name, mode, publicKey: peers.keyPrefix(keys.publicKey) } });
  } catch (err) { logger.warn({ err: err.message, peerId }, 'activity log write failed (gateway_keys_rotation_requested)'); }
  // setupCode false: a gateway without a setup page goes the file way (a new gateway.env
  // activates the keys); its access stays until that download
  if (mode === 'pairing' && !setupCode) return { state: rekeyState(peerId) };
  if (mode === 'pairing') return { state: rekeyState(peerId), ...renewAccess(peerId, { keepPendingKeys: true }) };
  // the gateway pulls its config at once and sees `rekey: true`; its config poll covers a lost push
  Promise.resolve(module.exports.notifyConfigChanged(peerId)).catch((err) => logger.debug({ err: err.message, peerId }, 'config-changed push for rekey failed'));
  return { state: rekeyState(peerId) };
}

/**
 * Move waiting keys onto the gateway's peer row (inside a transaction of the caller).
 * → the old peer row values for a rollback.
 */
function _activateKeys(db, row, now) {
  db.prepare(`UPDATE peers SET public_key = ?, private_key_encrypted = ?, preshared_key_encrypted = ?,
    keys_rotated_at = datetime('now'), keys_fetched_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`)
    .run(row.rekey_public_key, row.rekey_private_key_encrypted, row.rekey_preshared_key_encrypted, row.id);
  db.prepare(`UPDATE gateway_meta SET rekey_public_key = NULL, rekey_private_key_encrypted = NULL, rekey_preshared_key_encrypted = NULL,
    rekey_requested_at = NULL, rekey_done_at = ?, rekey_expired_at = NULL WHERE peer_id = ?`).run(now, row.id);
}

function _logKeysRotated(row, via) {
  try {
    activity.log('gateway_keys_rotated',
      `Keys of gateway "${row.name}" renewed (key pair and PresharedKey${via === 'auto' ? ', new access tokens' : ''})`,
      { source: via === 'auto' ? 'system' : 'admin', severity: 'warning',
        details: { peerId: row.id, peerName: row.name, via, publicKey: peers.keyPrefix(row.rekey_public_key), previousPublicKey: peers.keyPrefix(row.public_key) } });
  } catch (err) { logger.warn({ err: err.message, peerId: row.id }, 'activity log write failed (gateway_keys_rotated)'); }
}

/**
 * "Neu koppeln mit neuen Schlüsseln": keys waiting for a new pairing become active
 * now — right before a new gateway.env is built (redeemPairingCode, and the file
 * way: POST /api/v1/peers/:id/gateway-env/rotate, the NAS set-up bundle).
 * Synchronous for its callers; wg0.conf and the removal of the old key follow at
 * once in the background. → true when keys were activated.
 */
function activatePairingKeys(peerId) {
  const waiting = _rekeyRow(peerId);
  if (!waiting || waiting.rekey_mode !== 'pairing' || !waiting.rekey_public_key) return false;
  const db = getDb();
  db.transaction(() => _activateKeys(db, waiting, Date.now()))();
  _logKeysRotated(waiting, 'pairing');
  (async () => {
    await peers.rewriteWgConfig();
    if (waiting.public_key && waiting.public_key !== waiting.rekey_public_key) await require('./wireguard').removePeer(waiting.public_key);
  })().catch((err) => logger.error({ err: err.message, peerId }, 'WireGuard update after activating new gateway keys failed'));
  return true;
}

/**
 * The gateway fetches its waiting keys (POST /api/v1/gateway/rekey, its API token):
 * the keys become active, the tokens are renewed, wg0.conf is written (strict) and
 * the old key leaves the interface. → { envContent } — the whole gateway.env, the
 * same format as the pairing. wg0.conf not writable → everything back as before
 * (_rekeyError('wg_write_failed'), the keys keep waiting).
 */
async function completeRekey(peerId) {
  const db = getDb();
  if (!rekeyPending(peerId)) throw _rekeyError('no_rekey_pending');
  await peers.flushTraffic();
  const row = _rekeyRow(peerId);
  if (!row || row.rekey_mode !== 'auto' || !row.rekey_public_key) throw _rekeyError('no_rekey_pending');
  const { apiToken, apiTokenHash, pushToken, pushTokenEncrypted } = generateTokens();
  const now = Date.now();
  db.transaction(() => {
    _activateKeys(db, row, now);
    db.prepare('UPDATE gateway_meta SET api_token_hash = ?, push_token_encrypted = ?, needs_repair = 0 WHERE peer_id = ?')
      .run(apiTokenHash, pushTokenEncrypted, peerId);
  })();
  try {
    await peers.rewriteWgConfig({ strict: true });
  } catch (err) {
    db.transaction(() => {
      db.prepare(`UPDATE peers SET public_key = ?, private_key_encrypted = ?, preshared_key_encrypted = ?, keys_rotated_at = ?,
        keys_fetched_at = NULL WHERE id = ?`).run(row.public_key, row.private_key_encrypted, row.preshared_key_encrypted, row.keys_rotated_at || null, peerId);
      db.prepare(`UPDATE gateway_meta SET api_token_hash = ?, push_token_encrypted = ?, rekey_public_key = ?, rekey_private_key_encrypted = ?,
        rekey_preshared_key_encrypted = ?, rekey_requested_at = ?, rekey_done_at = NULL WHERE peer_id = ?`)
        .run(row.api_token_hash, row.push_token_encrypted, row.rekey_public_key, row.rekey_private_key_encrypted,
          row.rekey_preshared_key_encrypted, row.rekey_requested_at, peerId);
    })();
    await peers.rewriteWgConfig();
    logger.error({ err: err.message, peerId }, 'Gateway rekey rolled back: WireGuard config could not be written');
    throw _rekeyError('wg_write_failed');
  }
  if (row.public_key && row.public_key !== row.rekey_public_key) {
    try { await require('./wireguard').removePeer(row.public_key); } catch (err) {
      logger.warn({ err: err.message, peerId }, 'removing the old gateway key from the running WireGuard interface failed');
    }
  }
  _logKeysRotated(row, 'auto');
  logger.info({ peerId }, 'Gateway fetched its new keys');
  return { envContent: buildEnvForPeer(peerId, apiToken, pushToken) };
}

/** State of the current pairing code of a gateway (assistant: "geht von selbst weiter"). */
function pairingState(peerId) {
  const row = getDb().prepare('SELECT expires_at, consumed_at FROM gateway_pairing_codes WHERE peer_id=? ORDER BY expires_at DESC LIMIT 1').get(peerId);
  return row ? { expires_at: row.expires_at, consumed_at: row.consumed_at || null } : null;
}

/**
 * Atomically consume a pairing code and rotate the gateway's tokens.
 * Same end result as the dashboard's "Download Config" flow — fresh
 * api/push tokens + freshly-built env content. Caller passes the source
 * IP (from the public endpoint) so the activity log captures who
 * redeemed it.
 *
 * Throws an Error with .code = 'invalid_or_expired' | 'consumed' on any
 * non-success path so callers can distinguish 410 (already used) from
 * 400 (never existed / expired) without leaking which is which to the
 * client — both surface as 400.
 */
function redeemPairingCode(rawCode, sourceIp, { profile = null } = {}) {
  const db = getDb();
  if (typeof rawCode !== 'string' || !/^[A-F0-9]{4}(-[A-F0-9]{4}){3}$/.test(rawCode)) {
    const err = new Error('invalid_format');
    err.code = 'invalid_or_expired';
    throw err;
  }

  const codeHash = _hashPairingCode(rawCode);
  const now = Date.now();

  // `profile: "container"` (CON10ER redeems the code of a container gateway):
  // the code must belong to a container gateway — checked BEFORE the code is
  // consumed, so a mix-up does not burn it. Unknown/expired codes fall through
  // to the generic answer below.
  if (profile != null) {
    const owner = db.prepare(`SELECT gm.kind FROM gateway_pairing_codes c JOIN gateway_meta gm ON gm.peer_id = c.peer_id
      WHERE c.code_hash = ? AND c.consumed_at IS NULL AND c.expires_at > ?`).get(codeHash, now);
    const want = profile === 'container' ? 'container' : 'home';
    if (owner && (owner.kind || 'home') !== want) {
      const err = new Error('profile_mismatch');
      err.code = 'profile_mismatch';
      throw err;
    }
  }

  // Atomic mark-consumed: only succeeds if the code is unconsumed and
  // unexpired. Two concurrent installers redeeming the same code can
  // therefore not both win.
  const update = db.prepare(`
    UPDATE gateway_pairing_codes
    SET consumed_at = ?, consumed_from_ip = ?
    WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > ?
  `).run(now, sourceIp || null, codeHash, now);

  if (update.changes === 0) {
    const err = new Error('not_redeemable');
    err.code = 'invalid_or_expired';
    throw err;
  }

  const row = db.prepare('SELECT peer_id FROM gateway_pairing_codes WHERE code_hash=?').get(codeHash);
  const peerId = row.peer_id;
  const peer = db.prepare('SELECT name FROM peers WHERE id=?').get(peerId);

  // "Neu koppeln mit neuen Schlüsseln": the waiting keys go into the gateway.env below
  activatePairingKeys(peerId);

  // Rotate tokens — same effect as a manual "Download Config" click.
  // The previously running gateway (if any) is forcibly disconnected.
  const { envContent } = rotateGatewayTokens(peerId);

  try {
    activity.log('gateway_pairing_code_redeemed',
      `Pairing code redeemed for gateway "${peer ? peer.name : peerId}"${sourceIp ? ` from ${sourceIp}` : ''}`,
      { source: 'system', severity: 'info', details: { peerId, peerName: peer ? peer.name : null, sourceIp } });
  } catch (err) { logger.warn({ err: err.message, peerId }, 'activity log write failed (gateway_pairing_code_redeemed)'); }

  return { envContent };
}

/**
 * Delete pairing codes whose TTL is in the past. Cheap, can run as a
 * periodic janitor or just opportunistically on each create.
 */
function cleanupExpiredPairingCodes() {
  const db = getDb();
  return db.prepare('DELETE FROM gateway_pairing_codes WHERE expires_at <= ?').run(Date.now()).changes;
}

// Self-check fields the gateway's GET /api/status returns. NOT telemetry/
// hostname/config_hash — those are heartbeat-only and MUST be preserved.
const SELF_CHECK_FIELDS = ['http_proxy_healthy', 'api_healthy', 'tcp_listeners', 'wg_handshake_age_s', 'dns_resolve_ok', 'route_reachability', 'overall_healthy',
  // the listeners of the TCP/UDP routes (l4ListenerNotes) — they explain overall_healthy
  'l4_routes_configured', 'l4_listeners_missing', 'l4_listener_issues', 'l4_listeners_direct',
  // UDP listeners with their counters (gateway with udp-routes, gatecontrol-gateway docs/udp.md)
  'udp_listeners'];

// ─── Gateway self-update lifecycle helpers ────────────────────────────────

const { compareVersions } = require('../utils/version');
const UPDATE_TIMEOUT_MS = Number(process.env.GC_UPDATE_TIMEOUT_MS || 15 * 60 * 1000);

function _normalizeTargetVersion(v) {
  if (v == null) return null;
  const s = String(v).trim().replace(/^v/i, '');
  return s || null;
}

// Pure: derive update lifecycle. Completion matched by request_id (skew-proof);
// timestamps are display-only. The reported version must always parse — an
// `unknown`/unparseable build is never "done".
function _deriveUpdateState(row, telemetry) {
  const rid = row && row.update_request_id;
  if (!rid) return { state: 'idle' };
  const t = telemetry || {};
  const matched = t.last_pull_request_id && t.last_pull_request_id === rid;
  if (matched) {
    const ok = t.last_pull_ok === true;
    const target = row.update_target_version;
    const reported = t.gateway_version;
    const parses = (x) => /^\d+(\.\d+){0,2}$/.test(String(x == null ? '' : x).replace(/^v/i, '').split('-')[0]);
    const versionOk = target
      ? (parses(reported) && parses(target) && compareVersions(reported, target) >= 0)
      : parses(reported);
    if (ok && versionOk) return { state: 'done' };
    return { state: 'failed' };
  }
  if (Date.now() - (row.update_requested_at || 0) > UPDATE_TIMEOUT_MS) return { state: 'unknown' };
  return { state: 'updating' };
}

function markUpdateRequested(peerId, requestId, targetVersion) {
  getDb().prepare(`UPDATE gateway_meta SET update_request_id=?, update_requested_at=?, update_target_version=?, update_failure=NULL WHERE peer_id=?`)
    .run(requestId, Date.now(), _normalizeTargetVersion(targetVersion), peerId);
}

/** Written down before the gateway is told, so that it holds after a restart too. → takes it back: the gateway surely got nothing. */
function beginUpdate(peerId, requestId, targetVersion) {
  const was = getDb().prepare('SELECT update_request_id, update_requested_at, update_target_version, update_failure FROM gateway_meta WHERE peer_id = ?').get(peerId);
  markUpdateRequested(peerId, requestId, targetVersion);
  return () => getDb().prepare('UPDATE gateway_meta SET update_request_id = ?, update_requested_at = ?, update_target_version = ?, update_failure = ? WHERE peer_id = ? AND update_request_id = ?')
    .run(was.update_request_id, was.update_requested_at, was.update_target_version, was.update_failure, peerId, requestId);
}

function _clearUpdateTracking(peerId) {
  getDb().prepare(`UPDATE gateway_meta SET update_request_id=NULL, update_requested_at=NULL, update_target_version=NULL WHERE peer_id=?`).run(peerId);
}

async function notifySelfUpdate(peerId, { request_id, target_version } = {}) {
  const db = getDb();
  // A container gateway is updated by CON10ER (image pinned by digest,
  // docs/feature-con10er-integration.md E8): never pushed from here.
  const kindRow = db.prepare('SELECT kind FROM gateway_meta WHERE peer_id = ?').get(peerId);
  if (kindRow && kindRow.kind === 'container') return { ok: false, skipped: 'managed' };
  const row = db.prepare(`SELECT p.allowed_ips, gm.transport, gm.endpoint_host, gm.endpoint_port, gm.local_address, gm.api_port, gm.push_token_encrypted
    FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id WHERE gm.peer_id = ?`).get(peerId);
  if (!row) return { ok: false };
  const pushToken = _decryptPushToken(row.push_token_encrypted, peerId);
  if (!pushToken) return { ok: false };
  const conn = _mgmtConn(row);
  const payload = JSON.stringify({ request_id, target_version });
  return new Promise((resolve) => {
    let body = '';
    // once there is a connection the gateway may have begun, whether its answer comes or not: `unsure`
    let sent = false;
    const lost = (why) => { logger.warn({ err: why, peerId, unsure: sent }, 'Gateway self-update push failed'); resolve({ ok: false, ...(sent ? { unsure: true } : {}) }); };
    const req = conn.request({
      path: '/api/self-update', method: 'POST', timeout: 5000,
      headers: { 'X-Gateway-Token': pushToken, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      res.on('data', (c) => { body += c; });
      res.on('error', (err) => lost(err.message));
      res.on('close', () => lost('closed')); // after 'end' nobody listens any more
      res.on('end', () => {
        // it has an error of its own: nobody knows how far it got
        if (res.statusCode >= 500) return lost(`http_${res.statusCode}`);
        try { const j = JSON.parse(body); return resolve({ ok: res.statusCode === 200, skipped: j.skipped, queued: j.queued }); } catch { return resolve({ ok: res.statusCode === 200 }); }
      });
    });
    req.on('socket', (x) => { if (!x.connecting) sent = true; else x.once(x.encrypted ? 'secureConnect' : 'connect', () => { sent = true; }); });
    req.on('error', (err) => lost(err.message));
    req.on('timeout', () => { req.destroy(); lost('timeout'); });
    req.end(payload);
  });
}

function _mergeHealth(stored, fresh) {
  const merged = { ...(stored && typeof stored === 'object' ? stored : {}) };
  if (fresh && typeof fresh === 'object') for (const k of SELF_CHECK_FIELDS) if (k in fresh) merged[k] = fresh[k];
  return merged;
}

async function refreshHealth(peerId) {
  const db = getDb();
  const row = db.prepare(`
    SELECT p.allowed_ips, gm.transport, gm.endpoint_host, gm.endpoint_port, gm.local_address, p.peer_type, gm.api_port, gm.push_token_encrypted, gm.last_health
    FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id WHERE gm.peer_id = ?
  `).get(peerId);
  if (!row || row.peer_type !== 'gateway') return null;

  const pushToken = _decryptPushToken(row.push_token_encrypted, peerId);
  if (!pushToken) return null;
  const conn = _mgmtConn(row);
  const fresh = await new Promise((resolve) => {
    let body = '';
    const req = conn.request({ path: '/api/status', method: 'GET', timeout: 5000,
      headers: { 'X-Gateway-Token': pushToken } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return resolve(null); }
      res.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });

  if (!fresh) {
    // Connect failure → counts for the state machine only where the background
    // prober would have looked, too: no heartbeat for its grace time, and not
    // sooner after the last look than it takes. Three failures of five mean
    // „offline“ (alarm, offline page): a few clicks in a row while the gateway
    // was away for a moment used to be enough. The caller surfaces
    // `reachable: false` for immediate UI feedback.
    const { HEARTBEAT_GRACE_MS, PROBE_INTERVAL_MS } = require('./gatewayProbe');
    const last = db.prepare('SELECT last_seen_at FROM gateway_meta WHERE peer_id = ?').get(peerId);
    const silent = !last || !last.last_seen_at || last.last_seen_at < Date.now() - HEARTBEAT_GRACE_MS;
    if (silent && performance.now() - (_lastProbe.get(peerId) ?? -Infinity) >= PROBE_INTERVAL_MS) recordProbeResult(peerId, false);
    return { reachable: false };
  }
  let stored = {};
  try { stored = row.last_health ? JSON.parse(row.last_health) : {}; } catch { stored = {}; }
  const merged = _mergeHealth(stored, fresh);
  db.prepare('UPDATE gateway_meta SET last_health = ?, last_seen_at = ? WHERE peer_id = ?')
    .run(JSON.stringify(merged), Date.now(), peerId);
  recordProbeResult(peerId, true);
  // its API answered with a full status over the tunnel — the way Caddy takes to it
  _setOfflinePage(peerId, false);
  return { reachable: true };
}

module.exports = {
  DEFAULT_API_PORT,
  PLATFORMS,
  normalizePlatform,
  setPlatform,
  setSetupExtras,
  setupExtrasLines,
  createGateway,
  KINDS,
  recordContainerHeartbeat,
  containerTelemetry,
  buildContainerEnvContent,
  getGatewayConfig,
  reserveRoutesFor,
  l4ListenerNotes,
  computeConfigHash,
  hashOfConfig,
  stableJson,
  handleHeartbeat,
  recordProbeResult,
  _isHeartbeatHealthy, // exported for tests
  recordTrafficSnapshot,
  notifyConfigChanged,
  notifyWol,
  notifyLanScan,
  mgmtCall,
  mgmtStatus,
  mgmtStream,
  mgmtRequest,
  mgmtBinary,
  probeGatewayTarget,
  getDiscoverySettings,
  setDiscoverySettings,
  getHealthStatus,
  _releaseLegacyOfflineAlarm,
  rotateGatewayTokens,
  buildEnvForPeer,
  createPairingCode,
  renewAccess,
  REKEY_TIMEOUT_MS,
  rekeySupport,
  rekeyPending,
  rekeyState,
  startRekey,
  completeRekey,
  expireRekeys,
  activatePairingKeys,
  pairingState,
  redeemPairingCode,
  cleanupExpiredPairingCodes,
  _mergeHealth,
  refreshHealth,
  _forceCooldownExhaustedForTest,
  _resetSmCacheForTest,
  _smCache,
  _offlinePage,
  offlinePagePeerIds,
  notifySelfUpdate,
  markUpdateRequested,
  beginUpdate,
  _clearUpdateTracking,
  _deriveUpdateState,
  _normalizeTargetVersion,
  UPDATE_TIMEOUT_MS,
};
