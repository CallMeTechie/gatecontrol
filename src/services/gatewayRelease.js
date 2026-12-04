'use strict';
// The newest gateway version and its Raspberry-Pi image — from ACTIV.8 only
// (services/delivery.js: gatecontrol-gateway/stable/latest.json).
const path = require('node:path');
const fs = require('node:fs');
const logger = require('../utils/logger');
const warnOnce = require('../utils/warnOnce');
const delivery = require('./delivery');

const SLUG = delivery.PRODUCTS.gateway;
const CACHE_TTL = 60 * 60 * 1000;

const PERSIST_FILE = process.env.GC_GATEWAY_LATEST_CACHE
  || path.join(path.dirname(process.env.GC_DB_PATH || path.join(__dirname, '..', '..', 'data', 'gatecontrol.db')), 'gateway-latest-version.json');

// The Raspberry-Pi image of a release (gateway assistant, docs/feature-gateway-wizard.md):
// gatecontrol-gateway-<version>-rpi-arm64.img.xz — its name carries the version,
// so the download link needs the file name from latest.json.
const RPI_ASSET_RE = /^gatecontrol-gateway-[0-9A-Za-z.+-]{1,40}-rpi-arm64\.img\.xz$/;

function _rpiImageOf(release) {
  const assets = release && Array.isArray(release.assets) ? release.assets : [];
  const a = assets.find((x) => x && typeof x.name === 'string' && RPI_ASSET_RE.test(x.name));
  // a file that needs a key at ACTIV.8 is no link for the browser
  if (!a || a.public === false) return null;
  return _validRpiImage({ name: a.name, size: a.size, url: a.browser_download_url, sha256: a.digest ? a.digest.slice(7) : null });
}

/** Only a file of the gateway product at the update source, with a sane size — else null. */
function _validRpiImage(img) {
  if (!img || typeof img.name !== 'string' || !RPI_ASSET_RE.test(img.name)) return null;
  if (typeof img.url !== 'string' || /[\s"'<>\\]/.test(img.url) || img.url.length > 400) return null;
  // exact compare of protocol, host and path (never a substring of the URL): <base>/<slug>/<version>/<name>
  let u; let b;
  try { u = new URL(img.url); b = new URL(delivery.base()); } catch { return null; }
  const basePath = b.pathname.replace(/\/+$/, '');
  const parts = u.pathname.slice(basePath.length).split('/');
  if (u.protocol !== 'https:' || u.host !== b.host || u.username || u.password || u.search || u.hash
    || !u.pathname.startsWith(basePath + '/') || parts.length !== 4 || parts[0] !== '' || parts[1] !== SLUG
    || !/^[0-9A-Za-z.+-]{1,40}$/.test(parts[2]) || parts[3] !== img.name) return null;
  const size = Number.isSafeInteger(img.size) && img.size > 0 ? img.size : null;
  const sha256 = typeof img.sha256 === 'string' && /^[0-9a-f]{64}$/.test(img.sha256) ? img.sha256 : null;
  return { name: img.name, size, url: img.url, sha256 };
}

function _readPersisted() {
  try { return JSON.parse(fs.readFileSync(PERSIST_FILE, 'utf8')) || {}; } catch (_e) { return {}; }
}

function _loadPersisted() {
  const v = _readPersisted().version;
  return v && typeof v === 'string' ? v : null;
}

function _persist(v, rpiImage) {
  try { fs.writeFileSync(PERSIST_FILE, JSON.stringify({ version: v, rpiImage: rpiImage || null, savedAt: Date.now() })); }
  catch (err) { logger.warn({ err: err.message }, 'gateway release persist failed'); }
}

let cache = { version: _loadPersisted(), rpiImage: _validRpiImage(_readPersisted().rpiImage), fetchedAt: 0 };
// when the persisted version was written (the last successful check before this start)
const _savedAt0 = Number(_readPersisted().savedAt);
let knownAt = cache.version && Number.isFinite(_savedAt0) && _savedAt0 > 0 && _savedAt0 <= Date.now() ? _savedAt0 : 0;
let inFlight = false;
let fetchCalls = 0;
// after a failed fetch: no new one before nextTryAt (30 s, doubling up to 30 min) — every page view asked
// again while the update source answered 503 (a warning every 30 s); the last known version is answered meanwhile
const BACKOFF_MIN_MS = 30 * 1000;
const BACKOFF_MAX_MS = 30 * 60 * 1000;
const backoff = { nextTryAt: 0, ms: 0, failures: 0, since: 0, lastAt: 0 };
const OUTAGE_KEY = 'gateway-release-fetch';

function noteFailure(fields) {
  backoff.failures++;
  backoff.lastAt = Date.now();
  if (!backoff.since) backoff.since = Date.now();
  backoff.ms = Math.min(BACKOFF_MAX_MS, backoff.ms ? backoff.ms * 2 : BACKOFF_MIN_MS);
  backoff.nextTryAt = Date.now() + backoff.ms;
  // one line per outage (then once an hour), with the version still in use
  warnOnce.throttled(OUTAGE_KEY, { ...fields, failures: backoff.failures, retryInMs: backoff.ms, cachedVersion: cache.version || null },
    'gateway release fetch failed — using the last known version', { everyMs: 60 * 60 * 1000 });
}

function noteSuccess() {
  const back = warnOnce.recovered(OUTAGE_KEY);
  if (back) logger.info({ failures: backoff.failures, failedForMs: Date.now() - backoff.since }, 'gateway release fetch works again');
  backoff.nextTryAt = 0; backoff.ms = 0; backoff.failures = 0; backoff.since = 0; backoff.lastAt = 0;
}

function _normalizeTag(tag) { return tag ? String(tag).trim().replace(/^v/i, '') : null; }

function _fetchLatest() {
  fetchCalls += 1;
  if (inFlight || Date.now() < backoff.nextTryAt) return;
  if (process.env.NODE_ENV === 'test' && !transportOverride) return; // never fire a real request in tests
  inFlight = true;
  if (transportOverride) {
    transportOverride().then((r) => onAnswer(r.status, r.body), (err) => { inFlight = false; noteFailure({ err: err.message }); });
    return;
  }
  delivery.latest(SLUG, 'stable').then((r) => {
    if (r.ok && r.data) return onRelease(r.data);
    inFlight = false;
    return noteFailure({ status: r.status || null, reason: r.reason || (r.ok ? 'no version' : null), err: r.error || null, where: r.where || null });
  }, (err) => { inFlight = false; noteFailure({ err: err.message }); });
}

/** A latest.json answer (tests feed it through _setTransport). */
function onAnswer(status, body) {
  inFlight = false;
  if (status !== 200) return noteFailure({ status });
  let rel = null;
  try { rel = delivery.toRelease(SLUG, JSON.parse(body)); } catch (err) { return noteFailure({ err: 'parse: ' + err.message }); }
  if (!rel) return noteFailure({ err: 'no version' });
  return onRelease(rel);
}

function onRelease(rel) {
  inFlight = false;
  const v = _normalizeTag(rel.tag_name);
  if (!v) return noteFailure({ err: 'no version' });
  const rpiImage = _rpiImageOf(rel);
  cache = { version: v, rpiImage, fetchedAt: Date.now() };
  knownAt = cache.fetchedAt;
  _persist(v, rpiImage);
  noteSuccess();
  return undefined;
}

let transportOverride = null; // tests: () => Promise<{ status, body }> — body: a latest.json

// Immediate: cached/last-known version (or null); triggers a background refresh
// when stale. NEVER blocks the caller on a live fetch.
function getLatestVersion() {
  if (Date.now() - cache.fetchedAt > CACHE_TTL) _fetchLatest();
  return cache.version;
}

// "Neu prüfen" on the Gateways page (and "Erneut prüfen" of the dashboard's Updates card):
// ask the update source again whatever the age of the copy — but at most once a minute for the whole
// server, however many people click; a click inside that minute reads the copy (and starts
// the regular refresh when it is due). The back-off after a failed fetch still holds.
const FORCE_MIN_MS = 60 * 1000;
let lastForcedAt = 0;

/** Start a check now (throttled, never waits); `pending`: a fetch is running whose answer is still to come. */
function checkNow() {
  const now = Date.now();
  if (now - lastForcedAt >= FORCE_MIN_MS) { lastForcedAt = now; _fetchLatest(); }
  else getLatestVersion();
  return { pending: inFlight };
}

/**
 * What the check knows, for the "Updates" card of the dashboard — no fetch:
 * `checked_at` is the last successful check (ms; from the persisted file
 * until the first one of this run, null when never), `failed` says that the
 * newest attempt did not get an answer (`failed_at` ms).
 */
function getStatus() {
  return {
    version: cache.version || null,
    checked_at: cache.fetchedAt || knownAt || null,
    failed: backoff.failures > 0,
    failed_at: backoff.failures > 0 ? (backoff.lastAt || backoff.since || null) : null,
  };
}

/** { name, size, url } of the latest release's Pi image, or null (not known yet / no image in it). */
function getRpiImage() {
  if (Date.now() - cache.fetchedAt > CACHE_TTL) _fetchLatest();
  return cache.rpiImage || null;
}

// Warm-start: fetch immediately, then retry a few times on a delay if the
// fetch hasn't succeeded yet (cache.fetchedAt still 0). Survives a transient
// boot-time network blip (e.g. "socket hang up") so the persisted cache is
// populated without waiting for the first dashboard request. Timers are
// unref'd so they never keep the process (or test runner) alive.
const INIT_RETRY_DELAY = Number(process.env.GC_GATEWAY_LATEST_RETRY_MS) || 30000;
const INIT_MAX_RETRIES = 3;

function init(retriesLeft = INIT_MAX_RETRIES) {
  _fetchLatest();
  if (retriesLeft <= 0) return;
  const t = setTimeout(() => {
    if (cache.fetchedAt === 0) init(retriesLeft - 1); // only retry while still unwarmed
  }, INIT_RETRY_DELAY);
  if (t && typeof t.unref === 'function') t.unref();
}

module.exports = {
  getLatestVersion,
  checkNow,
  isChecking: () => inFlight,
  FORCE_MIN_MS,
  getStatus,
  getRpiImage,
  _normalizeTag,
  _fetchLatest,
  _rpiImageOf,
  _setCache: (v, rpiImage = null) => { cache = { version: v, rpiImage: _validRpiImage(rpiImage), fetchedAt: Date.now() }; knownAt = cache.fetchedAt; _persist(v, cache.rpiImage); },
  init,
  _loadPersisted,
  _persist,
  _fetchCallCount: () => fetchCalls,
  _backoff: backoff,
  _setTransport: (fn) => { transportOverride = fn || null; },
  _resetForce: () => { lastForcedAt = 0; },
  _resetBackoff: () => { backoff.nextTryAt = 0; backoff.ms = 0; backoff.failures = 0; backoff.since = 0; backoff.lastAt = 0; inFlight = false; warnOnce.recovered(OUTAGE_KEY); },
};
