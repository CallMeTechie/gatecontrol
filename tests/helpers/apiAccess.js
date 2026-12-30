'use strict';

// Who gets into which endpoint of /api/v1, asked of the real routers without letting one of them work
// (docs/feature-mcp.md, „Wer ruft an“). Load this file BEFORE anything of src/ — it puts a membrane around
// src/services, the database connection and the system modules (fs, child_process, net, …) as src/ sees them.
//
// While a request is on trial („armed“), the first call through the membrane throws: the handler got past its
// guards and wanted to start working. That outcome is called `in`, like every other answer that is no refusal (a missing
// field, 404 …). A refusal (401, 403) is recorded as „<status> <code or error>“. So not one handler changes, reads or
// starts anything, and also a guard that sits inside a handler is measured.
//
// A guard that comes only after the first service call is invisible here (`in`) — those few have own tests.

require('./test-env');
const Module = require('node:module');
const path = require('node:path');
const http = require('node:http');

const SRC = path.join(__dirname, '..', '..', 'src') + path.sep;
// asked by the guards themselves, or middleware that lives in services/
const REAL = ['services/license.js', 'services/routeHold.js', 'services/household.js', 'services/householdSignin.js'].map((f) => path.join(SRC, f));
const SYSTEM = new Set(['fs', 'fs/promises', 'child_process', 'net', 'tls', 'dgram', 'dns', 'dns/promises', 'http', 'https', 'worker_threads']);
const LOADS_AT_START = /[\\/](?:utils[\\/]logger|utils[\\/]serverLogFile|i18n[\\/][^\\/]+|middleware[\\/]i18n)\.js$/;

const MAX_REQUESTS = 200_000; // per minute

const trial = { armed: false, hit: false };
class Reached extends Error { constructor() { super('reached'); this.name = 'Reached'; } }
function touch() { trial.hit = true; throw new Reached(); }

const wrapped = new WeakMap();
const isPlain = (v) => v !== null && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v));
function wrap(v) {
  if (typeof v !== 'function' && !isPlain(v)) return v;
  if (wrapped.has(v)) return wrapped.get(v);
  // a frozen object has to hand out exactly its own values: stand in a copy for it
  const target = typeof v === 'object' && Object.isFrozen(v) ? { ...v } : v;
  const p = new Proxy(target, {
    get(t, key, self) {
      const d = Reflect.getOwnPropertyDescriptor(t, key);
      if (d && !d.configurable && !d.writable && 'value' in d) return d.value;
      const x = Reflect.get(t, key, self === p ? t : self);
      return key === 'prototype' || key === 'constructor' ? x : wrap(x);
    },
    apply(t, self, args) { return trial.armed ? touch() : Reflect.apply(t, self, args); },
    construct(t, args, nt) { return trial.armed ? touch() : Reflect.construct(t, args, nt === p ? t : nt); },
  });
  wrapped.set(v, p);
  wrapped.set(p, p);
  return p;
}

const load = Module._load;
Module._load = function membrane(request, parent, isMain) {
  const out = load.call(this, request, parent, isMain);
  const from = parent && parent.filename ? parent.filename : '';
  if (!from.startsWith(SRC)) return out;
  const name = request.replace(/^node:/, '');
  if (SYSTEM.has(name)) return LOADS_AT_START.test(from) ? out : wrap(out);
  if (name === 'express-rate-limit') {
    const pass = () => (req, res, next) => next();
    return Object.assign(pass, out, { rateLimit: pass, default: pass });
  }
  if (!request.startsWith('.')) return out;
  const file = Module._resolveFilename(request, parent, isMain);
  const guarded = file.startsWith(path.join(SRC, 'services') + path.sep) || file === path.join(SRC, 'db', 'connection.js');
  return guarded && !REAL.includes(file) ? wrap(out) : out;
};

// ─── The endpoints: every router remembers what it was mounted under ───

const Router = require('router');
const use = Router.prototype.use;
Router.prototype.use = function remember(first, ...rest) {
  const before = this.stack.length;
  const out = use.call(this, first, ...rest);
  const plain = typeof first === 'function' || (Array.isArray(first) && typeof first[0] === 'function');
  for (const l of this.stack.slice(before)) l.gcMount = plain ? '' : first;
  return out;
};

/** → ['GET /peers/:id', …] below `router`, each once, sorted. */
function endpointsOf(router) {
  const out = new Set();
  (function walk(r, prefix) {
    for (const l of r.stack) {
      if (l.route) {
        for (const p of [].concat(l.route.path)) {
          for (const m of Object.keys(l.route.methods)) out.add(`${m === '_all' ? 'ALL' : m.toUpperCase()} ${(prefix + p).replace(/(.)\/$/, '$1')}`);
        }
      } else if (l.handle && l.handle.stack) {
        for (const p of [].concat(l.gcMount || '')) walk(l.handle, (prefix + p).replace(/\/+$/, ''));
      }
    }
  }(router, ''));
  return [...out].sort();
}

/** 'GET /peers/:id' → { method, url } with harmless values. */
function requestFor(endpoint) {
  const [method, p] = endpoint.split(' ');
  const url = p.replace(/[{}]/g, '').replace(/\*\w+/g, 'x').replace(/:(\w+)/g, (_, n) => (/plugin/i.test(n) ? 'gatecontrol-probe' : '1'));
  return { method: method === 'ALL' ? 'POST' : method, url };
}

// ─── The callers ───

/** Database with an administrator, a member and one token per scope. → { app, callers: { name: headers }, close } */
async function open() {
  const { runMigrations } = require('../../src/db/migrations');
  const { getDb, closeDb } = require('../../src/db/connection');
  const tokens = require('../../src/services/tokens');
  runMigrations();
  const license = require('../../src/services/license');
  license._overrideForTest(Object.fromEntries(Object.entries(license.getLicenseInfo().features).map(([k, v]) => [k, typeof v === 'number' ? -1 : true])));
  const add = getDb().prepare('INSERT INTO users (username, password_hash, role, enabled, self_service_enabled) VALUES (?, ?, ?, 1, 1)');
  const ids = { admin: Number(add.run('probe-admin', '!', 'admin').lastInsertRowid), member: Number(add.run('probe-member', '!', 'user').lastInsertRowid) };

  // the page's own requests carry the CSRF token, a foreign page's and an API token's do not
  const csrf = { 'x-csrf-token': 'probe' };
  const callers = { 'session:admin': { 'x-probe': 'admin', ...csrf }, 'session:admin without csrf': { 'x-probe': 'admin' }, 'session:member': { 'x-probe': 'member', ...csrf } };
  for (const scope of tokens.VALID_SCOPES) {
    callers[`token:${scope}`] = { authorization: `Bearer ${tokens.create({ name: `probe ${scope}`, scopes: [scope] }, '127.0.0.1').rawToken}` };
  }
  callers.nobody = {};

  const express = require('express');
  const { rateLimit } = require('express-rate-limit'); // the real one: the membrane replaces it for src/ only
  const { requireAuth } = require('../../src/middleware/auth');
  const app = express();
  // A whole measurement is some 16,000 requests. If this ever strikes, ask() fails instead of recording it.
  app.use(rateLimit({ windowMs: 60_000, limit: MAX_REQUESTS, standardHeaders: false, legacyHeaders: false }));
  app.use(express.json());
  app.use((req, res, next) => {
    const who = req.headers['x-probe'];
    req.t = (key) => key;
    req.language = 'en';
    req.sessionID = 'probe';
    req.session = { csrfToken: 'probe', destroy: (cb) => cb(), ...(who ? { userId: ids[who] } : {}) };
    next();
  });
  app.use('/api/v1', requireAuth, (req, res, next) => { trial.armed = true; next(); }, require('../../src/routes/api'));
  app.use((req, res) => res.status(404).json({ error: 'no such endpoint' }));
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (res.headersSent) return res.end();
    return res.status(err.status || 500).json({ code: err.code, error: err.message });
  });
  const server = http.createServer(app);
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  return {
    app, callers, ids, port: server.address().port, agent,
    close: () => { agent.destroy(); server.closeAllConnections(); server.close(); trial.armed = false; closeDb(); },
  };
}

/** One request → 'in' | '<401 or 403> <code or error>' */
function ask(world, endpoint, headers, body = {}) {
  const { method, url } = requestFor(endpoint);
  trial.armed = false;
  trial.hit = false;
  return new Promise((resolve, reject) => {
    const data = method === 'GET' ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port: world.port, agent: world.agent, method, path: '/api/v1' + url,
      headers: { ...headers, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        trial.armed = false;
        if (res.statusCode === 429) return reject(new Error(`${endpoint}: rate limited, nothing measured`));
        if (trial.hit) return resolve('in');
        let j = {};
        try { j = JSON.parse(text) || {}; } catch { j = {}; }
        const why = [j.code, typeof j.error === 'string' ? j.error : null].filter(Boolean).join(' / ');
        // a validation, a missing thing, a plain answer: past the guards as well
        return resolve([401, 403].includes(res.statusCode) ? `${res.statusCode} ${why}` : 'in');
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error(`${endpoint}: no answer`)));
    req.on('error', (e) => { trial.armed = false; reject(e); });
    req.end(data);
  });
}

// guards that only look at a field of the body
const WITH_BODY = [
  ['POST /peers/batch', { action: 'rotate-keys', ids: [1] }],
  ['PUT /peers/:id', { client_policy: {} }],
  ['PUT /peers/:id', { update_channel: 'no-such-channel' }],
];

/** Everything: { callers: [name], outcomes: { letter: outcome }, endpoints: { 'GET /x': 'one letter per caller' } } */
async function measure(world) {
  const names = Object.keys(world.callers);
  const letters = new Map([['in', '+']]);
  const letter = (o) => {
    if (!letters.has(o)) letters.set(o, '+abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'[letters.size]);
    return letters.get(o);
  };
  const endpoints = {};
  for (const e of endpointsOf(require('../../src/routes/api'))) {
    let row = '';
    for (const n of names) row += letter(await ask(world, e, world.callers[n]));
    endpoints[e] = row;
  }
  for (const [e, body] of WITH_BODY) {
    let row = '';
    for (const n of names) row += letter(await ask(world, e, world.callers[n], body));
    endpoints[`${e} ${JSON.stringify(body)}`] = row;
  }
  return { callers: names, outcomes: Object.fromEntries([...letters].map(([o, l]) => [l, o])), endpoints };
}

module.exports = { open, ask, measure, endpointsOf, requestFor };
