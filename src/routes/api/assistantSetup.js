'use strict';

/**
 * API of the card „Neuen Server einrichten“ (docs/feature-ki-assistent-einrichten.md,
 * services/assistant/setup/), mounted under /api/v1/assistant/runs/:id/setup.
 * Administrator SESSION only, CSRF and the API limiter come from the /api/v1
 * router. A card belongs to the owner of its conversation; anybody else gets 404.
 *
 *   GET /                     { setup }
 *   POST /ports { domain, address }   the common ports that answer
 *   POST /plan { values } → 201       the plan, made without the model
 *   POST /cancel
 */

const { Router } = require('express');
const setup = require('../../services/assistant/setup');
const text = require('../../services/assistant/plans/text');
const logger = require('../../utils/logger');

const router = Router({ mergeParams: true });
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const STATUS = { invalid: 400, field: 422, not_ready: 422, not_found: 404, busy: 409, closed: 409, stopped: 409, area_off: 409, room: 409, rate_limit: 429 };
const lang = (req) => (req.language === 'en' ? 'en' : 'de');
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const who = (req) => ({ userId: req.session.userId, sid: req.sessionID, host: req.hostname, lang: lang(req) });
const runId = (req) => String(req.params.id);

function fail(req, res, e) {
  if (!(e instanceof setup.SetupError)) {
    logger.error({ err: e && e.message, stack: e && e.stack }, 'assistant setup API failed');
    return res.status(500).json({ ok: false, code: 'internal', error: req.t('common.error') });
  }
  const { params, text: own, ...extra } = e.extra;
  const l = lang(req);
  const say = (key, p) => text.render(text.make(key, p), l);
  if (e.code === 'not_ready') {
    // a sentence of the plugin's package, else GateControl's own
    const message = own ? text.render(own, l) : say(`assistant.plan.err.${extra.reason}`, params);
    return res.status(422).json({ ok: false, code: e.code, ...extra, error: message.text, message, holds: say('assistant.setup.holds').text, helps: say(`assistant.setup.help.${/^(host|phone)_/.test(extra.reason) || ['publish_dns', 'publish_mail', 'publish_none'].includes(extra.reason) ? extra.reason : /^publish_|^route_|^already$/.test(extra.reason) ? 'publish_hand' : (/^remote_|^plugin$/.test(extra.reason) ? 'remote' : 'service')}`, params).text });
  }
  return res.status(STATUS[e.code]).json({ ok: false, code: e.code, ...extra, error: req.t(e.code === 'field' ? `assistant.setup.field.${extra.reason}` : `assistant.setup.api.${e.code}`) });
}
const answer = (fn, status = 200) => async (req, res) => {
  try { res.status(status).json({ ok: true, ...(await fn(req)) }); } catch (e) { fail(req, res, e); }
};
const shown = (req) => ({ setup: setup.view(req.session.userId, runId(req), lang(req)) });

router.get('/', answer(shown));
router.post('/ports', answer((req) => setup.ports(runId(req), body(req), who(req))));
router.post('/plan', answer(async (req) => { const r = await setup.plan(runId(req), body(req).values, who(req)); return { ...shown(req), ...r }; }, 201));
router.post('/cancel', answer((req) => { setup.cancel(runId(req), who(req)); return shown(req); }));

module.exports = router;
