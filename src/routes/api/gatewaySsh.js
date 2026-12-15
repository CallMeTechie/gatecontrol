'use strict';

// Admin API of „Fernwartung per SSH“ (services/gatewaySsh, docs/feature-gateway-ssh.md) — administrator SESSION only
// (API tokens are refused: the key and the terminal are never reachable by a script), behind requireAuth + CSRF +
// requireAdmin (routes/api/index.js). No answer ever carries the private key; only fingerprint and public line.
//
//   /api/v1/gateway-ssh
//     GET    /                      the card „GateControl-SSH-Schlüssel“: allowed, key, renewal, use per gateway
//     PUT    /                      { enabled } — „SSH-Fernwartung für Gateways erlauben“
//     POST   /key                   „Jetzt erzeugen“ (also „Neu erzeugen“ for a key this server cannot read)
//     POST   /key/rotate            „Erneuern …“
//     POST   /key/rotate/finish     „Jetzt abschließen“ (gateways that did not confirm keep only the old line)
//     POST   /key/revoke            „Widerrufen …“ — the private key is deleted at once
//
//   /api/v1/gateways/:id/ssh
//     GET    /                      the card „Fernwartung per SSH“ of the gateway
//     PUT    /                      { enabled?, user? } — the switch (user: the account on a Docker/Synology computer)
//     POST   /reauth                step 1 of „Terminal öffnen“: the confirmation it needs (passkey options)
//     POST   /session               { passkey | code | password, record? } → { url } of the terminal page
//     POST   /scan                  Docker/Synology: the host key of the computer (before the password goes there)
//     POST   /install               Docker/Synology: { username, password, confirm? } — the line in, once
//     POST   /recordings/:rid/play  a recording of a session on this gateway → { url }

const { Router } = require('express');
const { requireAdminSession } = require('../../middleware/auth');
const { gatewaySshLimiter } = require('../../middleware/rateLimit');
const logger = require('../../utils/logger');

const STATUS = {
  invalid: 400, not_found: 404, forbidden: 403, not_allowed: 409, no_key: 409, no_rotation: 409, rotation_running: 409, unreadable: 409,
  not_capable: 409, image_outdated: 409, user_required: 400, switched_off: 409, key_unreadable: 409, no_address: 409, session_open: 409, limit: 429,
  reauth_failed: 403, reauth_expired: 409, reauth_locked: 429, rate_limited: 429, not_manual: 409, auth_failed: 403, password_auth_off: 409,
  host_key_unpinned: 409, host_key_mismatch: 409, host_key_rejected: 409, unreachable: 502, timeout: 504, write_failed: 502, key_test_failed: 502,
  recording_unavailable: 409,
};

function svc() { return require('../../services/gatewaySsh'); }

function who(req) {
  try {
    const u = require('../../services/users').getById(req.session.userId);
    return u ? u.username : null;
  } catch { return null; }
}

function fail(res, err) {
  const code = (err && err.code) || 'internal';
  if (!STATUS[code]) logger.error({ err: err && err.message }, 'gateway ssh admin API failed');
  const extra = {};
  if (err && err.hostKey) extra.hostKey = err.hostKey;
  if (err && err.retryAfter) extra.retryAfter = err.retryAfter;
  // never the message of a device or a library: the code says it
  return res.status(STATUS[code] || 500).json({ ok: false, code, error: STATUS[code] ? String(err.message || code).slice(0, 200) : 'internal error', ...extra });
}

const handle = (fn) => async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const out = await fn(req, res);
    if (!res.headersSent) res.json({ ok: true, ...out });
  } catch (e) { fail(res, e); }
};

// ─── /api/v1/gateway-ssh ───

const keyRouter = Router();
keyRouter.use(gatewaySshLimiter, requireAdminSession);

function keyView() {
  const s = svc();
  return { ssh: { ...s.keys.view(), gateways: s.gateway.usage() } };
}

keyRouter.get('/', handle(() => keyView()));

keyRouter.put('/', handle((req) => {
  svc().keys.setEnabled(req.body && req.body.enabled, { user: who(req), ip: req.ip });
  return keyView();
}));

keyRouter.post('/key', handle((req) => { svc().keys.generate({ user: who(req), ip: req.ip }); return keyView(); }));

keyRouter.post('/key/rotate', handle((req) => {
  const s = svc();
  s.keys.rotate({ user: who(req), ip: req.ip });
  s.gateway.maybeFinishRotation();
  return keyView();
}));

keyRouter.post('/key/rotate/finish', handle((req) => { svc().keys.finishRotation({ user: who(req), ip: req.ip, forced: true }); return keyView(); }));

keyRouter.post('/key/revoke', handle((req) => { svc().keys.revoke({ user: who(req), ip: req.ip }); return keyView(); }));

// ─── /api/v1/gateways/:id/ssh ───

const gwRouter = Router();

gwRouter.get('/:id/ssh', requireAdminSession, handle((req) => ({ ssh: svc().gateway.view(req.params.id) })));

gwRouter.put('/:id/ssh', requireAdminSession, handle((req) => {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const patch = {};
  if (b.enabled !== undefined) patch.enabled = b.enabled;
  if (b.user !== undefined) patch.user = b.user;
  return { ssh: svc().gateway.set(req.params.id, patch, { user: who(req), ip: req.ip }) };
}));

gwRouter.post('/:id/ssh/reauth', gatewaySshLimiter, requireAdminSession, handle(async (req) => svc().access.begin(req.session, req.params.id)));

gwRouter.post('/:id/ssh/session', gatewaySshLimiter, requireAdminSession, handle(async (req) => {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  return svc().access.open(req.session, req.params.id, { passkey: b.passkey, code: b.code, password: b.password, record: b.record }, { ip: req.ip });
}));

gwRouter.post('/:id/ssh/scan', gatewaySshLimiter, requireAdminSession, handle(async (req) => ({ hostKey: await svc().manual.scan(req.params.id) })));

gwRouter.post('/:id/ssh/install', gatewaySshLimiter, requireAdminSession, handle(async (req) => {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const r = await svc().manual.install(req.session, req.params.id, { username: b.username, password: b.password, confirm: b.confirm }, { ip: req.ip });
  return { result: r, ssh: svc().gateway.view(req.params.id) };
}));

gwRouter.post('/:id/ssh/recordings/:rid/play', requireAdminSession, handle((req) => {
  const p = svc().access.playback(req.session, req.params.id, req.params.rid);
  return { url: p.url };
}));

module.exports = { keyRouter, gwRouter };
