'use strict';

const { Router } = require('express');
const dns = require('dns').promises;
const routes = require('../../services/routes');
const peers = require('../../services/peers');
const logger = require('../../utils/logger');
const stripFields = require('../../utils/stripFields');
const asyncHandler = require('../../utils/asyncHandler');
const { validateDomain, validatePort, validateDescription, validateIp, validateCssColor, validateCssBg } = require('../../utils/validate');
const { uploadLimiter } = require('../../middleware/rateLimit');
const { deletedInTime } = require('../../services/routesSync');
const { requireLimit, requireFeatureField, requireFeature } = require('../../middleware/license');
const { getDb } = require('../../db/connection');
const { checkDomainPolicy } = require('../../services/routeDomainPolicy');
const ownership = require('../../services/routeOwnership');
const { fixedUrl } = require('../../services/caddyValidators');
const { requireAdminSession, requirePerson } = require('../../middleware/auth');
const activity = require('../../services/activity');
const multer = require('multer');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const BRANDING_DIR = '/data/branding';
const ALLOWED_IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const ALLOWED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function verifyImageMagic(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(12);
    fs.readSync(fd, buf, 0, 12, 0);
    fs.closeSync(fd);
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'gif';
    if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'webp';
    return null;
  } catch {
    return null;
  }
}

const logoUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      if (!fs.existsSync(BRANDING_DIR)) fs.mkdirSync(BRANDING_DIR, { recursive: true });
      cb(null, BRANDING_DIR);
    },
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      const safeExt = ALLOWED_IMAGE_EXT.has(ext) ? ext : '.png';
      cb(null, `${crypto.randomUUID()}${safeExt}`);
    },
  }),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_IMAGE_MIME.has((file.mimetype || '').toLowerCase())) {
      return cb(new Error('Only PNG, JPEG, WEBP, GIF images are allowed'));
    }
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_IMAGE_EXT.has(ext)) {
      return cb(new Error('Only PNG, JPEG, WEBP, GIF images are allowed'));
    }
    cb(null, true);
  },
});

/**
 * Best-effort removal of a rejected or unused branding upload. The path is
 * rebuilt from the multer-generated file name and must stay inside
 * BRANDING_DIR, so a tampered req.file can never point the unlink elsewhere.
 */
function removeUpload(file) {
  if (!file || typeof file.filename !== 'string') return;
  const target = path.resolve(BRANDING_DIR, path.basename(file.filename));
  if (!target.startsWith(path.resolve(BRANDING_DIR) + path.sep)) return;
  try { fs.unlinkSync(target); } catch { /* already gone; the request is refused either way */ }
}

function validateBrandingUpload(req, res) {
  if (!req.file) {
    res.status(400).json({ ok: false, error: 'No file uploaded' });
    return false;
  }
  const magic = verifyImageMagic(req.file.path);
  if (!magic) {
    removeUpload(req.file);
    res.status(400).json({ ok: false, error: 'Invalid or unsupported image' });
    return false;
  }
  if (!/^\d+$/.test(String(req.params.id))) {
    removeUpload(req.file);
    res.status(400).json({ ok: false, error: 'Invalid route id' });
    return false;
  }
  return true;
}

const router = Router();

// Routes a CON10ER installation owns (routes.managed_by, docs/feature-con10er-
// integration.md E5): a change of a locked field → 409 locked_field.
function lockManaged(fieldsOf) {
  return (req, res, next) => {
    const route = getDb().prepare('SELECT * FROM routes WHERE id = ?').get(Number(req.params.id));
    if (route && ownership.isManaged(route)) {
      const field = fieldsOf(req, route);
      if (field) return ownership.lockedResponse(req, res, field);
    }
    next();
  };
}
const lockBody = lockManaged((req, route) => ownership.lockedChange(route, req.body || {}));
const lockAlways = (field) => lockManaged(() => field);

const httpRouteCountFn = () => getDb().prepare("SELECT COUNT(*) as count FROM routes WHERE route_type = 'http' OR route_type IS NULL").get().count;
const l4RouteCountFn = () => getDb().prepare("SELECT COUNT(*) as count FROM routes WHERE route_type = 'l4'").get().count;

/** A route as people know it, asked before it is deleted. */
const nameOf = (id) => { const r = getDb().prepare('SELECT domain, l4_listen_port FROM routes WHERE id = ?').get(id); return r ? r.domain || `Port ${r.l4_listen_port}` : `#${id}`; };
const stripRoute = (r) => require('../../services/unusedRedirects').shown(stripFields(r, ['basic_auth_password_hash', 'tls']));

// Persons (user_ids) and groups (group_ids) of a route — docs/groups.md
// "Zugriff per Gruppe". Absent = keep; groups must exist and not be archived
// unless the route already carries them. → { fields } or { error, code }.
function accessInput(req, currentGroupIds) {
  const groupAccess = require('../../services/groupAccess');
  const out = {};
  try {
    if (req.body.user_ids !== undefined) out.user_ids = groupAccess.validateUserIds(req.body.user_ids);
    if (req.body.group_ids !== undefined) out.group_ids = groupAccess.validateGroupIds(req.body.group_ids, { current: currentGroupIds || [] });
  } catch (err) {
    const key = { GROUP_NOT_FOUND: 'error.access.group_not_found', GROUP_ARCHIVED: 'error.access.group_archived' }[err.code] || 'error.access.invalid';
    return { code: err.code, error: req.t(key) };
  }
  return { fields: out };
}
// acl_people ("Geräte der Personen und Gruppen durchlassen", docs/groups.md
// "Zugriff per Gruppe"): a boolean (0/1 accepted); absent/null = default on
// create, keep on update.
function validAclPeople(v) {
  return v === undefined || v === null || typeof v === 'boolean' || v === 0 || v === 1;
}
// TLS guard verdict attached by routes.create/update → top-level `tls` in the answer.
const tlsOf = (r) => (r && r.tls ? { tls: r.tls } : {});

/** Map service-layer error messages to i18n keys */
const VALIDATION_ERROR_MAP = {
  'not found': 'error.routes.not_found',
  'already exists': 'error.routes.domain_exists',
  'peer not found': 'error.routes.peer_not_found',
  'peer is disabled': 'error.routes.peer_disabled',
  'required': 'error.routes.basic_auth_required',
  'Invalid': 'error.routes.create',
  'must be': 'error.routes.create',
  'characters': 'error.routes.create',
  'L4 protocol must be': 'error.routes.l4_invalid_protocol',
  'Invalid port or port range': 'error.routes.l4_invalid_port',
  'TLS mode must be': 'error.routes.l4_invalid_tls_mode',
  'TLS mode requires a domain': 'error.routes.l4_tls_requires_domain',
  'TLS requires TCP': 'error.routes.l4_tls_requires_tcp',
  'is reserved': 'error.routes.l4_port_blocked',
  'port conflicts': 'error.routes.l4_port_conflict',
  'Port range exceeds': 'error.routes.l4_port_range_too_large',
  'conflicting_target': 'error.routes.conflicting_target',
  'target_pool_not_found': 'error.routes.target_pool_not_found',
  'target_pool_empty': 'error.routes.target_pool_empty',
  'target_required': 'error.routes.target_required',
  'udp_via_gateway': 'error.routes.udp_via_gateway',
  'udp_via_pool': 'error.routes.udp_via_pool',
};

// Field error of the gateway target (services/routes.js assertGatewayTarget):
// the message starts with the code the map above translates.
function translatedFields(req, fields) {
  const out = {};
  for (const [field, msg] of Object.entries(fields)) {
    const hit = Object.entries(VALIDATION_ERROR_MAP).find(([pattern]) => /^[a-z_]+$/.test(pattern) && String(msg).startsWith(pattern));
    // {{version}}: the gateway version that forwards UDP (services/gatewayUdp.js)
    out[field] = hit ? req.t(hit[1], { version: require('../../services/gatewayUdp').MIN_GATEWAY_UDP }) : String(msg);
  }
  return out;
}

function resolveError(req, err, fallbackKey) {
  const msg = err.message || '';
  if (msg.includes('Caddy')) return { status: 502, error: req.t('error.routes.caddy_unreachable') };
  // Port conflict of a TCP/UDP listener (routes.update): 409 with the free-port
  // suggestion, same shape as the host endpoints (docs/feature-domain-zones.md).
  if (err.statusCode === 409 && err.conflict) {
    const c = err.conflict;
    const text = c.suggestedPort
      ? req.t('error.bundles.port_conflict', { port: c.port, suggested: c.suggestedPort })
      : req.t('error.bundles.port_conflict_no_free', { port: c.port });
    return { status: 409, error: text, code: err.code || 'BUNDLE_PORT_CONFLICT', conflict: c };
  }
  // Gateway target (TARGET_*): 400 with the field error, translated.
  if (err.statusCode && err.code && err.fields) {
    const fields = translatedFields(req, err.fields);
    return { status: err.statusCode, error: Object.values(fields)[0], code: err.code, fields };
  }
  // Coded service errors (HSTS_* from routesValidation): status + code pass through.
  if (err.statusCode && err.code) return { status: err.statusCode, error: err.code === 'route_busy' ? req.t('error.route_busy') : msg, code: err.code };
  for (const [pattern, key] of Object.entries(VALIDATION_ERROR_MAP)) {
    if (msg.toLowerCase().includes(pattern.toLowerCase())) {
      const status = pattern === 'not found' ? 404 : 400;
      return { status, error: req.t(key) };
    }
  }
  return { status: 500, error: req.t(fallbackKey) };
}

function inVerifiedZone(domain) {
  try {
    const z = require('../../services/domainZones').resolveZone(String(domain).trim().toLowerCase());
    if (!z) return false;
    const row = getDb().prepare('SELECT status FROM domains WHERE id = ?').get(z.domain_id);
    return !!row && row.status === 'verified';
  } catch { return false; }
}

const EXTERNAL_BLOCK_ACTIONS = ['inherit', 'not_found', 'custom', 'redirect', 'empty'];
const EXTERNAL_BLOCK_BODY_MAX = 16384; // 16 KB — see plan Global Constraints

/** What is wrong with the address of the redirect, in the language of the person */
const blockError = (req, msg) => (/redirect_url/.test(msg) ? { ok: false, error: req.t('error.settings.block_redirect_invalid'), code: 'EXTERNAL_BLOCK_URL_INVALID', fields: { external_block_redirect_url: req.t('error.settings.block_redirect_invalid') } } : { ok: false, error: msg });
// Returns an error string, or null when valid.
//   body     — req.body
//   domain   — the route's own host (for the redirect-loop check)
//   existing — the persisted route on UPDATE (null on CREATE). Lets a partial
//              update keep its stored body/url without re-sending it.
function validateExternalBlock(body, domain, existing) {
  const action = body.external_block_action;
  const given = body.external_block_redirect_url;
  if (given != null && String(given).trim() && !fixedUrl(given)) {
    // stored before only fixed addresses were taken, and not used: the dialog sends it along with something else
    const unused = action === undefined ? !!existing && existing.external_block_action !== 'redirect' : action !== 'redirect';
    if (!unused || !existing || String(given) !== existing.external_block_redirect_url) return 'external_block_redirect_url must be a fixed http(s) address';
    body.external_block_redirect_url = '';
  }
  if (action === undefined) return null; // not being set
  if (!EXTERNAL_BLOCK_ACTIONS.includes(action)) return 'invalid external_block_action';

  if (action === 'custom') {
    // effective body = sent value, else the already-persisted one (update)
    const html = body.external_block_body !== undefined ? body.external_block_body : (existing && existing.external_block_body);
    if (!html || !String(html).trim()) return 'external_block_body required for custom';
    if (Buffer.byteLength(String(html), 'utf8') > EXTERNAL_BLOCK_BODY_MAX) return 'external_block_body too large (max 16 KB)';
  }

  if (action === 'redirect') {
    const url = body.external_block_redirect_url !== undefined ? body.external_block_redirect_url : (existing && existing.external_block_redirect_url);
    if (!url || !String(url).trim()) return 'external_block_redirect_url required for redirect';
    let parsed;
    try { parsed = new URL(String(url).trim()); } catch { return 'external_block_redirect_url must be a valid URL'; }
    if (!/^https?:$/.test(parsed.protocol)) return 'external_block_redirect_url must be http(s)';
    if (!fixedUrl(url)) return 'external_block_redirect_url must be a fixed http(s) address';
    // URL.hostname is always lowercase; normalise the route host the same way.
    const host = String(domain || '').trim().toLowerCase();
    if (host && parsed.hostname === host) return 'redirect target must not be the route host (loop)';
  }
  return null;
}

// Permanently move (re-pin) gateway routes to another gateway. Used when a
// gateway's host is decommissioned and its services move to a new host. Unlike
// failover this is permanent: original_peer_id is cleared (no failback) and the
// new LAN target is written explicitly (the old host's LAN IP is dead).
// Registered before any '/:id' param route so the literal path isn't shadowed.
router.post('/relocate', async (req, res) => {
  // No license gate: re-pinning a route's gateway target is base functionality
  // (parity with the ungated PUT /:id target edit), not a premium pool feature.
  const db = getDb();
  const targetPeerId = parseInt(req.body && req.body.target_peer_id, 10);
  const items = Array.isArray(req.body && req.body.items) ? req.body.items : null;
  if (items && ownership.managedAmong(db, items.map((it) => it && it.id)).length) {
    return ownership.lockedResponse(req, res, 'target_peer_id');
  }
  if (!Number.isInteger(targetPeerId)) return res.status(400).json({ ok: false, code: 'target_peer_id_required', error: req.t('error.routes.relocate_target_required') });
  if (!items || items.length === 0) return res.status(400).json({ ok: false, code: 'items_required', error: req.t('error.routes.relocate_items_required') });

  const gw = db.prepare("SELECT id FROM peers WHERE id = ? AND peer_type = 'gateway' AND enabled = 1").get(targetPeerId);
  if (!gw) return res.status(400).json({ ok: false, code: 'target_gateway_not_found', error: req.t('error.routes.relocate_target_not_found') });

  for (const it of items) {
    if (!Number.isInteger(parseInt(it.id, 10))) return res.status(400).json({ ok: false, code: 'item_id_invalid', error: req.t('error.routes.relocate_item_invalid') });
    const host = (it.target_lan_host || '').trim();
    const isLoopbackName = host.toLowerCase() === 'localhost';
    const looksIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
    if (looksIp ? validateIp(host) : (!isLoopbackName && !/^[a-zA-Z0-9.-]{1,255}$/.test(host))) {
      return res.status(400).json({ ok: false, code: 'target_lan_host_invalid', error: req.t('error.routes.relocate_lan_host_invalid') });
    }
    if (validatePort(it.target_lan_port)) return res.status(400).json({ ok: false, code: 'target_lan_port_invalid', error: req.t('error.routes.relocate_lan_port_invalid') });
  }

  try {
    const moved = await routes.relocate(targetPeerId, items.map((it) => ({ id: parseInt(it.id, 10), host: it.target_lan_host.trim(), port: parseInt(it.target_lan_port, 10) })));
    res.json({ ok: true, moved });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to relocate routes');
    const { status, error, code } = resolveError(req, err, 'error.routes.update');
    res.status(status).json({ ok: false, error, ...(code ? { code } : {}) });
  }
});

/**
 * POST /api/routes/batch — Batch enable/disable/delete routes
 */
router.post('/batch', async (req, res) => {
  try {
    const { action, ids } = req.body;

    if (!action || !['enable', 'disable', 'delete'].includes(action)) {
      return res.status(400).json({ ok: false, error: req.t('error.batch.invalid_action') });
    }
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ ok: false, error: req.t('error.batch.no_ids') });
    }
    if (ownership.managedAmong(getDb(), ids).length) {
      return ownership.lockedResponse(req, res, action === 'delete' ? 'route' : 'enabled');
    }

    const names = action === 'delete' ? ids.map(nameOf) : [];
    const job = routes.batch(action, ids);
    // delete: the answer budget of DELETE /:id (below) — after it 202
    // { pending }, the sync completes in the background, a failure restores
    // the rows and says so on the routes event (`sync: 'failed'`, per route).
    if (action === 'delete' && !(await deletedInTime(job, names, 'Batch route delete'))) {
      return res.status(202).json({ ok: true, pending: true, affected: ids.length });
    }
    const affected = await job;
    res.json({ ok: true, affected });
  } catch (err) {
    if (err.code === 'route_busy') return res.status(409).json({ ok: false, code: err.code, error: req.t('error.route_busy') });
    logger.error({ error: err.message }, 'Failed to batch operate on routes');
    if (err.message.includes('not found')) {
      return res.status(404).json({ ok: false, error: req.t('error.batch.not_found') });
    }
    res.status(500).json({ ok: false, error: req.t('error.batch.failed') });
  }
});

/**
 * POST /api/v1/routes/bulk — { ids: int[≤200], set: { enabled?, external_enabled?,
 * waf_enabled?, waf_mode?, waf_paranoia?, hsts_enabled?, hsts_max_age?,
 * hsts_subdomains?, monitoring_enabled? } } (docs/feature-release-b.md §2).
 * All or nothing: one invalid route → 400 BULK_INVALID with failed[], nothing
 * changed. Licence gates like PUT /:id (waf, uptime_monitoring) plus the
 * route limits of PUT /:id/toggle when routes get enabled.
 * → { ok, updated: ids, changed: n }
 */
router.post('/bulk', async (req, res) => {
  const deny = (feature, extra = {}) => res.status(403).json({
    ok: false,
    error: req.t ? req.t('error.license.feature_not_available') : 'Feature not available in your plan',
    feature,
    upgrade_url: 'https://callmetechie.de/products/gatecontrol/pricing',
    ...extra,
  });
  try {
    const license = require('../../services/license');
    const { plans, set } = routes.planBulkUpdate(req.body);
    const lockedSet = ['enabled', 'external_enabled'].find((k) => set[k] !== undefined);
    if (lockedSet && plans.some((p) => ownership.isManaged(p.row))) return ownership.lockedResponse(req, res, lockedSet);
    if (set.waf_enabled && !license.hasFeature('waf')) return deny('waf');
    if (set.monitoring_enabled && !license.hasFeature('uptime_monitoring')) return deny('uptime_monitoring');
    if (set.enabled) {
      const db = getDb();
      for (const [key, isL4] of [['http_routes', false], ['l4_routes', true]]) {
        const limit = license.getFeatureLimit(key);
        if (limit === -1) continue;
        const adding = plans.filter((p) => !p.row.enabled && ((p.row.route_type === 'l4') === isL4)).length;
        if (adding === 0) continue;
        const count = db.prepare(isL4
          ? "SELECT COUNT(*) AS n FROM routes WHERE route_type = 'l4' AND enabled = 1"
          : "SELECT COUNT(*) AS n FROM routes WHERE (route_type = 'http' OR route_type IS NULL) AND enabled = 1").get().n;
        if (count + adding > limit) {
          return res.status(403).json({
            ok: false,
            error: req.t ? req.t('error.license.limit_reached') : 'Route limit reached',
            feature: key, current: count, limit,
            upgrade_url: 'https://callmetechie.de/products/gatecontrol/pricing',
          });
        }
      }
    }
    const out = await routes.bulkUpdate(req.body);
    res.json({ ok: true, ...out });
  } catch (err) {
    if (err.statusCode && err.code) {
      return res.status(err.statusCode).json({ ok: false, error: err.code === 'route_busy' ? req.t('error.route_busy') : err.message, code: err.code, ...(err.failed ? { failed: err.failed } : {}) });
    }
    logger.error({ error: err.message }, 'Routes bulk update failed');
    if (/caddy/i.test(err.message || '')) {
      return res.status(502).json({ ok: false, error: req.t('error.routes.caddy_unreachable'), code: 'CADDY_SYNC_FAILED' });
    }
    res.status(500).json({ ok: false, error: req.t('error.routes.update') });
  }
});

/**
 * GET /api/routes — List all routes with peer info
 */
router.get('/', async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 250, 1), 250);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const { type } = req.query;
    // Row shape (stripped hash + domainIsPublic/baseUnverified flags) is shared
    // with GET /api/v1/zones via routes.toApiRows.
    const withFlags = routes.toApiRows(routes.getAll({ limit, offset, type: type || null }));
    res.json({ ok: true, routes: withFlags, limit, offset });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to list routes');
    res.status(500).json({ ok: false, error: req.t('error.routes.list') });
  }
});

// SSRF guard: block private / loopback / reserved IPv4 ranges as direct route
// targets. Input is already IP_RE-validated dotted-quad IPv4.
function isPrivateOrReservedIpv4(ip) {
  const p = String(ip).split('.').map(Number);
  return (
    p[0] === 0 ||                                   // 0.0.0.0/8 "this host"
    p[0] === 10 ||                                  // 10/8 RFC1918
    p[0] === 127 ||                                 // 127/8 loopback
    (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || // 100.64/10 CGNAT (RFC6598)
    (p[0] === 169 && p[1] === 254) ||              // 169.254/16 link-local
    (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||  // 172.16/12 RFC1918
    (p[0] === 192 && p[1] === 168)                  // 192.168/16 RFC1918
  );
}

/**
 * POST /api/routes/check-dns — Check if domain resolves to server IP.
 * Uses the single source of truth for the server's public IP
 * (domainsService.getServerPublicIp: settings override + explicit resolver),
 * so the DNS check agrees with the domain-registry verification path.
 */
router.post('/check-dns', async (req, res) => {
  const { domain } = req.body || {};
  if (!domain || typeof domain !== 'string') {
    return res.status(400).json({ ok: false, error: 'domain required' });
  }
  const domainErr = validateDomain(domain);
  if (domainErr) return res.status(400).json({ ok: false, error: domainErr });
  try {
    const dnsTimeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('DNS timeout')), 2000)
    );
    const [server, addresses] = await Promise.all([
      require('../../services/domains').getServerPublicIp(),
      Promise.race([dns.resolve4(domain), dnsTimeout]),
    ]);
    const serverIp = server.ip;
    const resolves = serverIp ? addresses.includes(serverIp) : false;
    return res.json({ ok: true, resolves, expected: serverIp });
  } catch (err) {
    logger.debug({ error: err.message, domain }, 'DNS check failed');
    return res.json({ ok: true, resolves: false, expected: null, actual: [] });
  }
});

/**
 * GET /api/routes/peers — List peers for route target dropdown
 */
router.get('/peers', async (req, res) => {
  try {
    const list = await peers.getAll();
    const simplified = list.map(p => ({
      id: p.id,
      name: p.name,
      ip: p.allowed_ips ? p.allowed_ips.split('/')[0] : null,
      enabled: p.enabled,
      isOnline: p.isOnline,
      peer_type: p.peer_type || 'regular',
    }));
    res.json({ ok: true, peers: simplified });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to list peers for routes');
    res.status(500).json({ ok: false, error: req.t('error.peers.list') });
  }
});

/**
 * GET /api/routes/:id — Get single route
 */
router.get('/:id', (req, res) => {
  try {
    const route = routes.getById(req.params.id);
    if (!route) return res.status(404).json({ ok: false, error: req.t('error.routes.not_found') });
    // gateway_udp like the list (routes.toApiRows): does the gateway/pool forward UDP?
    const gatewayUdp = route.route_type === 'l4' && route.target_kind === 'gateway'
      ? { gateway_udp: require('../../services/gatewayUdp').makeRowJudge()(route) } : {};
    res.json({ ok: true, route: { ...stripRoute(route), ...gatewayUdp } });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to get route');
    res.status(500).json({ ok: false, error: req.t('error.routes.get') });
  }
});

/**
 * POST /api/routes — Create new route
 */
router.post('/',
  (req, res, next) => {
    const rt = req.body.route_type || 'http';
    if (rt === 'l4') return requireLimit('l4_routes', l4RouteCountFn)(req, res, next);
    return requireLimit('http_routes', httpRouteCountFn)(req, res, next);
  },
  requireFeatureField('acl_enabled', 'peer_acl'),
  requireFeatureField('acl_people', 'peer_acl'),
  requireFeatureField('ip_filter_enabled', 'ip_access_control'),
  requireFeatureField('rate_limit_enabled', 'rate_limiting'),
  requireFeatureField('compress_enabled', 'compression'),
  requireFeatureField('custom_headers', 'custom_headers'),
  requireFeatureField('retry_enabled', 'retry_on_error'),
  requireFeatureField('circuit_breaker_enabled', 'circuit_breaker'),
  requireFeatureField('mirror_enabled', 'request_mirroring'),
  requireFeatureField('monitoring_enabled', 'uptime_monitoring'),
  requireFeatureField('backends', 'load_balancing'),
  requireFeatureField('branding_title', 'custom_branding'),
  requireFeatureField('debug_enabled', 'request_debugging'),
  requireFeatureField('bot_blocker_enabled', 'bot_blocking'),
  requireFeatureField('target_pool_id', 'gateway_pool_failover'),
  // mTLS (docs/feature-security-options.md §F) is part of route_auth (Pro).
  requireFeatureField('mtls_enabled', 'route_auth'),
  // Web Application Firewall (docs/feature-waf.md), Pro feature `waf`.
  requireFeatureField('waf_enabled', 'waf'),
  async (req, res) => {
  try {
    const { domain, target_ip, target_port, description, peer_id,
      https_enabled, backend_https, basic_auth_enabled, basic_auth_user, basic_auth_password,
      route_type, l4_protocol, l4_listen_port, l4_tls_mode, monitoring_enabled,
      ip_filter_enabled, ip_filter_mode, ip_filter_rules,
      branding_title, branding_text, branding_color, branding_bg,
      acl_enabled, acl_peers, acl_people, compress_enabled, custom_headers,
      rate_limit_enabled, rate_limit_requests, rate_limit_window,
      retry_enabled, retry_count, retry_match_status,
      backends, sticky_enabled, sticky_cookie_name, sticky_cookie_ttl,
      circuit_breaker_enabled, circuit_breaker_threshold, circuit_breaker_timeout,
      mirror_enabled, mirror_targets, debug_enabled,
      bot_blocker_enabled, bot_blocker_mode, bot_blocker_config,
      hsts_enabled, hsts_max_age, hsts_subdomains, hsts_preload,
      backend_tls_verify, backend_tls_server_name, backend_tls_ca_pem, max_body_mb,
      mtls_enabled, mtls_ca_pem, mtls_mode,
      waf_enabled, waf_mode, waf_paranoia } = req.body;

    // Field-level validation
    const fields = {};
    const rt = route_type || 'http';
    if (rt === 'http' || domain) {
      const domErr = validateDomain(domain);
      if (domErr) fields.domain = req.t('error.routes.domain_invalid') || domErr;
    }
    if ((rt === 'http' || domain) && !fields.domain) {
      const pol = checkDomainPolicy(domain, { routeType: rt });
      if (pol.error) fields.domain = req.t('error.routes.' + pol.error);
    }
    const portErr = validatePort(target_port);
    if (portErr) fields.target_port = req.t('error.routes.port_invalid') || portErr;
    if (description) {
      const descErr = validateDescription(description);
      if (descErr) fields.description = req.t('error.routes.description_invalid') || descErr;
    }
    if (target_ip && !peer_id) {
      const ipErr = validateIp(target_ip);
      if (ipErr) fields.target_ip = req.t('error.routes.ip_invalid') || ipErr;
    }
    if (branding_color) {
      const colorErr = validateCssColor(branding_color);
      if (colorErr) fields.branding_color = req.t('error.routes.branding_color_invalid') || colorErr;
    }
    if (branding_bg) {
      const bgErr = validateCssBg(branding_bg);
      if (bgErr) fields.branding_bg = req.t('error.routes.branding_bg_invalid') || bgErr;
    }
    if (!validAclPeople(acl_people)) fields.acl_people = req.t('error.routes.acl_people_invalid');
    if (Object.keys(fields).length > 0) {
      return res.status(400).json({ ok: false, error: Object.values(fields)[0], fields });
    }

    // SSRF protection: block private/loopback IPs for direct target_ip.
    // Skipped for peer-linked routes (target_ip isn't used there) and for
    // gateway-typed routes (LAN host is intentionally private and only
    // reachable via the home gateway's WG tunnel, not directly proxied).
    if (target_ip && !peer_id && req.body.target_kind !== 'gateway') {
      if (isPrivateOrReservedIpv4(target_ip)) {
        return res.status(400).json({ ok: false, error: req.t('error.routes.private_ip') || 'Private/loopback IPs are not allowed as route targets' });
      }
    }

    // Gateway target_kind license gates
    if (req.body.target_kind === 'gateway') {
      const license = require('../../services/license');
      if (route_type === 'l4' && !license.hasFeature('gateway_tcp_routing')) {
        return res.status(403).json({ ok: false, error: 'gateway_tcp_routing not licensed' });
      }
      if (req.body.wol_enabled && !license.hasFeature('gateway_wol')) {
        return res.status(403).json({ ok: false, error: 'gateway_wol not licensed' });
      }
      if ((route_type || 'http') === 'http' && req.body.target_peer_id) {
        const { getDb } = require('../../db/connection');
        const gwLimit = license.getFeatureLimit('gateway_http_targets');
        if (gwLimit !== -1) {
          const count = getDb().prepare(
            `SELECT COUNT(*) AS n FROM routes WHERE target_peer_id=? AND target_kind='gateway' AND route_type='http'`
          ).get(parseInt(req.body.target_peer_id, 10)).n;
          if (count >= gwLimit) {
            return res.status(403).json({ ok: false, error: 'gateway_http_targets limit reached' });
          }
        }
      }
    }

    // Validate mirror targets (peer_id + port format)
    if (mirror_targets) {
      if (!Array.isArray(mirror_targets)) {
        return res.status(400).json({ ok: false, error: req.t('routes.mirror_invalid_array') || 'Mirror targets must be an array' });
      }
      if (mirror_enabled && mirror_targets.length === 0) {
        return res.status(400).json({ ok: false, error: req.t('routes.mirror_empty') || 'Mirror targets must be non-empty when mirroring is enabled' });
      }
      if (mirror_targets.length > 5) {
        return res.status(400).json({ ok: false, error: req.t('routes.mirror_max') || 'Maximum 5 mirror targets' });
      }
      for (const t of mirror_targets) {
        if (!t || !t.peer_id || t.port === undefined || t.port === null) {
          return res.status(400).json({ ok: false, error: req.t('routes.mirror_invalid_target') || 'Each mirror target must have a peer and port' });
        }
        const pErr = validatePort(t.port);
        if (pErr) return res.status(400).json({ ok: false, error: 'Mirror target: ' + pErr });
      }
    }

    const ebErr = validateExternalBlock(req.body, req.body.domain, null);
    if (ebErr) return res.status(400).json(blockError(req, ebErr));

    const access = accessInput(req, []);
    if (access.error) return res.status(400).json({ ok: false, error: access.error, code: access.code });

    const route = await routes.create({
      ...access.fields,
      domain, target_ip, target_port, description, peer_id,
      https_enabled, backend_https, basic_auth_enabled,
      basic_auth_user, basic_auth_password,
      route_type, l4_protocol, l4_listen_port, l4_tls_mode,
      monitoring_enabled,
      // L4 connection rate (docs/feature-next-package.md §S1.3).
      l4_conn_limit: req.body.l4_conn_limit,
      l4_conn_window_s: req.body.l4_conn_window_s,
      ip_filter_enabled, ip_filter_mode, ip_filter_rules,
      branding_title, branding_text, branding_color, branding_bg,
      acl_enabled, acl_peers, acl_people, compress_enabled, custom_headers,
      rate_limit_enabled, rate_limit_requests, rate_limit_window,
      retry_enabled, retry_count, retry_match_status,
      backends, sticky_enabled, sticky_cookie_name, sticky_cookie_ttl,
      circuit_breaker_enabled, circuit_breaker_threshold, circuit_breaker_timeout,
      mirror_enabled, mirror_targets, debug_enabled,
      bot_blocker_enabled, bot_blocker_mode, bot_blocker_config,
      hsts_enabled, hsts_max_age, hsts_subdomains, hsts_preload,
      backend_tls_verify, backend_tls_server_name, backend_tls_ca_pem, max_body_mb,
      mtls_enabled, mtls_ca_pem, mtls_mode,
      waf_enabled, waf_mode, waf_paranoia,
      // Gateway backend TLS fingerprint (docs/feature-release-b.md §13b).
      backend_tls_fingerprint: req.body.backend_tls_fingerprint,
      target_kind: req.body.target_kind,
      target_peer_id: req.body.target_peer_id,
      target_pool_id: req.body.target_pool_id,
      target_lan_host: req.body.target_lan_host,
      target_lan_port: req.body.target_lan_port,
      wol_enabled: req.body.wol_enabled,
      wol_mac: req.body.wol_mac,
      // Entry name + "nur bei Bedarf" (docs/feature-next-package.md S3 §2/§3).
      label: req.body.label,
      on_demand: req.body.on_demand,
      external_enabled: req.body.external_enabled,
      external_block_action: req.body.external_block_action,
      external_block_body: req.body.external_block_body,
      external_block_redirect_url: req.body.external_block_redirect_url,
    });
    // Trigger immediate check if monitoring enabled on create
    if (monitoring_enabled) {
      try { const { checkRouteById } = require('../../services/monitor'); checkRouteById(route.id).catch((err) => { logger.debug({ err: err.message, routeId: route.id }, 'immediate monitoring check failed'); }); } catch (err) { logger.warn({ err: err.message, routeId: route.id }, 'scheduling immediate monitoring check failed'); }
    }
    res.status(201).json({ ok: true, route: stripRoute(route), ...tlsOf(route) });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to create route');
    const { status, error, code, fields } = resolveError(req, err, 'error.routes.create');
    res.status(status).json({ ok: false, error, ...(code ? { code } : {}), ...(fields ? { fields } : {}) });
  }
});

/**
 * PUT /api/routes/:id — Update route
 */
router.put('/:id',
  lockBody,
  requireFeatureField('acl_enabled', 'peer_acl'),
  requireFeatureField('acl_people', 'peer_acl'),
  requireFeatureField('ip_filter_enabled', 'ip_access_control'),
  requireFeatureField('rate_limit_enabled', 'rate_limiting'),
  requireFeatureField('compress_enabled', 'compression'),
  requireFeatureField('custom_headers', 'custom_headers'),
  requireFeatureField('retry_enabled', 'retry_on_error'),
  requireFeatureField('circuit_breaker_enabled', 'circuit_breaker'),
  requireFeatureField('mirror_enabled', 'request_mirroring'),
  requireFeatureField('monitoring_enabled', 'uptime_monitoring'),
  requireFeatureField('backends', 'load_balancing'),
  requireFeatureField('branding_title', 'custom_branding'),
  requireFeatureField('debug_enabled', 'request_debugging'),
  requireFeatureField('bot_blocker_enabled', 'bot_blocking'),
  requireFeatureField('target_pool_id', 'gateway_pool_failover'),
  // mTLS (docs/feature-security-options.md §F) is part of route_auth (Pro).
  requireFeatureField('mtls_enabled', 'route_auth'),
  // Web Application Firewall (docs/feature-waf.md), Pro feature `waf`.
  requireFeatureField('waf_enabled', 'waf'),
  async (req, res) => {
  try {
    const { domain, target_ip, target_port, description, peer_id,
      https_enabled, backend_https, basic_auth_enabled, basic_auth_user, basic_auth_password, enabled,
      route_type, l4_protocol, l4_listen_port, l4_tls_mode, monitoring_enabled,
      ip_filter_enabled, ip_filter_mode, ip_filter_rules,
      branding_title, branding_text, branding_color, branding_bg,
      acl_enabled, acl_peers, acl_people, compress_enabled, custom_headers,
      rate_limit_enabled, rate_limit_requests, rate_limit_window,
      retry_enabled, retry_count, retry_match_status,
      backends, sticky_enabled, sticky_cookie_name, sticky_cookie_ttl,
      circuit_breaker_enabled, circuit_breaker_threshold, circuit_breaker_timeout,
      mirror_enabled, mirror_targets, debug_enabled,
      bot_blocker_enabled, bot_blocker_mode, bot_blocker_config,
      hsts_enabled, hsts_max_age, hsts_subdomains, hsts_preload,
      backend_tls_verify, backend_tls_server_name, backend_tls_ca_pem, max_body_mb,
      mtls_enabled, mtls_ca_pem, mtls_mode,
      waf_enabled, waf_mode, waf_paranoia } = req.body;

    // Field-level validation
    const fields = {};
    const cur = getDb().prepare('SELECT domain, route_type FROM routes WHERE id = ?').get(Number(req.params.id));
    // An empty domain is valid for L4 routes (plain port forward, no SNI) —
    // same rule as services/routes.update; "TLS needs a domain" is enforced
    // there. Validating '' here made every edit of such a route fail.
    const effectiveType = route_type || (cur && cur.route_type) || 'http';
    const checkDomain = domain !== undefined && (effectiveType === 'http' || domain);
    if (checkDomain) {
      const domErr = validateDomain(domain);
      if (domErr) fields.domain = req.t('error.routes.domain_invalid') || domErr;
    }
    if (checkDomain && !fields.domain) {
      const pol = checkDomainPolicy(domain, {
        currentDomain: cur ? cur.domain : null,
        routeType: req.body.route_type || (cur && cur.route_type) || 'http',
      });
      // Same exception as hosts.checkFqdn: a name inside a VERIFIED zone is
      // fine even when the policy's two-label base (example.co.uk) is not.
      if (pol.error === 'public_domain_use_verified' && inVerifiedZone(domain)) pol.error = null;
      if (pol.error) fields.domain = req.t('error.routes.' + pol.error);
    }
    if (target_port !== undefined) {
      const portErr = validatePort(target_port);
      if (portErr) fields.target_port = req.t('error.routes.port_invalid') || portErr;
    }
    if (description !== undefined) {
      const descErr = validateDescription(description);
      if (descErr) fields.description = req.t('error.routes.description_invalid') || descErr;
    }
    // Validate direct IP only when one was actually provided and the
    // route isn't gateway-typed. Previously this fired validateIp(null)
    // when the UI cleared the field to escape the SSRF guard, returning
    // a 400 that got attached to a hidden peer-fields input — the edit
    // save then aborted silently before the follow-up route_auth POST.
    if (target_ip && !peer_id && req.body.target_kind !== 'gateway') {
      const ipErr = validateIp(target_ip);
      if (ipErr) fields.target_ip = req.t('error.routes.ip_invalid') || ipErr;
    }
    if (branding_color !== undefined && branding_color) {
      const colorErr = validateCssColor(branding_color);
      if (colorErr) fields.branding_color = req.t('error.routes.branding_color_invalid') || colorErr;
    }
    if (branding_bg !== undefined && branding_bg) {
      const bgErr = validateCssBg(branding_bg);
      if (bgErr) fields.branding_bg = req.t('error.routes.branding_bg_invalid') || bgErr;
    }
    if (!validAclPeople(acl_people)) fields.acl_people = req.t('error.routes.acl_people_invalid');
    if (Object.keys(fields).length > 0) {
      return res.status(400).json({ ok: false, error: Object.values(fields)[0], fields });
    }

    // SSRF protection: block private/loopback IPs for direct target_ip.
    // Skipped for peer-linked and gateway-typed routes (see POST handler).
    if (target_ip && !peer_id && req.body.target_kind !== 'gateway') {
      if (isPrivateOrReservedIpv4(target_ip)) {
        return res.status(400).json({ ok: false, error: req.t('error.routes.private_ip') || 'Private/loopback IPs are not allowed as route targets' });
      }
    }

    // Validate mirror targets
    if (mirror_targets) {
      if (!Array.isArray(mirror_targets)) {
        return res.status(400).json({ ok: false, error: req.t('routes.mirror_invalid_array') || 'Mirror targets must be an array' });
      }
      if (mirror_enabled && mirror_targets.length === 0) {
        return res.status(400).json({ ok: false, error: req.t('routes.mirror_empty') || 'Mirror targets must be non-empty when mirroring is enabled' });
      }
      if (mirror_targets.length > 5) {
        return res.status(400).json({ ok: false, error: req.t('routes.mirror_max') || 'Maximum 5 mirror targets' });
      }
      for (const t of mirror_targets) {
        if (!t || !t.peer_id || t.port === undefined || t.port === null) {
          return res.status(400).json({ ok: false, error: req.t('routes.mirror_invalid_target') || 'Each mirror target must have a peer and port' });
        }
        const pErr = validatePort(t.port);
        if (pErr) return res.status(400).json({ ok: false, error: 'Mirror target: ' + pErr });
      }
    }

    // Gateway target_kind license gates (also on update)
    if (req.body.target_kind === 'gateway') {
      const license = require('../../services/license');
      if ((route_type || '') === 'l4' && !license.hasFeature('gateway_tcp_routing')) {
        return res.status(403).json({ ok: false, error: 'gateway_tcp_routing not licensed' });
      }
      if (req.body.wol_enabled && !license.hasFeature('gateway_wol')) {
        return res.status(403).json({ ok: false, error: 'gateway_wol not licensed' });
      }
    }

    const existingRoute = routes.getById(req.params.id);
    if (!existingRoute) return res.status(404).json({ ok: false, error: 'not found' });
    // Type change HTTP <-> TCP/UDP (editable targets): the entry now counts
    // against the other type's limit, and TCP/UDP behind a gateway needs
    // gateway_tcp_routing — the same gates as creating such an entry.
    const prevType = existingRoute.route_type || 'http';
    if (route_type && route_type !== prevType) {
      const { evaluateRouteLicense } = require('../../services/routeLicense');
      const kind = req.body.target_kind || existingRoute.target_kind || 'peer';
      const verdict = evaluateRouteLicense({
        httpCount: route_type === 'http' ? 1 : 0,
        l4Count: route_type === 'l4' ? 1 : 0,
        targetKind: kind === 'gateway' ? 'gateway' : 'peer',
      });
      if (!verdict.ok) {
        return res.status(403).json({ ok: false, error: req.t(verdict.key), upgrade_url: 'https://callmetechie.de/products/gatecontrol/pricing', ...verdict.extra });
      }
    }
    const ebErrU = validateExternalBlock(req.body, req.body.domain || existingRoute.domain, existingRoute);
    if (ebErrU) return res.status(400).json(blockError(req, ebErrU));

    const accessU = accessInput(req, existingRoute.group_ids);
    if (accessU.error) return res.status(400).json({ ok: false, error: accessU.error, code: accessU.code });

    const route = await routes.update(req.params.id, {
      ...accessU.fields,
      domain, target_ip, target_port, description, peer_id,
      https_enabled, backend_https, basic_auth_enabled,
      basic_auth_user, basic_auth_password, enabled,
      route_type, l4_protocol, l4_listen_port, l4_tls_mode,
      monitoring_enabled,
      // L4 connection rate (docs/feature-next-package.md §S1.3).
      l4_conn_limit: req.body.l4_conn_limit,
      l4_conn_window_s: req.body.l4_conn_window_s,
      ip_filter_enabled, ip_filter_mode, ip_filter_rules,
      branding_title, branding_text, branding_color, branding_bg,
      acl_enabled, acl_peers, acl_people, compress_enabled, custom_headers,
      rate_limit_enabled, rate_limit_requests, rate_limit_window,
      retry_enabled, retry_count, retry_match_status,
      backends, sticky_enabled, sticky_cookie_name, sticky_cookie_ttl,
      circuit_breaker_enabled, circuit_breaker_threshold, circuit_breaker_timeout,
      mirror_enabled, mirror_targets, debug_enabled,
      bot_blocker_enabled, bot_blocker_mode, bot_blocker_config,
      hsts_enabled, hsts_max_age, hsts_subdomains, hsts_preload,
      backend_tls_verify, backend_tls_server_name, backend_tls_ca_pem, max_body_mb,
      mtls_enabled, mtls_ca_pem, mtls_mode,
      waf_enabled, waf_mode, waf_paranoia,
      // Gateway backend TLS fingerprint (docs/feature-release-b.md §13b).
      backend_tls_fingerprint: req.body.backend_tls_fingerprint,
      target_kind: req.body.target_kind,
      target_peer_id: req.body.target_peer_id,
      target_pool_id: req.body.target_pool_id,
      target_lan_host: req.body.target_lan_host,
      target_lan_port: req.body.target_lan_port,
      wol_enabled: req.body.wol_enabled,
      wol_mac: req.body.wol_mac,
      // Entry name + "nur bei Bedarf" (docs/feature-next-package.md S3 §2/§3).
      label: req.body.label,
      on_demand: req.body.on_demand,
      external_enabled: req.body.external_enabled,
      external_block_action: req.body.external_block_action,
      external_block_body: req.body.external_block_body,
      external_block_redirect_url: req.body.external_block_redirect_url,
    });
    // Mutual exclusivity: enabling Basic Auth removes any existing route_auth row
    // (symmetric to createOrUpdateAuth, which clears basic_auth_enabled when route-auth is set).
    if (route.basic_auth_enabled) {
      try { require('../../services/routeAuth').deleteAuth(req.params.id, req.ip); } catch (err) { logger.warn({ err: err.message, routeId: req.params.id }, 'clearing route-auth after enabling basic auth failed'); }
    }
    // Reset circuit breaker status when settings change
    if (circuit_breaker_enabled !== undefined) {
      try { const cb = require('../../services/circuitBreaker'); cb.resetStatus(req.params.id); } catch (err) { logger.warn({ err: err.message, routeId: req.params.id }, 'resetting circuit breaker status failed'); }
    }
    // Trigger immediate check if monitoring was just enabled
    if (monitoring_enabled) {
      try { const { checkRouteById } = require('../../services/monitor'); checkRouteById(req.params.id).catch((err) => { logger.debug({ err: err.message, routeId: req.params.id }, 'immediate monitoring check failed'); }); } catch (err) { logger.warn({ err: err.message, routeId: req.params.id }, 'scheduling immediate monitoring check failed'); }
    }
    res.json({ ok: true, route: stripRoute(route), ...tlsOf(route) });
  } catch (err) {
    logger.error({ error: err.message, stack: err.stack }, 'Failed to update route');
    const { status, error, code, conflict, fields } = resolveError(req, err, 'error.routes.update');
    res.status(status).json({ ok: false, error, ...(code ? { code } : {}), ...(conflict ? { conflict } : {}), ...(fields ? { fields } : {}) });
  }
});

/**
 * DELETE /api/routes/:id — Delete route
 */
// The row is deleted at once; the answer waits for the Caddy sync only up to
// config.caddy.answerBudgetMs (a slow sync — Caddy busy, a sync queued in
// front of it, a TLS self-test with restart — kept the page waiting for many
// seconds). Later: 202 { pending: true }, the sync completes in the
// background with the same rollback; a failure restores the row and is
// announced on the routes event (`sync: 'failed'`).
router.delete('/:id', lockAlways('route'), async (req, res) => {
  try {
    const name = nameOf(req.params.id);
    const job = routes.remove(req.params.id);
    if (!(await deletedInTime(job, [name]))) {
      return res.status(202).json({ ok: true, pending: true });
    }
    res.json({ ok: true });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to delete route');
    const { status, error } = resolveError(req, err, 'error.routes.delete');
    res.status(status).json({ ok: false, error });
  }
});

/**
 * POST /api/routes/:id/keep — an address Claude Code made stays: no end any more, and no longer Claude's
 * (docs/feature-mcp.md „Nur im VPN, für diesen Rechner“). Only a person in the browser.
 */
router.post('/:id/keep', requireAdminSession, requirePerson, (req, res) => {
  const kept = require('../../services/mcp/web').keep(req.params.id);
  if (kept === 'busy') return res.status(409).json({ ok: false, code: 'claude_busy', error: req.t('error.routes.claude_busy') });
  if (kept !== 'kept') return res.status(404).json({ ok: false, error: req.t('error.routes.not_found') });
  activity.log('route_updated', `Route ${req.params.id} made by Claude Code is kept`, { source: 'admin', ipAddress: req.ip, severity: 'info', details: { routeId: Number(req.params.id) } });
  res.json({ ok: true });
});

/**
 * PUT /api/routes/:id/toggle — Toggle route enabled/disabled
 */
router.put('/:id/toggle', lockAlways('enabled'), async (req, res) => {
  try {
    // Check if trying to enable and limit would be exceeded
    const existing = routes.getById(req.params.id);
    if (existing && !existing.enabled) {
      const may = require('../../services/routeLicense').mayEnable(existing);
      if (!may.ok) {
        return res.status(403).json({
          ok: false,
          error: req.t ? req.t('error.license.limit_reached') : 'Route limit reached',
          feature: may.feature,
          current: may.current,
          limit: may.limit,
          upgrade_url: 'https://callmetechie.de/products/gatecontrol/pricing',
        });
      }
    }
    const route = await routes.toggle(req.params.id);
    res.json({ ok: true, route: stripRoute(route) });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to toggle route');
    const { status, error } = resolveError(req, err, 'error.routes.toggle');
    res.status(status).json({ ok: false, error });
  }
});

/**
 * POST /api/routes/:id/check — Manually trigger a monitoring check
 */
router.post('/:id/check', async (req, res) => {
  try {
    const { checkRouteById } = require('../../services/monitor');
    const result = await checkRouteById(req.params.id);
    res.json({ ok: true, ...result });
  } catch (err) {
    logger.error({ error: err.message }, 'Manual check failed');
    res.status(500).json({ ok: false, error: req.t('common.error') });
  }
});

/**
 * POST /api/routes/:id/circuit-breaker/reset — Manually close a stuck
 * circuit breaker. Zero out failure-count and opened_at, set status
 * back to 'closed', and trigger a Caddy reload so the 503 maintenance
 * handler stops serving. Needed because the breaker state is persisted
 * in SQLite (cb_failure_count, cb_opened_at) and survives restarts —
 * without a manual reset the route stays gated until monitoring runs
 * through timeout → half-open → healthy-probe on its own schedule.
 */
router.post('/:id/circuit-breaker/reset', requireFeature('circuit_breaker'), async (req, res) => {
  try {
    const route = routes.getById(req.params.id);
    if (!route) return res.status(404).json({ ok: false, error: req.t('error.routes.not_found') });
    if (!route.circuit_breaker_enabled) {
      return res.status(400).json({ ok: false, error: 'Circuit breaker is not enabled on this route' });
    }

    const circuitBreaker = require('../../services/circuitBreaker');
    circuitBreaker.resetStatus(route.id);

    const activity = require('../../services/activity');
    activity.log('circuit_breaker_reset', `Circuit breaker manually reset for "${route.domain}"`, {
      source: 'admin',
      severity: 'info',
      details: { routeId: route.id, domain: route.domain },
    });

    // Re-render Caddy so the 503 maintenance handler is taken out.
    try {
      const { syncToCaddy } = require('../../services/caddyConfig');
      await syncToCaddy();
    } catch (err) {
      logger.warn({ err: err.message, routeId: route.id }, 'Caddy reload after CB reset failed');
    }

    res.json({ ok: true, status: 'closed' });
  } catch (err) {
    logger.error({ error: err.message }, 'Circuit breaker reset failed');
    res.status(500).json({ ok: false, error: req.t('common.error') });
  }
});

/**
 * POST /api/routes/:id/branding/logo — Upload branding logo
 */
router.post('/:id/branding/logo', uploadLimiter, requireFeature('custom_branding'), logoUpload.single('logo'), (req, res) => {
  try {
    if (!validateBrandingUpload(req, res)) return;

    const { getDb } = require('../../db/connection');
    const db = getDb();
    const route = db.prepare('SELECT branding_logo FROM routes WHERE id = ?').get(req.params.id);
    if (!route) {
      removeUpload(req.file);
      return res.status(404).json({ ok: false, error: 'Route not found' });
    }

    // Delete old logo if exists
    if (route.branding_logo) {
      const oldPath = path.join(BRANDING_DIR, route.branding_logo);
      try { fs.unlinkSync(oldPath); } catch (err) { logger.debug({ err: err.message, routeId: req.params.id }, 'removing old branding logo failed (may already be gone)'); }
    }

    db.prepare("UPDATE routes SET branding_logo = ?, updated_at = datetime('now') WHERE id = ?")
      .run(req.file.filename, req.params.id);

    res.json({ ok: true, filename: req.file.filename });
  } catch (err) {
    logger.error({ error: err.message }, 'Logo upload failed');
    res.status(500).json({ ok: false, error: req.t('common.error') });
  }
});

/**
 * DELETE /api/routes/:id/branding/logo — Remove branding logo
 */
router.delete('/:id/branding/logo', (req, res) => {
  try {
    const { getDb } = require('../../db/connection');
    const db = getDb();
    const route = db.prepare('SELECT branding_logo FROM routes WHERE id = ?').get(req.params.id);
    if (!route) return res.status(404).json({ ok: false, error: 'Route not found' });

    if (route.branding_logo) {
      const filePath = path.join(BRANDING_DIR, route.branding_logo);
      try { fs.unlinkSync(filePath); } catch (err) { logger.debug({ err: err.message, routeId: req.params.id }, 'removing branding logo file failed (may already be gone)'); }
    }

    db.prepare("UPDATE routes SET branding_logo = NULL, updated_at = datetime('now') WHERE id = ?")
      .run(req.params.id);

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: req.t('common.error') });
  }
});

/**
 * POST /api/routes/:id/branding/bg-image — Upload background image
 */
router.post('/:id/branding/bg-image', uploadLimiter, requireFeature('custom_branding'), logoUpload.single('bg_image'), (req, res) => {
  try {
    if (!validateBrandingUpload(req, res)) return;

    const { getDb } = require('../../db/connection');
    const db = getDb();
    const route = db.prepare('SELECT branding_bg_image FROM routes WHERE id = ?').get(req.params.id);
    if (!route) {
      removeUpload(req.file);
      return res.status(404).json({ ok: false, error: 'Route not found' });
    }

    if (route.branding_bg_image) {
      const oldPath = path.join(BRANDING_DIR, route.branding_bg_image);
      try { fs.unlinkSync(oldPath); } catch (err) { logger.debug({ err: err.message, routeId: req.params.id }, 'removing old background image failed (may already be gone)'); }
    }

    db.prepare("UPDATE routes SET branding_bg_image = ?, updated_at = datetime('now') WHERE id = ?")
      .run(req.file.filename, req.params.id);

    res.json({ ok: true, filename: req.file.filename });
  } catch (err) {
    logger.error({ error: err.message }, 'BG image upload failed');
    res.status(500).json({ ok: false, error: req.t('common.error') });
  }
});

/**
 * DELETE /api/routes/:id/branding/bg-image — Remove background image
 */
router.delete('/:id/branding/bg-image', (req, res) => {
  try {
    const { getDb } = require('../../db/connection');
    const db = getDb();
    const route = db.prepare('SELECT branding_bg_image FROM routes WHERE id = ?').get(req.params.id);
    if (!route) return res.status(404).json({ ok: false, error: 'Route not found' });

    if (route.branding_bg_image) {
      const filePath = path.join(BRANDING_DIR, route.branding_bg_image);
      try { fs.unlinkSync(filePath); } catch (err) { logger.debug({ err: err.message, routeId: req.params.id }, 'removing background image file failed (may already be gone)'); }
    }

    db.prepare("UPDATE routes SET branding_bg_image = NULL, updated_at = datetime('now') WHERE id = ?")
      .run(req.params.id);

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: req.t('common.error') });
  }
});

// GET /routes/:id/trace — read trace log entries for a route
router.get('/:id/trace', asyncHandler(async (req, res) => {
  const routeId = req.params.id;
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  const since = req.query.since || '';
  const logPath = '/data/caddy/caddy-stdout.log';

  const entries = [];
  try {
    const fsp = require('fs').promises;
    // Open the log first and size it from the file handle (fh.stat) rather than
    // exists→stat→open on the path: that check-then-use sequence is a TOCTOU
    // race if the log rotates between calls. A missing file (ENOENT) simply
    // yields no entries.
    let fh;
    try {
      fh = await fsp.open(logPath, 'r');
    } catch {
      return res.json({ ok: true, data: { entries: [] } });
    }
    // Read only the tail of the log, asynchronously so a multi-MB read never
    // blocks the event loop. caddy-stdout.log can grow to hundreds of MB.
    // Entries are sorted newest-first and capped at `limit` (<=200), so the last
    // few MB always hold more than enough candidates. Older traces fall outside
    // the window.
    const MAX_TRACE_BYTES = 8 * 1024 * 1024;
    let text;
    let start = 0;
    try {
      const size = (await fh.stat()).size;
      start = Math.max(0, size - MAX_TRACE_BYTES);
      const len = size - start;
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, start);
      text = buf.toString('utf8');
    } finally {
      await fh.close();
    }
    // When starting mid-file we likely cut a line in half — drop that partial
    // leading fragment so JSON.parse doesn't choke on it.
    if (start > 0) {
      const nl = text.indexOf('\n');
      if (nl !== -1) text = text.slice(nl + 1);
    }
    const lines = text.split('\n').filter(Boolean);

    // Merge incoming+outgoing pairs by request_id
    const requests = new Map();
    for (let i = 0; i < lines.length; i++) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed.tag !== `route-${routeId}`) continue;
        if (!parsed.request_id) continue;
        const rid = parsed.request_id;
        if (!requests.has(rid)) requests.set(rid, {});
        const entry = requests.get(rid);
        if (parsed.direction === 'incoming') {
          entry.timestamp = parsed.time || '';
          entry.method = parsed.method || '';
          entry.uri = parsed.uri || '';
          entry.remote_ip = parsed.remote_addr || '';
          entry.host = parsed.host || '';
          entry.user_agent = parsed.user_agent || '';
        } else if (parsed.direction === 'outgoing') {
          entry.status = parsed.status_code || 0;
          entry.response_size = parsed.response_size || 0;
        }
      } catch { /* skip unparseable lines */ }
    }

    // Convert to array, filter by since, sort newest first, limit
    for (const [, entry] of requests) {
      if (!entry.timestamp || !entry.method) continue;
      if (since && entry.timestamp <= since) continue;
      entries.push(entry);
    }
    entries.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    entries.splice(limit);
  } catch { /* log file not readable */ }

  res.json({ ok: true, data: { entries } });
}));

module.exports = router;
