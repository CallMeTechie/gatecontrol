'use strict';

const crypto = require('node:crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const path = require('node:path');
const helmet = require('helmet');
const session = require('express-session');
const nunjucks = require('nunjucks');
const config = require('../config/default');
const SQLiteStore = require('./middleware/sessionStore');
const { i18nMiddleware, loadLocales } = require('./middleware/i18n');
const { injectLocals, THEME } = require('./middleware/locals');
const { injectCsrfToken } = require('./middleware/csrf');
const logger = require('./utils/logger');

function createApp() {
  const app = express();

  // ─── Trust proxy (behind Caddy) ───────────────────
  app.set('trust proxy', 'loopback');

  // ─── Event-loop watch (utils/loopStall.js): a request whose synchronous
  // part or answer (res.json / res.send) holds the thread is named in the
  // "event loop was blocked" line, open requests of that moment too ──
  const loopStall = require('./utils/loopStall');
  app.use(loopStall.httpMiddleware);

  // ─── CSP nonce generation ───────────────────────
  app.use((req, res, next) => {
    res.locals.cspNonce = crypto.randomBytes(16).toString('base64');
    next();
  });

  // ─── IP block (services/ipBlock.js): a blocked address reaches nothing ──
  app.use(require('./services/ipBlock').middleware);
  app.use(require('./middleware/rateLimit').portFailuresLimiter);

  // ─── Security headers ────────────────────────────
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // Web fonts ship with the app (public/fonts/), nothing from Google.
        styleSrcElem: ["'self'", (req, res) => `'nonce-${res.locals.cspNonce}'`],
        styleSrcAttr: ["'unsafe-inline'"],
        fontSrc: ["'self'"],
        scriptSrc: ["'self'", (req, res) => `'nonce-${res.locals.cspNonce}'`],
        imgSrc: ["'self'", "data:", "blob:"],
        connectSrc: ["'self'"],
        frameAncestors: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  }));

  // ─── Request bodies: 5 min each, media uploads longer (middleware/requestDeadline.js) ──
  app.use(require('./middleware/requestDeadline').requestDeadline);

  // ─── The name of its own for Claude in the cloud (docs/feature-mcp-cloud.md): nothing but that under it; off: as if it were not there ──
  app.use(require('./routes/mcpCloud'));

  // ─── The way in for Claude Code (docs/feature-mcp.md): VPN only, own key, own body limit; before sessions and cookies ──
  app.use('/mcp', require('./routes/mcp'));

  // ─── Body parsing ────────────────────────────────
  // Gateway companion endpoints must stay small: heartbeats, probe
  // results, etc. Reject oversized bodies BEFORE express.json runs,
  // because body-parser sets req._body=true after the first parse,
  // so a per-router express.json({ limit: '16kb' }) would be a no-op.
  // The apps' plugin API (docs/plugins.md "App") takes JSON up to 64 KB.
  app.use((req, res, next) => {
    if (!/^\/api\/v1\/client\/plugins\/[^/]+\/api\//i.test(req.path)) return next();
    const len = parseInt(req.headers['content-length'] || '0', 10);
    if (len > 64 * 1024) return res.status(413).json({ ok: false, code: 'too_large' });
    next();
  });
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/v1/gateway/')) return next();
    const len = parseInt(req.headers['content-length'] || '0', 10);
    // phase 3a: the network watch report (≤ 1024 devices), the internet quality
    // buffer (≤ 48 h), presence events; the speed test upload streams and checks
    // its own limit (services/inetq.js speedUp — never parsed, never buffered)
    if (req.path === '/api/v1/gateway/speedtest/up') return next();
    // phase 3c: a scanned page (raw, ≤ 50 MB, never parsed — services/homePrint.js storePage checks it)
    if (req.method === 'PUT' && /^\/api\/v1\/gateway\/print\/scans\/[A-Za-z0-9_-]{8,64}\/pages\/\d{1,3}$/.test(req.path)) {
      return len > 50 * 1024 * 1024 ? res.status(413).json({ ok: false, error: 'Payload too large' }) : next();
    }
    // phase 3b: the DNS filter statistics (5 minutes), the home cache report (≤ 5000 sha256 per list)
    const GATEWAY_BODY_MAX = { '/api/v1/gateway/discovery': 512 * 1024, '/api/v1/gateway/netwatch': 1024 * 1024, '/api/v1/gateway/inetq': 512 * 1024, '/api/v1/gateway/presence': 64 * 1024,
      '/api/v1/gateway/dns': 256 * 1024, '/api/v1/gateway/cache': 1024 * 1024, '/api/v1/gateway/print/devices': 256 * 1024,
      // phase 3c, step 2: up to 64 Bluetooth sensors
      '/api/v1/gateway/radio/ble': 64 * 1024,
      // „Videos umwandeln“: the state of the service with up to 240 jobs (results, ffmpeg log) and the trash
      '/api/v1/gateway/transcode/report': 1024 * 1024 };
    const MAX_GATEWAY_BODY = GATEWAY_BODY_MAX[req.path] || 16 * 1024;
    if (len > MAX_GATEWAY_BODY) {
      return res.status(413).json({ ok: false, error: 'Payload too large' });
    }
    next();
  });
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));
  // Express 5 (body-parser 2) leaves req.body undefined for a request without
  // a parsed body (GET, DELETE, no or another Content-Type); Express 4 always
  // set {}. The handlers read req.body.x without a guard, so the old default
  // stays: an empty object. Route parsers (express.raw/text, multer) still
  // replace it when they parse.
  app.use((req, res, next) => {
    if (req.body === undefined) req.body = {};
    next();
  });
  app.use(cookieParser());

  // ─── Static files (webroot) ──────────────────────
  const publicDir = path.join(__dirname, '..', 'public');
  // Web fonts live under a versioned directory (public/fonts/<version>/): a
  // new font version is a new path, so a file never changes under its URL
  // and the browser may keep it for a year without asking again.
  const fontCacheHeaders = (res, filePath) => {
    if (/[\\/]fonts[\\/]\d+\.\d+\.\d+[\\/][^\\/]+\.woff2$/.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  };
  app.use(express.static(publicDir, {
    dotfiles: 'deny',
    maxAge: process.env.NODE_ENV === 'production' ? '1d' : 0,
    setHeaders: fontCacheHeaders,
  }));
  // ─── TLS key exchange per client type (services/tlsGroups.js): counts the
  // X-Gc-Tls-Group header Caddy sets — after the static files, so a page load
  // counts once and not once per asset ──
  app.use(require('./services/tlsGroups').middleware);
  // ─── Set-up script of the Linux agent (public, no session) ──
  app.use(require('./routes/agentScript'));
  // Same files under /route-auth/static/* so the route-auth login page
  // can load its CSS/JS assets via a unique prefix that Caddy can
  // safely intercept on proxied domains (speedport.foo etc.) without
  // colliding with the upstream application's own /css, /js paths.
  app.use('/route-auth/static', express.static(publicDir, {
    dotfiles: 'deny',
    maxAge: process.env.NODE_ENV === 'production' ? '1d' : 0,
    setHeaders: fontCacheHeaders,
  }));

  // ─── Route Auth (public, before session/csrf) ──────
  // Must be mounted before session middleware to avoid admin CSRF token
  // conflicts with route-auth CSRF. The admin-side injectLocals runs
  // AFTER session; here route-auth gets its own lean middleware stack
  // (i18n + theme) so /route-auth/login can render its Nunjucks template
  // without `res.locals.theme` being undefined (which produced a 500
  // on every unauthenticated visit to a protected route).
  loadLocales();
  // Aurora is the only theme; no settings/session lookup needed here.
  const routeAuthLocals = (req, res, next) => {
    res.locals.theme = THEME;
    res.locals.appVersion = require('../package.json').version; // ?v= cache-buster on the CSS links
    next();
  };
  const routeAuthRoutes = require('./routes/routeAuth');
  app.use('/route-auth', i18nMiddleware, routeAuthLocals, routeAuthRoutes);

  // ─── Sessions ────────────────────────────────────
  const store = new SQLiteStore();
  app.use(session({
    store,
    secret: config.app.secret,
    name: 'gc.sid',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: config.app.baseUrl.startsWith('https'),
      sameSite: 'strict',
      maxAge: config.auth.sessionMaxAge,
    },
  }));

  // ─── i18n ────────────────────────────────────────
  loadLocales();
  app.use(i18nMiddleware);

  // ─── Template locals ─────────────────────────────
  // (reads the user and the sidebar counts: one generous budget per session user)
  app.use(require('./middleware/rateLimit').sessionLocalsLimiter, injectLocals);

  // ─── License locals ──────────────────────────────
  const { injectLicense } = require('./middleware/license');
  app.use(injectLicense);

  // ─── CSRF token injection ────────────────────────
  app.use(injectCsrfToken);

  // ─── Nunjucks template engine ────────────────────
  const templateDir = path.join(__dirname, '..', 'templates');
  const nunjucksEnv = nunjucks.configure(templateDir, {
    autoescape: true,
    express: app,
    noCache: process.env.NODE_ENV !== 'production',
  });

  // Custom filters
  nunjucksEnv.addFilter('bytes', (val) => {
    if (val === null || val === undefined) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = Number(val);
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
  });

  nunjucksEnv.addFilter('reltime', (val) => {
    if (!val) return '—';
    const now = Date.now();
    const ts = typeof val === 'number' ? val * 1000 : new Date(val).getTime();
    const diff = Math.floor((now - ts) / 1000);
    if (diff < 60) return `${diff}s`;
    if (diff < 3600) return `${Math.floor(diff / 60)} min`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
    return `${Math.floor(diff / 86400)}d`;
  });

  // {{ value | json }}: whatever goes into a <script> block (`dump | safe` only for fixed texts)
  require('./utils/scriptJson').addTo(nunjucksEnv);

  nunjucksEnv.addFilter('truncate', (str, len) => {
    if (!str) return '';
    if (str.length <= len) return str;
    return str.substring(0, len) + '...';
  });

  app.set('view engine', 'njk');

  // ─── Routes ──────────────────────────────────────
  const routes = require('./routes');
  // the handlers once more after the body was read (body parsers continue asynchronously)
  app.use(loopStall.measureNext);
  app.use(routes);

  // ─── 404 ─────────────────────────────────────────
  app.use((req, res) => {
    res.locals.unknownPath = true; // (services/ipBlock.js noteOwn404)
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'Not found' });
    }
    res.status(404).render(`${THEME}/pages/404.njk`, {
      title: '404',
    });
  });

  // ─── Error handler ───────────────────────────────
  app.use((err, req, res, _next) => {
    if (err.code === 'EBADCSRFTOKEN') {
      // a form left open past its session (the login page of yesterday): an
      // expected answer, not a fault of the server — a short warning, no stack
      logger.warn({ path: req.path, method: req.method }, 'invalid csrf token');
      if (req.path.startsWith('/api/')) {
        return res.status(403).json({ error: 'Invalid CSRF token' });
      }
      return res.status(403).render(`${THEME}/pages/error.njk`, {
        title: 'Forbidden',
        message: 'Invalid security token. Please refresh and try again.',
      });
    }

    // A body the parser turned away (no JSON, too large, unknown encoding,
    // aborted) is the client's fault: its status, the JSON error shape, one
    // throttled warning without the body (middleware/bodyErrors.js)
    if (require('./middleware/bodyErrors').handle(err, req, res, THEME)) return;

    // JSON.parse of something on the server's side (a stored value, an
    // answer) that threw past its caller: still a 500, but the log names
    // method and path and where the JSON broke — never the message, which
    // quotes the text (utils/jsonSyntaxError.js)
    const jsonErr = require('./utils/jsonSyntaxError');
    if (jsonErr.isJsonSyntaxError(err)) {
      const firstFrame = String(err.stack || '').split('\n').find((l) => /^\s+at /.test(l) && !/JSON\.parse/.test(l));
      logger.error({ err: jsonErr.describe(err), method: req.method, path: req.path, at: firstFrame ? firstFrame.trim().slice(0, 300) : null }, 'Unhandled error: invalid JSON on the server side');
    } else {
      logger.error({ err, path: req.path }, 'Unhandled error');
    }

    const status = err.status || 500;
    if (req.path.startsWith('/api/')) {
      return res.status(status).json({ error: 'Internal server error' });
    }
    res.status(status).render(`${THEME}/pages/error.njk`, {
      title: 'Error',
      message: process.env.NODE_ENV === 'production'
        ? 'Something went wrong'
        : err.message,
    });
  });

  return app;
}

module.exports = { createApp };