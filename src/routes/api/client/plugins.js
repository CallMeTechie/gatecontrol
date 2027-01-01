'use strict';

/**
 * Plugins in the GateControl apps (docs/plugins.md "App"), mounted at
 * /api/v1/client/plugins in routes/index.js — after requireAuth, before the
 * general apiLimiter (own budget: clientPluginApiLimiter, 240 per minute and
 * token).
 *
 *   GET /api/v1/client/plugins
 *     200 { ok: true, plugins: [{ id, name, version, tab: { label, icon } | null }] }
 *   ALL /api/v1/client/plugins/:id/api/<path>     forwarded to the plugin's request()
 *     <the plugin's answer>
 *     404 { ok: false, code: 'not_found', reason: 'plugin_unavailable' }
 *                                              unknown, not usable (disabled, unlicensed, not
 *                                              installed) or no permissions.app — the core's
 *                                              answer; a plugin's own 404 never carries this
 *                                              reason (the core drops it from plugin answers)
 *     403 { ok: false, code: 'no_user' }       token without an owner
 *     403 { ok: false, code: 'household_not_allowed' }  a household device (services/household.js) and a
 *                                              method/path the plugin's app.household.api does not list (a
 *                                              plugin without app.household answers it 404 plugin_unavailable)
 *     413 { ok: false, code: 'too_large' }     JSON body over 64 KB
 *     429 { ok: false, code: 'rate_limited' }
 *     502/503/504 like the admin and portal forwarders (plugin_error, not_running, timeout)
 *   PUT /api/v1/client/plugins/:id/media           raw body (plugin.json `media`, docs/plugins.md "Media")
 *     200 { ok: true, mediaId, mime, bytes }
 *     404 not_found / no_media · 411 length_required · 413 too_large · 415 unsupported_type
 *     507 quota_exceeded · 400 aborted / length_mismatch
 *   PUT /api/v1/client/plugins/:id/media?uploadId=<id>&offset=<n>   one part (Content-Range) of a
 *     resumable upload (media.resumable, since 1.193.0)
 *     200 { ok: true, complete: false, uploadId, offset, total } | { ok: true, complete: true, mediaId, mime, bytes }
 *     409 offset_mismatch / upload_mismatch / busy (+ offset) · 400 not_resumable / invalid_upload_id /
 *     range_required / invalid_range (+ the codes above)
 *   HEAD|GET /api/v1/client/plugins/:id/media/uploads/:uploadId
 *     where the token owner's upload stands: header Upload-Offset / Upload-Length,
 *     GET 200 { ok: true, uploadId, offset, total, mime }; 404 unknown or expired
 *   GET|HEAD /api/v1/client/plugins/:id/media/:mediaId
 *     the file (Range → 206, unsatisfiable → 416) when the plugin's hook
 *     mediaAccess allows the token's owner (no hook: the uploader only), else 404
 *   GET|HEAD /api/v1/client/plugins/:id/media/:mediaId/preview?size=small|large
 *     (media.previews, since 1.208.0, docs/plugins.md "Previews") the file's preview,
 *     image/jpeg, same access as the file, cached for good (immutable); 404 none,
 *     503 preview_pending (Retry-After) while it is being made — own rate budget
 *     (clientPluginPreviewLimiter, 1200 per minute and token)
 *   PUT /api/v1/client/plugins/:id/media/:mediaId/preview   raw image/jpeg|webp|png ≤ 512 KB:
 *     the uploader's preview of a file the server cannot read (HEIC, video)
 *     200 { ok: true, ready: true, source: 'client' } · 404 not_found (not the uploader's) ·
 *     409 preview_by_server · 411 · 413 too_large · 415 unsupported_type · 400 invalid_image
 *
 * Token only (scope `client` or `full-access`), machine binding — the guard
 * of the quick actions (helpers.requireClientToken). The plugin sees the
 * token's owner as `req.user = { id, name, role, portal: true, loggedIn:
 * true, app: true }` and decides itself what an app user may do; a plugin
 * with permissions.devices (since 1.193.0) also gets the asking device as
 * `req.user.device = { id, platform, clientType? }` (gc.devices.list ids;
 * clientType only when known, e.g. 'android-tv' since 1.320.0); a plugin with
 * permissions.vpnDns gets the asking device's VPN peer as `req.user.peerId`
 * (the ids of gc.vpnDns.devices; null for a token without a peer); a plugin
 * with permissions.remote gets the device with its VPN address as
 * `req.user.device = { id, platform, vpnIp }` (gc.remote version 2). Language:
 * ?lang=de|en, else the owner's language setting, else Accept-Language, else 'de'.
 */

const { Router } = require('express');
const appPlugins = require('../../../services/plugins/app');
const { forwarder } = require('../plugins');
const { clientPluginApiLimiter, clientPluginPreviewLimiter } = require('../../../middleware/rateLimit');
const { requireClientToken, tokenViewer: deviceViewer, viewerLang, householdOnly } = require('./helpers');
const household = require('../../../services/household');

/**
 * The viewer of the plugin routes: a person signed in on a household device (services/householdSignin.js) is that
 * person; a household device without one is the household (only app.household reaches it).
 */
const tokenViewer = (req) => deviceViewer(req, { person: true });

/**
 * A person signed in on a household device still never reaches remote access from the TV (permissions.remote: the
 * plugin of remote desktops) — the living-room TV is no work device.
 */
function closedForSession(req, p) {
  return !!(req.householdSession && p && p.manifest && p.manifest.permissions && p.manifest.permissions.remote === true);
}
const logger = require('../../../utils/logger');

// JSON bodies of the apps' plugin requests (also checked by Content-Length
// in app.js before the body parser runs).
const MAX_BODY_BYTES = 64 * 1024;

// The core's 404 for a plugin the app cannot use (not installed, disabled, unlicensed, no
// permissions.app): `code` stays 'not_found' for older apps, `reason` tells it apart from a
// plugin's own 404 ("not found" inside the plugin) — docs/plugins.md "App".
const UNAVAILABLE = Object.freeze({ ok: false, code: 'not_found', reason: 'plugin_unavailable' });

const router = Router();
// previews (GET|HEAD …/media/<mediaId>/preview) have a budget of their own
const PREVIEW_PATH_RE = /^\/[^/]+\/media\/[^/]+\/preview\/?$/;
// mounted before routes/api/client.js: what the app says about itself counts here as well (the heartbeat of the agent)
router.use((req, res, next) => { require('../../../services/clientUpdates').recordRequest(req); next(); });
router.use((req, res, next) => ((req.method === 'GET' || req.method === 'HEAD') && PREVIEW_PATH_RE.test(req.path)
  ? clientPluginPreviewLimiter(req, res, next) : clientPluginApiLimiter(req, res, next)));

router.get('/', async (req, res) => {
  if (!requireClientToken(req, res)) return;
  res.set('Cache-Control', 'no-store');
  const v = tokenViewer(req);
  if (!v) return res.json({ ok: true, plugins: [] });
  try {
    const list = await appPlugins.list(v.user, viewerLang(req, v));
    return res.json({ ok: true, plugins: req.householdSession ? list.filter((x) => !closedForSession(req, appPlugins.pluginById(x.id))) : list });
  } catch (err) {
    logger.warn({ tokenId: req.tokenId, err: err.message }, 'client plugins: listing failed');
    return res.json({ ok: true, plugins: [] });
  }
});

function bodyBytes(body) {
  if (body == null) return 0;
  try { return Buffer.byteLength(JSON.stringify(body), 'utf8'); } catch { return Infinity; }
}

const forward = forwarder((req) => req.appViewer.user, (req) => req.params.id, { langOf: (req) => viewerLang(req, req.appViewer), unavailable: true });

// ─── Media (plugin.json `media`, services/plugins/media.js) ─────
// The body is the file itself (Content-Type from the plugin's `types`,
// Content-Length ≤ its `maxBytes`) — never JSON, never through a body parser.

const media = require('../../../services/plugins/media');

/**
 * Token, a usable plugin declaring media, an owner → { p, v } or null (answered).
 * A household device (services/household.js) only reads (`write` false) and only
 * from a plugin with app.household.media — its mediaAccess hook decides with the
 * household viewer; uploads and client previews: 403 household_not_allowed.
 */
function mediaGuard(req, res, { write = false } = {}) {
  if (!requireClientToken(req, res)) return null;
  res.set('Cache-Control', 'no-store');
  const p = appPlugins.pluginById(String(req.params.id || ''));
  if (householdOnly(req)) {
    const d = p ? household.declOf(p) : null;
    if (!p || !d) { res.status(404).json(UNAVAILABLE); return null; }
    if (write || d.media !== true) { res.status(403).json(household.NOT_ALLOWED); return null; }
  }
  if (!p) { res.status(404).json(UNAVAILABLE); return null; }
  if (closedForSession(req, p)) { res.status(403).json(household.NOT_ALLOWED); return null; }
  if (!media.declOf(p)) { res.status(404).json({ ok: false, code: 'not_found' }); return null; }
  const v = tokenViewer(req);
  if (!v) { res.status(403).json({ ok: false, code: 'no_user' }); return null; }
  return { p, v };
}

router.put('/:id/media', async (req, res) => {
  const g = mediaGuard(req, res, { write: true });
  if (!g) return undefined;
  try {
    return res.json({ ok: true, ...(await media.upload(g.p, g.v.user.id, req)) });
  } catch (e) { return media.failure(res, e); }
});

// where a resumable upload stands (HEAD: headers only)
router.get('/:id/media/uploads/:uploadId', (req, res) => {
  const g = mediaGuard(req, res, { write: true });
  if (!g) return undefined;
  return uploadStatus(res, media.uploadStatus(g.p, g.v.user.id, String(req.params.uploadId || '')));
});

/** Answer of …/media/uploads/<uploadId> (client and portal). */
function uploadStatus(res, st) {
  if (!st) return res.status(404).json({ ok: false, code: 'not_found' });
  res.set('Upload-Offset', String(st.offset));
  res.set('Upload-Length', String(st.total));
  return res.json({ ok: true, ...st });
}

async function mediaGet(req, res) {
  const g = mediaGuard(req, res);
  if (!g) return undefined;
  const r = media.row(g.p.id, String(req.params.mediaId || ''));
  if (!r || !(await media.mayRead(g.p.id, g.v.user, r))) return res.status(404).json({ ok: false, code: 'not_found' });
  return media.send(req, res, r, 'private, max-age=86400, immutable');
}
router.get('/:id/media/:mediaId', mediaGet); // HEAD too (Express answers it with the GET route)

// ─── Previews (media.previews, services/plugins/mediaPreviews.js) ─────
const previews = require('../../../services/plugins/mediaPreviews');

router.get('/:id/media/:mediaId/preview', async (req, res) => {
  const g = mediaGuard(req, res);
  if (!g) return undefined;
  const r = previews.declared(g.p) ? media.row(g.p.id, String(req.params.mediaId || '')) : null;
  if (!r || !(await media.mayRead(g.p.id, g.v.user, r))) return res.status(404).json({ ok: false, code: 'not_found' });
  return previews.send(req, res, g.p, r, 'private, max-age=31536000, immutable');
});

router.put('/:id/media/:mediaId/preview', async (req, res) => {
  const g = mediaGuard(req, res, { write: true });
  if (!g) return undefined;
  try {
    return res.json({ ok: true, ...(await previews.putClient(g.p, media.row(g.p.id, String(req.params.mediaId || '')), g.v.user.id, req)) });
  } catch (e) { return previews.failure(res, e); }
});

/** The path below …/api as the plugin gets it (routes/api/plugins.js restOf + forwardPath). */
function restPath(req) {
  const r = req.params && req.params.rest;
  return '/' + (Array.isArray(r) ? r.join('/') : String(r || '')).replace(/^\/+/, '');
}

router.all('/:id/api/{*rest}', (req, res, next) => {
  if (!requireClientToken(req, res)) return undefined;
  res.set('Cache-Control', 'no-store');
  if (!appPlugins.pluginById(String(req.params.id || ''))) return res.status(404).json(UNAVAILABLE);
  // a household device: only the endpoints the plugin declares in app.household.api (services/household.js) —
  // a plugin without the key does not exist for it, every other path is refused before the plugin is asked
  if (closedForSession(req, appPlugins.pluginById(String(req.params.id || '')))) return res.status(403).json(household.NOT_ALLOWED);
  if (householdOnly(req)) {
    const d = household.declOf(appPlugins.pluginById(String(req.params.id || '')));
    if (!d || !Array.isArray(d.api) || !d.api.length) return res.status(404).json(UNAVAILABLE);
    if (!household.apiAllowed(d, req.method, restPath(req))) return res.status(403).json(household.NOT_ALLOWED);
  }
  const v = tokenViewer(req);
  if (!v) return res.status(403).json({ ok: false, code: 'no_user' });
  if (bodyBytes(req.body) > MAX_BODY_BYTES) return res.status(413).json({ ok: false, code: 'too_large' });
  const p = appPlugins.pluginById(String(req.params.id || ''));
  // the asking device, for plugins that see devices (permissions.devices)
  if (p && p.manifest.permissions && p.manifest.permissions.devices === true) {
    try { v.user.device = require('../../../services/plugins/devices').viewerDevice(req); } catch { /* no device */ }
  }
  // the asking device's VPN address, for the plugin of remote access (permissions.remote, gc.remote version 2):
  // a Windows PC registers itself with it as the host of its RDP target — null for a token without a peer
  if (p && p.manifest.permissions && p.manifest.permissions.remote === true) {
    try {
      if (!v.user.device) v.user.device = require('../../../services/plugins/devices').viewerDevice(req);
      if (v.user.device) v.user.device.vpnIp = require('../../../services/remote/targets').tokenAddress(req.tokenId);
    } catch { /* no device */ }
  }
  // the asking device as a VPN peer, for the plugin of the DNS protection (permissions.vpnDns):
  // "Unterbrechen" in the apps holds for this device — null when the token is bound to no peer
  if (p && p.manifest.permissions && p.manifest.permissions.vpnDns === true) {
    v.user.peerId = Number.isSafeInteger(req.tokenPeerId) ? req.tokenPeerId : null;
  }
  req.appViewer = v;
  return next();
}, forward);

module.exports = router;
module.exports.MAX_BODY_BYTES = MAX_BODY_BYTES;
module.exports.uploadStatus = uploadStatus;
