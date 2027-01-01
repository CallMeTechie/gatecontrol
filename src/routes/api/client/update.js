'use strict';

const { Router } = require('express');
const logger = require('../../../utils/logger');
const clientUpdates = require('../../../services/clientUpdates');
const delivery = require('../../../services/delivery');
const warnOnce = require('../../../utils/warnOnce');
const { extractToken } = require('../../../middleware/auth');
const serviceKeys = require('../../../services/serviceKeys');

// Updates come from ACTIV.8 only (services/delivery.js): latest.json of the
// product and channel, the files by name. GC_CLIENT_GITHUB_TOKEN is ignored
// (one line in the log while it is still set).
delivery.noteLegacyToken();

// Per client type + channel release cache (2 min TTL). Used by both /check
// and /download.
const releaseCache = {};
const CACHE_TTL = 120000;

// Signed update manifests (Windows clients): the release workflow of the
// Pro/Community client publishes update-manifest.json plus a detached Ed25519
// signature. The server hands both through byte for byte; only the client
// verifies them (the signing key never leaves the release workflow).
const MANIFEST_ASSET = 'update-manifest.json';
const SIGNATURE_ASSET = 'update-manifest.json.sig';
const MAX_MANIFEST_BYTES = 16 * 1024;
const signedCache = {};

// The products of the apps at ACTIV.8 (the TV app ships in the Android product).
const CLIENT_PRODUCTS = {
  community: delivery.PRODUCTS.community,
  pro:       delivery.PRODUCTS.pro,
  android:   delivery.PRODUCTS.android,
};
// The releases the "Updates" card of the dashboard compares against
// (services/releaseWatch.js): the apps and GateControl itself. Never a client
// type of the public update routes (resolveClientType answers the apps only).
const RELEASE_PRODUCTS = {
  ...CLIENT_PRODUCTS,
  server: delivery.PRODUCTS.server,
};

// GateControl TV (Fire TV, Android 9): its own app from the same repository
// and the same release as the phone app, its own APK (ASSET NAMES below).
const TV_TYPES = new Set(['android-tv', 'gatecontrol-android-tv', 'gatecontrol-tv']);

/** The repository/release a client type is published in: the TV app ships with the phone app. */
function releaseSourceOf(clientType) {
  return clientType === 'android-tv' ? 'android' : clientType;
}

/** An Android app (phone or TV): APK, no signed Windows manifest. */
function isAndroidType(clientType) {
  return clientType === 'android' || clientType === 'android-tv';
}

function resolveClientType(req) {
  // 1. Expliziter Parameter (neue Clients)
  const param = (req.query.client || req.headers['x-client-type'] || '').toLowerCase().trim();
  if (TV_TYPES.has(param)) return 'android-tv';
  if (param === 'android' || param === 'gatecontrol-android') return 'android';
  if (param === 'pro' || param === 'gatecontrol-pro') return 'pro';
  if (param === 'community' || param === 'gatecontrol-community') return 'community';

  // 2. Platform header / query (Android client sends X-Client-Platform: android)
  const platform = (req.query.platform || req.headers['x-client-platform'] || '').toLowerCase().trim();
  if (platform === 'android-tv') return 'android-tv';
  if (platform === 'android') return 'android';

  // 3. App-Name Header (ab Core v1.2.4+)
  const clientName = (req.headers['x-client-name'] || '').toLowerCase();
  if (clientName.includes('pro')) return 'pro';

  // 4. API-Token basiert: Pro-Client Versionen sind 1.x.x (< 2.0), Community ist 1.1x.x (>= 1.10)
  const clientVersion = req.query.version || '';
  const parts = clientVersion.split('.').map(Number);
  if (parts.length >= 2 && parts[0] === 1 && parts[1] < 10) {
    // Version 1.0.x - 1.9.x → Pro Client (Community ist bei 1.10+)
    return 'pro';
  }

  return 'community';
}

const ASSET_TIMEOUT_MS = 10000;
// a manifest of a given release never changes: kept as long as the release names the same files
const SIGNED_KEEP_MS = 24 * 3600 * 1000;
const SIGNED_FAIL_MS = 60 * 1000;

/**
 * The newest release of a channel from ACTIV.8 (cached 2 min per client type
 * and channel): <product>/<stable|beta>/latest.json — beta is the newest
 * version of all, stable or beta. Asks with If-None-Match when the last
 * answer had an ETag.
 * → { ok, data, reason }: `ok` says whether ACTIV.8 answered (now or within
 * the cache time); `data` is the release (null on a failure, or when nothing
 * is published yet); `reason` names the failure ('unreachable' |
 * 'not_published' | 'rate_limited' | 'http_<status>' | 'invalid').
 */
async function fetchReleaseResult(type = 'community', channel = 'stable') {
  // the TV app has no product of its own: one fetch and one cache entry for phone and TV
  const clientType = releaseSourceOf(type);
  const cacheKey = `${clientType}:${channel}`;
  const cached = releaseCache[cacheKey];
  if (cached && (Date.now() - cached.fetchedAt) < CACHE_TTL) {
    return { ok: true, data: cached.data };
  }
  const slug = RELEASE_PRODUCTS[clientType] || CLIENT_PRODUCTS.community;
  const r = await delivery.latest(slug, channel === 'beta' ? 'beta' : 'stable', { etag: cached && cached.etag });
  if (r.ok && r.status === 304 && cached) {
    cached.fetchedAt = Date.now();
    warnOnce.recovered(`client-release:${slug}`);
    return { ok: true, data: cached.data };
  }
  if (!r.ok) {
    // once per product and answer in 5 minutes (every update check of every client asks)
    warnOnce.throttled(`client-release:${slug}`, { product: slug, channel, reason: r.reason, error: r.error || null, where: r.where || null },
      r.reason === 'not_published' ? 'update source: nothing published for this product' : 'update source not reachable');
    return { ok: false, data: null, reason: r.reason };
  }
  warnOnce.recovered(`client-release:${slug}`);
  releaseCache[cacheKey] = { data: r.data, fetchedAt: Date.now(), etag: r.etag || null };
  return { ok: true, data: r.data };
}

/** The release of fetchReleaseResult (null on a failure or when nothing is published). */
async function fetchLatestRelease(clientType = 'community', channel = 'stable') {
  return (await fetchReleaseResult(clientType, channel)).data;
}

/**
 * Download a small file of a release (manifest/signature) from ACTIV.8 —
 * the redirect to the release storage is followed (https, allowed hosts,
 * services/delivery.js). Resolves to the exact bytes as a utf8 string, or
 * null on any error / >maxBytes / a file that is not public. The signature
 * is still checked by the client, never here.
 */
async function fetchSmallAsset(asset, maxBytes = MAX_MANIFEST_BYTES) {
  if (!asset || !asset.browser_download_url) return null;
  if (asset.public === false) {
    warnOnce.throttled(`update-asset:${asset.name}:not_public`, { asset: asset.name }, 'Update manifest asset is not public at the update source');
    return null;
  }
  const r = await delivery.get(asset.browser_download_url, { timeoutMs: ASSET_TIMEOUT_MS, maxBytes, headers: { Accept: 'application/octet-stream' } });
  if (r.status === 200 && r.body) return r.body.toString('utf8');
  if (r.status === 413) warnOnce.throttled(`update-asset:${asset.name}:413`, { asset: asset.name }, 'Update manifest asset too large');
  else if (r.status === 0) warnOnce.throttled(`update-asset:${asset.name}:0`, { error: r.error, where: r.where || null, asset: asset.name }, 'Update manifest asset fetch failed');
  else warnOnce.throttled(`update-asset:${asset.name}:${r.status}`, { statusCode: r.status, asset: asset.name }, 'Update manifest asset download failed');
  return null;
}

/**
 * Manifest + signature of a Windows client release, cached per client type
 * and release: as long as the release names the same assets (an asset id
 * never changes its bytes), at most SIGNED_KEEP_MS; a failure SIGNED_FAIL_MS.
 * null when the release has no signed manifest (old releases) or the download
 * failed.
 */
async function fetchSignedManifest(clientType, release, channel = 'stable') {
  if (isAndroidType(clientType) || !release) return null;
  const assets = release.assets || [];
  const manifestAsset = assets.find(a => a.name === MANIFEST_ASSET);
  const signatureAsset = assets.find(a => a.name === SIGNATURE_ASSET);
  if (!manifestAsset || !signatureAsset) return null;

  const cacheKey = `${clientType}:${channel}`;
  const fileKey = (a) => `${a.size == null ? '' : a.size}:${a.digest || ''}:${a.updated_at || ''}`;
  const key = `${release.tag_name || ''}:${fileKey(manifestAsset)}:${fileKey(signatureAsset)}`;
  const cached = signedCache[cacheKey];
  if (cached && cached.key === key && (Date.now() - cached.fetchedAt) < (cached.value ? SIGNED_KEEP_MS : SIGNED_FAIL_MS)) {
    return cached.value;
  }

  const [manifest, signature] = await Promise.all([
    fetchSmallAsset(manifestAsset),
    fetchSmallAsset(signatureAsset),
  ]);
  const value = manifest && signature ? { manifest, signature } : null;
  signedCache[cacheKey] = { key, value, fetchedAt: Date.now() };
  return value;
}

/*
 * ASSET NAMES of an Android release (GateControl-Android-Client
 * .github/workflows/release.yml):
 *   phone  GateControl-Android-<version>.apk   (as since the first release)
 *   TV     GateControl-TV-<version>.apk        (GateControl TV, armeabi-v7a + arm64)
 * The TV name deliberately does not start with "GateControl-Android-": the
 * release step attaches the phone APK with the glob GateControl-Android-*.apk,
 * and an older server that takes the first .apk must not see a second
 * "Android" APK. A TV APK is any APK whose name has "TV" as a word of its own
 * (GateControl-TV-…, …-tv-release.apk): the phone never gets one of those —
 * whatever the order of the assets — and the TV only ever gets one of those.
 */
const TV_APK_RE = /(?:^|[-_. ])tv(?:[-_. ]|$)/i;
const PHONE_APK_PREFIX = 'gatecontrol-android-';

function isApk(a) {
  return !!a && typeof a.name === 'string' && /\.apk$/i.test(a.name) && !/debug/i.test(a.name);
}
function isTvApk(a) { return isApk(a) && TV_APK_RE.test(a.name.replace(/\.apk$/i, '')); }

/** Name of the installer when the release does not name one (the field fileName of /check). */
function defaultFileNameOf(clientType, version) {
  if (clientType === 'android-tv') return `GateControl-TV-${version}.apk`;
  if (clientType === 'android') return `GateControl-Android-${version}.apk`;
  return `GateControl-Setup-${version}.exe`;
}

/**
 * Installer asset of a release. Android: the phone APK (named as above, else
 * the first other APK that is not a TV APK — old releases) or the TV APK; no
 * TV APK in the release → none for the TV (it cannot run the phone APK: other
 * ABI, other app). For Windows clients with a signed manifest the asset named
 * in the manifest wins; otherwise (old releases) the previous heuristic applies.
 */
function pickInstallerAsset(clientType, release, signed) {
  const assets = release.assets || [];
  if (clientType === 'android-tv') {
    return assets.find(isTvApk);
  }
  if (clientType === 'android') {
    const phone = assets.filter(a => isApk(a) && !isTvApk(a));
    return phone.find(a => a.name.toLowerCase().startsWith(PHONE_APK_PREFIX)) || phone[0];
  }
  if (signed) {
    let fileName = null;
    try { fileName = JSON.parse(signed.manifest).fileName; } catch { /* client rejects it */ }
    const named = typeof fileName === 'string' && assets.find(a => a.name === fileName);
    if (named) return named;
  }
  return assets.find(a => a.name.endsWith('.exe') && a.name.includes('Setup'));
}

/** The VPN service of a PC asks with its own key (services/serviceKeys.js): the channel of the device, nothing recorded. */
function serviceRequester(raw, req) {
  const r = serviceKeys.check(raw, req.method, serviceKeys.UPDATE_CHECK, req.headers['x-machine-fingerprint']);
  if (r.refused) return null;
  serviceKeys.used(r.key, req.ip);
  return { peer: require('../../../services/peers').getById(r.token.peer_id) || null, service: true };
}

/**
 * The peer behind an optional API token on the (public) update routes. The
 * Windows clients send X-API-Token with every check, Android its token too.
 * A missing, unknown, expired or out-of-scope token is not an error here —
 * the request simply counts as anonymous (global default channel, nothing
 * recorded). Never throws.
 */
function resolveRequester(req) {
  try {
    const serviceKey = serviceKeys.of(req);
    if (serviceKey) return serviceRequester(serviceKey, req);
    const raw = extractToken(req);
    if (!raw) return null;
    return clientUpdates.resolveTokenPeer(raw, '/api/v1/client/update/check');
  } catch (err) {
    logger.debug({ err: err.message }, 'Update check: token lookup failed, treating as anonymous');
    return null;
  }
}

/**
 * Channel + minimum version for this request. The channel comes from the
 * server only (peer override, else global default) — a client cannot ask for
 * beta via query or header.
 */
function resolveUpdatePolicy(req, clientType) {
  const policy = clientUpdates.getPolicy();
  const requester = resolveRequester(req);
  const peer = requester && requester.peer;
  return {
    peer,
    service: !!(requester && requester.service),
    channel: peer ? clientUpdates.effectiveChannel(peer, policy) : policy.defaultChannel,
    minVersion: clientUpdates.minVersionFor(clientType, policy),
  };
}

// ─── Public update routes (mounted WITHOUT auth in routes/index.js) ───
const updateRouter = Router();

/**
 * GET /api/v1/client/update/check
 * Query: ?version=1.2.1&platform=windows&client=pro|community|android|android-tv
 *        (GateControl TV: client=android-tv or X-Client-Platform: android-tv →
 *        only ever the TV APK; the phone app only ever the phone APK)
 * Returns: { ok, available, version?, downloadUrl?, releaseNotes?,
 *            manifest?, signature?, channel, minVersion, mandatory, lan?,
 *            reason? }
 *
 * reason (only with available: false, an unsigned hint older clients ignore):
 * 'store' (the Android phone app: distributed through Google Play only — the
 * server still reads its newest version from the update source, but never
 * offers its APK; see below), 'source_unreachable' (the update source did not answer),
 * 'not_published' (nothing published for the app yet) or 'not_public' (the
 * installer cannot be downloaded without a key) — no update is offered then.
 * GateControl TV (android-tv) still gets its APK from the update source.
 *
 * The phone app: { available: false, reason: 'store', store: 'google_play',
 * updateViaStore, version?, releaseNotes? } — `updateViaStore` says that a
 * newer version is out ("über Google Play aktualisieren"), `version` names it.
 * `available` stays false on purpose: an app that downloads updates itself
 * (ApkUpdater of the build outside Play) would try to load an APK and show a
 * download error; the Play build does not ask this route at all (Play's own
 * in-app update). No downloadUrl, no sha256, no lan.
 *
 * channel / minVersion / mandatory are unsigned UX hints (older clients
 * ignore them). mandatory = an update is available and the client is below
 * the minimum version of its product. The client still verifies the signed
 * manifest and never installs anything that is not strictly newer.
 */
updateRouter.get('/check', async (req, res) => {
  try {
    const clientVersion = req.query.version;
    if (!clientVersion || typeof clientVersion !== 'string') {
      return res.status(400).json({ ok: false, error: 'Version parameter required' });
    }

    const clientType = resolveClientType(req);
    const { peer, service, channel, minVersion } = resolveUpdatePolicy(req, clientType);

    // Remember which version this peer runs (token-bound clients only; the app says it, not its VPN service).
    if (peer && !service) {
      clientUpdates.recordClientVersion(peer.id, {
        version: clientVersion,
        product: clientType,
        platform: req.query.platform || req.headers['x-client-platform'],
      });
    }

    const policyFields = { channel, minVersion };
    const result = await fetchReleaseResult(clientType, channel);
    // The phone app comes from Google Play only: the newest version is known, the APK never offered
    if (clientType === 'android') {
      const rel = result.data;
      const latest = rel && rel.tag_name ? rel.tag_name.replace(/^v/, '') : null;
      const body = { ok: true, available: false, ...policyFields, mandatory: false, reason: 'store', store: 'google_play',
        updateViaStore: !!latest && isNewerVersion(latest, clientVersion) };
      if (latest) { body.version = latest; body.releaseNotes = rel.body || ''; }
      return res.json(body);
    }
    const release = result.data;
    if (!release || !release.tag_name) {
      const reason = result.ok ? null : (result.reason === 'not_published' ? 'not_published' : 'source_unreachable');
      return res.json({ ok: true, available: false, ...policyFields, mandatory: false, ...(reason ? { reason } : {}) });
    }

    const latestVersion = release.tag_name.replace(/^v/, '');

    // Compare versions
    if (!isNewerVersion(latestVersion, clientVersion)) {
      return res.json({ ok: true, available: false, ...policyFields, mandatory: false });
    }

    const mandatory = !!minVersion && clientUpdates.compareVersions(clientVersion, minVersion) === -1;

    // Signed manifest (Windows clients only; passed through unchanged)
    const signed = await fetchSignedManifest(clientType, release, channel);

    // Find installer asset based on client type
    const installerAsset = pickInstallerAsset(clientType, release, signed);
    // A release without a TV build (all releases before GateControl TV) is no update for the TV.
    if (clientType === 'android-tv' && !installerAsset) {
      return res.json({ ok: true, available: false, ...policyFields, mandatory: false });
    }

    // An installer that needs a key at the update source would answer the app 401: no update then.
    if (installerAsset && installerAsset.public === false) {
      warnOnce.throttled(`update-installer:${clientType}:not_public`, { client: clientType, asset: installerAsset.name },
        'Update installer is not public at the update source — no update offered');
      return res.json({ ok: true, available: false, ...policyFields, mandatory: false, reason: 'not_public' });
    }

    // The fixed link of the file at ACTIV.8 (a redirect to the release storage)
    const downloadUrl = installerAsset ? installerAsset.browser_download_url : null;

    const defaultFileName = defaultFileNameOf(clientType, latestVersion);

    const body = {
      ok: true,
      available: true,
      version: latestVersion,
      downloadUrl,
      fileName: installerAsset?.name || defaultFileName,
      fileSize: installerAsset?.size || null,
      releaseNotes: release.body || '',
      prerelease: !!release.prerelease,
      ...policyFields,
      mandatory,
    };
    if (signed) {
      body.manifest = signed.manifest;
      body.signature = signed.signature;
    }
    // SHA-256 of the installer as the update source publishes it (latest.json
    // "checksum": "sha256:<hex>", from the <file>.sha256 of the release): a
    // client that downloads it itself (the Android app's own APK download)
    // checks the bytes against it — on the normal way as on the home cache's
    // (lan.sha256 is the same value). Absent when the release has none.
    const sha256 = installerAsset ? assetSha256(installerAsset) : null;
    if (sha256) body.sha256 = sha256;
    // Home cache (gateways phase 3b): the same installer from the gateway of
    // the home network the client is in, when that gateway holds it —
    // lan { url, sha256, tlsSha256, exp }. The client loads it there with
    // certificate pinning (tlsSha256), checks sha256 and falls back to
    // downloadUrl otherwise. Needs the device's LAN address (?local= or
    // X-GC-Local) for the gateway-site rule (services/homeNetwork.js).
    try {
      const lan = await require('../../../services/homeCache').lanForUpdate(req, clientType, installerAsset, peer);
      if (lan) body.lan = lan;
    } catch (err) { logger.debug({ err: err.message }, 'Update check: no home cache hint'); }
    res.json(body);
  } catch (err) {
    logger.error({ error: err.message }, 'Update check failed');
    res.status(500).json({ ok: false, error: 'Update check failed' });
  }
});

/**
 * GET /api/v1/client/update/download?client=pro|community|android|android-tv
 * Redirects to the installer at ACTIV.8. Older answers of /check named this
 * route as downloadUrl (it used to proxy private GitHub repositories); it
 * keeps working for them.
 */
updateRouter.get('/download', async (req, res) => {
  try {
    const clientType = resolveClientType(req);
    // Same channel as the check that produced the download URL (resolved
    // from the token again — never from the query).
    // the phone app: Google Play only — no APK from here
    if (clientType === 'android') {
      return res.status(404).json({ ok: false, error: 'Updates via Google Play', reason: 'store' });
    }
    const { channel } = resolveUpdatePolicy(req, clientType);
    const release = await fetchLatestRelease(clientType, channel);
    if (!release) {
      return res.status(404).json({ ok: false, error: 'No release found' });
    }

    const signed = await fetchSignedManifest(clientType, release, channel);
    const asset = pickInstallerAsset(clientType, release, signed);
    if (!asset || !asset.browser_download_url) {
      return res.status(404).json({ ok: false, error: 'No installer asset found' });
    }
    // only ever a link of the update source (never a URL from the request)
    if (!delivery.allowedUrl(asset.browser_download_url)) {
      return res.status(502).json({ ok: false, error: 'Download failed' });
    }
    return res.redirect(302, asset.browser_download_url);
  } catch (err) {
    logger.error({ error: err.message }, 'Update download failed');
    res.status(500).json({ ok: false, error: 'Download failed' });
  }
});

/** The published SHA-256 of a release file (latest.json "checksum": "sha256:<hex>") as lower-case hex, or null. */
function assetSha256(asset) {
  const d = asset && typeof asset.digest === 'string' ? asset.digest : '';
  return /^sha256:[0-9a-f]{64}$/i.test(d) ? d.slice(7).toLowerCase() : null;
}

/**
 * Compare semver: returns true if latest > current
 */
function isNewerVersion(latest, current) {
  const l = latest.split('.').map(Number);
  const c = current.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((l[i] || 0) > (c[i] || 0)) return true;
    if ((l[i] || 0) < (c[i] || 0)) return false;
  }
  return false;
}

module.exports = updateRouter;
// The home cache (services/homeCache.js refreshUpdates) keeps the installers the clients get here.
module.exports._internals = { fetchLatestRelease, fetchReleaseResult, fetchSignedManifest, pickInstallerAsset, resolveClientType, releaseSourceOf, isAndroidType, RELEASE_PRODUCTS };
// Test hook: a release as if the update source had answered it (cached like a real one).
module.exports._setReleaseForTest = (clientType, channel, data) => { releaseCache[`${clientType}:${channel}`] = { data, fetchedAt: Date.now() }; };
// Test hook: drop cached releases/manifests.
module.exports._resetCache = () => {
  for (const k of Object.keys(releaseCache)) delete releaseCache[k];
  for (const k of Object.keys(signedCache)) delete signedCache[k];
  delivery._resetForTest();
  warnOnce._resetForTest();
};
// Test hook: the cached releases count as old (the next check asks the update source again).
module.exports._expireReleasesForTest = () => { for (const v of Object.values(releaseCache)) v.fetchedAt = 0; };
