'use strict';

// A change of the sign-in needs a fresh confirmation, not just an open session (services/reauth.js): 2FA, passkeys,
// recovery codes, the e-mail address, and the accounts of others (new administrator, role, password, invitation,
// reset of 2FA / passkeys), restoring or downloading a backup (it carries every password hash), the directory connection, full-access tokens. How the request brings it:
//
//   header X-GC-Confirm: <token>     from POST /api/v1/profile/confirm/finish — password, passkey or 2FA code; for one
//                                    request (method + path, `for` of confirm/begin), 2 minutes, only in the same
//                                    browser session (public/js/account-confirm.js)
//   body.confirm { password | code } in one step (the portal)
//   body.password                    only where the caller says so ({ password: true }: the endpoints of the own
//                                    account that always took it)
//
// Levels (services/reauth.js accountMethods): none given — any of them (own account, so a lost factor locks nobody out);
// 'strong' — with a factor that counts only that (new recovery codes, download of a backup); 'admin' — whatever can hand out an administrator:
// as 'strong', and not with the password alone right after the own last factor was removed (403 FACTOR_REMOVED).
//
// Nothing of that → 403 REAUTH_REQUIRED { methods, level, text? } (text: what the dialog says instead of „… how an account signs in“). An account that has nothing to confirm with (company sign-in
// without a password here, no factor that counts yet) signs in again instead: 403 SIGNIN_REQUIRED unless the sign-in
// is younger than SIGNIN_WINDOW_MS — nobody is locked out.

const reauth = require('../services/reauth');
const activity = require('../services/activity');

const HEADER = 'x-gc-confirm';
const SIGNIN_WINDOW_MS = 5 * 60 * 1000;

/** The request a confirmation is for: 'POST /users/3/password' — spelled the way Express matches it. */
function targetOf(method, path) {
  const p = String(path || '').split('?')[0].toLowerCase().replace(/^\/api\/(?:v1\/)?/, '/').replace(/\/+$/, '');
  return `${String(method || '').toUpperCase()} ${p}`;
}
/** `for` of confirm/begin ({ method, path }) → the target, or null when it is no such request. */
function targetFrom(f) {
  if (!f || typeof f !== 'object' || !/^(GET|POST|PUT|PATCH|DELETE)$/.test(f.method) || typeof f.path !== 'string'
    || f.path.length > 300 || !/^\/api\/v1\/[\w./~%-]+(\?.*)?$/.test(f.path)) return null;
  return targetOf(f.method, f.path);
}

function signedInRecently(session) {
  // a sign-in with a passkey that does not count yet is no proof either
  const at = session.authMethod === 'passkey' ? 0 : Number(session.authAt) || 0;
  return at > 0 && Date.now() - at <= SIGNIN_WINDOW_MS;
}

function refuseLog(req, r) {
  activity.log('security_confirm_failed', `Confirmation before a change of the sign-in failed: ${r.why}`, {
    source: 'user', ipAddress: req.ip, severity: 'warning', details: { userId: req.session.userId, reason: r.why },
  });
}

/** The answer of a failed confirmation (services/reauth.js). */
function refuse(req, res, r) {
  if (r.code !== 'expired') refuseLog(req, r);
  if (r.code === 'locked') return res.status(429).json({ ok: false, error: req.t('confirm.err.locked'), code: 'REAUTH_LOCKED' });
  if (r.code === 'expired') return res.status(400).json({ ok: false, error: req.t('confirm.err.expired'), code: 'REAUTH_EXPIRED' });
  if (r.reason === 'held') return res.status(403).json({ ok: false, error: req.t('confirm.err.held'), code: 'FACTOR_REMOVED' });
  if (r.reason === 'factor_needed') return res.status(400).json({ ok: false, error: req.t('confirm.err.factor_needed'), code: 'FACTOR_NEEDED' });
  if (r.reason === 'waiting') return res.status(400).json({ ok: false, error: req.t('confirm.err.waiting'), code: 'FACTOR_WAITING' });
  if (r.reason === 'unavailable') return res.status(400).json({ ok: false, error: req.t('confirm.err.unavailable'), code: 'DIRECTORY_UNAVAILABLE' });
  return res.status(400).json({ ok: false, error: req.t('confirm.err.failed'), code: 'REAUTH_FAILED' });
}

/** true: go on. false: the answer has been sent. */
async function confirmIdentity(req, res, { password = false, level = null, text = null } = {}) {
  const userId = req.session.userId;
  const need = { strong: level === 'strong', admin: level === 'admin' };
  const methods = reauth.accountMethods(userId, need);
  // what the grant was confirmed with has to do for this level, whatever dialog it came from
  const by = reauth.takeGrant(req.get(HEADER), userId, req.sessionID, targetOf(req.method, req.originalUrl));
  if (by && methods[by] === true) return true;
  if (methods.held) { refuse(req, res, { code: 'failed', why: 'last factor removed too recently', reason: 'held' }); return false; }
  if (methods.none) {
    if (signedInRecently(req.session)) return true;
    res.status(403).json({ ok: false, error: req.t('confirm.err.signin'), code: 'SIGNIN_REQUIRED' });
    return false;
  }
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const inline = b.confirm && typeof b.confirm === 'object' ? b.confirm : null;
  const own = password && typeof b.password === 'string' && b.password ? { password: b.password } : null;
  if (inline || own) {
    const r = await reauth.verifyDirect(userId, inline || own, { sid: req.sessionID, ...need });
    if (r.method) return true;
    if (!inline && r.code === 'failed' && !r.reason) {
      refuseLog(req, r);
      res.status(400).json({ ok: false, error: req.t('error.settings.password_incorrect'), code: 'PASSWORD_INVALID' });
    } else refuse(req, res, r);
    return false;
  }
  res.status(403).json({ ok: false, error: req.t('confirm.err.required'), code: 'REAUTH_REQUIRED', methods, ...(level ? { level } : {}), ...(text ? { text } : {}) });
  return false;
}

/** As a step of a route: next() only after the confirmation. */
const requireConfirmation = (opts) => async (req, res, next) => {
  try { if (await confirmIdentity(req, res, opts)) next(); } catch (err) { next(err); }
};

module.exports = { confirmIdentity, requireConfirmation, refuse, targetOf, targetFrom, SIGNIN_WINDOW_MS };
