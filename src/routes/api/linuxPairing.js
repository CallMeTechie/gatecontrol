'use strict';

/**
 * „Diesen Rechner aufnehmen?“ (services/linuxPairing.js, docs/feature-linux-pairing.md): an administrator, only with a browser
 * session and for themselves.
 *
 *   POST /api/v1/linux-pairing/look    { code } → { ok, request: { id, name, account, … } } — what the computer said
 *   POST /api/v1/linux-pairing/<id>/approve { code, open? } → { ok, name, open }   always freshly confirmed (passkey, else 2FA code,
 *        else password). The id is in the address, because a confirmation counts for one address: for this request, no other
 *   POST /api/v1/linux-pairing/<id>/decline { code } → { ok }
 *        400 invalid_code · 403 limit_reached (approve; the request stays open) · 429 locked (+ retryAfter)
 */

const { Router } = require('express');
const { place } = require('../../utils/doors');
const { requireAdminSession, requirePerson } = require('../../middleware/auth');
const { confirmIdentity } = require('../../middleware/confirmIdentity');
const { personId } = require('../../utils/principal');
const pairing = require('../../services/linuxPairing');
const { failed } = require('./client/linuxPair');

const router = Router();
router.use(requireAdminSession, requirePerson); // never the access for Claude Code (docs/feature-mcp.md „Gesperrt“)
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const str = (v) => (typeof v === 'string' ? v : '');

router.post('/look', (req, res) => {
  try { return res.json({ ok: true, request: pairing.look(personId(req), { code: str((req.body || {}).code) }, place(req)) }); } catch (err) { return failed(res, err); }
});

router.post('/:id/approve', async (req, res) => {
  const b = req.body || {};
  const which = { id: str(req.params.id), code: str(b.code) };
  try {
    const name = pairing.check(personId(req), which, place(req)); // nobody is asked for a passkey for nothing
    if (!(await confirmIdentity(req, res, { level: 'strong', text: req.t('lp.confirm', { name }) }))) return undefined;
    return res.json({ ok: true, ...pairing.approve(personId(req), { ...which, open: b.open === true }, place(req)) });
  } catch (err) { return failed(res, err); }
});

router.post('/:id/decline', (req, res) => {
  const b = req.body || {};
  try { pairing.decline(personId(req), { id: str(req.params.id), code: str(b.code) }, place(req)); return res.json({ ok: true }); } catch (err) { return failed(res, err); }
});

module.exports = router;
