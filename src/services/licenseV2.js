'use strict';

// Client for the licence server's v2 API (ACTIV.8, formerly callmetechie.de).
//
// v1 signs its tokens with HS256 and a key every customer holds — anyone can
// mint a token. v2 signs with Ed25519 (JWS alg "EdDSA"); this module only ever
// holds PUBLIC keys, fetched from the server's JWKS endpoint or pinned via
// GC_LICENSE_PUBKEYS. Nothing that arrives on this path is accepted unless its
// signature verifies against one of those keys.
//
// Server addresses (GC_LICENSE_SERVER, GC_LICENSE_SERVER_V2, GC_LICENSE_JWKS_URL)
// are ordered lists, comma separated (urlList). The next address is asked only
// when one cannot be reached: network error, timeout or 5xx. An answer of the
// server — 403 license_invalid, 404, 422, 429 — is final and never tried
// elsewhere. A single address behaves exactly as before.
//
// The issuer is fixed (ISSUER) and never derived from the address a token
// came from. Keys are cached by kid, not by address (the same key ring serves
// every address of the list). A jwks_url inside a token or a file is never
// fetched: only the pinned keys, the cached JWKS and the configured addresses
// count.
//
// This module is transport + crypto + persistence only. The decision what a
// result means for the running plan (revocation, grace, v1 fallback) lives in
// services/license.js.

const crypto = require('crypto');
const config = require('../../config/default');
const logger = require('../utils/logger');
const { networkReason, parseRetryAfter } = require('../utils/checkBackoff');

const ISSUER = 'callmetechie.de';
const JWKS_REFETCH_MS = 60 * 60 * 1000;      // unknown kid → refetch at most hourly
const REQUEST_TIMEOUT_MS = 15000;
const DEACTIVATE_TIMEOUT_MS = 5000;
const MAX_PLUGIN_KEYS = 50;
const MAX_KEY_LENGTH = 200;

// settings-table keys (none of them is in settings.PUBLIC_KEYS → never leave the server)
const K = {
  active: 'license.v2.active',          // '1' once a v2 validation succeeded on this install
  token: 'license.v2.token',            // JSON { token, key_hash, last_ok_at, activations, max_activations }
  plugins: 'license.v2.plugins',        // JSON [ plugin entries of the last successful validation ]
  jwks: 'license.v2.jwks',              // JSON { keys, fetched_at }
  pluginKeys: 'license.plugin_keys_encrypted',
};

// ─── Server address lists ──────────────────────

/**
 * A server address setting as an ordered list (comma separated, tried in
 * order). Blanks are dropped; a single value is a list of one, unchanged.
 * @param {string} value
 * @returns {string[]} never empty — an empty setting stays one (failing) entry, as before
 */
function urlList(value) {
  const raw = String(value ?? '');
  const list = raw.split(',').map((u) => u.trim()).filter(Boolean);
  return list.length ? list : [raw];
}

/** An HTTP status after which the next address of the list is asked: 5xx only. */
function tryNextOnStatus(status) {
  return Number.isInteger(status) && status >= 500 && status <= 599;
}

// ─── Small persistent store (settings table, in-memory fallback) ────

const memStore = new Map();

function kvGet(key) {
  try {
    return require('./settings').get(key, null);
  } catch {
    return memStore.has(key) ? memStore.get(key) : null;
  }
}

function kvSet(key, value) {
  try {
    require('./settings').set(key, value);
  } catch {
    memStore.set(key, String(value));
  }
}

function kvJson(key) {
  const raw = kvGet(key);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function isActive() {
  return kvGet(K.active) === '1';
}

function markActive() {
  kvSet(K.active, '1');
}

function keyHash(licenseKey) {
  return crypto.createHash('sha256').update(String(licenseKey || '')).digest('hex');
}

/** Persist the app token of a successful validation, bound to the key it was issued for. */
function saveState(licenseKey, { token, activations, max_activations, plugins, now }) {
  kvSet(K.token, JSON.stringify({
    token,
    key_hash: keyHash(licenseKey),
    last_ok_at: now,
    activations: activations ?? null,
    max_activations: max_activations ?? null,
  }));
  kvSet(K.plugins, JSON.stringify(Array.isArray(plugins) ? plugins : []));
}

/** The stored app token record, or null when none exists for this key. */
function loadState(licenseKey) {
  const rec = kvJson(K.token);
  if (!rec || typeof rec.token !== 'string' || rec.key_hash !== keyHash(licenseKey)) return null;
  const plugins = kvJson(K.plugins);
  return { ...rec, plugins: Array.isArray(plugins) ? plugins : [] };
}

function clearState() {
  kvSet(K.token, '');
  kvSet(K.plugins, '');
}

// ─── Plugin licence keys ────────────────────────

/**
 * Store the plugin licence keys (GCSK-…, GCMD-…) sent along with every v2
 * validation. Encrypted at rest like the other licence secrets.
 * @param {string[]} keys
 * @returns {string[]} the normalised list that was stored
 */
function setPluginKeys(keys) {
  if (!Array.isArray(keys)) throw new Error('plugin keys must be an array');
  const out = [];
  for (const k of keys) {
    if (typeof k !== 'string') throw new Error('plugin key must be a string');
    const v = k.trim();
    if (!v) continue;
    if (v.length > MAX_KEY_LENGTH) throw new Error('plugin key too long');
    if (!out.includes(v)) out.push(v);
  }
  if (out.length > MAX_PLUGIN_KEYS) throw new Error('too many plugin keys');
  const { encrypt } = require('../utils/crypto');
  kvSet(K.pluginKeys, out.length ? encrypt(JSON.stringify(out)) : '');
  return out;
}

/** @returns {string[]} */
function getPluginKeys() {
  const raw = kvGet(K.pluginKeys);
  if (!raw) return [];
  try {
    const { decrypt } = require('../utils/crypto');
    const list = JSON.parse(decrypt(raw));
    return Array.isArray(list) ? list.filter((k) => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

// ─── JWKS ───────────────────────────────────────

let lastJwksFetch = 0;

function isEd25519Jwk(k) {
  return !!k && typeof k === 'object' && k.kty === 'OKP' && k.crv === 'Ed25519'
    && typeof k.kid === 'string' && k.kid.length > 0
    && typeof k.x === 'string' && /^[A-Za-z0-9_-]{43}$/.test(k.x)
    && (k.alg === undefined || k.alg === 'EdDSA')
    && (k.use === undefined || k.use === 'sig');
}

function parseJwks(json) {
  const list = Array.isArray(json) ? json : (json && Array.isArray(json.keys) ? json.keys : []);
  return list.filter(isEd25519Jwk).map(({ kty, crv, kid, x }) => ({ kty, crv, kid, x }));
}

/**
 * Keys pinned via GC_LICENSE_PUBKEYS (a JSON JWKS). When set they are the ONLY
 * keys accepted and the JWKS endpoint is never asked. A value that does not
 * parse pins nothing — every token is rejected rather than silently trusting
 * the network.
 * @returns {object[]|null} null when no pin is configured
 */
function pinnedKeys() {
  const raw = config.license.pubkeys;
  if (!raw || !String(raw).trim()) return null;
  try {
    return parseJwks(JSON.parse(raw));
  } catch {
    logger.error('GC_LICENSE_PUBKEYS is not valid JSON — no licence token will be accepted');
    return [];
  }
}

/**
 * Fetch the JWKS from the configured addresses (GC_LICENSE_JWKS_URL, in
 * order; the next one only after a network error, timeout or 5xx) and store
 * it as the one key cache. One call counts as one fetch for the hourly limit,
 * however many addresses it asked.
 */
async function fetchJwks() {
  lastJwksFetch = Date.now();
  const urls = urlList(config.license.jwksUrl);
  let res = null;
  for (let i = 0; i < urls.length; i++) {
    const last = i === urls.length - 1;
    try {
      res = await fetch(urls[i], {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (last) throw err;
      continue;
    }
    if (!last && tryNextOnStatus(res.status)) continue;
    break;
  }
  if (!res.ok) throw new Error(`JWKS HTTP ${res.status}`);
  const keys = parseJwks(await res.json());
  if (keys.length === 0) throw new Error('JWKS contains no Ed25519 key');
  kvSet(K.jwks, JSON.stringify({ keys, fetched_at: lastJwksFetch }));
  return keys;
}

/**
 * The public key for `kid`. Looks in the pin, else the DB cache; an unknown
 * kid triggers a JWKS refetch at most once per hour.
 * @returns {Promise<object|null>} the JWK or null
 */
async function getKey(kid) {
  const pinned = pinnedKeys();
  if (pinned) return pinned.find((k) => k.kid === kid) || null;

  const cache = kvJson(K.jwks);
  const cached = cache ? parseJwks(cache) : [];
  const hit = cached.find((k) => k.kid === kid);
  if (hit) return hit;

  const last = Math.max(lastJwksFetch, Number(cache?.fetched_at) || 0);
  if (cached.length > 0 && Date.now() - last < JWKS_REFETCH_MS) return null;
  if (cached.length === 0 && Date.now() - lastJwksFetch < 60 * 1000) return null; // no hammering on a dead endpoint
  try {
    const keys = await fetchJwks();
    return keys.find((k) => k.kid === kid) || null;
  } catch (err) {
    logger.warn('License JWKS fetch failed: ' + err.message);
    return null;
  }
}

// ─── Token verification ─────────────────────────

const B64URL = /^[A-Za-z0-9_-]+$/;

function decodeJson(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

/**
 * Check the Ed25519 signature of a compact JWS against the pinned / JWKS keys.
 * Only the signature, the algorithm and the key — no claim is looked at.
 * Shared by the licence tokens (verifyToken) and the EOL file (licenseEol.js),
 * so both are bound to exactly the same keys.
 * @param {string} token
 * @param {{maxLength?:number}} [opts]
 * @returns {Promise<{ok:true, header:object, payload:object}|{ok:false, reason:string}>}
 */
async function verifyJws(token, { maxLength = 16384 } = {}) {
  if (typeof token !== 'string' || token.length > maxLength) return { ok: false, reason: 'malformed' };
  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every((p) => B64URL.test(p))) return { ok: false, reason: 'malformed' };

  let header;
  let payload;
  try {
    header = decodeJson(parts[0]);
    payload = decodeJson(parts[1]);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!header || typeof header !== 'object' || Array.isArray(header)
    || !payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, reason: 'malformed' };
  // Strictly EdDSA: never HS256 (forgeable with the shared v1 key), never "none".
  if (header.alg !== 'EdDSA') return { ok: false, reason: 'alg' };
  if (typeof header.kid !== 'string' || !header.kid) return { ok: false, reason: 'kid' };

  const jwk = await getKey(header.kid);
  if (!jwk) return { ok: false, reason: 'kid' };

  let valid = false;
  try {
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, format: 'jwk' });
    // Ed25519 rejects a signature of the wrong length itself (false or a throw) —
    // no length check in front of it that the token could steer
    valid = crypto.verify(null, Buffer.from(parts[0] + '.' + parts[1]), key, Buffer.from(parts[2], 'base64url')) === true;
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: 'signature' };
  return { ok: true, header, payload };
}

/**
 * Verify an EdDSA licence token.
 * @param {string} token
 * @param {object} opts
 * @param {string} opts.fingerprint  this install's hardware fingerprint
 * @param {'app'|'plugin'} opts.kind
 * @param {boolean} [opts.allowExpired]  accept a passed `exp` (grace period)
 * @returns {Promise<{ok:true, payload:object}|{ok:false, reason:string}>}
 */
async function verifyToken(token, { fingerprint, kind, allowExpired = false }) {
  const v = await verifyJws(token);
  if (!v.ok) return v;
  const { payload } = v;

  if (payload.iss !== ISSUER) return { ok: false, reason: 'iss' };
  if (payload.kind !== kind) return { ok: false, reason: 'kind' };
  if (typeof payload.fp !== 'string' || payload.fp !== fingerprint) return { ok: false, reason: 'fp' };
  if (typeof payload.exp !== 'number') return { ok: false, reason: 'exp' };
  if (!allowExpired && payload.exp <= Math.floor(Date.now() / 1000)) return { ok: false, reason: 'expired' };
  if (kind === 'app' && (typeof payload.plan !== 'string' || !payload.features || typeof payload.features !== 'object')) {
    return { ok: false, reason: 'claims' };
  }
  return { ok: true, payload };
}

// ─── HTTP ───────────────────────────────────────

function deviceName() {
  try { return new URL(config.app.baseUrl).hostname; } catch { return require('os').hostname(); }
}

/**
 * POST /api/v2/licenses/validate at every address of GC_LICENSE_SERVER_V2 in
 * order, until one answers with something else than a network error,
 * timeout or 5xx. The answer of the last address asked is returned.
 * @returns {Promise<{status:'ok', data:object}
 *   | {status:'invalid', message:string}
 *   | {status:'unavailable', http:number, reason:string, retryAfterMs:number|null}
 *   | {status:'transient', reason:string, http?:number, retryAfterMs?:number|null}>}
 *   invalid     403 license_invalid — the server rejects the app licence
 *   unavailable 404/503 — v2 not deployed (or no signing key yet)
 *   transient   network error, 429, other 4xx/5xx, malformed body
 *   `reason` is short ("HTTP 500", "timeout", "ENOTFOUND") — no URL, key or body.
 */
async function validate({ licenseKey, fingerprint, pluginKeys, productSlug }) {
  const body = JSON.stringify({
    hardware_fingerprint: fingerprint,
    device_name: deviceName(),
    product_slug: productSlug,
    license_key: licenseKey,
    plugin_keys: Array.isArray(pluginKeys) ? pluginKeys : [],
  });
  const urls = urlList(config.license.serverV2);
  for (let i = 0; ; i++) {
    const { result, tryNext } = await validateAt(urls[i], body);
    if (!tryNext || i === urls.length - 1) return result;
  }
}

/** One validation request; `tryNext` only for a network error, timeout or 5xx. */
async function validateAt(base, requestBody) {
  let res;
  try {
    res = await fetch(base.replace(/\/+$/, '') + '/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: requestBody,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    return { result: { status: 'transient', reason: networkReason(err) }, tryNext: true };
  }
  return { result: await validateResult(res), tryNext: tryNextOnStatus(res.status) };
}

/** What an answer of the licence server means (see validate). */
async function validateResult(res) {
  const body = await res.json().catch(() => null);
  if (res.status === 200) {
    if (!body || body.valid !== true || typeof body.token !== 'string' || !body.license || typeof body.license !== 'object') {
      return { status: 'transient', reason: 'malformed response' };
    }
    return { status: 'ok', data: body };
  }
  if (res.status === 403 && body && body.error === 'license_invalid') {
    return { status: 'invalid', message: typeof body.message === 'string' ? body.message : 'license_invalid' };
  }
  const retryAfterMs = parseRetryAfter(res.headers && res.headers.get ? res.headers.get('retry-after') : null);
  if (res.status === 404 || res.status === 503) return { status: 'unavailable', http: res.status, reason: `HTTP ${res.status}`, retryAfterMs };
  return { status: 'transient', reason: `HTTP ${res.status}`, http: res.status, retryAfterMs };
}

/**
 * POST /api/v2/licenses/deactivate — frees this install's activation slot.
 * Best effort: never throws, gives up after a few seconds per address. The
 * addresses of GC_LICENSE_SERVER_V2 are asked in order; the next one only
 * after a network error, timeout or 5xx.
 * @returns {Promise<{ok:boolean, status:number|null}>}
 */
async function deactivate({ licenseKey, fingerprint }) {
  const urls = urlList(config.license.serverV2);
  const requestBody = JSON.stringify({ license_key: licenseKey, hardware_fingerprint: fingerprint });
  let out = { ok: false, status: null };
  for (const base of urls) {
    try {
      const res = await fetch(base.replace(/\/+$/, '') + '/deactivate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: requestBody,
        signal: AbortSignal.timeout(DEACTIVATE_TIMEOUT_MS),
      });
      const body = await res.json().catch(() => null);
      out = { ok: res.status === 200 && !!body && body.success === true, status: res.status };
      if (!tryNextOnStatus(res.status)) return out;
    } catch {
      out = { ok: false, status: null };
    }
  }
  return out;
}

function _resetForTest() {
  if (process.env.NODE_ENV !== 'test') return;
  lastJwksFetch = 0;
  memStore.clear();
  for (const key of Object.values(K)) kvSet(key, '');
}

module.exports = {
  ISSUER,
  JWKS_REFETCH_MS,
  urlList,
  tryNextOnStatus,
  isActive,
  markActive,
  saveState,
  loadState,
  clearState,
  setPluginKeys,
  getPluginKeys,
  verifyJws,
  verifyToken,
  validate,
  deactivate,
  fetchJwks,
  _resetForTest,
};
