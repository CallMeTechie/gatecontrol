'use strict';

// Official plugin catalogue (docs/plugins.md "Official plugin catalogue"),
// mounted at /api/v1/plugin-catalog behind requireAuth + apiLimiter + CSRF +
// requireAdmin (routes/api/index.js). Session only, like /api/v1/plugins: an
// API token cannot install code.
//
//   GET  /            catalogue plugins with their state and store metadata (?refresh=1 fetches again)
//   GET  /updates     the updates for the installed plugins with their release notes
//   GET  /:id         one catalogue plugin with its version history (release notes)
//   POST /install     { id, version } → download, sha256, inspect — the same
//                     answer as POST /api/v1/plugins/inspect (checks + token);
//                     the administrator confirms with POST /api/v1/plugins/install

const { Router } = require('express');
const plugins = require('../../services/plugins');
const catalog = require('../../services/plugins/catalog');
const registry = require('../../services/plugins/registry');
const semver = require('../../services/plugins/semver');
const { ID_RE } = require('../../services/plugins/constants');
const { pluginApiLimiter, pluginCatalogLimiter, pluginCatalogRefreshLimiter } = require('../../middleware/rateLimit');
const logger = require('../../utils/logger');
const warnOnce = require('../../utils/warnOnce');
const { personId } = require('../../utils/principal');

const router = Router();

router.use(pluginApiLimiter);
router.use((req, res, next) => {
  if (personId(req) === null) return res.status(403).json({ ok: false, error: 'session_required' });
  next();
});

const STATUS = new Map([
  ['catalog_disabled', 404], ['catalog_unknown', 404], ['catalog_incompatible', 409], ['catalog_mismatch', 409], ['catalog_untrusted', 409],
  ['catalog_config', 500],
]);

function lang(req) { return req.language === 'en' ? 'en' : 'de'; }

function tr(req, key, fallback) {
  const s = req.t ? req.t(key) : key;
  return s && s !== key ? s : fallback;
}

function fail(req, res, err) {
  const code = (err && err.code) || 'internal';
  if (!err || !err.code) logger.error({ err: err && err.message }, 'plugin catalogue API failed');
  else if (/^catalog_/.test(code)) warnOnce.throttled(`catalog-api:${code}`, { code, err: err.message }, 'plugin catalogue');
  let status = STATUS.get(code);
  if (!status) status = /^catalog_/.test(code) ? 502 : (/^package_/.test(code) ? 400 : 500);
  return res.status(status).json({ ok: false, code, error: tr(req, 'plugins.err.' + code, tr(req, 'plugins.err.generic', 'Plugin action failed')) });
}

function installedOf(id) {
  try { return registry.get(id); } catch { return null; }
}

/** ?refresh=1 reaches the update source — a small budget of its own (not the upload one). */
function refreshLimit(req, res, next) {
  if (req.query && req.query.refresh === '1') return pluginCatalogRefreshLimiter(req, res, next);
  next();
}

/**
 * Where the catalogue comes from: the official one (the update source) or an
 * own one (GC_PLUGIN_CATALOG_URL). No address — the page shows none.
 */
function source() {
  try {
    return { official: catalog.isDefault(catalog.catalogUrl()) };
  } catch { return null; }
}

router.get('/', refreshLimit, async (req, res) => {
  const base = { ok: true, enabled: catalog.enabled(), serverVersion: plugins.serverVersion(), source: source() };
  if (!base.enabled) return res.json({ ...base, available: false, plugins: [] });
  try {
    const cat = await catalog.get({ refresh: req.query.refresh === '1' });
    res.set('Cache-Control', 'no-store');
    res.json({ ...base, available: true, fetchedAt: catalog.fetchedAt(), stale: catalog.stale(), plugins: catalog.view(cat, lang(req), installedOf, base.serverVersion) });
  } catch (e) {
    // update source not reachable / catalogue unusable is a state of the card, not a failed request
    if (!(e instanceof catalog.CatalogError)) return fail(req, res, e);
    // once per code and 5 minutes (every page view asks — seven lines a minute while the update source is down)
    warnOnce.throttled(`catalog-unavailable:${e.code}`, { code: e.code, err: catalog.errText(e), ...(e.viaApi ? { viaApi: e.viaApi } : {}) }, 'plugin catalogue not available');
    res.set('Cache-Control', 'no-store');
    res.json({ ...base, available: false, code: e.code, error: tr(req, 'plugins.err.' + e.code, tr(req, 'plugins.err.generic', 'Plugin action failed')), plugins: [] });
  }
});

router.get('/updates', refreshLimit, async (req, res) => {
  const updates = require('../../services/plugins/updates');
  const base = { ok: true, enabled: catalog.enabled(), autoUpdate: plugins.autoUpdateMode(), catalogCheck: plugins.catalogCheck(), history: plugins.history().slice(0, 30) };
  res.set('Cache-Control', 'no-store');
  if (!base.enabled) return res.json({ ...base, available: false, updates: [] });
  try {
    const cat = await catalog.get({ refresh: req.query.refresh === '1' });
    res.json({ ...base, available: true, fetchedAt: catalog.fetchedAt(), stale: catalog.stale(), updates: updates.available(cat, lang(req)) });
  } catch (e) {
    if (!(e instanceof catalog.CatalogError)) return fail(req, res, e);
    res.json({ ...base, available: false, code: e.code, error: tr(req, 'plugins.err.' + e.code, tr(req, 'plugins.err.generic', 'Plugin action failed')), updates: [] });
  }
});

router.get('/:id', async (req, res) => {
  const id = String(req.params.id || '');
  if (!ID_RE.test(id) || id.length < 2 || id.length > 64) return res.status(404).json({ ok: false, code: 'catalog_unknown', error: tr(req, 'plugins.err.catalog_unknown', 'Not in the catalogue') });
  if (!catalog.enabled()) return fail(req, res, new catalog.CatalogError('catalog_disabled'));
  try {
    const cat = await catalog.get();
    const item = catalog.detail(cat, id, lang(req), installedOf, plugins.serverVersion());
    if (!item) return fail(req, res, new catalog.CatalogError('catalog_unknown'));
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, serverVersion: plugins.serverVersion(), plugin: item });
  } catch (e) { fail(req, res, e); }
});

router.post('/install', pluginCatalogLimiter, async (req, res) => {
  const b = req.body || {};
  const id = typeof b.id === 'string' ? b.id : '';
  const version = typeof b.version === 'string' ? b.version : '';
  if (!ID_RE.test(id) || id.length < 2 || id.length > 64 || !semver.valid(version)) {
    return res.status(400).json({ ok: false, code: 'invalid', error: tr(req, 'plugins.err.invalid', 'Invalid request') });
  }
  if (!catalog.enabled()) return fail(req, res, new catalog.CatalogError('catalog_disabled'));
  try {
    const { buf } = await catalog.download(id, version, plugins.serverVersion());
    // the same checks as an uploaded file — plus: exactly this id and version, trusted signature
    res.json({ ok: true, ...plugins.inspect(buf, lang(req), { expect: { id, version }, origin: 'catalog' }) });
  } catch (e) { fail(req, res, e); }
});

module.exports = router;
