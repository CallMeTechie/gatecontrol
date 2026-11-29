'use strict';

// "Fernseher als Haushaltsgeräte" (Einstellungen › Client-Richtlinien, services/household.js,
// docs/feature-household-devices.md): the switch, the household devices and the way back for a
// single TV. Admin session only (TOKEN_FORBIDDEN in ./index.js + the requireAdmin role gate).
//
//   GET  /api/v1/settings/household                       → { ok, data: { enabled, devices, personal } }
//   PUT  /api/v1/settings/household { enabled }           → { ok, data } (on: the personal TVs convert now)
//   POST /api/v1/settings/household/devices/:id/personal { userId? }
//        a household device back to the person who paired it (or userId) — pinned, never converted again
//   POST /api/v1/settings/household/devices/:id/household  a personal app device → household device (pinned)
//   PUT  /api/v1/settings/household/children/:id { allowed }  a child (family group) may sign in on household devices
//   DELETE /api/v1/settings/household/sessions/:id         end a person's sign-in on a TV (services/householdSignin.js)
// Every answer's data also carries { children, sessions } of the personal sign-in.

const { Router } = require('express');
const household = require('../../../services/household');
const signin = require('../../../services/householdSignin');
const logger = require('../../../utils/logger');

const router = Router();

const CODES = { not_found: 404, not_household: 409, not_app: 409, no_owner: 400, owner_disabled: 400, child_not_found: 404, session_not_found: 404 };

/** The card: the switch and the TVs (household.view) plus the children's release and who is signed in. */
function view() {
  return { ...household.view(), children: signin.children(), sessions: signin.listActive() };
}

function fail(req, res, err, what) {
  if (err && CODES[err.code]) {
    return res.status(CODES[err.code]).json({ ok: false, code: err.code, error: req.t('st.hh.err.' + err.code) });
  }
  logger.error({ err: err && err.message }, `${what} failed`);
  return res.status(500).json({ ok: false, error: req.t('common.error') });
}

const idOf = (req) => (/^[1-9]\d{0,14}$/.test(String(req.params.id || '')) ? Number(req.params.id) : null);

router.get('/household', (req, res) => {
  try { return res.json({ ok: true, data: view() }); } catch (err) { return fail(req, res, err, 'GET /household'); }
});

router.put('/household', (req, res) => {
  const on = req.body && req.body.enabled;
  if (typeof on !== 'boolean') return res.status(400).json({ ok: false, error: req.t('st.hh.err.invalid') });
  try {
    household.setTvEnabled(on, { actorId: req.session && req.session.userId, ip: req.ip });
    return res.json({ ok: true, data: view() });
  } catch (err) { return fail(req, res, err, 'PUT /household'); }
});

router.post('/household/devices/:id/personal', (req, res) => {
  const id = idOf(req);
  if (id == null) return fail(req, res, { code: 'not_found' });
  const uid = req.body && req.body.userId != null ? Number(req.body.userId) : null;
  if (uid != null && !Number.isSafeInteger(uid)) return fail(req, res, { code: 'no_owner' });
  try {
    household.makePersonal(id, { userId: uid, actorId: req.session && req.session.userId, ip: req.ip });
    return res.json({ ok: true, data: view() });
  } catch (err) { return fail(req, res, err, 'POST /household/devices/:id/personal'); }
});

router.post('/household/devices/:id/household', (req, res) => {
  const id = idOf(req);
  if (id == null) return fail(req, res, { code: 'not_found' });
  try {
    household.makeHousehold(id, { actorId: req.session && req.session.userId, ip: req.ip });
    return res.json({ ok: true, data: view() });
  } catch (err) { return fail(req, res, err, 'POST /household/devices/:id/household'); }
});

router.put('/household/children/:id', (req, res) => {
  const id = idOf(req);
  const allowed = req.body && req.body.allowed;
  if (typeof allowed !== 'boolean') return res.status(400).json({ ok: false, error: req.t('st.hh.err.invalid') });
  if (id == null || !signin.children().some((c) => c.id === id)) return fail(req, res, { code: 'child_not_found' });
  try {
    signin.setChildAllowed(id, allowed, { actorId: req.session && req.session.userId, ip: req.ip });
    return res.json({ ok: true, data: view() });
  } catch (err) { return fail(req, res, err && err.code === 'not_found' ? { code: 'child_not_found' } : err, 'PUT /household/children/:id'); }
});

router.delete('/household/sessions/:id', (req, res) => {
  const id = idOf(req);
  if (id == null) return fail(req, res, { code: 'session_not_found' });
  try {
    signin.endByAdmin(id, { actorId: req.session && req.session.userId, ip: req.ip });
    return res.json({ ok: true, data: view() });
  } catch (err) { return fail(req, res, err && err.code === 'not_found' ? { code: 'session_not_found' } : err, 'DELETE /household/sessions/:id'); }
});

module.exports = router;
