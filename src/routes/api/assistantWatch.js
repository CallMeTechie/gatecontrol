'use strict';

/**
 * API of the watching of the KI-Assistent (docs/feature-ki-assistent-beobachten.md —
 * the contract with the page, services/assistant/watch/), mounted under
 * /api/v1/assistant/watch. Administrator SESSION only (API tokens get 403), CSRF and
 * the API limiter come from the /api/v1 router. Every administrator sees the same.
 * Reading and deleting works while everything is off as well.
 *
 *   GET  /observations?state=open|done|self|mute&limit=   GET /observations/:id   GET /observations/:id/sent
 *   POST /observations/:id/done { rev }   …/mute { rev, scope }   …/unmute   …/plan { rev } → 201   …/explain → 202
 *   GET|PUT /settings   POST /unmute-rule { rule }
 *   GET  /orders   GET|DELETE /orders/:id   POST /orders/:id/confirm { digest } → 201   …/pause   …/resume   …/take
 *   GET  /reports?limit=   GET|DELETE /reports/:id
 */

const { Router } = require('express');
const { requireAdminSession, requirePerson } = require('../../middleware/auth');
const watch = require('../../services/assistant/watch');
const plans = require('../../services/assistant/plans');
const text = require('../../services/assistant/plans/text');
const i18n = require('../../services/notify/text');
const logger = require('../../utils/logger');

const router = Router();
router.use(requireAdminSession, requirePerson); // never the access for Claude Code (docs/feature-mcp.md „Gesperrt“)
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const STATUS = { invalid: 400, not_found: 404, closed: 409, changed: 409, digest: 409, stopped: 409, disabled: 409, no_plan: 409, plan_open: 409, explain_off: 409, exists: 409, covered: 409, too_many: 409 };

const lang = (req) => (req.language === 'en' ? 'en' : 'de');
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const who = (req) => ({ userId: req.session.userId, sid: req.sessionID, ip: req.ip });
const limit = (req, def, max) => { const n = Number(req.query.limit); return Number.isSafeInteger(n) && n >= 1 && n <= max ? n : def; };
const id = (req) => String(req.params.id);

/** The sentence of an error; „no plan“ says why. */
function sentence(req, e) {
  const m = e.extra.message;
  if (!m) return req.t(`assistant.watch.api.${e.code}`);
  const own = `assistant.watch.note.${m.code}`;
  const key = [own, `assistant.plan.err.${m.code}`].find((k) => i18n.has(lang(req), k)) || 'assistant.plan.err.service';
  return text.render({ k: key, p: m.p || {} }, lang(req)).text;
}
const answer = (fn, status = 200) => async (req, res) => {
  try { res.status(status).json({ ok: true, ...(await fn(req)) }); } catch (e) {
    if (e instanceof watch.WatchError && Object.hasOwn(STATUS, e.code)) {
      const { message, ...extra } = e.extra;
      void message;
      return res.status(STATUS[e.code]).json({ ok: false, code: e.code, error: sentence(req, e), ...extra });
    }
    logger.error({ err: e && e.message, stack: e && e.stack }, 'assistant watch API failed');
    return res.status(500).json({ ok: false, code: 'internal', error: req.t('common.error') });
  }
};
const shown = (req) => ({ observation: watch.get(id(req), lang(req)) });

router.get('/observations', answer((req) => watch.list({ state: typeof req.query.state === 'string' ? req.query.state : 'open', limit: limit(req, 50, 200) }, lang(req))));
router.get('/observations/:id', answer(shown));
router.get('/observations/:id/sent', answer((req) => watch.sent(id(req))));
router.post('/observations/:id/done', answer((req) => { watch.done(id(req), body(req), who(req), lang(req)); return shown(req); }));
router.post('/observations/:id/mute', answer((req) => { watch.mute(id(req), body(req), who(req), lang(req)); return shown(req); }));
router.post('/observations/:id/unmute', answer((req) => { watch.unmute(id(req), who(req)); return shown(req); }));
router.post('/observations/:id/explain', answer((req) => { watch.explainAgain(id(req), who(req)); return shown(req); }, 202));
router.post('/observations/:id/plan', answer(async (req) => { const plan = await watch.requestPlan(id(req), body(req), who(req), lang(req)); return { ...shown(req), plan: plans.get(plan, who(req), lang(req)) }; }, 201));

router.get('/settings', answer((req) => watch.settingsView(lang(req))));
router.put('/settings', answer((req) => { watch.saveSettings(body(req), who(req)); return watch.settingsView(lang(req)); }));
router.post('/unmute-rule', answer((req) => { watch.unmuteRule(String(body(req).rule || ''), who(req)); return watch.settingsView(lang(req)); }));

const order = (req) => ({ order: watch.orders.get(id(req), who(req), lang(req)) });
router.get('/orders', answer((req) => watch.orders.list(who(req), lang(req))));
router.get('/orders/:id', answer(order));
router.post('/orders/:id/confirm', answer((req) => { watch.orders.confirm(id(req), body(req), who(req)); return order(req); }, 201));
router.post('/orders/:id/pause', answer((req) => { watch.orders.pause(id(req), who(req)); return order(req); }));
router.post('/orders/:id/resume', answer((req) => { watch.orders.resume(id(req), who(req)); return order(req); }));
router.post('/orders/:id/take', answer((req) => { watch.orders.resume(id(req), who(req), { take: true }); return order(req); }));
router.delete('/orders/:id', answer((req) => { watch.orders.remove(id(req), who(req)); return {}; }));

router.get('/reports', answer((req) => watch.report.list(limit(req, 26, 26), lang(req))));
router.get('/reports/:id', answer((req) => ({ report: watch.report.get(id(req), lang(req)) })));
router.delete('/reports/:id', answer((req) => { watch.report.remove(id(req)); return {}; }));

module.exports = router;
