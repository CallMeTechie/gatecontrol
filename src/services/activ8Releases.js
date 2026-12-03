'use strict';

// Releases from the delivery of ACTIV.8 (dl.activ8.dev/<vendor>/<product>/…), the licence and
// delivery platform of CallMeTechie. The apps, the gateway and GateControl itself are published
// there as public files, so no GitHub token is needed. The answer is turned into the shape of a
// GitHub release ({ tag_name, body, prerelease, assets[] }) that the update routes already use;
// when ACTIV.8 cannot be asked they fall back to GitHub.
//
//   GET <GC_RELEASES_URL>/<product>/stable/latest.json   newest stable version
//   GET <GC_RELEASES_URL>/<product>/beta/latest.json     newest version, beta or stable
//
// File links (<product>/<version>/<file>) answer with a redirect to GitHub's signed download URL.

const config = require('../../config/default');

const TIMEOUT_MS = 8000;
const MAX_BYTES = 512 * 1024;
const OFF_WORDS = new Set(['off', 'false', '0', 'no', 'none']);

/** Base address (https, without trailing slash) or null when switched off / invalid. */
function baseUrl() {
  const raw = String(config.releases.url || '').trim();
  if (!raw || OFF_WORDS.has(raw.toLowerCase())) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    return u.toString().replace(/\/+$/, '');
  } catch { return null; }
}

/** The host of the delivery (for redirect and download checks), or null. */
function host() {
  const b = baseUrl();
  return b ? new URL(b).host.toLowerCase() : null;
}

/** The product slug at ACTIV.8 for a release source (community, pro, android, server, gateway). */
function productOf(source) {
  const slug = config.releases.products[source];
  return typeof slug === 'string' && /^[a-z0-9][a-z0-9-]{0,99}$/.test(slug) ? slug : null;
}

/** A file URL of the answer: https on the delivery host only. */
function fileUrl(raw, deliveryHost) {
  if (typeof raw !== 'string' || raw.length > 1000) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password && u.host.toLowerCase() === deliveryHost ? u.toString() : null;
  } catch { return null; }
}

/**
 * latest.json → a release in the shape of the GitHub API (only the fields the update code
 * reads). null when the answer has no usable version.
 */
function toRelease(doc, deliveryHost, fileBase) {
  if (!doc || typeof doc !== 'object' || typeof doc.version !== 'string' || !/^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/.test(doc.version)) return null;
  const published = typeof doc.released_at === 'string' ? doc.released_at : null;
  const assets = (Array.isArray(doc.files) ? doc.files : []).map((f) => {
    if (!f || typeof f.name !== 'string' || !/^[A-Za-z0-9._+-]{1,200}$/.test(f.name) || !fileUrl(f.url, deliveryHost)) return null;
    // The link by version and file name (…/<version>/<file>): exactly this file, also when a
    // platform has several (phone and TV APK).
    const url = `${fileBase}/${doc.version}/${f.name}`;
    const checksum = typeof f.checksum === 'string' && /^sha256:[0-9a-f]{64}$/i.test(f.checksum) ? f.checksum.toLowerCase() : null;
    return {
      id: `activ8:${doc.version}:${f.name}`,
      name: f.name,
      size: Number.isSafeInteger(f.size) && f.size > 0 ? f.size : null,
      browser_download_url: url,
      url: null, // no GitHub API URL: never send a GitHub token for these
      digest: checksum,
      updated_at: published,
      source: 'activ8',
    };
  }).filter(Boolean);
  return {
    id: `activ8:${doc.version}`,
    tag_name: `v${doc.version}`,
    name: `v${doc.version}`,
    body: typeof doc.notes === 'string' ? doc.notes : '',
    prerelease: doc.status === 'beta',
    draft: false,
    published_at: published,
    assets,
    source: 'activ8',
  };
}

let fetchImpl = null; // tests

/**
 * The newest release of a source and channel. Never throws:
 * { ok: true, data } or { ok: false, reason } ('off' | 'no_product' | 'unreachable' | 'http_<status>' | 'invalid').
 */
async function fetchRelease(source, channel = 'stable') {
  const base = baseUrl();
  if (!base) return { ok: false, reason: 'off' };
  const product = productOf(source);
  if (!product) return { ok: false, reason: 'no_product' };
  const url = `${base}/${product}/${channel === 'beta' ? 'beta' : 'stable'}/latest.json`;
  let res;
  try {
    res = await (fetchImpl || fetch)(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'GateControl-Server' },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, reason: 'unreachable', error: err && err.message };
  }
  if (res.status !== 200) return { ok: false, reason: `http_${res.status}` };
  let doc;
  try {
    const text = await res.text();
    if (text.length > MAX_BYTES) return { ok: false, reason: 'invalid' };
    doc = JSON.parse(text);
  } catch { return { ok: false, reason: 'invalid' }; }
  const data = toRelease(doc, new URL(base).host.toLowerCase(), `${base}/${product}`);
  return data ? { ok: true, data } : { ok: false, reason: 'invalid' };
}

module.exports = {
  baseUrl, host, productOf, toRelease, fetchRelease,
  _setFetchForTest(f) { fetchImpl = f; },
};
