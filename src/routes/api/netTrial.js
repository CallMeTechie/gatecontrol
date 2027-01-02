'use strict';

/**
 * A network change on trial (services/netTrial.js, docs/feature-net-trial.md), /api/v1/net-trial. Administrator SESSION
 * only: neither an API token nor the access for Claude Code ever gets here. CSRF comes from the /api/v1 router.
 *
 *   GET  /              → { trial: { id, place, state, until?, secondsLeft?, waits?, onBackupLine?, needsVpn, stuck, can: { keep, return }, whyNot? } | null }
 *   POST /:id/keep      „Passt so“: only the person who confirmed the change, from the VPN when it may cut the VPN
 *   POST /:id/return    „Jetzt zurückstellen“: every administrator; { anyway: true } while the gateway is on the backup line it is about
 *        403 not_yours, same_computer, over_vpn, not_in_vpn, no_app, not_affected, not_fetched, gateway_waits, gateway_offline · 404 not_found · 409 over, changed, on_backup_line
 */

const { Router } = require('express');
const { requireAdminSession, requirePerson } = require('../../middleware/auth');
const { personId } = require('../../utils/principal');
const trials = require('../../services/netTrial');
const logger = require('../../utils/logger');

const router = Router();
router.use(requireAdminSession, requirePerson); // never the access for Claude Code (docs/feature-mcp.md „Gesperrt“)
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const STATUS = { not_yours: 403, same_computer: 403, over_vpn: 403, not_in_vpn: 403, no_app: 403, not_affected: 403, not_fetched: 403, gateway_waits: 403, gateway_offline: 403, not_found: 404 }; // everything else 409
const who = (req) => ({ userId: personId(req), ip: require('../../utils/doors').sender(req) });
const idOf = (req) => (/^\d{1,12}$/.test(String(req.params.id)) ? Number(req.params.id) : -1);
const answer = (fn) => async (req, res) => {
  try { res.json({ ok: true, trial: await fn(req) }); } catch (e) {
    if (e instanceof trials.TrialError) return res.status(STATUS[e.code] || 409).json({ ok: false, code: e.code, error: req.t(`net_trial.err.${e.code}`), ...e.extra });
    logger.error({ err: e && e.message }, 'net trial API failed');
    return res.status(500).json({ ok: false, code: 'internal', error: req.t('common.error') });
  }
};

router.get('/', answer((req) => trials.current(who(req))));
router.post('/:id/keep', answer((req) => trials.keep(idOf(req), who(req))));
router.post('/:id/return', answer((req) => trials.giveBack(idOf(req), who(req), { anyway: !!req.body && req.body.anyway === true })));

module.exports = router;
