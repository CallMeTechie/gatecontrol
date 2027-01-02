'use strict';

const rateLimit = require('express-rate-limit');
// Every key built from the client address goes through ipKeyGenerator
// (express-rate-limit 8): IPv6 clients count per /56 prefix (one household
// or customer allocation), so rotating through the own prefix no longer
// yields a fresh budget per address; IPv4-mapped IPv6 becomes plain IPv4.
// A keyGenerator reading req.ip without it is logged as ERR_ERL_KEY_GEN_IPV6.
const { ipKeyGenerator } = rateLimit;
const config = require('../../config/default');

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: config.auth.rateLimitLogin,
  standardHeaders: true,
  legacyHeaders: true,
  keyGenerator: (req) => ipKeyGenerator(req.ip),
  handler: (req, res) => {
    res.status(429).json({ error: req.t('error.rate_limit.login') });
  },
});

// One browser session of a person: another one (also one in wrong hands) does not use up the budget.
const ownSession = (req) => (req.session && req.session.userId ? `${req.session.userId}:${req.sessionID}` : ipKeyGenerator(req.ip));

// Profile 2FA setup/confirm: a wrong confirmation code is a guess against
// the pending secret, so budget it like the login form (2x the login cap,
// per browser session — the caller already holds a full session).
const twoFactorSetupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => Math.max(1, config.auth.rateLimitLogin) * 2,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `2fa:${ownSession(req)}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: req.t('error.rate_limit.login') });
  },
});

// Passkey login (options + verify, POST /login/passkey*). Own bucket per IP so
// a passkey ceremony (two requests) does not eat the password form's budget
// and vice versa. A passkey cannot be guessed, so this is anti-noise/anti-DoS;
// failed attempts count (no skipFailedRequests).
const passkeyLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => Math.max(1, config.auth.rateLimitLogin) * 4,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `passkey-login:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: req.t('error.rate_limit.login') });
  },
});

// Profile passkey management (add/remove). The re-auth password check rides
// on these requests, so budget them like the 2FA setup, per session user.
const passkeyManageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => Math.max(1, config.auth.rateLimitLogin) * 4,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `passkey-manage:${ownSession(req)}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: req.t('error.rate_limit.login') });
  },
});

// „Bist du es?“ before a change of the sign-in (POST /api/v1/profile/confirm/*), per person: anti-noise only, five wrong
// confirmations lock on their own (services/reauth.js). Two requests per confirmation.
const confirmLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `confirm:${ownSession(req)}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: req.t('error.rate_limit.login') });
  },
});

// „Fernwartung per SSH“ (routes/api/gatewaySsh.js): confirmation, session, the manual way — per person; the
// confirmation itself also locks after 5 failures (services/gatewaySsh/access.js)
const gatewaySshLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `gateway-ssh:${(req.session && req.session.userId) || ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, code: 'rate_limited', error: req.t('error.rate_limit.login') });
  },
});

// The KI-Assistent has budgets of its own: open dashboards of the same address must not take away the way to stop or take
// back what it does. The brakes (stop everything, stop, end, reject, take back) have one that nothing else uses.
const ASSISTANT = /^\/api\/v1\/assistant(?:\/|$)/;
const BRAKE = /^\/api\/v1\/assistant\/plans\/(?:stop-all|[^/]+\/(?:stop|finish|reject|undo|confirm))\/?$/;
const pathOf = (req) => String(req.originalUrl || '').split('?')[0].toLowerCase();
const isBrake = (req) => req.method === 'POST' && BRAKE.test(pathOf(req));
// a signed-in person in the browser; API tokens stay with the general budget
const ofAssistant = (req) => !req.tokenAuth && !!(req.session && req.session.userId) && ASSISTANT.test(pathOf(req));
const assistantBudget = (o) => rateLimit({
  standardHeaders: true,
  legacyHeaders: false,
  skipFailedRequests: true,
  ...o,
  handler: (req, res) => { res.status(429).json({ ok: false, code: 'rate_limit', error: req.t('error.rate_limit.api') }); },
});
const assistantLimiter = assistantBudget({
  windowMs: 15 * 60 * 1000, max: () => config.auth.rateLimitApi * 10, keyGenerator: (req) => `assistant:${ownSession(req)}`, skip: (req) => !ofAssistant(req) || isBrake(req),
});
// against a runaway script only: no person clicks that often
const assistantBrakeLimiter = assistantBudget({ windowMs: 60 * 1000, max: 240, keyGenerator: (req) => `assistant-brake:${ownSession(req)}`, skip: (req) => !ofAssistant(req) || !isBrake(req) });

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  skip: ofAssistant,
  max: (req) => (req.session && req.session.userId)
    ? config.auth.rateLimitApi * 10
    : config.auth.rateLimitApi,
  standardHeaders: true,
  legacyHeaders: true,
  // Don't count failed (4xx/5xx) responses toward the limit. This breaks the
  // feedback loop where, once the window is exhausted, the dashboard's continued
  // polling keeps getting 429s that themselves pin the counter — so the window
  // never recovers until the process restarts. With this, only successful
  // requests count and an exhausted window self-recovers within windowMs.
  // Intentionally NOT applied to the login / route-auth limiters, where failed
  // attempts MUST count (brute-force protection).
  skipFailedRequests: true,
  // the VPN service of a PC has a count of its own: it and the app must not shut each other out
  keyGenerator: (req) => req.tokenAuth ? `${req.tokenService ? 'service' : 'token'}:${req.tokenId}` : ipKeyGenerator(req.ip),
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: req.t('error.rate_limit.api') });
  },
});

// CON10ER integration API (routes/api/integrationsCon10er.js, contract §11).
// Errors in the contract's format { ok: false, error: { code, message } }.
function integrationRateLimited(req, res) {
  res.status(429).json({ ok: false, error: { code: 'rate_limited', message: 'Too many requests — try again later' } });
}
// Refused requests only (no, an implausible or an unknown token, wrong scope),
// per IP — called by the router's authenticate for exactly those requests, so a
// valid token is never locked out by failures from the same address or NAT.
const integrationAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => Math.max(1, config.auth.rateLimitIntegrationAuth),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `c10-auth:${ipKeyGenerator(req.ip)}`,
  handler: integrationRateLimited,
});
// After authentication, per installation (an unbound token: per token): one
// budget however many addresses the installation calls from.
const integrationLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: () => Math.max(1, config.auth.rateLimitIntegration),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.integration && req.integration.bound ? `c10:inst:${req.integration.bound}` : `c10:tok:${req.integration ? req.integration.tokenId : ipKeyGenerator(req.ip)}`),
  handler: integrationRateLimited,
});

const routeAuthLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: true,
  keyGenerator: (req) => ipKeyGenerator(req.ip),
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: req.t('error.rate_limit.route_auth_login') || 'Too many login attempts. Try again later.' });
  },
});

const routeAuthCodeLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: true,
  keyGenerator: (req) => ipKeyGenerator(req.ip),
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: req.t('error.rate_limit.route_auth_code') || 'Too many code requests. Try again later.' });
  },
});

const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: true,
  keyGenerator: (req) => req.tokenAuth ? `upload:${req.tokenId}` : `upload:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'Too many uploads. Try again later.' });
  },
});

// Official plugin catalogue (routes/api/pluginCatalog.js, admin session only):
// POST /install downloads one catalogue package from GitHub and inspects it
// (signature-checked). "Alle aktualisieren" prepares every pending update at
// once, one request per plugin, so the downloads get a bucket of their own per
// signed-in account, sized for updating all official plugins several times in
// the window — not the upload budget (backup restore, branding,
// /plugins/inspect). ?refresh=1 (the catalogue fetched again) stays modest.
// The 429 says in the person's language when to try again.
function pluginCatalogRateLimited(key) {
  return (req, res) => {
    const reset = req.rateLimit && req.rateLimit.resetTime ? new Date(req.rateLimit.resetTime).getTime() : 0;
    const retryAfter = reset ? Math.max(1, Math.ceil((reset - Date.now()) / 1000)) : 60;
    const minutes = Math.max(1, Math.ceil(retryAfter / 60));
    res.set('Retry-After', String(retryAfter));
    res.status(429).json({ ok: false, code: 'rate_limited', retryAfter, error: req.t ? req.t(key, { minutes }) : 'rate_limited' });
  };
}
const pluginCatalogKey = (prefix) => (req) => (req.session && req.session.userId)
  ? `${prefix}:u:${req.session.userId}`
  : `${prefix}:ip:${ipKeyGenerator(req.ip)}`;

const pluginCatalogLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: pluginCatalogKey('plugin-catalog'),
  handler: pluginCatalogRateLimited('error.rate_limit.plugin_catalog'),
});

const pluginCatalogRefreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: pluginCatalogKey('plugin-catalog-refresh'),
  handler: pluginCatalogRateLimited('error.rate_limit.plugin_catalog_refresh'),
});

// Peer hostname reporter: a compromised agent token must not be able to
// flood the hosts-file rebuild. 3 reports per minute per token is ample
// for legitimate boot/reconnect flows.
const hostnameReportLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: true,
  keyGenerator: (req) => req.tokenAuth ? `hostname:${req.tokenId}` : `hostname:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: req.t ? req.t('error.rate_limit.hostname') : 'Too many hostname reports.' });
  },
});

// Which budget a request inside /api/v1/gateway spends (req.path relative to
// that router). Volume traffic – the home cache (want, blobs, stock report:
// hundreds of small previews per sync since Drive 1.24) and file transfers
// (print/scan/OCR pages, edge packages, speed test, camera events) – has its
// own buckets. It used to share the one per-gateway budget with heartbeat and
// config poll: a cache sync spent it, heartbeats got 429 and the server
// declared the gateway offline (pool failover).
const GW_CACHE_RE = /^\/cache(?:\/want|\/blob\/[^/]+)?$/;
const GW_BULK_RE = /^\/(?:print\/jobs\/[^/]+\/file|print\/scans\/[^/]+\/pages\/[^/]+|print\/ocr\/[^/]+\/(?:pages\/[^/]+|document|text)|edge\/packages\/[^/]+\/[^/]+|speedtest\/(?:down|up)|cameras\/events)$/;
function gatewayBudget(req) {
  const p = req.path || '';
  if (GW_CACHE_RE.test(p)) return 'cache';
  if (GW_BULK_RE.test(p)) return 'bulk';
  return 'api';
}

function gatewayLimiter(budget, max, prefix, message) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max,
    standardHeaders: true,
    legacyHeaders: true,
    // Same reasoning as apiLimiter: a 429 streak must not pin the window.
    skipFailedRequests: true,
    skip: (req) => gatewayBudget(req) !== budget,
    keyGenerator: (req) => `${prefix}:${req.gateway.peer_id}`,
    handler: (req, res) => {
      res.status(429).json({ ok: false, error: message });
    },
  });
}

// Authenticated gateway API (heartbeat, config check, status, discovery).
// Mounted AFTER requireGateway and keyed by peer, so every gateway gets its
// own budget. Gateways used to share the per-IP apiLimiter bucket with the
// admin's browser behind the same NAT: dashboard use spent the gateways'
// (lower, session-less) budget, heartbeats got 429, and the gateway was
// declared offline → 502 on all its routes. Cache and bulk routes skip it.
const gatewayApiLimiter = gatewayLimiter('api', () => config.auth.rateLimitGateway, 'gw',
  'Too many gateway API requests. Try again later.');
// Home cache of a gateway: /cache/want, /cache/blob/<sha256>, POST /cache.
const gatewayCacheLimiter = gatewayLimiter('cache', () => config.auth.rateLimitGatewayCache, 'gw-cache',
  'Too many home cache requests. Try again later.');
// File transfers of a gateway (print/scan/OCR pages, edge packages, speed test, camera events).
const gatewayBulkLimiter = gatewayLimiter('bulk', () => config.auth.rateLimitGatewayBulk, 'gw-bulk',
  'Too many gateway transfer requests. Try again later.');

// In front of the gateway token check (requireGateway): only FAILED requests
// count (skipSuccessfulRequests), so working gateways behind one NAT never
// share a budget — it only slows down guessing gateway tokens per address.
const gatewayAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `gw-auth:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'Too many failed gateway requests. Try again later.' });
  },
});

// Public gateway-pairing redemption: 64-bit codes with 10-min TTL plus
// one-shot semantics already make brute-force impractical, but a tight
// per-IP limit (10 per 5 min) keeps log noise down and discourages
// scanning. Endpoint is unauthenticated by design.
const gatewayPairLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: true,
  keyGenerator: (req) => `pair:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'Too many pairing attempts. Try again later.' });
  },
});

// Android app setup-code redeem (POST /api/v1/client/enroll). Public, so
// keyed by IP; the 64-bit code plus 10-min TTL defeats guessing, this caps
// noise. Same budget as gateway pairing.
const clientEnrollLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: () => config.auth.rateLimitEnroll,
  standardHeaders: true,
  legacyHeaders: true,
  keyGenerator: (req) => `enroll:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'rate_limited' });
  },
});

// GET /agent.sh — the set-up script of the Linux agent (routes/agentScript.js):
// public, a fixed text from memory. Per address; many computers behind one NAT
// are set up in a row, each fetches it once or twice. The route answers itself
// (req.agentScriptLimited): the caller is `… | sh`, which takes a refusal for an empty script.
const agentScriptLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `agent-script:${ipKeyGenerator(req.ip)}`,
  handler: (req, res, next) => { req.agentScriptLimited = true; next(); },
});

// Guest share-link redeem. Generous (the 256-bit token defeats brute force;
// this is anti-noise/anti-DoS) and SEPARATE from the 5/15-min login limiter so
// legitimate guests behind one NAT don't 429 each other. req.ip is the real
// client IP (trust proxy 'loopback' + Caddy X-Forwarded-For).
const shareRedeemLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip),
});

// Admin SSE stream (/api/v1/events): connects and reconnects only; a stream
// stays open for minutes, so this never limits a working dashboard.
const eventStreamLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `events:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'rate_limited' });
  },
});

// Portal API (/api/v1/portal/*). Mounted after portalIdentity: an identified
// device gets its own bucket (a household behind one NAT does not share one),
// everything else is keyed by IP. A portal page load makes about ten reads.
const portalApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => config.auth.rateLimitApi * 10,
  standardHeaders: true,
  legacyHeaders: true,
  skipFailedRequests: true,
  keyGenerator: (req) => (req.portalPeerId != null ? `portal:peer:${req.portalPeerId}` : `portal:ip:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: req.t('error.rate_limit.api') });
  },
});

// Portal pages (/portal, /auto, the picker and its small POST forms).
const portalPageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => config.auth.rateLimitApi * 2,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `portal-page:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).type('text/plain').send(req.t('error.rate_limit.api'));
  },
});

// Files of an SSH device (routes/remoteFiles.js): a folder of small files is three requests each, so this is wide and
// only stops a flood; how much runs at once is limited elsewhere (services/remote/files).
const remoteFilesLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 6000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `remote-files:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => { res.status(429).json({ ok: false, error: 'busy' }); },
});

// The same from an app (routes/api/client/remoteFiles.js): per app token, beside the general budget of the apps.
const remoteFilesAppLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 6000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenAuth && req.tokenId != null ? `remote-files-app:${req.tokenId}` : `remote-files-app-ip:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => { res.status(429).json({ ok: false, error: 'busy' }); },
});

// "Wer bist du?" PIN check. The per-person lockout (services/portalPin, 5
// wrong PINs → 15 min) is the real brute-force guard; this caps the attempts
// per address across all people of a device.
const portalPinLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `portal-pin:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).type('text/plain').send(req.t('error.rate_limit.login'));
  },
});

// POST /api/v1/client/portal-link — one request per connect; per token.
const portalLinkLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenAuth ? `portal-link:${req.tokenId}` : `portal-link:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'rate_limited' });
  },
});

// POST /api/v1/client/services/:id/open — the apps open a route (optionally
// with a one-time auto-login ticket); one request per tap, 30 per minute and
// device.
const serviceOpenLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenAuth ? `service-open:${req.tokenId}` : `service-open:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'rate_limited' });
  },
});

// GET /route-auth/app/:ticket — redeem of the ticket above on the route's own
// domain. A ticket is 256 bits and lives 60 s, so this is anti-noise only;
// more generous than shareRedeemLimiter because one device opens several
// routes in a row.
const routeAppRedeemLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `route-app:${ipKeyGenerator(req.ip)}`,
});

// GET /api/v1/client/home-network — the apps ask on network changes
// (trusted-network detection); 30 per minute and device.
const homeNetworkLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenAuth ? `home-net:${req.tokenId}` : `home-net:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'rate_limited' });
  },
});

// Push stream of the apps (GET /api/v1/client/push, notification center):
// connects and reconnects only. Mounted AFTER token authentication and keyed
// by the authenticated token id (requests without a valid token never get
// here — requireAuth answers them); a session request falls back to the
// address. A stream lives for up to an hour; the apps reconnect with backoff.
const pushStreamLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenAuth && req.tokenId != null ? `push:tok:${req.tokenId}` : `push-ip:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'rate_limited' });
  },
});

// POST /api/v1/client/push/test — 5 per minute and device.
const pushTestLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenAuth ? `push-test:${req.tokenId}` : `push-test:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'rate_limited' });
  },
});

// Test messages and manual sends of the admin / the portal: per account.
const notifySendLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  // req.meUserId: the portal session's person (/api/v1/portal/me/notify/test)
  keyGenerator: (req) => `notify-send:${req.meUserId || (req.session && req.session.userId) || ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'rate_limited' });
  },
});

// Own portal PIN (profile) and the admin reset: per signed-in account.
const portalPinSetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => Math.max(1, config.auth.rateLimitLogin) * 2,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `pin-set:${(req.session && req.session.userId) || ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: req.t('error.rate_limit.login') });
  },
});

// Plugins (docs/plugins.md): the management API plus every request forwarded
// to a plugin (/api/v1/plugins/…, /api/v1/portal/plugins/…), per signed-in
// account (portal: per device), like the admin API budget.
const pluginApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => config.auth.rateLimitApi * 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipFailedRequests: true,
  keyGenerator: (req) => {
    if (req.session && req.session.userId) return `plugins:u:${req.session.userId}`;
    if (req.portalPeerId != null) return `plugins:peer:${req.portalPeerId}`;
    return `plugins:ip:${ipKeyGenerator(req.ip)}`;
  },
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: req.t ? req.t('error.rate_limit.api') : 'rate_limited' });
  },
});

// Plugin pages and their sandboxed frames (/plugins/<id>…, /portal/plugins/<id>/frame).
const pluginPageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => config.auth.rateLimitApi * 4,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `plugin-page:${(req.session && req.session.userId) || ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).type('text/plain').send(req.t ? req.t('error.rate_limit.api') : 'rate_limited');
  },
});

// The pages of the administration (/dashboard, /peers, /settings/…): a budget of their own per account, so that the polling of
// open tabs never takes the pages away. Without a session there is only the way to the login, which is not counted.
const adminPageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => config.auth.rateLimitApi * 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => !(req.session && req.session.userId),
  keyGenerator: (req) => `admin-page:${req.session.userId}`,
  handler: (req, res) => {
    res.status(429).type('text/plain').send(req.t ? req.t('error.rate_limit.api') : 'rate_limited');
  },
});

// Every request of a signed-in session reads the user, the sidebar counts and
// badges from the database (middleware/locals.js injectLocals). One budget
// per user over all of them, far above what pages, dashboards and plugin
// frames need together (the routes behind keep their own, smaller limits);
// requests without a session are not counted here (nothing is read for them).
const sessionLocalsLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => config.auth.rateLimitApi * 30,
  standardHeaders: false,
  legacyHeaders: false,
  skip: (req) => !(req.session && req.session.userId),
  keyGenerator: (req) => `session-locals:${req.session.userId}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: req.t ? req.t('error.rate_limit.api') : 'rate_limited' });
  },
});

module.exports = { agentScriptLimiter, adminPageLimiter, sessionLocalsLimiter, pluginApiLimiter, pluginPageLimiter, pluginCatalogLimiter, pluginCatalogRefreshLimiter, loginLimiter, twoFactorSetupLimiter, passkeyLoginLimiter, passkeyManageLimiter, confirmLimiter, gatewaySshLimiter, apiLimiter, assistantLimiter, assistantBrakeLimiter, routeAuthLoginLimiter, routeAuthCodeLimiter, uploadLimiter, hostnameReportLimiter, gatewayApiLimiter, gatewayCacheLimiter, gatewayBulkLimiter, gatewayBudget, gatewayAuthLimiter, gatewayPairLimiter, clientEnrollLimiter, shareRedeemLimiter,
  eventStreamLimiter, portalApiLimiter, portalPageLimiter, remoteFilesLimiter, remoteFilesAppLimiter, portalPinLimiter, portalLinkLimiter, portalPinSetLimiter, homeNetworkLimiter, serviceOpenLimiter, routeAppRedeemLimiter,
  pushStreamLimiter, pushTestLimiter, notifySendLimiter, integrationAuthLimiter, integrationLimiter };

// POST /api/v1/client/actions/:plugin/:id — plugin quick actions of the apps
// (shortcuts, Quick Settings tiles, widget): 30 runs per minute and device.
const clientActionLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenAuth ? `client-action:${req.tokenId}` : `client-action:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'rate_limited' });
  },
});
module.exports.clientActionLimiter = clientActionLimiter;

// POST /api/v1/client/service-key — a key for the VPN service of a PC: 5 a day and device.
const serviceKeyLimiter = rateLimit({
  windowMs: 24 * 3600 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  skipFailedRequests: true,
  keyGenerator: (req) => (req.tokenAuth ? `service-key:${req.tokenId}` : `service-key:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'rate_limited' });
  },
});
module.exports.serviceKeyLimiter = serviceKeyLimiter;

// POST /api/v1/client/killswitch/freed — an app says it once after connecting, and keeps it when it is refused here.
const killswitchFreedLimiter = rateLimit({
  windowMs: 3600 * 1000,
  max: 6,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenAuth ? `killswitch-freed:${req.tokenId}` : `killswitch-freed:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'rate_limited' });
  },
});
module.exports.killswitchFreedLimiter = killswitchFreedLimiter;

// POST/DELETE /api/v1/client/location — location sharing on tap: 10 per
// minute and device (a person tapping, not a tracker).
const clientLocationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenAuth ? `client-location:${req.tokenId}` : `client-location:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'rate_limited' });
  },
});
module.exports.clientLocationLimiter = clientLocationLimiter;

// GET/POST /api/v1/client/speedtest* — speed test of the apps' diagnosis
// screen (docs/feature-client-diagnosis.md). One run is three or four
// requests moving up to 25 MiB each, so the budget is per token and small:
// GC_SPEEDTEST_RATE_LIMIT (30) requests per 10 minutes. Failed requests
// count too (a 413 upload still moved bytes).
const speedtestLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: () => Math.max(1, config.speedtest.rateLimit),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenAuth && req.tokenId != null ? `speedtest:${req.tokenId}` : `speedtest-ip:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: 'rate_limited' });
  },
});
module.exports.speedtestLimiter = speedtestLimiter;

// /api/v1/client/plugins* — the apps' plugin API (docs/plugins.md "App"):
// 240 requests per minute and device token (an app syncing a shopping list
// or answering a locate request, not a scraper). Mounted before the general
// apiLimiter, which would cap an app at GC_RATE_LIMIT_API per 15 minutes.
// Failed requests count too.
const clientPluginApiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 240,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenAuth && req.tokenId != null ? `client-plugins:${req.tokenId}` : `client-plugins-ip:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, code: 'rate_limited', error: req.t ? req.t('error.rate_limit.api') : 'rate_limited' });
  },
});
module.exports.clientPluginApiLimiter = clientPluginApiLimiter;

// GET|HEAD /api/v1/client/plugins/<id>/media/<mediaId>/preview (media.previews,
// docs/plugins.md "Previews"): a folder of photos opened in an app loads a
// few hundred small pictures at once — own, larger budget per token, so the
// previews never eat the plugin API's 240 per minute.
const clientPluginPreviewLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 1200,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenAuth && req.tokenId != null ? `client-plugin-previews:${req.tokenId}` : `client-plugin-previews-ip:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, code: 'rate_limited', error: req.t ? req.t('error.rate_limit.api') : 'rate_limited' });
  },
});
module.exports.clientPluginPreviewLimiter = clientPluginPreviewLimiter;

// /plugins/_shared/leaflet/* — the vendored Leaflet for map frames of ui.maps
// plugins (docs/plugins.md "Maps"). Public static files (a sandboxed frame
// sends no cookies), so per address and generous: one map frame loads up to
// five files. Own bucket, so map assets never eat the plugin page budget.
const pluginAssetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => config.auth.rateLimitApi * 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `plugin-asset:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).type('text/plain').send('rate_limited');
  },
});
module.exports.pluginAssetLimiter = pluginAssetLimiter;

// /plugins/_shared/tiles/* — the map tile relay for the frames of ui.maps
// plugins (docs/plugins.md "Maps"). No session either; one map view loads
// 20–60 tiles and panning loads more, so 600 per minute and address, in a
// bucket of its own (the tiles never eat the Leaflet or plugin page budget).
const pluginTileLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `plugin-tile:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).type('text/plain').send('rate_limited');
  },
});
module.exports.pluginTileLimiter = pluginTileLimiter;

// Kiosk devices (docs/feature-kiosk-devices.md).
// The kiosk cookie check in front of /portal and /api/v1/portal: counts only
// requests that carry the cookie, per address, well above what a wall tablet
// polling its plugin view needs (the routes behind keep their own limits).
const kioskSessionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => config.auth.rateLimitApi * 20,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => !(req.cookies && req.cookies.gc_kiosk),
  keyGenerator: (req) => `kiosk-session:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    if (req.originalUrl && req.originalUrl.startsWith('/api/')) return res.status(429).json({ ok: false, error: req.t ? req.t('error.rate_limit.api') : 'rate_limited' });
    return res.status(429).type('text/plain').send(req.t ? req.t('error.rate_limit.api') : 'rate_limited');
  },
});

// POST /portal/kiosk (pairing code): 10 attempts per 15 minutes and address,
// successful ones included. services/kiosk.js adds a global lock after 50
// wrong codes.
const kioskPairLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `kiosk-pair:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).type('text/plain').send(req.t ? req.t('portal.kiosk.err_rate') : 'rate_limited');
  },
});

// POST /api/v1/users/:id/kiosk/pair (administrator): per admin session,
// 6x the login cap (30 with the default GC_RATE_LIMIT_LOGIN=5).
const kioskCodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => Math.max(1, config.auth.rateLimitLogin) * 6,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `kiosk-code:${(req.session && req.session.userId) || ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, code: 'rate_limited', error: req.t ? req.t('error.rate_limit.api') : 'rate_limited' });
  },
});
module.exports.kioskSessionLimiter = kioskSessionLimiter;
module.exports.kioskPairLimiter = kioskPairLimiter;
module.exports.kioskCodeLimiter = kioskCodeLimiter;

// Profile picture / favourite colour (docs/feature-avatars.md).
// PUT/DELETE /api/v1/client/me/avatar, PUT /api/v1/client/me/color: 30
// changes per hour and device token.
const clientAvatarLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenAuth ? `client-avatar:${req.tokenId}` : `client-avatar:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, code: 'RATE_LIMITED', error: req.t ? req.t('avatar.err.rate_limited') : 'rate_limited' });
  },
});

// The same changes from a browser (administrator, own profile, portal): 60
// per 15 minutes and signed-in account (portal session: its person).
const avatarWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const s = req.session || {};
    if (s.userId) return `avatar:u:${s.userId}`;
    if (s.portalUserId) return `avatar:u:${s.portalUserId}`;
    return `avatar:ip:${ipKeyGenerator(req.ip)}`;
  },
  handler: (req, res) => {
    res.status(429).json({ ok: false, code: 'RATE_LIMITED', error: req.t ? req.t('avatar.err.rate_limited') : 'rate_limited' });
  },
});

// GET /avatars/<id>.<ext> — public capability URLs (cached forever by the
// browsers and apps): per address, generous (a wall tablet shows a family).
const avatarFileLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `avatar-file:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => { res.status(429).end(); },
});

// GET /notify-media/<id>.<ext> — pictures of plugin pushes (capability URLs,
// docs/plugins.md "Notifications"): per address; a doorbell picture is
// fetched once per device and push.
const notifyMediaLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `notify-media:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => { res.status(429).end(); },
});
module.exports.notifyMediaLimiter = notifyMediaLimiter;
// Changes of the own profile (docs/feature-user-profile.md): fields, numbers, addresses, consents — from a browser
// (web or portal session) 120 per 15 minutes and person, from an app 120 per hour and token. The e-mail code has
// its own limits (services/profile.js).
const profileWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    if (req.tokenAuth) return `profile:t:${req.tokenId}`;
    const s = req.session || {};
    if (s.userId) return `profile:u:${s.userId}`;
    if (s.portalUserId) return `profile:u:${s.portalUserId}`;
    return `profile:ip:${ipKeyGenerator(req.ip)}`;
  },
  handler: (req, res) => {
    res.status(429).json({ ok: false, code: 'RATE_LIMITED', error: req.t ? req.t('myprofile.err.rate_limited') : 'rate_limited' });
  },
});
const clientProfileLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenAuth ? `client-profile:${req.tokenId}` : `client-profile:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, code: 'RATE_LIMITED', error: req.t ? req.t('myprofile.err.rate_limited') : 'rate_limited' });
  },
});
module.exports.profileWriteLimiter = profileWriteLimiter;
module.exports.clientProfileLimiter = clientProfileLimiter;
module.exports.clientAvatarLimiter = clientAvatarLimiter;
module.exports.avatarWriteLimiter = avatarWriteLimiter;
module.exports.avatarFileLimiter = avatarFileLimiter;

// /plugin-media/<token> — media files of plugins for their frames (signed
// capability URLs, docs/plugins.md "Media"): no session, per address. A chat
// view loads a few dozen pictures at once and seeks in voice messages (Range).
const pluginMediaLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `plugin-media:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).type('text/plain').send('rate_limited');
  },
});
module.exports.pluginMediaLimiter = pluginMediaLimiter;

// /camera-media/<token>/… (Kameras, phase 3c step 4): a live picture fetches its HLS list and a
// segment about once a second per viewer, snapshots every 10 s
const cameraMediaLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `camera-media:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).type('text/plain').send('rate_limited');
  },
});
module.exports.cameraMediaLimiter = cameraMediaLimiter;

// /s/<token>… — public download links of plugins (docs/plugins.md "Public
// links", routes/publicLinks.js): no login, per address. The page and its
// files (a page with 20 files, a resumed download) share one budget; failed
// requests count, so guessing tokens is slow on top of their 144 bits.
const publicLinkLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `public-link:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(429).type('text/plain').send('rate_limited');
  },
});
// POST /s/<token>/unlock — PIN entries per address (each link also locks
// itself after 5 wrong PINs).
const publicLinkUnlockLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `public-link-unlock:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(429).type('text/plain').send('rate_limited');
  },
});
// /s/<token>/m/<id> — the pictures and videos of a folder link's gallery
// (since 1.205.0): one page loads many of them at once.
const publicLinkMediaLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 1500,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `public-link-media:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(429).type('text/plain').send('rate_limited');
  },
});
// PUT /s/<token>/u — files into an upload link (since 1.205.0), per address
// (each link also has its own limits for count and size).
const publicLinkUploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `public-link-upload:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(429).json({ ok: false, code: 'rate_limited' });
  },
});
module.exports.publicLinkLimiter = publicLinkLimiter;
module.exports.publicLinkUnlockLimiter = publicLinkUnlockLimiter;
module.exports.publicLinkMediaLimiter = publicLinkMediaLimiter;
module.exports.publicLinkUploadLimiter = publicLinkUploadLimiter;

// Sign-in in the apps (routes/api/client/signin.js, docs/groups.md
// "Anmeldung in den Apps") — public, keyed by address. The answer is the one
// the apps understand: 429 { ok: false, error: 'rate_limited', retryAfter }.
function appRateLimited(req, res) {
  const reset = req.rateLimit && req.rateLimit.resetTime ? new Date(req.rateLimit.resetTime).getTime() : 0;
  const retryAfter = Math.max(1, Math.ceil((reset - Date.now()) / 1000) || 60);
  res.set('Retry-After', String(retryAfter));
  res.status(429).json({ ok: false, error: 'rate_limited', retryAfter });
}

// GET /api/v1/client/signin — what the setup screen offers. Anti-noise.
const appSigninInfoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => Math.max(1, config.auth.rateLimitApi),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `app-signin-info:${ipKeyGenerator(req.ip)}`,
  handler: appRateLimited,
});

// POST /api/v1/client/signin/password — a password guess like the login
// form: the login budget (GC_RATE_LIMIT_LOGIN per 15 minutes) twice, because
// an account with 2FA needs a second request with the code. Failed attempts
// count; the lockout per account (services/lockout.js) applies on top.
const appSigninLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => Math.max(1, config.auth.rateLimitLogin) * 2,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `app-signin:${ipKeyGenerator(req.ip)}`,
  handler: appRateLimited,
});

// POST /api/v1/client/signin/handoff — the 256-bit handoff cannot be
// guessed and dies with the first attempt; this caps noise.
const appHandoffLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => Math.max(1, config.auth.rateLimitLogin) * 4,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `app-handoff:${ipKeyGenerator(req.ip)}`,
  handler: appRateLimited,
});
module.exports.appSigninInfoLimiter = appSigninInfoLimiter;
module.exports.appSigninLimiter = appSigninLimiter;
module.exports.appHandoffLimiter = appHandoffLimiter;

// Pairing of GateControl TV (routes/api/client/pair.js, services/clientPairing.js).
// start: a TV starts one pairing per try, a few per quarter hour per address.
const clientPairStartLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => Math.max(1, config.auth.rateLimitEnroll),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `pair-start:${ipKeyGenerator(req.ip)}`,
  handler: appRateLimited,
});
// poll: one request every 5 s for up to 10 minutes (120), with room for two TVs behind one address.
const clientPairPollLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `pair-poll:${ipKeyGenerator(req.ip)}`,
  handler: appRateLimited,
});
// approve from a phone app: per device token (the account's lockout after wrong codes applies on top).
const clientPairApproveLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => Math.max(1, config.auth.rateLimitLogin) * 4,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenAuth ? `pair-approve:t${req.tokenId}` : `pair-approve:${ipKeyGenerator(req.ip)}`),
  handler: appRateLimited,
});
module.exports.clientPairStartLimiter = clientPairStartLimiter;
module.exports.clientPairPollLimiter = clientPairPollLimiter;
module.exports.clientPairApproveLimiter = clientPairApproveLimiter;

// A Linux computer that shows a code (routes/api/client/linuxPair.js): as for the TV, and it asks every 3 s for 10 minutes.
const linuxPairStartLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => Math.max(1, config.auth.rateLimitEnroll),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `linux-pair-start:${ipKeyGenerator(req.ip)}`,
  handler: appRateLimited,
});
const linuxPairPollLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 500,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `linux-pair-poll:${ipKeyGenerator(req.ip)}`,
  handler: appRateLimited,
});
module.exports.linuxPairStartLimiter = linuxPairStartLimiter;
module.exports.linuxPairPollLimiter = linuxPairPollLimiter;

// Personal sign-in on household devices (services/householdSignin.js), per device token of the TV:
// start (the dialog opens, the QR code renews every 5 minutes), poll (every 3 s while the dialog is open),
// PIN (portal_pin_failures locks a person on the TV after 5 wrong PINs on top).
const tokenKey = (prefix) => (req) => (req.tokenAuth ? `${prefix}:t${req.tokenId}` : `${prefix}:${ipKeyGenerator(req.ip)}`);
const householdSigninStartLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false,
  keyGenerator: tokenKey('hh-start'), handler: appRateLimited,
});
const householdSigninPollLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 400, standardHeaders: true, legacyHeaders: false,
  keyGenerator: tokenKey('hh-poll'), handler: appRateLimited,
});
const householdSigninPinLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false,
  keyGenerator: tokenKey('hh-pin'), handler: appRateLimited,
});
module.exports.householdSigninStartLimiter = householdSigninStartLimiter;
module.exports.householdSigninPollLimiter = householdSigninPollLimiter;
module.exports.householdSigninPinLimiter = householdSigninPinLimiter;

// /plugin-public/<id>/* — public endpoints of plugins (docs/plugins.md "Public endpoints", since 1.211.0): no
// session, a token of the plugin per request. Per address: an office server calls from one address for every person
// editing (WOPI: file info, content, locks, saves), so 1200 per minute; requests without a valid token (401) or to
// an unknown plugin (404) count again in a small bucket of their own — 60 per 10 minutes, then the address waits.
const pluginPublicLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 1200,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `plugin-public:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.status(429).type('text/plain').send('rate_limited');
  },
});
const pluginPublicFailLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 60,
  standardHeaders: false,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => res.statusCode !== 401 && res.statusCode !== 404,
  keyGenerator: (req) => `plugin-public-fail:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.status(429).type('text/plain').send('rate_limited');
  },
});
module.exports.pluginPublicLimiter = pluginPublicLimiter;
module.exports.pluginPublicFailLimiter = pluginPublicFailLimiter;

// Access for Claude Code (routes/api/mcp.js): confirmations and settings, per person. Wrong confirmations lock on their
// own (services/reauth.js); this only keeps the noise down.
const mcpDecisionLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `mcp-decision:${ownSession(req)}`,
  handler: (req, res) => {
    res.status(429).json({ ok: false, error: req.t('error.rate_limit.api') });
  },
});
module.exports.mcpDecisionLimiter = mcpDecisionLimiter;

// POST /mcp (routes/mcp.js): per computer in the VPN, before the key is looked at. What an access may look up has its own
// brake per hour (services/mcp/reads.js).
const mcpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `mcp:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => {
    res.status(429).json({ jsonrpc: '2.0', error: { code: -32600, message: 'Too many requests' } });
  },
});
module.exports.mcpLimiter = mcpLimiter;

// The address of its own for Claude in the cloud (routes/mcpCloud.js). Everybody there comes from the same few addresses, so
// it is counted by what a call brings along: an access with its key, somebody's address, and everything else together. Whoever
// has neither cannot use up what belongs to the others. What an access may look up has its own brake per hour.
const cloudLimiter = (name, max, forNobody) => rateLimit({
  windowMs: 60 * 1000,
  max: (req) => (req.cloudCounts ? max : forNobody),
  standardHeaders: false,
  legacyHeaders: false,
  keyGenerator: (req) => `${name}:${req.cloudCounts || 'nobody'}`,
  handler: (req, res) => { res.status(429).set('Retry-After', '60').end(); },
});
module.exports.mcpCloudLimiter = cloudLimiter('mcp-cloud', 600, 600);
module.exports.mcpCloudTokenLimiter = cloudLimiter('mcp-cloud-token', 60, 240);
// GET /oauth/authorize: the browser of a person on the way in
module.exports.mcpAuthorizeLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 30,
  standardHeaders: false,
  legacyHeaders: false,
  keyGenerator: (req) => `mcp-authorize:${ipKeyGenerator(req.ip)}`,
  handler: (req, res) => { res.status(429).set('Retry-After', '600').type('text/plain').send('Too many requests'); },
});

// POST /api/v1/client/mcp/token: one key lasts 15 minutes, an agent asks when it needs one. Per device token.
const mcpTokenLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.tokenId ? `mcp-token:${req.tokenId}` : `mcp-token:${ipKeyGenerator(req.ip)}`),
  handler: (req, res) => {
    res.status(429).json({ ok: false, code: 'rate_limited' });
  },
});
module.exports.mcpTokenLimiter = mcpTokenLimiter;

// Over the port of this server (utils/doors.js) a request says itself which address it has: whoever guesses there has as many budgets of the
// limiters above as they like. So wrong passwords, codes and PINs on that way count together as well, however many addresses are named.
// Behind a tunnel that ends at the port it is the sum of all people. Nothing else counts or is held up, and neither does what the limiter of
// an address has refused already: one address adds no more than its own budget, it cannot shut the others out.
const GUESSED = /^\/(?:login(?:\/2fa)?|auth\/app\/2fa|invite\/[^/]+|route-auth\/(?:login|verify-code)|portal\/(?:who|kiosk)|s\/[^/]+\/unlock|api\/v1\/(?:gateway\/pair|client\/(?:enroll|signin\/(?:password|handoff)|household\/signin\/pin)))\/?$/i;
const portFailuresLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: () => Math.max(1, config.auth.rateLimitLogin) * 60,
  standardHeaders: false,
  legacyHeaders: false,
  skip: (req) => !require('../utils/doors').atPort(req) || req.method !== 'POST' || !GUESSED.test(req.path),
  keyGenerator: () => 'port',
  skipSuccessfulRequests: true,
  // the forms answer a wrong password with the way back to them
  requestWasSuccessful: (req, res) => res.statusCode === 429 || (res.statusCode < 400 && !(res.statusCode >= 300 && /^(?:\/route-auth)?\/login(?:\/2fa)?(?:\?|$)/.test(String(res.getHeader('location') || '')))),
  handler: (req, res) => { res.status(429).json({ ok: false, error: 'Too many failed attempts. Please wait a few minutes.' }); },
});
module.exports.portFailuresLimiter = portFailuresLimiter;
