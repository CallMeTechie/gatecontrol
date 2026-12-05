'use strict';

// Updates and downloads come from ACTIV.8, the vendor's delivery service
// (docs/updates.md). The only source — there is no second one: GateControl
// asks neither the GitHub API nor raw.githubusercontent.com for updates,
// and GC_CLIENT_GITHUB_TOKEN is no longer read.
//
//   newest version   GET <base>/<product>/<stable|beta>/latest.json
//                    { product, version, status, released_at, license_required,
//                      notes, files[{ platform, name, size, checksum: "sha256:…"|null,
//                                     url, public }] }
//                    beta = the newest version of all (stable or beta).
//   a file           GET <base>/<product>/<version>/<file name>
//                    → 302 to the storage of the release (the bytes never pass
//                    ACTIV.8), with X-Activ8-SHA256 when the release has a
//                    checksum for it. Files that are not public answer 401.
//   plugin catalogue GET <base>/gatecontrol-plugins/catalog.json
//
// latest.json is turned into the shape the callers already know from a
// release (tag_name, body, prerelease, assets[{ name, size, digest,
// browser_download_url, public }]), so picking the installer, the signed
// manifest of the Windows clients and the TV rules stay as they are.
//
// The base is GC_RELEASES_URL (default https://dl.activ8.dev/callmetechie);
// a comma-separated list names mirrors of the same service, the next one is
// asked on a network error, a timeout or a 5xx only. Requests are https
// only, follow at most five redirects (https, to the delivery hosts or the
// storage hosts below) and never send credentials.

const https = require('node:https');
const config = require('../../config/default');
const logger = require('../utils/logger');
const warnOnce = require('../utils/warnOnce');
const { trackPhases, describe: describePhase } = require('../utils/httpPhase');

const DEFAULT_BASE = 'https://dl.activ8.dev/callmetechie';

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const DEFAULT_PRODUCTS = Object.freeze({
  server: 'gatecontrol',
  gateway: 'gatecontrol-gateway',
  android: 'gatecontrol-android',
  pro: 'gatecontrol-client-pro',
  community: 'GateControl-Community-Client',
  plugins: 'gatecontrol-plugins',
});
/**
 * Product slugs at ACTIV.8 (GC_RELEASES_PRODUCT_* in config/default.js, the vendor's names
 * as default; the community client is published as "GateControl-Community-Client").
 */
const PRODUCTS = Object.freeze(Object.fromEntries(Object.entries(DEFAULT_PRODUCTS).map(([k, d]) => {
  const v = config.releases && config.releases.products ? config.releases.products[k] : null;
  return [k, typeof v === 'string' && SLUG_RE.test(v.trim()) ? v.trim() : d];
})));

// Where ACTIV.8 sends a file download: the short-lived signed storage URL of the release.
const STORAGE_HOSTS = Object.freeze(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);

const LATEST_TIMEOUT_MS = 8000;
const LATEST_MAX_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;
const VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,64})?$/;
const SHA256_RE = /^sha256:([0-9a-f]{64})$/i;
const NAME_RE = /^[^/\\\0\s][^/\\\0]{0,199}$/;
const NOTES_MAX = 64 * 1024;

// ─── Configuration ────────────────────────────────────────────

const OFF_WORDS = new Set(['off', 'false', '0', 'no', 'none']);

/**
 * The delivery bases (GC_RELEASES_URL, a list; https without credentials) — never empty.
 * "off" used to mean "GitHub only" (1.334.2): there is no GitHub way any more, so it counts
 * as not set (one line in the log).
 */
function bases() {
  const raw = String(process.env.GC_RELEASES_URL || '').trim();
  if (OFF_WORDS.has(raw.toLowerCase())) {
    warnOnce.throttled('delivery-off', {}, 'GC_RELEASES_URL=off is no longer supported (updates come from ACTIV.8 only) — using the default', { everyMs: 24 * 3600 * 1000 });
    return [DEFAULT_BASE];
  }
  if (!raw) return [DEFAULT_BASE];
  const out = [];
  for (const part of raw.split(',')) {
    const s = part.trim();
    if (!s) continue;
    let u = null;
    try { u = new URL(s); } catch { u = null; }
    if (!u || u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) {
      warnOnce.throttled('delivery-config', {}, 'GC_RELEASES_URL: an entry is not an https URL without credentials — ignored', { everyMs: 24 * 3600 * 1000 });
      continue;
    }
    out.push(u.href.replace(/\/+$/, ''));
  }
  return out.length ? out : [DEFAULT_BASE];
}

/** The first base (links handed to clients and shown nowhere). */
function base() { return bases()[0]; }

/** host[:port] of every base plus the storage hosts: where a request or redirect may go. */
function allowedHosts() {
  const out = new Set(STORAGE_HOSTS);
  for (const b of bases()) out.add(new URL(b).host.toLowerCase());
  return out;
}

const enc = (s) => encodeURIComponent(String(s));

/** <base>/<product>/<channel>/latest.json */
function latestUrl(slug, channel, b = base()) {
  return `${b}/${enc(slug)}/${channel === 'beta' ? 'beta' : 'stable'}/latest.json`;
}

/** <base>/<product>/<version|latest>/<file name> — always by name (a platform link can be ambiguous). */
function fileUrl(slug, version, name, b = base()) {
  return `${b}/${enc(slug)}/${enc(version || 'latest')}/${enc(name)}`;
}

/** The fixed link to the newest version of a file, e.g. update.sh: <base>/<product>/latest/<name>. */
function latestFileUrl(slug, name) { return fileUrl(slug, 'latest', name); }

let legacyNoted = false;
/** GC_CLIENT_GITHUB_TOKEN is ignored now — one line in the log while it is still set. */
function noteLegacyToken() {
  if (legacyNoted || !process.env.GC_CLIENT_GITHUB_TOKEN) return false;
  legacyNoted = true;
  logger.warn('GC_CLIENT_GITHUB_TOKEN is no longer used (updates come from ACTIV.8) and can be removed from the .env');
  return true;
}

// ─── Transport ────────────────────────────────────────────────

/**
 * One GET without redirects → { status, headers, location, body } — the body
 * only for 200 and never beyond `maxBytes` (then status 413). Never throws;
 * a network error or timeout answers status 0 (`error`, `where`).
 */
function getOnce(url, { timeoutMs, maxBytes, headers }) {
  return new Promise((resolve) => {
    let done = false;
    let phase = null;
    let req = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (v.status === 0 && phase) v.where = describePhase(phase());
      resolve(v);
    };
    const timer = setTimeout(() => { finish({ status: 0, error: 'timeout' }); try { if (req) req.destroy(); } catch { /* gone */ } }, timeoutMs);
    if (timer.unref) timer.unref();
    try {
      req = https.get(url, { headers: { 'User-Agent': 'GateControl-Server', ...(headers || {}) }, timeout: timeoutMs }, (res) => {
        const status = res.statusCode || 0;
        const h = res.headers || {};
        if (status !== 200) {
          res.resume();
          return finish({ status, headers: h, location: typeof h.location === 'string' ? h.location : null });
        }
        const declared = Number(h['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) { finish({ status: 413, headers: h }); res.destroy(); return; }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          if (done) return;
          size += c.length;
          if (size > maxBytes) { finish({ status: 413, headers: h }); res.destroy(); return; }
          chunks.push(c);
        });
        res.on('end', () => finish({ status, headers: h, body: Buffer.concat(chunks, size) }));
        res.on('error', (e) => finish({ status: 0, error: e.message }));
      });
    } catch (e) { finish({ status: 0, error: e.message }); return; }
    if (typeof req.once === 'function') phase = trackPhases(req);
    req.on('timeout', () => { finish({ status: 0, error: 'timeout' }); req.destroy(); });
    req.on('error', (e) => finish({ status: 0, error: e.message }));
  });
}

/** A URL string → URL when https, without credentials, on an allowed host; else null. */
function allowedUrl(raw, hosts = allowedHosts()) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  return hosts.has(u.host.toLowerCase()) ? u : null;
}

/**
 * GET with redirects (≤ 5, https, allowed hosts only). → { status, headers,
 * body, sha256 } — `sha256`: the X-Activ8-SHA256 of the redirect (lower-case
 * hex) when ACTIV.8 named one. Never throws (status 0 with `error`).
 */
async function get(startUrl, { timeoutMs = LATEST_TIMEOUT_MS, maxBytes = LATEST_MAX_BYTES, headers = null } = {}) {
  const hosts = allowedHosts();
  let u = allowedUrl(startUrl, hosts);
  if (!u) return { status: 0, error: 'host not allowed' };
  const deadline = Date.now() + timeoutMs;
  let sha256 = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const left = deadline - Date.now();
    if (left <= 0) return { status: 0, error: 'timeout' };
    const r = await getOnce(u.href, { timeoutMs: left, maxBytes, headers: hop === 0 ? headers : null });
    const named = r.headers && typeof r.headers['x-activ8-sha256'] === 'string' ? r.headers['x-activ8-sha256'].trim().toLowerCase() : '';
    if (/^[0-9a-f]{64}$/.test(named)) sha256 = named;
    if ([301, 302, 303, 307, 308].includes(r.status)) {
      let next = null;
      try { next = r.location ? new URL(r.location, u) : null; } catch { next = null; }
      const ok = next ? allowedUrl(next.href, hosts) : null;
      if (!ok) return { status: 0, error: 'redirect not allowed' };
      u = ok;
      continue;
    }
    return { ...r, sha256 };
  }
  return { status: 0, error: 'too many redirects' };
}

/** 5xx, no answer, no connection: worth asking the next base. */
function worthNext(r) { return !r || r.status === 0 || r.status >= 500; }

/**
 * GET of a path relative to the base, the next base on a network error,
 * timeout or 5xx. `pathOf(base)` → the full URL for that base.
 */
async function getFromBases(pathOf, opts) {
  let r = null;
  for (const b of bases()) {
    r = await get(pathOf(b), opts);
    if (!worthNext(r)) return r;
  }
  return r;
}

// ─── latest.json ──────────────────────────────────────────────

/** 'sha256:<hex>' → the same string in lower case, or null. */
function digestOf(checksum) {
  const m = typeof checksum === 'string' ? SHA256_RE.exec(checksum.trim()) : null;
  return m ? `sha256:${m[1].toLowerCase()}` : null;
}

/**
 * latest.json → a release as the callers know it, or null when it names no
 * usable version. Files with odd names are dropped; download links are built
 * by name on the first base (never taken from the answer as they are).
 */
function toRelease(slug, doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const version = typeof doc.version === 'string' ? doc.version.trim().replace(/^v/i, '') : '';
  if (!VERSION_RE.test(version)) return null;
  const files = Array.isArray(doc.files) ? doc.files : [];
  const at = typeof doc.released_at === 'string' && !Number.isNaN(Date.parse(doc.released_at)) ? new Date(doc.released_at).toISOString() : null;
  const assets = [];
  const seen = new Set();
  for (const f of files.slice(0, 200)) {
    if (!f || typeof f !== 'object' || typeof f.name !== 'string' || !NAME_RE.test(f.name) || seen.has(f.name)) continue;
    seen.add(f.name);
    assets.push({
      name: f.name,
      size: Number.isSafeInteger(f.size) && f.size >= 0 ? f.size : null,
      digest: digestOf(f.checksum),
      browser_download_url: fileUrl(slug, version, f.name),
      public: f.public !== false,
      platform: typeof f.platform === 'string' ? f.platform.slice(0, 40) : null,
      // the cache key of the home cache (services/homeCache.js) — a new upload is a new release time
      updated_at: at,
    });
  }
  return {
    tag_name: `v${version}`,
    name: version,
    body: typeof doc.notes === 'string' ? doc.notes.slice(0, NOTES_MAX) : '',
    prerelease: doc.status === 'beta',
    published_at: at,
    license_required: doc.license_required === true,
    assets,
  };
}

/**
 * The newest release of a product and channel.
 * → { ok, data, status, reason, etag }:
 *   ok      ACTIV.8 answered (200, or 304 with `etag`)
 *   data    the release (null on 304 or a failure)
 *   reason  'unreachable' | 'not_published' (404: nothing published under that
 *           name) | 'rate_limited' (429) | 'http_<status>' | 'invalid'
 */
async function latest(slug, channel = 'stable', { etag = null } = {}) {
  const headers = { Accept: 'application/json' };
  if (etag) headers['If-None-Match'] = etag;
  const r = await getFromBases((b) => latestUrl(slug, channel, b), { headers, timeoutMs: LATEST_TIMEOUT_MS, maxBytes: LATEST_MAX_BYTES });
  const tag = typeof (r.headers && r.headers.etag) === 'string' && r.headers.etag.length <= 200 ? r.headers.etag : null;
  if (r.status === 304 && etag) return { ok: true, data: null, status: 304, etag };
  if (r.status === 0) return { ok: false, data: null, status: 0, reason: 'unreachable', error: r.error, where: r.where || null };
  if (r.status === 404) return { ok: false, data: null, status: 404, reason: 'not_published' };
  if (r.status === 429) return { ok: false, data: null, status: 429, reason: 'rate_limited' };
  if (r.status !== 200 || !r.body) return { ok: false, data: null, status: r.status, reason: `http_${r.status}` };
  let doc;
  try { doc = JSON.parse(r.body.toString('utf8')); } catch { return { ok: false, data: null, status: 200, reason: 'invalid' }; }
  const data = toRelease(slug, doc);
  // a product without any version yet answers version: null — no release, not an error
  if (!data && doc && doc.version !== null) return { ok: false, data: null, status: 200, reason: 'invalid' };
  return { ok: true, data, status: 200, etag: tag };
}

module.exports = {
  DEFAULT_BASE, PRODUCTS, STORAGE_HOSTS, VERSION_RE,
  bases, base, allowedHosts, allowedUrl, latestUrl, fileUrl, latestFileUrl,
  get, getFromBases, latest, toRelease, digestOf, noteLegacyToken,
  _resetForTest: () => { legacyNoted = false; },
};
