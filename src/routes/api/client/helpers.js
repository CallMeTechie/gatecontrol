'use strict';

const tokens = require('../../../services/tokens');
const logger = require('../../../utils/logger');
const crypto = require('node:crypto');

function clientLabel(platform) {
  switch ((platform || '').toLowerCase()) {
    case 'android': return 'Android Client';
    case 'android-tv': return 'TV Client';
    case 'win32':
    case 'windows': return 'Desktop Client';
    case 'linux': return 'Linux Agent';
    default: return 'Client';
  }
}

// Verify the requesting token owns the given peerId.
// Returns the validated peerId (Number) or null (and has written an
// error response into res) if ownership is missing/mismatched.
function requirePeerOwnership(req, res) {
  const named = req.query.peerId || req.headers['x-peer-id'] || req.body?.peerId;
  const peerId = named || (req.tokenService ? req.tokenPeerId : null); // the key of the VPN service says which device
  if (!peerId) {
    res.status(400).json({ ok: false, error: 'Peer ID is required' });
    return null;
  }

  // Session-based auth (admin UI) can access any peer
  if (!req.tokenAuth) return Number(peerId);

  const boundPeerId = req.tokenPeerId;
  if (boundPeerId == null) {
    res.status(403).json({ ok: false, error: 'Token is not bound to a peer. Register first.', code: 'not_registered' });
    return null;
  }

  if (boundPeerId !== Number(peerId)) {
    logger.warn({ tokenId: req.tokenId, requestedPeerId: peerId, boundPeerId }, 'Peer ownership mismatch');
    res.status(403).json({ ok: false, error: 'Token is not authorized for this peer', code: 'wrong_peer' });
    return null;
  }

  return Number(peerId);
}

const FINGERPRINT_RE = /^[a-f0-9]{64}$/;

function isBindingActive(req) {
  if (!req.tokenAuth) return false;
  // Licence + mode first: in 'off'/'global' no token lookup is needed.
  const state = tokens.machineBindingState();
  if (!state.licensed || state.mode === 'off') return false;
  if (state.mode === 'global') return true;
  return tokens.isMachineBindingActive(tokens.getById(req.tokenId), state);
}

// Verify machine fingerprint for bound tokens.
// Returns true if OK to proceed, false if response was sent (error).
function verifyMachineBinding(req, res) {
  if (req.tokenService) return true; // compared already (middleware/auth.js); it never binds
  if (!isBindingActive(req)) return true;

  const fingerprint = req.headers['x-machine-fingerprint'];
  const token = tokens.getById(req.tokenId);
  const stored = token?.machine_fingerprint;

  if (!stored) {
    if (fingerprint && FINGERPRINT_RE.test(fingerprint)) {
      tokens.bindMachineFingerprint(req.tokenId, fingerprint);
      return true;
    }
    res.status(403).json({ ok: false, error: req.t ? req.t('error.client.fingerprint_required') : 'Machine fingerprint required', code: 'fingerprint_required' });
    return false;
  }

  if (!fingerprint) {
    res.status(403).json({ ok: false, error: req.t ? req.t('error.client.fingerprint_required') : 'Machine fingerprint required', code: 'fingerprint_required' });
    return false;
  }

  if (!FINGERPRINT_RE.test(fingerprint)) {
    res.status(400).json({ ok: false, error: req.t ? req.t('error.client.fingerprint_invalid') : 'Invalid machine fingerprint format', code: 'fingerprint_invalid' });
    return false;
  }

  if (fingerprint !== stored) {
    logger.warn({ tokenId: req.tokenId, stored: stored.substring(0, 8), received: fingerprint.substring(0, 8) }, 'Machine fingerprint mismatch');
    res.status(403).json({ ok: false, error: req.t ? req.t('error.client.binding_mismatch') : 'Token is bound to a different machine', code: 'binding' });
    return false;
  }

  return true;
}

// Hash a WireGuard config string for change detection.
function hashConfig(config) {
  return crypto.createHash('sha256').update(config).digest('hex');
}

// How a route of GET /api/v1/client/services is protected, with the same
// precedence as the Caddy config (caddyConfig.js: Basic Auth wins over a
// route_auth row). `authRow` is the route's route_auth row ({ app_login })
// or undefined.
//   auth      'basic' | 'route' | 'none'
//   appLogin  true only for route-auth with "Anmeldung aus den
//             GateControl-Apps erlauben" (route_auth.app_login = 1)
function routeAuthSummary(route, authRow) {
  if (route && route.basic_auth_enabled) return { auth: 'basic', appLogin: false };
  if (authRow) return { auth: 'route', appLogin: authRow.app_login === 1 };
  return { auth: 'none', appLogin: false };
}

// routes.monitoring_status → 'up' | 'down' | null (monitoring off or no
// verdict yet).
function routeStatus(route) {
  if (!route || route.monitoring_enabled !== 1) return null;
  return route.monitoring_status === 'up' || route.monitoring_status === 'down' ? route.monitoring_status : null;
}

// ─── Plugin endpoints of the apps (quick actions, client plugin API) ─────

/**
 * Token only (scope `client` or `full-access`) + machine binding. Answers
 * 403 token_required / scope_required itself; false = answered.
 */
function requireClientToken(req, res) {
  if (!req.tokenAuth) { res.status(403).json({ ok: false, error: 'token_required' }); return false; }
  const scopes = req.tokenScopes || [];
  if (!scopes.includes('client') && !scopes.includes('full-access')) {
    res.status(403).json({ ok: false, error: 'scope_required' });
    return false;
  }
  return verifyMachineBinding(req, res);
}

/**
 * The token's owner as the viewer the plugins get —
 * { user: { id, name, role, portal: true, loggedIn: true, app: true }, language } —
 * or null (no owner, owner disabled). A machine-bound device token of that
 * person is a real credential, hence loggedIn.
 * A household device (services/household.js) is nobody's: { id: <household
 * account>, name: <device>, role: 'user', portal: true, loggedIn: false,
 * app: true, kiosk: true, household: true } — only what plugins declare for
 * household devices reaches it (isHousehold).
 */
function tokenViewer(req, { person = false } = {}) {
  if (req.tokenUserId == null) return null;
  // `person`: the plugin routes — a person signed in on the household device (services/householdSignin.js) is the
  // viewer there: { id, name, role, portal: true, loggedIn: true, app: true, shared: true } (a shared device:
  // no clear-text secrets, no download links). Quick actions, tiles, layout, pushes stay the household's.
  if (person && isHousehold(req) && req.householdSession) {
    const p = require('../../../services/users').getById(req.householdSession.userId);
    if (!p || p.enabled !== 1 || p.system_account) return null;
    return { user: { id: p.id, name: p.display_name || p.username, role: p.role, portal: true, loggedIn: true, app: true, shared: true }, language: p.language };
  }
  const u = require('../../../services/users').getById(req.tokenUserId);
  if (!u || u.enabled !== 1) return null;
  if (isHousehold(req)) return require('../../../services/household').viewerFor(req, u);
  // a personal token can never act as the household account
  if (u.system_account) return null;
  return { user: { id: u.id, name: u.display_name || u.username, role: u.role, portal: true, loggedIn: true, app: true }, language: u.language };
}

/** Is the request's token a household device (services/household.js)? */
function isHousehold(req) {
  return !!req && req.tokenAuth === true && req.tokenDeviceRole === 'household';
}

/** A household device nobody is signed in on: only what plugins declare for household devices (app.household). */
function householdOnly(req) {
  return isHousehold(req) && !req.householdSession;
}

/** ?lang=de|en, else the owner's language setting, else Accept-Language, else 'de'. */
function viewerLang(req, v) {
  const q = typeof req.query.lang === 'string' ? req.query.lang.slice(0, 2).toLowerCase() : '';
  if (q === 'de' || q === 'en') return q;
  const own = v && typeof v.language === 'string' ? v.language.slice(0, 2).toLowerCase() : '';
  if (own === 'de' || own === 'en') return own;
  return req.language === 'en' ? 'en' : 'de';
}

module.exports = {
  requireClientToken,
  tokenViewer,
  isHousehold,
  householdOnly,
  viewerLang,
  routeAuthSummary,
  routeStatus,
  clientLabel,
  requirePeerOwnership,
  verifyMachineBinding,
  isBindingActive,
  hashConfig,
  FINGERPRINT_RE,
};
