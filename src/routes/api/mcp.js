'use strict';

/**
 * API for people around the access for Claude Code (docs/feature-mcp.md „Endpunkte für Menschen“), /api/v1/mcp.
 * Administrator SESSION only: neither an API token nor the access itself ever gets here. CSRF comes from the /api/v1 router.
 *
 *   GET  /                                       licence, emergency stop, areas, accesses
 *   POST /accesses/confirm      POST /accesses { peerId, account, areas?, onServer?, confirmation }
 *   POST /accesses/:id/confirm  PUT /accesses/:id { enabled?, areas?, webDomain?, confirmation? }   DELETE /accesses/:id?addresses=close → { left }
 *   GET  /accesses/:id/full       what runs or ran for a while, and what it did     POST /accesses/:id/full/confirm { minutes }
 *   POST /accesses/:id/full { minutes, confirmation }     DELETE /accesses/:id/full     DELETE /accesses/:id/personal/:kind
 *   POST /accesses/:id/full/undo/confirm { requests }     POST /accesses/:id/full/undo { requests, confirmation } → 202, goes on by itself
 *   GET  /full                    where access for a while runs, for the band on every page
 *   GET  /computers                              Linux computers with the agent      GET /computers/:id      GET /accesses/:id/log   what it looked up, what changed
 *   GET  /requests?access=&state=open|closed&limit=      GET /requests/:id
 *   POST /requests/:id/confirm { digest, minutes? }   POST /requests/:id/approve { digest, minutes?, confirmation } → 202   POST /requests/:id/reject
 *   POST /requests/:id/behind-sign-in → 201 the request in its place, with a login in front of what it opens
 *   POST /requests/:id/undo → 201 the request that takes it back
 *   GET  /cloud                   the way in for Claude in the cloud: on, name, passkeys, who is connected     DELETE /cloud   off, for everybody
 *   POST /cloud/name { domain }   does the name lead here?     POST /cloud/open/confirm, /cloud/open { passkey, domain? }   DELETE /cloud/open
 *   POST /stop      POST /resume/confirm      POST /resume { confirmation }
 */

const { Router } = require('express');
const { requireAdminSession, requirePerson } = require('../../middleware/auth');
const { mcpDecisionLimiter } = require('../../middleware/rateLimit');
const { personId } = require('../../utils/principal');
const mcp = require('../../services/mcp');
const cloudSignIn = require('../../services/mcp/cloudSignIn');
const cloudDoor = require('../../services/mcp/cloudDoor');
const logger = require('../../utils/logger');

const router = Router();
router.use(requireAdminSession, requirePerson); // never the access for Claude Code (docs/feature-mcp.md „Gesperrt“)
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const STATUS = { invalid: 400, on_server_unknown: 400, confirm_required: 403, confirm_failed: 403, confirm_locked: 429, not_yours: 403, same_computer: 403, over_vpn: 403, cloud_over_vpn: 403, own_device: 403, factor_new: 403, factor_blocked: 403, other_passkey: 403, license: 403, not_found: 404 }; // everything else 409
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const who = (req) => ({ userId: personId(req), sid: req.sessionID, ip: require('../../utils/doors').sender(req) });
const idOf = (req) => (/^\d{1,12}$/.test(String(req.params.id)) ? Number(req.params.id) : -1);

function begun(req, r) {
  req.session.mcpConfirm = r.id;
  return { methods: r.methods, ...(r.passkeyOptions ? { passkeyOptions: r.passkeyOptions } : {}) };
}
/** The confirmation this login began: taken out, it counts once. */
function taken(req) {
  const confirmId = req.session.mcpConfirm;
  delete req.session.mcpConfirm;
  return { ...who(req), confirmId };
}

/** What is wrong with the name for Claude in the cloud, and what to do about it at the DNS provider, in one sentence. */
const NAME_TEXTS = ['ok', 'invalid', 'taken', 'not_public', 'no_records', 'a_mismatch', 'aaaa_mismatch', 'aaaa_without_ipv6', 'caa_blocks', 'server_ip_unknown', 'resolver_unreachable'];
const nameText = (req, code, domain) => req.t(`mcp.cloud.name.${NAME_TEXTS.includes(code) ? code : 'other'}`, { name: String(domain || '').slice(0, 253), like: cloudDoor.management() || '' });

/** Claude Code works on the server itself, or did until a day ago: then from when on it is as before. */
const serverText = (req, code, x) => (x.until ? req.t(`mcp.err.${code}_until`, { when: require('../../services/mcp/factors').soon(Date.parse(x.until), req.language) }) : req.t(`mcp.err.${code}`));
/** For the two pages about Claude in the cloud: the same sentence. */
const said = (req, v) => ({ ...v, overVpn: v.overVpn ? { ...v.overVpn, text: serverText(req, 'cloud_over_vpn', v.overVpn) } : null });
/** A factor that is too young: from when on it counts, and what does until then. */
function textOf(req, e) {
  if (e.code === 'invalid' && e.extra.field === 'webDomain') return req.t(`mcp.err.webdomain_${e.extra.reason}`);
  if (e.code === 'invalid' && e.extra.field === 'minutes') return req.t('mcp.err.minutes');
  if (e.code === 'name') return nameText(req, e.extra.reason, body(req).domain);
  if (e.code === 'cloud_over_vpn' || (e.code === 'over_vpn' && e.extra.until)) return serverText(req, e.code, e.extra);
  if (e.code !== 'factor_new') return req.t(`mcp.err.${e.code}`);
  return req.t(e.extra.older ? 'mcp.err.factor_new_older' : 'mcp.err.factor_new', { when: require('../../services/mcp/factors').when(Date.parse(e.extra.from), req.language) });
}
const answer = (fn, status = 200) => async (req, res) => {
  try { res.status(status).json({ ok: true, ...(await fn(req)) }); } catch (e) {
    if (e instanceof mcp.McpError) return res.status(STATUS[e.code] || 409).json({ ok: false, code: e.code, error: textOf(req, e), ...e.extra });
    logger.error({ err: e && e.message, stack: e && e.stack }, 'mcp API failed');
    return res.status(500).json({ ok: false, code: 'internal', error: req.t('common.error') });
  }
};
const requestOf = async (req) => ({ request: await mcp.get(String(req.params.id), who(req)) });

router.get('/', answer((req) => mcp.overview(personId(req))));
router.get('/computers', answer(() => ({ computers: mcp.computers() })));
router.get('/computers/:id', answer(async (req) => ({ computer: await mcp.computer(idOf(req)) })));

router.post('/accesses/confirm', mcpDecisionLimiter, answer(async (req) => begun(req, await mcp.beginAccess(null, body(req), who(req)))));
router.post('/accesses', mcpDecisionLimiter, answer(async (req) => ({ access: await mcp.saveAccess(null, body(req), taken(req)) }), 201));
router.post('/accesses/:id/confirm', mcpDecisionLimiter, answer(async (req) => begun(req, await mcp.beginAccess(idOf(req), body(req), who(req)))));
router.put('/accesses/:id', mcpDecisionLimiter, answer(async (req) => ({ access: await mcp.saveAccess(idOf(req), body(req), taken(req)) })));
router.get('/accesses/:id/log', answer((req) => ({ entries: mcp.log(idOf(req), req.language, who(req)) })));
router.delete('/accesses/:id', answer(async (req) => ({ left: await mcp.removeAccess(idOf(req), who(req), { close: req.query.addresses === 'close' }) })));

router.get('/full', answer(() => ({ running: mcp.runningFull() })));
router.get('/accesses/:id/full', answer((req) => mcp.fullOf(idOf(req), who(req))));
router.post('/accesses/:id/full/confirm', mcpDecisionLimiter, answer(async (req) => begun(req, await mcp.beginFull(idOf(req), body(req), who(req)))));
router.post('/accesses/:id/full', mcpDecisionLimiter, answer(async (req) => ({ access: await mcp.startFull(idOf(req), body(req), taken(req)) }), 201));
router.post('/accesses/:id/full/undo/confirm', mcpDecisionLimiter, answer(async (req) => begun(req, await mcp.beginUndoFull(idOf(req), body(req), who(req)))));
router.post('/accesses/:id/full/undo', mcpDecisionLimiter, answer(async (req) => mcp.undoFull(idOf(req), body(req), taken(req)), 202));
router.delete('/accesses/:id/full', answer((req) => ({ access: mcp.endGrant(idOf(req), 'full', who(req)) })));
router.delete('/accesses/:id/personal/:kind', answer((req) => ({ access: mcp.endGrant(idOf(req), String(req.params.kind), who(req)) })));

router.get('/requests', answer((req) => {
  const n = Number(req.query.limit);
  const access = /^\d{1,12}$/.test(String(req.query.access || '')) ? Number(req.query.access) : null;
  const open = req.query.state === 'open' ? true : (req.query.state === 'closed' ? false : null);
  return { requests: mcp.list({ access, open, limit: Number.isSafeInteger(n) && n >= 1 && n <= 200 ? n : 50 }, who(req)) };
}));
router.get('/requests/:id', answer(requestOf));
router.post('/requests/:id/confirm', mcpDecisionLimiter, answer(async (req) => begun(req, await mcp.beginApprove(String(req.params.id), body(req), who(req)))));
router.post('/requests/:id/approve', mcpDecisionLimiter, answer(async (req) => { await mcp.approve(String(req.params.id), body(req), taken(req)); return requestOf(req); }, 202));
router.post('/requests/:id/reject', answer((req) => { mcp.reject(String(req.params.id), who(req)); return requestOf(req); }));

router.post('/requests/:id/behind-sign-in', mcpDecisionLimiter, answer(async (req) => ({ request: await mcp.behindSignIn(String(req.params.id), who(req)) }), 201));
router.post('/requests/:id/undo', mcpDecisionLimiter, answer(async (req) => ({ request: await mcp.undo(String(req.params.id), who(req)) }), 201));

// The way in for Claude in the cloud (docs/feature-mcp-cloud.md „Eingang“): a person opens it with her passkey, every administrator can close it
router.get('/cloud', answer((req) => said(req, cloudDoor.view(who(req)))));
router.post('/cloud/name', mcpDecisionLimiter, answer(async (req) => { const c = await cloudDoor.check(body(req).domain); return { name: { ...c, text: nameText(req, c.code, c.domain) } }; }));
router.post('/cloud/open/confirm', mcpDecisionLimiter, answer(async (req) => begun(req, await cloudDoor.begin(body(req), who(req)))));
router.post('/cloud/open', mcpDecisionLimiter, answer(async (req) => said(req, await cloudDoor.open(body(req), taken(req))), 201));
router.delete('/cloud/open', answer((req) => said(req, cloudDoor.cancel(who(req)))));
router.delete('/cloud', answer(async (req) => said(req, await cloudDoor.off(who(req)))));

// Claude in the cloud wants to be let in (docs/feature-mcp-cloud.md „Anmeldung“): only the person whose address it is
router.get('/cloud/connect/:ticket', answer((req) => ({ ask: said(req, cloudSignIn.view(String(req.params.ticket), who(req))) })));
router.post('/cloud/connect/:ticket/confirm', mcpDecisionLimiter, answer(async (req) => begun(req, await cloudSignIn.begin(String(req.params.ticket), body(req), who(req)))));
router.post('/cloud/connect/:ticket/agree', mcpDecisionLimiter, answer(async (req) => cloudSignIn.agree(String(req.params.ticket), body(req), taken(req))));
router.post('/cloud/connect/:ticket/refuse', answer((req) => cloudSignIn.refuse(String(req.params.ticket), who(req))));

router.post('/stop', answer((req) => { mcp.stopAll(who(req)); return mcp.overview(personId(req)); }));
router.post('/resume/confirm', mcpDecisionLimiter, answer(async (req) => begun(req, await mcp.beginResume(who(req)))));
router.post('/resume', mcpDecisionLimiter, answer(async (req) => { await mcp.resume(body(req), taken(req)); return mcp.overview(personId(req)); }));

module.exports = router;
