'use strict';

const config = require('../../config/default');
const logger = require('../utils/logger');

const { ADMIN_SOCKET } = require('../utils/doors');

/**
 * Where the administration of Caddy is: { socketPath } in the container, whatever GC_CADDY_ADMIN_URL says — its web server listens nowhere
 * else, and many .env files have http://127.0.0.1:2019 from the template. Without the folder of the sockets (development): { host, port }.
 */
function adminAt(url = config.caddy.adminUrl, socket = ADMIN_SOCKET) {
  if (socket) return { socketPath: socket };
  const u = new URL(url);
  return { host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80), protocol: u.protocol };
}
if (ADMIN_SOCKET && !/^http:\/\/(?:127\.0\.0\.1|localhost):2019\/?$/.test(config.caddy.adminUrl)) logger.warn('GC_CADDY_ADMIN_URL is not used any more: Caddy is administrated over a socket inside the container');
/** What Caddy is told about it in its config. */
const adminListen = (at = adminAt()) => (at.socketPath ? `unix/${at.socketPath}|0600` : '127.0.0.1:2019');

const RUNTIME_JSON_PATH = (config.caddy && config.caddy.dataDir
  ? config.caddy.dataDir
  : '/data/caddy') + '/runtime.json';

// HTTP statuses where a retry has a meaningful chance of succeeding.
// 4xx are caller bugs and never retryable; 501 is "not implemented" and
// retrying won't change the answer.
const RETRYABLE_STATUS = new Set([502, 503, 504]);

const DEFAULT_RETRY = {
  maxRetries: 2,    // 1 initial attempt + 2 retries = 3 total attempts
  baseDelayMs: 500,
  maxDelayMs: 4000,
};

/**
 * Common retry wrapper for both fetch- and node:http-based Caddy admin
 * calls. Bail-with-null on ECONNREFUSED preserves the legacy contract:
 * "Caddy not running" is a routine signal during early boot, not an
 * error worth retrying.
 *
 * Retries on:
 *   - timeout (AbortError / TimeoutError)
 *   - mid-request connection drop (ECONNRESET)
 *   - 5xx responses tagged via err.retryable
 *
 * Exponential backoff: baseDelayMs * 2^attempt, clamped by maxDelayMs.
 */
async function _caddyAdminWithRetry(attemptFn, label, opts = {}) {
  const { maxRetries, baseDelayMs, maxDelayMs } = { ...DEFAULT_RETRY, ...opts };

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await attemptFn();
    } catch (err) {
      const code = err.cause && err.cause.code;

      // ECONNREFUSED → Caddy not running, bail immediately and let
      // caller treat it as "skip". Retrying just delays the obvious.
      // (ENOENT: its socket is not there yet)
      if (['ECONNREFUSED', 'ENOENT'].includes(code || err.code)) {
        logger.warn({ label }, 'Caddy admin API not reachable');
        return null;
      }

      const isRetryable =
        err.name === 'AbortError' ||
        err.name === 'TimeoutError' ||
        code === 'ECONNRESET' ||
        err.code === 'ECONNRESET' ||
        err.retryable === true;

      if (!isRetryable || attempt === maxRetries) throw err;

      const delay = Math.min(baseDelayMs * Math.pow(2, attempt), maxDelayMs);
      logger.warn(
        { label, attempt: attempt + 1, retryInMs: delay, error: err.message },
        'Caddy admin API call failed, retrying',
      );
      await new Promise(r => setTimeout(r, delay));
    }
  }
}

/**
 * One request to the admin API, over its socket or an address. → { status, text }. The timeout covers all of it (a Caddy that hangs must
 * not leave a promise open for ever).
 */
function _request(path, { method = 'GET', headers = {}, body = null } = {}, timeoutMs) {
  const at = adminAt();
  return new Promise((resolve, reject) => {
    const req = require(at.protocol === 'https:' ? 'node:https' : 'node:http').request({
      ...(at.socketPath ? { socketPath: at.socketPath } : { host: at.host, port: at.port }),
      path, method, signal: AbortSignal.timeout(timeoutMs),
      // at a socket Caddy knows no origin and refuses every one that is named
      headers: { ...(at.socketPath ? { Host: 'localhost' } : { Origin: 'http://127.0.0.1:2019' }), 'Content-Type': 'application/json', ...(body == null ? {} : { 'Content-Length': Buffer.byteLength(body) }), ...headers },
    }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body == null ? undefined : body);
  });
}

// Single attempt. Returns parsed JSON or {} on empty body. Throws Error
// with err.retryable=true for 5xx.
async function _caddyApiAttempt(path, options, timeoutMs) {
  const res = await _request(path, options, timeoutMs);
  if (res.status < 200 || res.status > 299) {
    const err = new Error(`Caddy API ${res.status}: ${res.text}`);
    err.status = res.status;
    err.retryable = RETRYABLE_STATUS.has(res.status);
    throw err;
  }
  return res.text ? JSON.parse(res.text) : {};
}

// Caddy Admin API fetch wrapper.
// Production-safety: in NODE_ENV=test, never open a real HTTP connection.
// The container uses network_mode: host, so 127.0.0.1:2019 from a
// host-side test process IS the live Caddy and would get overwritten
// with test-seeded routes. Return null to mimic the ECONNREFUSED branch
// — all callers already handle null.
async function caddyApi(path, options = {}) {
  if (process.env.NODE_ENV === 'test') return null;

  return _caddyAdminWithRetry(
    () => _caddyApiAttempt(path, options, config.timeouts.caddyApi),
    `${(options.method || 'GET').toUpperCase()} ${path}`,
  );
}

// ─── Partial patching of Caddy Admin API ──────
// PATCH by @id route marker. No caller left: the offline page of a gateway
// is part of the built config now (caddyConfig: offlineGateways) and goes
// through syncToCaddy like every other change.
const _caddyApi = {
  async patch(patchPath, body) {
    // Same production-safety guard as caddyApi().
    if (process.env.NODE_ENV === 'test') return;

    const payload = body === null || body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    return _caddyAdminWithRetry(
      () => _request(patchPath, { method: 'PATCH', body: payload }, config.timeouts.caddyApi).then(() => undefined),
      `PATCH ${patchPath}`,
    );
  },
};

// Write the generated Caddy config to /data/caddy/runtime.json atomically.
// entrypoint.sh boots Caddy from this file and a restart falls back to it
// if /load leaves Caddy in a bad state.
// Owner-only (0600): the config can carry basic-auth hashes and the full
// route topology; Caddy runs as root and is its only reader.
function _persistRuntimeJson(caddyConfig) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { atomicWrite } = require('../utils/fs');
  try {
    fs.mkdirSync(path.dirname(RUNTIME_JSON_PATH), { recursive: true });
    atomicWrite(RUNTIME_JSON_PATH, JSON.stringify(caddyConfig, null, 2), { mode: 0o600 });
    return true;
  } catch (err) {
    logger.warn({ err: err.message, path: RUNTIME_JSON_PATH }, 'Could not persist runtime.json (not fatal)');
    return false;
  }
}

// Quick TLS-handshake self-test against 127.0.0.1:443 with the given SNI.
// POST /load occasionally leaves Caddy answering the admin API but
// killing every new TLS handshake with `internal error`.
function _verifyLocalTls(sniHost, timeoutMs = 4000) {
  const tls = require('node:tls');
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; resolve(ok); } };
    // rejectUnauthorized: false is intentional — this is a local-loopback
    // TLS-liveness probe, not a request for data. We only care whether
    // Caddy's TLS stack is responsive; the cert may be self-signed mid-
    // provision and validation here would make the health check useless.
    const socket = tls.connect({
      host: '127.0.0.1',
      port: 443,
      servername: sniHost,
      rejectUnauthorized: false,
      timeout: timeoutMs,
      ALPNProtocols: ['http/1.1'],
    });
    socket.once('secureConnect', () => { socket.end(); done(true); });
    socket.once('error', () => done(false));
    socket.once('timeout', () => { socket.destroy(); done(false); });
  });
}

// Kill Caddy so supervisord's autorestart brings it back from scratch.
// Caddy then boots from runtime.json (just written), giving a clean TLS
// state and re-triggering cert provisioning for new hosts. Brief
// downtime (~2-3s) but recovers. Uses execFile with fixed argv — no
// shell, no injection. (Alpine's supervisor doesn't ship the RPC
// interface for supervisorctl so we use pkill + autorestart.)
function _restartCaddyViaSupervisor() {
  const { execFile } = require('node:child_process');
  return new Promise((resolve, reject) => {
    execFile('pkill', ['-TERM', '-x', 'caddy'], { timeout: 10000 }, (err, stdout, stderr) => {
      // exit code 1 = no process matched; still success (supervisord will respawn).
      if (err && err.code !== 1) {
        return reject(new Error(`pkill caddy failed: ${err.message} ${stderr || ''}`.trim()));
      }
      resolve(stdout);
    });
  });
}

// The management UI domain is the canary for TLS health — it has a
// provisioned cert from day one, so a failed TLS handshake against it
// means Caddy's listener state is broken (not just "cert still
// provisioning for a new subdomain"). Prefer GC_BASE_URL's hostname;
// fall back to the first route's first host.
function _managementHost(caddyConfig) {
  try {
    const baseUrl = config.app && config.app.baseUrl;
    if (baseUrl) {
      try {
        const host = new URL(baseUrl).hostname;
        if (host) return host;
      } catch { /* fall through */ }
    }
    const servers = caddyConfig && caddyConfig.apps && caddyConfig.apps.http && caddyConfig.apps.http.servers;
    if (!servers) return null;
    for (const name of Object.keys(servers)) {
      const srv = servers[name];
      const routes = Array.isArray(srv.routes) ? srv.routes : [];
      for (const r of routes) {
        const match = Array.isArray(r.match) ? r.match[0] : null;
        const hosts = match && Array.isArray(match.host) ? match.host : null;
        if (hosts && hosts.length > 0) return hosts[0];
      }
    }
    return null;
  } catch { return null; }
}

module.exports = {
  adminAt,
  adminListen,
  caddyApi,
  _caddyApi,
  _caddyAdminWithRetry,
  _persistRuntimeJson,
  _verifyLocalTls,
  _restartCaddyViaSupervisor,
  _managementHost,
};
