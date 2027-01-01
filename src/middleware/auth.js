'use strict';

const { safeLocalPath } = require('../utils/safePath');
const { personId, actorId, isToken } = require('../utils/principal');

// Lazy-loaded to avoid DB connection at import time (breaks tests)
let tokens;
function getTokens() {
  if (!tokens) tokens = require('../services/tokens');
  return tokens;
}

/**
 * Extract Bearer or X-API-Token from request
 */
function extractToken(req) {
  if (!req.headers) return null;
  // Check Authorization: Bearer gc_xxx
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token.startsWith('gc_')) return token;
  }

  // Check X-API-Token: gc_xxx
  const apiToken = req.headers['x-api-token'];
  if (apiToken && apiToken.startsWith('gc_')) return apiToken;

  // Check X-API-Key: gc_xxx (used by GateControl Windows/Desktop clients)
  const apiKey = req.headers['x-api-key'];
  if (apiKey && apiKey.startsWith('gc_')) return apiKey;

  return null;
}

// Cheap per-request account lookup for session auth. The statement is
// prepared lazily (the DB is not open at import time in tests) and cached per
// connection object so a closed/reopened test DB gets a fresh statement.
let _userStmt = null;
let _userStmtDb = null;
function loadSessionUser(userId) {
  const db = require('../db/connection').getDb();
  if (!_userStmt || _userStmtDb !== db) {
    _userStmt = db.prepare('SELECT id, role, enabled, self_service_enabled FROM users WHERE id = ?');
    _userStmtDb = db;
  }
  return _userStmt.get(userId) || null;
}

// A session is only valid for an account that may use the web UI: enabled,
// and an administrator or a member with "Mein Bereich" (self-service).
function sessionAllowed(u) {
  return !!(u && u.enabled === 1 && (u.role === 'admin' || (u.role === 'user' && u.self_service_enabled === 1)));
}

// Session belongs to a user that no longer exists, was disabled or lost
// the web login: drop it and answer like an expired session.
function rejectSession(req, res) {
  const fullUrl = req.originalUrl || (req.baseUrl + req.path);
  const respond = () => {
    if (fullUrl.startsWith('/api/')) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
    return res.redirect('/login');
  };
  if (req.session && typeof req.session.destroy === 'function') {
    return req.session.destroy(() => respond());
  }
  return respond();
}

/** The VPN service of a Windows PC: the access of its device, for a few paths only (services/serviceKeys.js). */
function serviceAuth(raw, req, res, next) {
  const serviceKeys = require('../services/serviceKeys');
  // as the caller wrote it: another spelling of an allowed path is none of them
  const r = serviceKeys.check(raw, req.method, String(req.originalUrl || req.baseUrl + req.path).split('?')[0], req.headers['x-machine-fingerprint']);
  if (r.refused === 'unauthorized') return res.status(401).json({ ok: false, error: 'Unauthorized' });
  if (r.refused === 'account_disabled' || r.refused === 'device_disabled') return require('../services/deviceAccess').refuse(res, r.refused);
  if (r.refused === 'binding') return res.status(403).json({ ok: false, error: 'Token is bound to a different machine', code: 'binding' });
  if (r.refused) return res.status(403).json({ ok: false, error: 'Token does not have permission for this resource' });
  serviceKeys.used(r.key, req.ip);
  req.tokenAuth = true;
  req.tokenService = true;
  req.tokenId = r.token.id;
  req.tokenScopes = r.scopes;
  req.tokenPeerId = r.token.peer_id;
  req.tokenUserId = r.token.user_id || null;
  req.tokenDeviceRole = r.token.device_role === 'household' ? 'household' : 'personal';
  return next();
}

function requireAuth(req, res, next) {
  req.sessionUser = null;
  // Defensive resets to prevent prototype pollution CSRF bypass
  req.tokenAuth = false;
  req.tokenId = null;
  req.tokenScopes = null;
  req.tokenDeviceRole = null;
  req.tokenService = false;

  // First check session auth. The session only stores the userId, so the
  // account is re-checked on every request: a deleted or disabled user must
  // not keep working with a session that was issued before the change.
  if (req.session && req.session.userId) {
    const sessionUser = loadSessionUser(req.session.userId);
    if (sessionAllowed(sessionUser)) {
      req.sessionUser = sessionUser;
      return next();
    }
    return rejectSession(req, res);
  }

  // Then check API token auth (only for /api/ routes)
  const fullUrl = req.originalUrl || (req.baseUrl + req.path);
  if (fullUrl.startsWith('/api/')) {
    const serviceKey = require('../services/serviceKeys').of(req);
    if (serviceKey) return serviceAuth(serviceKey, req, res, next);
    const rawToken = extractToken(req);
    if (rawToken) {
      const tokenRecord = getTokens().authenticate(rawToken);
      if (tokenRecord) {
        // If token is assigned to a user, check user is enabled
        if (tokenRecord.user_id) {
          const users = require('../services/users');
          if (!users.isEnabled(tokenRecord.user_id)) {
            const device = require('../services/deviceAccess');
            if (device.isApp(req.baseUrl + req.path)) return device.refuse(res, 'account_disabled');
            return res.status(403).json({ ok: false, error: 'User account is disabled' });
          }
        }

        // Its device is switched off or ran out: the access rests (services/deviceAccess.js)
        const device = require('../services/deviceAccess');
        if (device.resting(tokenRecord) && !device.mayWhileResting(req.method, req.baseUrl + req.path)) return device.refuse(res);

        // Filter scopes by user role (if assigned)
        let effectiveScopes = tokenRecord.scopes;
        if (tokenRecord.user_id) {
          const users = require('../services/users');
          const user = users.getById(tokenRecord.user_id);
          if (user) {
            effectiveScopes = users.filterScopesForRole(tokenRecord.scopes, user.role);
          }
        }

        // Check scope for this request
        const fullPath = req.baseUrl + req.path;
        if (!getTokens().checkScope(effectiveScopes, fullPath, req.method)) {
          return res.status(403).json({ ok: false, error: 'Token does not have permission for this resource' });
        }

        // Mark request as token-authenticated
        req.tokenAuth = true;
        req.tokenId = tokenRecord.id;
        req.tokenScopes = effectiveScopes;
        req.tokenPeerId = tokenRecord.peer_id || null;
        req.tokenUserId = tokenRecord.user_id || null;
        // 'household': the core only hands it what plugins declare for household devices (services/household.js)
        req.tokenDeviceRole = tokenRecord.device_role === 'household' ? 'household' : 'personal';
        return next();
      }
    }
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }

  return res.redirect('/login');
}

// Validate a post-login `returnTo` target. Internal-only and deliberately
// restricted to the portal path so a portal login returns to the portal —
// never an open redirect. The generic checks (protocol-relative `//host`,
// backslash tricks, control characters) live in utils/safePath and are shared
// with the route-auth login; any non-portal path falls back to the admin
// default.
function safeReturnTo(v) {
  const p = safeLocalPath(v);
  if (!p) return null;
  return /^\/portal(?:[/?#]|$)/.test(p) ? p : null;
}

// The one admin page a login may return to: „Im Smart Home einbinden“ from a
// gateway's status page in its home network (/gateways#gw/<id>/radio/smarthome).
// The fragment never reaches the server on its own — the login page copies it
// into the form (login.njk). The target is rebuilt from the number, so request
// text never chooses the path; anything else → null.
const GATEWAY_LINK_RE = /^\/gateways#gw\/([1-9][0-9]{0,8})\/radio\/smarthome$/;
function safeGatewayLink(v) {
  const m = typeof v === 'string' ? GATEWAY_LINK_RE.exec(v) : null;
  return m ? `/gateways#gw/${Number(m[1])}/radio/smarthome` : null;
}

// „Ansehen“ on a plan of the assistant that waits (docs/feature-ki-assistent-plaene.md): the page „Freigaben“ with
// that plan. Exactly this one path and an id of the right form; the target is put together anew from fixed parts and
// the id read as two numbers, so no character of the request gets into it. Anything else → null.
const PLAN_LINK_RE = /^\/approvals\?plan=plan_([0-9a-f]{12})([0-9a-f]{12})$/;
const hex12 = (s) => Number.parseInt(s, 16).toString(16).padStart(12, '0');
function safePlanLink(v) {
  const m = typeof v === 'string' ? PLAN_LINK_RE.exec(v) : null;
  return m ? `/approvals?plan=plan_${hex12(m[1])}${hex12(m[2])}` : null;
}

// The same for what the assistant noticed by itself (docs/feature-ki-assistent-beobachten.md): one observation, one weekly
// report, the lists. Put together anew from fixed parts and numbers, like the plan. Anything else → null.
const WATCH_LINK_RE = /^\/approvals\?(?:observation=obs_([0-9a-f]{12})([0-9a-f]{12})|report=(\d{4})-W(\d{2})|tab=(observations|orders))$/;
function safeWatchLink(v) {
  const m = typeof v === 'string' ? WATCH_LINK_RE.exec(v) : null;
  if (!m) return null;
  if (m[1]) return `/approvals?observation=obs_${hex12(m[1])}${hex12(m[2])}`;
  if (m[3]) return `/approvals?report=${Number(m[3])}-W${String(Number(m[4])).padStart(2, '0')}`;
  return m[5] === 'orders' ? '/approvals?tab=orders' : '/approvals?tab=observations';
}
// „Ansehen“ on a request of Claude Code (docs/feature-mcp.md „Oberfläche“): put together anew in the same way.
const CLAUDE_LINK_RE = /^\/claude-code\/req_([0-9a-f]{12})([0-9a-f]{12})$/;
function safeClaudeLink(v) {
  const m = typeof v === 'string' ? CLAUDE_LINK_RE.exec(v) : null;
  return m ? `/claude-code/req_${hex12(m[1])}${hex12(m[2])}` : null;
}
// „Rechner verbinden“ (docs/feature-linux-pairing.md): the QR code of a computer opens it on a phone nobody is signed in on; and the own
// account („Das war ich nicht“, services/mcp/factors.js). These addresses, nothing behind them.
const FIXED_PAGES = Object.freeze(['/rechner-verbinden', '/profile']);
const safeFixedPage = (v) => FIXED_PAGES.find((p) => p === v) || null;
/** Any page „Freigaben“ of the assistant, a request of Claude Code, or one of those, a login may return to. */
const safeApprovalsLink = (v) => safePlanLink(v) || safeWatchLink(v) || safeClaudeLink(v) || safeFixedPage(v);

// Paths below /api/v1 that a session WITHOUT the admin role may still use:
// its own profile, password, language, 2FA and portal PIN, the session probe
// and the own devices (/api/v1/me/*, always scoped to the session's own
// account — routes/api/me.js; the portal uses them as /api/v1/portal/me).
// Everything else under /api/v1 is the admin API. Token requests are not
// affected — they are governed by their scopes (services/tokens.checkScope).
// The client API (/api/v1/client/*) is token-only and gateway/portal/public
// endpoints are mounted outside this router.
const SELF_SERVICE_PATHS = [
  /^\/ping$/,
  /^\/me(?:\/|$)/,
  /^\/profile(?:\/|$)/,
  /^\/settings\/(?:profile|password|language)$/,
];

function isAdminSession(req) {
  const u = req.sessionUser
    || (actorId(req) !== null ? loadSessionUser(actorId(req)) : null);
  return !!(u && u.enabled === 1 && u.role === 'admin');
}

function forbidden(req, res, key, fallback) {
  const msg = typeof req.t === 'function' ? req.t(key) : fallback;
  return res.status(403).json({ ok: false, error: msg });
}

/**
 * Central role gate for the admin API (mounted after requireAuth on
 * /api/v1). Session requests need role 'admin' except for the
 * SELF_SERVICE_PATHS; token requests pass through (scopes decide).
 */
function requireAdmin(req, res, next) {
  if (isToken(req)) return next();
  if (isAdminSession(req)) return next();
  // Express matches case-insensitively and ignores a trailing slash —
  // normalise the same way before consulting the allow-list.
  const p = String(req.path || '').toLowerCase().replace(/\/+$/, '') || '/';
  if (SELF_SERVICE_PATHS.some((rx) => rx.test(p))) return next();
  return forbidden(req, res, 'error.users.admin_required', 'Admin role required');
}

/**
 * Router guard for the admin areas no API token gets into (users, enrollment, integrations): a session, or Claude Code
 * through the dispatcher of its access (services/mcp/dispatch.js, which asked the stage of the function before) — both
 * with the admin role. What only a person may do has requirePerson besides.
 */
function requireAdminSession(req, res, next) {
  if (isToken(req)) {
    return forbidden(req, res, 'error.users.session_required', 'Session authentication required');
  }
  if (actorId(req) === null) {
    const msg = typeof req.t === 'function' ? req.t('error.users.unauthorized') : 'Unauthorized';
    return res.status(401).json({ ok: false, error: msg });
  }
  if (!isAdminSession(req)) {
    return forbidden(req, res, 'error.users.admin_required', 'Admin role required');
  }
  return next();
}

/** After requireAdminSession: only a person in a browser, never the access for Claude Code. */
function requirePerson(req, res, next) {
  if (personId(req) !== null) return next();
  return forbidden(req, res, 'error.users.session_required', 'Session authentication required');
}

function guestOnly(req, res, next) {
  if (req.session && req.session.userId) {
    const returnTo = req.query && req.query.returnTo;
    const plan = safeApprovalsLink(returnTo);
    if (plan) return res.redirect(plan);
    // the portal: the fixed prefix and what follows it in the checked path
    const portal = safeReturnTo(returnTo);
    return res.redirect(portal ? '/portal' + portal.slice('/portal'.length) : '/');
  }
  return next();
}

/**
 * Where a freshly signed-in account lands: admins the dashboard, members
 * "Konto & Sicherheit" (their own area is the portal, reached over the VPN).
 */
function homeFor(user) {
  return user && user.role === 'admin' ? '/dashboard' : '/profile';
}

module.exports = { requireAuth, requireAdmin, requireAdminSession, requirePerson, guestOnly, safeReturnTo, safeGatewayLink, safePlanLink, safeWatchLink, safeApprovalsLink, SELF_SERVICE_PATHS, extractToken, isAdminSession, sessionAllowed, homeFor };
