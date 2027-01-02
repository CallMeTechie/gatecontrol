'use strict';

const { Router } = require('express');
const { requireAuth, requireAdmin, guestOnly, safeClaudeLink } = require('../middleware/auth');
const { csrfProtection } = require('../middleware/csrf');
const { adminPageLimiter, loginLimiter, passkeyLoginLimiter, apiLimiter, assistantLimiter, assistantBrakeLimiter, mcpAuthorizeLimiter } = require('../middleware/rateLimit');
const config = require('../../config/default');
const { hasFeature } = require('../services/license');
const { stringsWithPrefix } = require('../middleware/i18n');

const express = require('express');
const router = Router();
const doors = require('../utils/doors');

// ─── Branding assets (public, no auth) ─────────────
// Only serves whitelisted image extensions to prevent stored-XSS if a file slips past upload validation.
const path = require('node:path');
const logger = require('../utils/logger');
const BRANDING_ALLOWED_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
router.use('/branding', (req, res, next) => {
  const ext = path.extname(req.path).toLowerCase();
  if (!BRANDING_ALLOWED_EXT.has(ext)) return res.status(404).end();
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'");
  next();
}, express.static('/data/branding', {
  maxAge: '1d',
  dotfiles: 'deny',
  index: false,
  fallthrough: false,
}));

// ─── Profile pictures (public capability URLs, docs/feature-avatars.md) ──
// /avatars/<avatarId>.<ext>: no login — the random id is the secret and
// changes with every new picture, so the answer can be cached forever. Served
// on every host this app answers (admin UI, portal host, the apps' base URL).
// Cross-Origin-Resource-Policy cross-origin: plugin frames (opaque origin)
// show the pictures too. Unknown or removed → 404.
const { avatarFileLimiter } = require('../middleware/rateLimit');
router.get('/avatars/:file', avatarFileLimiter, (req, res) => {
  let pic = null;
  try { pic = require('../services/avatars').getFile(req.params.file); } catch (err) {
    logger.warn({ err: err.message }, 'avatar: lookup failed');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!pic) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(404).end();
  }
  res.setHeader('Content-Type', pic.mime);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  return res.end(pic.data);
});

// ─── Pictures of plugin pushes (public capability URLs) ──
// /notify-media/<id>.<ext> (docs/plugins.md "Notifications",
// services/notify/media.js): no login — the random id is the secret, like
// /avatars/, on every host this app answers. The picture never changes, but
// it lives only until the push's ttl: cached privately for the remaining
// lifetime at most, 404 once expired or unknown.
const { notifyMediaLimiter } = require('../middleware/rateLimit');
router.get('/notify-media/:file', notifyMediaLimiter, (req, res) => {
  let pic = null;
  try { pic = require('../services/notify/media').getFile(req.params.file); } catch (err) {
    logger.warn({ err: err.message }, 'notify media: lookup failed');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!pic) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(404).end();
  }
  res.setHeader('Content-Type', pic.mime);
  res.setHeader('Cache-Control', `private, max-age=${pic.maxAge}, immutable`);
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  return res.end(pic.data);
});

// ─── Public download links of plugins (no login, docs/plugins.md "Public links") ──
// /s/<token>, /s/<token>/unlock, /s/<token>/f/<n>, /s/<token>/zip
// (routes/publicLinks.js, since 1.193.0): the token is the permission —
// served before every authenticated route, own limiters per address.
router.use(require('./publicLinks'));

// ─── Public endpoints of plugins (no session, docs/plugins.md "Public endpoints") ──
// /plugin-public/<id>/<path> (routes/pluginPublic.js, since 1.211.0): a token the
// plugin minted is the permission — e.g. an office server calling a WOPI host.
router.use(require('./pluginPublic'));

// ─── Prometheus metrics (token auth or session) ────
// Per-identity rate limit so a stolen `read-only`/`system` token can't
// loop-scrape the endpoint at kilohertz speeds. 60/min/identity is well
// above any sane Prometheus scrape config (default 15s).
const _metricsWindow = new Map();
function _metricsRateLimit(req, res) {
  const key = req.session?.userId
    ? `s:${req.session.userId}`
    : (req.headers.authorization || req.headers['x-api-token'] || req.ip).slice(0, 80);
  const now = Date.now();
  const entry = _metricsWindow.get(key) || { start: now, count: 0 };
  if (now - entry.start > 60_000) { entry.start = now; entry.count = 0; }
  entry.count++;
  _metricsWindow.set(key, entry);
  if (entry.count > 60) {
    res.status(429).json({ ok: false, error: 'rate_limited' });
    return true;
  }
  return false;
}

router.get('/metrics', async (req, res) => {
  const settings = require('../services/settings');

  // Check if metrics are enabled
  if (settings.get('metrics_enabled', 'false') !== 'true') {
    return res.status(404).json({ ok: false, error: 'Not found' });
  }
  if (_metricsRateLimit(req, res)) return;

  if (!hasFeature('prometheus_metrics')) {
    return res.status(403).json({ ok: false, error: 'Prometheus metrics requires a Pro or Lifetime license' });
  }

  // Authenticate: session, Bearer token, or ?token= query param
  let authenticated = false;

  // 1. Session auth — only an existing, enabled admin account
  if (req.session && req.session.userId) {
    const u = require('../services/users').getById(req.session.userId);
    if (u && u.enabled === 1 && u.role === 'admin') authenticated = true;
  }

  // 2. Bearer / X-API-Token header
  if (!authenticated) {
    const tokens = require('../services/tokens');
    let rawToken = null;

    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const t = authHeader.slice(7).trim();
      if (t.startsWith('gc_')) rawToken = t;
    }
    if (!rawToken) {
      const apiToken = req.headers['x-api-token'];
      if (apiToken && apiToken.startsWith('gc_')) rawToken = apiToken;
    }

    if (rawToken) {
      const tokenRecord = tokens.authenticate(rawToken);
      if (tokenRecord) {
        let scopes = tokenRecord.scopes;
        // Same owner checks as requireAuth: a disabled owner's token is dead,
        // and the owner's role caps the scopes.
        if (tokenRecord.user_id) {
          const users = require('../services/users');
          const owner = users.getById(tokenRecord.user_id);
          scopes = owner && owner.enabled === 1 ? users.filterScopesForRole(scopes, owner.role) : [];
        }
        if (require('../services/deviceAccess').resting(tokenRecord)) scopes = [];
        if (scopes.includes('system') || scopes.includes('read-only') || scopes.includes('full-access')) {
          authenticated = true;
        }
      }
    }
  }

  if (!authenticated) {
    return res.status(401).json({ ok: false, error: 'Unauthorized', code: 'unauthorized' });
  }

  try {
    const metrics = require('../services/metrics');
    const output = await metrics.collect();
    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(output);
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Failed to collect metrics' });
  }
});

// Is the web server there, and does it reach the app? Its administration answers, and a request of our own through it comes back (the way
// every page goes; services/caddyAppUpstream.js probeServer). update.sh waits for /health and goes back to the version before when it
// does not get well: a version nobody can open must not count as well. NODE_ENV=test returns true by design (see PR #38): with
// network_mode host a test would otherwise ask the live Caddy of this computer.
function connects(at, timeoutMs) {
  return new Promise((resolve) => {
    const sock = require('node:net').connect(at);
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; sock.destroy(); resolve(ok); } };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.once('timeout', () => done(false));
  });
}
function throughCaddy(timeoutMs) {
  return new Promise((resolve) => {
    const req = require('node:http').get({ socketPath: doors.PROBE_SOCKET, path: '/', headers: { Host: 'localhost' }, signal: AbortSignal.timeout(timeoutMs) }, (res) => { res.resume(); resolve(res.statusCode === 204); });
    req.on('error', () => resolve(false));
  });
}
async function checkCaddyLiveness(timeoutMs = 500) {
  if (process.env.NODE_ENV === 'test') return true;
  const at = require('../services/caddyAdminClient').adminAt();
  if (!(await connects(at.socketPath ? { path: at.socketPath } : { host: at.host, port: at.port }, timeoutMs))) return false;
  return !at.socketPath || throughCaddy(2000);
}

// what the probe above gets
router.get('/health/app', (req, res) => res.status(204).end());

// ─── Health check (public, no auth) ────────────────
router.get('/health', async (req, res) => {
  const checks = { db: false, wireguard: false, caddy: false };
  let status = 200;

  // Check database connectivity
  try {
    const { getDb } = require('../db/connection');
    const db = getDb();
    const row = db.prepare('SELECT 1 as ok').get();
    checks.db = !!(row && row.ok);
  } catch { checks.db = false; }

  // Check WireGuard interface exists via /sys/class/net (no root needed)
  try {
    const fs = require('node:fs');
    const wgInterface = require('../../config/default').wireguard.interface;
    checks.wireguard = fs.existsSync(`/sys/class/net/${wgInterface}`);
  } catch { checks.wireguard = false; }

  // Check Caddy admin API is reachable — predicts user-visible health
  checks.caddy = await checkCaddyLiveness();

  if (!checks.db || !checks.wireguard || !checks.caddy) status = 503;
  // Show full detail to localhost callers (internal monitoring, docker
  // exec) and to authenticated admin sessions (browser-accessible
  // version/uptime/health view without SSH). Anonymous external
  // callers still get only { ok } so automated HTTP monitors can
  // check up/down without exposing internal state publicly.
  const isLocalhost = doors.fromHere(req);
  const isAdmin = !!(req.session && req.session.userId);
  if (isLocalhost || isAdmin) {
    res.status(status).json({
      ok: status === 200,
      version: require('../../package.json').version,
      uptime: Math.floor(process.uptime()),
      ...checks,
    });
  } else {
    res.status(status).json({ ok: status === 200 });
  }
});

// ─── Auth routes (public) ──────────────────────────
const authRoutes = require('./auth');
router.get('/login', guestOnly, apiLimiter, authRoutes.loginPage);
router.post('/login', guestOnly, loginLimiter, csrfProtection, authRoutes.login);
// Second factor: only reachable with a valid req.session.pending2fa (set by
// POST /login after the password check); requireAuth itself is untouched.
router.get('/login/2fa', guestOnly, authRoutes.twoFactorPage);
router.post('/login/2fa', guestOnly, loginLimiter, csrfProtection, authRoutes.twoFactor);
// Passkey (WebAuthn) login — JSON endpoints driven by /js/login-passkey.js.
router.post('/login/passkey/options', guestOnly, passkeyLoginLimiter, csrfProtection, authRoutes.passkeyOptions);
router.post('/login/passkey', guestOnly, passkeyLoginLimiter, csrfProtection, authRoutes.passkeyLogin);
router.post('/logout', requireAuth, csrfProtection, authRoutes.logout);
// "Mit Microsoft anmelden" (docs/groups.md "Verzeichnis-Abgleich und
// Anmeldung"): OpenID Connect code flow with PKCE against Entra ID. GET only
// (the redirect back from Microsoft carries state, not a CSRF token).
const oidcRoutes = require('./oidc');
// ?client=app (sign-in in the apps): no guestOnly — the system browser may
// hold a web session; the result goes to the app, never into this session.
router.get('/auth/oidc/:directoryId/start', loginLimiter, oidcRoutes.guestOrApp(guestOnly), oidcRoutes.start);
router.get('/auth/oidc/:directoryId/callback', loginLimiter, oidcRoutes.callback);
// The GateControl TOTP step of the app flow (pending state in the session,
// set by the callback); ends with the redirect back to the app.
router.get('/auth/app/2fa', apiLimiter, oidcRoutes.appTwoFactorPage);
router.post('/auth/app/2fa', loginLimiter, csrfProtection, oidcRoutes.appTwoFactor);
// Cloud accounts (docs/cloud-accounts.md): connecting Google Drive / OneDrive —
// OAuth code flow with state and PKCE; the callback is the redirect URI of the OAuth apps.
const cloudOAuth = require('./cloudOAuth');
router.get('/oauth/cloud/start', apiLimiter, cloudOAuth.start);
router.get('/oauth/cloud/callback', apiLimiter, cloudOAuth.callback);
// Own password after an administrator set one with "change on next login":
// only reachable with req.session.pendingPwChange (set by the login steps).
router.get('/login/change-password', guestOnly, apiLimiter, authRoutes.changePasswordPage);
router.post('/login/change-password', guestOnly, loginLimiter, csrfProtection, authRoutes.changePassword);

// ─── Invitation to "Mein Bereich" (public, one-time link) ──
const invitePages = require('./invite');
router.get('/invite/:token', apiLimiter, invitePages.page);
router.post('/invite/:token', loginLimiter, csrfProtection, invitePages.accept);

// security.require_2fa: admins without 2FA are confined to the profile setup.
router.use(require('../middleware/twoFactorPolicy').twoFactorPolicy);

// ─── Protected page routes ─────────────────────────
router.get('/', requireAuth, (req, res) => res.redirect('/dashboard'));
// The Pi-hole page is gone with the integration (old bookmarks, the app's link).
router.get('/pihole', requireAuth, (req, res) => res.redirect('/dashboard'));

// ─── Kiosk devices (docs/feature-kiosk-devices.md) ──────────────────
// Before every route under /portal and /api/v1/portal (the plugin frames
// below included): resolves the gc_kiosk cookie and refuses whatever a kiosk
// device may not reach (allow-list in middleware/kioskSession.js).
const { kioskSessionLimiter } = require('../middleware/rateLimit');
router.use(['/portal', '/api/v1/portal'], kioskSessionLimiter, require('../middleware/kioskSession'));

// Plugin pages, their sandboxed frames and the portal tab frames (docs/plugins.md).
router.use(require('./plugins'));

// Profile page locals: identity header (initials, e-mail) and security rail.
// The session tile shows the CURRENT session — how and when it was
// established (establishSession in routes/auth.js) — not a "last login".
function profileInitials(name) {
  const words = String(name || '').trim().split(/[\s._-]+/).filter(Boolean);
  if (!words.length) return '?';
  const chars = words.length > 1
    ? [Array.from(words[0])[0], Array.from(words[1])[0]]
    : Array.from(words[0]).slice(0, 2);
  return chars.join('').toUpperCase();
}

// No database access here: the page handler is not rate-limited, so the
// e-mail, passkey count and recovery-code count come from the existing
// (rate-limited) APIs that profile.js / profile-passkeys.js / profile-2fa.js
// already call; `user` (initials, 2FA flag) is loaded by injectLocals.
function profileLocals(req, res) {
  const session = req.session || {};
  const user = res.locals.user || {};
  return {
    profileInitials: profileInitials(user.display_name || user.username),
    sessionAuthMethod: ['password', 'totp', 'passkey', 'oidc'].includes(session.authMethod) ? session.authMethod : null,
    sessionAuthAt: Number(session.authAt) || null,
  };
}

// String prefixes the settings page hands to its scripts (settings.njk island
// data-prefixes must list the same ones).
const SETTINGS_I18N_PREFIXES = ['st.', 'settings.', 'offsite.', 'premig.', 'autoupdate.', 'autobackup.', 'updatesh.', 'client_policy.',
  'client_updates.', 'tags.', 'peer_groups.', 'license.', 'common.', 'security.lockout.', 'error.settings.',
  'error.webhooks.', 'error.peer_groups.', 'error.client_policy.', 'error.client_updates.', 'error.wireguard.', 'plugins.', 'assistant.ui.', 'ai.'];

// "Name im VPN" with the device (Peers, Gateways — public/js/vpn-names.js):
// the zones and the reserved names as one JSON island
// (partials/vpn-names-data.njk). Its strings (vn.*) travel in the string
// island of the page (PEERS_I18N_PREFIXES / GWIZ_I18N_PREFIXES).
function vpnNamesIsland() {
  let data = { primary: 'gc.internal', legacy: 'gc.internal', custom: false, licensed: false, reserved: [] };
  try {
    const s = require('../services/vpnNames').current();
    data = {
      primary: s.primary, legacy: s.legacy, custom: s.custom,
      licensed: require('../services/license').hasFeature('internal_dns'),
      reserved: Array.from(require('../services/dns').RESERVED_HOSTNAMES),
    };
  } catch (err) { logger.debug({ err: err.message }, 'vpn names for the page unavailable'); }
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

// Strings of the Peers page (peers.njk island data-prefixes must list the same ones).
const PEERS_I18N_PREFIXES = ['pl.', 'peer_groups.', 'common.', 'vn.'];

const pages = [
  { path: '/dashboard', template: 'dashboard', titleKey: 'nav.dashboard' },
  { path: '/peers', template: 'peers', titleKey: 'nav.peers' },
  // Domain zones page (docs/feature-domain-zones.md); the sidebar item stays 'routes'.
  { path: '/routes', template: 'zones', nav: 'routes', titleKey: 'nav.routes' },
  { path: '/certificates', template: 'certificates', titleKey: 'nav.certificates' },
  // Web Application Firewall (docs/feature-waf.md); licensed only — the sidebar
  // item needs license.features.waf, the page renders a locked notice without it.
  { path: '/waf', template: 'waf', titleKey: 'nav.waf' },
  // Sicherheits-Check + "Was ist öffentlich?" (docs/feature-release-b.md §1/§10),
  // no licence gate; the sidebar item (activeNav 'security') comes from strand B4.
  { path: '/security', template: 'security', titleKey: 'security.page_title' },
  { path: '/logs', template: 'logs', titleKey: 'nav.logs' },
  // Support bundles of every device: list + viewer (docs/feature-support-bundle.md).
  { path: '/support-bundles', template: 'support-bundles', titleKey: 'nav.support_bundles' },
  // Notification centre (docs/feature-notification-center.md, "Portal und
  // Admin-Oberfläche"): five tabs, all data from /api/v1/notify/* at runtime.
  { path: '/notifications', template: 'notifications', titleKey: 'nav.notifications' },
  // Plans of the AI assistant that wait for a decision (docs/feature-ki-assistent-plaene.md);
  // ?plan=<id> only shows one, the data come from /api/v1/assistant/plans.
  { path: '/approvals', template: 'approvals', titleKey: 'nav.approvals' },
  { path: '/profile', template: 'profile', titleKey: 'profile.title', member: true },
  // Settings: the start page /settings and one address per section
  // (/settings/<section>, settingsTarget below); the plugin area
  // /settings/plugins is routes/plugins.js.
  { path: ['/settings', '/settings/:section'], template: 'settings', titleKey: 'nav.settings' },
  { path: '/users', template: 'users', titleKey: 'nav.users' },
  // Person groups (docs/groups.md): tree + detail, data from /api/v1/groups.
  { path: '/groups', template: 'groups', titleKey: 'nav.groups' },
  // Directory sync (docs/groups.md "Verzeichnis-Abgleich und Anmeldung"): data from /api/v1/directories.
  { path: '/directory', template: 'directory', titleKey: 'nav.directory' },
  { path: '/gateways', template: 'gateways', titleKey: 'nav.gateways' },
  // A Linux computer shows a code (docs/feature-linux-pairing.md): type it, look, confirm. Opened by the QR code of the computer.
  { path: '/rechner-verbinden', template: 'linux-pair', nav: 'linux-pair', titleKey: 'lp.title' },
];

// The gateway pools live on the gateways page (groups in the fleet, the pool
// page #pool/<id>, public/js/gateway-pools-ui.js): old links to the former
// page /gateway-pools land there.
router.get('/gateway-pools', requireAuth, (req, res) => res.redirect('/gateways'));

// The page "Interner DNS" is gone: the name is shown with the device (Peers,
// Gateways), the zone and the state of the names live in the settings.
router.get('/dns', requireAuth, (req, res) => res.redirect('/settings/netzwerk#card-vpn-names'));

// Former built-in pages, now first-party plugins (docs/plugins.md "Built-in
// data import"): old bookmarks lead to the plugin's page when it is
// installed, otherwise to Settings → Plugins (legacy.movedPage).
const MOVED_PAGES = [
  ['/smarthome', 'gatecontrol-smarthome', ''],
  ['/smarthome/rules', 'gatecontrol-smarthome', '/rules'],
  ['/midea', 'gatecontrol-midea', ''],
  ['/skoda', 'gatecontrol-skoda', ''],
  // Remote Desktops → „Fernzugriff“ (docs/feature-remote-access.md "Remote Desktops removed"); the
  // browser session page of an old route /rdp/:id/session goes the same way (below)
  ['/rdp', 'gatecontrol-remote', ''],
];
// apiLimiter like /me: the handler checks the role and reads the plugin registry.
for (const [path, pluginId, sub] of MOVED_PAGES) {
  router.get(path, apiLimiter, requireAuth, (req, res) => {
    if (!res.locals.user || res.locals.user.role !== 'admin') return res.redirect('/profile');
    res.redirect(require('../services/plugins/legacy').movedPage(pluginId, sub));
  });
}

// Notification centre page: notify.* plus the common strings its script reads
// (notifications.njk island data-prefixes must list the same ones).
const NOTIFY_I18N_PREFIXES = ['notify.', 'common.'];

// Logs & Monitoring (logs.js): its strings as one JSON island (logs.njk
// data-prefixes must list the same ones).
const LOGS_I18N_PREFIXES = ['lg.', 'common.'];

// Support-Pakete page (support-inbox.js): its strings as one JSON island
// (support-bundles.njk data-prefixes must list the same ones).
const SB_I18N_PREFIXES = ['support_bundles.', 'common.'];

// Gateway page + assistant "Gateway hinzufügen" (gateway-wizard.js).
const GWIZ_I18N_PREFIXES = ['gwiz.', 'gwe.', 'gwn.', 'gwh.', 'gwhp.', 'gwp.', 'gwr.', 'gwl.', 'gwu.', 'gpc.', 'gdh.', 'ghf.', 'gfb.', 'gwd.', 'gateway_pools.', 'common.', 'vn.'];

// Strings the users list and the user profile hand to users.js (one JSON
// island on both pages, like the settings page; up.* for the profile).
const USERS_I18N_PREFIXES = ['us.', 'users.mb.', 'error.users.', 'error.tokens.', 'error.enrollment.', 'enrollment.', 'common.', 'passkey.error_not_found', 'up.', 'avatar.', 'myprofile.kind.', 'myprofile.state.', 'myprofile.vis.'];

// Strings of the groups page (groups.js).
const GROUPS_I18N_PREFIXES = ['grp.', 'error.groups.', 'common.', 'avatar.'];

// Strings of the directory page (directory.js).
const DIRECTORY_I18N_PREFIXES = ['dir.', 'error.directory.', 'common.'];

// Strings of the page „Rechner verbinden“ (linux-pair.js).
const LINUX_PAIR_I18N_PREFIXES = ['lp.'];

// Tabs of the user profile (/users/:id?tab=…). The users list had the same
// five in its side panel; old links /users?user=ID&tab=X lead to the profile.
const PROFILE_TABS = ['overview', 'access', 'see', 'security', 'activity'];
function profileTab(v) { return PROFILE_TABS.includes(v) ? v : 'overview'; }

// Settings addresses (public/js/settings-ui.js has the same rules for the
// browser: sectionPath, sectionFromPath, resolveLocation).
const settingsUI = require('../../public/js/settings-ui');
const PLUGIN_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/**
 * Which settings page a request asks for → { section } to render,
 * { redirect } for old addresses (?tab=…, ?plugin=…, /settings/uebersicht,
 * /settings/<old tab name>) or { notFound }.
 */
function settingsTarget(req) {
  const known = settingsUI.SECTIONS;
  const q = req.query || {};
  const param = req.params && req.params.section;
  if (!param) {
    // ?install=<id> / ?plugin=<id> (dashboard notices, old links) → the plugin area
    const install = typeof q.install === 'string' && PLUGIN_ID_RE.test(q.install) ? q.install : null;
    const plugin = typeof q.plugin === 'string' && PLUGIN_ID_RE.test(q.plugin) ? q.plugin : null;
    if (install) return { redirect: `/settings/plugins/catalog/${install}` };
    if (plugin) return { redirect: `/settings/plugins/manage/${plugin}` };
    if (typeof q.tab === 'string') {
      const r = settingsUI.resolveLocation({ hash: '', search: `?tab=${encodeURIComponent(q.tab)}` }, { known });
      return { redirect: r ? settingsUI.sectionPath(r.section) : '/settings' };
    }
    return { section: 'start' };
  }
  const id = String(param);
  if (id === 'start') return { redirect: '/settings' };
  if (known.includes(id) && id !== 'plugins') return { section: id };
  const section = settingsUI.sectionFromPath(`/settings/${id}`, known);
  if (section) return { redirect: settingsUI.sectionPath(section) };
  // the Pi-hole integration is gone: its old address leads to the start page
  if (id === 'pihole') return { redirect: '/settings' };
  return { notFound: true };
}

/** The portal link of the member navigation (null when the portal is off). */
function portalLink() {
  try {
    const portalConfig = require('../services/portalConfig');
    if (!portalConfig().enabled) return null;
    // the name every device resolves, or home.<zone> when the admin chose it (portalConfig linkHost)
    return `https://${portalConfig.effectivePortalHost().linkHost}`;
  } catch { return null; }
}

pages.forEach(({ path, template, nav, titleKey, member }) => {
  router.get(path, adminPageLimiter, requireAuth, (req, res) => {
    const activeNav = nav || template;
    const extraLocals = {};
    const isAdmin = !!(res.locals.user && res.locals.user.role === 'admin');

    // Every admin page is made of admin API reads only (each /api/v1 call of
    // a session without the admin role answers 403): a member gets "Konto &
    // Sicherheit" instead of a shell of failing requests (their own area is
    // the portal). The role comes from injectLocals (res.locals.user).
    if (!member && !isAdmin) {
      return res.redirect('/profile');
    }
    if (template === 'settings') {
      const target = settingsTarget(req);
      if (target.redirect) return res.redirect(302, target.redirect);
      if (target.notFound) return res.status(404).render(`${res.locals.theme}/pages/404.njk`, { title: '404' });
      extraLocals.stSection = target.section;
      if (target.section !== 'start') {
        extraLocals.title = `${res.locals.t('nav.settings')} / ${res.locals.t('st.nav.' + target.section)}`;
      }
    }
    // Upgrade notice (dashboard, Settings → Plugins): built-in data of a
    // former integration whose plugin is not installed yet — or, for
    // Remote Desktops, installed but the old rows not taken over yet.
    if (template === 'dashboard' || template === 'settings') {
      try { extraLocals.builtinMoved = require('../services/plugins/legacy').pendingMoves(); } catch { extraLocals.builtinMoved = []; }
    }
    // Settings → Updates → "update.sh auf dem Host": the fixed link of the newest update.sh at
    // the update source (services/delivery.js) — only copied by a button, never shown
    if (template === 'settings') {
      const delivery = require('../services/delivery');
      extraLocals.updateShUrl = delivery.latestFileUrl(delivery.PRODUCTS.server, 'update.sh');
    }
    // Settings → VPN & Netzwerk → "Namen im VPN": the legacy zone for the labels
    if (template === 'settings') {
      try { extraLocals.vpnLegacyZone = require('../services/vpnNames').legacyZone(); } catch { extraLocals.vpnLegacyZone = 'gc.internal'; }
    }
    // Peers / Gateways: the name of a device in the VPN (public/js/vpn-names.js)
    if (template === 'peers' || template === 'gateways') {
      extraLocals.vpnNamesJson = vpnNamesIsland();
    }
    // Settings → Plugins: the "Offizielle Plugins" card (GC_PLUGIN_CATALOG=off hides it)
    if (template === 'settings') {
      try { extraLocals.pluginCatalog = require('../services/plugins/catalog').enabled(); } catch { extraLocals.pluginCatalog = false; }
    }
    if (!isAdmin) extraLocals.portalUrl = portalLink();
    // Profil: the further fields of the user profile live on "Mein Profil" in the portal (docs/feature-user-profile.md)
    if (template === 'profile') { const pl = portalLink(); extraLocals.profilePortalUrl = pl ? `${pl}/portal#profil` : null; }

    // Peers / Clients (peers.js, docs/feature-peers-page.md): its strings as
    // one JSON island — peers.njk data-prefixes must list the same ones.
    if (template === 'peers') {
      extraLocals.plI18n = JSON.stringify(stringsWithPrefix(req.language || res.locals.language, PEERS_I18N_PREFIXES))
        .replace(/</g, '\\u003c');
    }
    // Peers / Support-Pakete: retention of support bundles for the hint.
    if (template === 'peers' || template === 'support-bundles') {
      extraLocals.supportRetention = {
        days: config.supportBundles.maxAgeDays,
        keep: config.supportBundles.keepPerPeer,
      };
    }
    if (template === 'logs') {
      extraLocals.logsI18n = JSON.stringify(stringsWithPrefix(req.language || res.locals.language, LOGS_I18N_PREFIXES))
        .replace(/</g, '\\u003c');
      try { extraLocals.logsLicenceExport = require('../services/license').hasFeature('log_export'); } catch { extraLocals.logsLicenceExport = false; }
      try { extraLocals.diskHint = require('../services/diskHealth').hint(); } catch { extraLocals.diskHint = null; }
    }
    // Gateway assistant (gateway-wizard.js, docs/feature-gateway-wizard.md):
    // gateways.njk island data-prefixes must list the same ones.
    if (template === 'gateways') {
      extraLocals.gwizI18n = JSON.stringify(stringsWithPrefix(req.language || res.locals.language, GWIZ_I18N_PREFIXES))
        .replace(/</g, '\\u003c');
      // "Anleitung" links of the page and the assistant: topic → heading of the
      // handbook inside the app (#gw/<id>/handbook/<anchor>, gateway-docs.js)
      try {
        extraLocals.gwHandbookTopics = JSON.stringify(require('../services/gatewayHandbook').topicAnchors(req.language || res.locals.language))
          .replace(/</g, '\\u003c');
      } catch { extraLocals.gwHandbookTopics = '{}'; }
    }
    if (template === 'support-bundles') {
      extraLocals.sbI18n = JSON.stringify(stringsWithPrefix(req.language || res.locals.language, SB_I18N_PREFIXES))
        .replace(/</g, '\\u003c');
    }

    // "Wer darf zugreifen?" picker of the route editor
    // (access-picker.js, partials/access-i18n.njk).
    if (template === 'zones') {
      extraLocals.accessI18n = JSON.stringify(stringsWithPrefix(req.language || res.locals.language, ['acc.']))
        .replace(/</g, '\\u003c');
    }

    if (template === 'zones') {
      try {
        extraLocals.gatewayPools = require('../services/gatewayPool').listPools();
      } catch { extraLocals.gatewayPools = []; }
      try {
        extraLocals.l4BlockedPorts = require('../../config/default').l4.blockedPorts;
      } catch { extraLocals.l4BlockedPorts = []; }
    }

    if (template === 'notifications') {
      extraLocals.notifyI18n = JSON.stringify(stringsWithPrefix(req.language || res.locals.language, NOTIFY_I18N_PREFIXES))
        .replace(/</g, '\\u003c');
      // Licence of the Pro parts (own recipients, "Nachricht senden", plugin
      // topics); the rules API repeats it as `pro` and wins once loaded.
      extraLocals.notifyPro = hasFeature('email_alerts');
      // Events whose e-mail stays free without that licence (CATALOGUE `free`).
      try {
        extraLocals.notifyFree = JSON.stringify(require('../services/notifications').CATALOGUE
          .flatMap((g) => g.events.filter((e) => e.free).map((e) => e.id))).replace(/</g, '\\u003c');
      } catch { extraLocals.notifyFree = '[]'; }
    }

    if (template === 'users') {
      // The side panel became the profile page: /users?user=ID&tab=X → /users/ID?tab=X.
      const legacyId = positiveId(req.query && req.query.user);
      if (legacyId) {
        const tab = profileTab(req.query.tab);
        return res.redirect(`/users/${legacyId}${tab === 'overview' ? '' : `?tab=${tab}`}`);
      }
      extraLocals.usersI18n = JSON.stringify(stringsWithPrefix(req.language || res.locals.language, USERS_I18N_PREFIXES))
        .replace(/</g, '\\u003c');
    }

    // Groups page (public/js/groups.js): its strings as one JSON island
    // (groups.njk data-prefixes must list the same ones).
    if (template === 'directory') {
      extraLocals.directoryI18n = JSON.stringify(stringsWithPrefix(req.language || res.locals.language, DIRECTORY_I18N_PREFIXES))
        .replace(/</g, '\\u003c');
    }

    if (template === 'linux-pair') {
      extraLocals.lpI18n = JSON.stringify(stringsWithPrefix(req.language || res.locals.language, LINUX_PAIR_I18N_PREFIXES)).replace(/</g, '\\u003c');
    }

    if (template === 'groups') {
      extraLocals.groupsI18n = JSON.stringify(stringsWithPrefix(req.language || res.locals.language, GROUPS_I18N_PREFIXES))
        .replace(/</g, '\\u003c');
    }

    // Profile: `?setup2fa=1` is where the require_2fa policy sends admins
    // without a second factor — the 2FA card opens its setup right away.
    if (template === 'profile') {
      extraLocals.setup2fa = req.query && req.query.setup2fa === '1';
      // Portal PIN section (profile-pin.js) and profile picture / favourite
      // colour (avatar-edit.js, docs/feature-avatars.md): their strings as one JSON island.
      extraLocals.pfPinI18n = JSON.stringify(stringsWithPrefix(req.language || res.locals.language, ['profile.pin.', 'common.error', 'avatar.']))
        .replace(/</g, '\\u003c');
      Object.assign(extraLocals, profileLocals(req, res));
    }


    // Settings page: every value comes from the settings APIs (no DB read
    // here). Server-rendered: the notification event catalogue (static, for
    // the event matrix and the webhook dialog) and the page's strings as one
    // JSON island (st.* plus the prefixes its helper scripts read).
    if (template === 'settings') {
      extraLocals.notifyCatalogue = JSON.stringify(require('../services/notifications').CATALOGUE.map((g) => ({
        id: g.id, events: g.events.map((e) => ({ id: e.id, types: e.types, free: !!e.free })),
      }))).replace(/</g, '\\u003c');
      extraLocals.settingsI18n = JSON.stringify(stringsWithPrefix(req.language || res.locals.language, SETTINGS_I18N_PREFIXES))
        .replace(/</g, '\\u003c');
    }

    // Dashboard-only: gateways that need re-pairing after master-key rotation
    if (template === 'dashboard') {
      // "Plugins brauchen deine Hilfe": open Einrichtungshinweise (plugin.json setupNotices)
      try { extraLocals.pluginSetup = isAdmin ? require('../services/plugins/setupNotices').summary(res.locals.language === 'en' ? 'en' : 'de') : []; } catch { extraLocals.pluginSetup = []; }
      // "Die Pi-hole-Anbindung wurde entfernt" — only where Pi-hole was set up, until an administrator closes it
      try { extraLocals.piholeRemoved = isAdmin ? require('../services/piholeRemoval').notice() : null; } catch { extraLocals.piholeRemoved = null; }
      // DNS protection of the VPN devices: fell back / suspended for everybody (services/vpnDns.js; null without the plugin)
      try { extraLocals.vpnDnsNotice = isAdmin ? JSON.stringify(require('../services/vpnDns').notice()).replace(/</g, '\\u003c') : 'null'; } catch { extraLocals.vpnDnsNotice = 'null'; }
      try {
        const { getDb } = require('../db/connection');
        extraLocals.needs_repair_gateways = getDb().prepare(`
          SELECT p.id, p.name FROM peers p JOIN gateway_meta gm ON gm.peer_id=p.id
          WHERE gm.needs_repair=1 AND p.enabled=1
        `).all();
      } catch { extraLocals.needs_repair_gateways = []; }
      // All dashboard.* / problems.* strings for dashboard.js as one JSON
      // island (strings from the locale files only; `<` escaped so the
      // island can never close its <script> element).
      extraLocals.dashI18n = JSON.stringify(stringsWithPrefix(req.language || res.locals.language, ['dashboard.', 'problems.']))
        .replace(/</g, '\\u003c');
    }

    res.render(`${res.locals.theme}/pages/${template}.njk`, {
      title: res.locals.t(titleKey),
      activeNav,
      ...extraLocals,
    });
  });
});

// "Mein Bereich" moved into the portal (tab "Meine Geräte"): /me sends a
// signed-in account there, or to "Konto & Sicherheit" when the portal is off.
// The target is the configured portal host — never request data.
router.get('/me', apiLimiter, requireAuth, (req, res) => res.redirect(portalLink() || '/profile'));

// ─── User profile + device page (docs/feature-device-location.md) ─────────
// Admin-only like the users page; apiLimiter (before requireAuth, as for /me)
// for the explicit role lookup. Data comes from the
// users API (/api/v1/users/:id…), the pages only carry ids + strings. The
// profile runs users.js (USERS_I18N_PREFIXES), the device page
// user-device.js (PROFILE_I18N_PREFIXES).
const PROFILE_I18N_PREFIXES = ['up.', 'us.role.', 'common.', 'error.users.'];

function adminOrRedirect(req, res) {
  const actor = require('../services/users').getById(req.session?.userId);
  if (!actor || actor.role !== 'admin') { res.redirect('/profile'); return false; }
  return true;
}

function positiveId(v) {
  const n = Number.parseInt(v, 10);
  return Number.isSafeInteger(n) && n > 0 && String(n) === String(v) ? n : null;
}

function profileI18n(req, res) {
  return JSON.stringify(stringsWithPrefix(req.language || res.locals.language, PROFILE_I18N_PREFIXES)).replace(/</g, '\\u003c');
}

router.get('/users/:id', apiLimiter, requireAuth, (req, res) => {
  if (!adminOrRedirect(req, res)) return undefined;
  const id = positiveId(req.params.id);
  const target = id && require('../services/users').getById(id);
  if (!target) return res.redirect('/users');
  const name = target.display_name || target.username;
  return res.render(`${res.locals.theme}/pages/user-profile.njk`, {
    title: res.locals.t('up.title'),
    activeNav: 'users',
    profileUserId: id,
    profileName: name,
    // "Was sieht <Vorname>?" — the same first word users.js uses.
    profileFirstName: String(name).split(/\s+/)[0],
    profileTab: profileTab(req.query && req.query.tab),
    usersI18n: JSON.stringify(stringsWithPrefix(req.language || res.locals.language, USERS_I18N_PREFIXES)).replace(/</g, '\\u003c'),
  });
});

router.get('/users/:id/devices/:peerId', apiLimiter, requireAuth, (req, res) => {
  if (!adminOrRedirect(req, res)) return undefined;
  const id = positiveId(req.params.id);
  const peerId = positiveId(req.params.peerId);
  const target = id && require('../services/users').getById(id);
  if (!target) return res.redirect('/users');
  if (!peerId || !require('../services/userDevices').belongsTo(id, peerId)) return res.redirect(`/users/${id}`);
  // Map tiles: only this page may load images from OpenStreetMap.
  const csp = res.getHeader('Content-Security-Policy');
  if (typeof csp === 'string') {
    res.setHeader('Content-Security-Policy', csp.replace(/img-src ([^;]*)/, 'img-src $1 https://tile.openstreetmap.org'));
  }
  return res.render(`${res.locals.theme}/pages/user-device.njk`, {
    title: res.locals.t('up.device.title'),
    activeNav: 'users',
    profileUserId: id,
    profilePeerId: peerId,
    profileName: target.display_name || target.username,
    profileI18n: profileI18n(req, res),
  });
});

// MCP access: one computer, one request, access for a while (docs/feature-mcp.md „Oberfläche“), below its section of the
// settings. It leads to confirmations, so no page may show it inside itself.
const MCP_HOME = '/settings/mcp';
const CLAUDE_I18N_PREFIXES = ['mcp.ui.', 'mcp.area.', 'mcp.ask.', 'mcp.line.', 'mcp.word.', 'mcp.warn.', 'mcp.did.', 'mcp.fn.', 'mcp.cloud.'];
function claudePage(req, res, { peer = null, request = null, time = null, connect = null, cloud = false }) {
  const csp = res.getHeader('Content-Security-Policy');
  if (typeof csp === 'string') res.setHeader('Content-Security-Policy', csp.replace(/frame-ancestors [^;]*/, "frame-ancestors 'none'"));
  res.setHeader('X-Frame-Options', 'DENY');
  return res.render(`${res.locals.theme}/pages/claude-code.njk`, {
    title: `${res.locals.t('nav.settings')} / ${res.locals.t('st.nav.mcp')}`, activeNav: 'settings', claudePeer: peer, claudeRequest: request, claudeTimePage: time, claudeConnect: connect, claudeCloud: cloud,
    claudeI18n: JSON.stringify(stringsWithPrefix(req.language || res.locals.language, CLAUDE_I18N_PREFIXES)).replace(/</g, '\\u003c'),
  });
}
router.get(`${MCP_HOME}/computers/:id`, apiLimiter, requireAuth, (req, res) => {
  if (!adminOrRedirect(req, res)) return undefined;
  const id = positiveId(req.params.id);
  const peer = id && require('../services/mcp/accesses').peer(id);
  return peer ? claudePage(req, res, { peer: { id: peer.id, name: peer.name } }) : res.redirect(MCP_HOME);
});

/** Claude in the cloud: switching it on, who is connected, what it may see (docs/feature-mcp-cloud.md „Eingang“). */
router.get(`${MCP_HOME}/cloud`, apiLimiter, requireAuth, (req, res) => (adminOrRedirect(req, res) ? claudePage(req, res, { cloud: true }) : undefined));

/** One request of Claude Code: what it wants to change, to confirm or to refuse. The page says itself when there is none. */
router.get(`${MCP_HOME}/requests/:request`, apiLimiter, requireAuth, (req, res) => {
  if (!adminOrRedirect(req, res)) return undefined;
  return require('../services/mcp/store').isRequestId(req.params.request) ? claudePage(req, res, { request: req.params.request }) : res.redirect(MCP_HOME);
});

/** Access for a while: switching it on (start), and what it changed (changes). */
router.get(`${MCP_HOME}/access/:id/:what`, apiLimiter, requireAuth, (req, res) => {
  if (!adminOrRedirect(req, res)) return undefined;
  const id = positiveId(req.params.id);
  const ok = id && ['start', 'changes'].includes(req.params.what) && require('../services/mcp/store').access(id);
  return ok ? claudePage(req, res, { time: { id, what: req.params.what } }) : res.redirect(MCP_HOME);
});

/** Claude in the cloud asks to be let in (docs/feature-mcp-cloud.md „Anmeldung“). Whatever does not fit gets the same page as what is not there. */
router.get('/oauth/authorize', mcpAuthorizeLimiter, (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  const id = require('../services/mcp/cloudSignIn').authorize(req.query);
  if (!id) return res.status(404).render(`${res.locals.theme}/pages/404.njk`, { title: '404' });
  return res.redirect(`/login?returnTo=${encodeURIComponent(`${MCP_HOME}/connect/${id}`)}`);
});
router.get(`${MCP_HOME}/connect/:ticket`, apiLimiter, requireAuth, (req, res) => {
  if (!adminOrRedirect(req, res)) return undefined;
  return require('../services/mcp/cloudSignIn').TICKET_RE.test(req.params.ticket) ? claudePage(req, res, { connect: req.params.ticket }) : res.redirect(MCP_HOME);
});

// The addresses from before, in older notices, bookmarks and logs: put together anew from their checked parts. The browser
// keeps what stands behind „#“ (the log of an access).
router.get('/peers/:id/claude', apiLimiter, requireAuth, (req, res) => {
  const id = positiveId(req.params.id);
  return res.redirect(id ? `${MCP_HOME}/computers/${id}` : MCP_HOME);
});
router.get('/claude-code', apiLimiter, requireAuth, (req, res) => res.redirect(MCP_HOME));
router.get('/claude-code/:request', apiLimiter, requireAuth, (req, res) => res.redirect(safeClaudeLink(`/claude-code/${req.params.request}`) || MCP_HOME));
router.get('/claude-code/access/:id/:what', apiLimiter, requireAuth, (req, res) => {
  const id = positiveId(req.params.id);
  return res.redirect(id && ['start', 'changes'].includes(req.params.what) ? `${MCP_HOME}/access/${id}/${req.params.what}` : MCP_HOME);
});

// The browser session page of an old Remote Desktops route: the plugin „Fernzugriff“ opens its sessions
// at /remote/session/<ref> (routes/remoteSession.js); an old bookmark leads where /rdp leads.
router.get('/rdp/:id/session', apiLimiter, requireAuth, (req, res) => {
  if (!res.locals.user || res.locals.user.role !== 'admin') return res.redirect('/profile');
  res.redirect(require('../services/plugins/legacy').movedPage('gatecontrol-remote'));
});

// ─── Public API routes (no auth required) ─────────
// Update check returns only public release info (version, download URL)
// and must work without a token so clients can discover updates before
// registering or when their token is invalid/expired.
const clientRoutes = require('./api/client');
router.use('/api/v1/client/update', apiLimiter, clientRoutes.updateRouter || Router());

// App setup-code redeem — public like the update check: the app has no token
// yet, the one-shot code is the credential. Must stay before requireAuth.
const { clientEnrollLimiter } = require('../middleware/rateLimit');
router.use('/api/v1/client/enroll', clientEnrollLimiter, require('./api/client/enroll'));

// Pairing of GateControl TV with a signed-in phone, from anywhere
// (services/clientPairing.js): start/poll public like the redeem, approve
// with the phone's device token. Each endpoint has its own limiter.
router.use('/api/v1/client/pair', require('./api/client/pair'));
// A Linux computer that shows a code (services/linuxPairing.js): public in the same way, own limiters.
router.use('/api/v1/client/linux-pair', require('./api/client/linuxPair'));

// Sign-in in the apps with the own account (docs/groups.md "Anmeldung in den
// Apps") — public like the redeem: password or the handoff after "Mit
// Microsoft anmelden" in the browser → an ordinary setup code. Each endpoint
// has its own limiter per address (middleware/rateLimit.js appSignin*).
router.use('/api/v1/client/signin', require('./api/client/signin'));

// ─── Gateway API (uses own Bearer-token auth, not admin/session auth) ──
// No apiLimiter here: it is keyed by IP and would make gateways behind the
// admin's NAT share the dashboard's bucket. The router applies its own
// per-gateway limiter after auth (and gatewayPairLimiter on /pair).
router.use('/api/v1/gateway', require('./api/gateway'));

// ─── Real-time event stream (SSE) — session-authed, bypasses apiLimiter ──
// Admin event feed: same role gate as the admin API below. Own generous
// budget for (re)connects only — one stream lives for minutes.
const { eventStreamLimiter } = require('../middleware/rateLimit');
router.get('/api/v1/events', eventStreamLimiter, requireAuth, requireAdmin, require('./api/events'));

// ─── Push stream of the apps (notification center) — token-authed SSE ──
// Like /api/v1/events before the apiLimiter (one stream lives up to an hour);
// own limiter for (re)connects after authentication, keyed by the token id.
// Token, scope `client`, machine binding and "push on" are checked by the handler.
const { pushStreamLimiter } = require('../middleware/rateLimit');
router.get('/api/v1/client/push', requireAuth, pushStreamLimiter, require('../services/household').adoptOnRequest, require('./api/client/push').stream);

// ─── Plugins in the apps (docs/plugins.md "App") — token-authed ──
// Before the apiLimiter: an app syncing with a plugin would exhaust the
// general budget (GC_RATE_LIMIT_API per 15 minutes); the router has its own
// limiter per token (240 per minute). Token, scope `client`/`full-access` and
// machine binding are checked by the handlers.
router.use('/api/v1/client/plugins', requireAuth, require('../services/household').adoptOnRequest, require('../services/householdSignin').sessionOnRequest, require('./api/client/plugins'));

// ─── Files of SSH devices in the apps (docs/feature-ssh-files.md „In den Apps“) — token-authed ──
// Before the apiLimiter as well: a folder of small files is three requests each. Its own limiter per token.
router.use('/api/v1/client/remote/files', requireAuth, require('../middleware/rateLimit').remoteFilesAppLimiter, require('../services/household').adoptOnRequest, require('./api/client/remoteFiles'));

// ─── Portal API (source-IP identity + portal/web session) ───────
const portalIdentity = require('../middleware/portalIdentity');
const portalOwner = require('../middleware/portalOwner');
const { portalApiLimiter } = require('../middleware/rateLimit');
router.use('/api/v1/portal', portalIdentity, portalApiLimiter, portalOwner, require('./api/portal'));

// ─── Joining a person group with an invitation link (docs/groups.md) ──
// Signed-in people only (web or portal session); not behind the portal's
// "enabled" switch, so the link also works on the web UI host.
const groupJoin = require('./groupJoin');
const { portalPageLimiter, gatewaySshLimiter, remoteFilesLimiter } = require('../middleware/rateLimit');
router.get('/portal/groups/join/:token', portalPageLimiter, portalIdentity, portalOwner, groupJoin.page);
router.post('/portal/groups/join/:token', portalPageLimiter, csrfProtection, portalIdentity, portalOwner, groupJoin.accept);

// ─── Session page of gc.remote (docs/plugins.md "Remote access") ──
// The person the plugin named, signed in (web or portal session); the ticket
// binds itself to the browser session that opens it first.
const remoteSession = require('./remoteSession');
router.get('/remote/session/:ref', portalPageLimiter, portalIdentity, portalOwner, remoteSession.page);
router.post('/remote/session/:ref/token', portalPageLimiter, csrfProtection, portalIdentity, portalOwner, remoteSession.token);
router.get('/remote/session/:ref/recording', portalPageLimiter, portalIdentity, portalOwner, remoteSession.recording);
// its file area (docs/feature-ssh-files.md); act and part bring the CSRF check with them
router.post('/remote/session/:ref/files/do', remoteFilesLimiter, portalIdentity, portalOwner, remoteSession.files.act);
router.put('/remote/session/:ref/files/upload/:id', remoteFilesLimiter, portalIdentity, portalOwner, remoteSession.files.part);
router.get('/remote/session/:ref/files/download/:key', remoteFilesLimiter, portalIdentity, portalOwner, remoteSession.files.download);
// a gateway opened from the plugin „Fernzugriff“: the fresh confirmation on the session page (gc.remote version 11)
router.post('/remote/session/:ref/reauth', gatewaySshLimiter, csrfProtection, portalIdentity, portalOwner, remoteSession.reauth);
router.post('/remote/session/:ref/confirm', gatewaySshLimiter, csrfProtection, portalIdentity, portalOwner, remoteSession.confirm);

// ─── Portal pages: /portal, /auto (login link of the apps), "Wer bist du?" ──
router.use(require('./portal'));

// ─── CON10ER integration (docs/feature-con10er-integration.md) ──
// Own token authentication (scope `integration`, bound to one installation)
// and the contract's error format — before the generic /api/v1 router.
// Own rate limits (middleware/rateLimit.js integration*): per installation, not per IP.
router.use('/api/v1/integrations/con10er', require('./api/integrationsCon10er'));

// ─── API routes ────────────────────────────────────
router.use('/api/v1', requireAuth, apiLimiter, assistantLimiter, assistantBrakeLimiter, require('./api'));

module.exports = router;
