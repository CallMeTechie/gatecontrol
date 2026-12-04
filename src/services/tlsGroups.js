'use strict';

/**
 * TLS key exchange per client type (docs/feature-tls-guard.md,
 * "TLS-Schlüsselaustausch").
 *
 * Caddy terminates TLS; its handler http.handlers.gc_tls_group (caddy-plugins/
 * mirror/tlsgroup.go) SETS the request header X-Gc-Tls-Group to the group the
 * connection negotiated (X25519MLKEM768 = hybrid post-quantum, X25519, …) on
 * the management and portal hosts, and deletes any copy a client sent.
 *
 * Here: one counter per (client type, group), in memory only, since the start
 * of the process. No address, no peer, no host name, no user — the client type
 * comes from the path (gateway API) and the X-Client-Platform / X-Client-Type
 * headers the apps send anyway. Unknown groups count as "other", unknown
 * client types as "other": the map has a fixed upper bound.
 */

const childProcess = require('node:child_process');
const logger = require('../utils/logger');

const MODULE = 'http.handlers.gc_tls_group';
const HEADER = 'x-gc-tls-group';

// Names as Go's tls.CurveID.String() spells them (Go 1.26).
const GROUPS = ['X25519MLKEM768', 'SecP256r1MLKEM768', 'SecP384r1MLKEM1024', 'X25519', 'CurveP256', 'CurveP384', 'CurveP521'];
const PQ_GROUPS = new Set(['X25519MLKEM768', 'SecP256r1MLKEM768', 'SecP384r1MLKEM1024']);
const CLIENTS = ['android', 'android-tv', 'windows', 'linux', 'macos', 'gateway', 'browser', 'other'];

const _state = {
  counts: new Map(),      // `${client}|${group}` → n
  since: new Date().toISOString(),
  engine: null,           // null = not probed; true/false after `caddy list-modules`
  engineOverride: null,   // tests
};

// ─── Classification ────────────────────────────────────

function normGroup(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  return GROUPS.includes(s) ? s : 'other';
}

const APP_PLATFORMS = ['android', 'windows', 'linux', 'macos'];
const PLATFORM_ALIASES = new Map([['win32', 'windows'], ['darwin', 'macos'], ['mac', 'macos'], ['osx', 'macos']]);

/** Client type of a request: gateway API, the apps by their headers, else browser. */
function clientType(req) {
  const p = String((req && (req.path || req.url)) || '');
  if (p.startsWith('/api/v1/gateway/')) return 'gateway';
  const h = (req && req.headers) || {};
  const platform = String(h['x-client-platform'] || '').trim().toLowerCase();
  const type = String(h['x-client-type'] || '').trim().toLowerCase().replace(/^gatecontrol-/, '');
  if (platform === 'android-tv' || type === 'android-tv') return 'android-tv';
  const plat = PLATFORM_ALIASES.get(platform) || platform;
  if (APP_PLATFORMS.includes(plat)) return plat;
  if (type === 'android') return 'android';
  if (platform || type) return 'other';
  return 'browser';
}

// ─── Counting ──────────────────────────────────────────

function record(client, group) {
  const g = normGroup(group);
  if (!g) return false;
  const c = CLIENTS.includes(client) ? client : 'other';
  const key = c + '|' + g;
  _state.counts.set(key, (_state.counts.get(key) || 0) + 1);
  return true;
}

/**
 * Express middleware: counts a request that carries the header. The
 * route-auth pages are left out — they are served on route domains, where
 * Caddy does not set the header. Never blocks a request.
 */
function middleware(req, res, next) {
  try {
    const v = req.headers && req.headers[HEADER];
    if (v && !String(req.path || '').startsWith('/route-auth')) record(clientType(req), Array.isArray(v) ? v[0] : v);
  } catch { /* statistics only */ }
  next();
}

/**
 * { available, since, total, clients: [{ client, total, pq, groups: [{ group, count, pq }] }] }
 * sorted by client order, groups by count (descending).
 */
function summary() {
  const byClient = new Map();
  for (const [key, count] of _state.counts) {
    const [client, group] = key.split('|');
    if (!byClient.has(client)) byClient.set(client, []);
    byClient.get(client).push({ group, count, pq: PQ_GROUPS.has(group) });
  }
  const clients = CLIENTS.filter((c) => byClient.has(c)).map((client) => {
    const groups = byClient.get(client).sort((a, b) => b.count - a.count || a.group.localeCompare(b.group));
    return {
      client,
      total: groups.reduce((s, g) => s + g.count, 0),
      pq: groups.filter((g) => g.pq).reduce((s, g) => s + g.count, 0),
      groups,
    };
  });
  return {
    available: engineAvailable(),
    since: _state.since,
    total: clients.reduce((s, c) => s + c.total, 0),
    clients,
  };
}

// ─── Caddy ─────────────────────────────────────────────

/**
 * true when the Caddy binary has http.handlers.gc_tls_group (`caddy
 * list-modules`, cached for the process; GC_TLS_GROUP_ENGINE=1|0 forces it;
 * never probed in the test environment).
 */
function engineAvailable() {
  if (_state.engineOverride !== null) return _state.engineOverride;
  const env = process.env.GC_TLS_GROUP_ENGINE;
  if (env === '1' || env === 'true') return true;
  if (env === '0' || env === 'false' || process.env.NODE_ENV === 'test') return false;
  if (_state.engine !== null) return _state.engine;
  try {
    const out = childProcess.execFileSync('caddy', ['list-modules'], {
      encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
    _state.engine = out.split('\n').some((l) => l.trim() === MODULE);
  } catch (err) {
    logger.warn({ err: err.message }, 'tls groups: caddy list-modules failed');
    _state.engine = false;
  }
  if (!_state.engine) logger.info('tls groups: the Caddy binary has no http.handlers.gc_tls_group — key exchange is not measured');
  return _state.engine;
}

/** The handler in front of a reverse_proxy to the Node app, or null without the module. */
function caddyHandler() {
  return engineAvailable() ? { handler: 'gc_tls_group' } : null;
}

function _resetForTest({ engine = null } = {}) {
  _state.counts.clear();
  _state.since = new Date().toISOString();
  _state.engine = null;
  _state.engineOverride = engine === null ? null : !!engine;
}

module.exports = {
  MODULE, HEADER, GROUPS, CLIENTS,
  clientType, normGroup, record, middleware, summary, engineAvailable, caddyHandler,
  _resetForTest,
};
