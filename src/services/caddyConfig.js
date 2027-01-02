'use strict';

/**
 * Caddy JSON config builder and sync orchestrator.
 *
 * Internals are split across focused modules:
 *   caddyValidators.js    — string/format validators + defender helpers
 *   caddyAcl.js           — route ACL peer DB helpers
 *   caddyMaintenance.js   — gateway-offline page renderer
 *   caddyRateLimit.js     — rate_limit handler builder
 *   caddyCircuitBreaker.js — circuit-breaker open-state 503 builder
 *   caddyMirror.js        — mirror handler builder
 *   caddyRetry.js         — retry config applier (mutates reverseProxy)
 *   caddyCustomHeaders.js — request/response headers handler builders
 *   caddyBackends.js      — JSON `backends` column → resolved peer IPs
 *   caddyTlsAutomation.js — apps.tls.automation policies (ACME / internal)
 *   caddyAuthSubroute.js  — forward-auth subroute + handler chain
 *   caddyAdminClient.js   — Caddy Admin API client + TLS self-test +
 *                           supervisor restart + partial PATCH helpers
 *
 * This file keeps the monolithic buildCaddyConfig() (~600 lines of
 * route→JSON mapping) and the syncToCaddy() orchestration. Public API
 * (module.exports) is unchanged — all importers keep working.
 */

const { getDb } = require('../db/connection');
const config = require('../../config/default');
const { buildL4Servers, validatePortConflicts } = require('./l4');
const { getAuthForRoute } = require('./routeAuth');
const logger = require('../utils/logger');

const {
  CADDY_PLACEHOLDER_RE,
  hasBraces,
  literal,
  fixedUrl,
  BOT_BLOCKER_RANGES,
  buildDefenderConfig,
  sanitizeStickyCookieName,
} = require('./caddyValidators');
const { buildRateLimitHandler } = require('./caddyRateLimit');
const { buildCircuitBreakerOpenHandler } = require('./caddyCircuitBreaker');
const { buildMirrorHandler } = require('./caddyMirror');
const { applyRetryConfig } = require('./caddyRetry');
const { buildCustomHeaderHandlers, applyResponseHeaders } = require('./caddyCustomHeaders');
const { hstsHeaderValue, hstsOfRoute } = require('./routesValidation');
const { resolveBackends } = require('./caddyBackends');
const { buildTlsAutomation } = require('./caddyTlsAutomation');
const { buildRouteAuthProxy, buildAuthHandlerChain, buildBasicAuthHandler, buildRequestBodyHandler } = require('./caddyAuthSubroute');
const { appProxy, probeServer } = require('./caddyAppUpstream');
const { backendCaPath, mtlsCaPath } = require('./caddyPemFiles');
const { getAclPeers, setAclPeers, aclRanges } = require('./caddyAcl');
const { renderMaintenancePage, unreachableErrorRoute } = require('./caddyMaintenance');
const { renderAccessWindowPage } = require('./caddyAccessWindow');
const { getOwnerId, ownerMarkerRoute, extractOwner, ownershipDecision, MARKER_HOST } = require('./caddyOwner');
const { buildWafHandler, blockErrorRoutes } = require('./waf');
const {
  adminListen,
  caddyApi,
  _caddyApi,
  _persistRuntimeJson,
  _verifyLocalTls,
  _restartCaddyViaSupervisor,
  _managementHost,
} = require('./caddyAdminClient');

const gatewayPool = require('./gatewayPool');
const { isLoopbackHost } = require('../utils/validate');
const gatewayHealth = require('./gatewayHealth');

// HSTS (docs/feature-hsts.md): response header set per HTTPS route with the switch on.
const HSTS_HEADER = 'Strict-Transport-Security';

// Source IP ranges allowed to reach an internal-only route (external_enabled=0).
// Centralised in config.wireguard.internalOnlyRanges (config/default.js) so
// the HTTP gate here and the L4 gate in services/l4.js share a single source
// of truth. Default: VPN subnet only; GC_HUB_PUBLIC_IP appends a /32.
const INTERNAL_ONLY_RANGES = config.wireguard.internalOnlyRanges;

// Request headers that carry credentials and must never reach a Caddy log.
// Caddy itself only redacts Cookie, Set-Cookie, Authorization and
// Proxy-Authorization (caddyhttp.LoggableHTTPHeader); every other header is
// logged verbatim — in the access log AND in the warnings/errors of the
// default log (reverse_proxy "aborting with incomplete response",
// http.log.error), which land in the unrotated container log.
//   • our own: X-Api-Token / X-Api-Key (app and desktop tokens, gc_…),
//     X-Machine-Fingerprint (device binding), X-Gateway-Token (gateway push
//     token), X-Csrf-Token (UI CSRF token), X-Gc-Remote-Ref (a ticket for files
//     of an SSH device), X-Gc-Session (a person signed in on a shared TV),
//     X-Gc-Confirm (the confirmation before a change of the sign-in)
//   • common ones of proxied apps: Csrfpreventiontoken (Proxmox), X-Plex-Token,
//     X-Emby-*/X-Mediabrowser-Token (Jellyfin/Emby), Private-Token (GitLab),
//     X-Vault-Token, …
// Proxy-Authorization is listed although Caddy redacts it already, so the
// redaction does not hinge on Caddy's built-in list.
const SENSITIVE_LOG_HEADERS = [
  'Proxy-Authorization',
  'X-Api-Token',
  'X-Api-Key',
  'X-Machine-Fingerprint',
  'X-Gateway-Token',
  'X-Gc-Remote-Ref',
  'X-Gc-Session',
  'X-Gc-Confirm',
  'X-Csrf-Token',
  'X-Xsrf-Token',
  'X-Csrftoken',
  'Csrfpreventiontoken',
  'X-Auth-Token',
  'X-Access-Token',
  'X-Plex-Token',
  'X-Emby-Token',
  'X-Emby-Authorization',
  'X-Mediabrowser-Token',
  'X-Vault-Token',
  'Private-Token',
  'X-Goog-Api-Key',
  'X-Amz-Security-Token',
];

// Go's textproto.CanonicalMIMEHeaderKey for plain token names: Caddy logs the
// header map under Go's canonical keys and the filter encoder matches the
// field path case-sensitively (x-api-token → X-Api-Token).
function canonicalHeaderKey(name) {
  return String(name).toLowerCase().replace(/(^|-)([a-z])/g, (m, dash, ch) => dash + ch.toUpperCase());
}

// Filter-encoder fields that replace the value of every sensitive request
// header with REDACTED (the header stays visible as present). The path
// request>headers>… is the same in the access log and in the reverse_proxy /
// error log entries (both log caddyhttp.LoggableHTTPRequest as "request").
function sensitiveHeaderLogFields() {
  const fields = {};
  for (const h of SENSITIVE_LOG_HEADERS) {
    fields[`request>headers>${canonicalHeaderKey(h)}`] = { filter: 'replace', value: 'REDACTED' };
  }
  return fields;
}

// Peer ACL that resolves to no device: 0.0.0.0 is never a connection's
// source address, so the route answers nobody (fail closed).
const ACL_NOBODY_RANGE = '0.0.0.0/32';

// Every sync is a full POST /load, and Caddy closes all upgraded connections
// (WebSockets: web terminal, guacamole RDP tunnel) of the replaced config
// immediately — so editing any route dropped every open session. With
// stream_close_delay they live on until the delay expires. Caddy applies the
// delay of the OLD config, so this must be set before the reload happens.
function streamCloseDelay() {
  const delay = config.caddy.streamCloseDelay;
  return delay && delay !== '0' ? { stream_close_delay: delay } : {};
}

// TLS key exchange (services/tlsGroups.js, caddy-plugins/mirror/tlsgroup.go):
// in front of the reverse_proxy to the Node app on the management and portal
// hosts, http.handlers.gc_tls_group sets X-Gc-Tls-Group to the negotiated
// group (and removes a client's copy). Empty without the module in the Caddy
// binary — the config then stays as before.
function tlsGroupHandlers() {
  try {
    const h = require('./tlsGroups').caddyHandler();
    return h ? [h] : [];
  } catch (err) {
    logger.warn({ err: err.message }, 'tls groups: handler unavailable');
    return [];
  }
}

function _peerIp(allowedIps) {
  return (allowedIps || '').split('/')[0].split(',')[0].trim();
}

const { endpointOf, dialOf, caddyTls } = require('./gatewayEndpoint');

/** Endpoint of a route's pinned gateway from the joined target_peer_* columns. */
function gatewayEndpointOfRoute(route, purpose, { gatewayProxyPort = 8080 } = {}) {
  return endpointOf({
    allowed_ips: route.target_peer_allowed_ips,
    transport: route.target_peer_transport,
    endpoint_host: route.target_peer_endpoint_host,
    endpoint_port: route.target_peer_endpoint_port,
    local_address: route.target_peer_local_address,
    proxy_port: route.target_peer_proxy_port || gatewayProxyPort,
  }, purpose, { routeId: route.id, listenPort: route.l4_listen_port });
}

// Resolve a target_pool_id route to its current upstream(s). Peer-pinned
// routes don't go through here — they read target_peer_allowed_ips directly
// in buildCaddyConfig because failover is now done by pivoting
// target_peer_id in the DB (gatewayHealth._onTransition), so the peer at
// route lookup time is always the right one.
function resolveRouteUpstreams(route, options = {}) {
  if (!route.target_pool_id) return { peers: [], outage: true };

  const db = require('../db/connection').getDb();
  let snapshot = gatewayHealth.getSnapshot();
  // export-caddy-config.js builds the boot config before the watchdog has
  // ever ticked, so the in-memory snapshot is empty {}. Without this seed
  // every pool-route would serve a 503 outage page until the first state
  // transition (which may never come if peers were stable at boot).
  if (Object.keys(snapshot).length === 0) {
    const rows = db.prepare('SELECT peer_id, alive FROM gateway_meta').all();
    const seeded = {};
    for (const r of rows) seeded[r.peer_id] = { alive: r.alive === 1 };
    snapshot = seeded;
  }
  const fallbackPort = options.gatewayProxyPort || 8080;

  const peerLookup = db.prepare(`
    SELECT p.id, p.allowed_ips, gm.proxy_port, gm.transport, gm.endpoint_host, gm.endpoint_port, gm.local_address
    FROM peers p
    LEFT JOIN gateway_meta gm ON gm.peer_id = p.id
    WHERE p.id = ?
  `);

  const pool = gatewayPool.getPool(route.target_pool_id);
  if (!pool || !pool.enabled) return { peers: [], outage: true };
  // UDP entry of a pool: only members that forward UDP (services/gatewayUdp.js)
  // — the others have no UDP listener; for the choice they count as down.
  if (route.route_type === 'l4' && route.l4_protocol === 'udp') {
    const udpPeers = new Set(require('./gatewayUdp').poolUdpPeers(route.target_pool_id, db).map(String));
    snapshot = Object.fromEntries(Object.entries(snapshot).map(([id, s]) => [id, udpPeers.has(String(id)) ? s : { ...s, alive: false }]));
  }
  const peerIds = pool.mode === 'failover'
    ? (() => { const id = gatewayPool.resolveActivePeer(route.target_pool_id, snapshot); return id ? [id] : []; })()
    : gatewayPool.resolveActivePeers(route.target_pool_id, snapshot);
  if (peerIds.length === 0) return { peers: [], outage: true };
  // Members are dialled in plain text (one transport per handler): a member
  // with the transport `direct` (mTLS) or without an address is left out.
  const { endpointOf } = require('./gatewayEndpoint');
  const peers = peerIds.map(id => peerLookup.get(id)).filter(Boolean).map((p) => {
    if (!p.transport || p.transport === 'tunnel') return { id: p.id, ip: _peerIp(p.allowed_ips), port: p.proxy_port || fallbackPort };
    const ep = endpointOf({ ...p, proxy_port: p.proxy_port || fallbackPort }, 'http');
    return ep && !ep.tls ? { id: p.id, ip: ep.host, port: ep.port } : null;
  }).filter(Boolean);
  if (peers.length === 0) return { peers: [], outage: true };
  return {
    peers,
    outage: false,
    lb_policy: pool.mode === 'load_balancing' ? pool.lb_policy : null,
    pool,
  };
}

/** "2026-05-04 14:32 UTC" for the offline page of a gateway ('' when it never reported). */
function lastSeenText(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

function buildPoolOutageBlock(route) {
  const pool = route.target_pool_id ? gatewayPool.getPool(route.target_pool_id) : null;
  let defaultBody = 'Service temporarily unavailable. Please try again later.';
  try {
    const i18n = require('../i18n');
    if (typeof i18n.t === 'function') {
      const lang = process.env.GC_DEFAULT_LANG || 'de';
      const translated = i18n.t(lang, 'pool_outage.body');
      if (translated) defaultBody = translated;
    }
  } catch { /* i18n not available — fall back to literal */ }
  const body = pool?.outage_message ? literal(pool.outage_message) : defaultBody;
  return {
    match: [{ host: [route.domain] }],
    handle: [{
      handler: 'static_response',
      status_code: 503,
      headers: { 'Content-Type': ['text/plain; charset=utf-8'] },
      body,
    }],
    terminal: true,
  };
}

// Human-readable schedule for a route's access-window 403 page. Joins the
// schedules of the route's enabled allow-rules so the visitor learns when the
// route is reachable; returns '' when none (e.g. denial is via a block rule or
// the route has no allow-rules). Best-effort — never throws into the builder.
function humanScheduleForRoute(routeId) {
  try {
    const rules = require('./accessRules').listRules('route', routeId);
    return rules
      .filter(r => r.enabled && r.mode === 'allow' && r.schedule)
      .map(r => String(r.schedule).trim())
      .filter(Boolean)
      .join('; ');
  } catch {
    return '';
  }
}

// Resolve the external-block fallback handler for an internal-only route.
// Returns null when no fallback applies (route is external, action 'empty',
// or a misconfigured redirect/custom). The returned handler is served to
// EXTERNAL source IPs only (the caller attaches it as a host-only sibling
// route AFTER the remote_ip-gated content route). Mirrors the static_response
// shape already used for access-window/outage pages (caddyConfig.js:129-138).
function buildExternalBlockHandler(route) {
  if (route.external_enabled) return null;
  const settings = require('./settings');
  let action = route.external_block_action || 'inherit';
  if (action === 'inherit') action = settings.get('route_external_block_action', 'not_found');
  if (action === 'empty') return null;

  if (action === 'redirect') {
    let url = route.external_block_redirect_url;
    if (!url || !String(url).trim()) url = settings.get('route_external_block_redirect_url', '');
    url = url ? String(url).trim() : '';
    if (!url) return null; // misconfigured → behave like today (no fallback)
    // stored before only fixed addresses were taken, or out of a backup: closed as usual, sent nowhere
    if (!fixedUrl(url)) return [{ handler: 'static_response', status_code: 404 }];
    return [{ handler: 'static_response', status_code: 302, headers: { Location: [url] } }];
  }

  if (action === 'custom') {
    let body = route.external_block_body;
    if (!body) body = settings.get('route_external_block_body', '');
    if (!body) return [{ handler: 'static_response', status_code: 404 }]; // empty custom → bare 404
    return [{ handler: 'static_response', status_code: 404, headers: { 'Content-Type': ['text/html; charset=utf-8'] }, body: literal(body) }];
  }

  // not_found (default) — honest empty-body 404
  return [{ handler: 'static_response', status_code: 404 }];
}

// Die Einstellung schlägt die Umgebungsvariable; ist sie leer, gilt weiter
// GC_CADDY_EMAIL. Gleiche Bauform wie effectivePortalHost() (portalConfig.js:33).
// Der Auflöser lebt hier und nicht in caddyTlsAutomation.js — jenes Modul ist
// bewusst importfrei und seine Tests kommen ohne Datenbank aus.
function effectiveAcmeEmail() {
  // settings ist in dieser Datei NICHT auf Modulebene importiert — lokal
  // requiren, genau wie in buildExternalBlockHandler (:167).
  const settings = require('./settings');
  const fromDb = String(settings.get('caddy.acme_email', '') || '').trim();
  if (fromDb && !hasBraces(fromDb)) return fromDb;
  return String((config.caddy && config.caddy.email) || '').trim();
}

// The wildcard of the VPN zone into apps.tls: policy first, `certificates.automate`,
// covered names out of the other policies (a policy left without subjects is
// dropped — an empty subject list would make it a catch-all). → the covered
// names (for skip_certificates). Never throws: without the wildcard the config
// is the one of before.
function applyVpnCertTls(caddyConfig, tlsDomains) {
  let vpn = null;
  try {
    vpn = require('./vpnCert').caddyTls({ email: effectiveAcmeEmail(), acmeCa: config.caddy.acmeCa });
  } catch (err) {
    logger.warn({ err: err.message }, 'vpn cert: policy unavailable');
  }
  if (!vpn) return [];
  const tls = caddyConfig.apps.tls || (caddyConfig.apps.tls = { automation: { policies: [] } });
  if (!tls.automation) tls.automation = { policies: [] };
  const covered = [...new Set(tlsDomains.filter(d => vpn.covers(d)).map(d => String(d).toLowerCase()))];
  const coveredSet = new Set(covered);
  tls.automation.policies = (tls.automation.policies || []).flatMap((p) => {
    if (!Array.isArray(p.subjects)) return [p];
    const subjects = p.subjects.filter(s => !coveredSet.has(String(s).toLowerCase()));
    return subjects.length > 0 ? [{ ...p, subjects }] : [];
  });
  tls.automation.policies.unshift(vpn.policy);
  // the main wildcard, and the device area's while passing on is on (never served by Caddy)
  const automate = (tls.certificates && tls.certificates.automate) || [];
  tls.certificates = { ...(tls.certificates || {}), automate: [...new Set([...automate, ...(vpn.subjects || [vpn.subject])])] };
  return covered;
}

// Host aliases (docs/feature-security-options.md §A): the HTTP route row
// carries its host's alias labels (host_aliases, JSON array or array) and the
// alias mode (host_alias_mode). Alias FQDNs are the labels prefixed to the
// route's own fqdn (`www` on `app.example.com` → `www.app.example.com`).
function aliasLabelsOf(route) {
  const raw = route && route.host_aliases;
  if (!raw) return [];
  let list = raw;
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(l => String(l || '').trim().toLowerCase()).filter(Boolean))];
}

function aliasFqdnsOf(route) {
  if (!route || !route.domain || route.route_type === 'l4') return [];
  const fqdn = String(route.domain).toLowerCase();
  return aliasLabelsOf(route).map(l => `${l}.${fqdn}`);
}

function aliasModeOf(route) {
  return route && route.host_alias_mode === 'serve' ? 'serve' : 'redirect';
}

// mTLS without server-wide strict SNI (docs/feature-security-options.md §F).
// A client could complete the TLS handshake for a host WITHOUT client
// authentication (SNI) and then ask for an mTLS host (Host header) over the
// same connection — past the client-certificate check. Caddy's answer is
// strict_sni_host, but it switches it on for the whole server as soon as one
// policy has client_authentication, which breaks unrelated hosts (IP-based
// clients, connection reuse across names). Instead, one guard per mTLS host:
//   - over TLS, a request for the host whose SNI is not one of its names;
//   - over plain HTTP (a host the TLS guard paused is not redirected), every
//     request except the ACME challenge path;
// gets 421 Misdirected Request before any host route.
function mtlsSniGuardRoute(names) {
  const sni = names.map((n) => String(n).toLowerCase());
  return {
    match: [
      { host: sni, protocol: 'https', not: [{ vars: { '{http.request.tls.server_name}': sni } }] },
      { host: sni, protocol: 'http', not: [{ path: ['/.well-known/acme-challenge/*'] }] },
    ],
    handle: [{ handler: 'static_response', status_code: 421, body: 'Misdirected Request' }],
    terminal: true,
  };
}

/**
 * Build Caddy configuration JSON. Overloaded:
 *   buildCaddyConfig()                   → Query routes from DB
 *   buildCaddyConfig(options)            → Query routes from DB, pass options
 *   buildCaddyConfig(routes, options)    → Use provided routes (for tests)
 */
function buildCaddyConfig(injectedRoutes, options = {}) {
  // Support buildCaddyConfig(options) — single plain-object argument
  if (injectedRoutes && !Array.isArray(injectedRoutes) && typeof injectedRoutes === 'object') {
    options = injectedRoutes;
    injectedRoutes = null;
  }
  const db = getDb();
  const gatewayProxyPort = options.gatewayProxyPort || 8080;
  const isOver = require('./mcp/web').isOver;
  // an address Claude Code made is not served past its end, also right after a backup or a start (docs/feature-mcp.md)
  const routes = (Array.isArray(injectedRoutes) ? injectedRoutes : db.prepare(`
    SELECT r.*, p.allowed_ips, p.name AS peer_name,
           gp.allowed_ips AS target_peer_allowed_ips, gp.name AS target_peer_name,
           gm.proxy_port AS target_peer_proxy_port, gm.last_seen_at AS target_peer_last_seen,
           gm.transport AS target_peer_transport, gm.endpoint_host AS target_peer_endpoint_host,
           gm.endpoint_port AS target_peer_endpoint_port, gm.local_address AS target_peer_local_address,
           gm_home.lan_ip AS home_lan_ip,
           sb.aliases AS host_aliases, sb.alias_mode AS host_alias_mode,
           sb.domain_id AS host_domain_id, d.tls_min_version AS zone_tls_min_version
    FROM routes r
    LEFT JOIN peers p ON r.peer_id = p.id
    LEFT JOIN peers gp ON gp.id = r.target_peer_id
    LEFT JOIN gateway_meta gm ON gm.peer_id = r.target_peer_id
    LEFT JOIN gateway_meta gm_home ON gm_home.peer_id = r.original_peer_id
    LEFT JOIN service_bundles sb ON sb.id = r.bundle_id
    LEFT JOIN domains d ON d.id = sb.domain_id
    WHERE r.enabled = 1
  `).all()).filter((r) => !isOver(r));

  const httpRoutes = routes.filter(r => r.route_type !== 'l4');
  const l4Routes = routes.filter(r => r.route_type === 'l4');

  // Gateways in no pool that are away right now (gateways.js "Offline page of
  // a gateway in no pool"): their routes serve the offline page instead of
  // proxying into nothing. Empty set → the config is byte-identical.
  let offlineGateways = new Set();
  try { offlineGateways = require('./gateways').offlinePagePeerIds(); } catch (err) { logger.debug({ err: err.message }, 'gateway offline pages unavailable'); }

  // PEM files for backend-CA / mTLS (docs/feature-security-options.md §B/§F):
  // Caddy reads them from disk, so they must exist before this config is
  // loaded — at sync time AND at boot (export-caddy-config.js builds the boot
  // config from the DB). Only when built from the DB and only when some
  // route carries a PEM (or files are left over to be removed), so the config
  // path of today's data has no side effect.
  if (!Array.isArray(injectedRoutes) && options.writePemFiles !== false
      && (routes.some(r => r.backend_tls_ca_pem || r.mtls_ca_pem) || require('./caddyPemFiles').hasPemFiles())) {
    try { require('./caddyPemFiles').sync(); } catch (err) { logger.warn({ err: err.message }, 'Caddy PEM files: sync failed'); }
  }

  // Security options per HTTP route, kept on the caddyRoutes entry for the
  // grouping pass and the tls_connection_policies below.
  const attachSecurityMeta = (srv, route) => {
    srv._routeId = route.id;
    srv._httpsEnabled = !!route.https_enabled;
    srv._aliasFqdns = aliasFqdnsOf(route);
    srv._aliasMode = aliasModeOf(route);
    srv._zoneId = route.host_domain_id == null ? null : route.host_domain_id;
    srv._zoneTls13 = String(route.zone_tls_min_version || '1.2') === '1.3';
    srv._mtlsFile = (route.route_type !== 'l4' && !!route.https_enabled && !!route.mtls_enabled && !!route.mtls_ca_pem)
      ? mtlsCaPath(route.id) : null;
  };

  // Scheduled access windows: consult accessRules at build time so denial is
  // fail-closed across restarts. anyRulesExist() is a cheap short-circuit —
  // when no access_rules exist (the common case) we skip every per-route
  // isDenied() check, so this code path is a true no-op and the emitted config
  // is byte-identical to before the feature existed. require('./accessRules')
  // is resolved inline so test stubs on the module export are observed.
  const now = new Date();
  const rulesExist = require('./accessRules').anyRulesExist();

  const caddyRoutes = {};
  // WAF (docs/feature-waf.md): hosts whose route blocks → srv0 error page.
  const wafBlockHosts = [];
  const gatewayHosts = []; // of the entries behind a gateway
  let wafInUse = false;
  // Own IPs with trusted_bypass (docs/feature-release-b.md §3): [] when off,
  // so every WAF handler stays byte-identical.
  let wafTrustedBypass = [];
  try { wafTrustedBypass = require('./wafBans').bypassList(); } catch (err) { logger.warn({ err: err.message }, 'waf: trusted list unavailable'); }
  // Pre-assembled route entries (e.g. pool-outage 503 blocks) that bypass
  // the caddyRoutes dict and are merged directly into serverRoutes.
  const serverRoutes_pending = [];

  for (const route of httpRoutes) {
    // Scheduled access window — denied right now → serve a 403 page instead of
    // proxying. This replaces the entire normal handler chain (no upstream, no
    // forward_auth, no basic_auth). Gated on rulesExist so the no-rules case is
    // a true no-op.
    if (rulesExist && require('./accessRules').isDenied('route', route.id, now)) {
      const html = literal(renderAccessWindowPage({ schedule: humanScheduleForRoute(route.id) }));
      caddyRoutes[route.domain] = {
        listen: route.https_enabled ? [':443'] : [':80'],
        routes: [{
          '@id': `gc_route_${route.id}`,
          handle: [{
            handler: 'static_response',
            status_code: 403,
            headers: { 'Content-Type': ['text/html; charset=utf-8'] },
            body: html,
          }],
        }],
      };
      attachSecurityMeta(caddyRoutes[route.domain], route);
      continue;
    }

    // Determine target IP: if linked to a peer, use peer's WG IP; otherwise use target_ip
    let targetIp = route.target_ip;
    if (route.peer_id && route.allowed_ips) {
      targetIp = route.allowed_ips.split('/')[0];
    }

    // Parse backends for load balancing — resolve peer IPs from peer_id
    const backends = resolveBackends(db, route);
    const hasMultipleBackends = Array.isArray(backends) && backends.length > 0;

    // Determine gateway-target peer IP (for target_kind='gateway' routes).
    // Pool-routes (target_pool_id) are resolved via resolveRouteUpstreams;
    // pin-routes (target_peer_id) use the pre-joined target_peer_allowed_ips.
    // Failover for pin-routes happens via DB pivot in gatewayHealth — the
    // route's target_peer_id is updated in place when the pinned peer
    // goes offline, so by the time caddy reads it the IP is already the
    // alive sibling's.
    let gatewayPeerIp = null;
    let poolUpstreams = null;
    // Where Caddy reaches a pinned gateway (services/gatewayEndpoint.js): the
    // tunnel IP as before, or for a container gateway its direct endpoint
    // (mTLS, SNI http.gw.internal) or its local address. null = no address
    // yet (direct without endpoint, local before the first heartbeat) → the
    // offline page below.
    let gatewayEp = null;
    let gatewayNoAddress = false;
    if (route.target_kind === 'gateway') {
      if (route.target_pool_id) {
        const resolved = resolveRouteUpstreams(route, { gatewayProxyPort });
        if (resolved.outage) {
          serverRoutes_pending.push(buildPoolOutageBlock(route));
          continue;
        }
        poolUpstreams = resolved;
      } else if (route.target_peer_ip) {
        gatewayPeerIp = route.target_peer_ip;
      } else if (route.target_peer_allowed_ips) {
        gatewayEp = gatewayEndpointOfRoute(route, 'http', { gatewayProxyPort });
        if (gatewayEp) gatewayPeerIp = gatewayEp.host;
        else gatewayNoAddress = true;
      }
    }

    // Loopback resolution: a gateway route whose target is 127.0.0.1 is
    // host-relative. When it has failed over to a sibling (original_peer_id
    // set), the sibling would forward to ITS OWN localhost. Rewrite to the
    // home gateway's LAN IP (home_lan_ip, joined via original_peer_id). If the
    // home LAN IP is unknown (old companion / never reported), fail closed
    // with a maintenance page instead of silently mis-forwarding.
    let effectiveLanHost = route.target_lan_host;
    let loopbackOutage = false;
    if (route.target_kind === 'gateway'
        && isLoopbackHost(route.target_lan_host)
        && route.original_peer_id != null) {
      // A ULA as the home LAN IP (home network without IPv4): only a serving
      // gateway with the capability `ipv6-lan` gets it in its config pull
      // (gateways.getGatewayConfig) — for an older one the same outage page.
      const homeIp6 = route.home_lan_ip && String(route.home_lan_ip).includes(':');
      if (route.home_lan_ip && (!homeIp6
          || require('./gatewayUdp').peerHasCapability(route.target_peer_id, 'ipv6-lan', db))) {
        effectiveLanHost = route.home_lan_ip;
      } else {
        loopbackOutage = true;
      }
    }

    let upstreams;
    if (poolUpstreams) {
      // Pool route: upstreams already resolved
      upstreams = poolUpstreams.peers.map(p => ({ dial: `${p.ip}:${p.port}` }));
    } else if (gatewayPeerIp) {
      // Pin-route through gateway: upstream = gateway-tunnel-IP:proxy-port.
      // Use the peer-specific proxy_port from the JOIN (DSM hosts often
      // can't bind 8080), fall back to the global default.
      const pinPort = route.target_peer_proxy_port || gatewayProxyPort;
      upstreams = [{ dial: gatewayEp ? dialOf(gatewayEp) : `${gatewayPeerIp}:${pinPort}` }];
    } else if (hasMultipleBackends) {
      upstreams = backends.map(b => ({ dial: `${b.ip}:${b.port}` }));
    } else {
      const upstream = `${targetIp}:${route.target_port}`;
      upstreams = [{ dial: upstream }];
    }

    // Parse custom headers
    let customHeaders = null;
    if (route.custom_headers) {
      try {
        customHeaders = JSON.parse(route.custom_headers);
      } catch (err) {
        logger.warn({ routeId: route.id, err: err.message }, 'Invalid JSON in route.custom_headers — ignoring custom headers for this route');
      }
    }

    // Parse mirror targets — resolve peer IPs from peer_id. Cap at 5 so
    // a backup-restored or manually-edited DB with many targets can't
    // multiply ingress traffic unbounded on the WG tunnel.
    const MIRROR_MAX = 5;
    let mirrorTargets = null;
    if (route.mirror_enabled && route.mirror_targets) {
      try {
        const rawMirrorTargets = JSON.parse(route.mirror_targets);
        if (Array.isArray(rawMirrorTargets)) {
          mirrorTargets = rawMirrorTargets.slice(0, MIRROR_MAX).map(t => {
            if (!t.peer_id) return null;
            const mirrorPeer = db.prepare('SELECT allowed_ips, enabled FROM peers WHERE id = ?').get(t.peer_id);
            if (!mirrorPeer || !mirrorPeer.enabled) return null;
            return Number.isInteger(Number(t.port)) ? { ip: mirrorPeer.allowed_ips.split('/')[0], port: t.port } : null;
          }).filter(Boolean);
          if (rawMirrorTargets.length > MIRROR_MAX) {
            logger.warn({ routeId: route.id, got: rawMirrorTargets.length, cap: MIRROR_MAX }, 'Mirror targets exceed cap, truncating');
          }
        }
      } catch (err) {
        logger.warn({ routeId: route.id, err: err.message }, 'Invalid JSON in route.mirror_targets — disabling mirroring for this route');
      }
    }

    // Gateway-offline: serve maintenance page instead of proxying
    let reverseProxy;
    const gatewayAway = !!route.gateway_offline
      || (!route.target_pool_id && route.target_peer_id != null && offlineGateways.has(route.target_peer_id));
    if (route.target_kind === 'gateway' && (gatewayAway || loopbackOutage || gatewayNoAddress)) {
      const html = literal(renderMaintenancePage({
        gateway_name: route.gateway_name || route.target_peer_name || '',
        gateway_last_seen: route.gateway_last_seen || lastSeenText(route.target_peer_last_seen),
      }));
      reverseProxy = {
        handler: 'static_response',
        status_code: 502,
        headers: { 'Content-Type': ['text/html; charset=utf-8'] },
        body: html,
      };
      // Skip to route config assembly — no upstreams/headers needed
    } else {
      // a web address of GateControl itself goes the way every page of it goes, not over the port of this server
      reverseProxy = require('./groupAccess').leadsHere(route) ? appProxy(streamCloseDelay(), { port: config.app.port }) : {
        handler: 'reverse_proxy',
        upstreams,
        ...streamCloseDelay(),
      };
    }

    // Gateway-routing: inject X-Gateway-Target and X-Gateway-Target-Domain headers
    // so the Gateway-HTTP-Proxy knows the LAN target to forward to.
    // Skip when serving the gateway_offline maintenance page (static_response).
    // Always strip any client-supplied X-Gateway-* headers first so a caller
    // cannot spoof them into a gateway regardless of whether this route is
    // gateway-routed itself.
    if (reverseProxy.handler === 'reverse_proxy') {
      if (route.target_kind === 'gateway' && route.domain) gatewayHosts.push(route.domain, ...aliasFqdnsOf(route));
      reverseProxy.headers = reverseProxy.headers || {};
      reverseProxy.headers.request = reverseProxy.headers.request || {};
      reverseProxy.headers.request.delete = [
        ...(reverseProxy.headers.request.delete || []),
        'X-Gateway-Target',
        'X-Gateway-Target-Domain',
      ];
    }
    if (reverseProxy.handler === 'reverse_proxy'
        && (gatewayPeerIp || poolUpstreams) && (route.target_lan_host || route.target_lan_port)) {
      // Defense in depth: never interpolate a Caddy placeholder into the
      // header value. Caddy expands {…} tokens (e.g. {env.GC_ENCRYPTION_KEY})
      // at request time, so a placeholder reaching here — whether from a
      // legacy row that predates the write-time validator or from a
      // heartbeat-reported home_lan_ip — would leak server state to the
      // gateway companion. Fail closed: skip the target header entirely.
      if (CADDY_PLACEHOLDER_RE.test(`${effectiveLanHost}:${route.target_lan_port}`)) {
        logger.error({ routeId: route.id, domain: route.domain },
          'LAN target contains a Caddy placeholder — refusing to set X-Gateway-Target');
      } else {
        const lanHost = String(effectiveLanHost || '');
        const lanTarget = `${lanHost.includes(':') && !lanHost.startsWith('[') ? `[${lanHost}]` : lanHost}:${route.target_lan_port}`;
        reverseProxy.headers.request.set = {
          ...(reverseProxy.headers.request.set || {}),
          'X-Gateway-Target': [lanTarget],
          'X-Gateway-Target-Domain': [route.domain],
        };
        // Caddy applies `delete` AFTER `set` (HeaderOps.ApplyTo): listed in
        // both, the headers never reached the gateway. `set` replaces a
        // client-supplied value anyway, so they leave the delete list here.
        // Without X-Gateway-Target-Domain the gateway falls back to Host —
        // which over the mTLS transport (direct) is the upstream address.
        reverseProxy.headers.request.delete = reverseProxy.headers.request.delete
          .filter((h) => h !== 'X-Gateway-Target' && h !== 'X-Gateway-Target-Domain');
      }
    }

    // Pool load balancing policy + passive health checks. The selection
    // policy controls which upstream a request goes to; passive HC takes
    // a member out of rotation after repeated 5xx without needing an
    // active probe. Keeps LB pools self-healing even if gatewayHealth
    // hasn't yet flipped alive=0 (companion is up but a backend behind
    // it is failing).
    if (poolUpstreams?.lb_policy) {
      reverseProxy.load_balancing = {
        selection_policy: { policy: poolUpstreams.lb_policy },
      };
      if ((poolUpstreams.peers || []).length > 1) {
        reverseProxy.health_checks = {
          ...(reverseProxy.health_checks || {}),
          passive: {
            fail_duration: '30s',
            max_fails: 3,
            unhealthy_status: [500, 502, 503, 504],
          },
        };
      }
    }

    // Load balancing policy (only for multiple backends)
    if (hasMultipleBackends) {
      if (route.sticky_enabled) {
        reverseProxy.load_balancing = {
          selection_policy: { policy: 'cookie', name: sanitizeStickyCookieName(route.sticky_cookie_name), max_age: (route.sticky_cookie_ttl || '3600') + 's' },
        };
      } else {
        const weights = backends.map(b => b.weight || 1);
        const allEqual = weights.every(w => w === weights[0]);
        if (allEqual) {
          reverseProxy.load_balancing = {
            selection_policy: { policy: 'round_robin' },
          };
        } else {
          reverseProxy.load_balancing = {
            selection_policy: { policy: 'weighted_round_robin', weights },
          };
        }
      }
    }

    // Retry configuration (mutates reverseProxy.load_balancing in place
    // when route.retry_enabled is set; no-op otherwise).
    applyRetryConfig(reverseProxy, route);

    // Response custom headers (mutates reverseProxy.headers).
    // HSTS (docs/feature-hsts.md): with the switch on, a custom
    // Strict-Transport-Security is dropped from the list first and the
    // switch's value is applied AFTER the custom headers, so it wins. Never
    // on the maintenance page (static_response) or without HTTPS.
    const hstsOn = reverseProxy.handler === 'reverse_proxy'
      && route.route_type !== 'l4' && !!route.https_enabled && !!route.hsts_enabled;
    if (customHeaders) {
      const responseHeaders = hstsOn && Array.isArray(customHeaders.response)
        ? customHeaders.response.filter((h) => !(h && typeof h.name === 'string' && h.name.toLowerCase() === HSTS_HEADER.toLowerCase()))
        : customHeaders.response;
      applyResponseHeaders(reverseProxy, responseHeaders);
    }
    if (hstsOn) {
      applyResponseHeaders(reverseProxy, [{ name: HSTS_HEADER, value: hstsHeaderValue(hstsOfRoute(route)) }]);
    }

    // Backend HTTPS with insecure_skip_verify. Skipped for gateway-typed
    // routes: the Caddy → Gateway hop (over WG tunnel) always speaks
    // plain HTTP on the gateway's proxy port, regardless of the LAN
    // target's scheme. Applying TLS transport here turned every gateway
    // route into a 502 (`tls: first record does not look like a TLS
    // handshake`) whenever the flag was set. If the LAN target itself
    // needs HTTPS, that gets handled by the gateway's own proxy — not
    // by the WG-side leg.
    //
    // Backend certificate verification (docs/feature-security-options.md §B):
    // with backend_tls_verify the transport carries no insecure_skip_verify;
    // server_name (verification target + SNI) and the route's CA file
    // (<dataDir>/backend-ca/<id>.pem, written by caddyPemFiles at sync time)
    // are added when set. Only where Caddy dials the backend itself — for
    // gateway-typed routes the fields are stored but never emitted.
    //
    // Keyed on target_kind, not on gatewayPeerIp: pool routes resolve to
    // poolUpstreams (gatewayPeerIp stays null) and dial the pool members'
    // proxy port just the same — plain HTTP. They used to get the
    // insecure_skip_verify transport here and failed with 502.
    // Container gateway with the transport `direct` (docs/feature-con10er-
    // integration.md §6.2): the hop to the gateway is TLS with GateControl's
    // client certificate, the gateway CA as the only root and SNI
    // http.gw.internal. The LAN side scheme stays the gateway's business.
    if (reverseProxy.handler === 'reverse_proxy' && gatewayEp && gatewayEp.tls) {
      reverseProxy.transport = { protocol: 'http', tls: caddyTls(gatewayEp) };
      // With a TLS transport Caddy sends the upstream address as Host; the
      // contract (§6.2) wants the route's domain there (the target sees it).
      reverseProxy.headers = reverseProxy.headers || {};
      reverseProxy.headers.request = reverseProxy.headers.request || {};
      reverseProxy.headers.request.set = { ...(reverseProxy.headers.request.set || {}), Host: ['{http.request.hostport}'] };
    }

    if (route.backend_https && route.target_kind !== 'gateway') {
      const verify = !!route.backend_tls_verify;
      if (verify) {
        const tls = {};
        if (route.backend_tls_server_name && !hasBraces(route.backend_tls_server_name)) tls.server_name = String(route.backend_tls_server_name);
        if (route.backend_tls_ca_pem) tls.root_ca_pem_files = [backendCaPath(route.id)];
        reverseProxy.transport = { protocol: 'http', tls };
      } else {
        logger.warn({ domain: route.domain, upstreams: upstreams.map(u => u.dial).join(',') }, 'Route uses backend_https with insecure_skip_verify — TLS not validated');
        reverseProxy.transport = {
          protocol: 'http',
          tls: {
            insecure_skip_verify: true,
          },
        };
      }
    }

    // Circuit breaker — when open, return 503
    if (route.circuit_breaker_enabled && route.circuit_breaker_status === 'open') {
      caddyRoutes[route.domain] = {
        listen: route.https_enabled ? [':443'] : [':80'],
        routes: [{
          handle: [buildCircuitBreakerOpenHandler(route.circuit_breaker_timeout)],
        }],
      };
      attachSecurityMeta(caddyRoutes[route.domain], route);
      continue;
    }

    // Request size limit (§D): request_body right before the proxy handler,
    // in this chain and in the forward-auth chain (buildAuthHandlerChain).
    const bodyLimit = buildRequestBodyHandler(route);

    // WAF (docs/feature-waf.md): Coraza right after request_body and before
    // the proxy, in this chain and in the forward-auth chain. Only in front of
    // a real reverse_proxy (not the gateway maintenance page) and only when the
    // Caddy binary carries http.handlers.waf (buildWafHandler returns null
    // otherwise).
    const wafHandler = reverseProxy.handler === 'reverse_proxy' ? buildWafHandler(route, { trustedIps: wafTrustedBypass }) : null;
    if (wafHandler) wafInUse = true;
    if (wafHandler && route.waf_mode === 'block') {
      wafBlockHosts.push(route.domain, ...aliasFqdnsOf(route));
    }

    const routeHandlers = [];

    // Bot blocker
    if (route.bot_blocker_enabled) {
      routeHandlers.push(buildDefenderConfig(route));
    }

    // Request tracing
    if (route.debug_enabled) {
      routeHandlers.push({
        handler: 'trace',
        tag: `route-${route.id}`,
        response_debug_enabled: true,
      });
    }

    // Request custom headers (set/remove) and deferred response removals
    // ('-Server'); the response set-headers ride on reverse_proxy above.
    if (customHeaders) routeHandlers.push(...buildCustomHeaderHandlers(customHeaders));

    // Rate limiting
    if (route.rate_limit_enabled) {
      routeHandlers.push(buildRateLimitHandler(route));
    }

    // Request mirroring
    if (mirrorTargets && Array.isArray(mirrorTargets) && mirrorTargets.length > 0) {
      routeHandlers.push(buildMirrorHandler(mirrorTargets));
    }

    // Compression
    if (route.compress_enabled) {
      routeHandlers.push({
        handler: 'encode',
        encodings: { zstd: {}, br: {}, gzip: {} },
      });
    }

    if (bodyLimit) routeHandlers.push(bodyLimit);
    if (wafHandler) routeHandlers.push(wafHandler);
    routeHandlers.push(reverseProxy);

    const routeConfig = {
      '@id': `gc_route_${route.id}`,
      handle: routeHandlers,
    };

    // Peer ACL: the listed devices plus the devices of the released persons
    // and of the effective members of the released groups (docs/groups.md
    // "Zugriff per Gruppe", services/groupAccess.js). Nobody in it → fail
    // closed with a source range no connection comes from.
    if (route.acl_enabled) {
      const { configured, ranges } = aclRanges(route);
      if (ranges.length > 0) {
        routeConfig.match = [{ remote_ip: { ranges } }];
      } else if (configured) {
        routeConfig.match = [{ remote_ip: { ranges: [ACL_NOBODY_RANGE] } }];
      }
    }

    // External-exposure gate: an internal-only route (external_enabled=0) is
    // served ONLY to VPN source IPs. Key off the EFFECTIVE matcher
    // (routeConfig.match), NOT the acl_enabled flag — the list of
    // GateControl's own address may be empty and leave match unset. Fail-closed.
    // Monitoring is unaffected: monitor.js probes the backend targetIp directly,
    // never the Caddy front, so no loopback carve-out is needed. remote_ip =
    // real connection IP (NOT X-Forwarded-For) → cannot be spoofed via headers;
    // never use client_ip here. (Phase-0 empirically verified: ACME still
    // issues, VPN reaches, external is blocked, XFF spoof fails.)
    // NOTE: the parallel L4 gate lives in services/l4.js buildL4Route().
    if (!route.external_enabled && !routeConfig.match) {
      routeConfig.match = [{ remote_ip: { ranges: INTERNAL_ONLY_RANGES } }];
    }

    // Basic auth: in front of the plain chain, and behind the question of the
    // forward-auth chain (an IP filter counts together with the password).
    const basicAuth = buildBasicAuthHandler(route);
    if (basicAuth) routeConfig.handle.unshift(basicAuth);

    // Route Auth (forward auth)
    const routeAuthConfig = !route.basic_auth_enabled ? getAuthForRoute(route.id) : null;
    const needsForwardAuth = routeAuthConfig || route.ip_filter_enabled;

    if (needsForwardAuth) {
      routeConfig.handle = buildAuthHandlerChain({
        route, reverseProxy, customHeaders, mirrorTargets, wafHandler, basicAuth,
      });
      caddyRoutes[route.domain] = {
        listen: route.https_enabled ? [':443'] : [':80'],
        routes: [buildRouteAuthProxy(), routeConfig],
      };
    } else {
      caddyRoutes[route.domain] = {
        listen: route.https_enabled ? [':443'] : [':80'],
        routes: [routeConfig],
      };
    }

    // External-block metadata for the domain-grouping loop below.
    // _gateRanges = the remote_ip ranges already on the inner content route
    // (subnet from the external-exposure gate, or peer IPs from an ACL). Used
    // to hoist the gate onto the OUTER subroute match for forward-auth routes,
    // so the auth proxy is also behind the gate (else an external scanner hits
    // /route-auth/* before the gate). For non-auth routes the fold fast-path
    // already ANDs remote_ip onto the outer host match, so no hoist needed.
    const srv = caddyRoutes[route.domain];
    if (srv) {
      attachSecurityMeta(srv, route);
      srv._externalBlock = buildExternalBlockHandler(route);
      srv._internalOnly = !route.external_enabled;
      srv._gateRanges = (routeConfig.match && routeConfig.match[0] && routeConfig.match[0].remote_ip && routeConfig.match[0].remote_ip.ranges) || INTERNAL_ONLY_RANGES;
      // Spec §3 (Gate-Hoisting): for an internal-only FORWARD-AUTH route the gate
      // must live ONLY on the outer subroute match, not on the inner routeConfig.
      // We captured the ranges into _gateRanges above; now drop the inner match so
      // the gate exists in exactly one place. (Non-auth routes keep their inner
      // match — the fold fast-path ANDs it onto the outer host. ACL ranges, if any,
      // were captured into _gateRanges and are re-applied on the outer match.)
      if (needsForwardAuth && srv._internalOnly && srv._externalBlock) {
        delete routeConfig.match;
      }
    }

  }

  // Build full Caddy config
  const caddyConfig = {
    admin: {
      listen: adminListen(),
    },
    logging: {
      logs: {
        access: {
          writer: {
            output: 'file',
            filename: '/data/caddy/access.log',
            roll_size_mb: 10,
            roll_keep: 3,
          },
          encoder: {
            format: 'filter',
            wrap: { format: 'json' },
            fields: {
              // Credentials in URLs never reach the access log: guest share
              // links, the one-time route login link of the apps
              // (/route-auth/app/<ticket>, routes/routeAuth.js) and the
              // one-time portal login link of the apps (<portal>/auto?t=…,
              // routes/portal.js).
              ...sensitiveHeaderLogFields(),
              'request>uri': {
                filter: 'multi_regexp',
                operations: [
                  { regexp: '/route-auth/share/[^/?]+', value: '/route-auth/share/REDACTED' },
                  { regexp: '/route-auth/app/[^/?]+', value: '/route-auth/app/REDACTED' },
                  { regexp: '^/auto\\?.*$', value: '/auto?REDACTED' },
                ],
              },
            },
          },
          include: ['http.log.access'],
        },
        // Caddy's default log (stderr → container log): warnings and errors of
        // every other logger, e.g. reverse_proxy "aborting with incomplete
        // response" with the full request headers. Same header redaction as
        // the access log; the access lines themselves stay out (they already
        // have their own rotated file — without the exclude every request was
        // written twice, once unrotated into the container log).
        default: {
          encoder: {
            format: 'filter',
            wrap: { format: 'json' },
            fields: sensitiveHeaderLogFields(),
          },
          exclude: ['http.log.access'],
        },
        // ACME activity for the TLS guard (services/tlsGuard.js watches this file).
        tls: {
          writer: {
            output: 'file',
            filename: `${config.caddy.dataDir || '/data/caddy'}/tls.log`,
            roll_size_mb: 5,
            roll_keep: 2,
          },
          encoder: { format: 'json' },
          include: ['tls.obtain', 'tls.renew', 'tls.issuance.acme', 'tls.issuance.acme.acme_client', 'tls.issuance.zerossl'],
        },
      },
    },
    apps: {
      http: {
        servers: {},
      },
    },
  };

  // Home portal hostname — computed early so it can be included in TLS
  // automation. When a verified public domain is configured the portal host
  // is public (uses ACME); otherwise it falls back to the internal default.
  const { effectivePortalHost } = require('./portalConfig');
  const portal = effectivePortalHost();
  const homeHost = portal.host;
  // Every name of the portal: with the wildcard of the VPN zone in use
  // (services/vpnCert.js) home.<zone> and home.<legacy>, otherwise one.
  const portalHosts = (portal.hosts && portal.hosts.length ? portal.hosts : [homeHost]).map(h => String(h).toLowerCase());
  const portalHostSet = new Set(portalHosts);
  // The management also under server.<zone> / gc-server.<zone> then (GC_BASE_URL stays its address).
  let vpnMgmtHosts = [];
  try { vpnMgmtHosts = require('./vpnCert').managementHosts(); } catch (err) { logger.warn({ err: err.message }, 'vpn cert: management names unavailable'); }
  // names that only exist with the wildcard: never a certificate of their own
  const vpnOnlyHosts = [...(portal.vpn ? [String(homeHost).toLowerCase()] : []), ...vpnMgmtHosts];

  // TLS email. Split domains into public-TLD (gets real ACME) and
  // internal/private suffixes (gets Caddy's internal CA). Without the
  // split a single `.test`/`.local`/`.internal` route would hammer the
  // Let's Encrypt rate-limit endpoint with retries every hour and
  // pollute acme logs.
  // homeHost and gcHost are passed explicitly because both are added to
  // caddyRoutes below, AFTER this call, so they would otherwise be absent from
  // the TLS policy. For gcHost that meant the management UI fell through to
  // Caddy's DEFAULT automation — an ACME account with no contact email, i.e. no
  // expiry notices, even with GC_CADDY_EMAIL set.
  let gcHost = '';
  try { gcHost = new URL(config.app.baseUrl || '').hostname.toLowerCase(); } catch { /* unset/invalid baseUrl */ }
  let cloudHost = '';
  try { cloudHost = require('./mcp/cloudDoor').name() || ''; } catch (err) { logger.warn({ err: err.message }, 'mcp cloud: name unavailable'); }
  const forceInternal = portal.public ? [] : [portal.compatHost || homeHost];
  // TLS guard: hosts paused by the preflight or the attempt cap get no ACME
  // subject and land in automatic_https.skip below (no request, no redirect).
  let pausedHosts = [];
  try { pausedHosts = require('./tlsGuard').pausedHosts(); } catch (err) { logger.warn({ err: err.message }, 'tls: paused hosts unavailable'); }
  const pausedSet = new Set(pausedHosts.map(h => String(h).toLowerCase()));
  // Alias FQDNs (§A) are hostnames of their own for Caddy: they join the
  // subjects right after their primary name.
  const aliasSubjects = Object.values(caddyRoutes).flatMap(s => (Array.isArray(s._aliasFqdns) ? s._aliasFqdns : []));
  // L4 entries with TLS terminated by Caddy (l4_tls_mode=terminate) need a
  // certificate for their domain too. Caddy only manages the names of the
  // http app by itself, so names that are not also an HTTP route are put
  // into tls.certificates.automate below — otherwise the listener has no
  // certificate ("no certificate available") and never asks the CA.
  const l4TlsDomains = [...new Set(l4Routes
    .filter(r => r.enabled && r.l4_tls_mode === 'terminate' && r.domain)
    .map(r => String(r.domain).toLowerCase()))];
  const tlsDomains = [...new Set([...Object.keys(caddyRoutes), ...aliasSubjects, ...portalHosts, ...vpnOnlyHosts, gcHost, cloudHost, ...l4TlsDomains].filter(Boolean))]
    .filter(d => !pausedSet.has(String(d).toLowerCase()));
  // Names below the zone of the device names (internal routes, home./server.<zone>)
  // never ask Let's Encrypt themselves: the wildcard covers them
  // (applyVpnCertTls below), without it the internal CA does.
  let zoneHosts = [];
  try {
    const vpnNames = require('./vpnNames');
    zoneHosts = tlsDomains.filter(d => vpnNames.insideDeviceZone(d));
  } catch (err) { logger.warn({ err: err.message }, 'vpn names: zone unavailable'); }
  const tlsConfig = buildTlsAutomation(tlsDomains, { ...config.caddy, email: effectiveAcmeEmail() }, [...forceInternal, ...zoneHosts]);
  if (tlsConfig) caddyConfig.apps.tls = tlsConfig;
  const httpNames = new Set(Object.keys(caddyRoutes).map(d => String(d).toLowerCase()));
  const l4Automate = l4TlsDomains.filter(d => !httpNames.has(d) && !pausedSet.has(d));
  if (tlsConfig && l4Automate.length > 0) {
    tlsConfig.certificates = { ...(tlsConfig.certificates || {}), automate: [...new Set([...((tlsConfig.certificates && tlsConfig.certificates.automate) || []), ...l4Automate])] };
  }
  // Wildcard certificate of the VPN zone (services/vpnCert.js): its own
  // policy with the DNS challenge, first in the list; the names under the zone
  // that Caddy serves leave the other policies and get the wildcard from the
  // cache by SNI (automatic_https.skip_certificates below).
  const vpnSkipCertificates = applyVpnCertTls(caddyConfig, tlsDomains);
  // Without the wildcard in this config (its provider could not be set up)
  // the names under the zone get no route and no certificate attempt.
  const coveredSet = new Set(vpnSkipCertificates);
  const vpnServed = vpnOnlyHosts.every(h => coveredSet.has(h));
  if (!vpnServed && vpnOnlyHosts.length > 0) {
    const drop = new Set(vpnOnlyHosts);
    const pols = (caddyConfig.apps.tls && caddyConfig.apps.tls.automation && caddyConfig.apps.tls.automation.policies) || [];
    caddyConfig.apps.tls.automation.policies = pols.flatMap((p) => {
      if (!Array.isArray(p.subjects)) return [p];
      const subjects = p.subjects.filter(x => !drop.has(String(x).toLowerCase()));
      return subjects.length > 0 ? [{ ...p, subjects }] : [];
    });
  }
  const vpnOnlySet = new Set(vpnOnlyHosts);
  const servedPortalHosts = portalHosts.filter(h => vpnServed || !vpnOnlySet.has(h));

  // GateControl management UI route
  try {
    if (gcHost && !caddyRoutes[gcHost]) {
      caddyRoutes[gcHost] = {
        listen: [':443', ':80'],
        // the way in for Claude Code exists only in the VPN (routes/mcp.js checks it again); a route of its own before this one
        _first: {
          '@id': 'gc_mcp_vpn_only',
          match: [{ host: [gcHost], path: ['/mcp', '/mcp/*'], not: [{ remote_ip: { ranges: INTERNAL_ONLY_RANGES } }] }],
          handle: [{ handler: 'static_response', status_code: 404 }],
          terminal: true,
        },
        routes: [{
          // streamCloseDelay: it carries the guacamole-lite WS tunnel (browser RDP/VNC/SSH)
          handle: [...tlsGroupHandlers(), appProxy(streamCloseDelay(), { port: config.app.port })],
        }],
      };
    }
  } catch (err) { logger.warn({ err: err.message }, 'caddy config: adding management-UI vhost failed'); }

  // Claude in the cloud (docs/feature-mcp-cloud.md „Eingang“): a name of its own with a handful of paths, only while it is switched on
  if (cloudHost && !caddyRoutes[cloudHost]) caddyRoutes[cloudHost] = require('./mcp/cloudDoor').site(appProxy({}, { set: require('./mcp/cloudDoor').says(cloudHost), port: config.app.port }));

  // The management under server.<zone> / gc-server.<zone> (wildcard of the
  // VPN zone): these names exist only in the VPN — a request from anywhere
  // else gets a plain 404, like the portal. The session cookie is host-only,
  // so a login there is a session of its own; CSRF tokens live in that session.
  if (vpnServed) {
    for (const h of vpnMgmtHosts) {
      if (caddyRoutes[h]) continue;
      caddyRoutes[h] = {
        listen: [':443', ':80'],
        routes: [
          {
            match: [{ remote_ip: { ranges: INTERNAL_ONLY_RANGES } }],
            handle: [...tlsGroupHandlers(), appProxy(streamCloseDelay(), { port: config.app.port })],
          },
          { handle: [{ handler: 'static_response', status_code: 404 }] },
        ],
      };
    }
  }

  // Home portal site — internal-only reverse proxy to the local Node app.
  // SECURITY-CRITICAL: This is the trusted-IP control for the VPN landing
  // portal (Task 10). The site:
  //   • Is restricted to INTERNAL_ONLY_RANGES (VPN subnet) — never externally
  //     exposed. remote_ip match is on the real TCP source; cannot be spoofed.
  //   • Strips any client-supplied X-GC-Portal-Peer-IP (prevents header forgery).
  //   • Sets X-GC-Portal-Peer-IP from {http.request.remote.host} — the real TCP
  //     source IP, NOT from any forwarded header.
  //   • Rewrites bare / to /portal so VPN clients landing on home.<domain> see
  //     the portal immediately; asset/API paths pass through unchanged.
  for (const portalHost of servedPortalHosts) {
  if (!caddyRoutes[portalHost]) {
    caddyRoutes[portalHost] = {
      listen: [':443', ':80'],
      routes: [
        // (0) Explicit, UNGATED ACME-challenge route (Spec §6 safeguard): matches the
        //     challenge path from ANY source with an empty handle → the request is NOT
        //     captured by the 404 route (2) and falls through to Caddy's internal
        //     HTTP-01 handling, which serves the token. Guarantees cert issuance even
        //     when Caddy's auto-interception doesn't fire before user routes.
        {
          match: [{ path: ['/.well-known/acme-challenge/*'] }],
          handle: [],
        },
        // (1) Internal sources → portal (remote_ip = real TCP source; reverse_proxy SETS the identity header).
        {
          match: [{ remote_ip: { ranges: INTERNAL_ONLY_RANGES } }],
          handle: [
            // Path-conditional rewrite: only / → /portal; other paths unchanged.
            {
              handler: 'subroute',
              routes: [{
                match: [{ path: ['/'] }],
                handle: [{ handler: 'rewrite', uri: '/portal' }],
              }],
            },
            ...tlsGroupHandlers(),
            // the only page that names the device: the real TCP source, set by Caddy (caddyAppUpstream.js)
            appProxy(streamCloseDelay(), { portal: true, port: config.app.port }),
          ],
        },
        // (2) Non-internal & NOT ACME-challenge → clean 404 (no silent 200, no portal content).
        {
          match: [{ not: [{ path: ['/.well-known/acme-challenge/*'] }] }],
          handle: [{ handler: 'static_response', status_code: 404 }],
        },
      ],
    };
  }
  }

  // HTTP→HTTPS redirect (docs/feature-security-options.md §0). srv0 listens on
  // :443 AND :80 and the host routes match only the hostname, so Caddy served
  // every route unencrypted on port 80 and added no automatic redirect (that
  // only happens when no server owns :80). The per-route `listen` values in
  // caddyRoutes never reach the server config — they are legacy. One route,
  // FIRST in srv0: plain-HTTP requests for every host with https_enabled=1
  // (plus alias FQDNs of such hosts) get a 308 to the same URL over https.
  // Excluded: paused hosts (TLS guard — they must stay reachable over HTTP),
  // the ACME challenge path, the portal host (own rules) and the management
  // host unless GC_BASE_URL itself is https.
  const routeDomains = new Set(httpRoutes.map(r => String(r.domain || '').toLowerCase()).filter(Boolean));
  const redirectHosts = [];
  const redirectSeen = new Set();
  const addRedirectHost = (h) => {
    const k = String(h || '').toLowerCase();
    if (!k || redirectSeen.has(k) || pausedSet.has(k)) return;
    if (portalHostSet.has(k) && !routeDomains.has(k)) return;
    redirectSeen.add(k);
    redirectHosts.push(k);
  };
  for (const route of httpRoutes) {
    if (!route.https_enabled || !route.domain) continue;
    addRedirectHost(route.domain);
    for (const a of aliasFqdnsOf(route)) addRedirectHost(a);
  }
  if (gcHost && !routeDomains.has(gcHost) && /^https:/i.test(String(config.app.baseUrl || ''))) addRedirectHost(gcHost);
  // the management names under the VPN zone are https only (wildcard)
  if (vpnServed) for (const h of vpnMgmtHosts) addRedirectHost(h);
  const redirectRoute = redirectHosts.length === 0 ? null : {
    '@id': 'gc_https_redirect',
    match: [{
      protocol: 'http',
      host: redirectHosts,
      not: [{ path: ['/.well-known/acme-challenge/*'] }],
    }],
    handle: [{
      handler: 'static_response',
      status_code: 308,
      headers: { Location: ['https://{http.request.host}{http.request.uri}'] },
    }],
    terminal: true,
  };

  // Group routes into a single server
  const serverRoutes = [...(redirectRoute ? [redirectRoute] : []), ...serverRoutes_pending];
  for (const [domain, srvConfig] of Object.entries(caddyRoutes)) {
    if (srvConfig._first) serverRoutes.push(srvConfig._first);
    // Host aliases (§A). Mode `serve`: the alias FQDNs join the host matcher
    // of every route of this host (content, subroute wrapper, external-block
    // fallback) so auth, ACL, gate and headers apply identically. Mode
    // `redirect`: one route BEFORE the host's routes answers 308 to the
    // primary name; for an internal-only host it sits behind the same
    // remote_ip gate and gets the same external fallback.
    const aliases = Array.isArray(srvConfig._aliasFqdns) ? srvConfig._aliasFqdns : [];
    const hostMatch = srvConfig._aliasMode === 'serve' && aliases.length > 0 ? [domain, ...aliases] : [domain];
    if (srvConfig._aliasMode !== 'serve' && aliases.length > 0) {
      const aliasMatch = { host: [...aliases] };
      if (srvConfig._internalOnly && srvConfig._externalBlock) aliasMatch.remote_ip = { ranges: srvConfig._gateRanges };
      serverRoutes.push({
        '@id': `gc_alias_${srvConfig._routeId}`,
        match: [aliasMatch],
        handle: [{
          handler: 'static_response',
          status_code: 308,
          headers: { Location: [`${srvConfig._httpsEnabled ? 'https' : 'http'}://${domain}{http.request.uri}`] },
        }],
        terminal: true,
      });
      if (srvConfig._internalOnly && srvConfig._externalBlock) {
        serverRoutes.push({ match: [{ host: [...aliases] }], handle: srvConfig._externalBlock, terminal: true });
      }
    }

    const inner = srvConfig.routes.length === 1 ? srvConfig.routes[0] : null;
    // Single-domain fast path: AND the host matcher with any matcher already on
    // the inner route (remote_ip from a Peer-ACL or the external-exposure gate).
    // Matchers within ONE match object are AND-ed by Caddy, so folding them into
    // a single object yields "host X AND source IP in ranges". Without this fold
    // the host-only matcher would silently drop the ACL/gate restriction for
    // plain (non-forward-auth) single-domain routes.
    //
    // GUARD: only fold when inner.match has at most ONE object. Today inner.match
    // is always a single remote_ip object, but if any future code path ever puts
    // MULTIPLE OR'd objects on inner.match (Caddy treats sibling match objects as
    // OR), a blind Object.assign fold would collapse OR→AND (last-wins) and
    // silently DROP a matcher — a fail-OPEN security regression for the gate. In
    // that case we fall through to the subroute form below, which ANDs the outer
    // host via the subroute wrapper while preserving the inner multi-object OR
    // match untouched.
    if (inner && (!Array.isArray(inner.match) || inner.match.length <= 1)) {
      const matchObj = { host: hostMatch };
      if (Array.isArray(inner.match)) {
        for (const m of inner.match) Object.assign(matchObj, m);
      }
      const entry = {
        match: [matchObj],
        handle: inner.handle,
        terminal: true,
      };
      // Propagate @id marker (used by Admin-API partial patches, Task 20).
      if (inner['@id']) entry['@id'] = inner['@id'];
      serverRoutes.push(entry);
    } else {
      // Compound route (forward-auth sibling + content) or multi-OR inner match.
      // For internal-only routes, hoist the remote_ip gate onto the OUTER host
      // match so the auth proxy is also gated (Concern 3). Non-auth routes never
      // reach here (single route → fold fast-path).
      const outerMatch = (srvConfig._internalOnly && srvConfig._externalBlock)
        ? [{ host: hostMatch, remote_ip: { ranges: srvConfig._gateRanges } }]
        : [{ host: hostMatch }];
      serverRoutes.push({
        match: outerMatch,
        handle: [{
          handler: 'subroute',
          routes: srvConfig.routes,
        }],
        terminal: true,
      });
    }

    // Fallback (B): served to external source IPs that fell past the gated
    // route (A). Host-only match, NO @id (keeps the caddyReconciler's
    // one-gc_route_<id>-per-route invariant intact — an extra @id here would
    // cause permanent drift re-sync). Appended AFTER (A) so VPN clients match
    // (A) first and external clients fall to (B).
    if (srvConfig._externalBlock) {
      serverRoutes.push({
        match: [{ host: hostMatch }],
        handle: srvConfig._externalBlock,
        terminal: true,
      });
    }
  }

  // TLS connection policies (§E TLS profile, §F mTLS). Caddy takes the FIRST
  // matching policy, so the order is: mTLS per route (SNI = fqdn + aliases,
  // carrying the zone's 1.3 minimum too), then one policy per zone with
  // tls_min_version '1.3' (SNI = every served FQDN of the zone incl. aliases),
  // then the catch-all {}. Emitted only when at least one non-default policy
  // exists — otherwise the server block stays byte-identical to before.
  const tlsPolicies = [];
  const mtlsGuards = [];
  const zoneSni = new Map();
  for (const [domain, srvConfig] of Object.entries(caddyRoutes)) {
    if (srvConfig._routeId == null) continue;
    const names = [domain, ...(Array.isArray(srvConfig._aliasFqdns) ? srvConfig._aliasFqdns : [])];
    if (srvConfig._mtlsFile) {
      const policy = { match: { sni: names } };
      if (srvConfig._zoneTls13) policy.protocol_min = 'tls1.3';
      policy.client_authentication = { mode: 'require_and_verify', trusted_ca_certs_pem_files: [srvConfig._mtlsFile] };
      tlsPolicies.push(policy);
      mtlsGuards.push(mtlsSniGuardRoute(names));
    }
    if (srvConfig._zoneTls13 && srvConfig._zoneId != null) {
      if (!zoneSni.has(srvConfig._zoneId)) zoneSni.set(srvConfig._zoneId, []);
      zoneSni.get(srvConfig._zoneId).push(...names);
    }
  }
  for (const sni of zoneSni.values()) tlsPolicies.push({ match: { sni }, protocol_min: 'tls1.3' });
  // SNI guards right after the HTTP→HTTPS redirect, before any host route.
  if (mtlsGuards.length > 0) serverRoutes.splice(redirectRoute ? 1 : 0, 0, ...mtlsGuards);
  // Scanner ban (docs/feature-release-b.md §3): right after the redirect and
  // the mTLS guards, before any host route; null (absent) without bans.
  let wafBanRoute = null;
  try { wafBanRoute = require('./wafBans').banRoute({ gcHost, claude: require('./ipBlock').claudeDoor() }); } catch (err) { logger.warn({ err: err.message }, 'waf: ban route unavailable'); }
  if (wafBanRoute) serverRoutes.splice((redirectRoute ? 1 : 0) + mtlsGuards.length, 0, wafBanRoute);
  // IP block (services/ipBlock.js): the very first route — before the
  // redirect, the WAF, every host, the portal and the login. The matcher
  // reads the block file itself (no reload per ban); null when the block is
  // off or the Caddy binary has no gc_ipblock matcher.
  let ipBlockRoute = null;
  try { ipBlockRoute = require('./ipBlock').caddyRoute(); } catch (err) { logger.warn({ err: err.message }, 'ip block: route unavailable'); }
  if (ipBlockRoute) serverRoutes.unshift(ipBlockRoute);

  if (serverRoutes.length > 0) {
    // Ownership marker — LAST route, impossible host match (never served).
    // Tags this config with our instance id so a foreign process reading the
    // live config refuses to overwrite us. gc_owner_ prefix is ignored by the
    // caddyReconciler (which counts only gc_route_ ids), so it never drifts.
    serverRoutes.push(ownerMarkerRoute(getOwnerId()));
    caddyConfig.apps.http.servers.srv0 = {
      listen: [':443', ':80'],
      routes: serverRoutes,
      // The marker host is an RFC 6761 reserved name that can never be issued a
      // public certificate. It is appended AFTER buildTlsAutomation() has run,
      // so it never reaches the TLD classification there and would otherwise
      // fall through to Caddy's automatic HTTPS — producing a permanent stream
      // of failing ACME attempts in the log.
      automatic_https: { skip: [MARKER_HOST] },
      logs: {
        default_logger_name: 'access',
      },
      protocols: ['h1', 'h2'],
      // Trust X-Forwarded-For from RFC1918 / CGNAT / IPv6 ULA sources so
      // ip_hash and other client-IP-aware policies see the real client IP
      // when GateControl runs behind a private LB or CDN. Trust scope is
      // restricted to private ranges — direct internet clients can spoof
      // XFF freely but Caddy ignores it because the source isn't trusted.
      trusted_proxies: {
        source: 'static',
        ranges: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fd00::/8', '::1/128', '127.0.0.0/8'],
      },
      client_ip_headers: ['X-Forwarded-For'],
    };
    const probe = probeServer();
    if (probe) caddyConfig.apps.http.servers.gc_probe = probe;
    if (tlsPolicies.length > 0) {
      caddyConfig.apps.http.servers.srv0.tls_connection_policies = [...tlsPolicies, {}];
    }
    // mTLS: the per-host SNI guards replace Caddy's server-wide strict SNI
    // (see mtlsSniGuardRoute) — explicitly off, otherwise Caddy turns it on
    // for every host as soon as one policy verifies client certificates.
    if (mtlsGuards.length > 0) caddyConfig.apps.http.servers.srv0.strict_sni_host = false;
    // WAF block page: an interrupted request (coraza-caddy HandlerError) gets
    // our own HTML page. Only emitted when some route blocks.
    // coraza-caddy logs every rule match (full matched data — cookie or form
    // values included) at error level through Caddy's default logger, i.e.
    // into the unrotated container log. The events already reach waf_events
    // via the minimised audit log, so keep them out of the default log.
    if (wafInUse) caddyConfig.logging.logs.default.exclude.push('http.handlers.waf');
    // … and an address behind a gateway that just fell silent gets a page too, not an empty one: until it is known to be offline Caddy still asks it
    const errorRoutes = [...(blockErrorRoutes(wafBlockHosts) || []), unreachableErrorRoute(gatewayHosts)].filter(Boolean);
    if (errorRoutes.length) caddyConfig.apps.http.servers.srv0.errors = { routes: errorRoutes };
    if (vpnSkipCertificates.length > 0) {
      caddyConfig.apps.http.servers.srv0.automatic_https.skip_certificates = vpnSkipCertificates;
    }
    // Paused hosts (TLS guard) join the marker in skip: Caddy neither requests
    // a certificate nor redirects to HTTPS — the route stays reachable on :80.
    // (A paused wildcard of the VPN zone is not a host: its policy is simply
    // left out, services/vpnCert.js — a skip entry would turn off HTTPS for
    // every name it matches.)
    for (const h of pausedHosts) {
      if (String(h).startsWith('*.')) continue;
      if (!caddyConfig.apps.http.servers.srv0.automatic_https.skip.includes(h)) {
        caddyConfig.apps.http.servers.srv0.automatic_https.skip.push(h);
      }
    }
  }

  // the own addresses are logged without what people look for (services/caddyOwnLogs.js)
  // the access from the cloud has an address of its own (services/mcp/cloudSignIn.js)
  let mcpCloudHost = null;
  try { mcpCloudHost = require('./mcp/cloudSignIn').domain(); } catch (err) { logger.warn({ err: err.message }, 'mcp cloud: its address unavailable'); }
  require('./caddyOwnLogs').apply(caddyConfig, [gcHost, ...vpnMgmtHosts, ...portalHosts, mcpCloudHost]);

  // L4 config
  if (l4Routes.length > 0) {
    const activeL4Routes = [];
    // A gateway on this very host (gatewayColocation.js): its tunnel IP is an
    // address of this host, Caddy's own listener holds the port there — Caddy
    // dials the LAN target itself instead. One interface scan per build.
    const colocation = require('./gatewayColocation');
    let hostAddrs = null;
    const seenGateways = new Map();
    const colocated = (ip) => {
      if (!hostAddrs) hostAddrs = colocation.localAddresses();
      const on = colocation.isColocatedTunnelIp(ip, hostAddrs);
      seenGateways.set(String(ip).trim().toLowerCase(), on);
      return on;
    };
    const noDirectTarget = (route, peerIp) => logger.warn(
      { routeId: route.id, gateway: peerIp },
      'L4 route: its gateway runs on this host and the LAN target cannot be dialled from here — listener left out',
    );
    for (const route of l4Routes) {
      // Scheduled access window — denied right now → omit the L4 listener
      // entirely (no static_response possible at layer4; the connection simply
      // is not accepted). Gated on rulesExist for the no-op no-rules case.
      if (rulesExist && require('./accessRules').isDenied('route', route.id, now)) continue;
      if (route.target_kind === 'gateway' && route.target_pool_id) {
        // Pool-aware: skip listener if pool is in outage. For load_balancing
        // mode we hand the FULL alive set + lb_policy to the L4 builder so
        // it can render multiple upstreams. Failover mode collapses to the
        // first alive (priority order).
        const resolved = resolveRouteUpstreams(route, { gatewayProxyPort });
        if (resolved.outage) continue;
        // A member on this host: its LAN target directly; none to dial → the
        // member is left out (never a self-dial into Caddy's own listener).
        const dials = [];
        for (const p of resolved.peers) {
          if (!colocated(p.ip)) { dials.push(p.ip + ':' + route.l4_listen_port); continue; }
          const direct = colocation.directL4Target(route, p.id);
          if (direct) dials.push(direct);
          else noDirectTarget(route, p.ip);
        }
        if (dials.length === 0) continue;
        const sep = dials[0].lastIndexOf(':');
        route.target_ip = dials[0].slice(0, sep);
        route.target_port = dials[0].slice(sep + 1);
        if (resolved.lb_policy && dials.length > 1) {
          // Stash for buildL4Route — non-DB hint, removed before persisting.
          route._poolUpstreams = dials;
          route._poolLbPolicy = resolved.lb_policy;
        }
      } else if (route.peer_id && route.allowed_ips) {
        // Peer-route: upstream = peer's WG IP + route.target_port.
        route.target_ip = route.allowed_ips.split('/')[0];
      } else if (route.target_kind === 'gateway' && route.target_peer_allowed_ips
          && route.target_peer_transport && route.target_peer_transport !== 'tunnel') {
        // Container gateway (docs/feature-con10er-integration.md §6.2/§6.3):
        // direct → its one mTLS port with SNI l4-<routeId>.gw.internal (no
        // UDP), local → its address in con10er-gc + listen port, plain.
        const ep = gatewayEndpointOfRoute(route, 'l4', { gatewayProxyPort });
        if (!ep || (ep.tls && route.l4_protocol === 'udp')) {
          logger.warn({ routeId: route.id, transport: route.target_peer_transport },
            'L4 route: container gateway has no usable address for this route — listener left out');
          continue;
        }
        route.target_ip = ep.host.includes(':') ? '[' + ep.host + ']' : ep.host;
        route.target_port = ep.port;
        if (ep.tls) route._upstreamTls = caddyTls(ep);
      } else if (route.target_kind === 'gateway' && route.target_peer_allowed_ips) {
        // Gateway-route: upstream = gateway-peer's WG IP + l4_listen_port.
        // The gateway container runs its own TcpProxyManager bound to
        // tunnel_ip:l4_listen_port and forwards to target_lan_host:
        // target_lan_port on the LAN — so Caddy on the server just
        // needs to hand the connection to the gateway's listener.
        const gwIp = route.target_peer_allowed_ips.split('/')[0];
        if (colocated(gwIp)) {
          const direct = colocation.directL4Target(route, route.target_peer_id);
          if (!direct) { noDirectTarget(route, gwIp); continue; }
          const sep = direct.lastIndexOf(':');
          route.target_ip = direct.slice(0, sep);
          route.target_port = direct.slice(sep + 1);
        } else {
          route.target_ip = gwIp;
          route.target_port = route.l4_listen_port;
        }
      }
      activeL4Routes.push(route);
    }
    // The config Caddy loads (built from the database) — what it assumed
    // about each gateway, for the heartbeat's re-check.
    if (!Array.isArray(injectedRoutes)) colocation.noteBuilt(seenGateways);

    const conflicts = validatePortConflicts(activeL4Routes);
    if (conflicts.length > 0) {
      throw new Error('L4 port conflicts: ' + conflicts.join('; '));
    }

    if (activeL4Routes.length > 0) {
      // Scanner ban (docs/feature-next-package.md §S1.1): the same waf_bans
      // list that produces the HTTP ban route becomes the FIRST route of every
      // L4 listener — banned source, `close`. Empty list → no extra route.
      let l4BanRanges = [];
      try { l4BanRanges = require('./wafBans').banRanges(); }
      catch (err) { logger.warn({ err: err.message }, 'waf: L4 ban list unavailable'); }
      // …and the bans of the IP block (services/ipBlock.js; not its lists)
      try { for (const r of require('./ipBlock').l4Ranges()) if (!l4BanRanges.includes(r)) l4BanRanges.push(r); }
      catch (err) { logger.warn({ err: err.message }, 'ip block: L4 ranges unavailable'); }
      caddyConfig.apps.layer4 = {
        servers: buildL4Servers(activeL4Routes, INTERNAL_ONLY_RANGES, { banRanges: l4BanRanges }),
      };
      // Connection rate (§S1.3): caddy-l4 logs every connection on the
      // `layer4` logger at DEBUG level; services/l4ConnGuard.js reads that
      // file. The logger only exists while an entry actually has a limit, so
      // a config without one is unchanged.
      const connGuard = require('./l4ConnGuard');
      if (activeL4Routes.some(connGuard.isArmed)) {
        caddyConfig.logging.logs.l4conn = connGuard.logConfig();
      }
    }
  }

  return caddyConfig;
}

// ─── Push config to Caddy Admin API ─────────────────────
let lastGoodConfig = null;

// Serialize all Caddy syncs through one promise chain so concurrent callers
// (CRUD's withCaddySync, the access reconciler's requestCaddySync, the
// monitor's coalesced sync) run one at a time — no overlapping POST /load, no
// stale-previousConfig clobber. Mirrors peers.js:_wgRewriteChain.
let _syncChain = Promise.resolve();
function syncToCaddy() {
  const queuedAt = Date.now();
  const run = () => _syncToCaddyInner({ queuedAt });
  _syncChain = _syncChain.then(run, run);
  // false or an error: what is stored is not there, and what runs is not known for sure (services/caddySync.js)
  return _syncChain.then((r) => { require('./caddySync').noted(r); return r; }, (err) => { require('./caddySync').noted(false); throw err; });
}

// A sync above this many ms is logged as a warning with its phases.
const SLOW_SYNC_MS = 2000;

// Phase timings of one sync (ms): queue = waiting for the syncs in front of
// it, read = GET /config/ (owner check, rollback copy), build, load = POST
// /load, verify = GET /config/ again, tls = local TLS self-test (+ restart).
// Logged with every sync, as a warning when slow — what a slow route delete
// waited for shows up in the server log.
function _logSyncTiming(timing, startedAt) {
  const ms = { ...timing.ms, total: Date.now() - startedAt };
  if (timing.queuedAt != null) ms.queue = startedAt - timing.queuedAt;
  const slow = ms.total + (ms.queue || 0) >= SLOW_SYNC_MS;
  logger[slow ? 'warn' : 'info']({ ms }, slow ? 'Caddy config sync slow' : 'Caddy config synced and verified');
}

// The last sync was refused because the web server belongs to another instance.
let foreignOwner = false;
const isForeign = () => foreignOwner;
/** Does the web server run what this instance gave it? Without a trace of an owner: no, it is not ours to take. */
async function isOurs() {
  let live = null;
  try { live = await caddyApi('/config/'); } catch { return false; }
  return extractOwner(live) === getOwnerId();
}
/** The file the web server starts with, as the database is now: a change that was refused and taken back stands in it otherwise. */
function persistStored() {
  if (process.env.NODE_ENV === 'test' || foreignOwner) return;
  try { _persistRuntimeJson(buildCaddyConfig()); } catch (err) { logger.warn({ err: err.message }, 'runtime.json not written after a refused change'); }
}

async function _syncToCaddyInner(timing = {}) {
  const startedAt = Date.now();
  timing.ms = {};
  let mark = startedAt;
  const lap = (name) => { const now = Date.now(); timing.ms[name] = now - mark; mark = now; };
  // Production-safety: skip sync in test env. caddyAdminClient's
  // caddyApi() also guards individually, but skipping the whole sync
  // here avoids even building the config and spares test runs from
  // uninterruptible "Caddy not reachable" throws downstream.
  if (process.env.NODE_ENV === 'test') return;

  let previousConfig = null;
  let readError = null;
  try {
    // caddyApi returns null (not throws) when Caddy is simply not running.
    previousConfig = await caddyApi('/config/');
  } catch (err) {
    readError = err;
  }
  lap('read');

  // Ownership guard: never overwrite a Caddy that belongs to a DIFFERENT
  // GateControl instance. The container runs network_mode: host, so
  // 127.0.0.1:2019 is shared with every host process (incl. dev/test runs in
  // .claude worktrees). Without this, a foreign process that forgot
  // NODE_ENV=test clobbers the live prod config (the 2026-06-25
  // ERR_SSL_PROTOCOL_ERROR incident). See caddyOwner.ownershipDecision:
  //   read-error → fail closed (cannot verify owner; don't risk a clobber)
  //   foreign    → refuse; proceed → null/fresh (claimable) or our own.
  const decision = ownershipDecision(previousConfig, readError, getOwnerId());
  if (decision === 'read-error') {
    foreignOwner = false; // nobody can say that now: tried on
    logger.error({ err: readError && readError.message }, 'Could not read live Caddy config to verify ownership — skipping sync');
    return false;
  }
  foreignOwner = decision === 'foreign';
  if (decision === 'foreign') {
    logger.error(
      { liveOwner: extractOwner(previousConfig), myOwner: getOwnerId() },
      'Live Caddy is owned by another GateControl instance — refusing /load to avoid clobbering it',
    );
    return false;
  }

  let caddyConfig = buildCaddyConfig();
  lap('build');

  // 1. Persist runtime.json FIRST so a Caddy restart always recovers
  //    the latest intended config even if /load corrupts live state.
  _persistRuntimeJson(caddyConfig);

  // 2. Fast path: live config update via /load (no downtime when it works).
  let result;
  try {
    result = await caddyApi('/load', {
      method: 'POST',
      body: JSON.stringify(caddyConfig),
    });
  } catch (loadErr) {
    // The wildcard of the VPN zone carries a DNS provider that Caddy
    // provisions at load time (credentials it finds invalid make the whole
    // load fail). Try once without it: does that load, the provider was the
    // cause — the wildcard stays suspended until the admin acts; otherwise it
    // was not, and the error goes on as before.
    const vpnCert = require('./vpnCert');
    loadErr.message = vpnCert.redact(loadErr.message);
    if (!(loadErr.status >= 400 && loadErr.status < 500) || !vpnCert.inConfig(caddyConfig)) throw loadErr;
    vpnCert.suspend(loadErr.message);
    const without = buildCaddyConfig();
    try {
      result = await caddyApi('/load', { method: 'POST', body: JSON.stringify(without) });
    } catch (retryErr) {
      vpnCert.unsuspend();
      throw loadErr;
    }
    _persistRuntimeJson(without);
    caddyConfig = without;
  }
  lap('load');

  if (result === null) {
    throw new Error('Caddy admin API is not reachable — route saved but not deployed. Restart Caddy or retry later.');
  }

  try {
    const check = await caddyApi('/config/');
    if (!check) throw new Error('Config verification failed');
    lap('verify');

    // 3. Real TLS self-test — admin API answering is not enough. Caddy
    //    can accept /load and still reject every TLS handshake with
    //    `internal error` after a bad listener transition. Detect that
    //    and automatically restart Caddy so it reloads the runtime.json
    //    we just wrote, with a clean TLS state.
    const sni = _managementHost(caddyConfig);
    if (sni) {
      const tlsOk = await _verifyLocalTls(sni);
      if (!tlsOk) {
        logger.warn({ sni }, 'Caddy /load succeeded but local TLS handshake fails — restarting Caddy');
        try {
          await _restartCaddyViaSupervisor();
          await new Promise((r) => setTimeout(r, 3000));
          logger.info('Caddy restarted — serving from runtime.json');
        } catch (restartErr) {
          logger.error({ err: restartErr.message }, 'Automatic Caddy restart failed — manual `docker compose restart` required');
        }
      }
    }

    lap('tls');
    lastGoodConfig = caddyConfig;
    _logSyncTiming(timing, startedAt);
  } catch (verifyErr) {
    logger.error({ error: verifyErr.message }, 'Caddy config verification failed — rolling back');
    if (previousConfig) {
      try {
        await caddyApi('/load', {
          method: 'POST',
          body: JSON.stringify(previousConfig),
        });
        logger.info('Caddy config rolled back to previous state');
      } catch (rollbackErr) {
        logger.error({ error: rollbackErr.message }, 'Caddy rollback also failed');
      }
    }
    throw verifyErr;
  }

  return true;
}

module.exports = {
  caddyApi,
  buildCaddyConfig,
  effectiveAcmeEmail,
  syncToCaddy,
  isForeign,
  isOurs,
  persistStored,
  getAclPeers,
  setAclPeers,
  _caddyApi,
  renderMaintenancePage,
  resolveRouteUpstreams,
  buildPoolOutageBlock,
};

module.exports.__test = Object.assign({}, module.exports.__test, { buildExternalBlockHandler, applyVpnCertTls, SENSITIVE_LOG_HEADERS, canonicalHeaderKey, sensitiveHeaderLogFields });
