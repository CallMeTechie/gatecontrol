'use strict';

const config = require('../../config/default');
const { getDb } = require('../db/connection');

// Aurora is the only theme (docs/feature-aurora-only.md): neither users.theme,
// the default_theme setting nor GC_DEFAULT_THEME select a template set any more.
const THEME = 'aurora';

/**
 * AI assistant: `assistant` ({ enabled, activeRunId }) while it is switched on,
 * else null; its strings also on the settings page, where it is switched on, and
 * on „Freigaben“, whose plans can be read while it is off.
 */
const ASSISTANT_I18N_PREFIXES = ['assistant.ui.', 'assistant.effort.', 'assistant.tool.', 'assistant.sent.', 'assistant.plan.tainted'];
function assistantLocals(userId, lang, path) {
  let state = null;
  try { state = require('../services/assistant').pageState(userId); } catch { state = null; }
  const assistant = state && state.enabled ? state : null;
  // the menu entry „Freigaben“: while plans can be made or something is watched — and as long as there are plans, observations, orders
  // or weekly reports, also with the assistant off (undoing, reading and deleting go on). Its number counts plans only.
  const approvals = state && (state.openPlans !== undefined || state.hasPlans === true || state.openObservations !== undefined || state.hasWatchData === true) ? { open: state.openPlans || 0 } : null;
  if (!assistant && !path.startsWith('/settings') && path !== '/approvals') return { assistant, approvals };
  const strings = require('./i18n').stringsWithPrefix(lang === 'en' ? 'en' : 'de', ASSISTANT_I18N_PREFIXES);
  return { assistant, approvals, assistantI18n: JSON.stringify(strings).replace(/</g, '\\u003c') };
}

function injectLocals(req, res, next) {
  // App config available in all templates
  res.locals.appName = config.app.name;
  res.locals.appVersion = require('../../package.json').version;
  res.locals.baseUrl = config.app.baseUrl;
  res.locals.wgHost = config.wireguard.host;
  res.locals.wgPort = config.wireguard.port;
  res.locals.wgSubnet = config.wireguard.subnet;
  res.locals.wgGatewayIp = config.wireguard.gatewayIp;
  res.locals.wgInterface = config.wireguard.interface;
  res.locals.wgDns = config.wireguard.dns.join(',');
  res.locals.currentPath = req.path;
  res.locals.theme = THEME;

  // User info and sidebar badge counts if authenticated
  if (req.session && req.session.userId) {
    const db = getDb();
    const user = db.prepare('SELECT id, username, display_name, role, language, totp_enabled FROM users WHERE id = ?')
      .get(req.session.userId);
    if (user) {
      res.locals.user = user;
      if (user.language) {
        req.session.language = user.language;
      }
      // Topbar button: profile picture or initials on the favourite colour
      // (docs/feature-avatars.md). Pages only.
      res.locals.userLook = null;
      if (!req.path.startsWith('/api/')) {
        try { res.locals.userLook = require('../services/avatars').info(user.id); } catch { res.locals.userLook = null; }
      }
    }

    try {
      // Sidebar "Peers / Clients": active devices only — gateways have their own page and badge.
      const peerRow = db.prepare("SELECT COUNT(*) as c FROM peers WHERE enabled = 1 AND peer_type != 'gateway'").get();
      const routeRow = db.prepare('SELECT COUNT(*) as c FROM routes WHERE enabled = 1').get();
      const httpRouteRow = db.prepare("SELECT COUNT(*) as c FROM routes WHERE enabled = 1 AND (route_type = 'http' OR route_type IS NULL)").get();
      const l4RouteRow = db.prepare("SELECT COUNT(*) as c FROM routes WHERE enabled = 1 AND route_type = 'l4'").get();
      res.locals.peerCount = peerRow ? peerRow.c : 0;
      res.locals.routeCount = routeRow ? routeRow.c : 0;
      res.locals.httpRouteCount = httpRouteRow ? httpRouteRow.c : 0;
      res.locals.l4RouteCount = l4RouteRow ? l4RouteRow.c : 0;

      const groupRow = db.prepare('SELECT COUNT(*) as c FROM peer_groups').get();
      res.locals.peerGroupCount = groupRow ? groupRow.c : 0;
      // Sidebar group "Integrationen" (docs/plugins.md): installed plugins
      // with a nav entry, switched-off ones greyed. Pages only, never for API calls.
      res.locals.pluginNav = [];
      res.locals.pluginBadge = 0;
      res.locals.mcpOpen = 0;
      res.locals.notifyQueued = 0;
      res.locals.supportUnviewed = 0;
      res.locals.gatewaysOffline = 0;
      if (user && user.role === 'admin' && !req.path.startsWith('/api/')) {
        const lang = req.session.language || user.language;
        res.locals.pluginNav = require('../services/plugins').navEntries(lang === 'en' ? 'en' : 'de');
        // "Plugins" badge: plugins that are stopped by a problem or crashed, plus
        // the updates in the cached catalogue (never a catalogue fetch here)
        try { res.locals.pluginBadge = require('../services/plugins').attentionCount(); } catch { res.locals.pluginBadge = 0; }
        // "Benachrichtigungen" badge: messages waiting for offline devices (cached count).
        try { res.locals.notifyQueued = require('../services/notify/admin').queuedBadge(); } catch { res.locals.notifyQueued = 0; }
        // „MCP-Zugang“ in the settings (docs/feature-mcp.md): requests that wait for a person, and the band on every
        // page while Claude works without asking (public/js/claude-band.js)
        try {
          const mcp = require('../services/mcp');
          const used = require('../services/mcp/accesses').licensed() && mcp.computers().length > 0;
          res.locals.mcpOpen = used ? mcp.waiting().length : 0;
          res.locals.claudeTime = used ? JSON.stringify(mcp.runningFull()) : null;
        } catch { res.locals.mcpOpen = 0; res.locals.claudeTime = null; }
        // "Support-Pakete" badge: bundles no admin opened yet.
        res.locals.supportUnviewed = require('../services/supportBundles').unviewedCount();
        // AI assistant (docs/feature-ki-assistent.md): its sidebar and button are part of
        // the page only while it is switched on, so a server without it is asked nothing.
        Object.assign(res.locals, assistantLocals(user.id, lang, req.path));
        // "Gateways" badge: gateways that are offline right now (same rule as
        // the dashboard problem "Gateway offline").
        try { res.locals.gatewaysOffline = require('../services/dashboardProblems').offlineGateways(db).length; } catch { res.locals.gatewaysOffline = 0; }
      }
    } catch {
      res.locals.peerCount = 0;
      res.locals.routeCount = 0;
      res.locals.httpRouteCount = 0;
      res.locals.l4RouteCount = 0;
      res.locals.peerGroupCount = 0;
      res.locals.pluginNav = [];
      res.locals.notifyQueued = 0;
      res.locals.supportUnviewed = 0;
      res.locals.gatewaysOffline = 0;
    }
  }

  // Flash messages — only mutate the session when there's actually
  // something to consume. The previous unconditional
  // `req.session.flash = {}` modified every session object on every
  // request, which defeats `saveUninitialized: false` and turned every
  // anon bot probe into a 24h sessions-table row (~11.5k anon rows in
  // 24 h observed). Pair this with the lazy-mint behaviour in
  // injectCsrfToken so an anon visitor's session is only persisted
  // when something genuinely needs to live across requests.
  if (req.session) {
    if (req.session.flash) {
      res.locals.flash = req.session.flash;
      req.session.flash = {};
    } else {
      res.locals.flash = {};
    }
  }

  next();
}

function setFlash(req, type, message) {
  if (!req.session.flash) req.session.flash = {};
  req.session.flash[type] = message;
}

module.exports = { injectLocals, setFlash, THEME };
