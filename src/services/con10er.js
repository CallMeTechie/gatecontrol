'use strict';

/**
 * CON10ER integration (docs/feature-con10er-integration.md).
 *
 * CON10ER (self-hosted container management) uses GateControl as its public
 * entrance: per CON10ER host one container gateway (gateway_meta.kind =
 * 'container'), and the routes to its containers are declared by CON10ER
 * (PUT /routes) and owned by it (routes.managed_by = installation_id).
 *
 * Everything here is scoped to ONE installation: a gateway or route of
 * another installation — or one made by hand in GateControl — is never
 * listed, changed or deleted, and a hostname/port it holds is a conflict.
 *
 * Errors are IntegrationError { status, code, message, field } — the router
 * turns them into { ok: false, error: { code, message, field } }.
 */

const crypto = require('node:crypto');
const { getDb } = require('../db/connection');
const config = require('../../config/default');
const logger = require('../utils/logger');
const { validateDomain, isPortBlocked, sanitize } = require('../utils/validate');
const routePaths = require('./routePaths');

const API_LEVEL = 1;
const API_LEVEL_MIN = 1;
// con10er-v0.2: the additions of contract §10 (info.token, requests_per_minute, check, http.waf, l4.tls)
const CAPABILITIES = ['transport-tunnel', 'transport-direct', 'transport-local', 'path-routes', 'con10er-v0.2'];
const RPM_WINDOW_MS = 5 * 60 * 1000;
const CHECK_TIMEOUT_MS = 10 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REF_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const HOST_RE = /^[a-zA-Z0-9._-]{1,253}$/;
const ENDPOINT_HOST_RE = /^(?:[a-zA-Z0-9.-]{1,253}|[0-9a-fA-F:]{2,45})$/;
const MAX_ROUTES = 1000;
const ACCESS_LOG_MAX = 1000;
const ALIVE_MS = 90 * 1000;
// Listen ports CON10ER may never take (contract §4.4) on top of
// utils/validate isPortBlocked (80, 443, 2019, 3000, 51820 by default).
const EXTRA_BLOCKED_PORTS = [22];

class IntegrationError extends Error {
  constructor(status, code, message, field) {
    super(message || code);
    this.status = status;
    this.code = code;
    if (field) this.field = field;
  }
}

const bad = (message, field) => new IntegrationError(400, 'invalid', message, field);

function baseUrl() {
  return String(config.app.baseUrl || process.env.GC_BASE_URL || '').replace(/\/+$/, '');
}

function isUuid(v) { return typeof v === 'string' && UUID_RE.test(v); }

function stableJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
}

function isoOf(ms) { return ms ? new Date(Number(ms)).toISOString() : null; }

function wgPort() {
  const ep = String(process.env.GC_WG_ENDPOINT || '');
  const m = ep.match(/:(\d{1,5})$/);
  return Number(m ? m[1] : (process.env.GC_WG_PORT || 51820)) || 51820;
}

// ─── Register / info ──────────────────────────────────────────────────────

/**
 * POST /register: bind the token to the installation (idempotent for the
 * same id; another id → 403 installation_mismatch). A full-access token
 * (tests) binds nothing.
 */
function register(auth, body) {
  const b = body || {};
  if (!isUuid(b.installation_id)) throw bad('installation_id must be a UUID', 'installation_id');
  const id = b.installation_id.toLowerCase();
  const name = b.name == null ? null : String(b.name).trim().slice(0, 253);
  const version = b.con10er_version == null ? null : String(b.con10er_version).trim().slice(0, 32);
  if (!auth.fullAccess) {
    const ok = require('./tokens').bindInstallation(auth.tokenId, id);
    if (!ok) throw new IntegrationError(403, 'installation_mismatch', 'This token belongs to another CON10ER installation');
  }
  getDb().prepare(`INSERT INTO con10er_installations (installation_id, name, con10er_version, last_seen_at)
      VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(installation_id) DO UPDATE SET name = COALESCE(excluded.name, name),
        con10er_version = COALESCE(excluded.con10er_version, con10er_version), last_seen_at = datetime('now')`)
    .run(id, name, version);
  try {
    require('./activity').log('con10er_registered', `CON10ER installation ${name || id} registered`, {
      source: 'api', severity: 'info', details: { installation_id: id, name, con10er_version: version, tokenId: auth.tokenId },
    });
  } catch (err) { logger.debug({ err: err.message }, 'activity log (con10er_registered) failed'); }
  return { installation_id: id };
}

function touchInstallation(id) {
  try { getDb().prepare("UPDATE con10er_installations SET last_seen_at = datetime('now') WHERE installation_id = ?").run(id); } catch { /* best effort */ }
}

function limitInfo(key, used) {
  const license = require('./license');
  return { used, limit: license.getFeatureLimit(key) };
}

/** contract §10.1: the calling token → { created_at, created_by, scope, last_used_at } or null */
function tokenInfo(tokenId) {
  if (tokenId == null) return null;
  const row = getDb().prepare('SELECT created_at, last_used_at, user_id, scopes FROM api_tokens WHERE id = ?').get(tokenId);
  if (!row) return null;
  let scopes = [];
  try { scopes = JSON.parse(row.scopes) || []; } catch { scopes = []; }
  let createdBy = 'admin';
  if (row.user_id != null) {
    const u = getDb().prepare('SELECT username FROM users WHERE id = ?').get(row.user_id);
    if (u && u.username) createdBy = u.username;
  }
  return {
    created_at: sqlIso(row.created_at),
    created_by: createdBy,
    scope: scopes.includes('integration') ? 'integration' : (scopes.includes('full-access') ? 'full-access' : null),
    last_used_at: sqlIso(row.last_used_at),
  };
}

/** GET /info */
async function info(installationId, tokenId = null) {
  const license = require('./license');
  const db = getDb();
  let ips = { v4: null, v6: null };
  try { ips = await require('./domains').getServerPublicIps(); } catch (err) { logger.debug({ err: err.message }, 'con10er info: public IPs unknown'); }
  let acmeEmail = '';
  try { acmeEmail = String(require('./settings').get('caddy.acme_email', '') || '').trim(); } catch { acmeEmail = ''; }
  if (!acmeEmail) acmeEmail = String((config.caddy && config.caddy.email) || '').trim();
  const acmeCa = String((config.caddy && config.caddy.acmeCa) || '');
  const count = (sql) => db.prepare(sql).get().n;
  return {
    gatecontrol_version: require('../../package.json').version,
    api_level: API_LEVEL,
    api_level_min: API_LEVEL_MIN,
    server_url: baseUrl(),
    public_ipv4: ips.v4 || null,
    public_ipv6: ips.v6 || null,
    wireguard_port: wgPort(),
    installation_id: installationId || null,
    license: {
      plan: license.getPlan(),
      api_tokens: license.hasFeature('api_tokens'),
      http_routes: limitInfo('http_routes', count("SELECT COUNT(*) AS n FROM routes WHERE route_type = 'http' OR route_type IS NULL")),
      l4_routes: limitInfo('l4_routes', count("SELECT COUNT(*) AS n FROM routes WHERE route_type = 'l4'")),
      gateway_peers: limitInfo('gateway_peers', count("SELECT COUNT(*) AS n FROM peers WHERE peer_type = 'gateway'")),
      gateway_tcp_routing: license.hasFeature('gateway_tcp_routing'),
      route_auth: license.hasFeature('route_auth'),
      waf: license.hasFeature('waf'),
    },
    capabilities: CAPABILITIES.slice(),
    acme: { email: acmeEmail || null, staging: /staging/i.test(acmeCa) },
    ui_url: baseUrl(),
    token: tokenInfo(tokenId),
  };
}

// ─── Gateways ─────────────────────────────────────────────────────────────

const GW_SELECT = `
  SELECT p.id, p.name, p.allowed_ips, p.enabled,
         gm.kind, gm.managed_by, gm.external_ref, gm.transport, gm.endpoint_host, gm.endpoint_port,
         gm.local_address, gm.last_seen_at, gm.first_seen_at, gm.last_health, gm.last_config_hash, gm.cert_not_after
  FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id
  WHERE p.peer_type = 'gateway' AND gm.managed_by = ?`;

function gatewayRow(installationId, id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return null;
  return getDb().prepare(GW_SELECT + ' AND p.id = ?').get(installationId, n) || null;
}

function formatGateway(row, rpm) {
  const gateways = require('./gateways');
  const tel = gateways.containerTelemetry(row.last_health);
  const routeCount = getDb().prepare("SELECT COUNT(*) AS n FROM routes WHERE target_kind = 'gateway' AND target_peer_id = ?").get(row.id).n;
  let hash = null;
  try { hash = gateways.computeConfigHash(row.id); } catch (err) { logger.warn({ err: err.message, peerId: row.id }, 'con10er: config hash failed'); }
  const paired = !!row.first_seen_at
    || !!getDb().prepare('SELECT 1 FROM gateway_pairing_codes WHERE peer_id = ? AND consumed_at IS NOT NULL').get(row.id);
  return {
    id: row.id,
    external_ref: row.external_ref,
    name: row.name,
    transport: row.transport || 'tunnel',
    endpoint: row.transport === 'direct' && row.endpoint_host ? { host: row.endpoint_host, port: row.endpoint_port } : null,
    paired,
    alive: !!(row.last_seen_at && Date.now() - Number(row.last_seen_at) < ALIVE_MS),
    last_seen: isoOf(row.last_seen_at),
    version: tel.version,
    capabilities: tel.capabilities,
    networks: tel.networks,
    local_address: row.local_address || null,
    tunnel_ip: (row.transport || 'tunnel') === 'tunnel' ? require('./gatewayEndpoint').tunnelIp(row.allowed_ips) : null,
    route_count: routeCount,
    config_hash: hash,
    cert_not_after: row.cert_not_after || null,
    // contract §10.2: mean of the last 5 minutes from the access log, null without a log
    requests_per_minute: rpm === undefined ? null : rpm,
  };
}

/** sqlite datetime ('YYYY-MM-DD HH:MM:SS', UTC) or ISO → ISO, else null. */
function sqlIso(v) {
  if (!v) return null;
  const s = String(v);
  const ms = Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Requests per minute per gateway (contract §10.2): entries of Caddy's
 * access.log in the last 5 minutes for the domains of this installation's
 * routes on each gateway, / 5. → Map(peerId → number | null); null for every
 * gateway when there is no access log.
 */
async function requestsPerMinute(installationId, peerIds) {
  const accessLog = require('./accessLog');
  const out = new Map(peerIds.map((id) => [id, null]));
  if (!require('node:fs').existsSync(accessLog.LOG_FILE)) return out;
  for (const id of peerIds) out.set(id, 0);
  const peerOf = new Map();
  for (const r of getDb().prepare("SELECT domain, target_peer_id FROM routes WHERE managed_by = ? AND domain IS NOT NULL AND domain != ''").all(installationId)) {
    if (out.has(r.target_peer_id)) peerOf.set(String(r.domain).toLowerCase(), r.target_peer_id);
  }
  const counts = new Map();
  if (peerOf.size) {
    let all = [];
    try { all = await accessLog.entries(); } catch (err) { logger.debug({ err: err.message }, 'con10er: access log unreadable'); return new Map(peerIds.map((id) => [id, null])); }
    const since = Date.now() - RPM_WINDOW_MS;
    for (let i = all.length - 1; i >= 0; i--) {
      const e = all[i];
      if (e.ts < since) break;
      const pid = peerOf.get(String(e.host || '').toLowerCase().replace(/:\d+$/, ''));
      if (pid != null) counts.set(pid, (counts.get(pid) || 0) + 1);
    }
  }
  for (const id of peerIds) out.set(id, Math.round(((counts.get(id) || 0) / 5) * 10) / 10);
  return out;
}

async function formatGatewayWithRpm(installationId, row) {
  const rpm = await requestsPerMinute(installationId, [row.id]);
  return formatGateway(row, rpm.get(row.id));
}

async function listGateways(installationId) {
  const rows = getDb().prepare(GW_SELECT + ' ORDER BY p.id').all(installationId);
  const rpm = await requestsPerMinute(installationId, rows.map((r) => r.id));
  return rows.map((r) => formatGateway(r, rpm.get(r.id)));
}

function parseTransport(v, field = 'transport') {
  const { TRANSPORTS } = require('./gatewayEndpoint');
  if (!TRANSPORTS.includes(v)) throw bad('transport must be tunnel, direct or local', field);
  return v;
}

function parseEndpoint(ep) {
  if (!ep || typeof ep !== 'object') throw bad('endpoint { host, port } is required for transport direct', 'endpoint');
  const host = typeof ep.host === 'string' ? ep.host.trim().toLowerCase() : '';
  if (!ENDPOINT_HOST_RE.test(host) || host.startsWith('-')) throw bad('endpoint.host must be a host name or IP address', 'endpoint.host');
  const port = Number(ep.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad('endpoint.port must be 1..65535', 'endpoint.port');
  return { host, port };
}

/** A peer name that is free (peers.name is unique): "<name>", "<name>-2", … */
function freePeerName(raw) {
  const { validatePeerName } = require('../utils/validate');
  let base = String(raw || '').trim().replace(/[^A-Za-z0-9 ._-]/g, '-').slice(0, 56) || 'con10er-gateway';
  if (validatePeerName(base)) base = 'con10er-gateway';
  const db = getDb();
  if (!db.prepare('SELECT 1 FROM peers WHERE name = ?').get(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const n = base + '-' + i;
    if (!db.prepare('SELECT 1 FROM peers WHERE name = ?').get(n)) return n;
  }
  return base + '-' + crypto.randomBytes(3).toString('hex');
}

function pairingOut(peerId) {
  const { code, expiresAt } = require('./gateways').createPairingCode(peerId);
  return { code, expires_at: new Date(expiresAt).toISOString() };
}

/** POST /gateways → { status: 200|201, gateway, pairing } */
async function createGateway(installationId, body) {
  const b = body || {};
  if (typeof b.external_ref !== 'string' || !REF_RE.test(b.external_ref)) throw bad('external_ref must match [A-Za-z0-9._:-]{1,128}', 'external_ref');
  const existing = getDb().prepare(GW_SELECT + ' AND gm.external_ref = ?').get(installationId, b.external_ref);
  if (existing) return { status: 200, gateway: await formatGatewayWithRpm(installationId, existing), pairing: pairingOut(existing.id) };

  const transport = parseTransport(b.transport === undefined ? 'tunnel' : b.transport);
  const endpoint = transport === 'direct' ? parseEndpoint(b.endpoint) : null;
  if (b.name !== undefined && (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 63)) throw bad('name must be 1..63 characters', 'name');
  const name = freePeerName(b.name || b.external_ref);
  let created;
  try {
    created = await require('./gateways').createGateway({
      name, platform: 'con10er', kind: 'container', managedBy: installationId, externalRef: b.external_ref,
      transport, endpointHost: endpoint ? endpoint.host : null, endpointPort: endpoint ? endpoint.port : null,
    });
  } catch (err) {
    if (/License limit reached: gateway_peers/.test(err.message)) {
      throw new IntegrationError(402, 'license_limit', 'Gateway limit of the licence reached', 'gateway_peers');
    }
    throw err;
  }
  if (transport === 'direct') {
    try { require('./gatewayCa').ensure(); } catch (err) { logger.warn({ err: err.message }, 'gateway CA not ready'); }
  }
  try {
    require('./activity').log('con10er_gateway_created', `CON10ER gateway "${name}" created (${transport})`, {
      source: 'api', severity: 'info', details: { peerId: created.peer.id, installation_id: installationId, external_ref: b.external_ref, transport },
    });
  } catch { /* best effort */ }
  return { status: 201, gateway: await formatGatewayWithRpm(installationId, gatewayRow(installationId, created.peer.id)), pairing: pairingOut(created.peer.id) };
}

function notFound(what = 'gateway') { return new IntegrationError(404, 'not_found', what + ' not found'); }

/** PATCH /gateways/:id { transport?, endpoint?, name? } → { gateway, pairing? } */
async function patchGateway(installationId, id, body) {
  const row = gatewayRow(installationId, id);
  if (!row) throw notFound();
  const b = body || {};
  const db = getDb();
  const cur = row.transport || 'tunnel';
  const transport = b.transport === undefined ? cur : parseTransport(b.transport);
  let endpoint = null;
  if (transport === 'direct') {
    endpoint = b.endpoint !== undefined ? parseEndpoint(b.endpoint)
      : (row.endpoint_host ? { host: row.endpoint_host, port: row.endpoint_port } : parseEndpoint(null));
  } else if (b.endpoint !== undefined && b.endpoint !== null) {
    throw bad('endpoint only with transport direct', 'endpoint');
  }
  let name = null;
  if (b.name !== undefined) {
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 63) throw bad('name must be 1..63 characters', 'name');
    if (b.name.trim() !== row.name) name = freePeerName(b.name);
  }
  // Routes that need UDP stay with a tunnel (direct cannot carry UDP).
  if (transport === 'direct' && db.prepare("SELECT 1 FROM routes WHERE target_peer_id = ? AND route_type = 'l4' AND l4_protocol = 'udp'").get(row.id)) {
    throw bad('the gateway has UDP routes — UDP needs transport tunnel', 'transport');
  }

  const transportChanged = transport !== cur;
  const endpointChanged = transport === 'direct' && (!row.endpoint_host || endpoint.host !== row.endpoint_host || endpoint.port !== row.endpoint_port);
  db.prepare(`UPDATE gateway_meta SET transport = ?, endpoint_host = ?, endpoint_port = ?,
      cert_not_after = CASE WHEN ? THEN NULL ELSE cert_not_after END,
      local_address = CASE WHEN ? THEN NULL ELSE local_address END
    WHERE peer_id = ?`).run(transport, endpoint ? endpoint.host : null, endpoint ? endpoint.port : null,
    transportChanged ? 1 : 0, transportChanged && transport !== 'local' ? 1 : 0, row.id);
  if (name) db.prepare("UPDATE peers SET name = ?, updated_at = datetime('now') WHERE id = ?").run(name, row.id);

  let pairing = null;
  if (transportChanged) {
    // Old WireGuard peer out (or in), the old certificate no longer counts
    // (cert_not_after cleared; direct requests a new one with POST /gateway/cert).
    await require('./peers').rewriteWgConfig();
    if (cur === 'tunnel') {
      try { await require('./wireguard').removePeer(db.prepare('SELECT public_key FROM peers WHERE id = ?').get(row.id).public_key); } catch { /* not in the interface */ }
    }
    // A new gateway.env for the new transport (keys only with tunnel):
    // CON10ER redeems it and writes it into the gateway's volume.
    pairing = pairingOut(row.id);
    try {
      require('./activity').log('con10er_gateway_transport', `CON10ER gateway "${row.name}": transport ${cur} → ${transport}`, {
        source: 'api', severity: 'info', details: { peerId: row.id, installation_id: installationId, from: cur, to: transport },
      });
    } catch { /* best effort */ }
  }
  if (transportChanged || endpointChanged) {
    try { await require('./caddyConfig').syncToCaddy(); } catch (err) { logger.warn({ err: err.message, peerId: row.id }, 'Caddy sync after a gateway transport change failed'); }
  }
  require('./gateways').notifyConfigChanged(row.id).catch(() => {});
  return { gateway: await formatGatewayWithRpm(installationId, gatewayRow(installationId, row.id)), ...(pairing ? { pairing } : {}) };
}

/** Direct transport: does a TLS handshake (mTLS, SNI api.gw.internal) to endpoint host:port succeed? */
function tlsHandshake(ep, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); try { sock.destroy(); } catch { /* gone */ } resolve(v); };
    let sock;
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs);
    try {
      const creds = require('./gatewayCa').clientCredentials();
      sock = require('node:tls').connect({
        host: ep.host, port: ep.port, servername: ep.tls.server_name,
        cert: creds.cert, key: creds.key, ca: creds.ca, minVersion: 'TLSv1.3',
      }, () => finish({ ok: true, error: null }));
      sock.on('error', (err) => finish({ ok: false, error: err.code || err.message }));
    } catch (err) { finish({ ok: false, error: err.message }); }
  });
}

/** Probe through the data path (contract §10.3): Host probe.gw.internal to the proxy, as Caddy dials it. */
function probeRequest(ep, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v); };
    let req;
    const timer = setTimeout(() => { if (req) req.destroy(); finish({ ok: false, status: null, error: 'timeout' }); }, timeoutMs);
    try {
      const r = require('./gatewayEndpoint').requestOptions(ep, { path: '/', method: 'GET', agent: false, headers: { Host: 'probe.gw.internal', Accept: 'application/json' } });
      req = r.mod.request(r.options, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (body.length < 4096) body += c; });
        res.on('end', () => {
          let j = null;
          try { j = JSON.parse(body); } catch { j = null; }
          const ok = res.statusCode === 200 && !!(j && j.ok === true);
          finish({ ok, status: res.statusCode, error: ok ? null : (res.statusCode === 200 ? 'unexpected_body' : 'http_' + res.statusCode) });
        });
      });
      req.on('error', (err) => finish({ ok: false, status: null, error: err.code || err.message }));
      req.end();
    } catch (err) { finish({ ok: false, status: null, error: err.message }); }
  });
}

/**
 * POST /gateways/:id/check (contract §10.3): GateControl → gateway, synchronous,
 * at most 10 s, the three checks in parallel.
 * → { status: 200|503, body: { gc_to_gateway, port_reachable, probe } }
 */
async function checkGateway(installationId, id) {
  const row = gatewayRow(installationId, id);
  if (!row) throw notFound();
  const meta = getDb().prepare(`SELECT p.allowed_ips, gm.transport, gm.endpoint_host, gm.endpoint_port, gm.local_address, gm.proxy_port, gm.api_port
    FROM gateway_meta gm JOIN peers p ON p.id = gm.peer_id WHERE gm.peer_id = ?`).get(row.id);
  const { endpointOf } = require('./gatewayEndpoint');
  const transport = meta.transport || 'tunnel';
  const httpEp = endpointOf(meta, 'http');
  const apiEp = endpointOf(meta, 'api');
  const t = CHECK_TIMEOUT_MS;
  const [status, port, probe] = await Promise.all([
    require('./gateways').mgmtStatus(row.id, t),
    transport === 'direct' ? (apiEp ? tlsHandshake(apiEp, t) : Promise.resolve({ ok: false, error: 'no_address' })) : Promise.resolve(null),
    httpEp ? probeRequest(httpEp, t) : Promise.resolve({ ok: false, status: null, error: 'no_address' }),
  ]);
  const body = {
    gc_to_gateway: { ok: !!status.ok, latency_ms: status.ok ? status.latency_ms : null, error: status.ok ? null : status.error },
    port_reachable: port,
    probe,
  };
  return { status: status.ok ? 200 : 503, body };
}

/** DELETE /gateways/:id — the gateway and every route of this installation that targets it. */
async function deleteGateway(installationId, id) {
  const row = gatewayRow(installationId, id);
  if (!row) throw notFound();
  const db = getDb();
  const routeIds = db.prepare('SELECT id FROM routes WHERE managed_by = ? AND target_peer_id = ?').all(installationId, row.id).map((r) => r.id);
  db.transaction(() => {
    for (const rid of routeIds) {
      db.prepare('DELETE FROM routes WHERE id = ?').run(rid);
      require('./accessRules').deleteForTarget('route', rid);
    }
  })();
  // peers.remove takes the WireGuard peer out and syncs Caddy once
  await require('./peers').remove(row.id);
  try { require('./dns').rebuildNow(); } catch { /* best effort */ }
  try {
    require('./activity').log('con10er_gateway_deleted', `CON10ER gateway "${row.name}" deleted (${routeIds.length} routes)`, {
      source: 'api', severity: 'warning', details: { peerId: row.id, installation_id: installationId, routes: routeIds },
    });
  } catch { /* best effort */ }
  return { deleted_routes: routeIds.length };
}

// ─── Routes ───────────────────────────────────────────────────────────────

function hostTarget(t, field) {
  if (!t || typeof t !== 'object') throw bad('target { host, port } is required', field);
  const host = typeof t.host === 'string' ? t.host.trim() : '';
  if (!HOST_RE.test(host)) throw bad('target.host must match [a-zA-Z0-9._-]{1,253}', field + '.host');
  const port = Number(t.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad('target.port must be 1..65535', field + '.port');
  return { host, port };
}

function ipAllowRules(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw bad('ip_allow must be an array', 'http.ip_allow');
  if (list.length > 200) throw bad('at most 200 ip_allow entries', 'http.ip_allow');
  const ipaddr = require('ipaddr.js');
  return list.map((v, i) => {
    const s = typeof v === 'string' ? v.trim() : '';
    try {
      if (s.includes('/')) { const [a, p] = ipaddr.parseCIDR(s); return { type: 'cidr', value: a.toString() + '/' + p }; }
      if (ipaddr.isValid(s)) return { type: 'ip', value: ipaddr.process(s).toString() };
    } catch { /* below */ }
    throw bad('not an IP address or CIDR range', `http.ip_allow[${i}]`);
  });
}

const bool = (v, def, field) => {
  if (v === undefined || v === null) return def;
  if (typeof v !== 'boolean') throw bad(field + ' must be boolean', field);
  return v;
};

/**
 * Validate one RouteSpec → { ref, spec (canonical), cols } — throws
 * IntegrationError invalid with field. `gwOf(id)` gives the installation's
 * gateway row or null.
 */
function normalizeSpec(raw, gwOf) {
  if (!raw || typeof raw !== 'object') throw bad('route must be an object', 'routes');
  if (typeof raw.external_ref !== 'string' || !REF_RE.test(raw.external_ref)) throw bad('external_ref must match [A-Za-z0-9._:-]{1,128}', 'external_ref');
  const type = raw.type === undefined ? 'http' : raw.type;
  if (type !== 'http' && type !== 'l4') throw bad('type must be http or l4', 'type');
  const gw = gwOf(raw.gateway_id);
  if (!gw) throw bad('gateway_id is not a gateway of this installation', 'gateway_id');
  const enabled = bool(raw.enabled, true, 'enabled');
  let domain = raw.domain == null || raw.domain === '' ? null : String(raw.domain).trim().toLowerCase().replace(/\.$/, '');
  if (type === 'http' && !domain) throw bad('domain is required', 'domain');
  if (domain && validateDomain(domain)) throw bad('domain is not a valid host name', 'domain');

  if (type === 'http') {
    const h = raw.http;
    if (!h || typeof h !== 'object') throw bad('http is required for type http', 'http');
    if (raw.l4 != null) throw bad('l4 must be null for type http', 'l4');
    const target = hostTarget(h.target, 'http.target');
    let paths;
    try { paths = routePaths.normalizePaths(h.paths, 'http.paths'); } catch (err) { throw bad(err.message, err.field); }
    const httpsRedirect = bool(h.https_redirect, true, 'http.https_redirect');
    const hsts = bool(h.hsts, false, 'http.hsts');
    if (hsts && !httpsRedirect) throw bad('hsts needs https_redirect', 'http.hsts');
    const maxBody = h.max_body_mb == null ? 0 : Number(h.max_body_mb);
    if (!Number.isInteger(maxBody) || maxBody < 0 || maxBody > 4096) throw bad('max_body_mb must be 0..4096', 'http.max_body_mb');
    const backendHttps = bool(h.backend_https, false, 'http.backend_https');
    const routeLogin = bool(h.route_login, false, 'http.route_login');
    // contract §10.4: optional; only in the canonical spec when sent (older specs stay unchanged)
    const waf = h.waf === undefined || h.waf === null ? undefined : bool(h.waf, false, 'http.waf');
    const ipAllow = ipAllowRules(h.ip_allow);
    const spec = {
      external_ref: raw.external_ref, domain, type, gateway_id: gw.id, enabled,
      http: {
        target, paths: paths.map((p) => ({ prefix: p.prefix, target: { host: p.target_host, port: p.target_port }, strip_prefix: p.strip_prefix })),
        backend_https: backendHttps, https_redirect: httpsRedirect, hsts, max_body_mb: maxBody,
        route_login: routeLogin, ip_allow: ipAllow.map((r) => r.value), waf,
      },
      l4: null,
    };
    return {
      ref: raw.external_ref, spec, gw,
      cols: {
        domain, route_type: 'http', target_peer_id: gw.id, target_lan_host: target.host, target_lan_port: target.port,
        target_port: target.port, l4_protocol: null, l4_listen_port: null, l4_tls_mode: null,
        https_enabled: httpsRedirect ? 1 : 0, hsts_enabled: hsts ? 1 : 0, max_body_mb: maxBody,
        backend_https: backendHttps ? 1 : 0, enabled: enabled ? 1 : 0, paths: routePaths.toColumn(paths),
      },
      routeLogin, ipAllow, waf,
    };
  }

  const l = raw.l4;
  if (!l || typeof l !== 'object') throw bad('l4 is required for type l4', 'l4');
  if (raw.http != null) throw bad('http must be null for type l4', 'http');
  const protocol = l.protocol === undefined ? 'tcp' : l.protocol;
  if (protocol !== 'tcp' && protocol !== 'udp') throw bad('protocol must be tcp or udp', 'l4.protocol');
  if (protocol === 'udp' && (gw.transport || 'tunnel') !== 'tunnel') throw bad('udp needs a gateway with transport tunnel', 'l4.protocol');
  const listen = Number(l.listen_port);
  if (!Number.isInteger(listen) || listen < 1 || listen > 65535) throw bad('listen_port must be 1..65535', 'l4.listen_port');
  if (isPortBlocked(listen) || EXTRA_BLOCKED_PORTS.includes(listen)) throw bad('listen_port ' + listen + ' is reserved', 'l4.listen_port');
  const target = hostTarget(l.target, 'l4.target');
  // contract §10.4: TLS for L4 — none (default) or terminate (GateControl's own certificate, plain TCP to the gateway)
  const tls = l.tls === undefined || l.tls === null ? 'none' : l.tls;
  if (tls !== 'none' && tls !== 'terminate') throw bad('tls must be none or terminate', 'l4.tls');
  if (tls === 'terminate' && protocol !== 'tcp') throw bad('tls terminate needs protocol tcp', 'l4.tls');
  if (tls === 'terminate' && !domain) throw bad('tls terminate needs a domain', 'domain');
  const spec = {
    external_ref: raw.external_ref, domain, type, gateway_id: gw.id, enabled,
    http: null, l4: { protocol, listen_port: listen, target, ...(tls === 'terminate' ? { tls } : {}) },
  };
  return {
    ref: raw.external_ref, spec, gw,
    cols: {
      domain, route_type: 'l4', target_peer_id: gw.id, target_lan_host: target.host, target_lan_port: target.port,
      target_port: target.port, l4_protocol: protocol, l4_listen_port: String(listen), l4_tls_mode: tls,
      https_enabled: 0, hsts_enabled: 0, max_body_mb: 0, backend_https: 0, enabled: enabled ? 1 : 0, paths: null,
    },
    routeLogin: false, ipAllow: [], waf: undefined,
  };
}

function tlsShape(row) {
  if (!row) return { status: 'none', not_after: null };
  const map = { issued: 'valid', internal: 'valid', pending: 'pending', failed: 'error', paused: 'paused', none: 'none' };
  return { status: map[row.state] || 'pending', not_after: row.not_after || null };
}

/** TLS state per domain (tlsGuard), one query. */
function tlsByDomain(domains) {
  const list = [...new Set(domains.filter(Boolean))];
  if (!list.length) return new Map();
  try {
    const tlsGuard = require('./tlsGuard');
    // A name without HTTPS redirect counts as kind 'none' in the TLS guard, yet
    // Caddy holds a certificate for it all the same: report the stored row.
    return new Map(tlsGuard.statusFor(list).map((h) => {
      if (h.kind === 'none' || h.state === 'none') {
        const row = tlsGuard.getRow(h.host);
        if (row && row.state && row.state !== 'internal') return [h.host, { ...h, state: row.state, not_after: row.not_after || null, issuer: row.issuer || null, last_error: row.last_error || null, last_attempt_at: row.last_attempt_at || null }];
      }
      return [h.host, h];
    }));
  } catch (err) {
    logger.warn({ err: err.message }, 'con10er: tls status unavailable');
    return new Map();
  }
}

function uiUrl(routeId) { return baseUrl() + '/routes/' + routeId; }

/** Protection of a route as CON10ER may read it (never changes it). */
function protectionOf(row) {
  const db = getDb();
  const ra = db.prepare('SELECT auth_type FROM route_auth WHERE route_id = ?').get(row.id);
  const method = ra ? (ra.auth_type === 'email' || ra.auth_type === 'email_code' ? 'email' : ra.auth_type === 'totp' ? 'totp' : 'password') : null;
  return {
    route_auth: method,
    waf: !!row.waf_enabled,
    ip_filter: !!row.ip_filter_enabled,
    rate_limit: !!row.rate_limit_enabled,
    bot_blocker: !!row.bot_blocker_enabled,
  };
}

/** The RouteSpec of a stored row (from managed_spec; the live columns win for what CON10ER owns). */
function specOfRow(row) {
  let spec = null;
  try { spec = row.managed_spec ? JSON.parse(row.managed_spec) : null; } catch { spec = null; }
  const type = row.route_type === 'l4' ? 'l4' : 'http';
  const base = spec && typeof spec === 'object' ? spec : {};
  const target = { host: row.target_lan_host, port: row.target_lan_port };
  return {
    external_ref: row.external_ref,
    domain: row.domain || null,
    type,
    gateway_id: row.target_peer_id,
    enabled: !!row.enabled,
    http: type === 'http' ? {
      target,
      paths: routePaths.apiPaths(row.paths),
      backend_https: !!row.backend_https,
      https_redirect: !!row.https_enabled,
      hsts: !!row.hsts_enabled,
      max_body_mb: Number(row.max_body_mb) || 0,
      route_login: base.http ? !!base.http.route_login : false,
      ip_allow: base.http && Array.isArray(base.http.ip_allow) ? base.http.ip_allow : [],
      waf: !!row.waf_enabled,
    } : null,
    l4: type === 'l4' ? { protocol: row.l4_protocol === 'udp' ? 'udp' : 'tcp', listen_port: Number(row.l4_listen_port), target,
      tls: row.l4_tls_mode === 'terminate' ? 'terminate' : 'none' } : null,
  };
}

/** GET /routes */
function getRoutes(installationId) {
  const rows = getDb().prepare('SELECT * FROM routes WHERE managed_by = ? ORDER BY id').all(installationId);
  const tls = tlsByDomain(rows.map((r) => r.domain));
  return rows.map((r) => ({
    ...specOfRow(r),
    id: r.id,
    tls: hasCert(r) ? tlsShape(tls.get(r.domain)) : { status: 'none', not_after: null },
    ui_url: uiUrl(r.id),
    protection: protectionOf(r),
  }));
}

/**
 * Conflicts of a planned route with what others own: another route (made by
 * hand or by another installation) with this hostname → conflict_domain;
 * an HTTP hostname twice in this installation → conflict_domain; a listen
 * port held by another enabled TCP/UDP route of the same protocol (or twice
 * in this request) → conflict_port.
 */
function conflictOf(db, installationId, plan, keptIds, claimed) {
  const c = plan.cols;
  if (c.domain) {
    const rows = db.prepare('SELECT id, route_type, managed_by FROM routes WHERE domain = ?').all(c.domain);
    for (const r of rows) {
      if (keptIds.has(r.id) && r.managed_by === installationId) {
        // own route: only HTTP ↔ HTTP collides (an HTTP and a TCP entry may share a name)
        if (plan.existing && r.id === plan.existing.id) continue;
        if (c.route_type === 'http' && (r.route_type || 'http') === 'http') return { code: 'conflict_domain', message: 'hostname used by another route of this installation' };
        continue;
      }
      if (r.managed_by === installationId) continue; // own route that goes away in this request
      return { code: 'conflict_domain', message: r.managed_by ? 'hostname belongs to another CON10ER installation' : 'hostname is already used by a route in GateControl' };
    }
    if (c.route_type === 'http') {
      if (claimed.domains.has(c.domain)) return { code: 'conflict_domain', message: 'hostname twice in this request' };
    }
  }
  if (c.route_type === 'l4') {
    const rows = db.prepare(`SELECT id, managed_by, l4_listen_port, l4_tls_mode, domain FROM routes WHERE route_type = 'l4' AND l4_protocol = ? AND enabled = 1`).all(c.l4_protocol);
    const port = Number(c.l4_listen_port);
    const sni = c.l4_tls_mode && c.l4_tls_mode !== 'none';
    const { parsePortRange } = require('../utils/validate');
    for (const r of rows) {
      if (plan.existing && r.id === plan.existing.id) continue;
      if (r.managed_by === installationId && !keptIds.has(r.id)) continue;
      const range = parsePortRange(r.l4_listen_port);
      if (!range || port < range.start || port > range.end) continue;
      // TLS entries share a port by SNI: only a plain entry or the same name collides (§11.5)
      const otherSni = r.l4_tls_mode && r.l4_tls_mode !== 'none';
      if (sni && otherSni && String(r.domain || '').toLowerCase() !== c.domain) continue;
      return { code: 'conflict_port', message: 'listen port ' + port + ' is already in use' };
    }
    const key = c.l4_protocol + ':' + port;
    const claimedSni = claimed.ports.get(key);
    if (claimedSni !== undefined && !(sni && claimedSni !== null && !claimedSni.has(c.domain))) {
      return { code: 'conflict_port', message: 'listen port ' + port + ' twice in this request' };
    }
  }
  return null;
}

function licenseError(field, message) { return { code: 'license_limit', message, field }; }

/** Route login for a managed route: on = a route_auth row (method set in GateControl, default password). */
function applyRouteLogin(db, routeId, on) {
  const has = db.prepare('SELECT 1 FROM route_auth WHERE route_id = ?').get(routeId);
  if (on && !has) {
    db.prepare(`INSERT INTO route_auth (route_id, auth_type, two_factor_enabled, session_max_age) VALUES (?, 'password', 0, 86400000)`).run(routeId);
    db.prepare('UPDATE routes SET basic_auth_enabled = 0 WHERE id = ?').run(routeId);
  } else if (!on && has) {
    db.prepare('DELETE FROM route_auth_otp WHERE route_id = ?').run(routeId);
    db.prepare('DELETE FROM route_auth_sessions WHERE route_id = ?').run(routeId);
    db.prepare('DELETE FROM route_auth WHERE route_id = ?').run(routeId);
  }
}

function applyWaf(db, routeId, on) {
  const cur = db.prepare('SELECT waf_enabled FROM routes WHERE id = ?').get(routeId);
  if (!cur || !!cur.waf_enabled === !!on) return;
  db.prepare('UPDATE routes SET waf_enabled = ?, waf_mode_changed_at = ? WHERE id = ?').run(on ? 1 : 0, new Date().toISOString(), routeId);
}

/** Canonical text of a spec for the unchanged check: without http.waf. */
function specKey(spec) {
  if (!spec || typeof spec !== 'object') return '';
  const copy = { ...spec };
  if (copy.http && typeof copy.http === 'object') { const { waf, ...h } = copy.http; copy.http = h; }
  return stableJson(copy);
}

function hasCert(r) {
  return r.route_type === 'l4' ? r.l4_tls_mode === 'terminate' : true;
}

function applyIpAllow(db, routeId, rules) {
  if (rules.length) {
    db.prepare("UPDATE routes SET ip_filter_enabled = 1, ip_filter_mode = 'whitelist', ip_filter_rules = ? WHERE id = ?").run(JSON.stringify(rules), routeId);
  } else {
    db.prepare('UPDATE routes SET ip_filter_enabled = 0 WHERE id = ?').run(routeId);
  }
}

/**
 * PUT /routes — the whole set of this installation's routes, declaratively.
 * Missing ones are created, differing ones changed, ones no longer named
 * deleted; ONE Caddy sync for all of it, everything rolled back when it
 * fails. Conflicts and invalid specs leave that route out (an existing one
 * stays as it is) — the others are applied all the same.
 * opts.skipDnsCheck (full-access tokens only, tests).
 * → { config_hash, results: [{ external_ref, id, status, error, tls, ui_url }] }
 */
async function putRoutes(installationId, body, { skipDnsCheck = false } = {}) {
  const b = body || {};
  if (!Array.isArray(b.routes)) throw bad('routes must be an array', 'routes');
  if (b.routes.length > MAX_ROUTES) throw bad('at most ' + MAX_ROUTES + ' routes', 'routes');
  const db = getDb();
  const license = require('./license');
  const gwRows = new Map(db.prepare(`SELECT p.id, gm.transport FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id
    WHERE p.peer_type = 'gateway' AND gm.managed_by = ?`).all(installationId).map((r) => [r.id, r]));
  const gwOf = (id) => gwRows.get(Number(id)) || null;
  const existingRows = db.prepare('SELECT * FROM routes WHERE managed_by = ?').all(installationId);
  const byRef = new Map(existingRows.map((r) => [r.external_ref, r]));

  const results = [];
  const resultOf = new Map();
  const seenRefs = new Set();
  const keepIds = new Set(); // existing routes that stay (unchanged, changed or left out after an error)
  const plans = [];

  // 1. validate every spec, pair it with the stored route
  for (const raw of b.routes) {
    const ref = raw && typeof raw.external_ref === 'string' ? raw.external_ref : null;
    const res = { external_ref: ref, id: null, status: 'error', error: null, tls: { status: 'none', not_after: null }, ui_url: null };
    results.push(res);
    if (ref && seenRefs.has(ref)) { res.error = { code: 'invalid', message: 'external_ref twice in this request', field: 'external_ref' }; continue; }
    if (ref) seenRefs.add(ref);
    const existing = ref ? byRef.get(ref) || null : null;
    if (existing) { keepIds.add(existing.id); res.id = existing.id; res.ui_url = uiUrl(existing.id); }
    let plan;
    try { plan = normalizeSpec(raw, gwOf); } catch (err) {
      if (!(err instanceof IntegrationError)) throw err;
      res.error = { code: err.code, message: err.message, ...(err.field ? { field: err.field } : {}) };
      continue;
    }
    plan.existing = existing;
    plan.res = res;
    plan.canon = stableJson(plan.spec);
    // the comparison leaves http.waf out: it is decided on its own (wafChanged below)
    plan.cmp = specKey(plan.spec);
    plans.push(plan);
    resultOf.set(ref, res);
  }

  // 2. what changes: unchanged / conflict / license / DNS
  // ports: key → null (a plain entry holds it) or Set of SNI names sharing it
  const claimed = { domains: new Set(), ports: new Map() };
  const counts = {
    http: db.prepare("SELECT COUNT(*) AS n FROM routes WHERE route_type = 'http' OR route_type IS NULL").get().n,
    l4: db.prepare("SELECT COUNT(*) AS n FROM routes WHERE route_type = 'l4'").get().n,
  };
  // routes of this installation that go away free their count
  for (const r of existingRows) if (!keepIds.has(r.id)) counts[r.route_type === 'l4' ? 'l4' : 'http']--;
  const perGw = new Map();
  const gwHttpCount = (gid) => {
    if (!perGw.has(gid)) {
      perGw.set(gid, db.prepare("SELECT COUNT(*) AS n FROM routes WHERE target_peer_id = ? AND target_kind = 'gateway' AND route_type = 'http' AND (managed_by IS NULL OR managed_by != ?)")
        .get(gid, installationId).n);
    }
    return perGw.get(gid);
  };
  const applicable = [];
  for (const plan of plans) {
    const { res, existing } = plan;
    const prevSpecRaw = existing && existing.managed_spec ? (() => { try { return JSON.parse(existing.managed_spec); } catch { return null; } })() : null;
    // WAF (§10.4) like route_login: a change is a value that differs from what CON10ER sent
    // last — or, never sent before, from the route's current state (GET /routes shows it)
    const prevWaf = prevSpecRaw && prevSpecRaw.http && typeof prevSpecRaw.http.waf === 'boolean'
      ? prevSpecRaw.http.waf : (existing ? !!existing.waf_enabled : undefined);
    plan.wafChanged = plan.waf !== undefined && (!existing || prevWaf !== plan.waf);
    if (existing && prevSpecRaw && specKey(prevSpecRaw) === plan.cmp && !plan.wafChanged) {
      plan.unchanged = true;
    }
    const conflict = conflictOf(db, installationId, plan, keepIds, claimed);
    if (conflict) {
      res.status = 'conflict';
      res.error = conflict;
      continue;
    }
    if (plan.cols.route_type === 'http') claimed.domains.add(plan.cols.domain);
    else {
      const key = plan.cols.l4_protocol + ':' + Number(plan.cols.l4_listen_port);
      if (plan.cols.l4_tls_mode && plan.cols.l4_tls_mode !== 'none') {
        if (!claimed.ports.has(key)) claimed.ports.set(key, new Set());
        claimed.ports.get(key).add(plan.cols.domain);
      } else claimed.ports.set(key, null);
    }
    if (plan.unchanged) { res.status = 'unchanged'; continue; }

    // licence (only what this route would add)
    const isL4 = plan.cols.route_type === 'l4';
    const prevType = existing ? (existing.route_type === 'l4' ? 'l4' : 'http') : null;
    let lic = null;
    if (prevType !== (isL4 ? 'l4' : 'http')) {
      const key = isL4 ? 'l4_routes' : 'http_routes';
      const limit = license.getFeatureLimit(key);
      if (limit !== -1 && counts[isL4 ? 'l4' : 'http'] + 1 > limit) lic = licenseError(key, 'route limit of the licence reached');
    }
    if (!lic && isL4 && !license.hasFeature('gateway_tcp_routing')) lic = licenseError('gateway_tcp_routing', 'TCP/UDP through a gateway is not licensed');
    if (!lic && !isL4) {
      const limit = license.getFeatureLimit('gateway_http_targets');
      const gid = plan.cols.target_peer_id;
      if (limit !== -1) {
        const mine = applicable.filter((p) => p.cols.route_type === 'http' && p.cols.target_peer_id === gid).length
          + plans.filter((p) => p.unchanged && p.cols.route_type === 'http' && p.cols.target_peer_id === gid && !p.res.error).length;
        if (gwHttpCount(gid) + mine + 1 > limit) lic = licenseError('gateway_http_targets', 'HTTP target limit per gateway of the licence reached');
      }
    }
    const prevSpec = existing && existing.managed_spec ? (() => { try { return JSON.parse(existing.managed_spec); } catch { return null; } })() : null;
    const loginChanged = !existing || !prevSpec || !prevSpec.http || !!prevSpec.http.route_login !== plan.routeLogin;
    const allowChanged = !existing || !prevSpec || !prevSpec.http || stableJson(prevSpec.http.ip_allow || []) !== stableJson(plan.spec.http ? plan.spec.http.ip_allow : []);
    plan.loginChanged = loginChanged;
    plan.wafHint = null;
    if (plan.waf === true && plan.wafChanged && !license.hasFeature('waf')) {
      plan.wafHint = licenseError('waf', 'WAF is not licensed — the route is applied without WAF');
    }
    plan.allowChanged = allowChanged;
    if (!lic && plan.routeLogin && loginChanged && !license.hasFeature('route_auth')) lic = licenseError('route_auth', 'route login is not licensed');
    if (!lic && plan.ipAllow.length && allowChanged && !license.hasFeature('ip_access_control')) lic = licenseError('ip_access_control', 'IP filter is not licensed');
    if (lic) { res.status = 'error'; res.error = lic; continue; }

    // DNS: a new hostname must point here or carry the TXT proof
    const domainNew = plan.cols.domain && (!existing || (existing.domain || null) !== plan.cols.domain);
    if (domainNew && !skipDnsCheck) {
      const r = await require('./routeDomainPolicy').checkManagedDomain(plan.cols.domain, installationId);
      if (!r.ok) {
        res.status = 'error';
        res.error = { code: 'invalid', message: 'domain check failed: ' + r.code + (r.detail ? ' (' + r.detail + ')' : ''), field: 'domain' };
        continue;
      }
    }
    if (!existing || prevType !== (isL4 ? 'l4' : 'http')) counts[isL4 ? 'l4' : 'http']++;
    applicable.push(plan);
  }
  const deletes = existingRows.filter((r) => !keepIds.has(r.id));

  // 3. apply in the database (snapshots for the rollback)
  const routesSvc = require('./routes');
  const { restoreRouteRow, reinsertRouteRow } = require('./routesRollback');
  const snapshots = [];
  const created = [];
  const authSnapshots = new Map();
  const deleted = [];
  const applied = [];
  const authOf = (id) => db.prepare('SELECT * FROM route_auth WHERE route_id = ?').get(id) || null;
  for (const plan of applicable) {
    const c = plan.cols;
    try {
      if (!plan.existing) {
        const row = await routesSvc.create({
          domain: c.domain, route_type: c.route_type, target_kind: 'gateway', target_peer_id: c.target_peer_id,
          target_lan_host: c.target_lan_host, target_lan_port: c.target_lan_port, target_port: c.target_port,
          https_enabled: !!c.https_enabled, hsts_enabled: !!c.hsts_enabled, max_body_mb: c.max_body_mb,
          backend_https: !!c.backend_https, external_enabled: true,
          ...(c.route_type === 'l4' ? { l4_protocol: c.l4_protocol, l4_listen_port: c.l4_listen_port, l4_tls_mode: c.l4_tls_mode } : {}),
          description: sanitize('CON10ER ' + plan.ref).slice(0, 200),
        }, { skipSync: true });
        created.push(row.id);
        db.prepare(`UPDATE routes SET managed_by = ?, external_ref = ?, paths = ?, managed_spec = ?, enabled = ? WHERE id = ?`)
          .run(installationId, plan.ref, c.paths, plan.canon, c.enabled, row.id);
        if (c.route_type === 'http') {
          applyRouteLogin(db, row.id, plan.routeLogin);
          if (plan.wafChanged) applyWaf(db, row.id, plan.waf && !plan.wafHint);
          applyIpAllow(db, row.id, plan.ipAllow);
        }
        plan.res.id = row.id;
        plan.res.ui_url = uiUrl(row.id);
      } else {
        const id = plan.existing.id;
        snapshots.push(plan.existing);
        authSnapshots.set(id, authOf(id));
        db.prepare(`UPDATE routes SET domain = @domain, route_type = @route_type, target_kind = 'gateway', target_peer_id = @target_peer_id,
            target_pool_id = NULL, original_peer_id = NULL, target_lan_host = @target_lan_host, target_lan_port = @target_lan_port,
            target_port = @target_port, l4_protocol = @l4_protocol, l4_listen_port = @l4_listen_port, l4_tls_mode = @l4_tls_mode,
            https_enabled = @https_enabled, hsts_enabled = @hsts_enabled, hsts_max_age = COALESCE(hsts_max_age, 31536000),
            max_body_mb = @max_body_mb, backend_https = @backend_https, enabled = @enabled, external_enabled = 1,
            paths = @paths, managed_spec = @managed_spec, updated_at = datetime('now')
          WHERE id = @id`).run({ ...c, managed_spec: plan.canon, id });
        if (c.route_type === 'http') {
          if (plan.loginChanged) applyRouteLogin(db, id, plan.routeLogin);
          if (plan.wafChanged) applyWaf(db, id, plan.waf && !plan.wafHint);
          if (plan.allowChanged) applyIpAllow(db, id, plan.ipAllow);
        } else {
          applyRouteLogin(db, id, false);
        }
      }
      plan.res.status = 'applied';
      if (plan.wafHint) plan.res.error = plan.wafHint;
      applied.push(plan);
    } catch (err) {
      logger.warn({ err: err.message, ref: plan.ref }, 'con10er: route not applied');
      plan.res.status = 'error';
      plan.res.error = { code: err.code === 'license_limit' ? 'license_limit' : 'invalid', message: err.message };
    }
  }
  for (const row of deletes) {
    deleted.push({ row, rules: require('./accessRules').listRules('route', row.id), auth: authOf(row.id) });
    db.transaction(() => {
      db.prepare('DELETE FROM routes WHERE id = ?').run(row.id);
      require('./accessRules').deleteForTarget('route', row.id);
    })();
  }

  // 4. one Caddy sync for all of it
  const changed = applied.length > 0 || deleted.length > 0;
  if (changed) {
    const { withCaddySync } = require('./routesSync');
    const restoreAuth = (id, snap) => {
      db.prepare('DELETE FROM route_auth WHERE route_id = ?').run(id);
      if (snap) {
        const cols = Object.keys(snap).filter((k) => k !== 'id');
        db.prepare(`INSERT INTO route_auth (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((k) => snap[k]));
      }
    };
    try {
      await withCaddySync(() => require('./caddyConfig').syncToCaddy(), () => {
        db.transaction(() => {
          for (const id of created) {
            db.prepare('DELETE FROM route_auth WHERE route_id = ?').run(id);
            db.prepare('DELETE FROM routes WHERE id = ?').run(id);
          }
          for (const snap of snapshots) { restoreRouteRow(db, snap.id, snap); restoreAuth(snap.id, authSnapshots.get(snap.id)); }
          for (const d of deleted) {
            reinsertRouteRow(db, d.row);
            require('./accessRules').restoreRules(d.rules);
            if (d.auth) restoreAuth(d.row.id, d.auth);
          }
        })();
      }, 'con10er routes');
    } catch (err) {
      logger.error({ err: err.message, installationId }, 'con10er: Caddy sync failed — every change of this request rolled back');
      for (const plan of applied) {
        plan.res.status = 'error';
        plan.res.error = { code: 'invalid', message: 'Caddy did not take the configuration: ' + err.message };
        if (!plan.existing) { plan.res.id = null; plan.res.ui_url = null; }
      }
      // the deleted ones are back — nothing to report for them
      deleted.length = 0;
      applied.length = 0;
    }
  }

  // 5. after a successful sync: hosts stay out, gateways hear of it, DNS + TLS guard
  if (applied.length || deleted.length) {
    const peersToNotify = new Set();
    for (const p of applied) {
      peersToNotify.add(p.cols.target_peer_id);
      if (p.existing && p.existing.target_peer_id) peersToNotify.add(p.existing.target_peer_id);
    }
    for (const d of deleted) if (d.row.target_peer_id) peersToNotify.add(d.row.target_peer_id);
    const gateways = require('./gateways');
    for (const pid of peersToNotify) gateways.notifyConfigChanged(pid).catch(() => {});
    try { require('./dns').rebuildNow(); } catch (err) { logger.debug({ err: err.message }, 'con10er: DNS rebuild failed'); }
    for (const p of applied) {
      const wantsCert = p.cols.route_type === 'http' ? !!p.cols.https_enabled : p.cols.l4_tls_mode === 'terminate';
      if (wantsCert && (!p.existing || p.existing.domain !== p.cols.domain || p.existing.l4_tls_mode !== p.cols.l4_tls_mode)) {
        require('./tlsGuard').guardHost(p.cols.domain).catch(() => {});
      }
    }
    try {
      require('./activity').log('con10er_routes_applied',
        `CON10ER routes applied: ${applied.length} changed, ${deleted.length} deleted`, {
          source: 'api', severity: 'info',
          details: { installation_id: installationId, applied: applied.map((p) => p.res.id), deleted: deleted.map((d) => d.row.id) },
        });
    } catch { /* best effort */ }
    try { require('./eventBus').publish('routes', { domain_id: null, host_id: null }); } catch { /* best effort */ }
  }

  // 6. TLS per result
  const domainOfId = new Map(db.prepare('SELECT id, domain, route_type, l4_tls_mode FROM routes WHERE managed_by = ?').all(installationId).map((r) => [r.id, r]));
  const tls = tlsByDomain([...domainOfId.values()].map((r) => r.domain));
  for (const res of results) {
    const r = res.id != null ? domainOfId.get(res.id) : null;
    if (!r) { if (res.status !== 'conflict' && res.status !== 'error') { res.id = null; } continue; }
    res.tls = hasCert(r) ? tlsShape(tls.get(r.domain)) : { status: 'none', not_after: null };
    if (res.status === 'error' || res.status === 'conflict') continue;
    if (!res.error) res.error = null;
  }
  for (const res of results) if (res.error === undefined) res.error = null;

  return { config_hash: installationHash(installationId), results };
}

/** Hash over the stored specs of the installation (CON10ER can compare its own state). */
function installationHash(installationId) {
  const rows = getDb().prepare('SELECT external_ref, managed_spec FROM routes WHERE managed_by = ? ORDER BY external_ref').all(installationId);
  return 'sha256:' + crypto.createHash('sha256').update(stableJson(rows.map((r) => [r.external_ref, r.managed_spec])), 'utf8').digest('hex');
}

// ─── Certificates, access log ────────────────────────────────────────────

function installationDomains(installationId) {
  return [...new Set(getDb().prepare(`SELECT domain FROM routes WHERE managed_by = ? AND domain IS NOT NULL AND domain != ''
    AND (route_type = 'http' OR route_type IS NULL OR l4_tls_mode = 'terminate')`).all(installationId).map((r) => r.domain))];
}

function certificates(installationId) {
  const domains = installationDomains(installationId);
  const map = tlsByDomain(domains);
  return domains.map((d) => {
    const h = map.get(d) || {};
    const st = tlsShape(h.state ? { state: h.state, not_after: h.not_after } : null);
    return {
      domain: d,
      status: st.status === 'none' ? 'pending' : st.status,
      issuer: h.issuer || (h.state === 'internal' ? 'GateControl (internal)' : null),
      not_after: h.not_after || null,
      error: h.last_error || null,
      last_attempt: h.last_attempt_at || null,
    };
  });
}

async function retryCertificate(installationId, domain) {
  const host = String(domain || '').trim().toLowerCase().replace(/\.$/, '');
  if (!installationDomains(installationId).includes(host)) throw notFound('domain');
  try {
    await require('./tlsGuard').retryHost(host);
  } catch (err) {
    if (err.code === 'PREFLIGHT_FAILED') throw new IntegrationError(400, 'invalid', err.message, 'domain');
    throw err;
  }
  return {};
}

async function accessLog(installationId, { since, limit } = {}) {
  const domains = new Set(installationDomains(installationId));
  const allL4 = getDb().prepare('SELECT domain, target_peer_id FROM routes WHERE managed_by = ?').all(installationId);
  const gwOfDomain = new Map(allL4.filter((r) => r.domain).map((r) => [r.domain, r.target_peer_id]));
  let sinceMs = 0;
  if (since !== undefined && since !== '') {
    sinceMs = Date.parse(String(since));
    if (!Number.isFinite(sinceMs)) throw bad('since must be an ISO time', 'since');
  }
  let n = limit === undefined || limit === '' ? 200 : Number(limit);
  if (!Number.isInteger(n) || n < 1) throw bad('limit must be 1..' + ACCESS_LOG_MAX, 'limit');
  n = Math.min(n, ACCESS_LOG_MAX);
  if (!domains.size) return [];
  const all = await require('./accessLog').entries();
  const out = [];
  for (let i = all.length - 1; i >= 0 && out.length < n; i--) {
    const e = all[i];
    if (e.ts < sinceMs) break;
    const host = String(e.host || '').toLowerCase().replace(/:\d+$/, '');
    if (!domains.has(host)) continue;
    out.push({
      ts: new Date(e.ts).toISOString(),
      domain: host,
      path: String(e.uri || '').split('?')[0],
      status: e.status,
      method: e.method,
      duration_ms: e.duration,
      client_ip: e.remote_ip,
      gateway_id: gwOfDomain.get(host) || null,
    });
  }
  return out;
}

module.exports = {
  API_LEVEL, API_LEVEL_MIN, CAPABILITIES, IntegrationError, isUuid,
  register, touchInstallation, info,
  listGateways, createGateway, patchGateway, deleteGateway, checkGateway, gatewayRow, formatGateway, requestsPerMinute,
  putRoutes, getRoutes, normalizeSpec, certificates, retryCertificate, accessLog, installationHash,
};
