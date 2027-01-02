'use strict';

// Entry point of a plugin process (docs/plugins.md "Isolation").
//
// Started by runtime.js with child_process.fork and Node's permission model:
//   --permission, --allow-fs-read=<this file>,<plugin code>,<plugin files>,
//   --allow-fs-write=<plugin files>, no child processes, no workers, no
//   addons, no inspector, no WASI; --no-experimental-sqlite (node:sqlite does
//   not honour the permission model); a small heap; an empty environment.
//
// What the permission model does NOT cover is closed here in JavaScript,
// before any plugin code runs (defence in depth, not a security boundary
// on its own): signals to other processes (process.kill, _debugProcess —
// SIGUSR1 would open the HOST's inspector), process.binding and friends,
// a deny list of built-in modules, and the network APIs (net, tls, dgram,
// http, https, http2, fetch, WebSocket). Network access goes through the
// host (gc.http.fetch), which enforces the plugin's allowlist.
//
// Must stay dependency-free: only this file is readable for the process.

const Module = require('node:module');

// Whole modules a plugin cannot load. net/tls/http/… stay loadable (libraries
// use helpers like net.isIP), only their connecting functions are replaced.
const DENIED_MODULES = new Set(['child_process', 'cluster', 'worker_threads', 'inspector', 'inspector/promises', 'repl',
  'wasi', 'sqlite', 'trace_events', 'v8', 'dns', 'dns/promises']);

function denied(what) {
  return function deniedApi() {
    const e = new Error(`${what} is not available to plugins (docs/plugins.md)`);
    e.code = 'ERR_PLUGIN_DENIED';
    throw e;
  };
}

function bare(name) { return String(name).replace(/^node:/, ''); }

function lockdown() {
  const http = require('node:http');
  const https = require('node:https');
  const net = require('node:net');
  const tls = require('node:tls');
  const dgram = require('node:dgram');
  const http2 = require('node:http2');
  for (const [obj, names, label] of [
    [net, ['connect', 'createConnection', 'createServer'], 'net'],
    [net.Socket.prototype, ['connect'], 'net.Socket'],
    [net.Server.prototype, ['listen'], 'net.Server'],
    [tls, ['connect', 'createServer'], 'tls'],
    [dgram, ['createSocket'], 'dgram'],
    [http, ['request', 'get', 'createServer'], 'http'],
    [https, ['request', 'get', 'createServer'], 'https'],
    [http2, ['connect', 'createServer', 'createSecureServer'], 'http2'],
  ]) {
    for (const n of names) {
      try { Object.defineProperty(obj, n, { value: denied(`${label}.${n}`), writable: false, configurable: false }); } catch { /* keep going */ }
    }
  }
  for (const g of ['fetch', 'WebSocket', 'EventSource']) {
    try { Object.defineProperty(globalThis, g, { value: denied(g), writable: false, configurable: false }); } catch { /* keep going */ }
  }

  const self = process.pid;
  const origKill = process.kill.bind(process);
  const lock = (name, value) => {
    try { Object.defineProperty(process, name, { value, writable: false, configurable: false }); } catch { /* keep going */ }
  };
  lock('kill', function kill(pid, sig) {
    if (Number(pid) !== self) throw Object.assign(new Error('signals to other processes are not available to plugins'), { code: 'ERR_PLUGIN_DENIED' });
    return origKill(pid, sig);
  });
  for (const n of ['_kill', '_debugProcess', '_debugEnd', 'binding', '_linkedBinding', 'dlopen', 'execve',
    'setuid', 'setgid', 'seteuid', 'setegid', 'setgroups', 'initgroups', '_startProfilerIdleNotifier', '_stopProfilerIdleNotifier']) {
    if (n in process) lock(n, denied('process.' + n));
  }

  const origGet = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule.bind(process) : null;
  if (origGet) {
    lock('getBuiltinModule', function getBuiltinModule(id) {
      if (DENIED_MODULES.has(bare(id))) denied(bare(id))();
      return origGet(id);
    });
  }
  const origLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (typeof request === 'string' && DENIED_MODULES.has(bare(request))) denied(bare(request))();
    return origLoad.call(this, request, parent, isMain);
  };
  Object.defineProperty(Module, '_load', { writable: false, configurable: false });
  if (typeof Module.registerHooks === 'function') {
    try {
      Module.registerHooks({
        resolve(specifier, context, nextResolve) {
          if (DENIED_MODULES.has(bare(specifier)) && (specifier.startsWith('node:') || Module.isBuiltin(specifier))) denied(bare(specifier))();
          return nextResolve(specifier, context);
        },
      });
    } catch { /* older Node: Module._load covers require() */ }
  }
  try { Module.syncBuiltinESMExports(); } catch { /* best effort */ }
}

// ─── IPC ────────────────────────────────────────

let seq = 0;
const pending = new Map();
const HOST_TIMEOUT_MS = 60000;

function send(msg) {
  try { process.send(msg); } catch { /* host gone */ }
}

// `timeoutMs`: longer for the calls moving big files (the host allows them as long, hostApi.callTimeout)
// `make`: what becomes of the answer, before any later message of the host is looked at (a connection: its events follow at once)
function hostCall(api, args, timeoutMs = HOST_TIMEOUT_MS, make = null) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`host call ${api} timed out`)); }, Math.max(HOST_TIMEOUT_MS, timeoutMs));
    pending.set(id, { resolve: make ? (v) => { try { resolve(make(v)); } catch (e) { reject(e); } } : resolve, reject, timer });
    send({ t: 'host', id, api, args: args === undefined ? {} : args });
  });
}

// gc.ai.extract / generate: the host allows twice the request's time limit (+ 15 s) — at least 5
// minutes, a local AI on a CPU is slow (services/ai/index.js callLimitMs) — the child a little longer
function aiTimeout(opts) {
  const t = opts && Number.isFinite(opts.timeoutMs) ? Math.max(1000, Math.min(180000, opts.timeoutMs)) : 60000;
  return Math.max(2 * t, 5 * 60 * 1000) + 20000;
}

function fmt(args) {
  return args.map((a) => {
    if (a instanceof Error) return a.stack || a.message;
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ').slice(0, 1000);
}

// Proxied TCP sockets (gc.net.tcp.connect): the host holds the real socket.
const EventEmitter = require('node:events');
const sockets = new Map();

const HELD_MAX = 1000;
/**
 * A connection the host holds. Who asked for it gets it a moment after the host's answer and sets its listeners then: events that
 * come before are held for this one turn and follow in their order (more than HELD_MAX: at once).
 */
class HostConnection extends EventEmitter {
  #held = [];
  constructor() {
    super();
    setImmediate(() => this.#release());
  }
  #release() {
    // one that a listener throws at ends the process as always
    while (this.#held && this.#held.length) this.#held.shift()();
    this.#held = null;
  }
  /** fn tells the listeners */
  static deliver(c, fn) {
    if (!c.#held) { fn(); return; }
    c.#held.push(fn);
    if (c.#held.length > HELD_MAX) c.#release();
  }
}
/** make for hostCall: the connection `C` of the host's answer, known in `all` at once */
const opened = (C, all) => (r) => { const c = new C(r.id, r); all.set(r.id, c); return c; };

/**
 * A connection of the host failed. Who listens for 'error' gets it. Without a listener the event would end the whole process: then the
 * host writes it down (runtime.js 'unheard') and the connection is closed; 'close' comes as always.
 */
function connectionError(c, kind, m, text, close) {
  if (c.listenerCount('error')) { c.emit('error', Object.assign(new Error(m.error || text), { code: 'ERR_NET' })); return; }
  send({ t: 'unheard', kind, id: c.id, code: m.code });
  close();
}

class PluginSocket extends HostConnection {
  constructor(id, info) {
    super();
    this.id = id;
    this.remoteAddress = info.remoteAddress;
    this.remotePort = info.remotePort;
    this.closed = false;
  }
  write(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    return hostCall('tcp.write', { id: this.id, b64: buf.toString('base64') });
  }
  end() { return hostCall('tcp.end', { id: this.id }).catch(() => null); }
  destroy() { return hostCall('tcp.destroy', { id: this.id }).catch(() => null); }
  setTimeout(ms) { return hostCall('tcp.setTimeout', { id: this.id, ms }); }
}

function onSocketEvent(m) {
  const s = sockets.get(m.id);
  if (s) HostConnection.deliver(s, () => socketEvent(s, m));
}
function socketEvent(s, m) {
  if (m.ev === 'data') s.emit('data', Buffer.from(String(m.b64 || ''), 'base64'));
  else if (m.ev === 'timeout') s.emit('timeout');
  else if (m.ev === 'error') connectionError(s, 'socket', m, 'socket error', () => s.destroy());
  else if (m.ev === 'close') { s.closed = true; sockets.delete(m.id); s.emit('close'); }
}

// Proxied WebSockets (gc.http.websocket): the host holds the real connection.
const websockets = new Map();

class PluginWebSocket extends HostConnection {
  constructor(id, info) {
    super();
    this.id = id;
    this.protocol = info.protocol || '';
    this.closed = false;
  }
  /** send(string | Buffer): text frames for strings, binary frames for Buffers */
  send(data) {
    if (Buffer.isBuffer(data)) return hostCall('ws.send', { id: this.id, b64: data.toString('base64') });
    return hostCall('ws.send', { id: this.id, text: String(data) });
  }
  close(code, reason) { return hostCall('ws.close', { id: this.id, code, reason }).catch(() => null); }
}

function onWebSocketEvent(m) {
  const w = websockets.get(m.id);
  if (w) HostConnection.deliver(w, () => webSocketEvent(w, m));
}
function webSocketEvent(w, m) {
  if (m.ev === 'message') w.emit('message', typeof m.b64 === 'string' ? Buffer.from(m.b64, 'base64') : String(m.text || ''));
  else if (m.ev === 'error') connectionError(w, 'websocket', m, 'websocket error', () => w.close());
  else if (m.ev === 'close') { w.closed = true; websockets.delete(m.id); w.emit('close', m.code, m.reason || ''); }
}

// IMAP sessions of gc.mail (since 1.216.0): the host holds the connection,
// this is its proxy. Every method is one host call; events of the session
// (exists, expunge, flags, close, error) arrive as { t: 'mail', id, ev, data }.
const mailSessions = new Map();
const MAIL_LONG_MS = 11 * 60 * 1000;

class MailSession extends HostConnection {
  constructor(_id, r) {
    super();
    this.id = r.id;
    this.capabilities = Array.isArray(r.capabilities) ? r.capabilities.slice() : [];
    this.serverInfo = r.serverInfo || null;
    this.closed = false;
  }
  _call(op, args, long) { return hostCall('mail.imap.call', { id: this.id, op, args }, long ? MAIL_LONG_MS : 3 * 60 * 1000); }
  list() { return this._call('list', []); }
  status(path, query) { return this._call('status', [path, query == null ? null : query]); }
  open(path, opts) { return this._call('open', [path, opts == null ? {} : opts]); }
  fetch(range, query) { return this._call('fetch', [range, query == null ? {} : query], true); }
  message(uid, opts) { return this._call('message', [uid, opts == null ? {} : opts], true); }
  download(uid, partId, opts) { return this._call('download', [uid, partId, opts == null ? {} : opts], true); }
  search(query) { return this._call('search', [query], true); }
  flags(range, opts) { return this._call('flags', [range, opts == null ? {} : opts]); }
  move(range, path) { return this._call('move', [range, path], true); }
  copy(range, path) { return this._call('copy', [range, path], true); }
  expunge(range) { return this._call('expunge', [range], true); }
  append(path, mediaId, opts) { return this._call('append', [path, mediaId, opts == null ? {} : opts], true); }
  idle() { return this._call('idle', []); }
  noop() { return this._call('noop', []); }
  close() {
    if (this.closed) return Promise.resolve(null);
    this.closed = true;
    mailSessions.delete(this.id);
    return hostCall('mail.imap.close', { id: this.id }).catch(() => null);
  }
}

function onMailEvent(m) {
  const s = mailSessions.get(m.id);
  if (s) HostConnection.deliver(s, () => mailEvent(s, m));
}
function mailEvent(s, m) {
  if (s.closed) return; // ended by the plugin meanwhile
  if (m.ev === 'close') { s.closed = true; mailSessions.delete(m.id); s.emit('close'); return; }
  if (m.ev === 'error') {
    const d = m.data || {};
    // without a listener an 'error' event would end the plugin process
    if (s.listenerCount('error')) s.emit('error', Object.assign(new Error(d.message || 'mail session error'), { code: d.code || 'ERR_MAIL_PROTOCOL' },
      typeof d.responseCode === 'string' ? { responseCode: d.responseCode } : {}));
    return;
  }
  if (m.ev === 'exists' || m.ev === 'expunge' || m.ev === 'flags') s.emit(m.ev, m.data || {});
}

/** gc.mail — only for plugins with permissions.mail (else undefined); gc.mail.dav only with permissions.mail.dav. */
function makeMail(features) {
  return Object.freeze({
    imap: Object.freeze({
      /**
       * connect({ host, port, security: 'tls' | 'starttls', auth: { user, pass } | { user, accessToken }, timeoutMs })
       *   → session (EventEmitter: exists, expunge, flags, close, error; list, status, open, fetch, message, download,
       *   search, flags, move, copy, expunge, append, idle, noop, close)
       */
      connect: async (opts) => {
        const o = opts && typeof opts === 'object' ? opts : {};
        const t = Number.isFinite(o.timeoutMs) ? Math.min(60000, o.timeoutMs) : 30000;
        return hostCall('mail.imap.connect', { host: o.host, port: o.port, security: o.security, auth: o.auth, timeoutMs: o.timeoutMs }, t + 15000, opened(MailSession, mailSessions));
      },
    }),
    smtp: Object.freeze({
      /** send({ host, port, security, auth, message, appendCopy, timeoutMs }) → { messageId, accepted, rejected, raw } */
      send: (opts) => hostCall('mail.smtp.send', opts && typeof opts === 'object' ? opts : {}, MAIL_LONG_MS),
      /** verify({ host, port, security, auth, timeoutMs }) → { ok: true } — log in without sending (since 1.217.0) */
      verify: (opts) => {
        const o = opts && typeof opts === 'object' ? opts : {};
        const t = Number.isFinite(o.timeoutMs) ? Math.min(60000, o.timeoutMs) : 30000;
        return hostCall('mail.smtp.verify', { host: o.host, port: o.port, security: o.security, auth: o.auth, timeoutMs: o.timeoutMs }, t + 4 * 60 * 1000);
      },
    }),
    /** compose(message) → { mediaId, bytes, messageId } (RFC 822, unclaimed media) */
    compose: (message) => hostCall('mail.compose', { message }, 3 * 60 * 1000),
    /** parse(mediaId, { attachments: 'meta' | 'media', maxBytes }) → like session.message */
    parse: (mediaId, opts) => hostCall('mail.parse', { mediaId, opts: opts == null ? {} : opts }, 3 * 60 * 1000),
    /** sanitize(html, { images: 'placeholder' }) → { html, images: [url], trackers } */
    sanitize: (html, opts) => hostCall('mail.sanitize', { html, opts: opts == null ? {} : opts }, 3 * 60 * 1000),
    /** autoconfig(email) → { imap, smtp, caldav, carddav, source } */
    autoconfig: (email) => hostCall('mail.autoconfig', { email }, 45000),
    // since 1.219.0 (permissions.mail.dav): CalDAV/CardDAV to the servers people enter
    ...(features.dav ? {
      dav: Object.freeze({
        /**
         * request({ url, method, headers, body, auth: { user, pass } | { bearer }, timeoutMs, maxBytes, parse: 'auto' | 'none' })
         *   → { status, url, headers, body, multistatus: { responses, syncToken } | null }
         */
        request: (opts) => {
          const o = opts && typeof opts === 'object' ? opts : {};
          const t = Number.isFinite(o.timeoutMs) ? Math.min(60000, o.timeoutMs) : 30000;
          return hostCall('mail.dav.request', { url: o.url, method: o.method, headers: o.headers, body: o.body, auth: o.auth, timeoutMs: o.timeoutMs,
            maxBytes: o.maxBytes, parse: o.parse }, t + 3 * 60 * 1000);
        },
      }),
    } : {}),
  });
}

// gc.edge (plugin.json `edge`, docs/plugins.md "Edge part"): the plugin's edge part on home gateways.
// Handlers of gc.edge.on get the gateway's events ({ gatewayId, data, at, seq }); the host acknowledges
// an event to the gateway only after they ran. Built-in names: $online, $offline (the gateway's
// connection), $started (the edge part runs on that gateway — hand it its configuration again).
const edgeHandlers = new Map(); // event name ('*' = every event) → [handler]
const EDGE_NAME_RE = /^(?:\*|\$?[A-Za-z0-9_.:-]{1,64})$/;

function makeEdge() {
  return Object.freeze({
    /** gateways() → [{ id, name, state, online, version }] — the gateways this plugin is set up for */
    gateways: () => hostCall('edge.gateways', {}),
    /** since 1.317.0: capabilities(gatewayId) → { gatewayId, optional, approved, requested, gatewaySupported, unsupported } — edge.optionalCapabilities on that gateway (gatewaySupported false: gateway too old for the keys in unsupported) */
    capabilities: (gatewayId) => hostCall('edge.capabilities', { gatewayId }),
    /** since 1.317.0: requestCapability(gatewayId, key) → { status: 'approved' | 'requested', notified, gatewaySupported } — asks an administrator (one note per day) */
    requestCapability: (gatewayId, key) => hostCall('edge.requestCapability', { gatewayId, key: String(key) }),
    /** call(gatewayId, method, params, { timeoutMs ≤ 30000 }) → what the edge part's gc.handle(method) returned */
    call: (gatewayId, method, params, opts) => {
      const o = opts && typeof opts === 'object' ? opts : {};
      return hostCall('edge.call', { gatewayId, method: String(method), params: params === undefined ? null : params, timeoutMs: o.timeoutMs }, 45000);
    },
    /** on(name, handler({ gatewayId, name, data, at, seq })) → off() */
    on: (name, handler) => {
      if (typeof name !== 'string' || !EDGE_NAME_RE.test(name) || typeof handler !== 'function') throw new TypeError('gc.edge.on(name, handler)');
      const list = edgeHandlers.get(name) || [];
      list.push(handler);
      edgeHandlers.set(name, list);
      return () => { const l = edgeHandlers.get(name) || []; const i = l.indexOf(handler); if (i >= 0) l.splice(i, 1); };
    },
    /** configure(gatewayId, data) — held in the edge part's memory only (never written to disk); ≤ 48 KB */
    configure: (gatewayId, data) => hostCall('edge.configure', { gatewayId, data: data === undefined ? null : data }),
  });
}

// gc.bridges (permissions.bridges, docs/plugins.md "Messenger bridges"): the bridges to outside messengers that run
// next to the server (services/bridges). The plugin names a network ('whatsapp', 'signal', 'telegram') and a person by user id — never an
// address, a token or a Matrix id. Everything about a person's link only while that person's request is in flight.
// a file streamed from / to the homeserver and the virus scan (hostApi.callTimeout: 200 s)
const BRIDGE_FILE_MS = 210000;
function makeBridges() {
  const login = Object.freeze({
    /** flows(userId, network) → [{ id, name, description }] */
    flows: (userId, network) => hostCall('bridges.login.flows', { userId, network }),
    /** start(userId, network, flowId) → { processId, step } */
    start: (userId, network, flowId) => hostCall('bridges.login.start', { userId, network, flowId }),
    /** step(userId, network, processId, stepId, 'user_input' | 'display_and_wait', input?) → { processId, step } | { processId, waiting: true } */
    step: (userId, network, processId, stepId, kind, input) => hostCall('bridges.login.step', { userId, network, processId, stepId, kind, input }),
    /** cancel(userId, network, processId) → { ok: true } */
    cancel: (userId, network, processId) => hostCall('bridges.login.cancel', { userId, network, processId }),
  });
  return Object.freeze({
    /** the version of this interface (raised when methods or fields are added; 5: history, health, status().backup / cleanup;
     *  6: contacts, matchNumbers, createDmByRef; 7: channels — chat.channel / chat.readOnly, sender.channel, marks and
     *  preview of a text; 8: matchAccounts (the user profile); 9: recognition — the consent to be recognised by the own WhatsApp;
     *  10: Signal — the network 'signal', networks[].flows / history / needs, status().stickers, configure({ animatedStickers }),
     *  chat.timer, message.action, message.viewOnce, recognition per network, matchAccounts via own_<network>;
     *  11: Telegram — the network 'telegram', status().telegramApp { set, setAt, setBy }, needs 'app',
     *  configure({ telegramApp: { apiId, apiHash } | null }), login steps with retry, chat.members / chat.bot, message.tooLarge;
     *  12: WhatsApp status — chat.status (the room of the contacts' status updates, readOnly), read(…, { status: true }),
     *  send / react / redact there refused with reason status_room; 13: old media from the phone — status().mediaRequests
     *  { mode, options, dailyAt, timeZone }, configure({ mediaRequests: 'off' | 'daily' | 'now' }), message.oldMedia
     *  { kind, name, request }, edit.media (the file the phone sent later) and edit.oldMedia { request: 'failed' });
     *  14: a place over a bridge — send(…, { txnId, location: { lat, lon, label? }, replyTo? }), networks[].location) */
    version: 14,
    /** status() → { available, reason, enabled, location, locations, networks: [{ id, enabled, state, version, memMb, limitMb, outdated, wantVersion, clientOutdated, flows, history: { maxDays, phoneConfirms }, needs, location }], host, messages, history, backup, cleanup, stickers: { animated }, telegramApp: { set, setAt, setBy }, mediaRequests: { mode, options, dailyAt, timeZone } } */
    status: () => hostCall('bridges.status', {}),
    /** configure({ enabled?, networks?: { whatsapp?: boolean, signal?: boolean, telegram?: boolean }, history?: boolean, backupNow?: true, backupTime?: 'HH:MM', animatedStickers?: boolean, mediaRequests?: 'off' | 'daily' | 'now', telegramApp?: { apiId, apiHash } | null }) → status() — inside a changing request of an administrator; the Telegram application id is kept encrypted and never returned */
    configure: (patch) => hostCall('bridges.configure', { patch }),
    login,
    /** logins(userId, network) → [{ network, id (a reference — HMAC per person; never the bridge’s id, which is the number), name, state: connected | connecting | logged_out | error | unknown, since, error }] */
    logins: (userId, network) => hostCall('bridges.logins', { userId, network }),
    /** logout(userId, network, loginId) → { ok: true } — loginId: the reference of logins() */
    logout: (userId, network, loginId) => hostCall('bridges.logout', { userId, network, loginId }),
    /** since version 2: unlinkFor(userId, network, actorId) → { unlinked } — end somebody else's link (a parent for a child); never an administrator's */
    unlinkFor: (userId, network, actor) => hostCall('bridges.unlinkFor', { userId, network, actor }),
    // ── since version 3: messages (docs/plugins.md "Messenger bridges", "Messages") ──
    events: Object.freeze({
      /** pull({ after?, limit? }) → { events: [{ seq, userId, network, type, chat, … }], more } — everything the bridges delivered and nobody acknowledged */
      pull: (opts) => hostCall('bridges.events.pull', { after: opts && opts.after, limit: opts && opts.limit }),
      /** ack(upTo) → { ok, pending } — events up to this seq are filed; the server forgets them */
      ack: (upTo) => hostCall('bridges.events.ack', { upTo }),
    }),
    /** chats(userId, network) → [{ id, kind, open, channel, readOnly }] — inside a request of that person */
    chats: (userId, network) => hostCall('bridges.chats', { userId, network }),
    /**
     * send(userId, network, chatId, { txnId, text, replyTo?, edit? }) → { id } — inside a changing request of that person;
     * since version 4 a file: { txnId, text? (caption), replyTo?, media: { mediaId, kind: image | video | audio | voice | file, name?, w?, h?, durationMs?, waveform? } }
     * since version 14 a place: { txnId, location: { lat, lon, label? }, replyTo? } — only where status().networks[].location
     * is true (WhatsApp, Telegram); elsewhere ERR_INVALID with reason 'unsupported'
     */
    send: (userId, network, chatId, message) => hostCall('bridges.send', { userId, network, chatId, message }, message && message.media != null ? BRIDGE_FILE_MS : undefined),
    /** react(userId, network, chatId, { txnId, target, emoji }) → { id } */
    react: (userId, network, chatId, reaction) => hostCall('bridges.react', { userId, network, chatId, reaction }),
    /** redact(userId, network, chatId, { txnId, target }) → { ok } — delete for everyone / take a reaction back */
    redact: (userId, network, chatId, redaction) => hostCall('bridges.redact', { userId, network, chatId, redaction }),
    /** read(userId, network, chatId, messageId, opts?) → { ok, skipped? } — version 12: in a status room (chat.status) only with opts { status: true } */
    read: (userId, network, chatId, messageId, opts) => hostCall('bridges.read', { userId, network, chatId, messageId, status: !!(opts && opts.status === true) }),
    /** typing(userId, network, chatId, on) → { ok } */
    typing: (userId, network, chatId, on) => hostCall('bridges.typing', { userId, network, chatId, on: on === true }),
    // ── since version 4: files, a new chat by number (docs/plugins.md "Messenger bridges", "Files") ──
    media: Object.freeze({
      /**
       * fetch(userId, network, ref, { name? }) → { mediaId, mime, bytes, name, scan } — a file the bridges delivered for that
       * person (media.ref of a message, chat.avatar, contact.avatar) into this plugin's media (unclaimed, virus scan);
       * needs no person. ERR_MEDIA_TOO_LARGE / ERR_MEDIA_TYPE / ERR_MEDIA_INFECTED like gc.media.fetch
       */
      fetch: (userId, network, ref, opts) => hostCall('bridges.media.fetch', { userId, network, ref, name: opts && opts.name != null ? opts.name : null }, BRIDGE_FILE_MS),
    }),
    /** resolve(userId, network, number) → { found, name? } — is this number at the service? ERR_RATE_LIMIT (retryAfterS); inside a changing request of that person */
    resolve: (userId, network, number) => hostCall('bridges.resolve', { userId, network, number }),
    /** createDm(userId, network, number) → { chat: { id, kind: 'direct', name } } — the direct chat with this number (made or found) */
    createDm: (userId, network, number) => hostCall('bridges.createDm', { userId, network, number }),
    // ── since version 5: older messages, the state of the people's logins (docs/plugins.md "Messenger bridges", "History") ──
    history: Object.freeze({
      /** get(userId) → { allowed, days, default, options, pending } — inside a request of that person */
      get: (userId) => hostCall('bridges.history.get', { userId }),
      /** set(userId, days) → get() — days: 0 (none) | 30 | -1 (everything); inside a changing request of that person */
      set: (userId, days) => hostCall('bridges.history.set', { userId, days }),
      /** pull({ limit?, chatId?, userId? }) → { events: [{ seq, userId, network, type, chat, …, history: true }], more } — needs no person */
      pull: (opts) => hostCall('bridges.history.pull', { limit: opts && opts.limit, chatId: opts && opts.chatId, userId: opts && opts.userId }),
      /** ack(seqs) → { ok, pending } — these are filed (or not wanted) */
      ack: (seqs) => hostCall('bridges.history.ack', { seqs }),
    }),
    /** health({ userIds, network }) → [{ userId, logins: [{ state, since, error, phoneOffline, clientOutdated }] | null }] — needs no person, names no login */
    health: (opts) => hostCall('bridges.health', { userIds: opts && opts.userIds, network: opts && opts.network }, 125000),
    // ── since version 6: a new chat with a contact (docs/plugins.md "Messenger bridges", "Contacts") ──
    /** contacts(userId, network, { query? }) → { contacts: [{ ref, contactId, name, avatar, chatId }] } — the person's contacts at the bridge; inside a request of that person */
    contacts: (userId, network, opts) => hostCall('bridges.contacts', { userId, network, query: opts && typeof opts.query === 'string' ? opts.query : null }),
    /** matchNumbers(userId, network, numbers) → { matches: [{ index, ref, contactId, name, avatar, chatId }] } — which of these numbers are contacts at the bridge (no question to the messenger) */
    matchNumbers: (userId, network, numbers) => hostCall('bridges.matchNumbers', { userId, network, numbers }),
    /** createDmByRef(userId, network, ref) → { chat: { id, kind: 'direct', name } } — the direct chat with a contact of contacts() / matchNumbers(); inside a changing request of that person */
    createDmByRef: (userId, network, ref) => hostCall('bridges.createDmByRef', { userId, network, ref }),
    // ── since version 8: accounts among the contacts (docs/plugins.md "Messenger bridges", "Accounts") ──
    /** matchAccounts(userId, network) → { matches: [{ contactId, userId, strength: 'strong' | 'medium', via: 'own_whatsapp' | 'own_signal' | 'profile_phone' }] } — inside a request of that person */
    matchAccounts: (userId, network) => hostCall('bridges.matchAccounts', { userId, network }),
    // ── since version 9: the consent to be recognised by the own WhatsApp (docs/plugins.md "Messenger bridges", "Accounts") ──
    recognition: Object.freeze({
      /** get(userId, network = 'whatsapp' | 'signal' | 'telegram') → { asked, allowed, linked } — inside a request of that person */
      get: (userId, network) => hostCall('bridges.recognition.get', { userId, network: network == null ? 'whatsapp' : network }),
      /** set(userId, allowed, network = 'whatsapp') → get() — inside a changing request of that person */
      set: (userId, allowed, network) => hostCall('bridges.recognition.set', { userId, allowed, network: network == null ? 'whatsapp' : network }),
    }),
  });
}

// gc.vpnDns (permissions.vpnDns, docs/plugins.md "DNS protection"): the DNS protection of the VPN devices. The host
// filters; the plugin sets what is blocked for whom, suspends it and reads counters. Changes need an acting person:
// the one with a changing request to this plugin in flight, or { actor: userId } (settings: an administrator).
const vpnDnsHandlers = [];

const homeRef = (req) => (req && typeof req === 'object' && typeof req.homeRef === 'string' ? req.homeRef : null);

function makeVpnDns() {
  const o = (x) => (x && typeof x === 'object' ? x : {});
  const actor = (opts) => (o(opts).actor != null ? { actor: o(opts).actor } : {});
  return Object.freeze({
    /** the version of this interface (raised when methods or fields are added; 2: test().match/scope, blockedBy, status().pihole.targets;
     *  3: the setting blockForeignDns, status().foreignDns;
     *  4: profiles shared with a home network (profile.home, homes()), the setting homeInternet;
     *  5: single pages for a while — grants(), checkPage(), recent(), grant(), endGrant() (permissions.vpnDnsPages), the setting `pages`;
     *  6: the same at home without the VPN — home.* ;
     *  status().pihole and releasePihole() of the removed Pi-hole integration are gone since the version after 1.300.0) */
    version: 6,
    /** status() → { available, enabled, state: off|starting|filtering|fallback, since, chain, pause, pauses, service, peers, lists, today, log } */
    status: () => hostCall('vpnDns.status', {}),
    /** catalog() → { lists, categories, providers, limits } */
    catalog: () => hostCall('vpnDns.catalog', {}),
    /** get() → the settings { enabled, upstream, blockResponse, allow, deny, log, excluded, profiles } */
    get: () => hostCall('vpnDns.get', {}),
    /** set(patch, { actor }?) → the new settings — an administrator */
    set: (patch, opts) => hostCall('vpnDns.set', { patch: o(patch), ...actor(opts) }),
    /** devices() → [{ peerId, name, ip, type, platform, user, peerGroup, state, ownDns, profile, via, viaId, suspended, suspendedUntil, suspendedBy, today }] */
    devices: () => hostCall('vpnDns.devices', {}),
    /** lists() → { lists: [{ id, used, loaded, entries, estimated, updatedAt, checkedAt, error, profiles }], memoryBytes, entries, asOf } */
    lists: () => hostCall('vpnDns.lists', {}),
    /** refreshLists({ actor }?) → { started } — an administrator */
    refreshLists: (opts) => hostCall('vpnDns.refreshLists', { ...actor(opts) }),
    /** stats({ days }?) → { today, days, top, perPeer, perPeerToday } (per device only with the query log on) */
    stats: (opts) => hostCall('vpnDns.stats', { opts: o(opts) }),
    /** test(domain, { peerId | userId | profileId }?) → { domain, action, reason, list, category, safeSearch, profile, device, filtered } */
    test: (domain, who) => hostCall('vpnDns.test', { domain: String(domain), who: o(who) }),
    /** pauses() → [{ scope, id, until, openEnd, since, by, automated }] */
    pauses: () => hostCall('vpnDns.pauses', {}),
    /** homes() → [{ gateway: { peerId, name }, gateways, configured, enabled, profiles: [{ id, name, …, linkedTo }] }] — home networks whose profiles can be shared */
    homes: () => hostCall('vpnDns.homes', {}),
    /** pause({ scope: all|peer|user, id?, minutes | until | forever: true }, { actor }?) → the suspension */
    pause: (target, opts) => hostCall('vpnDns.pause', { target: o(target), ...actor(opts) }),
    /** resume({ scope, id? }, { actor }?) → true when a suspension ended */
    resume: (target, opts) => hostCall('vpnDns.resume', { target: o(target), ...actor(opts) }),
    /** grants({ peerId | userId }?) → [{ id, peerId, device, userId, domain, since, until, danger, by }] — pages opened for a while. Show the domain to the person of the device (and a child's parents) only */
    grants: (who) => hostCall('vpnDns.grants', { who: o(who) }),
    /** checkPage(domain, { peerId }) → { domain, action, reason, list, danger, denied } */
    checkPage: (domain, who) => hostCall('vpnDns.checkPage', { domain: String(domain), who: o(who) }),
    /** recent({ peerId }) → [{ domain, agoSeconds, list, danger }] — only inside a request of the person of that device */
    recent: (who) => hostCall('vpnDns.recent', { who: o(who) }),
    /** grant({ peerId, domain, minutes | until, danger? }, { actor }?) → the grant */
    grant: (target, opts) => hostCall('vpnDns.grant', { target: o(target), ...actor(opts) }),
    /** endGrant({ id } | { peerId }, { actor }?) → how many ended */
    endGrant: (target, opts) => hostCall('vpnDns.endGrant', { target: o(target), ...actor(opts) }),
    /**
     * The same for a device of a home network, without the VPN (docs/plugins.md "Single pages at home"). `req` is the request the
     * plugin is answering right now: whose device it is, is never taken from what somebody sends.
     */
    home: Object.freeze({
      /** where(req) → { state: off|away|gateway_old|filter_off|prove|behind_router|unassigned|requested|ready, device?: { id, name } } */
      where: (req) => hostCall('vpnDns.homeWhere', { ref: homeRef(req) }),
      /** prove(req) → { nonce, urls, tlsSha256, seconds } for the app: it sends the number to the gateway in its home network */
      prove: (req) => hostCall('vpnDns.homeProve', { ref: homeRef(req) }),
      /** grants({ homeDevice | userId }?) → [{ id, homeDevice, device, userId, domain, since, until, danger, by }] */
      grants: (who) => hostCall('vpnDns.homeGrants', { who: o(who) }),
      /** checkPage(domain, homeDevice, req) → { domain, action, reason, list, danger, denied, device } */
      checkPage: (domain, homeDevice, req) => hostCall('vpnDns.homeCheckPage', { domain: String(domain), homeDevice, ref: homeRef(req) }),
      /** recent(req) → [{ domain, agoSeconds, list, danger }] of the device this person is on */
      recent: (req) => hostCall('vpnDns.homeRecent', { ref: homeRef(req) }),
      /** grant({ homeDevice, domain, minutes | until, danger? }, req?, { actor }?) → the grant; the own device only with req */
      grant: (target, req, opts) => hostCall('vpnDns.homeGrant', { target: o(target), ref: homeRef(req), ...actor(opts) }),
      /** endGrant({ id }, { actor }?) → how many ended */
      endGrant: (target, opts) => hostCall('vpnDns.homeEndGrant', { target: o(target), ...actor(opts) }),
      /** request(req) → { id, fresh }: "this device is mine"; withdraw(req) → how many */
      request: (req) => hostCall('vpnDns.homeRequest', { ref: homeRef(req) }),
      withdraw: (req) => hostCall('vpnDns.homeWithdraw', { ref: homeRef(req) }),
      /** requests({ minors: [userId] }, { actor }?) → the open ones with all an administrator needs to decide, and `digest` */
      requests: (a, opts) => hostCall('vpnDns.homeRequests', { minors: o(a).minors, ...actor(opts) }),
      /** answer({ id, allow, digest }, { minors }, { actor }?) → { allowed, userId } — an administrator; ERR_CHANGED when something is different by now */
      answer: (target, a, opts) => hostCall('vpnDns.homeAnswer', { target: o(target), minors: o(a).minors, ...actor(opts) }),
    }),
    /** restart({ actor }?) → { restarting, how } — the filter service; an administrator */
    restart: (opts) => hostCall('vpnDns.restart', { ...actor(opts) }),
    /** log({ limit, before, peerId, userId, blockedOnly, search, since }?) → { entries, next } — ERR_LOG_OFF while the query log is off */
    log: (query) => hostCall('vpnDns.log', { query: o(query) }),
    /** clearLog({ actor }?) → { removed } — an administrator */
    clearLog: (opts) => hostCall('vpnDns.clearLog', { ...actor(opts) }),
    /** on(handler({ type: fallback|restored|paused|resumed, at, scope?, id?, until?, openEnd?, by?, reason? })) → off() */
    on: (handler) => {
      if (typeof handler !== 'function') throw new TypeError('gc.vpnDns.on(handler)');
      vpnDnsHandlers.push(handler);
      return () => { const i = vpnDnsHandlers.indexOf(handler); if (i >= 0) vpnDnsHandlers.splice(i, 1); };
    },
  });
}

// gc.homeNetwork (permissions.homePresence, phase 3a, docs/plugins.md "Presence over the home network"):
// at home / away of people who agreed themselves, by their phone in the home network. Never MAC/IP addresses.
const presenceHandlers = [];

/** { actor } of gc.homeNetwork.internet.pause / resume / extend (since 1.259.0), nothing without one. */
function internetActor(opts) {
  return opts && typeof opts === 'object' && opts.actor != null ? { actor: opts.actor } : {};
}

function makeHomeNetwork(features) {
  return Object.freeze({
    ...(features.homePresence ? { presence: makePresence() } : {}),
    // gc.homeNetwork.internet (permissions.homeInternet, phase 3b, docs/plugins.md "Internet at home"): the DNS
    // filter's pause / extra time for a person's devices at home. Changes only inside a changing request of a
    // signed-in person (the actor, logged); the plugin checks itself that this person may decide (a parent).
    // Since 1.259.0 an automation names the person it acts for: { actor: userId } (`actors: true` says the host knows it).
    ...(features.homeInternet ? {
      internet: Object.freeze({
        /** status(userId) → { userId, profile: { id, name, gateway } | null, paused, extended, nextSchedule, devices, filtered } */
        status: (userId) => hostCall('homeNetwork.internet.status', { userId }),
        /** pause(userId, untilISO | minutes, { actor }?) — internet off (≤ 7 days) → status */
        pause: (userId, until, opts) => hostCall('homeNetwork.internet.pause', { userId, until, ...internetActor(opts) }),
        /** resume(userId, { actor }?) — end the pause → status */
        resume: (userId, opts) => hostCall('homeNetwork.internet.resume', { userId, ...internetActor(opts) }),
        /** extend(userId, minutes, { actor }?) — the profile's times suspended for `minutes` more (0 ends it, ≤ 24 h) → status */
        extend: (userId, minutes, opts) => hostCall('homeNetwork.internet.extend', { userId, minutes, ...internetActor(opts) }),
        /** since 1.259.0: pause / resume / extend take { actor: userId } — an automation acts for the person who set it up */
        actors: true,
      }),
    } : {}),
  });
}

function makePresence() {
  return Object.freeze({
    /** list() → [{ userId, home, since, source: 'wifi' }] — people who agreed and have a known state */
    list: () => hostCall('homeNetwork.presence.list', {}),
    /** on(handler({ userId, home (true|false|null = no longer known), since, source })) → off() */
    on: (handler) => {
      if (typeof handler !== 'function') throw new TypeError('gc.homeNetwork.presence.on(handler)');
      presenceHandlers.push(handler);
      return () => { const i = presenceHandlers.indexOf(handler); if (i >= 0) presenceHandlers.splice(i, 1); };
    },
    /** consent(userId) → { consent, since } */
    consent: (userId) => hostCall('homeNetwork.presence.consent', { userId }),
    /** setConsent(userId, enabled) — only inside a changing request (POST/PUT/PATCH/DELETE) of that very person */
    setConsent: (userId, enabled) => hostCall('homeNetwork.presence.setConsent', { userId, enabled }),
    /** devices(userId) → [{ id, name, lastSeen, counts, gateway }] — only inside a request of that person */
    devices: (userId) => hostCall('homeNetwork.presence.devices', { userId }),
    /** setCounts(userId, deviceId, counts) — only inside a changing request of that person */
    setCounts: (userId, deviceId, counts) => hostCall('homeNetwork.presence.setCounts', { userId, deviceId, counts }),
  });
}

// gc.homeCache (permissions.homeCache, phase 3b, docs/plugins.md "Home cache"): files of the plugin (media) kept
// on the gateways' home caches — since 1.249.0 also GateControl's previews of them (`previews: true` says so); lan
// hints for an app in the home network.
function makeHomeCache() {
  const ref = (req) => (req && typeof req === 'object' && typeof req.homeRef === 'string' ? req.homeRef : null);
  const what = (w) => (w && typeof w === 'object'
    ? { mediaId: w.mediaId, ...(w.preview != null ? { preview: w.preview } : {}) }
    : { sha256: w });
  return Object.freeze({
    /** offer({ mediaId, kind: 'drive'|'photos'|'vault', userIds?, priority?, preview?: 'small'|'large' }) → { sha256, size, offered } */
    offer: (opts) => hostCall('homeCache.offer', opts && typeof opts === 'object' ? opts : {}),
    /** withdraw(mediaId, { preview? }) → { removed } */
    withdraw: (mediaId, opts) => hostCall('homeCache.withdraw', { mediaId, ...(opts && typeof opts === 'object' && opts.preview != null ? { preview: opts.preview } : {}) }),
    /** lanHint(sha256 | { mediaId, preview? }, req) → { url, sha256, tlsSha256, exp } | null — req: the request the plugin answers */
    lanHint: (w, req) => hostCall('homeCache.lanHint', { ...what(w), ref: ref(req) }),
    /** lanHints([sha256 | { mediaId, preview? }, …] (≤ 500), req) → [hint | null, …] in the same order */
    lanHints: (list, req) => hostCall('homeCache.lanHints', { items: Array.isArray(list) ? list.map(what) : list, ref: ref(req) }),
    /** this GateControl takes previews (offer / withdraw / lanHint with `preview`, lanHints) */
    previews: true,
  });
}

// gc.print (permissions.print, phase 3c, docs/plugins.md "Print & scan"): printers and scanners in the home
// networks of the gateways — device ids only; jobs, scans and pages are the plugin's own
function makePrint() {
  const o = (x) => (x && typeof x === 'object' ? x : {});
  return Object.freeze({
    /** devices() → [{ id, name, model, location, online, gatewayId, gateway, problem, printer, scanner, seenAt }] */
    devices: () => hostCall('print.devices', {}),
    /** discover({ retrust? }) → { asked } — search again (retrust: accept a device's changed certificate) */
    discover: (opts) => hostCall('print.discover', o(opts)),
    /** submit({ deviceId, mediaId, user, copies?, color?, duplex?, name?, media?, source? }) → job (office files and text since 1.247.0) */
    submit: (opts) => hostCall('print.submit', o(opts), 120000),
    /** testPage({ deviceId, user }) → job */
    testPage: (opts) => hostCall('print.testPage', o(opts), 120000),
    /** job(id) → job; jobs({ since?, limit?, user? }) → [job] */
    job: (id) => hostCall('print.job', { id }),
    jobs: (opts) => hostCall('print.jobs', o(opts)),
    /** cancel(id) → { canceled, state } (only queued / waiting) */
    cancel: (id) => hostCall('print.cancel', { id }),
    /** pages({ mediaId }) → { pages, format, estimated? } */
    pages: (opts) => hostCall('print.pages', o(opts), 120000),
    /** scan({ deviceId, user, source?, mode?, resolution?, duplex? }) → { scanId } */
    scan: (opts) => hostCall('print.scan', o(opts)),
    /** scanStatus(id) → { state, pages: [{ n, mediaId, mime, bytes, thumb }], error } */
    scanStatus: (id) => hostCall('print.scanStatus', { id }),
    cancelScan: (id) => hostCall('print.cancelScan', { id }),
    /** pdf({ pages: [mediaId], user, name, dpi? }) → { mediaId, pages, bytes, name } */
    pdf: (opts) => hostCall('print.pdf', o(opts), 120000),
    /** ocrAvailable() → { available, gateways } — a gateway with „Texterkennung“ is online */
    ocrAvailable: () => hostCall('print.ocrAvailable', {}),
    /** ocr({ pages: [mediaId], user, name, dpi?, deviceId? }) → { ocrId } — a searchable PDF and its text */
    ocr: (opts) => hostCall('print.ocr', o(opts), 120000),
    /** ocrStatus(id) → { state: queued|running|done|failed|canceled, page, pages, error, mediaId, bytes, text } */
    ocrStatus: (id) => hostCall('print.ocrStatus', { id }),
    cancelOcr: (id) => hostCall('print.cancelOcr', { id }),
  });
}

// gc.radio (permissions.radio, phase 3c step 2, docs/plugins.md "Radio"): the Bluetooth sensors the
// administrator took over on the gateways (Gateway › Funk › "Übernehmen") — values only, read-only —
// and the zigbee2mqtt devices of the gateways (read, switch)
function makeRadio() {
  return Object.freeze({
    /** sensors() → [{ id: 'ble:<mac hex>', gatewayId, gateway, mac, name, model, format, values, battery, online, seenAt }] */
    sensors: () => hostCall('radio.sensors', {}),
    /** zigbee() → { gateways: [{ id, name, reportedAt }], devices: [{ id: 'z2m:<ieee hex>', gatewayId, gateway, ieee, name, model, vendor, kind, caps, values, battery, online, seenAt }] } */
    zigbee: () => hostCall('radio.zigbee', {}),
    /** command(id, set) — set { on, bri 0…100, ct, xy, hue 0…65535, sat 0…254, cover, pos } → { accepted } */
    command: (id, set) => hostCall('radio.command', { id, set }, 15000),
    // since 1.354.0: the administrator's actions of Gateway › Funk for a plugin page — `o.actorId` is the
    // administrator whose request to this plugin is in flight (a changing one for the actions), else ERR_FORBIDDEN
    /** gateways({ actorId }) → { gateways: [{ id, name, online, stack: 'deconz'|'zigbee2mqtt'|null, touchlink, smarthome?: { offer, index } }] } */
    gateways: (o) => hostCall('radio.gateways', radioOpts(o)),
    /** pair(gatewayId, { actorId, seconds? 60…254 }) → { accepted, seconds, permitUntil } — "Anlernen starten" */
    pair: (gatewayId, o) => hostCall('radio.pair', { ...radioOpts(o), gatewayId }, 15000),
    /** pairState(gatewayId, { actorId }) → { stack, live, permitUntil, recent: [{ ieee, type, name, model, manufacturer, at }] } */
    pairState: (gatewayId, o) => hostCall('radio.pairState', { ...radioOpts(o), gatewayId }, 15000),
    /** touchlinkScan(gatewayId, { actorId }) → { accepted } — the hits come with touchlinkResult (capability radio-touchlink) */
    touchlinkScan: (gatewayId, o) => hostCall('radio.touchlinkScan', { ...radioOpts(o), gatewayId }, 15000),
    /** touchlinkResult(gatewayId, { actorId }) → { state, scannedAt, results: [{ ieee, signal, rssi, channel, factoryNew, manufacturer, model, name }], own, last, error } */
    touchlinkResult: (gatewayId, o) => hostCall('radio.touchlinkResult', { ...radioOpts(o), gatewayId }, 15000),
    /** touchlinkIdentify(gatewayId, ieee, { actorId }) / touchlinkReset(gatewayId, ieee, { actorId, name? }) → { accepted } */
    touchlinkIdentify: (gatewayId, ieee, o) => hostCall('radio.touchlinkIdentify', { ...radioOpts(o), gatewayId, ieee }, 15000),
    touchlinkReset: (gatewayId, ieee, o) => hostCall('radio.touchlinkReset', { ...radioOpts(o), gatewayId, ieee }, 15000),
    /** connectSmarthome(gatewayId, { actorId }) → { index, routeCreated, unlocked, smarthome } — Smart Home plugin only */
    connectSmarthome: (gatewayId, o) => hostCall('radio.connectSmarthome', { ...radioOpts(o), gatewayId }, 80000),
    // since the Zigbee diagnosis: the events of a gateway's Zigbee network (48 h ring buffer on the gateway, capability radio-diag)
    /** events(gatewayId, { actorId, since?, ieee? (one or up to 32), limit? 1…2000 }) → { gateway: { id, name, online }, events: [{ t, kind, ieee?, rule?, value }] } */
    events: (gatewayId, o) => hostCall('radio.events', { ...radioOpts(o), gatewayId }, 20000),
  });
}

function radioOpts(o) {
  const x = o && typeof o === 'object' ? o : {};
  const out = { actorId: x.actorId };
  if (x.seconds !== undefined) out.seconds = x.seconds;
  if (typeof x.name === 'string') out.name = x.name;
  if (x.since !== undefined) out.since = x.since;
  if (x.ieee !== undefined) out.ieee = x.ieee;
  if (x.limit !== undefined) out.limit = x.limit;
  return out;
}

// gc.cameras (permissions.cameras, phase 3c step 4, docs/plugins.md "Cameras"): cameras in the home networks
// of the gateways — snapshots, live video through GateControl (VPN only), events and clips; never a password back
const cameraHandlers = [];

function makeCameras() {
  const o = (x) => (x && typeof x === 'object' ? x : {});
  return Object.freeze({
    /** available() → { available, gateways: [{ id, name, online, supported, enabled, service, storage, hint }] } */
    available: () => hostCall('cameras.available', {}),
    /** list() → [{ id, gatewayId, gateway, name, host, source, model, state, online, codec, events, settings, snapshotAt, lastEventAt }] */
    list: () => hostCall('cameras.list', {}),
    /** discover({ gatewayId? }) → { found: [{ gatewayId, gateway, host, port, path, manufacturer, model, name, cameraId }] } */
    discover: (opts) => hostCall('cameras.discover', { gatewayId: o(opts).gatewayId }, 30000),
    /** test({ gatewayId, host, onvifPort?, onvifPath?, rtspUrl?, user, password }) → { ok, info, profiles, events, codec, snapshot } */
    test: (opts) => hostCall('cameras.test', { opts: o(opts) }, 60000),
    /** add({ gatewayId, name, host | rtspUrl, user, password, profile?, settings? }) → { camera, snapshot } */
    add: (opts) => hostCall('cameras.add', { opts: o(opts) }, 60000),
    /** update(id, { name?, user?, password?, profile?, settings? }) → camera */
    update: (id, patch) => hostCall('cameras.update', { id, patch: o(patch) }),
    /** remove(id, { deleteClips? }) → { removed } */
    remove: (id, opts) => hostCall('cameras.remove', { id, opts: o(opts) }, 60000),
    /** snapshot(id, { maxBytes? }) → { data (base64 JPEG), mime, at } — default ≤ 300 KB (fits gc.notify image) */
    snapshot: (id, opts) => hostCall('cameras.snapshot', { id, opts: o(opts) }, 30000),
    /** snapshotUrl(id) → { url, expiresAt, every } — /camera-media/… for an <img> of the frame or an app */
    snapshotUrl: (id) => hostCall('cameras.snapshotUrl', { id }),
    /** live(id, req) → { mode: 'live', hls, mp4, snapshot, codec, audio, expiresAt } | { mode: 'snapshot', snapshot, every: 10, reason } */
    live: (id, req) => hostCall('cameras.live', { id, ref: req && typeof req === 'object' && typeof req.homeRef === 'string' ? req.homeRef : null }, 20000),
    /** events({ cameraId?, since?, until?, kinds?, limit? }) → [{ id, cameraId, camera, kind, kinds, startedAt, endedAt, nobodyHome, clip, thumbUrl, clipUrl }] */
    events: (opts) => hostCall('cameras.events', { opts: o(opts) }),
    /** deleteEvent(id) → { deleted } */
    deleteEvent: (id) => hostCall('cameras.deleteEvent', { id }, 30000),
    /** on(handler({ id, cameraId, camera, gatewayId, kind, kinds, phase: start|update|end, at, nobodyHome, clip })) → off() */
    on: (handler) => {
      if (typeof handler !== 'function') throw new TypeError('gc.cameras.on(handler)');
      cameraHandlers.push(handler);
      return () => { const i = cameraHandlers.indexOf(handler); if (i >= 0) cameraHandlers.splice(i, 1); };
    },
  });
}

async function deliverCameraEvent(ev) {
  const arg = Object.freeze({ ...(ev && typeof ev === 'object' ? ev : {}) });
  for (const fn of cameraHandlers.slice()) {
    try { await fn(arg); } catch (err) {
      send({ t: 'log', level: 'error', message: 'gc.cameras.on handler failed: ' + String((err && (err.stack || err.message)) || err).slice(0, 900) });
    }
  }
  return { handled: cameraHandlers.length };
}

// gc.homeAlarm (permissions.homeAlarm, docs/plugins.md "Home alarm"): the WLAN-Wächter's alarms — raised / cleared
// with level, kind, cause, gateway and counters; a cursor (seq) to fetch what was missed. Never MAC addresses or BSSIDs.
const homeAlarmHandlers = [];

function makeHomeAlarm() {
  const o = (x) => (x && typeof x === 'object' ? x : {});
  return Object.freeze({
    /** state() → [{ incidentId, gatewayId, gateway, kind, level, cause, startedAt, clearPending, watched, down }] — the open incidents */
    state: () => hostCall('homeAlarm.state', {}),
    /** events({ after?, limit? }) → { events: [payload of the hook, oldest first], cursor, more } — ≤ 24 h back */
    events: (opts) => hostCall('homeAlarm.events', { opts: { after: o(opts).after, limit: o(opts).limit } }),
    /** gateways() → [{ id, name, watcher, sensor }] — the gateways whose WLAN-Wächter can raise an alarm */
    gateways: () => hostCall('homeAlarm.gateways', {}),
    /** on(handler({ id, seq, type, level, kind, cause, incidentId, gatewayId, gateway, startedAt, endedAt, at, watched, down })) → off() */
    on: (handler) => {
      if (typeof handler !== 'function') throw new TypeError('gc.homeAlarm.on(handler)');
      homeAlarmHandlers.push(handler);
      return () => { const i = homeAlarmHandlers.indexOf(handler); if (i >= 0) homeAlarmHandlers.splice(i, 1); };
    },
  });
}

async function deliverHomeAlarm(ev) {
  const arg = Object.freeze({ ...(ev && typeof ev === 'object' ? ev : {}) });
  for (const fn of homeAlarmHandlers.slice()) {
    try { await fn(arg); } catch (err) {
      send({ t: 'log', level: 'error', message: 'gc.homeAlarm.on handler failed: ' + String((err && (err.stack || err.message)) || err).slice(0, 900) });
    }
  }
  return { handled: homeAlarmHandlers.length };
}

// gc.transcode (permissions.transcode, docs/plugins.md "Video conversion", the gateway's docs/transcode.md):
// jobs for the service umwandeln on the gateways — the plugin decides which files, when and in which order
const transcodeHandlers = [];

function makeTranscode() {
  const o = (x) => (x && typeof x === 'object' ? x : {});
  return Object.freeze({
    /** available() → { available, gateways: [{ id, name, online, supported, minGateway, enabled, service, state, caps, roots, settings, jobs, current, trash, reportedAt }] } */
    available: () => hostCall('transcode.available', {}),
    /** report(gatewayId) → the last stored report { at, enabled, service, state, caps, roots, settings, pause, jobs, trash, reportedAt } | null — no gateway call */
    report: (gatewayId) => hostCall('transcode.report', { gatewayId }),
    /** status(gatewayId) → the state, live from the gateway (same fields as report, trash always present) */
    status: (gatewayId) => hostCall('transcode.status', { gatewayId }, 20000),
    /** probe(gatewayId, path) → { path, source, freeKb } — ffprobe of one file (also MP4, AVI …; up to 30 s) */
    probe: (gatewayId, path) => hostCall('transcode.probe', { gatewayId, path }, 45000),
    /** submit({ gatewayId, id, path, software?: false, quality? }) → { job } — the same id with the same path again is no error */
    submit: (opts) => hostCall('transcode.submit', { opts: o(opts) }, 20000),
    /** cancel(gatewayId, id) → { job } */
    cancel: (gatewayId, id) => hostCall('transcode.cancel', { gatewayId, id }, 20000),
    /** pause(gatewayId, { id } | { ttlSec? }) → { pause: { all, until } } — without id: everything for ttlSec (10…86400, default 900) */
    pause: (gatewayId, opts) => hostCall('transcode.pause', { gatewayId, opts: o(opts) }, 20000),
    /** resume(gatewayId, { id }?) → { pause } */
    resume: (gatewayId, opts) => hostCall('transcode.resume', { gatewayId, opts: o(opts) }, 20000),
    /** ack(gatewayId, ids) → { removed } — finished jobs the plugin has stored */
    ack: (gatewayId, ids) => hostCall('transcode.ack', { gatewayId, ids }, 20000),
    /** restore(gatewayId, id) → { id, restored } — the original back from the trash */
    restore: (gatewayId, id) => hostCall('transcode.restore', { gatewayId, id }, 45000),
    /** purge(gatewayId, { id } | { all: true }) → { purged: true } — delete originals in the trash now */
    purge: (gatewayId, opts) => hostCall('transcode.purge', { gatewayId, opts: o(opts) }, 45000),
    /** settings(gatewayId, { trashDays?, quality? }) → { trashDays, quality } — the plugin's settings for that gateway */
    settings: (gatewayId, opts) => hostCall('transcode.settings', { gatewayId, opts: o(opts) }),
    /** on(handler({ gatewayId, status })) → off() — a report of the gateway came in (hook transcodeChanged) */
    on: (handler) => {
      if (typeof handler !== 'function') throw new TypeError('gc.transcode.on(handler)');
      transcodeHandlers.push(handler);
      return () => { const i = transcodeHandlers.indexOf(handler); if (i >= 0) transcodeHandlers.splice(i, 1); };
    },
  });
}

async function deliverTranscode(ev) {
  const arg = Object.freeze({ ...(ev && typeof ev === 'object' ? ev : {}) });
  for (const fn of transcodeHandlers.slice()) {
    try { await fn(arg); } catch (err) {
      send({ t: 'log', level: 'error', message: 'gc.transcode.on handler failed: ' + String((err && (err.stack || err.message)) || err).slice(0, 900) });
    }
  }
  return { handled: transcodeHandlers.length };
}

// gc.remote (permissions.remote, version 9, docs/plugins.md "Remote access"): sessions to devices on a page of
// the core, a key vault of the core (the plugin only holds handles, never a secret), probe / wake-on-LAN,
// L4 listeners through the gateways, the SSH terminal of the core with tmux and pinned host keys, recordings,
// the screen relay of phones (version 4; mode control version 5) and PCs (mouse and keyboard, version 6), the targets of
// „Gerät hinzufügen“ (candidates, scan, listenPort 'auto', wake by the network watch — version 7), GateControl's key onto a
// device (hostKeys.scan, installKey, testKey, removeKey), tmux windows and kill, device codes of the Linux agent
// (enrollment.*) — version 9 —, the GateControl SSH key of the core (credential 'gc:server', coreKey.*) and the
// gateways with „Fernwartung per SSH“ (gatewaySsh.*) — version 11 — and the hooks remoteSession, gatewaySshChanged,
// coreKeyChanged
const remoteHandlers = [];
const gatewaySshHandlers = [];
const coreKeyHandlers = [];

function makeRemote() {
  const o = (x) => (x && typeof x === 'object' ? x : {});
  const listener = (target) => hostCall('remote.listener', { target: o(target) }, 60000);
  /** listener.remove(key) → { removed } — a shared route (of an old RDP route) stays */
  listener.remove = (key) => hostCall('remote.listener.remove', { key }, 60000);
  return Object.freeze({
    version: 17, // 17: enrollment.agent; 16: session({ device }), files in the apps; 15: engine files, files beside a terminal, end({ files }); 14: gatewaySsh.end; 13: end({ user, target, reason }); 12: enrollment.installer; 11: the GateControl SSH key (gc:server, coreKey.*), gatewaySsh.*, no-user-rc (src/services/remote/index.js)
    /** session({ user, target, protocol: rdp|vnc|ssh|telnet, engine?: guac|term, mode?: view|control, record?, credential?, options?: { …, tmux? }, ttlS? }) → { ref, url, expiresAt, mode, protocol, engine, record, from } */
    session: (opts) => hostCall('remote.session', o(opts), 30000),
    /** screen({ viewer, sender: { user, device }, target: { id, name? }, mode?: 'view'|'control' (control: version 5), ttlS? }) → { ref, url, expiresAt, senderRef, senderExpiresAt, mode, protocol: 'screen', engine: 'screen', record } (version 4) */
    screen: (opts) => hostCall('remote.screen', o(opts), 30000),
    /** end({ ref } | { sessionId }) → { ended } — a screen ticket ends by either of its refs */
    end: (opts) => hostCall('remote.end', o(opts)),
    /** sessions({ active?, targetId?, limit? }) → [{ id, targetId, targetName, userId, protocol, mode, record, status, startedAt, endedAt, durationSeconds, endReason }] */
    sessions: (opts) => hostCall('remote.sessions', o(opts)),
    vault: Object.freeze({
      /** put({ username?, password?, domain?, privateKey?, passphrase?, label?, handle? }) → { handle, kind, label, has, readable, createdAt, updatedAt } */
      put: (entry) => hostCall('remote.vault.put', { entry: o(entry) }),
      /** remove(handle) → { removed } */
      remove: (handle) => hostCall('remote.vault.remove', { handle }),
      /** info(handle) → metadata | null */
      info: (handle) => hostCall('remote.vault.info', { handle }),
      /** list() → [metadata] */
      list: () => hostCall('remote.vault.list', {}),
      /** generate({ kind: 'ed25519', label?, username?, handle? }) → { handle, publicKey, … } — the private key stays in the vault (version 3) */
      generate: (opts) => hostCall('remote.vault.generate', o(opts)),
    }),
    tmux: Object.freeze({
      /** list(target, { credential, windows? }) → [{ name, windows, attached, created, activity, attachable }] — needs a pinned host key (version 3);
       *  windows: true (version 9) → each also { id: '$n', windows: [{ id: '@n', index, name, active, panes, command }], windowCount } */
      list: (target, opts) => hostCall('remote.tmux.list', { ...o(opts), target: o(target) }, 60000),
      /** kill(target, { credential, session: { id: '$n', name, created }, window?: { id: '@n', index } }) → { killed: session|window, session, window, sessionEnded } (version 9) */
      kill: (target, opts) => hostCall('remote.tmux.kill', { ...o(opts), target: o(target) }, 60000),
    }),
    hostKeys: Object.freeze({
      /** pin({ targetId, alg, sha256 }) → { targetId, alg, sha256, source, pinnedBy, pinnedAt } (version 3) */
      pin: (opts) => hostCall('remote.hostKeys.pin', o(opts)),
      /** list() → [pin] */
      list: () => hostCall('remote.hostKeys.list', {}),
      /** remove(targetId) → { removed } — the next connection asks the person again */
      remove: (targetId) => hostCall('remote.hostKeys.remove', { targetId }),
      /** scan(target) → { alg, sha256, pinned, matches? } — the host key without logging in (version 9) */
      scan: (target) => hostCall('remote.hostKeys.scan', { target: o(target) }, 60000),
    }),
    /**
     * installKey(target, { credential?, login: { username?, password? }, account?: 'self'|'root', sudoPassword?, hostKey?: { confirm },
     *   restrictFrom?, replaceOwnKey?, keepPassword? }) → { ok, steps, account, user, path, from, fingerprint, hostKey, publicKey, line,
     *   credential, attemptsLeft, error?: { code, step } } — GateControl's key into authorized_keys of the device (version 9)
     */
    installKey: (target, opts) => hostCall('remote.installKey', { ...o(opts), target: o(target) }, 75000),
    /** testKey(target, { credential }) → { ok, steps, attemptsLeft, error? } — a login with the key only (version 9) */
    testKey: (target, opts) => hostCall('remote.testKey', { ...o(opts), target: o(target) }, 60000),
    /** removeKey(target, { credential }) → { removedRemote: true, found, path } | { removedRemote: false, reason } (version 9) */
    removeKey: (target, opts) => hostCall('remote.removeKey', { ...o(opts), target: o(target) }, 60000),
    coreKey: Object.freeze({
      /** info() → { allowed, fingerprint, next, rotating, reference: 'gc:server', lines: [{ targetId, kind, state, account, keys, error }] } (version 11) */
      info: () => hostCall('remote.coreKey.info', {}),
      /** lineFor(target, { account, actorId, restrictFrom? }) → { lines, line, from, comment, fingerprints, account, credential: 'gc:server' } — to copy, then testKey(target, { credential: 'gc:server' }) */
      lineFor: (target, opts) => hostCall('remote.coreKey.lineFor', { ...o(opts), target: o(target) }, 60000),
      /** adopt(target, { credential, actorId, kind?: 'target'|'agent', deviceId?, account? }) → { ok, credential: 'gc:server', account, from, fingerprints, error? } — from the device's own key, no password */
      adopt: (target, opts) => hostCall('remote.coreKey.adopt', { ...o(opts), target: o(target) }, 75000),
      /** update(target) → { targetId, kind, state, account, keys, error } — the renewal's step for this line now */
      update: (target) => hostCall('remote.coreKey.update', { target: o(target) }, 75000),
      /** agentKeys() → { allowed, keys: ['ssh-ed25519 AAAA…'], fingerprints, from: [hub], rotating } — what a Linux agent writes itself */
      agentKeys: () => hostCall('remote.coreKey.agentKeys', {}),
      /** report(target, { deviceId, account, applied: ['SHA256:…'], helper }) → { state, credential: 'gc:server' | null } — what the agent put in */
      report: (target, opts) => hostCall('remote.coreKey.report', { ...o(opts), target: o(target) }),
      /** forget(targetId) → { removed } — the entry of the core's list only */
      forget: (targetId) => hostCall('remote.coreKey.forget', { targetId }),
    }),
    gatewaySsh: Object.freeze({
      /** list() → { allowed, share, gateways: [{ peerId, name, mode, platform, user, online, setup: ok|open|update, canOpen, keyState, lastSession }] } (version 11) */
      list: () => hostCall('remote.gatewaySsh.list', {}),
      /** open({ peerId, user, record? }) → { ref, url, expiresAt, record, recordAvailable, confirm: 'page' } — a ticket of the core: GC.openSession(ref) asks for the confirmation */
      open: (opts) => hostCall('remote.gatewaySsh.open', o(opts), 30000),
      /** end({ ref, reason? }) → { ended, tickets } — a terminal opened with open() of this plugin; reason ended_by_plugin | access_revoked | device_blocked (version 14) */
      end: (opts) => hostCall('remote.gatewaySsh.end', o(opts)),
    }),
    enrollment: Object.freeze({
      /** create({ actorId, userId?, name? }) → { ticket, code, expiresAt, url } — a device code for the Linux agent, only for an administrator in a request (version 9) */
      create: (opts) => hostCall('remote.enrollment.create', o(opts)),
      /** status(ticket) → { state: waiting|redeemed|expired|revoked, peerId, peerName, vpnIp, handshakeAt, tokenDeviceId, platform, expiresAt } */
      status: (ticket) => hostCall('remote.enrollment.status', { ticket }),
      /** revoke(ticket) → { revoked, state } */
      revoke: (ticket) => hostCall('remote.enrollment.revoke', { ticket }),
      /** installer({ code, account?, name?, ssh?, tmux?, desktop?, open? }) → { url, wget, curl } | null — the one line that sets a Linux computer up (version 12) */
      installer: (opts) => hostCall('remote.enrollment.installer', o(opts)),
      /** agent() → { version, url, wget, curl } | null — the agent /agent.sh installs, and the line without a code: it updates a connected computer (version 17) */
      agent: () => hostCall('remote.enrollment.agent', {}),
    }),
    /** probe(target) → { online, responseTime, via: direct|gateway } */
    probe: (target) => hostCall('remote.probe', { target: o(target) }, 30000),
    /** wake(target with mac | watch: 'nw-<id>' (version 7, with { user }: an administrator in a request)) → { sent, via: gateway|server } */
    wake: (target, opts) => hostCall('remote.wake', { target: o(target), ...(opts && opts.user != null ? { user: opts.user } : {}) }, 30000),
    /** candidates({ user }) → { vpn, peers, gateways, routes } — only for an administrator in a request, never a MAC (version 7) */
    candidates: (opts) => hostCall('remote.candidates', o(opts), 30000),
    /** scan(target, ports[1…8]) → { via: direct|gateway, address, results: [{ port, open, responseTime, service }] } (version 7) */
    scan: (target, ports) => hostCall('remote.scan', { target: o(target), ports: Array.isArray(ports) ? ports : [] }, 30000),
    /** listener({ key, gateway: { peerId } | { poolId }, host, port, listenPort?: port | 'auto' (version 7) }) → { key, routeId, listenPort, gateway, lanHost, lanPort, enabled, shared, auto? } */
    listener: Object.freeze(listener),
    /** listeners() → [listener] */
    listeners: () => hostCall('remote.listeners', {}),
    /** gateways() → { gateways: [{ peerId, name, online }], pools: [{ poolId, name }] } — for listener(); feature-detect it */
    gateways: () => hostCall('remote.gateways', {}),
    /** hubAddress() → '10.8.0.1' — the server's VPN address, where guacd connects from (version 2) */
    hubAddress: () => hostCall('remote.hubAddress', {}),
    /** peerAddress(userId, deviceId) → VPN address | null of an app device of the person, only in a request of that person (version 2) */
    peerAddress: (userId, deviceId) => hostCall('remote.peerAddress', { userId, deviceId }),
    recordings: Object.freeze({
      /** available() → { available, reason } */
      available: () => hostCall('remote.recordings.available', {}),
      /** list({ targetId?, sessionId?, userId?, limit? }) → [{ id, sessionId, targetId, userId, protocol, format, status, bytes, durationSeconds, startedAt, endedAt, createdAt }] */
      list: (opts) => hostCall('remote.recordings.list', o(opts)),
      /** stream(id, { user }) → { ref, url, expiresAt, format } — a playback ticket for GC.openSession(ref), for that person */
      stream: (id, opts) => hostCall('remote.recordings.stream', { ...o(opts), id }),
      /** remove(id) → { removed } */
      remove: (id) => hostCall('remote.recordings.remove', { id }),
    }),
    /**
     * on('session', handler({ phase: start|end|abort|recording_viewed, sessionId, ref, targetId, userId, protocol, mode, engine, via, record, recordingId, startedAt, hostKey?, reason?, durationSeconds?, endedAt? })) → off()
     * on('gatewaySsh', handler({ changed: [{ peerId, name, enabled, mode, reason }] })) → off() (version 11)
     * on('coreKey', handler({ phase: created|started|finished|revoked|allowed|not_allowed, fingerprint, next, allowed })) → off() (version 11)
     */
    on: (name, handler) => {
      const list = name === 'session' ? remoteHandlers : (name === 'gatewaySsh' ? gatewaySshHandlers : (name === 'coreKey' ? coreKeyHandlers : null));
      if (!list || typeof handler !== 'function') throw new TypeError("gc.remote.on('session' | 'gatewaySsh' | 'coreKey', handler)");
      list.push(handler);
      return () => { const i = list.indexOf(handler); if (i >= 0) list.splice(i, 1); };
    },
  });
}

async function deliverRemoteList(list, what, ev) {
  const arg = Object.freeze({ ...(ev && typeof ev === 'object' ? ev : {}) });
  for (const fn of list.slice()) {
    try { await fn(arg); } catch (err) {
      send({ t: 'log', level: 'error', message: `gc.remote.on('${what}') handler failed: ` + String((err && (err.stack || err.message)) || err).slice(0, 900) });
    }
  }
  return { handled: list.length };
}

async function deliverRemoteSession(ev) {
  const arg = Object.freeze({ ...(ev && typeof ev === 'object' ? ev : {}) });
  for (const fn of remoteHandlers.slice()) {
    try { await fn(arg); } catch (err) {
      send({ t: 'log', level: 'error', message: 'gc.remote.on handler failed: ' + String((err && (err.stack || err.message)) || err).slice(0, 900) });
    }
  }
  return { handled: remoteHandlers.length };
}

async function deliverVpnDns(ev) {
  const arg = Object.freeze({ ...(ev && typeof ev === 'object' ? ev : {}) });
  for (const fn of vpnDnsHandlers.slice()) {
    try { await fn(arg); } catch (err) {
      send({ t: 'log', level: 'error', message: 'gc.vpnDns.on handler failed: ' + String((err && (err.stack || err.message)) || err).slice(0, 900) });
    }
  }
  return { handled: vpnDnsHandlers.length };
}

async function deliverPresence(ev) {
  const e = ev && typeof ev === 'object' ? ev : {};
  const arg = Object.freeze({ userId: e.userId, home: e.home === true ? true : (e.home === false ? false : null), since: e.since || null, source: e.source || 'wifi' });
  for (const fn of presenceHandlers.slice()) {
    try { await fn(arg); } catch (err) {
      send({ t: 'log', level: 'error', message: 'gc.homeNetwork.presence.on handler failed: ' + String((err && (err.stack || err.message)) || err).slice(0, 900) });
    }
  }
  return { handled: presenceHandlers.length };
}

async function deliverEdgeEvent(ev) {
  const e = ev && typeof ev === 'object' ? ev : {};
  const list = [...(edgeHandlers.get(e.name) || []), ...(String(e.name).startsWith('$') ? [] : (edgeHandlers.get('*') || []))];
  const arg = Object.freeze({ gatewayId: e.gatewayId, name: e.name, data: e.data === undefined ? null : e.data, at: e.at, seq: e.seq == null ? null : e.seq });
  for (const fn of list) {
    try { await fn(arg); } catch (err) {
      send({ t: 'log', level: 'error', message: `gc.edge.on(${e.name}) handler failed: ` + String((err && (err.stack || err.message)) || err).slice(0, 900) });
    }
  }
  return { handled: list.length };
}

// gc.places (permissions.places, docs/plugins.md "Meine Orte"): the places of the user profile. A plugin keeps the
// reference 'profile:<id>' only, never a copy; the hook placesChanged { userId, ids, deleted } says when to read again.
function makePlaces() {
  const o = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  return Object.freeze({
    /** the version of this interface (raised when methods or fields are added; 2: create, update, remove, search,
     *  reportUsage with count 0 for any place id) */
    version: 2,
    /** list({ userId, owner? }) → [place] — what userId may see: all own places (usedBy), of others "Alle" and, in one family, "Familie" (ownerId, ownerName) */
    list: (opts) => hostCall('places.list', { userId: o(opts).userId, owner: o(opts).owner == null ? null : o(opts).owner }),
    /** get({ userId, id }) → place | null — only when userId may see it */
    get: (opts) => hostCall('places.get', { userId: o(opts).userId, id: o(opts).id }),
    /** resolve('profile:<id>' | { ref, userId? }) → place | null — with userId only when that person may see it */
    resolve: (ref) => hostCall('places.resolve', typeof ref === 'string' ? { ref } : { ref: o(ref).ref, userId: o(ref).userId == null ? null : o(ref).userId }),
    /** markUsed({ userId, id }) → { id, lastUsedAt } — "zuletzt genutzt", own places only */
    markUsed: (opts) => hostCall('places.markUsed', { userId: o(opts).userId, id: o(opts).id }),
    /** reportUsage({ userId, id, kind, count }) → { usedBy } — "Genutzt von": how many `kind` this plugin keeps at the place (0 removes it) */
    reportUsage: (opts) => hostCall('places.reportUsage', { userId: o(opts).userId, id: o(opts).id, kind: o(opts).kind, count: o(opts).count }),
    /** importFor({ userId, places: [{ sourceRef, name, lat, lon, icon?, radiusM?, address?, visibility? }], source }) → { map: { [sourceRef]: { id, ref, created } }, skipped } — idempotent */
    importFor: (opts) => hostCall('places.importFor', { userId: o(opts).userId, places: o(opts).places, source: o(opts).source }),
    // ── since version 2 (docs/plugins.md "Meine Orte") ──
    /** create({ userId, place: { name, lat, lon, icon?, radiusM?, address?, visibility? } }) → place — for the owner userId; ERR_INVALID | ERR_DUPLICATE (err.field) | ERR_LIMIT */
    create: (opts) => hostCall('places.create', { userId: o(opts).userId, place: o(opts).place }),
    /** update({ userId, id, patch }) → place — the owner's place only (ERR_NOT_FOUND otherwise); the fields of create, each optional, lat and lon together */
    update: (opts) => hostCall('places.update', { userId: o(opts).userId, id: o(opts).id, patch: o(opts).patch }),
    /** remove({ userId, id, force? }) → { deleted: true, id } — the owner's place only; in use and no force → ERR_IN_USE (err.usedBy) */
    remove: (opts) => hostCall('places.remove', { userId: o(opts).userId, id: o(opts).id, force: o(opts).force === true }),
    /** search({ userId, q, near?, lang? }) → { results: [{ name, address, lat, lon, source, distanceM? }], attribution } — the server's address search */
    search: (opts) => hostCall('places.search', { userId: o(opts).userId, q: o(opts).q, near: o(opts).near == null ? null : o(opts).near, lang: o(opts).lang }),
  });
}

function makeGc(info) {
  const log = (level) => (...a) => send({ t: 'log', level, message: fmt(a) });
  const features = info.features && typeof info.features === 'object' ? info.features : {};
  /**
   * fetchImage(url, { maxBytes (≤ 5 MB, default 2 MB), timeoutMs (≤ 15000) }) → { status, mime, bytes (Buffer) } —
   * since 1.216.0, permissions.network.images: a picture of any public host, loaded by the host
   */
  const fetchImage = async (url, opts) => {
    const o = opts && typeof opts === 'object' ? opts : {};
    const r = await hostCall('http.fetchImage', { url: String(url), opts: { maxBytes: o.maxBytes, timeoutMs: o.timeoutMs } }, 30000);
    return { status: r.status, mime: r.mime, bytes: Buffer.from(String(r.bytesBase64 || ''), 'base64') };
  };
  return Object.freeze({
    // permissions.mail (since 1.216.0, docs/plugins.md "Mail"): IMAP sessions, SMTP, MIME, HTML cleaning, autoconfig
    ...(features.mail ? { mail: makeMail(features) } : {}),
    ...(features.edge ? { edge: makeEdge() } : {}),
    ...(features.homePresence || features.homeInternet ? { homeNetwork: makeHomeNetwork(features) } : {}),
    ...(features.homeCache ? { homeCache: makeHomeCache() } : {}),
    ...(features.print ? { print: makePrint() } : {}),
    ...(features.radio ? { radio: makeRadio() } : {}),
    ...(features.cameras ? { cameras: makeCameras() } : {}),
    ...(features.homeAlarm ? { homeAlarm: makeHomeAlarm() } : {}),
    ...(features.transcode ? { transcode: makeTranscode() } : {}),
    ...(features.vpnDns ? { vpnDns: makeVpnDns() } : {}),
    ...(features.bridges ? { bridges: makeBridges() } : {}),
    ...(features.remote ? { remote: makeRemote() } : {}),
    ...(features.places ? { places: makePlaces() } : {}),
    // device accounts of a gateway's MQTT broker (plugin.json edge.capabilities.mqtt): create(gatewayId,
    // { label, topics, name }) → { username, password (once), acl, label }; list(gatewayId); remove(gatewayId, username)
    ...(features.mqtt ? {
      mqtt: Object.freeze({
        accounts: Object.freeze({
          create: (gatewayId, opts) => hostCall('mqtt.accounts.create', { gatewayId, opts: opts && typeof opts === 'object' ? opts : {} }),
          list: (gatewayId) => hostCall('mqtt.accounts.list', { gatewayId }),
          remove: (gatewayId, username) => hostCall('mqtt.accounts.remove', { gatewayId, username }),
        }),
      }),
    } : {}),
    plugin: Object.freeze({ id: info.id, version: info.version, filesDir: info.filesDir }), // filesDir: the one writable folder
    log: Object.freeze({ debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') }),
    http: Object.freeze({
      /**
       * fetch(url, { method, headers, body | json | form | bodyBase64, binary, timeoutMs, redirect: 'manual'|'follow' })
       *   → { status, headers (set-cookie as a list), body | bodyBase64, url, redirects }
       * since 1.217.0 also bodyMedia: { mediaId, start, end, encoding: 'base64' } — a media file of the plugin as
       *   the body, streamed by the host (base64 into the one `json` value MEDIA_BASE64); waits up to timeoutMs (≤ 30 min)
       */
      fetch: (url, opts) => {
        const o = opts || {};
        const long = o.bodyMedia != null ? (Number.isFinite(o.timeoutMs) ? Math.max(1000, Math.min(30 * 60 * 1000, o.timeoutMs)) : 10 * 60 * 1000) + 15000 : undefined;
        return hostCall('http.fetch', { url: String(url), opts: o }, long);
      },
      /** the `json` value http.fetch replaces with the bodyMedia file in base64 (since 1.217.0; the feature test) */
      MEDIA_BASE64: '{{gc:media:base64}}',
      /**
       * websocket(url, { headers, protocols, timeoutMs }) → an open WebSocket to an internet host of
       * plugin.json (EventEmitter: message (string | Buffer), close (code, reason), error; send, close)
       */
      websocket: async (url, opts) => {
        const o = opts || {};
        return hostCall('ws.connect', { url: String(url), opts: { headers: o.headers, protocols: o.protocols, timeoutMs: o.timeoutMs } }, undefined, opened(PluginWebSocket, websockets));
      },
      ...(features.images ? { fetchImage } : {}),
    }),
    net: Object.freeze({
      /** Home-network targets an administrator assigned: [{ id, protocols, assigned: [{ index, label }] }] */
      targets: () => hostCall('targets.list', {}),
      /** fetchTarget(id, '/path', { index, method, headers, body | json | form, binary, timeoutMs, redirect }) — HTTP to an assigned target */
      fetchTarget: (id, path, opts) => hostCall('target.fetch', { target: String(id), index: opts && opts.index, path: String(path || '/'), opts: opts || {} }),
      /** tcpTarget(id, { index, port, timeoutMs }) → socket (EventEmitter: data, close, error, timeout; write/end/destroy/setTimeout) */
      tcpTarget: async (id, opts) => {
        const o = opts || {};
        return hostCall('target.tcp', { target: String(id), index: o.index, port: o.port, timeoutMs: o.timeoutMs }, undefined, opened(PluginSocket, sockets));
      },
      /** udpTarget(id, Buffer, { index, port, timeoutMs }) → [{ address, port, data }] answers of that target */
      udpTarget: async (id, data, opts) => {
        const o = opts || {};
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
        const list = await hostCall('target.udp', { target: String(id), index: o.index, port: o.port, dataBase64: buf.toString('base64'), timeoutMs: o.timeoutMs });
        return list.map((x) => ({ address: x.address, port: x.port, data: Buffer.from(x.dataBase64, 'base64') }));
      },
      /**
       * uploadTarget(id, '/path', { index, method: 'POST'|'PUT', query, headers, form: { fields, file: { field, mediaId, name, mime } },
       *   mediaFrom: { plugin, mediaId }, timeoutMs (≤ 30 min), binary }) — since 1.193.0: a multipart/form-data upload of a media
       *   file to an assigned target, streamed by the host → like fetchTarget
       */
      uploadTarget: (id, path, opts) => {
        const o = opts && typeof opts === 'object' ? opts : {};
        const t = Number.isFinite(o.timeoutMs) ? Math.min(o.timeoutMs, 30 * 60 * 1000) : 10 * 60 * 1000;
        return hostCall('target.upload', { target: String(id), index: o.index, path: String(path || '/'), opts: o }, t + 10000);
      },
      /** discover(Buffer, { ports, timeoutMs, maxResponses, repeat }) → [{ address, port, data }] (localDiscovery, granted by an administrator) */
      discover: async (data, opts) => {
        const o = opts || {};
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
        const list = await hostCall('discover', { dataBase64: buf.toString('base64'), ports: o.ports, timeoutMs: o.timeoutMs, maxResponses: o.maxResponses, repeat: o.repeat });
        return list.map((x) => ({ address: x.address, port: x.port, data: Buffer.from(x.dataBase64, 'base64') }));
      },
    }),
    storage: Object.freeze({
      get: (key) => hostCall('storage.get', { key }),
      set: (key, value) => hostCall('storage.set', { key, value }),
      delete: (key) => hostCall('storage.delete', { key }),
      list: (prefix) => hostCall('storage.list', { prefix }),
    }),
    db: Object.freeze({
      query: (sql, params) => hostCall('db.query', { sql, params, mode: 'all' }),
      get: (sql, params) => hostCall('db.query', { sql, params, mode: 'get' }),
      run: (sql, params) => hostCall('db.query', { sql, params, mode: 'run' }),
      exec: (sql) => hostCall('db.exec', { sql }),
    }),
    settings: Object.freeze({
      get: (key) => hostCall('settings.get', { key }),
      all: () => hostCall('settings.all', {}),
      set: (key, value) => hostCall('settings.set', { key, value }),
      /** setSecret(key, string|null): a value of the plugin's own, stored encrypted with the server key (never shown in the UI) */
      setSecret: (key, value) => hostCall('settings.setSecret', { key, value: value == null ? null : String(value) }),
    }),
    // gc.users (permissions.users): avatarUrl only where the viewer may see the picture (avatarVisibility; without a
    // viewer only 'all'); unmasked: true for a plugin that applies avatarVisibility itself to each reader
    users: Object.freeze({
      list: (opts) => hostCall('users.list', { viewer: opts && opts.viewer != null ? opts.viewer : null, unmasked: !!(opts && opts.unmasked === true) }),
      get: (id, opts) => hostCall('users.get', { id, viewer: opts && opts.viewer != null ? opts.viewer : null, unmasked: !!(opts && opts.unmasked === true) }),
      /** setAvatarVisibility(userId, 'all' | 'contacts' | 'family' | 'self') → { level } — only for the person of a changing request in flight */
      setAvatarVisibility: (userId, level) => hostCall('users.setAvatarVisibility', { userId, level }),
      /** adoptAvatarVisibility(userId, level) → { adopted, level } — one-time takeover: a narrower level, only while nothing is chosen */
      adoptAvatarVisibility: (userId, level) => hostCall('users.adoptAvatarVisibility', { userId, level }),
    }),
    // permissions.profile (docs/plugins.md "Profile"): the fields of the user profile the plugin asked for
    profile: Object.freeze({
      /** get(userId, { viewer? }) → { userId, firstName?, lastName?, about?, birthday?, phones? } | null — only what that viewer may see */
      get: (userId, opts) => hostCall('profile.get', { id: userId, viewer: opts && opts.viewer != null ? opts.viewer : null }),
    }),
    /** permissions.kiosk: allow(userId, true|false) marks a user as a kiosk user; list() → [userId] */
    kiosk: Object.freeze({
      allow: (userId, allowed) => hostCall('kiosk.allow', { userId, allowed }),
      list: () => hostCall('kiosk.list', {}),
    }),
    /**
     * permissions.actions: quick actions of the other plugins for one user —
     * list({ userId, lang, interactive?, withWidget? }) → [{ actionId: '<plugin>/<id>', plugin, pluginName, id, label, title, subtitle, icon,
     *   kind, state, needsConfirm, confirmWhen, verbs, targets, device, widget? }]
     *   (widget { value, unit, label, badge, readings, state, status } | null only with withWidget: true);
     * get({ userId, actionId | plugin + id, lang, interactive?, withWidget? }) → one such entry or null (asks only that plugin);
     * run({ userId, actionId | plugin + id, params?: { state }, lang, state?, via?, interactive? })
     *   → { ok, message, state, unchanged, result?, code?, error? } (runs as that user;
     * state 'on'|'off': the state a toggle should end in; interactive: true — a person pressed
     * the button for this action in this plugin just now, needs permissions.actions { interactive: true })
     */
    actions: Object.freeze({
      list: (opts) => {
        const o = opts && typeof opts === 'object' ? opts : {};
        return hostCall('actions.list', { userId: o.userId, lang: o.lang, interactive: o.interactive, withWidget: o.withWidget });
      },
      get: (opts) => {
        const o = opts && typeof opts === 'object' ? opts : {};
        return hostCall('actions.get', { userId: o.userId, actionId: o.actionId, plugin: o.plugin, id: o.id, lang: o.lang, interactive: o.interactive, withWidget: o.withWidget });
      },
      run: (opts) => {
        const o = opts && typeof opts === 'object' ? opts : {};
        return hostCall('actions.run', { userId: o.userId, actionId: o.actionId, plugin: o.plugin, id: o.id, params: o.params, lang: o.lang, state: o.state, via: o.via, interactive: o.interactive });
      },
      // how an action that answered { pending: true } to another plugin's run ended (since 1.391.0): runId of runQuickAction,
      // result 'ok' | 'failed' | 'unknown', message? → { accepted }
      report: (opts) => {
        const o = opts && typeof opts === 'object' ? opts : {};
        return hostCall('actions.report', { runId: o.runId, result: o.result, message: o.message });
      },
    }),
    /**
     * notify(message, { severity }) or notify({ topic, title, body, priority, users, devices, silent, collapseKey, ttl, data, image })
     * — image { data, mime } or { mediaId }; devices / silent (since 1.193.0, permissions.devices)
     */
    notify: Object.freeze(Object.assign((message, opts) => (message && typeof message === 'object' && !Array.isArray(message)
      ? hostCall('notify', { notification: message })
      : hostCall('notify', { message: String(message), opts: opts || {} })), {
      /**
       * permissions.notifySink (since 1.191.0): where a person's notifications appear —
       * get({ userId, lang }) → like GET /api/v1/me/notify/routes; set({ userId, topic, dest }) → like the PUT
       */
      routes: Object.freeze({
        get: (opts) => { const o = opts && typeof opts === 'object' ? opts : {}; return hostCall('notify.routes.get', { userId: o.userId, lang: o.lang }); },
        set: (opts) => { const o = opts && typeof opts === 'object' ? opts : {}; return hostCall('notify.routes.set', { userId: o.userId, topic: o.topic, dest: o.dest }); },
      }),
    })),
    // status() → { required, licensed, state, expiresAt }; since 1.206.0 info() → { required, valid, state,
    // expiresAt, source, tier, seats: { total, family, business, included, extra } | null } and refresh()
    // (fetch the licence now, e.g. after "Personen hinzubuchen"; at most once a minute) → { refreshed, …info }
    license: Object.freeze({
      status: () => hostCall('license.status', {}),
      info: () => hostCall('license.info', {}),
      refresh: () => hostCall('license.refresh', {}),
    }),
    /**
     * plugin.json `media`: files the users uploaded (PUT …/plugins/<id>/media, GC.upload) or the
     * plugin fetched — info(id) → { mediaId, mime, bytes, sha256, owner, createdAt, claimed, name } | null;
     * claim(id) keeps a new file (else removed after 24 h); delete(id) → boolean; usage() → { bytes,
     * count, quota, maxBytes, types, uploads }; url(id, { user, ttlS }) → '/plugin-media/<token>' for
     * frames; fetch(url, { headers, timeoutMs, mime, name, maxBytes }) → { mediaId, mime, bytes, name }
     * (since 1.190.0: a file from the internet, checked like http.fetch, unclaimed, no owner)
     */
    media: Object.freeze({
      info: (id) => hostCall('media.info', { id }),
      // since 1.204.0: claim(id, { area, path }) for plugins with media.areas
      claim: (id, opts) => hostCall('media.claim', opts == null ? { id } : { id, opts }),
      // since 1.204.1 (media.areas): move(id, { path, area }) → info; version(id) keeps the file as a version of its path → info;
      // since 1.207.0 move(versionId, { path }) restores a version, move(id, { path: null }) takes a file off its path
      move: (id, opts) => hostCall('media.move', { id, opts: opts == null ? {} : opts }),
      version: (id) => hostCall('media.version', { id }),
      restore: (id, from) => hostCall('media.restore', { id, from }, 32 * 60 * 1000),
      areas: Object.freeze({
        ensure: (area, opts) => hostCall('media.areas.ensure', { area, opts: opts == null ? {} : opts }),
        info: (area) => hostCall('media.areas.info', { area }),
        list: () => hostCall('media.areas.list', {}),
        remove: (area) => hostCall('media.areas.remove', { area }),
        // since 1.204.1: scan(area) looks for changes made on the target now; changes(area, { since, limit }) reads the journal
        scan: (area) => hostCall('media.areas.scan', { area }),
        changes: (area, opts) => hostCall('media.areas.changes', { area, opts: opts == null ? {} : opts }),
      }),
      delete: (id) => hostCall('media.delete', { id }),
      usage: () => hostCall('media.usage', {}),
      url: (id, opts) => { const o = opts && typeof opts === 'object' ? opts : {}; return hostCall('media.url', { id, user: o.user, ttlS: o.ttlS }); },
      // since 1.208.0 (media.previews): previews(ids, { user, ttlS }) → { <id>: null | { ready, source, url, appUrl } };
      // since 1.210.0 { previewOnly: true }: URLs that open the preview only, never the file
      previews: (ids, opts) => {
        const o = opts && typeof opts === 'object' ? opts : {};
        return hostCall('media.previews', { ids: Array.isArray(ids) ? ids : [], user: o.user, ttlS: o.ttlS, previewOnly: o.previewOnly });
      },
      fetch: (url, opts) => {
        const o = opts && typeof opts === 'object' ? opts : {};
        return hostCall('media.fetch', { url: String(url), opts: { headers: o.headers, timeoutMs: o.timeoutMs, mime: o.mime, name: o.name, maxBytes: o.maxBytes } });
      },
      /**
       * handOver(id, { toPlugin, user }) → { mediaId, mime, bytes, name } — since 1.193.0: a new, unclaimed file of another
       * plugin (it must list one of that plugin's services in permissions.services)
       */
      handOver: (id, opts) => {
        const o = opts && typeof opts === 'object' ? opts : {};
        return hostCall('media.handOver', { id, toPlugin: o.toPlugin, user: o.user }, 11 * 60 * 1000);
      },
      /**
       * copy(id, { area, path, claim, user }) → { id, mediaId, size, bytes, sha256, mime, name, area, path, claimed, method } —
       * since 1.215.0: a new, independent file of this plugin with the same bytes, copied on the server (on the storage
       * target itself where it can); unclaimed unless claim: true
       */
      copy: (id, opts) => hostCall('media.copy', { id, opts: opts == null ? {} : opts }, 32 * 60 * 1000),
    }),
    /**
     * permissions.publicLinks (since 1.193.0, only while an administrator allows them):
     * create({ title, note, files: [{ mediaId, name }], expiresAt, maxDownloads, pin, ownerUserId }) → { token, url, expiresAt };
     * list({ ownerUserId }) → [link]; get(token) → link | null; revoke(token) → boolean.
     * Since 1.205.0 create also takes kind ('files' | 'folder' | 'upload'), mode ('view' | 'download'),
     * area + path (folder / upload), expiresAt null (when allowed), maxFiles / maxBytes / types (upload);
     * events(token, { limit, before }) → the log; uploads(token) → the files that came in
     */
    publicLinks: Object.freeze({
      create: (opts) => hostCall('publicLinks.create', opts && typeof opts === 'object' ? opts : {}),
      list: (opts) => { const o = opts && typeof opts === 'object' ? opts : {}; return hostCall('publicLinks.list', { ownerUserId: o.ownerUserId }); },
      get: (token) => hostCall('publicLinks.get', { token }),
      revoke: (token) => hostCall('publicLinks.revoke', { token }),
      events: (token, opts) => { const o = opts && typeof opts === 'object' ? opts : {}; return hostCall('publicLinks.events', { token, limit: o.limit, before: o.before }); },
      uploads: (token) => hostCall('publicLinks.uploads', { token }),
    }),
    /**
     * permissions.ai (since 1.214.0, docs/plugins.md "AI requests"): the AI provider set up in GateControl.
     * available({ capability }) → boolean (asks no provider); status() → { available, mediaAllowed, capabilities, budgetLeftCents,
     * recipients: [{ name, local }] };
     * extract({ task, user, instructions, input: [{ type: 'text', label, text } | { type: 'media', mediaId }], schema,
     * maxOutputTokens, timeoutMs }) → { ok, data, provider, model, usage: { inputTokens, outputTokens, costCents }, fallback };
     * generate({ task, user, instructions, input, maxOutputTokens, timeoutMs }) → { ok, text, provider, model, usage, fallback }
     */
    ai: Object.freeze({
      available: (opts) => { const o = opts && typeof opts === 'object' ? opts : {}; return hostCall('ai.available', { capability: o.capability }); },
      status: () => hostCall('ai.status', {}),
      extract: (opts) => hostCall('ai.extract', opts && typeof opts === 'object' ? opts : {}, aiTimeout(opts)),
      generate: (opts) => hostCall('ai.generate', opts && typeof opts === 'object' ? opts : {}, aiTimeout(opts)),
    }),
    /**
     * permissions.publicEndpoints (since 1.211.0): requests without a session under /plugin-public/<id>/…, each with
     * a token of token({ user, path, ttlS, data }) → { token, url, expiresAt }; base() → { url } of the prefix
     * (null without GC_BASE_URL). The hook publicRequest answers them.
     */
    publicEndpoints: Object.freeze({
      token: (opts) => hostCall('publicEndpoints.token', opts && typeof opts === 'object' ? opts : {}),
      base: () => hostCall('publicEndpoints.base', {}),
    }),
    /** permissions.devices (since 1.193.0): list({ userId }) → [{ id, name, platform, clientType, appVersion, online, lastSeen, via }] */
    devices: Object.freeze({
      list: (opts) => { const o = opts && typeof opts === 'object' ? opts : {}; return hostCall('devices.list', { userId: o.userId }); },
    }),
    /**
     * permissions.cloudImport: Google Drive / OneDrive of a person (docs/plugins.md "Cloud import") —
     * available() → { google, microsoft }; connectUrl({ user, provider, returnTo }) → { url };
     * connections({ user }) → [{ id, provider, account, connectedAt }]; disconnect({ user, connection }) → boolean;
     * list({ user, connection, folderId, cursor }) → { items: [{ id, name, isDir, size, mime, modifiedAt }], next };
     * import({ user, connection, fileId }) → { mediaId, name, size, mime, modifiedAt } (unclaimed, like gc.media.fetch)
     */
    cloud: Object.freeze({
      available: () => hostCall('cloud.available', {}),
      connectUrl: (opts) => { const o = opts && typeof opts === 'object' ? opts : {}; return hostCall('cloud.connectUrl', { user: o.user, provider: o.provider, returnTo: o.returnTo }); },
      connections: (opts) => { const o = opts && typeof opts === 'object' ? opts : {}; return hostCall('cloud.connections', { user: o.user }); },
      disconnect: (opts) => { const o = opts && typeof opts === 'object' ? opts : {}; return hostCall('cloud.disconnect', { user: o.user, connection: o.connection }); },
      list: (opts) => {
        const o = opts && typeof opts === 'object' ? opts : {};
        return hostCall('cloud.list', { user: o.user, connection: o.connection, folderId: o.folderId, cursor: o.cursor });
      },
      import: (opts) => {
        const o = opts && typeof opts === 'object' ? opts : {};
        return hostCall('cloud.import', { user: o.user, connection: o.connection, fileId: o.fileId }, 32 * 60 * 1000);
      },
    }),
    /**
     * permissions.groups ("read" | "manage"): person groups of GateControl —
     * list({ userId, kind, includeInherited, includeArchived }) → [{ id, name, path, kind, role?, direct?, source, archived, … }];
     * get(id) → group | null; members(id, { nested, roles }) → [{ userId, name, role, direct, source, groupId, enabled }];
     * isMember(userId, groupId, { nested }) → boolean; leadersOf(userId, { groupId }) → [{ userId, name, role, groupId }];
     * "manage" only: ensure({ key, name, kind, parentKey, members: [{ userId, role }] }) → the plugin's own group
     * (+ created, added, removed, changed); remove(key) → boolean
     */
    groups: Object.freeze({
      list: (opts) => {
        const o = opts && typeof opts === 'object' ? opts : {};
        return hostCall('groups.list', { userId: o.userId, kind: o.kind, includeInherited: o.includeInherited, includeArchived: o.includeArchived });
      },
      get: (id) => hostCall('groups.get', { id }),
      members: (id, opts) => { const o = opts && typeof opts === 'object' ? opts : {}; return hostCall('groups.members', { id, nested: o.nested, roles: o.roles }); },
      isMember: (userId, groupId, opts) => { const o = opts && typeof opts === 'object' ? opts : {}; return hostCall('groups.isMember', { userId, groupId, nested: o.nested }); },
      leadersOf: (userId, opts) => { const o = opts && typeof opts === 'object' ? opts : {}; return hostCall('groups.leadersOf', { userId, groupId: o.groupId }); },
      ensure: (spec) => {
        const o = spec && typeof spec === 'object' ? spec : {};
        return hostCall('groups.ensure', { key: o.key, name: o.name, kind: o.kind, parentKey: o.parentKey, members: o.members });
      },
      remove: (key) => hostCall('groups.remove', { key }, 50000),
    }),
    /** permissions.events: emit({ users: [ids], type, data }) → { delivered } — realtime, not stored */
    events: Object.freeze({
      emit: (opts) => { const o = opts && typeof opts === 'object' ? opts : {}; return hostCall('events.emit', { users: o.users, type: o.type, data: o.data }); },
    }),
    /**
     * permissions.services: call({ plugin, service, userId, payload }) → the providing plugin's answer;
     * available(plugin, service) (or ({ plugin, service })) → boolean: would call() reach the provider
     * now — not run, not counted in the budget
     */
    services: Object.freeze({
      call: (opts) => { const o = opts && typeof opts === 'object' ? opts : {}; return hostCall('services.call', { plugin: o.plugin, service: o.service, userId: o.userId, payload: o.payload }); },
      available: (pluginId, service) => {
        const o = pluginId && typeof pluginId === 'object' ? pluginId : { plugin: pluginId, service };
        return hostCall('services.available', { plugin: o.plugin, service: o.service });
      },
    }),
  });
}

let plugin = null;
let gc = null;
let tickRunning = false; // a background tick is running (see call "tick")

async function handleCall(method, payload) {
  if (!plugin) throw new Error('plugin not loaded');
  switch (method) {
    case 'request':
      if (typeof plugin.request !== 'function') return { status: 404, json: { ok: false, error: 'not_found' } };
      return plugin.request(payload, gc);
    case 'render':
      if (typeof plugin.render !== 'function') return { html: '' };
      return plugin.render(payload, gc);
    case 'tick':
      // one tick at a time: a tick the host gave up on (timeout) may still be
      // running here — the next one is skipped until it ends
      if (typeof plugin.tick !== 'function') return {};
      if (tickRunning) return { skipped: true };
      tickRunning = true;
      try { await plugin.tick(gc); } finally { tickRunning = false; }
      return {};
    case 'settingsChanged':
      if (typeof plugin.settingsChanged === 'function') await plugin.settingsChanged(payload, gc);
      return {};
    case 'settingsStatus':
      // optional (since 1.185.0): status lines of the settings form, e.g. an account's sign-in
      return typeof plugin.settingsStatus === 'function' ? plugin.settingsStatus(payload, gc) : [];
    case 'portalVisible':
      // optional: hide the portal tab / a section (payload.section) for viewers with nothing to see
      if (typeof plugin.portalVisible !== 'function') return { visible: true };
      return { visible: (await plugin.portalVisible(payload, gc)) !== false };
    case 'appVisible':
      // optional: hide the app tab (ui.app) for a viewer; payload = the viewer itself
      if (typeof plugin.appVisible !== 'function') return { visible: true };
      return { visible: (await plugin.appVisible(payload, gc)) !== false };
    case 'portalTiles':
      // optional: declarative Start-tab tiles for the viewer (rendered by the host)
      return typeof plugin.portalTiles === 'function' ? plugin.portalTiles(payload, gc) : [];
    case 'portalSearch':
      // optional: declarative portal search results for the viewer
      return typeof plugin.portalSearch === 'function' ? plugin.portalSearch(payload, gc) : [];
    case 'quickActions':
      // optional: declarative quick actions of the apps for the viewer (shortcuts, tiles, widget)
      return typeof plugin.quickActions === 'function' ? plugin.quickActions(payload, gc) : [];
    case 'runQuickAction':
      // runs one of the actions quickActions listed for that viewer (the host checked the id)
      if (typeof plugin.runQuickAction !== 'function') throw new Error('this plugin has no quick actions');
      return plugin.runQuickAction(payload, gc);
    case 'actionResult':
      // optional: how an action this plugin ran with gc.actions.run ended, when the run answered `pending`
      // ({ runId, plugin, id, userId, result, message, at }); may come twice, the answer is ignored
      if (typeof plugin.actionResult === 'function') await plugin.actionResult(payload, gc);
      return {};
    case 'notifyAction':
      // optional: a person pressed a `callback` button of one of this plugin's pushes
      // ({ userId, notificationId, action, data }); called once per push and button, the answer is ignored
      if (typeof plugin.notifyAction === 'function') await plugin.notifyAction(payload, gc);
      return {};
    case 'mediaAccess':
      // optional (plugin.json `media`): may payload.user see media payload.mediaId? No hook → null
      // (the host then allows the uploader only)
      if (typeof plugin.mediaAccess !== 'function') return { allowed: null };
      return { allowed: (await plugin.mediaAccess(payload, gc)) === true };
    case 'deliverNotice':
      // optional (permissions.notifySink, since 1.191.0): notifications people route into chats
      // → { covered: [userIds] } (who got it in a chat; everyone else gets the inbox delivery)
      if (typeof plugin.deliverNotice !== 'function') return { covered: [] };
      return plugin.deliverNotice(payload, gc);
    case 'ensureNoticeChat':
      // optional (permissions.notifySink, since 1.192.0): a person chose "own chat" for a topic — the chat
      // of that source now ({ user, source, sourceLabel, lang }) → { conversationId, created } (null: none)
      if (typeof plugin.ensureNoticeChat !== 'function') return { chat: null };
      return { chat: (await plugin.ensureNoticeChat(payload, gc)) || null };
    case 'mayRouteToFamily':
      // optional (permissions.notifySink): may payload.user send topics to the family chat? No hook → no
      if (typeof plugin.mayRouteToFamily !== 'function') return { allowed: false };
      return { allowed: (await plugin.mayRouteToFamily(payload, gc)) === true };
    case 'publicLinkEvent':
      // optional (permissions.publicLinks, since 1.193.0): { token, event: 'download'|'locked'|'expired', … }; the answer is ignored
      if (typeof plugin.publicLinkEvent === 'function') await plugin.publicLinkEvent(payload, gc);
      return {};
    case 'publicRequest':
      // optional (permissions.publicEndpoints, since 1.211.0): a request with one of the plugin's tokens —
      // { method, path, query, headers, user, token, body, url, originalUrl } → { status, headers, json | text | media | form }
      if (typeof plugin.publicRequest !== 'function') return { status: 404, text: 'not found' };
      return plugin.publicRequest(payload, gc);
    case 'mediaScanned':
      // optional (media, since 1.222.0): the virus scan changed a file after its upload answered —
      // { mediaId, state, blocked, finding } (docs/feature-malware-scan-contract.md). Answer ignored
      if (typeof plugin.mediaScanned === 'function') await plugin.mediaScanned(payload, gc);
      return {};
    case 'bridgeEvents':
      // optional (permissions.bridges, gc.bridges version 3): the bridges delivered something — { pending, ephemeral: [typing /
      // receipt events, never stored] }; fetch the rest with gc.bridges.events.pull / ack. Answer ignored
      if (typeof plugin.bridgeEvents === 'function') await plugin.bridgeEvents(payload, gc);
      return {};
    case 'mediaChanged':
      // optional (media.areas, since 1.204.1): files changed on a storage target were taken in —
      // { area, seq, count }; read them with gc.media.areas.changes(area, { since }). Answer ignored
      if (typeof plugin.mediaChanged === 'function') await plugin.mediaChanged(payload, gc);
      return {};
    case 'profileChanged':
      // optional (permissions.users, the user profile): { userId, fields } — never a value; fetch again what you show. Answer ignored
      if (typeof plugin.profileChanged === 'function') await plugin.profileChanged(payload, gc);
      return {};
    case 'placesChanged':
      // optional (permissions.places, "Meine Orte"): { userId, ids, deleted } — never a value; read them again
      // with gc.places (deleted: the ids are gone — drop the references or ask the person). Answer ignored
      if (typeof plugin.placesChanged === 'function') await plugin.placesChanged(payload, gc);
      return {};
    case 'myData':
      // optional (permissions.users, "Meine Daten herunterladen"): { userId } → { data } — this plugin's part of the
      // person's export (JSON, ≤ 256 KB; null = nothing). Called while that person downloads, ≤ 5 s
      return { data: typeof plugin.myData === 'function' ? ((await plugin.myData(payload, gc)) ?? null) : null };
    case 'groupsChanged':
      // optional (permissions.groups): { changes: [{ type, groupId, userId?, role?, reason? }] }, batched ≤ 1×/s; answer ignored
      if (typeof plugin.groupsChanged === 'function') await plugin.groupsChanged(payload, gc);
      return {};
    case 'devicesChanged':
      // optional (permissions.devices, since 1.322.0): { removed: [...], added: [...] } — entries { id, userId, name, platform,
      // clientType, reason }, batched ≤ 1×/s; answer ignored
      if (typeof plugin.devicesChanged === 'function') await plugin.devicesChanged(payload, gc);
      return {};
    case 'groupUsage':
      // optional (permissions.groups): what the plugin keeps for payload.groupId → [{ kind, label, onDelete }]
      return typeof plugin.groupUsage === 'function' ? plugin.groupUsage(payload, gc) : [];
    case 'groupDeleting':
      // optional (permissions.groups): { groupId, successorUserId } — clean up before the group goes (≤ 30 s)
      if (typeof plugin.groupDeleting === 'function') await plugin.groupDeleting(payload, gc);
      return {};
    case 'service':
      // a service of services.provides called by another plugin (gc.services.call): { name, caller, user, payload }
      if (typeof plugin.service !== 'function') throw new Error('this plugin offers no services');
      return { result: await plugin.service(payload, gc) };
    case 'homePresence':
      // a person's presence over the home network changed (gc.homeNetwork.presence.on) — answer ignored
      return deliverPresence(payload);
    case 'cameraEvent':
      // an event of a camera in the home network (gc.cameras.on) — answer ignored
      return deliverCameraEvent(payload);
    case 'homeAlarm':
      // a transition of the WLAN-Wächter: raised / cleared (gc.homeAlarm.on) — answer ignored
      return deliverHomeAlarm(payload);
    case 'transcodeChanged':
      // a report of the service umwandeln on a gateway (gc.transcode.on) — answer ignored
      return deliverTranscode(payload);
    case 'vpnDns':
      // the DNS protection fell back / answers again / was suspended / switched on again (gc.vpnDns.on) — answer ignored
      return deliverVpnDns(payload);
    case 'edgeEvent':
      // an event of the plugin's edge part on a gateway (gc.edge.on) — answered after the handlers ran
      return deliverEdgeEvent(payload);
    case 'remoteSession':
      // a session of gc.remote started / ended / was aborted (gc.remote.on('session')) — answer ignored
      return deliverRemoteSession(payload);
    case 'gatewaySshChanged':
      // gateways with „Fernwartung per SSH“ changed (gc.remote.on('gatewaySsh'), version 11) — answer ignored
      return deliverRemoteList(gatewaySshHandlers, 'gatewaySsh', payload);
    case 'coreKeyChanged':
      // the GateControl SSH key changed (gc.remote.on('coreKey'), version 11) — answer ignored
      return deliverRemoteList(coreKeyHandlers, 'coreKey', payload);
    case 'clientFacade':
      // optional (permissions.remote, the plugin of the dataset remote after the take-over): answer the old app API
      // /api/v1/client/rdp* — { op, id, query, body, user, ip } → { handled: false } | { status, body, credential? } | { guac }
      if (typeof plugin.clientFacade !== 'function') return { handled: false };
      return (await plugin.clientFacade(payload, gc)) || { handled: false };
    case 'connectFromGateway': {
      // optional (homeTargets, since 1.351.0): "Im Smart Home einbinden" on a GateControl gateway assigned a route to
      // the plugin's target — { target, index, name, unlocked } → { ok, gateway?, counts?, code? }. Without the hook
      // { supported: false }: the host then asks the administrator to connect in the plugin (feature test of the host)
      if (typeof plugin.connectFromGateway !== 'function') return { supported: false };
      const out = await plugin.connectFromGateway(payload, gc);
      return Object.assign({}, out && typeof out === 'object' ? out : { ok: false }, { supported: true });
    }
    case 'assistantAction':
      // optional (assistantActions in plugin.json, docs/feature-ki-assistent-einrichten.md): the plugin's part of an action an
      // administrator approved — { action, call: prepare|begin|state|end, params, user, lang, ticket?, reason? }
      if (typeof plugin.assistantAction !== 'function') throw new Error('this plugin offers no action');
      return plugin.assistantAction(payload, gc);
    case 'legacyImport':
      // built-in data handed over once by the host (first-party plugins only, src/services/plugins/legacy.js)
      if (typeof plugin.legacyImport !== 'function') throw new Error('this plugin cannot import built-in data');
      return plugin.legacyImport(payload, gc);
    default:
      throw new Error('unknown method');
  }
}

function safeValue(v) {
  // only plain JSON crosses the channel
  try { return v === undefined ? null : JSON.parse(JSON.stringify(v)); } catch { return null; }
}

async function init(info) {
  lockdown();
  gc = makeGc(info);
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    // eslint-disable-next-line no-console
    console[level] = (...a) => send({ t: 'log', level: level === 'log' ? 'info' : level, message: fmt(a) });
  }
  let mod = require(info.entry);
  if (mod && mod.__esModule && mod.default) mod = mod.default;
  if (typeof mod === 'function') mod = await mod(gc);
  plugin = mod && typeof mod === 'object' ? mod : {};
  if (typeof plugin.start === 'function') await plugin.start(gc);
  send({ t: 'ready' });
}

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'init') {
    init(msg.plugin).catch((e) => {
      send({ t: 'fatal', error: String((e && (e.stack || e.message)) || e).slice(0, 2000) });
      setTimeout(() => process.exit(1), 50);
    });
    return;
  }
  if (msg.t === 'hostResult') {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.value);
    else {
      p.reject(Object.assign(new Error(msg.error || 'host call failed'), { code: msg.code || undefined }, Number.isInteger(msg.status) ? { status: msg.status } : {},
        typeof msg.serverText === 'string' ? { serverText: msg.serverText } : {},
        // gc.mail: the server's response code ('UNAVAILABLE', '454'), never its text
        typeof msg.responseCode === 'string' ? { responseCode: msg.responseCode } : {},
        // why (gc.print ERR_PRINT_FORMAT: file_type | damaged | printer | gateway_update | convert_off | office_off | office_missing)
        typeof msg.reason === 'string' ? { reason: msg.reason } : {},
        // gc.places version 2: the field of ERR_INVALID / ERR_DUPLICATE, "Genutzt von" of ERR_IN_USE
        typeof msg.field === 'string' ? { field: msg.field } : {},
        Array.isArray(msg.usedBy) ? { usedBy: msg.usedBy } : {},
        Number.isSafeInteger(msg.retryAfterS) ? { retryAfterS: msg.retryAfterS } : {}));
    }
    return;
  }
  if (msg.t === 'call') {
    Promise.resolve()
      .then(() => handleCall(msg.method, msg.payload))
      .then((v) => send({ t: 'result', id: msg.id, ok: true, value: safeValue(v) }),
        (e) => send({ t: 'result', id: msg.id, ok: false, error: String((e && e.message) || e).slice(0, 500) }));
    return;
  }
  if (msg.t === 'sock') { onSocketEvent(msg); return; }
  if (msg.t === 'ws') { onWebSocketEvent(msg); return; }
  if (msg.t === 'mail') { onMailEvent(msg); return; }
  if (msg.t === 'ping') { send({ t: 'pong', id: msg.id }); return; }
  if (msg.t === 'stop') {
    Promise.resolve()
      .then(() => (plugin && typeof plugin.stop === 'function' ? plugin.stop(gc) : null))
      .catch(() => {})
      .then(() => process.exit(0));
  }
});

process.on('uncaughtException', (e) => {
  send({ t: 'log', level: 'error', message: 'uncaught: ' + String((e && (e.stack || e.message)) || e).slice(0, 900) });
  setTimeout(() => process.exit(1), 20);
});
process.on('unhandledRejection', (e) => {
  send({ t: 'log', level: 'error', message: 'unhandled rejection: ' + String((e && (e.stack || e.message)) || e).slice(0, 900) });
});
process.on('disconnect', () => process.exit(0));
