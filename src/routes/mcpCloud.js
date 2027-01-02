'use strict';

// The address of its own for Claude in the cloud (docs/feature-mcp-cloud.md „Anmeldung“): MCP, two documents that say how to
// sign in, the keys. Whatever else is asked for under this name is not there, GateControl itself least of all. While it is
// switched off this router does nothing, as if it did not exist. Nothing here has a session or a cookie.

const express = require('express');
const { mcpCloudLimiter, mcpCloudTokenLimiter } = require('../middleware/rateLimit');
const signIn = require('../services/mcp/cloudSignIn');
const protocol = require('../services/mcp/protocol');
const store = require('../services/mcp/store');
const { isClaude } = require('../services/mcp/cloudRange');
const { CLOUD } = require('../utils/doors');
const logger = require('../utils/logger');
const config = require('../../config/default');

const router = express.Router({ caseSensitive: true, strict: true });
/** Without what the rest of the app says about itself in every answer. */
const bare = (res) => { for (const h of res.getHeaderNames()) res.removeHeader(h); return res; };
const nothing = (res) => bare(res).status(404).end();
const manages = () => String(config.app.baseUrl).replace(/\/+$/, '');

// issuer and resource are the same address: what is issued there is good for nothing else
const DOCUMENTS = {
  resource: (r) => ({ resource: r, authorization_servers: [r], bearer_methods_supported: ['header'], resource_name: 'GateControl' }),
  server: (r, base) => ({
    issuer: r, authorization_endpoint: `${manages()}/oauth/authorize`, token_endpoint: `${base}/oauth/token`, revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ['code'], response_modes_supported: ['query'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
  }),
};
const document = (kind) => (req, res) => {
  const r = signIn.known(req.params.path);
  return r ? res.json(DOCUMENTS[kind](r, signIn.door().base)) : nothing(res);
};
router.use((req, res, next) => { res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }); next(); });
/** Who it is counted for: the access its key belongs to, else the address if it is somebody's (rateLimit.js). */
router.use((req, res, next) => {
  const path = (/^\/(?:\.well-known\/oauth-[a-z-]+\/)?mcp\/([a-z2-7]{26})$/.exec(req.path) || [])[1];
  const m = /^Bearer (\S{1,200})$/i.exec(String(req.headers.authorization || ''));
  const known = path && signIn.known(path);
  req.cloudAccess = known && m ? signIn.accessOf(m[1], path) : null;
  req.cloudCounts = req.cloudAccess ? `access:${req.cloudAccess.id}` : known ? `address:${path}` : null;
  next();
});
const token = [express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 20 }), (req, res, next) => { req.body = { ...(req.body || {}) }; req.cloudCounts = signIn.whose(req.body); next(); }, mcpCloudTokenLimiter];
router.post('/oauth/token', token, (req, res) => {
  const r = signIn.token(req.body);
  return r.body ? res.status(r.status).json(r.body) : nothing(res);
});
router.post('/oauth/revoke', token, (req, res) => { signIn.revoke(req.body.token); return res.status(200).end(); });
router.use(mcpCloudLimiter);
router.get('/.well-known/oauth-protected-resource/mcp/:path', document('resource'));
router.get('/.well-known/oauth-authorization-server/mcp/:path', document('server'));

const json = express.json({ limit: '256kb' });
router.post('/mcp/:path', (req, res, next) => {
  const r = signIn.known(req.params.path);
  if (!r) return nothing(res);
  // the body is read only after this: nobody without a key makes this server read one
  if (req.cloudAccess) return next();
  return res.status(401).set('WWW-Authenticate', `Bearer resource_metadata="${signIn.door().base}/.well-known/oauth-protected-resource/mcp/${req.params.path}"${req.headers.authorization ? ', error="invalid_token"' : ''}`)
    .json({ jsonrpc: '2.0', error: { code: -32600, message: 'Unauthorized' } });
}, json, async (req, res) => {
  const access = req.cloudAccess;
  try {
    store.used(access.id);
    const lang = require('../services/notify/text').userLang(access.owner_user_id);
    // whoever closes the connection only stops waiting; what was laid out goes its way
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const r = await protocol.handle(req.body, req.headers, { accessId: access.id, ip: null, lang, signal: gone.signal });
    if (gone.signal.aborted) return undefined;
    return r.body ? res.status(r.status).json(r.body) : res.status(r.status).end();
  } catch (e) {
    logger.error({ err: e.message, stack: e.stack }, 'mcp cloud: request failed');
    return res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' } });
  }
});
router.all('/mcp/:path', (req, res) => (signIn.known(req.params.path) ? res.status(405).set('Allow', 'POST').end() : nothing(res)));
router.use((req, res) => nothing(res));
router.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  const theirs = err && err.status >= 400 && err.status < 500;
  if (!theirs) logger.error({ err: err && err.message }, 'mcp cloud: failed');
  return res.status(theirs ? err.status : 500).end();
});

const PART = new Set('abcdefghijklmnopqrstuvwxyz0123456789-');
/**
 * Is the name in there, in whatever spelling: with a port, a dot, something in front or behind? Only a name below it or one that
 * merely begins or ends like it is another. Steps through what was sent once; nothing of it can make that slow.
 */
function named(sent, name) {
  const s = String(sent || '').toLowerCase();
  for (let i = s.indexOf(name); i >= 0; i = s.indexOf(name, i + 1)) {
    const before = s[i - 1];
    if (before !== '.' && !PART.has(before) && !PART.has(s[i + name.length])) return true;
  }
  return false;
}
/**
 * What the web server says came in under the name of its own (doors.js CLOUD) is for this router and nothing else, also while it
 * is off or stopped; and only from one of the addresses of Claude: one barrier more, the keys are what protects. Nothing of
 * GateControl is ever found under that name, however it is spelled.
 */
module.exports = (req, res, next) => {
  const name = signIn.domain();
  if (req.headers[CLOUD.toLowerCase()] === undefined) return name && [req.headers.host, req.headers['x-forwarded-host']].some((h) => named(h, name)) ? nothing(res) : next();
  bare(res);
  return name && isClaude(req) ? router(req, res, next) : nothing(res);
};
