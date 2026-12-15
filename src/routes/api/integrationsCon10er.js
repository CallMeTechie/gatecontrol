'use strict';

/**
 * /api/v1/integrations/con10er — the API CON10ER talks to
 * (docs/feature-con10er-integration.md §4).
 *
 * Mounted before the generic /api/v1 router: own authentication (Bearer gc_…
 * with scope `integration`, or `full-access` for tests without binding) and
 * the contract's error format everywhere:
 *   { ok: false, error: { code, message, field? } }   success { ok: true, … }
 * Every request except register and info names its installation in
 * X-Con10er-Installation; it must be the one the token is bound to.
 */

const express = require('express');
const tokens = require('../../services/tokens');
const con10er = require('../../services/con10er');
const logger = require('../../utils/logger');
const { integrationAuthLimiter, integrationLimiter } = require('../../middleware/rateLimit');

const router = express.Router();
const { IntegrationError } = con10er;

function fail(res, status, code, message, field) {
  return res.status(status).json({ ok: false, error: { code, message: message || code, ...(field ? { field } : {}) } });
}

function extractToken(req) {
  const h = req.headers || {};
  const auth = h.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const t = auth.slice(7).trim();
    if (t.startsWith('gc_')) return t;
  }
  const x = h['x-api-token'];
  return typeof x === 'string' && x.startsWith('gc_') ? x : null;
}

/** Token auth with the contract's errors → req.integration = { tokenId, fullAccess, bound } */
// A token as tokens.js makes them: gc_ + 48 random bytes in hex. Anything
// else is refused without a database lookup.
const PLAUSIBLE_TOKEN = /^gc_[0-9a-f]{32,256}$/;

/**
 * Token auth with the contract's errors → req.integration = { tokenId, fullAccess, bound }.
 * Order (contract §11.6): the token first (one SHA-256 lookup). A valid one
 * never meets the per-IP limiter — only the per-installation budget counts.
 * Every refused request (missing, implausible, unknown, wrong scope) goes
 * through integrationAuthLimiter: per IP, 429 once the address used its
 * budget of failures — for refused requests only.
 */
function authenticate(req, res, next) {
  const deny = (status, code, message) => integrationAuthLimiter(req, res, () => fail(res, status, code, message));
  const raw = extractToken(req);
  if (!raw || raw.startsWith('gc_gw_')) return deny(401, 'unauthorized', 'API token missing');
  if (!PLAUSIBLE_TOKEN.test(raw)) return deny(401, 'unauthorized', 'API token invalid or expired');
  const token = tokens.authenticate(raw);
  if (!token) return deny(401, 'unauthorized', 'API token invalid or expired');
  let scopes = token.scopes || [];
  if (token.user_id) {
    const users = require('../../services/users');
    if (!users.isEnabled(token.user_id)) return deny(401, 'unauthorized', 'The owner of the token is disabled');
    const owner = users.getById(token.user_id);
    if (owner) scopes = users.filterScopesForRole(scopes, owner.role);
  }
  const fullAccess = scopes.includes('full-access');
  if (!fullAccess && !scopes.includes('integration')) {
    return deny(403, 'forbidden_scope', 'The token needs the scope integration');
  }
  req.tokenAuth = true;
  req.tokenId = token.id;
  req.integration = { tokenId: token.id, fullAccess, bound: token.installation_id || null };
  next();
}

/** X-Con10er-Installation must match the binding (full-access: any valid id). */
function requireInstallation(req, res, next) {
  const raw = req.get('X-Con10er-Installation');
  const id = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!con10er.isUuid(id)) return fail(res, 403, 'installation_mismatch', 'X-Con10er-Installation missing or not a UUID');
  const it = req.integration;
  if (!it.fullAccess && it.bound !== id) {
    return fail(res, 403, 'installation_mismatch', it.bound ? 'This token belongs to another CON10ER installation' : 'Register the installation first (POST /register)');
  }
  req.installationId = id;
  con10er.touchInstallation(id);
  next();
}

function handle(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof IntegrationError) return fail(res, err.status, err.code, err.message, err.field);
      logger.error({ err: err.message, path: req.path }, 'CON10ER integration request failed');
      return fail(res, 500, 'internal', 'internal error');
    }
  };
}

router.use(express.json({ limit: '2mb' }));
// with a valid token: per installation; refused requests: per IP, strict (inside authenticate, contract §11.6)
router.use(authenticate);
router.use(integrationLimiter);

router.post('/register', handle(async (req, res) => {
  const out = con10er.register(req.integration, req.body);
  res.json({ ok: true, ...out });
}));

router.get('/info', handle(async (req, res) => {
  const it = req.integration;
  let installationId = it.bound;
  if (!installationId && it.fullAccess) {
    const h = String(req.get('X-Con10er-Installation') || '').trim().toLowerCase();
    if (con10er.isUuid(h)) installationId = h;
  }
  res.json({ ok: true, ...(await con10er.info(installationId, it.tokenId)) });
}));

router.use(requireInstallation);

router.get('/gateways', handle(async (req, res) => {
  res.json({ ok: true, gateways: await con10er.listGateways(req.installationId) });
}));

router.post('/gateways', handle(async (req, res) => {
  const out = await con10er.createGateway(req.installationId, req.body);
  res.status(out.status).json({ ok: true, gateway: out.gateway, pairing: out.pairing });
}));

router.patch('/gateways/:id', handle(async (req, res) => {
  const out = await con10er.patchGateway(req.installationId, req.params.id, req.body);
  res.json({ ok: true, ...out });
}));

router.delete('/gateways/:id', handle(async (req, res) => {
  const out = await con10er.deleteGateway(req.installationId, req.params.id);
  res.json({ ok: true, ...out });
}));

router.post('/gateways/:id/check', handle(async (req, res) => {
  const out = await con10er.checkGateway(req.installationId, req.params.id);
  if (out.status === 503) {
    return res.status(503).json({ ok: false, error: { code: 'gateway_offline', message: 'the gateway does not answer' }, ...out.body });
  }
  res.json({ ok: true, ...out.body });
}));

router.put('/routes', handle(async (req, res) => {
  const skip = req.query.skip_dns_check === '1' || req.query.skip_dns_check === 'true';
  if (skip && !req.integration.fullAccess) return fail(res, 403, 'forbidden_scope', 'skip_dns_check needs a full-access token', 'skip_dns_check');
  const out = await con10er.putRoutes(req.installationId, req.body, { skipDnsCheck: skip });
  res.json({ ok: true, ...out });
}));

router.get('/routes', handle(async (req, res) => {
  res.json({ ok: true, routes: con10er.getRoutes(req.installationId) });
}));

router.get('/certificates', handle(async (req, res) => {
  res.json({ ok: true, certificates: con10er.certificates(req.installationId) });
}));

router.post('/certificates/:domain/retry', handle(async (req, res) => {
  await con10er.retryCertificate(req.installationId, req.params.domain);
  res.json({ ok: true });
}));

router.get('/access-log', handle(async (req, res) => {
  const entries = await con10er.accessLog(req.installationId, { since: req.query.since, limit: req.query.limit });
  res.json({ ok: true, entries });
}));

router.use((req, res) => fail(res, 404, 'not_found', 'no such endpoint'));

// body parser errors (no JSON, too large) in the contract's format
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, _next) => {
  const status = err && err.status >= 400 && err.status < 500 ? err.status : 500;
  return fail(res, status, status === 500 ? 'internal' : 'invalid', status === 500 ? 'internal error' : 'request body is not valid JSON');
});

module.exports = router;
