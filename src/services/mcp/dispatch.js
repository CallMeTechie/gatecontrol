'use strict';

// Calls an endpoint of the administration for Claude Code (docs/feature-mcp.md „Was Claude später ist“): the real
// handler with its real guards, licence and rights, without a browser session and without the network. The one place
// that may say „this is Claude“ (utils/principal.js actAsClaude).
//
// It knows no path from the model: `route` is that of a catalogue entry, every value of `params` is encoded into one
// segment. Whether the function may be called was decided before (stage.js); this only carries it out.

const http = require('node:http');
const { Duplex } = require('node:stream');
const express = require('express');
const { actAsClaude } = require('../../utils/principal');
const { McpError } = require('./errors');

const MAX_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 30000;

/** 'GET /peers/:id' + { id: 3 } → '/api/v1/peers/3'. Throws McpError 'params' for a value that is no plain segment. */
function urlOf(route, params = {}, query = {}) {
  const path = route.split(' ')[1].replace(/:(\w+)/g, (_, name) => {
    const v = params[name];
    // „.“ and „..“ stay what they are when encoded
    if (!['string', 'number'].includes(typeof v) || !/^[^/\\\p{Cc}]{1,200}$/u.test(String(v)) || !String(v).isWellFormed() || /^\.{1,2}$/.test(String(v))) throw new McpError('params', { field: name });
    return encodeURIComponent(String(v));
  });
  const q = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])).toString();
  return `/api/v1${path}${q ? `?${q}` : ''}`;
}

/** The end of a connection nobody is at: express wants an address and somewhere to write. */
class Nowhere extends Duplex {
  constructor(ip) { super(); this.remoteAddress = ip || undefined; this.gcSender = ip || null; }
  _read() { /* nothing comes */ }
  _write(chunk, enc, cb) { cb(); }
  setTimeout() { return this; }
  setNoDelay() { return this; }
  setKeepAlive() { return this; }
}

let app = null;
function handler() {
  if (app) return app;
  app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.use(require('../../middleware/i18n').i18nMiddleware);
  app.use('/api/v1', require('../../routes/api'));
  return app;
}

/**
 * who: { accessId, userId, requestId?, ip?, lang? } → { status, type, body } — body is the parsed JSON, null for
 * anything else (files, streams and pages have their own way or none). finished(): the endpoint is through with it, also
 * when nobody waited any more. patience: how long to wait, longer than what the endpoint itself waits for
 */
function call(route, { params, query, body } = {}, who, finished = () => {}, patience = TIMEOUT_MS) {
  const method = route.split(' ')[0];
  const url = urlOf(route, params, query);
  return new Promise((resolve, reject) => {
    const socket = new Nowhere(who.ip);
    const req = new http.IncomingMessage(socket);
    Object.assign(req, { method, url, httpVersion: '1.1', httpVersionMajor: 1, httpVersionMinor: 1 });
    req.headers = { host: 'localhost', 'accept-language': who.lang === 'en' ? 'en' : 'de' };
    req.body = body === undefined ? {} : body;
    req.push(null);
    actAsClaude(req, who);

    const res = new http.ServerResponse(req);
    const parts = [];
    let size = 0;
    let over = false;
    let timer = null;
    const end = (fn, v) => { if (over) return; over = true; clearTimeout(timer); fn(v); socket.destroy(); };
    const keep = (chunk, enc) => {
      if (over || chunk === undefined || chunk === null || typeof chunk === 'function') return;
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === 'string' ? enc : 'utf8');
      size += b.length;
      if (size > MAX_BYTES) return end(reject, new McpError('too_large'));
      parts.push(b);
    };
    res.write = (chunk, enc, cb) => { keep(chunk, enc); const f = typeof enc === 'function' ? enc : cb; if (f) setImmediate(f); return !over; };
    res.end = (chunk, enc) => {
      keep(chunk, enc);
      res.finished = true;
      finished();
      const type = String(res.getHeader('content-type') || '').split(';')[0];
      let json = null;
      if (type === 'application/json') { try { json = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { json = null; } }
      end(resolve, { status: res.statusCode, type, body: json });
      res.emit('finish');
      return res;
    };
    // a stream that never ends (server-sent events) or a handler that forgot to answer
    timer = setTimeout(() => { req.emit('close'); end(reject, new McpError('timeout')); }, patience);
    timer.unref();
    handler()(req, res, (err) => { finished(); end(resolve, { status: err ? err.status || 500 : 404, type: '', body: null }); });
  });
}

module.exports = { call, urlOf, MAX_BYTES, TIMEOUT_MS };
