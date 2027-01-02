'use strict';

// Admin API of the plugin platform (docs/plugins.md), mounted at
// /api/v1/plugins behind requireAuth + apiLimiter + CSRF + requireAdmin
// (routes/api/index.js). Session only: an API token cannot install code.
//
//   GET    /                       installed plugins + policy (allowUnsigned, backupMedia, autoUpdate, catalogCheck)
//   PUT    /policy                 { allowUnsigned, confirm: 'ERLAUBEN' } and/or { backupMedia } and/or
//                                  { autoUpdate: 'off'|'patch'|'all' } and/or { catalogCheck }
//   GET    /history                the last installs, updates and uninstalls
//   GET    /contributions          per plugin: quick actions and widgets it lists for this administrator
//   POST   /license-key            { key } a first-party key without naming the plugin
//   POST   /inspect                the .gcplugin (application/octet-stream) → checks + token
//   POST   /install                { token, accept: true, licenseKey? }
//   GET    /:id                    one plugin (+ storage size)
//   GET    /:id/logs
//   GET    /:id/handbook?lang=de  the handbook (plugin.json handbook) → { version, handbookVersion, lang, html, toc[] }
//   GET    /:id/notices           Einrichtungshinweise (plugin.json setupNotices) with their state
//   POST   /:id/notices/:notice/ack   "Erledigt"
//   GET    /:id/settings           declared settings + values (secrets only as set/unset)
//   PUT    /:id/settings           { values }
//   POST   /:id/enable | /:id/disable | /:id/restart
//   POST   /:id/uninstall          { mode: 'keep'|'wipe', confirm: <name> for wipe }
//   PUT    /:id/license            { key }
//   GET    /:id/targets            declared home targets, assignments, route/peer choices
//   PUT    /:id/targets/:target    { assigned: [{ kind: route|peer|host, … }] }
//   GET    /:id/page-targets       the same for the plugin's own admin page (GC.targets, permissions.network.assignTargets)
//   PUT    /:id/page-targets/:target  { assigned: [{ kind: route|peer, … }] } from the plugin's page (an address only kept)
//   PUT    /:id/discovery          { granted } (localDiscovery)
//   POST   /:id/license/check
//   GET    /:id/legacy             built-in data this plugin may import (null if none)
//   POST   /:id/legacy/import      { confirm: true } hand the built-in data over to the plugin
//   GET    /:id/media/settings     plugin.json `media`: limits, quota, usage
//   PUT    /:id/media/settings     { quotaBytes } (null = the declared default)
//   GET    /:id/media/areas        media.areas: the plugin's areas, the storage targets, the cache
//   PUT    /:id/media/areas/:area  { targetId (null = this server), form ('files'|'blocks'), quotaBytes (null = the plugin's) }
//   POST   /:id/media/areas/:area/scan               look for changes on the target now (form 'files')
//   POST   /:id/media/areas/:area/check { send? }    is everything at the target (form 'blocks'); GET …/missing: names of what is nowhere
//   POST   /:id/media/areas/:area/confirm-removals   the next scan may remove many files at once
//   PUT    /:id/media              an upload of the plugin's admin frame (GC.upload, raw body)
//   GET    /:id/events             SSE: the plugin's realtime events for this administrator
//   *      /:id/api/<path>         forwarded to the plugin (its own admin API)

const express = require('express');
const { Router } = express;
const plugins = require('../../services/plugins');
const pluginSettings = require('../../services/plugins/pluginSettings');
const { loc } = require('../../services/plugins/manifest');
const { ID_RE, LIMITS } = require('../../services/plugins/constants');
const { pluginApiLimiter, uploadLimiter } = require('../../middleware/rateLimit');
const logger = require('../../utils/logger');
const { actorId, personId } = require('../../utils/principal');

const router = Router();

router.use(pluginApiLimiter);
router.use((req, res, next) => {
  if (actorId(req) === null) return res.status(403).json({ ok: false, error: 'session_required' });
  next();
});

const STATUS = { not_found: 404, staging_expired: 410, blocked: 409, confirm_mismatch: 400, accept_required: 400, invalid_mode: 400 };

function lang(req) { return req.language === 'en' ? 'en' : 'de'; }

function tr(req, key, fallback) {
  const s = req.t ? req.t(key) : key;
  return s && s !== key ? s : fallback;
}

function fail(req, res, err) {
  const code = (err && err.code) || 'internal';
  if (!err || !err.code) logger.error({ err: err && err.message }, 'plugin API failed');
  const status = STATUS[code] || (/^package_/.test(code) ? 400 : (code === 'internal' || code === 'install_failed' ? 500 : 400));
  const body = { ok: false, code, error: tr(req, 'plugins.err.' + code, tr(req, 'plugins.err.generic', 'Plugin action failed')) };
  if (err && err.checks) body.checks = err.checks;
  return res.status(status).json(body);
}

function pluginParam(req, res) {
  const id = String(req.params.id || '');
  if (!ID_RE.test(id) || id.length > 64) { res.status(404).json({ ok: false, code: 'not_found', error: tr(req, 'plugins.err.not_found', 'Plugin not found') }); return null; }
  const p = plugins.get(id);
  if (!p) { res.status(404).json({ ok: false, code: 'not_found', error: tr(req, 'plugins.err.not_found', 'Plugin not found') }); return null; }
  return p;
}

function currentUser(req) {
  const u = require('../../services/users').getById(actorId(req));
  return u ? { id: u.id, name: u.display_name || u.username, role: u.role } : null;
}

const media = require('../../services/plugins/media');
const personContext = require('../../services/plugins/personContext');
const requestRefs = require('../../services/plugins/requestRefs');

function policy() {
  return { allowUnsigned: plugins.allowUnsigned(), backupMedia: media.backupEnabled(), autoUpdate: plugins.autoUpdateMode(), catalogCheck: plugins.catalogCheck() };
}

router.get('/', (req, res) => {
  try {
    res.json({ ok: true, ...policy(), serverVersion: plugins.serverVersion(), plugins: plugins.list(lang(req)) });
  } catch (e) { fail(req, res, e); }
});

router.get('/history', (req, res) => {
  res.json({ ok: true, history: plugins.history() });
});

// What the plugins add to the apps right now (the plugin area's "Was … hinzufügt"):
// the quick actions each plugin lists for this administrator, those with a widget.
router.get('/contributions', async (req, res) => {
  const u = currentUser(req);
  if (!u) return res.status(403).json({ ok: false, code: 'login_required' });
  try {
    const all = await require('../../services/plugins/quickActions').list({ ...u, portal: true, loggedIn: true, app: true }, lang(req));
    const counts = {};
    for (const a of all) {
      const c = counts[a.plugin] || (counts[a.plugin] = { actions: 0, widgets: 0 });
      c.actions += 1;
      if (a.widget) c.widgets += 1;
    }
    res.json({ ok: true, counts });
  } catch (e) { fail(req, res, e); }
});

router.post('/license-key', async (req, res) => {
  const key = req.body && req.body.key;
  if (typeof key !== 'string') return res.status(400).json({ ok: false, code: 'invalid_key', error: tr(req, 'plugins.err.invalid_key', 'Invalid licence key') });
  try {
    const r = await plugins.assignLicenseKey(key, { ip: req.ip });
    res.json({ ok: true, ...r, plugins: plugins.list(lang(req)) });
  } catch (e) { fail(req, res, e); }
});

router.put('/policy', async (req, res) => {
  const b = req.body || {};
  const on = b.allowUnsigned;
  const bm = b.backupMedia;
  const au = b.autoUpdate;
  const cc = b.catalogCheck;
  if ((on !== undefined && typeof on !== 'boolean') || (bm !== undefined && typeof bm !== 'boolean')
    || (au !== undefined && !['off', 'patch', 'all'].includes(au)) || (cc !== undefined && typeof cc !== 'boolean')
    || (on === undefined && bm === undefined && au === undefined && cc === undefined)) {
    return res.status(400).json({ ok: false, code: 'invalid', error: tr(req, 'plugins.err.invalid', 'Invalid request') });
  }
  try {
    if (au !== undefined) plugins.setAutoUpdate(au, { ip: req.ip });
    if (cc !== undefined) plugins.setCatalogCheck(cc, { ip: req.ip });
    if (on !== undefined) await plugins.setAllowUnsigned(on, { confirm: b.confirm, ip: req.ip });
    // "Plugin-Medien im Backup" (docs/plugins.md "Backup"): off by default
    if (bm !== undefined && bm !== media.backupEnabled()) {
      media.setBackupEnabled(bm);
      require('../../services/activity').log('plugin_media_backup', bm ? 'Plugin media are included in backups' : 'Plugin media are no longer included in backups', {
        source: 'admin', ipAddress: req.ip, severity: 'info', details: { backupMedia: bm },
      });
    }
    res.json({ ok: true, ...policy(), plugins: plugins.list(lang(req)) });
  } catch (e) { fail(req, res, e); }
});

const rawPackage = express.raw({ type: 'application/octet-stream', limit: LIMITS.packageBytes });

router.post('/inspect', uploadLimiter, (req, res, next) => {
  rawPackage(req, res, (err) => {
    if (err) {
      const code = err.type === 'entity.too.large' ? 'package_too_large' : 'package_corrupt';
      return res.status(err.type === 'entity.too.large' ? 413 : 400).json({ ok: false, code, error: tr(req, 'plugins.err.' + code, 'Invalid package') });
    }
    next();
  });
}, (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.byteLength) return res.status(400).json({ ok: false, code: 'package_not_a_package', error: tr(req, 'plugins.err.package_not_a_package', 'Not a plugin package') });
  try {
    res.json({ ok: true, ...plugins.inspect(req.body, lang(req)) });
  } catch (e) { fail(req, res, e); }
});

router.post('/install', async (req, res) => {
  const b = req.body || {};
  if (typeof b.token !== 'string' || !/^[0-9a-f]{32}$/.test(b.token)) return res.status(400).json({ ok: false, code: 'staging_expired', error: tr(req, 'plugins.err.staging_expired', 'Upload expired') });
  if (b.licenseKey != null && typeof b.licenseKey !== 'string') return res.status(400).json({ ok: false, code: 'invalid_key', error: tr(req, 'plugins.err.invalid_key', 'Invalid licence key') });
  try {
    const u = currentUser(req);
    const r = await plugins.install(b.token, { accept: b.accept === true, licenseKey: b.licenseKey ? b.licenseKey.trim() : null, ip: req.ip, user: u ? u.name : null });
    res.json({ ok: true, plugin: plugins.view(r.plugin, lang(req)), licenseError: r.licenseError });
  } catch (e) { fail(req, res, e); }
});

router.get('/:id', (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  res.json({ ok: true, plugin: { ...plugins.view(p, lang(req)), storageBytes: plugins.storageBytes(p.id), storageDbMaxBytes: require('../../services/plugins/storage').maxBytesOf(p.id) } });
});

router.get('/:id/logs', (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  res.json({ ok: true, logs: require('../../services/plugins/registry').logs(p.id, 200) });
});

// the tab "Handbuch": rendered on the server (services/plugins/markdown.js), in the language asked for, else German
router.get('/:id/handbook', (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  const want = req.query.lang === 'en' || req.query.lang === 'de' ? req.query.lang : lang(req);
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, ...require('../../services/plugins/handbook').get(p, want) });
  } catch (e) {
    if (e && (e.code === 'no_handbook' || e.code === 'handbook_missing')) {
      return res.status(404).json({ ok: false, code: e.code, error: tr(req, 'plugins.err.' + e.code, 'No handbook') });
    }
    fail(req, res, e);
  }
});

router.get('/:id/notices', (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  try { res.json({ ok: true, notices: require('../../services/plugins/setupNotices').all(p, lang(req)) }); } catch (e) { fail(req, res, e); }
});

router.post('/:id/notices/:notice/ack', (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  const notices = require('../../services/plugins/setupNotices');
  const id = String(req.params.notice || '');
  try {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new notices.NoticeError('notice_not_found');
    notices.ack(p, id, { user: currentUser(req), ip: req.ip });
    res.json({ ok: true, notices: notices.all(p, lang(req)), plugin: plugins.view(plugins.get(p.id), lang(req)) });
  } catch (e) {
    if (e && e.code === 'notice_not_found') return res.status(404).json({ ok: false, code: e.code, error: tr(req, 'plugins.err.notice_not_found', 'Notice not found') });
    fail(req, res, e);
  }
});

router.get('/:id/settings', async (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  try {
    const l = lang(req);
    const defs = pluginSettings.defsOf(p).map((d) => ({
      key: d.key, type: d.type, label: loc(d.label, l), help: d.help ? loc(d.help, l) : '', min: d.min ?? null, max: d.max ?? null, group: d.group || null,
      options: d.options ? d.options.map((o) => ({ value: o.value, label: loc(o.label, l) })) : null,
    }));
    const groups = ((p.manifest.ui && p.manifest.ui.settingsGroups) || []).map((g) => ({ id: g.id, label: loc(g.label, l), help: g.help ? loc(g.help, l) : '' }));
    res.json({ ok: true, defs, groups, values: defs.length ? await pluginSettings.forUi(p) : {}, status: await plugins.settingsStatus(p.id, l) });
  } catch (e) { fail(req, res, e); }
});

router.put('/:id/settings', async (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  try {
    const r = await pluginSettings.save(p, req.body && req.body.values);
    if (!r.ok) return res.status(400).json({ ok: false, code: 'invalid', error: tr(req, 'plugins.err.invalid', 'Invalid request'), fields: r.fields });
    require('../../services/plugins/registry').addLog(p.id, 'info', 'settings changed by an administrator');
    // wait (up to 20 s) so the status lines show the outcome — e.g. the sign-in to an account
    await plugins.settingsChanged(p.id, { timeoutMs: 20000 }).catch(() => {});
    res.json({ ok: true, values: await pluginSettings.forUi(p), status: await plugins.settingsStatus(p.id, lang(req)) });
  } catch (e) { fail(req, res, e); }
});

for (const [action, on] of [['enable', true], ['disable', false]]) {
  router.post(`/:id/${action}`, async (req, res) => {
    const p = pluginParam(req, res);
    if (!p) return;
    try {
      const after = await plugins.setEnabled(p.id, on, { ip: req.ip });
      res.json({ ok: true, plugin: plugins.view(after, lang(req)) });
    } catch (e) { fail(req, res, e); }
  });
}

router.post('/:id/restart', async (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  try {
    const after = await plugins.restart(p.id, { ip: req.ip });
    res.json({ ok: true, plugin: plugins.view(after, lang(req)) });
  } catch (e) { fail(req, res, e); }
});

router.post('/:id/uninstall', async (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  try {
    const u = currentUser(req);
    await plugins.uninstall(p.id, { mode: req.body && req.body.mode, confirm: req.body && req.body.confirm, ip: req.ip, user: u ? u.name : null });
    res.json({ ok: true });
  } catch (e) { fail(req, res, e); }
});

router.put('/:id/license', async (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  const key = req.body && req.body.key;
  if (typeof key !== 'string') return res.status(400).json({ ok: false, code: 'invalid_key', error: tr(req, 'plugins.err.invalid_key', 'Invalid licence key') });
  try {
    const st = await plugins.setLicenseKey(p.id, key);
    res.json({ ok: true, license: st, plugin: plugins.view(plugins.get(p.id), lang(req)) });
  } catch (e) { fail(req, res, e); }
});

router.post('/:id/license/check', async (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  try {
    const st = await plugins.checkLicense(p.id);
    res.json({ ok: true, license: st, plugin: plugins.view(plugins.get(p.id), lang(req)) });
  } catch (e) { fail(req, res, e); }
});

// ─── Home-network targets (Zugriffsziele) ───────

const targets = require('../../services/plugins/targets');

router.get('/:id/targets', (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  const l = lang(req);
  const as = targets.assignments(p.id);
  const decl = targets.discoveryDecl(p);
  res.json({
    ok: true,
    declared: targets.declared(p).map((t) => ({ id: t.id, label: loc(t.label, l), protocols: t.protocols, multiple: t.multiple,
      assigned: (as[t.id] || []).map((a) => ({ ...a, display: targets.display(a, l), ...(targets.isMissing(a) ? { missing: true } : {}) })) })),
    discovery: decl ? { udp: decl.udp, granted: targets.discoveryGranted(p.id) } : null,
    choices: targets.choices(),
  });
});

/**
 * Replace the assignments of one declared target (targets.assign: the same checks for both ways) and
 * record it like every change of an administrator: the plugin's log and the activity log.
 * `viaPage`: asked by the plugin's own admin page (window.GC.targets, permissions.network.assignTargets).
 */
function setTarget(req, res, p, list, viaPage) {
  try {
    const out = targets.assign(p, String(req.params.target), list);
    const reg = require('../../services/plugins/registry');
    const how = viaPage ? 'set from the plugin’s page by an administrator' : 'set by an administrator';
    reg.addLog(p.id, 'info', `access target "${req.params.target}" ${how}: ${out.map((a) => targets.display(a)).join(', ') || '—'}`);
    require('../../services/activity').log('plugin_target_changed', `Plugin "${p.name}": access target "${req.params.target}" ${out.length ? 'assigned' : 'removed'}${viaPage ? ' (on the plugin’s page)' : ''}`, {
      source: 'admin', ipAddress: req.ip, severity: 'info',
      details: { plugin: p.id, target: req.params.target, assigned: out, ...(viaPage ? { via: 'plugin_page' } : {}) },
    });
    res.json({ ok: true, assigned: out.map((a) => ({ ...a, display: targets.display(a, lang(req)) })) });
  } catch (e) {
    if (e instanceof targets.TargetError) return res.status(400).json({ ok: false, code: e.code, error: tr(req, 'plugins.err.target_' + e.code, tr(req, 'plugins.err.invalid', 'Invalid request')) });
    fail(req, res, e);
  }
}

router.put('/:id/targets/:target', (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  setTarget(req, res, p, req.body && req.body.assigned, false);
});

// ─── Zugriffsziele from the plugin's own admin page (since 1.324.0) ─
// permissions.network.assignTargets: window.GC.targets in the plugin's admin frames
// (public/js/plugin-bridge.js calls these with the administrator's session and CSRF token, like
// every other call of the frame). The same choices as the Zugriffsziele card, the same checks
// (targets.assign) and the same records; the page may add routes and VPN peers only — an
// address ('host') stays the administrator's own entry, the page can keep or remove it.

function pageTargetsAllowed(req, res, p) {
  const n = p.manifest && p.manifest.permissions && p.manifest.permissions.network;
  if (n && n.assignTargets === true) return true;
  res.status(403).json({ ok: false, code: 'not_allowed', error: tr(req, 'plugins.err.target_not_allowed', 'The plugin may not assign access targets') });
  return false;
}

router.get('/:id/page-targets', (req, res) => {
  const p = pluginParam(req, res);
  if (!p || !pageTargetsAllowed(req, res, p)) return;
  const l = lang(req);
  const as = targets.assignments(p.id);
  const ch = targets.choices();
  res.json({
    ok: true,
    targets: targets.declared(p).map((t) => ({ id: t.id, label: loc(t.label, l), protocols: t.protocols, multiple: t.multiple,
      assigned: (as[t.id] || []).map((a, index) => ({ index, ...a, display: targets.display(a, l), ...(targets.isMissing(a) ? { missing: true } : {}) })) })),
    routes: ch.routes,
    peers: ch.peers,
  });
});

router.put('/:id/page-targets/:target', (req, res) => {
  const p = pluginParam(req, res);
  if (!p || !pageTargetsAllowed(req, res, p)) return;
  const list = req.body && req.body.assigned;
  if (!Array.isArray(list)) return res.status(400).json({ ok: false, code: 'invalid_target', error: tr(req, 'plugins.err.target_invalid_target', 'Invalid request') });
  // an address ('host') only as it is assigned now: the page keeps or removes it, never adds or changes one
  const current = (targets.assignments(p.id)[String(req.params.target)] || []).filter((a) => a.kind === 'host').map((a) => JSON.stringify(a));
  for (const a of list) {
    const kind = a && typeof a === 'object' ? a.kind : null;
    // 'none': an empty place (a deleted route) the page keeps so the later entries keep their index
    if (kind === 'route' || kind === 'peer' || kind === 'none') continue;
    let same = false;
    if (kind === 'host') { try { same = current.includes(JSON.stringify(targets.normalise(a))); } catch { same = false; } }
    if (!same) return res.status(400).json({ ok: false, code: 'invalid_target', error: tr(req, 'plugins.err.target_invalid_target', 'Invalid request') });
  }
  setTarget(req, res, p, list, true);
});

router.put('/:id/discovery', (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  const on = req.body && req.body.granted;
  if (typeof on !== 'boolean' || !targets.discoveryDecl(p)) return res.status(400).json({ ok: false, code: 'invalid', error: tr(req, 'plugins.err.invalid', 'Invalid request') });
  targets.setDiscovery(p.id, on);
  require('../../services/activity').log('plugin_target_changed', `Plugin "${p.name}": local discovery ${on ? 'granted' : 'revoked'}`, {
    source: 'admin', ipAddress: req.ip, severity: on ? 'warning' : 'info', details: { plugin: p.id, discovery: on },
  });
  res.json({ ok: true, granted: on });
});

// ─── Public links (permissions.publicLinks, services/plugins/publicLinks.js, since 1.193.0) ─
// The administrator's switch per plugin (default off), shown on the plugin's
// Berechtigungen tab: { allowed, publicUrl (the base links are built on, or
// null), active (links that work now) }.

const publicLinks = require('../../services/plugins/publicLinks');

function publicLinksView(p) {
  return { allowed: publicLinks.allowed(p.id), unlimited: publicLinks.unlimitedAllowed(p.id), publicUrl: publicLinks.publicBase(), active: publicLinks.activeCount(p.id) };
}

router.get('/:id/public-links', (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  if (!publicLinks.declared(p)) return res.status(404).json({ ok: false, code: 'not_declared', error: tr(req, 'plugins.err.not_found', 'Plugin not found') });
  res.json({ ok: true, publicLinks: publicLinksView(p) });
});

router.put('/:id/public-links', (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  // since 1.205.0 also { unlimited }: links without an end (switched off, such links end)
  if (!publicLinks.declared(p) || (typeof b.allowed !== 'boolean' && typeof b.unlimited !== 'boolean')
    || (b.allowed !== undefined && typeof b.allowed !== 'boolean') || (b.unlimited !== undefined && typeof b.unlimited !== 'boolean')) {
    return res.status(400).json({ ok: false, code: 'invalid', error: tr(req, 'plugins.err.invalid', 'Invalid request') });
  }
  if (typeof b.unlimited === 'boolean') {
    publicLinks.setUnlimitedAllowed(p.id, b.unlimited);
    require('../../services/plugins/registry').addLog(p.id, 'info', `public links without an end ${b.unlimited ? 'allowed' : 'switched off'} by an administrator`);
    require('../../services/activity').log('plugin_public_links', `Plugin "${p.name}": public links without an end ${b.unlimited ? 'allowed' : 'switched off'}`, {
      source: 'admin', ipAddress: req.ip, severity: b.unlimited ? 'warning' : 'info', details: { plugin: p.id, unlimited: b.unlimited },
    });
    if (typeof b.allowed !== 'boolean') return res.json({ ok: true, publicLinks: publicLinksView(p) });
  }
  const on = b.allowed;
  publicLinks.setAllowed(p.id, on);
  require('../../services/plugins/registry').addLog(p.id, 'info', `public links ${on ? 'allowed' : 'switched off'} by an administrator`);
  require('../../services/activity').log('plugin_public_links', `Plugin "${p.name}": public links ${on ? 'allowed' : 'switched off'}`, {
    source: 'admin', ipAddress: req.ip, severity: on ? 'warning' : 'info', details: { plugin: p.id, allowed: on },
  });
  res.json({ ok: true, publicLinks: publicLinksView(p) });
});

// ─── Built-in data import (first-party plugins of former built-in features) ─

const legacy = require('../../services/plugins/legacy');

router.get('/:id/legacy', (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  try {
    res.json({ ok: true, legacy: legacy.status(p) });
  } catch (e) { fail(req, res, e); }
});

router.post('/:id/legacy/import', async (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  if (!req.body || req.body.confirm !== true) return res.status(400).json({ ok: false, code: 'invalid', error: tr(req, 'plugins.err.invalid', 'Invalid request') });
  try {
    const out = await legacy.runImport(p.id, { ip: req.ip });
    res.json({ ok: true, counts: out.counts, targetsAdded: out.targetsAdded, legacy: legacy.status(plugins.get(p.id)) });
  } catch (e) {
    if (e instanceof legacy.LegacyError) {
      const status = e.code === 'not_found' ? 404 : (e.code === 'legacy_failed' ? 502 : 409);
      return res.status(status).json({ ok: false, code: e.code, error: tr(req, 'plugins.err.' + e.code, tr(req, 'plugins.err.generic', 'Plugin action failed')) });
    }
    fail(req, res, e);
  }
});

// "Alte Daten nicht mehr anbieten": the banner of the built-in data goes for good; the data stay untouched
router.post('/:id/legacy/dismiss', (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  if (!req.body || req.body.confirm !== true) return res.status(400).json({ ok: false, code: 'invalid', error: tr(req, 'plugins.err.invalid', 'Invalid request') });
  try {
    if (!legacy.defOf(p.id)) return res.status(404).json({ ok: false, code: 'not_found', error: tr(req, 'plugins.err.not_found', 'Not found') });
    legacy.dismiss(p.id);
    require('../../services/activity').log('plugin_legacy_dismissed', `Plugin "${p.name}": built-in data no longer offered`, {
      source: 'admin', ipAddress: req.ip, severity: 'info', details: { plugin: p.id },
    });
    res.json({ ok: true, legacy: legacy.status(plugins.get(p.id)) });
  } catch (e) { fail(req, res, e); }
});

// ─── Media (plugin.json `media`, services/plugins/media.js) ─────

function mediaView(p) {
  const decl = media.declOf(p);
  return { maxBytes: decl.maxBytes, types: decl.types, quotaDefault: decl.quotaDefault, quota: media.quotaOf(p), usage: media.usage(p.id), areas: decl.areas === true };
}

router.get('/:id/media/settings', (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  if (!media.declOf(p)) return res.status(404).json({ ok: false, code: 'no_media', error: tr(req, 'plugins.err.not_found', 'Plugin not found') });
  res.json({ ok: true, media: mediaView(p) });
});

router.put('/:id/media/settings', (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  if (!media.declOf(p)) return res.status(404).json({ ok: false, code: 'no_media', error: tr(req, 'plugins.err.not_found', 'Plugin not found') });
  const q = req.body ? req.body.quotaBytes : undefined;
  try {
    media.setQuota(p, q === undefined ? NaN : q);
  } catch {
    return res.status(400).json({ ok: false, code: 'invalid', error: tr(req, 'plugins.err.invalid', 'Invalid request') });
  }
  const view = mediaView(p);
  require('../../services/plugins/registry').addLog(p.id, 'info', `media quota set by an administrator: ${q === null ? 'default' : view.quota + ' bytes'}`);
  require('../../services/activity').log('plugin_media_quota', `Plugin "${p.name}": media quota ${q === null ? 'reset to the default' : 'changed'}`, {
    source: 'admin', ipAddress: req.ip, severity: 'info', details: { plugin: p.id, quota: view.quota },
  });
  res.json({ ok: true, media: view });
});

// ─── Media areas (plugin.json media.areas, services/plugins/mediaAreas.js) ─────

/** The word for an error about an area; what the target says in one. */
const areaWord = (code) => `plugins.areas.err_${AREA_STATUS[code] === 502 && code !== 'denied' ? 'target' : code || 'invalid'}`;
const AREA_STATUS = { not_found: 404, invalid: 400, no_areas: 404, retired: 409, found: 409, busy: 409, ...Object.fromEntries(['unreachable', 'auth', 'denied', 'tls', 'full', 'failed', 'exists', 'protocol', 'blocked_address'].map((c) => [c, 502])) };

router.get('/:id/media/areas', async (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  const areas = require('../../services/plugins/mediaAreas');
  if (!areas.declared(p)) return res.status(404).json({ ok: false, code: 'no_areas', error: tr(req, 'plugins.err.not_found', 'Plugin not found') });
  const targetsList = require('../../services/storageTargets').list()
    .map((t) => ({ id: t.id, kind: t.kind, label: t.label, display: t.display, check: t.check, encrypted: t.encrypted, files: t.kind !== 's3', retired: t.retired }));
  try {
    res.json({ ok: true, areas: await areas.list(p.id, { admin: true }), targets: targetsList, cache: areas.cacheStats() });
  } catch (e) {
    logger.error({ err: e.message, plugin: p.id }, 'media areas list failed');
    res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.put('/:id/media/areas/:area', async (req, res) => {
  const p = pluginParam(req, res);
  if (!p) return;
  const areas = require('../../services/plugins/mediaAreas');
  if (!areas.declared(p)) return res.status(404).json({ ok: false, code: 'no_areas', error: tr(req, 'plugins.err.not_found', 'Plugin not found') });
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const area = String(req.params.area || '');
  let view;
  try {
    const before = areas.info(p.id, area, { admin: true });
    if (!before) throw new areas.AreaError('not_found', 'no such area', 404);
    if (Object.prototype.hasOwnProperty.call(b, 'quotaBytes')) view = areas.setAdminQuota(p.id, area, b.quotaBytes);
    if (Object.prototype.hasOwnProperty.call(b, 'targetId') || Object.prototype.hasOwnProperty.call(b, 'form')) {
      const tid = Object.prototype.hasOwnProperty.call(b, 'targetId') ? (b.targetId == null ? null : Number(b.targetId))
        : (before.moving ? before.moving.to.id : before.target.id);
      // files there that GateControl does not know: 409 found, asked again with what was decided (services/plugins/mediaFound.js)
      view = await require('../../services/plugins/mediaFound').setTargetAsked(p.id, area, tid, { form: b.form == null ? undefined : String(b.form), found: foundArg(b.found) });
      if (before.target.id !== tid || before.form !== view.form || before.moving) {
        require('../../services/activity').log('plugin_media_area_target', `Plugin "${p.name}": area "${before.label}" → ${view.moving ? 'moving' : 'kept'} on ${tid == null ? 'this server' : 'storage target #' + tid} (${view.form})`, {
          source: 'admin', ipAddress: req.ip, severity: 'info', details: { plugin: p.id, area, targetId: tid, form: view.form },
        });
      }
    }
  } catch (e) {
    const code = e && e.code;
    return res.status(AREA_STATUS[code] || 400).json({ ok: false, code: code || 'invalid', error: tr(req, areaWord(code), tr(req, 'plugins.err.invalid', 'Invalid request')), ...(code === 'found' ? { found: e.found } : {}) });
  }
  res.json({ ok: true, area: view || areas.info(p.id, area, { admin: true }) });
});

/** The plugin with media.areas and its area of an admin request (else answered). */
function areaParam(req, res) {
  const p = pluginParam(req, res);
  if (!p) return null;
  const areas = require('../../services/plugins/mediaAreas');
  if (!areas.declared(p)) { res.status(404).json({ ok: false, code: 'no_areas', error: tr(req, 'plugins.err.not_found', 'Plugin not found') }); return null; }
  const area = String(req.params.area || '');
  if (!areas.rowOf(p.id, area)) { res.status(404).json({ ok: false, code: 'not_found', error: tr(req, 'plugins.areas.err_not_found', 'No such area') }); return null; }
  return { p, area, areas };
}

/** What was decided about the files that are there: { what: 'take' | 'aside', token } (the token of what was shown) or null. */
const foundArg = (f) => (f && typeof f === 'object' ? { what: String(f.what), token: String(f.token) } : null);

/** An area waits because of files on its target nobody knows here (GET …/areas: `found`). The worker looks again and does it; the answer waits a little. */
router.post('/:id/media/areas/:area/found', async (req, res) => {
  const x = areaParam(req, res);
  if (!x) return;
  const f = foundArg(req.body) || {};
  try { require('../../services/plugins/mediaFound').decide(x.p.id, x.area, f); } catch (e) {
    return res.status(AREA_STATUS[e.code] || 400).json({ ok: false, code: e.code || 'invalid', error: tr(req, areaWord(e.code), e.message), ...(e.found ? { found: e.found } : {}) });
  }
  require('../../services/activity').log('plugin_media_area_found_decided', `Plugin "${x.p.name}": files found for area "${x.area}" ${f.what === 'take' ? 'are taken in' : 'are put aside'}`, {
    source: 'admin', ipAddress: req.ip, severity: 'info', details: { plugin: x.p.id, area: x.area, what: f.what },
  });
  const work = require('../../services/plugins/mediaFound').work(x.p.id, x.area).catch((e) => logger.warn({ err: e.message, plugin: x.p.id }, 'media area: files found could not be dealt with'));
  await Promise.race([work, new Promise((ok) => { setTimeout(ok, 15000).unref(); })]);
  res.json({ ok: true, area: x.areas.info(x.p.id, x.area, { admin: true }) });
});

router.post('/:id/media/areas/:area/scan', async (req, res) => {
  const x = areaParam(req, res);
  if (!x) return;
  const stats = await x.areas.scanArea(x.p.id, x.area);
  res.json({ ok: true, stats, area: x.areas.info(x.p.id, x.area, { admin: true }) });
});

/** Is everything there that should be? send: bring back what is missing also when nothing at all is found there. */
router.post('/:id/media/areas/:area/check', async (req, res) => {
  const x = areaParam(req, res);
  if (!x) return;
  if (req.body && req.body.known === true) {
    const ok = require('../../services/plugins/mediaCheck').known(x.p.id, x.area);
    if (ok) {
      require('../../services/activity').log('plugin_media_area_missing_known', `Plugin "${x.p.name}": ${ok} missing files of area "${x.areas.rowOf(x.p.id, x.area).label}" are known`, {
        source: 'admin', ipAddress: req.ip, severity: 'info', details: { plugin: x.p.id, area: x.area, count: ok, userId: require('../../utils/principal').personId(req) },
      });
    }
    return res.status(ok ? 200 : 409).json(ok ? { ok: true, area: x.areas.info(x.p.id, x.area, { admin: true }) } : { ok: false, code: 'not_now', error: tr(req, 'plugins.areas.err_not_now', 'Not now') });
  }
  const result = await require('../../services/plugins/mediaCheck').check(x.p.id, x.area, { send: !!req.body && req.body.send === true });
  if (!result) return res.status(409).json({ ok: false, code: 'not_now', error: tr(req, 'plugins.areas.err_not_now', 'The storage target cannot be checked now') });
  res.json({ ok: true, result, area: x.areas.info(x.p.id, x.area, { admin: true }) });
});

/** Names only of the administrator's own files, else how many (services/plugins/mediaCheck.js lost). */
router.get('/:id/media/areas/:area/missing', (req, res) => {
  const x = areaParam(req, res);
  if (!x) return;
  res.json({ ok: true, ...require('../../services/plugins/mediaCheck').lost(x.p.id, x.area, require('../../utils/principal').personId(req)) });
});

router.post('/:id/media/areas/:area/confirm-removals', async (req, res) => {
  const x = areaParam(req, res);
  if (!x) return;
  try { x.areas.confirmRemovals(x.p.id, x.area); } catch (e) {
    return res.status(AREA_STATUS[e.code] || 400).json({ ok: false, code: e.code || 'invalid', error: tr(req, areaWord(e.code), e.message) });
  }
  require('../../services/activity').log('plugin_media_area_removals', `Plugin "${x.p.name}": removals in area "${x.area}" confirmed`, {
    source: 'admin', ipAddress: req.ip, severity: 'warning', details: { plugin: x.p.id, area: x.area },
  });
  const stats = await x.areas.scanArea(x.p.id, x.area);
  res.json({ ok: true, stats, area: x.areas.info(x.p.id, x.area, { admin: true }) });
});

/** The plugin of an admin frame request: installed, may run, running. */
function runningPlugin(req, res) {
  const p = pluginParam(req, res);
  if (!p) return null;
  if (!plugins.evaluate(p).run || require('../../services/plugins/runtime').info(p.id).state !== 'running') {
    res.status(503).json({ ok: false, code: 'not_running', error: tr(req, 'plugins.err.not_running', 'Plugin unavailable') });
    return null;
  }
  return p;
}

router.put('/:id/media', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const p = runningPlugin(req, res);
  if (!p) return undefined;
  if (!media.declOf(p)) return res.status(404).json({ ok: false, code: 'not_found', error: tr(req, 'plugins.err.not_found', 'Plugin not found') });
  const user = currentUser(req);
  if (!user) return res.status(403).json({ ok: false, code: 'login_required' });
  try {
    return res.json({ ok: true, ...(await media.upload(p, user.id, req)) });
  } catch (e) { return media.failure(res, e); }
});

// ─── Realtime events (permissions.events, services/plugins/events.js) ────
router.get('/:id/events', (req, res) => {
  const p = runningPlugin(req, res);
  if (!p) return undefined;
  if (!p.manifest.permissions || !p.manifest.permissions.events) return res.status(404).json({ ok: false, code: 'not_found' });
  return require('../../services/plugins/events').openStream(req, res, p.id, req.session.userId);
});

// ─── Forwarded to the plugin ────────────────────

const FORWARD_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

/** Query string as a small plain object of strings. */
const QUERY_KEY_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function plainQuery(q) {
  const out = new Map();
  let n = 0;
  for (const [k, v] of Object.entries(q || {})) {
    if (typeof k !== 'string' || !QUERY_KEY_RE.test(k) || FORBIDDEN_KEYS.has(k)) continue;
    if (typeof v !== 'string' || v.length > 2000) continue;
    out.set(k, v);
    if (++n >= 50) break;
  }
  return Object.fromEntries(out);
}

/**
 * The rest of the path after `/:id/api/` (route `{*rest}`): Express 5 hands a
 * wildcard over as its decoded segments, the plugin gets them joined again.
 */
function restOf(req) {
  const r = req.params && req.params.rest;
  return Array.isArray(r) ? r.join('/') : String(r || '');
}

function forwardPath(raw) {
  const p = '/' + String(raw || '').replace(/^\/+/, '');
  if (p.length > 1000 || !/^[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/.test(p) || p.split('/').some((s) => s === '..')) return null;
  return p;
}

/** The app token or the browser login behind a request (personContext.origins). */
function originOf(req) {
  if (req.tokenAuth === true) return req.tokenId == null ? null : 'app:' + req.tokenId;
  if (personId(req) === null) return null; // Claude Code: neither an app nor a browser
  return req.sessionID ? require('../../services/userSessions').originOf(req.sessionID) : null;
}

/**
 * Express handler factory: forward to a plugin's own API. `userOf(req)`
 * returns the acting user ({ id, name, role, portal }) or null (→ 403).
 * `opts.langOf(req)` picks the language handed to the plugin (default: the
 * request's UI language). `opts.unavailable` (the apps' route): the core's
 * 404 for a missing plugin carries `reason: 'plugin_unavailable'`, and that
 * reason is dropped from the plugin's own answers, so an app can tell "no
 * such plugin" from "not found inside the plugin" (docs/plugins.md "App").
 */
function forwarder(userOf, idOf = (req) => req.params.id, opts = {}) {
  const langOf = typeof opts.langOf === 'function' ? opts.langOf : lang;
  const unavailable = opts.unavailable === true;
  return async (req, res) => {
    const id = String(idOf(req) || '');
    const p = ID_RE.test(id) ? plugins.get(id) : null;
    if (!p) return res.status(404).json({ ok: false, code: 'not_found', ...(unavailable ? { reason: 'plugin_unavailable' } : {}), error: tr(req, 'plugins.err.not_found', 'Plugin not found') });
    if (!FORWARD_METHODS.has(req.method)) return res.status(405).json({ ok: false, code: 'method' });
    const path = forwardPath(restOf(req));
    if (!path) return res.status(400).json({ ok: false, code: 'invalid', error: tr(req, 'plugins.err.invalid', 'Invalid request') });
    const user = userOf(req);
    if (!user) return res.status(403).json({ ok: false, code: 'login_required', error: tr(req, 'plugins.err.login_required', 'Sign in first') });
    const body = req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body : null;
    try {
      // the person themselves is in this request (signed in, no kiosk device, no automation):
      // host APIs that only act for that person check it (plugins/personContext.js, gc.homeNetwork)
      const person = user.loggedIn !== false && !user.kiosk && !user.automation && Number.isSafeInteger(user.id);
      // gc.homeCache.lanHint (phase 3b): an opaque req.homeRef stands for where this request comes from
      // (address, token peer, the device's LAN addresses — plugins/requestRefs.js); only with permissions.homeCache
      // gc.vpnDns.home.* (single pages at home without the VPN): which token of which person asks, from where
      // gc.cameras.live (phase 3c, step 4) uses the same reference: live video only in the VPN / the server's LAN
      const homeCache = !!(p.manifest && p.manifest.permissions && (p.manifest.permissions.homeCache === true || p.manifest.permissions.cameras === true || p.manifest.permissions.vpnDnsPages === true));
      const send = (homeRef) => plugins.request(p.id, { method: req.method, path, query: plainQuery(req.query), body, user, lang: langOf(req), ...(homeRef ? { homeRef } : {}) });
      const call = () => (homeCache
        ? requestRefs.run(p.id, { ip: req.ip, peerId: req.tokenPeerId == null ? null : req.tokenPeerId, tokenId: req.tokenAuth && !req.tokenService && req.tokenId != null ? req.tokenId : null, local: require('../../services/homeCache').localOf(req), userId: Number.isSafeInteger(user.id) ? user.id : null }, send)
        : send(null));
      const out = person ? await personContext.run(p.id, user.id, req.method !== 'GET' && req.method !== 'HEAD', call, originOf(req)) : await call();
      res.set('Cache-Control', 'no-store');
      if (unavailable && out.json && typeof out.json === 'object' && !Array.isArray(out.json) && out.json.reason === 'plugin_unavailable') {
        const { reason: _reserved, ...rest } = out.json; // reserved for the core's own 404
        return res.status(out.status).json(rest);
      }
      return res.status(out.status).json(out.json);
    } catch (e) {
      const code = e && e.code === 'ERR_NOT_RUNNING' ? 'not_running' : (e && e.code === 'ERR_TIMEOUT' ? 'timeout' : 'plugin_error');
      return res.status(code === 'not_running' ? 503 : 502).json({ ok: false, code, error: tr(req, 'plugins.err.' + code, 'Plugin unavailable') });
    }
  };
}

router.all('/:id/api/{*rest}', forwarder((req) => currentUser(req)));

module.exports = router;
module.exports.forwarder = forwarder;
module.exports.originOf = originOf;
