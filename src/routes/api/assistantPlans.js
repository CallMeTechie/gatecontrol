'use strict';

/**
 * API of the plans of the KI-Assistent (docs/feature-ki-assistent-plaene.md — the
 * contract with the page, services/assistant/plans/), mounted under
 * /api/v1/assistant/plans. Administrator SESSION only (API tokens get 403), CSRF and
 * the API limiter come from the /api/v1 router. Every administrator sees every plan.
 *
 *   GET  /?state=open|done|expired&limit=      GET /:id
 *   POST /:id/confirm { digest, for }          begin a fresh confirmation (another login than the one that asked)
 *   POST /:id/approve { digest, upTo, confirmation? } → 202     POST /:id/undo { digest, confirmation? } → 202
 *   POST /:id/recheck                          look once more at what is done but not confirmed
 *   POST /:id/human { digest, confirmation? }   the command for the step at the computer: only in this answer
 *   POST /:id/finish                           no longer wait for it
 *   POST /:id/reject   POST /:id/stop   POST /:id/renew { replace? } → 201
 *   GET  /:id/events?after=N                   live progress (server-sent events)
 *   GET|PUT /settings   POST /stop-all   POST /resume/confirm   POST /resume { confirmation }
 */

const { Router } = require('express');
const { requireAdminSession, requirePerson } = require('../../middleware/auth');
const plans = require('../../services/assistant/plans');
const text = require('../../services/assistant/plans/text');
const logger = require('../../utils/logger');

const router = Router();
router.use(requireAdminSession, requirePerson); // never the access for Claude Code (docs/feature-mcp.md „Gesperrt“)
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const STATUS = { invalid: 400, confirm_required: 403, confirm_failed: 403, not_found: 404, closed: 409, expired: 409, digest: 409, other_running: 409, stopped: 409, area_off: 409, undo_changed: 409, undo_none: 409,
  not_renewable: 409, not_possible: 409, would_replace: 409, confirm_expired: 409, confirm_unavailable: 409, daily_limit: 429, too_soon: 429, redeemed: 409, route_busy: 409, not_yours: 403, confirm_locked: 429 };
const KEEPALIVE_MS = 25000;

const lang = (req) => (req.language === 'en' ? 'en' : 'de');
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const who = (req) => ({ userId: req.session.userId, sid: req.sessionID, ip: req.ip, host: req.hostname });

/** The confirmation this login began: taken out, it counts once. */
function takeConfirm(req) {
  const id = req.session.planConfirm;
  delete req.session.planConfirm;
  return { ...who(req), confirmId: id };
}
function begun(req, r) {
  req.session.planConfirm = r.id;
  return { methods: r.methods, ...(r.passkeyOptions ? { passkeyOptions: r.passkeyOptions } : {}) };
}

function fail(req, res, e) {
  if (e instanceof plans.PlanApiError && Object.hasOwn(STATUS, e.code)) {
    const { message, ...extra } = e.extra;
    const error = message ? text.render(message, lang(req)).text : req.t(`assistant.plan.api.${e.code}`);
    return res.status(STATUS[e.code]).json({ ok: false, code: e.code, error, ...extra });
  }
  logger.error({ err: e && e.message, stack: e && e.stack }, 'assistant plans API failed');
  return res.status(500).json({ ok: false, code: 'internal', error: req.t('common.error') });
}
const answer = (fn, status = 200) => async (req, res) => {
  try { res.status(status).json({ ok: true, ...(await fn(req)) }); } catch (e) { fail(req, res, e); }
};
const planOf = (req, id = String(req.params.id)) => ({ plan: plans.get(id, who(req), lang(req)) });

router.get('/', answer((req) => {
  const n = Number(req.query.limit);
  return plans.list({ state: typeof req.query.state === 'string' ? req.query.state : 'open', limit: Number.isSafeInteger(n) && n >= 1 && n <= 200 ? n : 50 }, who(req), lang(req));
}));

router.get('/settings', answer((req) => plans.settingsView(lang(req))));
router.put('/settings', answer((req) => { plans.saveSettings(body(req), { ip: req.ip }); return plans.settingsView(lang(req)); }));
router.post('/stop-all', answer(async (req) => { const r = await plans.stopAll(who(req)); return { ...plans.settingsView(lang(req)), ...r }; }));
router.post('/resume/confirm', answer(async (req) => begun(req, await plans.beginResume(who(req)))));
router.post('/resume', answer(async (req) => { await plans.resume(body(req), takeConfirm(req)); return plans.settingsView(lang(req)); }));

router.get('/:id', answer((req) => planOf(req)));
router.post('/:id/confirm', answer(async (req) => begun(req, await plans.beginConfirm(String(req.params.id), body(req), who(req)))));
router.post('/:id/approve', answer(async (req) => { await plans.approve(String(req.params.id), body(req), takeConfirm(req)); return planOf(req); }, 202));
router.post('/:id/undo', answer(async (req) => { await plans.undo(String(req.params.id), body(req), takeConfirm(req)); return planOf(req); }, 202));
router.post('/:id/reject', answer((req) => { plans.reject(String(req.params.id), who(req)); return planOf(req); }));
router.post('/:id/stop', answer((req) => { plans.stop(String(req.params.id)); return planOf(req); }));
router.post('/:id/human', answer(async (req) => { const r = await plans.human(String(req.params.id), body(req), { ...takeConfirm(req), lang: lang(req) }); return { ...planOf(req), ...r }; }));
router.post('/:id/finish', answer((req) => { plans.finish(String(req.params.id), who(req)); return planOf(req); }));
router.post('/:id/recheck', answer(async (req) => { await plans.recheck(String(req.params.id), who(req)); return planOf(req); }));
router.post('/:id/renew', answer(async (req) => planOf(req, await plans.renew(String(req.params.id), who(req), { replace: body(req).replace === true })), 201));

router.get('/:id/events', (req, res) => {
  const seen = req.get('last-event-id') || req.query.after;
  const after = /^\d{1,6}$/.test(String(seen || '')) ? Number(seen) : 0;
  const queue = [];
  let open = false;
  let over = false;
  let off = () => {};
  let keepalive = null;
  const close = () => { over = true; off(); clearInterval(keepalive); if (open) res.end(); };
  const write = (type, data) => res.write(`id: ${data.seq}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  const { sessionAlive } = require('../../services/assistant');
  const send = (type, data) => (open ? write(type, data) : queue.push([type, data]));
  try {
    // collected first: an unknown plan is a plain 404, not an empty stream
    off = plans.subscribe(String(req.params.id), { after, who: who(req), lang: lang(req), send, allowed: () => sessionAlive(req.sessionID, req.session.userId), done: () => { if (open) close(); else over = true; } });
  } catch (e) { return fail(req, res, e); }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  open = true;
  for (const [type, data] of queue) write(type, data);
  if (over) return res.end();
  keepalive = setInterval(() => { if (!sessionAlive(req.sessionID, req.session.userId)) return close(); res.write(': ping\n\n'); }, KEEPALIVE_MS);
  keepalive.unref();
  // the page went away: the plan goes on
  req.on('close', () => { off(); clearInterval(keepalive); });
});

module.exports = router;
