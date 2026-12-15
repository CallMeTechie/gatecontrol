'use strict';

/**
 * Path routes of an HTTP entry (docs/feature-con10er-integration.md §5.3).
 *
 * routes.paths holds JSON [{ prefix, target_host, target_port, strip_prefix }].
 * Caddy keeps one route per domain; the gateway picks the longest matching
 * prefix (segment boundary: `/api` matches `/api` and `/api/x`, not `/apix`)
 * and falls back to the entry's own target. Only gateway routes use them.
 */

const MAX_PATHS = 32;
const HOST_RE = /^[a-zA-Z0-9._-]{1,253}$/;
const PREFIX_RE = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,255}$/;

function invalid(message, field) {
  const err = new Error(message);
  err.code = 'invalid';
  err.field = field;
  return err;
}

function normPrefix(p) {
  let s = String(p);
  // "/api/" and "/api" are the same segment boundary
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return s;
}

/**
 * Validate input paths ([{ prefix, target: { host, port }, strip_prefix }] as
 * CON10ER sends them, or the stored shape with target_host/target_port) →
 * the stored shape, sorted by prefix. Throws { code: 'invalid', field }.
 */
function normalizePaths(input, fieldBase = 'http.paths') {
  if (input == null) return [];
  if (!Array.isArray(input)) throw invalid('paths must be an array', fieldBase);
  if (input.length > MAX_PATHS) throw invalid(`at most ${MAX_PATHS} paths`, fieldBase);
  const seen = new Set();
  const out = [];
  input.forEach((p, i) => {
    const f = `${fieldBase}[${i}]`;
    if (!p || typeof p !== 'object') throw invalid('path entry must be an object', f);
    const prefix = typeof p.prefix === 'string' ? p.prefix.trim() : '';
    if (!PREFIX_RE.test(prefix) || prefix.split('/').some((seg) => seg === '..' || seg === '.') || prefix.includes('//')) {
      throw invalid('prefix must start with / and contain no .. segment', f + '.prefix');
    }
    const np = normPrefix(prefix);
    if (np === '/') throw invalid('prefix "/" is the default target', f + '.prefix');
    if (seen.has(np)) throw invalid('duplicate prefix ' + np, f + '.prefix');
    seen.add(np);
    const t = p.target && typeof p.target === 'object' ? p.target : { host: p.target_host, port: p.target_port };
    const host = typeof t.host === 'string' ? t.host.trim() : '';
    if (!HOST_RE.test(host)) throw invalid('target.host must match [a-zA-Z0-9._-]{1,253}', f + '.target.host');
    const port = Number(t.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid('target.port must be 1..65535', f + '.target.port');
    if (p.strip_prefix !== undefined && typeof p.strip_prefix !== 'boolean') throw invalid('strip_prefix must be boolean', f + '.strip_prefix');
    out.push({ prefix: np, target_host: host, target_port: port, strip_prefix: p.strip_prefix === true });
  });
  out.sort((a, b) => (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0));
  return out;
}

/** Stored column → array (never throws; a broken value counts as none). */
function parse(raw) {
  if (raw == null || raw === '') return [];
  let v = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return []; } }
  if (!Array.isArray(v)) return [];
  try { return normalizePaths(v); } catch { return []; }
}

/** Array → column value (null for none). */
function toColumn(paths) {
  return Array.isArray(paths) && paths.length ? JSON.stringify(paths) : null;
}

/** Stored column → the gateway config entries (§5.3). */
function configPaths(raw) {
  return parse(raw).map((p) => ({
    prefix: p.prefix, target_host: p.target_host, target_port: p.target_port, strip_prefix: !!p.strip_prefix,
  }));
}

/** Stored → API shape (RouteSpec: target { host, port }). */
function apiPaths(raw) {
  return parse(raw).map((p) => ({ prefix: p.prefix, target: { host: p.target_host, port: p.target_port }, strip_prefix: !!p.strip_prefix }));
}

/**
 * The target for a request path (reference of the gateway's choice, used by
 * the tests and the route diagnosis): longest prefix at a segment boundary.
 * → { target_host, target_port, strip_prefix, prefix } or null (default target).
 */
function match(paths, reqPath) {
  const p = String(reqPath || '/');
  let best = null;
  for (const e of paths || []) {
    const ok = p === e.prefix || p.startsWith(e.prefix + '/');
    if (ok && (!best || e.prefix.length > best.prefix.length)) best = e;
  }
  return best;
}

module.exports = { normalizePaths, parse, toColumn, configPaths, apiPaths, match, MAX_PATHS };
