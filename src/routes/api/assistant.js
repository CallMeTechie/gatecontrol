'use strict';

/**
 * API of the KI-Assistent (docs/feature-ki-assistent.md — the contract with the
 * page, services/assistant/). Administrator SESSION only: API tokens get 403.
 * CSRF and the API limiter come from the /api/v1 router. Every conversation and
 * every run belongs to one account; anybody else gets 404.
 *
 *   GET    /                         state, provider, limit (404 on servers without the assistant)
 *   GET    /current                  the latest conversation with its runs (after a page load)
 *   GET    /suggestions?page=&id=    label of the open page, example questions
 *   GET    /budget                   both limits of the month
 *   GET    /settings, PUT /settings
 *   GET    /providers/:id/models     models with tools, their depths and prices
 *   POST   /runs                     { question, conversationId? | observationId?, context? } → 202
 *   GET    /runs/:id                 POST /runs/:id/cancel   POST /runs/:id/retry   GET /runs/:id/sent
 *   GET    /runs/:id/events?after=N  live progress (server-sent events)
 *   GET    /conversations, GET|DELETE /conversations/:id, DELETE /conversations
 *   GET    /handbook, /handbook/search?q=, /handbook/section?book=&section=
 */

const { Router } = require('express');
const { requireAdminSession, requirePerson } = require('../../middleware/auth');
const assistant = require('../../services/assistant');
const settings = require('../../services/assistant/settings');
const targets = require('../../services/assistant/targets');
const handbook = require('../../services/assistant/handbook');
const logger = require('../../utils/logger');

const router = Router();
router.use(requireAdminSession, requirePerson); // never the access for Claude Code (docs/feature-mcp.md „Gesperrt“)
// plans with approval: docs/feature-ki-assistent-plaene.md
router.use('/plans', require('./assistantPlans'));
// what the server notices by itself, orders, weekly reports: docs/feature-ki-assistent-beobachten.md
router.use('/watch', require('./assistantWatch'));
// the card for a new server: docs/feature-ki-assistent-einrichten.md
router.use('/runs/:id/setup', require('./assistantSetup'));
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const STATUS = { invalid: 400, not_found: 404, disabled: 409, ai_off: 409, no_provider: 409, no_model: 409, model_gone: 409, effort_invalid: 409, busy: 409, not_retryable: 409, rate_limit: 429, budget: 402, provider_error: 502 };
const KEEPALIVE_MS = 25000;

const lang = (req) => (req.language === 'en' ? 'en' : 'de');
const uid = (req) => req.session.userId;
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

function fail(req, res, e) {
  const known = e instanceof assistant.AssistantError || e instanceof settings.SettingsError || e instanceof handbook.HandbookError;
  if (known && Object.prototype.hasOwnProperty.call(STATUS, e.code)) {
    return res.status(STATUS[e.code]).json({ ok: false, code: e.code, error: req.t(`assistant.err.${e.code}`), ...(e.field ? { field: e.field } : {}), ...(e.runId ? { runId: e.runId } : {}) });
  }
  logger.error({ err: e && e.message }, 'assistant API failed');
  return res.status(500).json({ ok: false, code: 'internal', error: req.t('common.error') });
}

/** Handler → { ok: true, … } or the error answer. */
const answer = (fn, status = 200) => async (req, res) => {
  try { res.status(status).json({ ok: true, ...(await fn(req)) }); } catch (e) { fail(req, res, e); }
};

router.get('/', answer((req) => assistant.status(uid(req))));
router.get('/current', answer((req) => ({ conversation: assistant.current(uid(req), lang(req)) })));
router.get('/budget', answer(() => ({ budget: settings.budget() })));

router.get('/suggestions', answer((req) => {
  const page = str(req.query.page, 40);
  let ctx;
  try { ctx = targets.context(page ? { page, ...(req.query.id !== undefined ? { id: Number(req.query.id) } : {}) } : null); } catch { throw new assistant.AssistantError('invalid', { field: 'context' }); }
  return { context: ctx ? { page: ctx.page, id: ctx.id, label: targets.label(ctx, lang(req), ctx.name) } : null, questions: targets.suggestions(ctx, settings.get().areas, lang(req)) };
}));

router.get('/settings', answer((req) => settings.view(lang(req))));
router.put('/settings', answer(async (req) => { await assistant.saveSettings(body(req), { ip: req.ip }); return settings.view(lang(req)); }));
router.get('/providers/:id/models', answer((req) => settings.models(String(req.params.id), { refresh: req.query.refresh === '1' })));

const who = (req) => ({ userId: uid(req), sid: req.sessionID, lang: lang(req), host: req.hostname });
const started = (req, r) => ({ conversationId: r.conversationId, run: assistant.view(uid(req), r.runId, lang(req)) });

router.post('/runs', answer(async (req) => {
  const b = body(req);
  if (Object.keys(b).some((k) => !['question', 'conversationId', 'observationId', 'context', '_csrf'].includes(k))) throw new assistant.AssistantError('invalid', { field: 'body' });
  return started(req, await assistant.ask({ ...who(req), question: b.question, conversationId: b.conversationId, observationId: b.observationId, context: b.context }));
}, 202));
router.get('/runs/:id', answer((req) => ({ run: assistant.view(uid(req), String(req.params.id), lang(req)) })));
router.get('/runs/:id/sent', answer((req) => assistant.sent(uid(req), String(req.params.id))));
router.post('/runs/:id/cancel', answer(async (req) => { await assistant.cancel(uid(req), String(req.params.id)); return { run: assistant.view(uid(req), String(req.params.id), lang(req)) }; }));
router.post('/runs/:id/retry', answer(async (req) => started(req, await assistant.retry(uid(req), String(req.params.id), who(req))), 202));

router.get('/runs/:id/events', (req, res) => {
  const seen = req.get('last-event-id') || req.query.after;
  const after = /^\d{1,6}$/.test(String(seen || '')) ? Number(seen) : 0;
  const queue = [];
  let open = false;
  let over = false;
  let off = () => {};
  let keepalive = null;
  const close = () => { over = true; off(); clearInterval(keepalive); if (open) res.end(); };
  const write = (type, data) => res.write(`id: ${data.seq}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  try {
    // collected first: an unknown run is a plain 404, not an empty stream
    off = assistant.subscribe(uid(req), String(req.params.id), { after, lang: lang(req), send: (type, data) => (open ? write(type, data) : queue.push([type, data])), done: () => { if (open) close(); else over = true; } });
  } catch (e) { return fail(req, res, e); }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  open = true;
  for (const [type, data] of queue) write(type, data);
  if (over) return res.end();
  keepalive = setInterval(() => { if (!assistant.sessionAlive(req.sessionID, uid(req))) return close(); res.write(': ping\n\n'); }, KEEPALIVE_MS);
  keepalive.unref();
  // the page went away: the run goes on
  req.on('close', () => { off(); clearInterval(keepalive); });
});

router.get('/conversations', answer((req) => {
  const n = Number(req.query.limit);
  return { conversations: assistant.list(uid(req), Number.isSafeInteger(n) && n >= 1 && n <= 200 ? n : 50) };
}));
router.get('/conversations/:id', answer((req) => ({ conversation: assistant.conversation(uid(req), String(req.params.id), lang(req)) })));
router.delete('/conversations/:id', answer((req) => { assistant.remove(uid(req), String(req.params.id)); return {}; }));
router.delete('/conversations', answer((req) => ({ deleted: assistant.removeAll(uid(req), { ip: req.ip }) })));

const bookLang = (req) => (req.query.lang === 'en' || req.query.lang === 'de' ? req.query.lang : lang(req));
router.get('/handbook', answer((req) => ({ lang: bookLang(req), books: handbook.toc(bookLang(req)) })));
router.get('/handbook/search', answer((req) => {
  const q = str(req.query.q, 200).trim();
  const n = Number(req.query.limit);
  return { q, results: handbook.search(q, bookLang(req), { limit: Number.isSafeInteger(n) && n >= 1 && n <= 30 ? n : 10 }).map(({ foreign, ...r }) => r) };
}));
router.get('/handbook/section', answer((req) => ({ section: handbook.section(str(req.query.book, 100), str(req.query.section, 200), bookLang(req)) })));

module.exports = router;
