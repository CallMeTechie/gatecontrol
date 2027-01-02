'use strict';

// The host API a plugin process calls over IPC (gc.* in child/bootstrap.js).
// Every call is checked against the plugin's plugin.json permissions here —
// the plugin process itself is never trusted.

const logger = require('../../utils/logger');
const netPolicy = require('./netPolicy');
const storage = require('./storage');
const pluginSettings = require('./pluginSettings');
const licensing = require('./licensing');
const { LIMITS, TIMEOUTS } = require('./constants');

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const { NOTIFY_PER_HOUR_DEFAULT, NOTIFY_PER_HOUR_MAX } = require('./manifest');
const notifyWindow = new Map();

class HostApiError extends Error {
  /** reason: a short machine word that says why (gc.print ERR_PRINT_FORMAT: file_type | damaged | printer | gateway_update | convert_off | office_off | office_missing) */
  constructor(code, message, reason) { super(message || code); this.code = code; if (reason) this.reason = reason; }
}

function need(cond, code, msg) { if (!cond) throw new HostApiError(code, msg); }

function keyOf(args) {
  const k = args && args.key;
  need(typeof k === 'string' && k.length >= 1 && k.length <= 200, 'ERR_INVALID', 'invalid key');
  return k;
}

function policyOf(plugin) {
  return netPolicy.compile(plugin.manifest.permissions || {});
}

function netOpts() {
  const o = {};
  if (module.exports._lookup) o.lookup = module.exports._lookup;
  return o;
}

const targets = require('./targets');

function encodeBody(o) {
  if (typeof o.bodyBase64 === 'string') return { body: Buffer.from(o.bodyBase64, 'base64') };
  if (o.form && typeof o.form === 'object') {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(o.form)) sp.append(k, v == null ? '' : String(v));
    return { body: sp.toString(), type: 'application/x-www-form-urlencoded' };
  }
  if (o.json !== undefined) return { body: JSON.stringify(o.json), type: 'application/json' };
  if (o.body != null) return { body: typeof o.body === 'string' ? o.body : JSON.stringify(o.body), type: typeof o.body === 'string' ? null : 'application/json' };
  return { body: null };
}

function fetchOptions(o) {
  const method = String(o.method || 'GET').toUpperCase();
  need(METHODS.has(method), 'ERR_INVALID', 'invalid method');
  const { body, type } = encodeBody(o);
  need(body == null || Buffer.byteLength(body) <= LIMITS.fetchRequestBytes, 'ERR_INVALID', 'request body too large');
  const headers = { ...(o.headers && typeof o.headers === 'object' ? o.headers : {}) };
  if (type && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = type;
  const timeoutMs = Math.max(1000, Math.min(60000, Number(o.timeoutMs) || 15000));
  return { method, headers, body, timeoutMs, maxBytes: LIMITS.fetchResponseBytes, redirect: o.redirect === 'follow' ? 'follow' : 'manual' };
}

function fetchResult(res, o) {
  // Header names lower-case; set-cookie stays a list (login flows keep their own cookie jar).
  const outHeaders = {};
  for (const [k, v] of Object.entries(res.headers || {})) outHeaders[k] = k === 'set-cookie' ? [].concat(v) : (Array.isArray(v) ? v.join(', ') : String(v));
  const base = { status: res.status, headers: outHeaders, url: res.url, redirects: res.redirects };
  return o.binary ? { ...base, bodyBase64: res.body.toString('base64') } : { ...base, body: res.body.toString('utf8') };
}

function netError(e) {
  // a name that did not resolve (TargetError 'dns') is a network error, not a refusal (netPolicy.refusal)
  const denied = e && (e.code === 'ERR_NET_DENIED' || (e instanceof targets.TargetError && e.code !== 'dns'));
  const reason = e && typeof e.reason === 'string' ? e.reason : (e instanceof targets.TargetError ? e.code : undefined);
  return new HostApiError(denied ? 'ERR_NET_DENIED' : 'ERR_NET', String((e && e.message) || e).slice(0, 200), reason);
}

/** gc.http.fetch: internet hosts of plugin.json only, public addresses only. */
async function httpFetch(plugin, args) {
  const url = args && args.url;
  need(typeof url === 'string' && url.length <= 8192, 'ERR_INVALID', 'invalid url');
  const o = (args && args.opts) || {};
  if (o.bodyMedia != null) return httpFetchMedia(plugin, url, o);
  let res;
  try {
    res = await netPolicy.fetchWithPolicy(policyOf(plugin), url, { ...fetchOptions(o), ...netOpts() });
  } catch (e) { throw netError(e); }
  return fetchResult(res, o);
}

// ─── gc.http.fetch with `bodyMedia` (since 1.217.0) ────
//
// A media file of the plugin as the request body, streamed by the host from
// the media store (decrypted on the way, never through the plugin process) —
// e.g. attachments for Microsoft Graph: small ones base64 inside the JSON
// body (`contentBytes`), large ones raw in byte ranges to an upload session.
// Same checks as http.fetch (internet hosts of plugin.json, public addresses,
// pinned); a streamed body never follows a redirect.

const BODY_MEDIA_PLACEHOLDER = '{{gc:media:base64}}';
const BODY_MEDIA_MAX = 64 * 1024 * 1024;        // raw bytes in one request (the file or its range)
const BODY_MEDIA_BASE64_MAX = 4 * 1024 * 1024;  // file bytes sent base64 (alone or inside `json`)
const BODY_MEDIA_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/** The one string value of `v` equal to the placeholder, swapped for `sentinel` (a copy); count of them in `found`. */
function swapPlaceholder(v, sentinel, found, depth = 0) {
  need(depth <= 32, 'ERR_INVALID', 'json too deep');
  if (typeof v === 'string') {
    if (v !== BODY_MEDIA_PLACEHOLDER) return v;
    found.n++;
    return sentinel;
  }
  if (Array.isArray(v)) return v.map((x) => swapPlaceholder(x, sentinel, found, depth + 1));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = swapPlaceholder(x, sentinel, found, depth + 1);
    return out;
  }
  return v;
}

/** Base64 of a byte stream, chunk by chunk (3-byte groups; the rest waits for the next chunk). */
async function* base64Stream(parts) {
  let rest = Buffer.alloc(0);
  for await (const p of parts) {
    const b = rest.length ? Buffer.concat([rest, p]) : p;
    const cut = b.length - (b.length % 3);
    if (cut) yield Buffer.from(b.subarray(0, cut).toString('base64'), 'latin1');
    rest = b.subarray(cut);
  }
  if (rest.length) yield Buffer.from(rest.toString('base64'), 'latin1');
}

/**
 * The checked `bodyMedia` of http.fetch → { method, headers, bodyStream, timeoutMs }.
 *   bodyMedia: { mediaId, start?, end?, encoding?: 'base64' }
 *   - raw (default): the file's bytes; with start/end that byte range (inclusive) and
 *     Content-Range: bytes start-end/size — ≤ 64 MB per request
 *   - encoding 'base64', or `json` with exactly one string value gc.http.MEDIA_BASE64:
 *     the whole file base64 (alone, text/plain, or in place of that value) — ≤ 4 MB of file
 */
function mediaBodyOptions(plugin, o) {
  const bm = o.bodyMedia;
  need(bm && typeof bm === 'object' && !Array.isArray(bm), 'ERR_INVALID', 'invalid bodyMedia');
  const media = needMedia(plugin);
  need(typeof bm.mediaId === 'string' && media.ID_RE.test(bm.mediaId), 'ERR_INVALID', 'invalid bodyMedia.mediaId');
  need(o.body == null && o.form == null && o.bodyBase64 == null, 'ERR_INVALID', 'bodyMedia replaces body, form and bodyBase64');
  need(bm.encoding == null || bm.encoding === 'base64', 'ERR_INVALID', "bodyMedia.encoding must be 'base64'");
  const method = String(o.method || 'POST').toUpperCase();
  need(BODY_MEDIA_METHODS.has(method), 'ERR_INVALID', 'bodyMedia needs POST, PUT or PATCH');
  need(o.headers == null || (typeof o.headers === 'object' && !Array.isArray(o.headers)), 'ERR_INVALID', 'invalid headers');
  need(o.timeoutMs == null || Number.isFinite(o.timeoutMs), 'ERR_INVALID', 'invalid timeoutMs');
  const row = media.row(plugin.id, bm.mediaId);
  need(row, 'ERR_INVALID', 'unknown media id');
  needServable(row);
  const headers = {};
  for (const [k, v] of Object.entries(o.headers || {})) if (!['content-range', 'content-length'].includes(k.toLowerCase())) headers[k] = v;
  const hasType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
  const ranged = bm.start != null || bm.end != null;
  const base64 = bm.encoding === 'base64' || o.json !== undefined;
  let bodyStream;
  if (!base64) {
    let start = 0;
    let end = row.bytes - 1;
    if (ranged) {
      start = bm.start == null ? 0 : bm.start;
      end = bm.end == null ? row.bytes - 1 : bm.end;
      need(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && end < row.bytes, 'ERR_INVALID', 'invalid bodyMedia range');
      headers['content-range'] = `bytes ${start}-${end}/${row.bytes}`;
    }
    const length = Math.max(0, end - start + 1);
    need(length <= BODY_MEDIA_MAX, 'ERR_MEDIA_TOO_LARGE', `at most ${BODY_MEDIA_MAX} bytes per request — send the file in ranges`);
    if (!hasType) headers['content-type'] = row.mime || 'application/octet-stream';
    bodyStream = { length, read: () => (length ? media.readRange(row, start, end) : (async function* none() { /* empty file */ })()) };
  } else {
    need(!ranged, 'ERR_INVALID', 'a bodyMedia range is sent raw only (no encoding, no json)');
    need(row.bytes <= BODY_MEDIA_BASE64_MAX, 'ERR_MEDIA_TOO_LARGE', `at most ${BODY_MEDIA_BASE64_MAX} bytes base64 — send larger files raw`);
    const encodedLength = 4 * Math.ceil(row.bytes / 3);
    const encoded = () => (row.bytes ? base64Stream(media.readRange(row, 0, row.bytes - 1)) : (async function* none() { /* empty file */ })());
    let head = Buffer.alloc(0);
    let tail = Buffer.alloc(0);
    if (o.json !== undefined) {
      const sentinel = `gc-media-${require('node:crypto').randomBytes(16).toString('hex')}`;
      const found = { n: 0 };
      const swapped = swapPlaceholder(o.json, sentinel, found);
      need(found.n === 1, 'ERR_INVALID', `json needs exactly one value gc.http.MEDIA_BASE64 (${BODY_MEDIA_PLACEHOLDER})`);
      const text = JSON.stringify(swapped);
      need(Buffer.byteLength(text) <= LIMITS.fetchRequestBytes, 'ERR_INVALID', 'request body too large');
      const at = text.indexOf(`"${sentinel}"`);
      head = Buffer.from(text.slice(0, at + 1), 'utf8');
      tail = Buffer.from(text.slice(at + 1 + sentinel.length), 'utf8');
      if (!hasType) headers['content-type'] = 'application/json';
    } else if (!hasType) headers['content-type'] = 'text/plain';
    async function* body() {
      if (head.length) yield head;
      yield* encoded();
      if (tail.length) yield tail;
    }
    bodyStream = { length: head.length + encodedLength + tail.length, read: body };
  }
  const timeoutMs = Math.max(1000, Math.min(UPLOAD_TIMEOUT_MAX_MS, o.timeoutMs == null ? UPLOAD_TIMEOUT_DEFAULT_MS : o.timeoutMs));
  return { method, headers, bodyStream, timeoutMs };
}

async function httpFetchMedia(plugin, url, o) {
  const m = mediaBodyOptions(plugin, o);
  let res;
  try {
    res = await netPolicy.fetchWithPolicy(policyOf(plugin), url, {
      method: m.method, headers: m.headers, bodyStream: m.bodyStream, timeoutMs: m.timeoutMs,
      maxBytes: LIMITS.fetchResponseBytes, redirect: 'manual', ...netOpts(),
    });
  } catch (e) {
    if (String((e && e.message) || e) === 'timeout') throw new HostApiError('ERR_TIMEOUT', 'the request did not finish in time');
    throw netError(e);
  }
  return fetchResult(res, o);
}

function targetArgs(args) {
  const id = args && args.target;
  need(typeof id === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(id), 'ERR_INVALID', 'invalid target id');
  const index = args.index == null ? 0 : Number(args.index);
  need(Number.isInteger(index) && index >= 0 && index < 32, 'ERR_INVALID', 'invalid target index');
  return { id, index };
}

/** gc.net.fetchTarget(id, path, opts): an administrator-assigned home target. */
async function targetFetch(plugin, args) {
  const { id, index } = targetArgs(args);
  const path = String((args && args.path) || '/');
  need(path.startsWith('/') && path.length <= 4096 && !/[\s\\]/.test(path), 'ERR_INVALID', 'path must start with /');
  const o = (args && args.opts) || {};
  let ep;
  try { ep = await targets.resolve(plugin, id, index, 'http', netOpts()); } catch (e) { throw netError(e); }
  const hostPart = ep.host.includes(':') ? `[${ep.host}]` : ep.host;
  const base = new URL(`${ep.scheme}://${hostPart}:${ep.port}`);
  const url = new URL(path, base);
  if (url.origin !== base.origin) throw new HostApiError('ERR_INVALID', 'path leaves the target');
  const opts = fetchOptions(o);
  // the route's headers (gateway domain) win over the plugin's
  for (const k of Object.keys(opts.headers)) if (ep.headers[k.toLowerCase()] !== undefined) delete opts.headers[k];
  Object.assign(opts.headers, ep.headers);
  const check = async (u) => {
    const next = new URL(u);
    if (next.origin !== base.origin) return { ok: false, reason: 'redirect_off_target' };
    return { ok: true, url: next, port: ep.port, address: ep.address, family: ep.family };
  };
  let res;
  try { res = await netPolicy.fetchWithPolicy(null, url.href, { ...opts, check }); } catch (e) { throw netError(e); }
  return fetchResult(res, o);
}

// ─── TCP (proxied sockets) and UDP discovery ────

const MAX_SOCKETS = 16;
const MAX_WRITE_BUFFER = 1024 * 1024;
const sockets = new Map(); // plugin id → Map<socketId, net.Socket>
let socketSeq = 0;

function socketsOf(id) {
  let m = sockets.get(id);
  if (!m) { m = new Map(); sockets.set(id, m); }
  return m;
}

/** Close every socket, WebSocket and mail session of a plugin (process ended, stopped, uninstalled). */
function closeSockets(id) {
  require('./mail').closeAll(id);
  const m = sockets.get(id);
  if (m) {
    for (const s of m.values()) s.destroy();
    sockets.delete(id);
  }
  const w = websockets.get(id);
  if (w) {
    for (const ws of w.values()) ws.terminate();
    websockets.delete(id);
  }
}

/** 'ECONNRESET': for the log, where neither address nor text of the error stand */
const codeOf = (e) => (e && /^[A-Z][A-Z0-9_]{1,49}$/.test(String(e.code || '')) ? e.code : 'ERR_NET');

async function tcpConnect(plugin, args, ctx) {
  need(ctx && typeof ctx.emit === 'function', 'ERR_INVALID', 'no event channel');
  const m = socketsOf(plugin.id);
  need(m.size < MAX_SOCKETS, 'ERR_BUSY', 'too many open sockets');
  const { id: tid, index } = targetArgs(args);
  const timeoutMs = Math.max(500, Math.min(30000, Number(args.timeoutMs) || 10000));
  let sock;
  try {
    const ep = await targets.resolve(plugin, tid, index, 'tcp', { ...netOpts(), port: args.port });
    sock = await netPolicy.tcpConnect(ep, { timeoutMs });
  } catch (e) { throw netError(e); }
  const id = ++socketSeq;
  m.set(id, sock);
  sock.setTimeout(120000);
  sock.on('data', (d) => ctx.emit({ t: 'sock', id, ev: 'data', b64: d.toString('base64') }));
  sock.on('timeout', () => ctx.emit({ t: 'sock', id, ev: 'timeout' }));
  sock.on('error', (e) => ctx.emit({ t: 'sock', id, ev: 'error', error: String(e.message).slice(0, 200), code: codeOf(e) }));
  sock.on('close', () => { m.delete(id); ctx.emit({ t: 'sock', id, ev: 'close' }); });
  return { id, remoteAddress: sock.remoteAddress, remotePort: sock.remotePort };
}

function sockOf(plugin, args) {
  const s = socketsOf(plugin.id).get(Number(args && args.id));
  need(s, 'ERR_INVALID', 'unknown socket');
  return s;
}

function tcpWrite(plugin, args) {
  const s = sockOf(plugin, args);
  need(typeof args.b64 === 'string' && args.b64.length <= 2 * 1024 * 1024, 'ERR_INVALID', 'invalid data');
  need(s.writableLength <= MAX_WRITE_BUFFER, 'ERR_BUSY', 'socket write buffer full');
  return new Promise((resolve, reject) => {
    s.write(Buffer.from(args.b64, 'base64'), (e) => (e ? reject(new HostApiError('ERR_NET', e.message)) : resolve(null)));
  });
}

// ─── WebSocket (proxied; internet hosts of plugin.json) ──

const MAX_WEBSOCKETS = 8;
const WS_MAX_MESSAGE = 1024 * 1024;        // a message from the server (larger → closed, 1009)
const WS_MAX_SEND = 256 * 1024;            // a message from the plugin
const WS_MAX_BUFFER = 1024 * 1024;         // unsent data before send answers ERR_BUSY
const WS_MAX_PER_SECOND = 200;             // messages from the server per second (more → closed, 1008)
const WS_PROTOCOL_RE = /^[!#$%&'*+.^_`|~0-9a-z-]{1,64}$/i;
const websockets = new Map(); // plugin id → Map<wsId, WebSocket>

function websocketsOf(id) {
  let m = websockets.get(id);
  if (!m) { m = new Map(); websockets.set(id, m); }
  return m;
}

/**
 * gc.http.websocket(url, { headers, protocols, timeoutMs }): a ws:/wss: URL
 * checked like http.fetch (internet hosts of plugin.json, public addresses
 * only, pinned). Messages travel as events { t: 'ws', id, ev }.
 */
async function wsConnect(plugin, args, ctx) {
  need(ctx && typeof ctx.emit === 'function', 'ERR_INVALID', 'no event channel');
  const m = websocketsOf(plugin.id);
  need(m.size < MAX_WEBSOCKETS, 'ERR_BUSY', 'too many open websockets');
  const url = args && args.url;
  need(typeof url === 'string' && url.length <= 8192, 'ERR_INVALID', 'invalid url');
  const o = (args && args.opts) || {};
  const protocols = o.protocols == null ? [] : [].concat(o.protocols);
  need(protocols.length <= 8 && protocols.every((p) => typeof p === 'string' && WS_PROTOCOL_RE.test(p)) && new Set(protocols).size === protocols.length, 'ERR_INVALID', 'invalid protocols');
  const headers = {};
  for (const [k, v] of Object.entries(o.headers && typeof o.headers === 'object' ? o.headers : {})) {
    if (!/^sec-websocket-/i.test(k)) headers[k] = v;
  }
  const timeoutMs = Math.max(1000, Math.min(30000, Number(o.timeoutMs) || 10000));
  let ws;
  try {
    const target = await netPolicy.checkWebSocket(url, policyOf(plugin), netOpts());
    if (!target.ok) throw netPolicy.refusal(target);
    // the check is async: the limit again, so parallel connects cannot pass it together
    need(m.size < MAX_WEBSOCKETS, 'ERR_BUSY', 'too many open websockets');
    ws = await netPolicy.wsConnect(target, { headers, protocols, timeoutMs, maxPayload: WS_MAX_MESSAGE });
  } catch (e) { throw e instanceof HostApiError ? e : netError(e); }
  // the plugin stopped while connecting (closeSockets dropped its map) → nobody to deliver to
  if (websockets.get(plugin.id) !== m) { ws.terminate(); throw new HostApiError('ERR_NET', 'plugin stopped'); }
  if (m.size >= MAX_WEBSOCKETS) { ws.terminate(); throw new HostApiError('ERR_BUSY', 'too many open websockets'); }
  const id = ++socketSeq;
  m.set(id, ws);
  let windowAt = Date.now();
  let count = 0;
  ws.on('message', (data, isBinary) => {
    const now = Date.now();
    if (now - windowAt >= 1000) { windowAt = now; count = 0; }
    if (++count > WS_MAX_PER_SECOND) { ws.close(1008, 'too many messages'); return; }
    const buf = Buffer.isBuffer(data) ? data : Buffer.concat([].concat(data));
    if (isBinary) ctx.emit({ t: 'ws', id, ev: 'message', b64: buf.toString('base64') });
    else ctx.emit({ t: 'ws', id, ev: 'message', text: buf.toString('utf8') });
  });
  ws.on('error', (e) => ctx.emit({ t: 'ws', id, ev: 'error', error: String((e && e.message) || e).slice(0, 200), code: codeOf(e) }));
  ws.on('close', (code, reason) => {
    m.delete(id);
    ctx.emit({ t: 'ws', id, ev: 'close', code: Number(code) || 1006, reason: String(reason || '').slice(0, 123) });
  });
  ws.resume();
  return { id, protocol: ws.protocol || '' };
}

function wsOf(plugin, args) {
  const ws = websocketsOf(plugin.id).get(Number(args && args.id));
  need(ws, 'ERR_INVALID', 'unknown websocket');
  return ws;
}

function wsSend(plugin, args) {
  const ws = wsOf(plugin, args);
  const binary = typeof args.b64 === 'string';
  need(binary || typeof args.text === 'string', 'ERR_INVALID', 'invalid data');
  const data = binary ? Buffer.from(args.b64, 'base64') : args.text;
  need(Buffer.byteLength(data) <= WS_MAX_SEND, 'ERR_INVALID', 'message too large');
  need(ws.readyState === ws.OPEN, 'ERR_NET', 'websocket is not open');
  need(ws.bufferedAmount <= WS_MAX_BUFFER, 'ERR_BUSY', 'websocket send buffer full');
  return new Promise((resolve, reject) => {
    ws.send(data, { binary }, (e) => (e ? reject(new HostApiError('ERR_NET', e.message)) : resolve(null)));
  });
}

function wsClose(plugin, args) {
  const ws = websocketsOf(plugin.id).get(Number(args && args.id));
  if (!ws) return null;
  const code = Number(args.code);
  const valid = code === 1000 || (code >= 3000 && code <= 4999);
  ws.close(valid ? code : 1000, typeof args.reason === 'string' ? args.reason.slice(0, 123) : undefined);
  return null;
}

function datagram(args) {
  need(typeof args.dataBase64 === 'string' && args.dataBase64.length <= 8192, 'ERR_INVALID', 'invalid datagram');
  return {
    data: Buffer.from(args.dataBase64, 'base64'), timeoutMs: Number(args.timeoutMs) || 3000,
    maxResponses: Math.max(1, Math.min(256, Number(args.maxResponses) || 64)), repeat: Number(args.repeat) || 1,
  };
}

function wrapFound(found) {
  return found.map((f) => ({ address: f.address, port: f.port, dataBase64: f.data.toString('base64') }));
}

/** gc.net.discover: UDP broadcast in the server's local networks — declared ports, granted by an administrator. */
async function discover(plugin, args) {
  const decl = targets.discoveryDecl(plugin);
  need(decl, 'ERR_NET_DENIED', 'plugin.json declares no localDiscovery');
  need(targets.discoveryGranted(plugin.id), 'ERR_NET_DENIED', 'local discovery is not granted by an administrator');
  const ports = Array.isArray(args && args.ports) ? args.ports.map(Number) : [];
  try {
    return wrapFound(await netPolicy.udpExchange(netPolicy.parsePorts(decl.udp), { ports, ...datagram(args), targets: module.exports._udpTargets || undefined }));
  } catch (e) { throw netError(e); }
}

/** gc.net.udpTarget: datagram to an assigned home target, answers from it only. */
async function udpTarget(plugin, args) {
  const { id, index } = targetArgs(args);
  try {
    const ep = await targets.resolve(plugin, id, index, 'udp', { ...netOpts(), port: args.port });
    return wrapFound(await netPolicy.udpExchange([[ep.port, ep.port]], { ports: [ep.port], ...datagram(args), targets: [ep.address], acceptFrom: (ip) => ip === ep.address }));
  } catch (e) { throw netError(e); }
}

function needStorage(plugin) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.storage, 'ERR_STORAGE_DENIED', 'this plugin has no storage permission');
  return storage.forPlugin(plugin.id);
}

function db() { return require('../../db/connection').getDb(); }

// gc.users.list / get: { id, name, role, avatarUrl, color, colorHex, initials, avatarVisibility }
// (docs/feature-avatars.md) — avatarUrl is the path /avatars/<id>.<ext> (or
// null), served on this server's every host; color is the favourite colour's
// palette key (never null), colorHex its #RRGGBB. Who sees the picture
// (avatarVisibility 'all' | 'contacts' | 'family' | 'self'): avatarUrl is null
// when the viewer may not see it ('contacts' counts as 'family'); without a
// viewer only 'all'. A viewer counts only while that person has a request to
// this plugin in flight (like profile.get). unmasked: true hands out every
// picture — for a plugin that applies avatarVisibility itself to each reader
// (the Messenger, which knows who chats with whom).
const USER_COLS = 'id, username, display_name, role, avatar_color, profile_visibility';
function userView(u, look) {
  if (!u) return null;
  const f = look || require('../avatars').infoMany([u]).get(u.id);
  return { id: u.id, name: u.display_name || u.username, role: u.role, avatarUrl: f.avatarUrl, color: f.color, colorHex: f.colorHex, initials: f.initials, avatarVisibility: f.avatarVisibility };
}
/** How gc.users shows the pictures: undefined (unmasked) or { viewer } for avatars.infoMany. */
function usersReader(plugin, args) {
  if (args && args.unmasked === true) return undefined;
  const v = args && args.viewer != null ? Number(args.viewer) : null;
  need(v === null || (Number.isSafeInteger(v) && v > 0), 'ERR_INVALID', 'invalid viewer');
  return { viewer: v !== null && require('./personContext').has(plugin.id, v) ? v : null };
}
const AVATAR_LEVEL_RE = /^(all|contacts|family|self)$/;

// ─── "Meine Orte" (gc.places, permissions.places — services/places.js) ────
//
// The places of the user profile. Every call names the person it is for (userId): list / get / resolve answer only
// what that person may see (own places, of others "Alle" and — in one family — "Familie"); resolve without a person
// answers any place (the plugin needs the point of a reference it keeps). markUsed only for the owner. reportUsage
// keeps the plugin's own count per kind ("Genutzt von"); importFor is the one-time move of a plugin's own places.
// Version 2: create / update / remove for the owner (userId = owner, else ERR_NOT_FOUND — never "exists, not
// yours"), with the rules, codes and events of POST / PATCH / DELETE profile/places; search = the server's address
// search (placeSearch.js: the administrator's setting, the rounding, the limit per person, the cache); reportUsage
// with count 0 for any place id (a count can always be taken down).

function placeUser(v, field = 'userId') {
  const n = Number(v);
  need(Number.isSafeInteger(n) && n > 0, 'ERR_INVALID', `invalid ${field}`);
  return n;
}

/** "Genutzt von" of an ERR_IN_USE, as it goes to the plugin (bounded, the known fields only). */
function usedByOut(list) {
  return (Array.isArray(list) ? list : []).slice(0, 50).map((x) => ({
    plugin: String(x.plugin), pluginName: String(x.pluginName), kind: String(x.kind), count: Number(x.count) || 0,
  }));
}

async function placesCall(plugin, op, args) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.places === true, 'ERR_PLACES_DENIED', 'this plugin has no places permission');
  const places = require('../places');
  const placeSearch = require('../placeSearch');
  // the activity log names the plugin; the owner's apps all get the control event (no device of theirs made it)
  const ctx = { source: 'plugin', plugin: plugin.id };
  try {
    switch (op) {
      case 'list': {
        const userId = placeUser(args.userId);
        return places.visibleTo(userId, { owner: args.owner == null ? null : placeUser(args.owner, 'owner') });
      }
      case 'get': return places.placeFor(placeUser(args.id, 'id'), placeUser(args.userId));
      case 'resolve': {
        const id = places.parseRef(args.ref);
        need(id != null, 'ERR_INVALID', "ref must be 'profile:<id>'");
        return places.placeFor(id, args.userId == null ? null : placeUser(args.userId));
      }
      case 'markUsed': {
        const p = places.markUsed(placeUser(args.userId), placeUser(args.id, 'id'));
        return { id: p.id, lastUsedAt: p.lastUsedAt };
      }
      case 'reportUsage':
        return places.reportUsage(plugin.id, { userId: placeUser(args.userId), id: placeUser(args.id, 'id'), kind: args.kind, count: args.count });
      case 'importFor':
        return places.importFor({ userId: placeUser(args.userId), places: args.places, source: args.source }, { plugin: plugin.id, source: 'plugin' });
      // ── version 2 ──
      case 'create': {
        const userId = placeUser(args.userId);
        return { ...places.create(userId, args.place, ctx), ownerId: userId, own: true };
      }
      case 'update': {
        const userId = placeUser(args.userId);
        return { ...places.update(userId, placeUser(args.id, 'id'), args.patch, ctx), ownerId: userId, own: true };
      }
      case 'remove': {
        const r = places.remove(placeUser(args.userId), placeUser(args.id, 'id'), { force: args.force === true }, ctx);
        return { deleted: true, id: r.id };
      }
      case 'search': {
        // a real person (the limit counts per person — no made-up ids around it)
        const user = places.needUser(placeUser(args.userId));
        need(args.q == null || typeof args.q === 'string', 'ERR_INVALID', 'q: 3…120 characters');
        const near = args.near == null || args.near === '' ? null : args.near;
        need(near === null || typeof near === 'string' || (typeof near === 'object' && !Array.isArray(near)), 'ERR_INVALID', 'near: lat,lon');
        const r = await placeSearch.search({ q: args.q || '', near, lang: args.lang === 'en' ? 'en' : 'de', userId: user.id });
        return { results: r.results, attribution: r.attribution };
      }
      default: throw new HostApiError('ERR_INVALID', 'unknown method');
    }
  } catch (e) {
    if (e instanceof places.PlaceError) {
      if (e.code === 'ERR_NOT_FOUND') throw new HostApiError('ERR_NOT_FOUND', e.message);
      if (e.code === 'ERR_INVALID' || e.code === 'ERR_DUPLICATE') throw Object.assign(new HostApiError(e.code, e.message, e.field || undefined), e.field ? { field: e.field } : {});
      if (e.code === 'ERR_IN_USE') throw Object.assign(new HostApiError('ERR_IN_USE', e.message), { usedBy: usedByOut(e.usedBy) });
      throw new HostApiError(e.code, e.message);
    }
    if (e instanceof placeSearch.SearchError) {
      if (e.code === 'ERR_INVALID') throw Object.assign(new HostApiError('ERR_INVALID', e.message, e.field || undefined), e.field ? { field: e.field } : {});
      if (e.code === 'ERR_RATE_LIMIT') throw Object.assign(new HostApiError('ERR_RATE_LIMIT', e.message), { retryAfterS: Math.max(1, Math.ceil(Number(e.retryAfter) || 60)) });
      throw new HostApiError(e.code, e.message);
    }
    throw e;
  }
}

const NOTIFY_PRIORITIES = ['info', 'normal', 'high', 'critical'];
const SEVERITY_PRIORITY = { info: 'info', success: 'info', warning: 'normal', error: 'normal' };

/** The plugin's budget per hour: permissions.notify { perHour } (1…1000), else 30. */
function notifyPerHour(plugin) {
  const n = plugin.manifest.permissions && plugin.manifest.permissions.notifyPerHour;
  return Number.isInteger(n) && n >= 1 && n <= NOTIFY_PER_HOUR_MAX ? n : NOTIFY_PER_HOUR_DEFAULT;
}

// Silent data pushes (gc.notify silent: true, since 1.193.0): a budget of their own per plugin and hour.
const DATA_PER_HOUR = 600;
const dataWindow = new Map();

function dataBudget(plugin) {
  const w = recent(dataWindow, plugin.id, Date.now());
  need(w.length < DATA_PER_HOUR, 'ERR_RATE_LIMIT', `too many silent pushes (${DATA_PER_HOUR} per hour)`);
  w.push(Date.now());
}

/** Count one message against the plugin's budget per hour. */
function notifyBudget(plugin) {
  const now = Date.now();
  const w = (notifyWindow.get(plugin.id) || []).filter((t) => now - t < 3600000);
  need(w.length < notifyPerHour(plugin), 'ERR_RATE_LIMIT', 'too many notifications');
  w.push(now);
  notifyWindow.set(plugin.id, w);
}

/**
 * data.actions[] entries of type quick_action (docs/plugins.md
 * "Notifications"): { type: 'quick_action', label (1…24), plugin (the
 * calling plugin's own id), id (a quick action id — format only, the run
 * goes through the normal quick action path and its checks), confirm?:
 * boolean, auth?: 'device' }. Anything else → ERR_INVALID (other action
 * types are cleaned by notify/sanitize as before).
 */
function checkQuickActions(plugin, actions) {
  const { ACTION_ID_RE } = require('./quickActions');
  const { line } = require('../notify/sanitize');
  const { LIMITS: LIMITS_NOTIFY } = require('../notify/constants');
  for (const a of actions) {
    if (!a || typeof a !== 'object' || Array.isArray(a) || a.type !== 'quick_action') continue;
    need(a.plugin === plugin.id, 'ERR_INVALID', "quick_action: plugin must be the plugin's own id");
    need(typeof a.id === 'string' && ACTION_ID_RE.test(a.id), 'ERR_INVALID', 'quick_action: invalid id');
    const label = typeof a.label === 'string' ? line(a.label, 1000) : '';
    need(label.length >= 1 && label.length <= LIMITS_NOTIFY.quickActionLabel, 'ERR_INVALID', 'quick_action: label must be 1…24 characters');
    need(a.confirm === undefined || a.confirm === null || typeof a.confirm === 'boolean', 'ERR_INVALID', 'quick_action: confirm must be a boolean');
    need(a.auth === undefined || a.auth === null || a.auth === 'device', 'ERR_INVALID', "quick_action: auth must be 'device'");
  }
}

/**
 * data.actions[] entries of type callback (docs/plugins.md "Callback
 * buttons"): { type: 'callback', id ([a-z0-9_-]{1,32}, unique among the
 * push's callbacks), label (1…24) } — pressed, the app acks the push with
 * that id and the host calls this plugin's notifyAction hook once
 * (notifyActions.js). Anything else → ERR_INVALID.
 */
function checkCallbacks(actions) {
  const { line, CALLBACK_ID_RE } = require('../notify/sanitize');
  const { LIMITS: LIMITS_NOTIFY } = require('../notify/constants');
  const seen = new Set();
  for (const a of actions) {
    if (!a || typeof a !== 'object' || Array.isArray(a) || a.type !== 'callback') continue;
    need(typeof a.id === 'string' && CALLBACK_ID_RE.test(a.id), 'ERR_INVALID', 'callback: id must be [a-z0-9_-]{1,32}');
    need(!seen.has(a.id), 'ERR_INVALID', 'callback: duplicate id');
    seen.add(a.id);
    const label = typeof a.label === 'string' ? line(a.label, 1000) : '';
    need(label.length >= 1 && label.length <= LIMITS_NOTIFY.quickActionLabel, 'ERR_INVALID', 'callback: label must be 1…24 characters');
  }
}

const CARD_TEXT_MAX = 4000;
const CARD_LINK_LABEL_MAX = 40;

/**
 * `card` of gc.notify (docs/plugins.md "Notifications in chats", since
 * 1.191.0): how the notification looks in a chat when a person routes its
 * topic there — { text (≤ 4000, newlines kept), link?: { label (≤ 40),
 * route (an app route like data.route) }, actions?: [like data.actions] }.
 * Text and label are cut to their limits; a card that is not an object, an
 * empty text, a link without label or with a bad route, actions that are not
 * a list or a bad quick_action / callback → ERR_INVALID. Actions are cleaned
 * like data.actions (unknown types dropped, at most 4). → card or null.
 */
function notifyCard(plugin, raw) {
  if (raw == null) return null;
  const sanitize = require('../notify/sanitize');
  const { APP_ROUTE_RE, LIMITS: LIMITS_NOTIFY } = require('../notify/constants');
  need(typeof raw === 'object' && !Array.isArray(raw), 'ERR_INVALID', 'invalid card');
  need(typeof raw.text === 'string', 'ERR_INVALID', 'card.text required');
  const cardText = sanitize.text(raw.text, CARD_TEXT_MAX);
  need(cardText, 'ERR_INVALID', 'card.text empty');
  const out = { text: cardText };
  if (raw.link != null) {
    const l = raw.link;
    need(typeof l === 'object' && !Array.isArray(l), 'ERR_INVALID', 'invalid card.link');
    const label = typeof l.label === 'string' ? sanitize.line(l.label, CARD_LINK_LABEL_MAX) : '';
    need(label, 'ERR_INVALID', 'card.link.label required');
    need(typeof l.route === 'string' && APP_ROUTE_RE.test(l.route), 'ERR_INVALID', 'card.link.route must be an app route');
    out.link = { label, route: l.route };
  }
  if (raw.actions != null) {
    need(Array.isArray(raw.actions), 'ERR_INVALID', 'invalid card.actions');
    checkQuickActions(plugin, raw.actions);
    checkCallbacks(raw.actions);
    const appTab = !!(plugin.manifest.ui && plugin.manifest.ui.app);
    const list = raw.actions.slice(0, LIMITS_NOTIFY.actions).map((a) => sanitize.action(a, { plugin: plugin.id })).filter(Boolean)
      .map((a) => (!appTab && a.type === 'open_app_route' && a.target === `plg-${plugin.id}` ? { ...a, type: 'open_portal', target: `/portal#plg-${plugin.id}` } : a));
    if (list.length) out.actions = list;
  }
  return out;
}

/**
 * gc.notify — two forms (docs/plugins.md "Notifications"):
 *   gc.notify(message, { severity })   activity row + webhooks as before, and
 *                                      a push on topic plugin:<id>:default
 *                                      (priority info, warning/error → normal)
 *   gc.notify({ topic, title, body, priority, users, collapseKey, ttl, data, image, card })
 *                                      push on a topic declared in
 *                                      plugin.json notifyTopics (+ activity row,
 *                                      never with the image)
 * `groups: [id]` (permissions.groups, any topic): the groups' enabled
 * members (subgroups included) at send time, merged with `users` — groups
 * without anybody send nothing ({ pushed: false, recipients: 0 }).
 * Push needs the email_alerts licence; priority is capped at `high`, except
 * on a topic declared with `allowCritical` (critical bypasses quiet hours
 * like the core's critical events). Budget: permissions.notify — true = 30
 * per hour, { perHour: n } = n (1…120).
 */
function notify(plugin, args) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.notify, 'ERR_NOTIFY_DENIED', 'this plugin has no notify permission');
  const sanitize = require('../notify/sanitize');
  const hub = require('../notify/hub');
  const n = args && args.notification;
  if (n && typeof n === 'object' && !Array.isArray(n)) {
    const topic = n.topic == null ? 'default' : String(n.topic);
    const declared = Array.isArray(plugin.manifest.notifyTopics) ? plugin.manifest.notifyTopics : [];
    const decl = declared.find((t) => t && t.id === topic) || null;
    need(topic === 'default' || decl, 'ERR_INVALID', 'topic not declared in notifyTopics');
    if (decl && decl.chat === true) {
      need(n.devices == null && n.silent == null, 'ERR_INVALID', 'devices / silent are not for chat topics');
      return notifyChat(plugin, topic, n);
    }
    // since 1.193.0 (permissions.devices): `devices` — only these app devices of `users`;
    // `silent: true` — a data push (no banner, no sound, not in the inbox, title optional)
    need(n.silent == null || typeof n.silent === 'boolean', 'ERR_INVALID', 'silent must be a boolean');
    const silent = n.silent === true;
    // a signal topic (notifyTopics[].signal): only silent data pushes to named devices (notify/hub.js emitSignal)
    const signal = !!(decl && decl.signal === true);
    if (signal) need(silent && n.devices != null, 'ERR_INVALID', 'a signal topic takes only silent pushes to devices');
    if (silent || n.devices != null) need(plugin.manifest.permissions && plugin.manifest.permissions.devices === true, 'ERR_DEVICES_DENIED', 'devices / silent need permissions.devices');
    const title = sanitize.title(n.title) || (silent ? sanitize.title(plugin.name) : '');
    need(title, 'ERR_INVALID', 'empty title');
    const body = sanitize.body(n.body);
    let priority = n.priority == null ? 'normal' : n.priority;
    need(NOTIFY_PRIORITIES.includes(priority), 'ERR_INVALID', 'invalid priority');
    const allowCritical = topic !== 'default' && !!(decl && decl.allowCritical === true);
    if (priority === 'critical' && !allowCritical) priority = 'high';
    let users = null;
    if (n.users != null) {
      need(Array.isArray(n.users) && n.users.length <= 100 && n.users.every((u) => Number.isSafeInteger(u) && u > 0), 'ERR_INVALID', 'invalid users');
      users = [...new Set(n.users)];
    }
    // groups (permissions.groups): their enabled members, subgroups included, resolved now and merged with users
    const byGroups = n.groups != null;
    if (byGroups) users = require('./groups').recipients(plugin, n.groups, users);
    let devices = null;
    if (n.devices != null) {
      need(Array.isArray(n.devices) && n.devices.length >= 1 && n.devices.length <= 100, 'ERR_INVALID', 'invalid devices');
      const D = require('./devices');
      const ids = n.devices.map(D.idOf);
      need(ids.every((x) => x !== null), 'ERR_INVALID', 'invalid device id');
      need(users && users.length, 'ERR_INVALID', 'devices need users (their owners)');
      const own = D.ownedBy(users, [...new Set(ids)]);
      need(ids.every((x) => own.has(x)), 'ERR_INVALID', "a device is not an app device of the listed users");
      devices = [...new Set(ids)];
    }
    need(!(silent && n.image != null), 'ERR_INVALID', 'a silent push carries no image');
    let collapseKey = null;
    if (n.collapseKey != null) {
      collapseKey = sanitize.collapseKey(n.collapseKey);
      need(collapseKey, 'ERR_INVALID', 'invalid collapseKey');
    }
    let ttl = null;
    if (n.ttl != null) {
      need(Number.isSafeInteger(n.ttl) && n.ttl >= 60 && n.ttl <= 30 * 86400, 'ERR_INVALID', 'invalid ttl');
      ttl = n.ttl;
    }
    need(n.data == null || (typeof n.data === 'object' && !Array.isArray(n.data)), 'ERR_INVALID', 'invalid data');
    if (n.data != null && Array.isArray(n.data.actions)) { checkQuickActions(plugin, n.data.actions); checkCallbacks(n.data.actions); }
    let image = null;
    if (n.image != null) {
      try { image = require('../notify/media').validate(n.image); } catch (e) {
        throw new HostApiError('ERR_INVALID', e && e.code === 'ERR_INVALID' ? e.message : 'invalid image');
      }
    }
    const d = sanitize.data(n.data == null ? { route: `plg-${plugin.id}` } : { route: `plg-${plugin.id}`, ...n.data }, { plugin: plugin.id });
    need(d.ok, 'ERR_INVALID', 'data too large (max 4 KB)');
    const card = notifyCard(plugin, n.card);
    // A plugin without its own app tab (ui.app) has no screen in the apps: an
    // action opening the plugin's app route opens the plugin in the portal
    // instead (its own tab, or the GateControl tab holding its sections —
    // portal "#plg-<id>"). With ui.app the app route stays.
    const appTab = !!(plugin.manifest.ui && plugin.manifest.ui.app);
    if (!appTab && d.data && Array.isArray(d.data.actions)) {
      d.data.actions = d.data.actions.map((a) => (a.type === 'open_app_route' && a.target === `plg-${plugin.id}`
        ? { ...a, type: 'open_portal', target: `/portal#plg-${plugin.id}` }
        : a));
    }
    // groups without anybody (empty, archived, only disabled accounts): nobody to tell — never the topic's
    // subscribers, which an empty list would mean
    if (byGroups && !users.length) return { pushed: false, id: null, recipients: 0 };
    const extra = byGroups ? { recipients: users.length } : {};
    if (silent) {
      // own budget, no activity row: data pushes are machine traffic (e.g. "device X: fetch transfer Y")
      dataBudget(plugin);
      const r = hub.emitPlugin(plugin.id, { topic, title, body, priority, users, devices, silent: true, collapseKey, ttl, data: d.data, allowCritical: false, image: null, card: null, ...(signal ? { signal: true } : {}) });
      return { pushed: r.pushed, id: r.id || null, ...extra };
    }
    notifyBudget(plugin);
    require('../activity').log('plugin_notice', `${plugin.name}: ${title}`, { source: 'plugin', severity: 'info',
      details: { plugin: plugin.id, topic, ...(byGroups ? { groups: [...new Set(n.groups)], recipients: users.length } : {}) } });
    const r = hub.emitPlugin(plugin.id, { topic, title, body, priority, users, devices, collapseKey, ttl, data: d.data, allowCritical, image, card });
    return { pushed: r.pushed, id: r.id || null, ...extra };
  }
  const msg = String((args && args.message) || '').replace(/[\0-\x1f\x7f]/g, ' ').trim().slice(0, 300);
  need(msg, 'ERR_INVALID', 'empty message');
  notifyBudget(plugin);
  const sev = args && args.opts && ['info', 'success', 'warning', 'error'].includes(args.opts.severity) ? args.opts.severity : 'info';
  require('../activity').log('plugin_notice', `${plugin.name}: ${msg}`, { source: 'plugin', severity: sev, details: { plugin: plugin.id } });
  try {
    hub.emitPlugin(plugin.id, {
      topic: 'default', title: sanitize.title(plugin.name), body: sanitize.body(msg), priority: SEVERITY_PRIORITY[sev],
      users: null, collapseKey: null, ttl: null, data: { route: `plg-${plugin.id}` },
    });
  } catch { /* the activity row is written; push is best-effort */ }
  return {};
}

// ─── Where notifications appear (sink plugins only) ────
//
// gc.notify.routes.get({ userId, lang }) / .set({ userId, topic, dest })
// (docs/plugins.md "Notifications in chats", since 1.191.0): the sink shows
// the page "Wo Mitteilungen erscheinen" in its own frame — the same answer
// and the same rules as GET / PUT /api/v1/me/notify/routes for that person
// (services/notify/chatRoutes.js). Only for permissions.notifySink
// (ERR_NOTIFY_SINK_DENIED). Refusals of the PUT become HostApiError codes,
// the message is the API's error code:
//   ERR_INVALID    invalid_user (not an enabled account), invalid_topic, invalid_dest
//   ERR_NOT_FOUND  unknown_topic (not one of that person's routable topics)
//   ERR_CONFLICT   locked, no_sink
//   ERR_FORBIDDEN  family_not_allowed

const ROUTE_ERRORS = {
  invalid_topic: 'ERR_INVALID', invalid_dest: 'ERR_INVALID', unknown_topic: 'ERR_NOT_FOUND',
  locked: 'ERR_CONFLICT', no_sink: 'ERR_CONFLICT', family_not_allowed: 'ERR_FORBIDDEN',
};

async function notifyRoutes(plugin, op, args) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.notifySink === true, 'ERR_NOTIFY_SINK_DENIED', 'this plugin is no notification sink (permissions.notifySink)');
  const a = args && typeof args === 'object' ? args : {};
  const uid = a.userId;
  need(Number.isSafeInteger(uid) && uid > 0, 'ERR_INVALID', 'invalid_user');
  const u = require('../../db/connection').getDb().prepare('SELECT id, language FROM users WHERE id = ? AND enabled = 1').get(uid);
  need(u, 'ERR_INVALID', 'invalid_user');
  const chatRoutes = require('../notify/chatRoutes');
  const text = require('../notify/text');
  const lang = a.lang === 'de' || a.lang === 'en' ? a.lang : text.userLang(uid);
  if (op === 'set') {
    const r = await chatRoutes.setRoute(uid, a.topic, a.dest);
    if (r.status !== 200) throw new HostApiError(ROUTE_ERRORS[r.error] || 'ERR_INVALID', r.error);
    return { ...(await chatRoutes.view(uid, lang)), chat: r.chat || null };
  }
  return chatRoutes.view(uid, lang);
}

// ─── Push pictures from the plugin's media (image: { mediaId }) ────
//
// gc.notify({ …, image: { mediaId } }) — on any topic, chat topics included:
// instead of sending the bytes, a plugin declaring `media` names one of its
// own files (e.g. the small preview the apps upload next to a photo). The
// host reads it and hands it on as { data, mime }, so it goes through the
// very same checks as a sent picture (notify/media.validate: PNG / JPEG /
// WebP, ≤ 300 KB, 32…2560 px a side, no animation) and is copied into
// notify_media like one — the push's imageUrl is /notify-media/<id>.<ext>,
// living as long as the push, independent of the media file afterwards.

const MEDIA_ID_RE = /^[0-9a-f]{32}$/;

async function notifyImageFromMedia(plugin, args) {
  const n = args && args.notification;
  const im = n && typeof n === 'object' && !Array.isArray(n) ? n.image : null;
  if (!im || typeof im !== 'object' || Array.isArray(im) || !Object.prototype.hasOwnProperty.call(im, 'mediaId')) return args;
  need(plugin.manifest.permissions && plugin.manifest.permissions.notify, 'ERR_NOTIFY_DENIED', 'this plugin has no notify permission');
  need(Object.keys(im).length === 1, 'ERR_INVALID', 'invalid image: mediaId cannot be combined with data or mime');
  need(typeof im.mediaId === 'string' && MEDIA_ID_RE.test(im.mediaId), 'ERR_INVALID', 'invalid image: invalid media id');
  const media = needMedia(plugin);
  const notifyMedia = require('../notify/media');
  const r = media.row(plugin.id, im.mediaId);
  need(r, 'ERR_INVALID', 'invalid image: unknown media id');
  need(Object.prototype.hasOwnProperty.call(notifyMedia.TYPES, r.mime), 'ERR_INVALID', 'invalid image: mime');
  need(r.bytes <= notifyMedia.MAX_BYTES, 'ERR_INVALID', 'invalid image: too_large');
  const parts = [];
  try {
    for await (const part of media.readRange(r, 0, r.bytes - 1)) parts.push(part);
  } catch {
    throw new HostApiError('ERR_INVALID', 'invalid image: media file unreadable');
  }
  return { ...args, notification: { ...n, image: { data: Buffer.concat(parts).toString('base64'), mime: r.mime } } };
}

// ─── Chat notifications (notifyTopics[].chat) ────
//
// gc.notify({ topic: <chat topic>, title, body, users, conversation, sender,
// priority?, collapseKey?, ttl?, data?, image? }) — docs/plugins.md "Chat
// notifications". A message from one person to others: `users` (1…100) is
// required, `conversation` { id, title?, isGroup? } and `sender` { id, name,
// avatarUrl? } become data.conversation / data.sender (the apps group the
// notifications per conversation, Android MessagingStyle). data.actions may
// carry `reply` and `mark_read` { label, path, body? } — `path` a path of the
// plugin's own client API (needs permissions.app), where the app POSTs the
// reply / the read mark. Own budget (CHAT_PER_HOUR per plugin, CHAT_PER_USER_HOUR
// per recipient — a recipient over it is skipped and listed in `skipped`),
// never the e-mail channel, never bundled or held back, no activity row with
// the text: an hourly neutral line with the count (flushChatSummary).

const CHAT_PER_HOUR = 1200;
const CHAT_PER_USER_HOUR = 120;
const chatWindow = new Map();     // plugin id → [timestamps]
const chatUserWindow = new Map(); // `${plugin}:${user}` → [timestamps]
const chatCounts = new Map();     // plugin id → chat notifications since the last summary
const CONV_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SENDER_ID_RE = /^[A-Za-z0-9_.:@-]{1,64}$/;
// a picture of this server: a profile picture or a plugin media URL
const AVATAR_URL_RE = /^\/(?:avatars|plugin-media)\/[A-Za-z0-9._-]{1,200}$/;

function recent(map, key, now) {
  const w = (map.get(key) || []).filter((t) => now - t < 3600000);
  map.set(key, w);
  return w;
}

function chatParts(n, plugin) {
  const { line } = require('../notify/sanitize');
  const c = n.conversation;
  need(c && typeof c === 'object' && !Array.isArray(c), 'ERR_INVALID', 'conversation required on a chat topic');
  const convId = typeof c.id === 'number' && Number.isSafeInteger(c.id) ? String(c.id) : c.id;
  need(typeof convId === 'string' && CONV_ID_RE.test(convId), 'ERR_INVALID', 'invalid conversation.id');
  need(c.title == null || typeof c.title === 'string', 'ERR_INVALID', 'invalid conversation.title');
  need(c.isGroup == null || typeof c.isGroup === 'boolean', 'ERR_INVALID', 'invalid conversation.isGroup');
  const conversation = { id: convId, title: c.title == null ? null : (line(c.title, 80) || null), isGroup: c.isGroup === true };
  const sd = n.sender;
  need(sd && typeof sd === 'object' && !Array.isArray(sd), 'ERR_INVALID', 'sender required on a chat topic');
  const sid = typeof sd.id === 'number' && Number.isSafeInteger(sd.id) ? sd.id : (typeof sd.id === 'string' && SENDER_ID_RE.test(sd.id) ? sd.id : null);
  need(sid !== null, 'ERR_INVALID', 'invalid sender.id');
  const name = typeof sd.name === 'string' ? line(sd.name, 80) : '';
  need(name, 'ERR_INVALID', 'sender.name required');
  need(sd.avatarUrl == null || (typeof sd.avatarUrl === 'string' && AVATAR_URL_RE.test(sd.avatarUrl)), 'ERR_INVALID', 'sender.avatarUrl must be a /avatars/ or /plugin-media/ path');
  const sender = { id: sid, name, avatarUrl: sd.avatarUrl == null ? null : sd.avatarUrl };
  // reply / mark_read: strict here (sanitize drops what does not fit)
  const actions = n.data && Array.isArray(n.data.actions) ? n.data.actions : [];
  const { pluginPath, CHAT_ACTIONS, CHAT_BODY_BYTES } = require('../notify/sanitize');
  for (const a of actions) {
    if (!a || typeof a !== 'object' || !CHAT_ACTIONS.has(a.type)) continue;
    need(plugin.manifest.permissions && plugin.manifest.permissions.app, 'ERR_INVALID', `${a.type}: needs permissions.app (the app posts to the plugin's client API)`);
    need(pluginPath(a.path), 'ERR_INVALID', `${a.type}: invalid path`);
    const label = typeof a.label === 'string' ? line(a.label, 1000) : '';
    need(label.length >= 1 && label.length <= 24, 'ERR_INVALID', `${a.type}: label must be 1…24 characters`);
    let size = 0;
    try { size = a.body == null ? 0 : Buffer.byteLength(JSON.stringify(a.body)); } catch { size = Infinity; }
    need(a.body == null || (typeof a.body === 'object' && !Array.isArray(a.body) && size <= CHAT_BODY_BYTES), 'ERR_INVALID', `${a.type}: body must be an object ≤ 1 KB`);
  }
  return { conversation, sender };
}

function notifyChat(plugin, topic, n) {
  const sanitize = require('../notify/sanitize');
  const hub = require('../notify/hub');
  const title = sanitize.title(n.title);
  need(title, 'ERR_INVALID', 'empty title');
  const body = sanitize.body(n.body);
  let priority = n.priority == null ? 'normal' : n.priority;
  need(NOTIFY_PRIORITIES.includes(priority), 'ERR_INVALID', 'invalid priority');
  if (priority === 'critical') priority = 'high';
  // users (1…100 ids) and/or groups (permissions.groups: their enabled members, resolved now)
  const byGroups = n.groups != null;
  if (!byGroups || n.users != null) {
    need(Array.isArray(n.users) && n.users.length >= (byGroups ? 0 : 1) && n.users.length <= 100 && n.users.every((u) => Number.isSafeInteger(u) && u > 0), 'ERR_INVALID', 'users (1…100 ids) required on a chat topic');
  }
  const wanted = byGroups ? require('./groups').recipients(plugin, n.groups, n.users || []) : n.users;
  const { conversation, sender } = chatParts(n, plugin);
  let collapseKey = sanitize.collapseKey(`chat:${conversation.id}`);
  if (n.collapseKey != null) {
    collapseKey = sanitize.collapseKey(n.collapseKey);
    need(collapseKey, 'ERR_INVALID', 'invalid collapseKey');
  }
  let ttl = null;
  if (n.ttl != null) {
    need(Number.isSafeInteger(n.ttl) && n.ttl >= 60 && n.ttl <= 30 * 86400, 'ERR_INVALID', 'invalid ttl');
    ttl = n.ttl;
  }
  need(n.data == null || (typeof n.data === 'object' && !Array.isArray(n.data)), 'ERR_INVALID', 'invalid data');
  if (n.data != null && Array.isArray(n.data.actions)) { checkQuickActions(plugin, n.data.actions); checkCallbacks(n.data.actions); }
  let image = null;
  if (n.image != null) {
    try { image = require('../notify/media').validate(n.image); } catch (e) {
      throw new HostApiError('ERR_INVALID', e && e.code === 'ERR_INVALID' ? e.message : 'invalid image');
    }
  }
  const d = sanitize.data({ route: `plg-${plugin.id}`, ...(n.data || {}), conversation, sender }, { plugin: plugin.id, chat: true });
  need(d.ok, 'ERR_INVALID', 'data too large (max 4 KB)');
  if (!wanted.length) return { pushed: false, id: null, skipped: [], recipients: 0 };
  // budgets: the plugin's (refused when used up), each recipient's (skipped)
  const now = Date.now();
  const w = recent(chatWindow, plugin.id, now);
  need(w.length < CHAT_PER_HOUR, 'ERR_RATE_LIMIT', `too many chat notifications (${CHAT_PER_HOUR} per hour)`);
  const users = [];
  const skipped = [];
  for (const u of [...new Set(wanted)]) {
    if (recent(chatUserWindow, `${plugin.id}:${u}`, now).length >= CHAT_PER_USER_HOUR) skipped.push(u); else users.push(u);
  }
  need(users.length, 'ERR_RATE_LIMIT', `too many chat notifications for these recipients (${CHAT_PER_USER_HOUR} per hour each)`);
  w.push(now);
  for (const u of users) chatUserWindow.get(`${plugin.id}:${u}`).push(now);
  chatCounts.set(plugin.id, (chatCounts.get(plugin.id) || 0) + 1);
  const r = hub.emitPlugin(plugin.id, { topic, title, body, priority, users, collapseKey, ttl, data: d.data, allowCritical: false, image, chat: true });
  return { pushed: r.pushed, id: r.id || null, skipped, ...(byGroups ? { recipients: wanted.length } : {}) };
}

/**
 * Hourly (plugins/index.js): one neutral activity row per plugin that sent
 * chat notifications — the count only, never a title, text or person.
 */
function flushChatSummary() {
  for (const [id, count] of chatCounts) {
    if (!count) continue;
    let name = id;
    try { const p = require('./registry').get(id); if (p) name = p.name; } catch { /* keep the id */ }
    try {
      require('../activity').log('plugin_notice', `${name}: ${count} chat notification${count === 1 ? '' : 's'} sent`, {
        source: 'plugin', severity: 'info', details: { plugin: id, chat: true, count },
      });
    } catch { /* best-effort */ }
  }
  chatCounts.clear();
}

// ─── Media (plugin.json `media`, services/plugins/media.js) ────
//
// gc.media.info(id) / claim(id) / delete(id) / usage() / url(id, { user, ttlS }) /
// fetch(url, opts): the files the plugin's users uploaded or the plugin
// fetched (docs/plugins.md "Media").

function needMedia(plugin) {
  need(require('./media').declOf(plugin), 'ERR_MEDIA_DENIED', 'plugin.json declares no media');
  return require('./media');
}

function mediaId(args) {
  const id = args && args.id;
  need(typeof id === 'string' && /^[0-9a-f]{32}$/.test(id), 'ERR_INVALID', 'invalid media id');
  return id;
}

const MEDIA_FETCH_TIMEOUT_DEFAULT = 30000;
const MEDIA_ERRORS = { unsupported_type: 'ERR_MEDIA_TYPE', too_large: 'ERR_MEDIA_TOO_LARGE', quota_exceeded: 'ERR_MEDIA_QUOTA', empty: 'ERR_MEDIA_EMPTY',
  // virus scan (services/scan, since 1.222.0; docs/feature-malware-scan-contract.md)
  infected: 'ERR_MEDIA_INFECTED', scan_unavailable: 'ERR_BUSY', quarantined: 'ERR_MEDIA_QUARANTINED', scan_pending: 'ERR_MEDIA_SCAN_PENDING', scan_blocked: 'ERR_MEDIA_BLOCKED' };

/** A file the virus scan holds back (quarantine, check running, not scannable + blocked) is never sent anywhere. */
function needServable(row) {
  const g = require('../scan').gate(row);
  if (g) throw new HostApiError(MEDIA_ERRORS[g.code], g.code);
}

/**
 * gc.media.fetch(url, { headers, timeoutMs, mime, name, maxBytes }) → { mediaId, mime, bytes, name }:
 * one file from the internet straight into the plugin's media — checked like
 * http.fetch (permissions.network.internet, public addresses only, DNS
 * pinned, every redirect hop again), GET only, redirects followed. The file
 * is unclaimed and has no owner (gc.media.claim, hook mediaAccess). All hops
 * together end within the host call's time (TIMEOUTS.hostCall).
 */
async function mediaFetch(plugin, args) {
  const media = needMedia(plugin);
  const decl = media.declOf(plugin);
  const url = args && args.url;
  need(typeof url === 'string' && url.length <= 8192, 'ERR_INVALID', 'invalid url');
  const o = args && args.opts != null ? args.opts : {};
  need(typeof o === 'object' && !Array.isArray(o), 'ERR_INVALID', 'invalid options');
  need(o.headers == null || (typeof o.headers === 'object' && !Array.isArray(o.headers)), 'ERR_INVALID', 'invalid headers');
  need(o.mime == null || (typeof o.mime === 'string' && o.mime.length <= 200), 'ERR_INVALID', 'invalid mime');
  need(o.name == null || (typeof o.name === 'string' && o.name.length <= 4096), 'ERR_INVALID', 'invalid name');
  need(o.maxBytes == null || (Number.isSafeInteger(o.maxBytes) && o.maxBytes >= 1), 'ERR_INVALID', 'invalid maxBytes');
  need(o.timeoutMs == null || Number.isFinite(o.timeoutMs), 'ERR_INVALID', 'invalid timeoutMs');
  const forced = o.mime == null || o.mime === '' ? null : media.baseType(o.mime);
  if (forced !== null) need(media.typeAllowed(decl, forced), 'ERR_MEDIA_TYPE', `type ${forced} is not declared in media.types`);
  const limit = Math.min(o.maxBytes == null ? decl.maxBytes : o.maxBytes, decl.maxBytes);
  need(media.usage(plugin.id).bytes < media.quotaOf(plugin), 'ERR_MEDIA_QUOTA', 'media quota exhausted');
  const timeoutMs = Math.max(1000, Math.min(60000, o.timeoutMs == null ? MEDIA_FETCH_TIMEOUT_DEFAULT : o.timeoutMs));
  const deadline = Date.now() + Math.min(timeoutMs, TIMEOUTS.hostCall - 1000);
  let res;
  try {
    res = await netPolicy.fetchWithPolicy(policyOf(plugin), url, { method: 'GET', headers: { ...(o.headers || {}) }, body: null,
      timeoutMs, maxBytes: limit, redirect: 'follow', deadline, ...netOpts() });
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (msg === 'response_too_large') throw new HostApiError('ERR_MEDIA_TOO_LARGE', `the file is larger than ${limit} bytes`);
    if ((e && e.code === 'ERR_TIMEOUT') || msg === 'timeout') throw new HostApiError('ERR_TIMEOUT', 'the download did not finish in time');
    throw netError(e);
  }
  if (res.status < 200 || res.status > 299) throw Object.assign(new HostApiError('ERR_HTTP', `HTTP ${res.status}`), { status: res.status });
  const mime = forced !== null ? forced : media.baseType(res.headers['content-type']);
  need(media.typeAllowed(decl, mime), 'ERR_MEDIA_TYPE', `type ${mime || '(none)'} is not declared in media.types`);
  try {
    return await media.storeBuffer(plugin, res.body, { mime, name: o.name == null ? null : o.name, owner: null });
  } catch (e) {
    if (e instanceof media.MediaError && MEDIA_ERRORS[e.code]) throw new HostApiError(MEDIA_ERRORS[e.code], e.code === 'empty' ? 'the response is empty' : e.code);
    throw e;
  }
}

// errors of media areas (mediaAreas.js AreaError codes) → host API codes
const AREA_ERRORS = { invalid: 'ERR_INVALID', not_found: 'ERR_INVALID', not_empty: 'ERR_INVALID', limit: 'ERR_RATE_LIMIT', quota: 'ERR_MEDIA_QUOTA',
  no_areas: 'ERR_MEDIA_DENIED', exists: 'ERR_CONFLICT', retired: 'ERR_CONFLICT' };

function areaCall(fn) {
  try { return fn(); } catch (e) {
    const AreaError = require('./mediaAreas').AreaError;
    if (e instanceof AreaError) throw new HostApiError(AREA_ERRORS[e.code] || 'ERR_INVALID', e.message);
    throw e;
  }
}

/**
 * gc.media.areas.ensure(area, { label, quota }) / info(area) / list() /
 * remove(area) (media.areas, since 1.204.0, docs/plugins.md "Media areas");
 * since 1.204.1 scan(area) (look for changes on the target now → stats) and
 * changes(area, { since, limit }) (the journal of changes found there).
 */
async function mediaAreasCall(plugin, op, args) {
  needMedia(plugin);
  const areas = require('./mediaAreas');
  need(areas.declared(plugin), 'ERR_MEDIA_DENIED', 'plugin.json declares no media.areas');
  const a = args || {};
  return areaCall(() => {
    switch (op) {
      case 'ensure': return areas.ensure(plugin, a.area, a.opts && typeof a.opts === 'object' ? a.opts : {});
      case 'info': return areas.info(plugin.id, String(a.area || ''));
      case 'list': return areas.list(plugin.id);
      case 'remove': return areas.remove(plugin, String(a.area || ''));
      case 'scan': {
        need(areas.rowOf(plugin.id, String(a.area || '')), 'ERR_INVALID', 'unknown area');
        return areas.scanArea(plugin.id, String(a.area));
      }
      case 'changes': {
        const o = a.opts && typeof a.opts === 'object' ? a.opts : {};
        return areas.changes(plugin.id, String(a.area || ''), { since: o.since, limit: o.limit, lost: o.lost === true });
      }
      default: throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
    }
  });
}

function mediaCall(plugin, op, args) {
  const media = needMedia(plugin);
  switch (op) {
    case 'info': return media.info(media.row(plugin.id, mediaId(args)));
    case 'claim': {
      const o = args && args.opts != null ? args.opts : null;
      need(o === null || (typeof o === 'object' && !Array.isArray(o)), 'ERR_INVALID', 'invalid options');
      const out = areaCall(() => media.claim(plugin.id, mediaId(args), o && o.area != null ? { area: o.area, path: o.path } : null));
      need(out, 'ERR_INVALID', 'unknown media id');
      return out;
    }
    case 'delete': return media.remove(plugin.id, mediaId(args));
    // since 1.204.1 (media.areas): a new path / area, keep as a version
    case 'move': {
      const o = args && args.opts != null ? args.opts : null;
      need(o !== null && typeof o === 'object' && !Array.isArray(o), 'ERR_INVALID', 'invalid options');
      const r = media.row(plugin.id, mediaId(args));
      need(r, 'ERR_INVALID', 'unknown media id');
      areaCall(() => require('./mediaAreas').move(plugin, r, o));
      return media.info(media.row(plugin.id, r.id));
    }
    case 'version': {
      const r = media.row(plugin.id, mediaId(args));
      need(r, 'ERR_INVALID', 'unknown media id');
      areaCall(() => require('./mediaAreas').version(plugin, r));
      return media.info(media.row(plugin.id, r.id));
    }
    // the bytes of a file whose storage target is retired, back from an upload of the same content (mediaAreas.restore)
    case 'restore': return mediaRestore(plugin, media, args);
    case 'usage': {
      const decl = media.declOf(plugin);
      return { ...media.usage(plugin.id), quota: media.quotaOf(plugin), maxBytes: decl.maxBytes, types: decl.types, uploads: decl.uploads !== false,
        resumable: decl.resumable === true, handOverMaxBytes: decl.handOverMaxBytes || decl.maxBytes, areas: decl.areas === true, previews: decl.previews === true };
    }
    case 'url': {
      const id = mediaId(args);
      need(media.row(plugin.id, id), 'ERR_INVALID', 'unknown media id');
      const user = args.user == null ? null : args.user;
      need(user === null || (Number.isSafeInteger(user) && user > 0), 'ERR_INVALID', 'invalid user id');
      const ttlS = args.ttlS == null ? null : args.ttlS;
      need(ttlS === null || (Number.isSafeInteger(ttlS) && ttlS >= media.URL_TTL_MIN_S && ttlS <= media.URL_TTL_MAX_S), 'ERR_INVALID', 'ttlS must be 60…86400');
      return media.url(plugin.id, id, { user, ttlS });
    }
    case 'previews': return mediaPreviews(plugin, media, args);
    default: throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
  }
}

/** gc.media.restore(id, from) → the file's info; ERR_CONFLICT: other content, or the file's bytes are there. */
async function mediaRestore(plugin, media, args) {
  const areas = require('./mediaAreas');
  need(args && typeof args.from === 'string', 'ERR_INVALID', 'from: a media id');
  try { return media.info(await areas.restore(plugin, mediaId(args), args.from)); } catch (e) {
    if (e instanceof areas.AreaError) throw new HostApiError(AREA_ERRORS[e.code] || 'ERR_INVALID', e.message);
    throw e;
  }
}

const PREVIEWS_MAX_IDS = 1000;

/**
 * gc.media.previews(ids, { user, ttlS, previewOnly }) (media.previews, since 1.208.0,
 * mediaPreviews.js) → { <id>: null | { ready, source, url, appUrl } } for up
 * to PREVIEWS_MAX_IDS of the plugin's files: null — no preview and none
 * possible (unknown id too); `url` — /plugin-media/<token>/preview for frames
 * (signed like gc.media.url); `appUrl` — the apps' endpoint with the device
 * token (mediaAccess decides). Both take ?size=large. `previewOnly: true`
 * (since 1.210.0): `url`'s token opens the preview only, never the file
 * (/plugin-media/<token> answers 404) — every state then says previewOnly: true.
 */
function mediaPreviews(plugin, media, args) {
  const previews = require('./mediaPreviews');
  need(previews.declared(plugin), 'ERR_MEDIA_DENIED', 'plugin.json declares no media.previews');
  const ids = args && args.ids;
  need(Array.isArray(ids) && ids.length <= PREVIEWS_MAX_IDS && ids.every((id) => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id)),
    'ERR_INVALID', `ids must be up to ${PREVIEWS_MAX_IDS} media ids`);
  const user = args.user == null ? null : args.user;
  need(user === null || (Number.isSafeInteger(user) && user > 0), 'ERR_INVALID', 'invalid user id');
  const ttlS = args.ttlS == null ? null : args.ttlS;
  need(ttlS === null || (Number.isSafeInteger(ttlS) && ttlS >= media.URL_TTL_MIN_S && ttlS <= media.URL_TTL_MAX_S), 'ERR_INVALID', 'ttlS must be 60…86400');
  const previewOnly = args.previewOnly == null ? false : args.previewOnly;
  need(typeof previewOnly === 'boolean', 'ERR_INVALID', 'previewOnly must be a boolean');
  const out = {};
  for (const id of ids) {
    if (Object.prototype.hasOwnProperty.call(out, id)) continue;
    const st = previews.state(plugin, media.row(plugin.id, id));
    out[id] = st ? {
      ...st, ...(previewOnly ? { previewOnly: true } : {}),
      url: `${media.url(plugin.id, id, { user, ttlS, previewOnly })}/preview`, appUrl: `/api/v1/client/plugins/${plugin.id}/media/${id}/preview`,
    } : null;
  }
  return out;
}

// ─── Realtime events (permissions.events, services/plugins/events.js) ────

function eventsEmit(plugin, args) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.events, 'ERR_EVENTS_DENIED', 'this plugin has no events permission');
  try {
    return require('./events').emit(plugin.id, args);
  } catch (e) {
    if (e && (e.code === 'ERR_INVALID' || e.code === 'ERR_RATE_LIMIT')) throw new HostApiError(e.code, e.message);
    throw e;
  }
}

// ─── Services between plugins (services.provides / permissions.services) ────
//
// gc.services.call({ plugin, service, userId?, payload? }) → the provider's
// answer: its hook service({ name, caller, user, payload }) runs in the
// providing plugin. The caller must list "<plugin>:<service>" in
// permissions.services, the provider must declare the service in
// services.provides and be usable (may run, running). `user` is the account
// the call is about ({ id, name, role } of an enabled user, or null without
// userId). Payload ≤ 512 KB and answer ≤ 16 KB of JSON, SERVICE_TIMEOUT_MS, 60 calls per
// hour per calling plugin, an activity row `plugin_service` per call (ids
// and ok only).
//
// gc.services.available(plugin, service) → boolean: would a call reach the
// provider right now — listed in the caller's permissions.services, not the
// caller itself, provider installed, may run, running and declaring the
// service. Asks nobody (the provider's hook is not run), not counted in the
// budget, no activity row. Malformed ids/names → ERR_INVALID like call().

const SERVICES_PER_HOUR = 60;
// services.provides.<name>.maxPerHour (since 1.216.0): the provider's own budget per calling plugin and hour
const serviceWindows = new Map(); // `${caller}|${provider}:${service}` → [timestamps]
const SERVICE_JSON_MAX = 16 * 1024;
// Payloads may carry a small image (e.g. a doorbell snapshot as base64).
const SERVICE_PAYLOAD_MAX = 512 * 1024;
const SERVICE_TIMEOUT_MS = 15000;
const servicesWindow = new Map();

function jsonBounded(v, what) {
  let s;
  try { s = JSON.stringify(v === undefined ? null : v); } catch { s = undefined; }
  const max = what === 'payload' ? SERVICE_PAYLOAD_MAX : SERVICE_JSON_MAX;
  need(s !== undefined && Buffer.byteLength(s, 'utf8') <= max, what === 'payload' ? 'ERR_INVALID' : 'ERR_SERVICE_FAILED', `${what} must be JSON ≤ ${max / 1024} KB`);
  return JSON.parse(s);
}

/** The { plugin, service } of a services.* call (format checked) → the args object. */
function serviceRef(args) {
  const { ID_RE } = require('./constants');
  const { SERVICE_NAME_RE } = require('./manifest');
  const a = args && typeof args === 'object' ? args : {};
  need(typeof a.plugin === 'string' && a.plugin.length >= 2 && a.plugin.length <= 64 && ID_RE.test(a.plugin), 'ERR_INVALID', 'invalid plugin id');
  need(typeof a.service === 'string' && SERVICE_NAME_RE.test(a.service), 'ERR_INVALID', 'invalid service name');
  return a;
}

/** Does the caller list "<plugin>:<service>" in permissions.services? */
function serviceAllowed(plugin, a) {
  const allowed = plugin.manifest.permissions && Array.isArray(plugin.manifest.permissions.services) ? plugin.manifest.permissions.services : [];
  return allowed.includes(`${a.plugin}:${a.service}`);
}

/** Is the provider installed, allowed to run, running and declaring the service? Never asks the provider. */
function serviceProvided(a) {
  let provider = null;
  try { provider = require('./registry').resolve(a.plugin); } catch { provider = null; } // also the plugin that replaced it
  const provides = provider && provider.manifest && provider.manifest.services && provider.manifest.services.provides ? provider.manifest.services.provides : {};
  return !!provider && Object.prototype.hasOwnProperty.call(provides, a.service) && !!require('./index').evaluate(provider).run
    && require('./runtime').info(provider.id).state === 'running';
}

/** The provider's maxPerHour of a service (60…3600), or null for the shared budget of SERVICES_PER_HOUR. */
function servicePerHour(a) {
  let provider = null;
  try { provider = require('./registry').resolve(a.plugin); } catch { provider = null; }
  const def = provider && provider.manifest && provider.manifest.services && provider.manifest.services.provides
    && Object.prototype.hasOwnProperty.call(provider.manifest.services.provides, a.service) ? provider.manifest.services.provides[a.service] : null;
  return def && Number.isInteger(def.maxPerHour) ? def.maxPerHour : null;
}

/** gc.services.available(plugin, service) → boolean (see above). */
function servicesAvailable(plugin, args) {
  const a = serviceRef(args);
  return a.plugin !== plugin.id && serviceAllowed(plugin, a) && serviceProvided(a);
}

async function servicesCall(plugin, args) {
  const a = serviceRef(args);
  need(serviceAllowed(plugin, a), 'ERR_SERVICES_DENIED', 'service not listed in permissions.services');
  need(a.plugin !== plugin.id, 'ERR_INVALID', 'a plugin cannot call its own services');
  let user = null;
  if (a.userId != null) {
    need(Number.isSafeInteger(a.userId) && a.userId > 0, 'ERR_INVALID', 'invalid user id');
    const u = db().prepare('SELECT id, username, display_name, role, enabled FROM users WHERE id = ?').get(a.userId);
    need(u && u.enabled === 1, 'ERR_INVALID', 'unknown or disabled user');
    user = { id: u.id, name: u.display_name || u.username, role: u.role };
  }
  const payload = jsonBounded(a.payload, 'payload');
  const runtime = require('./runtime');
  need(serviceProvided(a), 'ERR_SERVICE_UNAVAILABLE', 'the providing plugin or service is not available');
  need(require('./registry').resolve(a.plugin).id !== plugin.id, 'ERR_INVALID', 'a plugin cannot call its own services');
  const now = Date.now();
  // a service with maxPerHour counts on its own (per calling plugin), all others share SERVICES_PER_HOUR
  const perHour = servicePerHour(a);
  const w = perHour ? recent(serviceWindows, `${plugin.id}|${a.plugin}:${a.service}`, now) : recent(servicesWindow, plugin.id, now);
  const limit = perHour || SERVICES_PER_HOUR;
  need(w.length < limit, 'ERR_RATE_LIMIT', `too many service calls (${limit} per hour)`);
  w.push(now);
  let out;
  let error = null;
  try {
    out = await runtime.call(require('./registry').resolve(a.plugin).id, 'service', { name: a.service, caller: plugin.id, user, payload }, module.exports._serviceTimeoutMs || SERVICE_TIMEOUT_MS);
  } catch (e) {
    error = e && e.code === 'ERR_TIMEOUT' ? new HostApiError('ERR_TIMEOUT', 'the service did not answer in time')
      : new HostApiError('ERR_SERVICE_FAILED', String((e && e.message) || 'service failed').slice(0, 200));
  }
  let result = null;
  if (!error) {
    try { result = jsonBounded(out && out.result, 'result'); } catch (e) { error = e; }
  }
  try {
    require('../activity').log('plugin_service', `Plugin "${plugin.id}" called service "${a.service}" of plugin "${a.plugin}" (${error ? 'failed' : 'ok'})`, {
      source: 'plugin', severity: error ? 'warning' : 'info',
      details: { plugin: plugin.id, target: a.plugin, service: a.service, userId: user ? user.id : null, ok: !error, ...(error ? { error: error.code } : {}) },
    });
  } catch { /* the call happened; the log is best-effort */ }
  if (error) throw error;
  return result;
}


// ─── Hand-over of media between plugins (gc.media.handOver, since 1.193.0) ────
//
// gc.media.handOver(mediaId, { toPlugin, user }) → { mediaId, mime, bytes,
// name } — the id of a new, unclaimed file (24 h) of plugin `toPlugin`
// (owner `user` or none), e.g. GateDrop handing a file to the messenger
// before calling its service send_file. Allowed like a service call: the
// caller lists one of the target's services ("<toPlugin>:<service>" that the
// target provides) in permissions.services; the target is installed, may
// run and declares media taking the type and the size (handOverMaxBytes,
// default maxBytes), with room in its quota (the file counts there). The
// sealed file is hard-linked (copied on another file system), never
// decrypted. 600 per hour per calling plugin; an activity row
// plugin_media_handover (ids only).

const HANDOVER_PER_HOUR = 600;
const HANDOVER_TIMEOUT_MS = 10 * 60 * 1000;
const handOverWindow = new Map();
const MEDIA_HOST_ERRORS = { ...MEDIA_ERRORS, not_found: 'ERR_INVALID', no_media: 'ERR_MEDIA_DENIED' };

/** The target plugin of a hand-over from `from` to `toId`, or a HostApiError. */
function handOverTarget(from, toId) {
  const { ID_RE } = require('./constants');
  need(typeof toId === 'string' && toId.length >= 2 && toId.length <= 64 && ID_RE.test(toId), 'ERR_INVALID', 'invalid toPlugin');
  let target = null;
  try { target = require('./registry').resolve(toId); } catch { target = null; }
  need(target, 'ERR_SERVICE_UNAVAILABLE', 'the target plugin is not installed');
  need(target.id !== from.id && toId !== from.id, 'ERR_INVALID', 'a plugin cannot hand files over to itself');
  need(handOverAllowed(from, target, toId), 'ERR_SERVICES_DENIED', "none of the target plugin's services is listed in permissions.services");
  need(require('./index').evaluate(target).run, 'ERR_SERVICE_UNAVAILABLE', 'the target plugin is not available');
  need(require('./media').declOf(target), 'ERR_MEDIA_DENIED', 'the target plugin declares no media');
  return target;
}

/** Does `from` list a service the target provides ("<id>:<service>", by the target's id or the id asked for)? */
function handOverAllowed(from, target, askedId = target.id) {
  const listed = from.manifest.permissions && Array.isArray(from.manifest.permissions.services) ? from.manifest.permissions.services : [];
  const provides = target.manifest && target.manifest.services && target.manifest.services.provides ? target.manifest.services.provides : {};
  return listed.some((ref) => {
    const i = ref.indexOf(':');
    const p = ref.slice(0, i);
    return (p === target.id || p === askedId) && Object.prototype.hasOwnProperty.call(provides, ref.slice(i + 1));
  });
}

async function mediaHandOver(plugin, args) {
  const media = needMedia(plugin);
  const id = mediaId(args);
  const target = handOverTarget(plugin, args && args.toPlugin);
  let owner = null;
  if (args.user != null) {
    need(Number.isSafeInteger(args.user) && args.user > 0, 'ERR_INVALID', 'invalid user id');
    need(db().prepare('SELECT 1 FROM users WHERE id = ? AND enabled = 1').get(args.user), 'ERR_INVALID', 'unknown or disabled user');
    owner = args.user;
  }
  need(media.row(plugin.id, id), 'ERR_INVALID', 'unknown media id');
  const w = recent(handOverWindow, plugin.id, Date.now());
  need(w.length < HANDOVER_PER_HOUR, 'ERR_RATE_LIMIT', `too many hand-overs (${HANDOVER_PER_HOUR} per hour)`);
  w.push(Date.now());
  let out;
  try {
    out = await media.handOver(plugin, id, target, { owner });
  } catch (e) {
    if (e instanceof media.MediaError && MEDIA_HOST_ERRORS[e.code]) throw new HostApiError(MEDIA_HOST_ERRORS[e.code], e.code);
    throw e;
  }
  try {
    require('../activity').log('plugin_media_handover', `Plugin "${plugin.id}" handed a file over to plugin "${target.id}"`, {
      source: 'plugin', severity: 'info', details: { plugin: plugin.id, target: target.id, bytes: out.bytes, userId: owner },
    });
  } catch { /* the file is there; the log is best-effort */ }
  return out;
}

// ─── Copies (gc.media.copy, since 1.215.0, media.js copy) ────
//
// gc.media.copy(mediaId, { area, path, claim, user }) → { id, mediaId, size,
// bytes, sha256, mime, name, area, path, claimed, method }: a new, independent
// file of the same plugin with the same bytes — only ever of the calling
// plugin's own files (another plugin's id is unknown). At most COPY_PARALLEL
// copies per plugin at a time, the others wait their turn; each ends within
// media.COPY_TIMEOUT_MS (ERR_TIMEOUT, nothing left behind).

const COPY_PARALLEL = 4;
const COPY_OPTS = ['area', 'path', 'claim', 'user'];
const copySlots = new Map(); // plugin id → { running, waiting: [resolve] }
// media / area / storage error codes of a copy → host API codes
const COPY_ERRORS = { ...MEDIA_HOST_ERRORS, timeout: 'ERR_TIMEOUT', corrupt: 'ERR_INVALID', server_full: 'ERR_MEDIA_QUOTA', storage_unavailable: 'ERR_BUSY',
  changed: 'ERR_INVALID' };

/** Wait for one of the plugin's copy slots → release(). */
async function copySlot(pluginId) {
  let s = copySlots.get(pluginId);
  if (!s) { s = { running: 0, waiting: [] }; copySlots.set(pluginId, s); }
  if (s.running >= COPY_PARALLEL) await new Promise((resolve) => s.waiting.push(resolve));
  else s.running++;
  return () => {
    const next = s.waiting.shift();
    if (next) next();
    else if (--s.running === 0) copySlots.delete(pluginId);
  };
}

async function mediaCopy(plugin, args) {
  const media = needMedia(plugin);
  const id = mediaId(args);
  const o = args && args.opts != null ? args.opts : {};
  need(typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => COPY_OPTS.includes(k)), 'ERR_INVALID', `invalid options (${COPY_OPTS.join(', ')})`);
  need(o.area == null || typeof o.area === 'string', 'ERR_INVALID', 'invalid area');
  need(o.path == null || typeof o.path === 'string', 'ERR_INVALID', 'invalid path');
  need(o.claim == null || typeof o.claim === 'boolean', 'ERR_INVALID', 'claim must be a boolean');
  let owner;
  if (o.user != null) {
    need(Number.isSafeInteger(o.user) && o.user > 0, 'ERR_INVALID', 'invalid user id');
    need(db().prepare('SELECT 1 FROM users WHERE id = ? AND enabled = 1').get(o.user), 'ERR_INVALID', 'unknown or disabled user');
    owner = o.user;
  }
  need(media.row(plugin.id, id), 'ERR_INVALID', 'unknown media id');
  const release = await copySlot(plugin.id);
  try {
    return await media.copy(plugin, id, { area: Object.prototype.hasOwnProperty.call(o, 'area') ? o.area : undefined, path: o.path, claim: o.claim === true, owner });
  } catch (e) {
    const { AreaError } = require('./mediaAreas');
    const { StorageError } = require('../storageTargets/errors');
    if (e instanceof AreaError) throw new HostApiError(COPY_ERRORS[e.code] || AREA_ERRORS[e.code] || 'ERR_INVALID', e.message);
    if (e instanceof media.MediaError) throw new HostApiError(COPY_ERRORS[e.code] || 'ERR_INVALID', e.code);
    // the source could not be fetched from its storage target: later again (changed there: the scan takes it in)
    if (e instanceof StorageError) throw new HostApiError(e.code === 'changed' ? 'ERR_INVALID' : 'ERR_BUSY', e.code === 'changed' ? 'changed' : 'storage_unavailable');
    throw e;
  } finally {
    release();
  }
}

// ─── Public links (permissions.publicLinks, publicLinks.js, since 1.193.0) ────

async function publicLinksCall(plugin, op, args) {
  const links = require('./publicLinks');
  try {
    switch (op) {
      case 'create': return await links.create(plugin, args);
      case 'list': return links.list(plugin, args);
      case 'get': return links.get(plugin, args);
      case 'revoke': return links.revoke(plugin, args);
      // since 1.205.0: the log and the files that came in through an upload link
      case 'events': return links.events(plugin, args);
      case 'uploads': return links.uploads(plugin, args);
      default: throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
    }
  } catch (e) {
    if (e instanceof links.LinkError) throw new HostApiError(e.code, e.message);
    throw e;
  }
}

// ─── Public endpoints (permissions.publicEndpoints, publicEndpoints.js, since 1.211.0) ────

function publicEndpointsCall(plugin, op, args) {
  const pe = require('./publicEndpoints');
  need(pe.declOf(plugin), 'ERR_PUBLIC_ENDPOINTS_DENIED', 'this plugin has no publicEndpoints permission');
  if (op === 'base') return { url: pe.baseOf(plugin.id) };
  const uid = args && args.user;
  need(Number.isSafeInteger(uid) && uid > 0, 'ERR_INVALID', 'invalid user');
  need(db().prepare('SELECT 1 FROM users WHERE id = ? AND enabled = 1').get(uid), 'ERR_INVALID', 'unknown or disabled user');
  try {
    return pe.mint(plugin.id, { user: uid, path: args.path, ttlS: args.ttlS, data: args.data });
  } catch (e) {
    if (e instanceof pe.EndpointError) throw new HostApiError(e.code, e.message);
    throw e;
  }
}

// ─── Devices (permissions.devices, devices.js, since 1.193.0) ────

function devicesList(plugin, args) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.devices === true, 'ERR_DEVICES_DENIED', 'this plugin has no devices permission');
  const uid = args && args.userId;
  need(Number.isSafeInteger(uid) && uid > 0, 'ERR_INVALID', 'invalid user id');
  need(db().prepare('SELECT 1 FROM users WHERE id = ? AND enabled = 1').get(uid), 'ERR_INVALID', 'unknown or disabled user');
  return require('./devices').list(uid);
}

// ─── Presence over the home network (permissions.homePresence, phase 3a) ────
//
// gc.homeNetwork.presence.list() / consent(userId) / setConsent(userId, on) /
// devices(userId) / setCounts(userId, deviceId, on) and the hook homePresence
// (gc.homeNetwork.presence.on) — services/homePresence.js. Only "at home" /
// "away" of people who agreed; never MAC or IP addresses. setConsent and
// setCounts only inside a changing request of that very person to this
// plugin, devices only inside a request of that person (personContext.js):
// the person decides, not the plugin and not an administrator.

function needHomePresence(plugin) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.homePresence === true, 'ERR_HOME_PRESENCE_DENIED', 'this plugin has no homePresence permission');
}

function presenceUser(args) {
  const uid = args && args.userId;
  need(Number.isSafeInteger(uid) && uid > 0, 'ERR_INVALID', 'invalid user id');
  return uid;
}

function presenceCall(plugin, op, args) {
  needHomePresence(plugin);
  const hp = require('../homePresence');
  const ctx = require('./personContext');
  try {
    if (op === 'list') return hp.list();
    const uid = presenceUser(args);
    if (op === 'consent') return hp.consentInfo(uid);
    if (op === 'devices') {
      need(ctx.has(plugin.id, uid), 'ERR_NOT_PERSON', 'only in a request of that person');
      return hp.devices(uid);
    }
    need(ctx.has(plugin.id, uid, { write: true }), 'ERR_NOT_PERSON', 'only in a changing request (POST/PUT/PATCH/DELETE) of that person');
    if (op === 'setConsent') {
      need(typeof (args && args.enabled) === 'boolean', 'ERR_INVALID', 'enabled must be true or false');
      return hp.setConsent(uid, args.enabled, { pluginId: plugin.id });
    }
    if (op === 'setCounts') {
      need(Number.isSafeInteger(args && args.deviceId) && args.deviceId > 0, 'ERR_INVALID', 'invalid device id');
      need(typeof args.counts === 'boolean', 'ERR_INVALID', 'counts must be true or false');
      return hp.setCounts(uid, args.deviceId, args.counts);
    }
  } catch (e) {
    if (e && (e.code === 'ERR_INVALID' || e.code === 'ERR_NOT_FOUND')) throw new HostApiError(e.code, e.message);
    throw e;
  }
  throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
}

// ─── Internet at home (permissions.homeInternet, phase 3b) ──────────────
//
// gc.homeNetwork.internet.status(userId) / pause(userId, until | minutes) /
// resume(userId) / extend(userId, minutes) — services/homeInternet.js. The
// DNS filter of the gateways pauses a person's devices or suspends the times
// of their profile. Changes only inside a changing request (POST/PUT/PATCH/
// DELETE) of a signed-in person to this plugin — that person is the actor
// (activity log); never in a tick, a hook, a GET or on a kiosk device. The
// plugin decides itself who may (the family plugin: parents). No MACs.
//
// Since 1.259.0 a plugin may name the person it acts for itself —
// pause(userId, until, { actor }) / resume(userId, { actor }) /
// extend(userId, minutes, { actor }): an automation the person set up (the
// family plugin: a rule runs in the background, or inside the request of
// somebody else — the actor is whoever made the rule, and the plugin checks
// that this person may still decide). Logged as "automatically for …".

/** The enabled person a plugin names as the actor of an automation (args.actor), or null when it names none. */
function namedActor(args) {
  const id = args && args.actor;
  if (id == null) return null;
  need(Number.isSafeInteger(id) && id > 0, 'ERR_INVALID', 'actor: a user id');
  need(db().prepare('SELECT 1 FROM users WHERE id = ? AND enabled = 1').get(id), 'ERR_INVALID', 'actor: unknown or disabled person');
  return id;
}

function internetCall(plugin, op, args) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.homeInternet === true, 'ERR_HOME_INTERNET_DENIED', 'this plugin has no homeInternet permission');
  const hi = require('../homeInternet');
  const uid = args && args.userId;
  need(Number.isSafeInteger(uid) && uid > 0, 'ERR_INVALID', 'invalid user id');
  try {
    if (op === 'status') return hi.status(uid);
    // a named actor counts wherever the call comes from: a rule that runs inside the request of somebody else
    // (a child's phone reports "at home") still acts for the person who made the rule
    const named = namedActor(args);
    const actors = named ? [named] : require('./personContext').writers(plugin.id);
    need(actors.length > 0, 'ERR_NOT_PERSON', 'only inside a changing request (POST/PUT/PATCH/DELETE) of a signed-in person, or with { actor }');
    const ctx = { pluginId: plugin.id, actors, automated: !!named };
    if (op === 'pause') return hi.pause(uid, args.until, ctx);
    if (op === 'resume') return hi.resume(uid, ctx);
    if (op === 'extend') return hi.extend(uid, args.minutes, ctx);
  } catch (e) {
    if (e && (e.code === 'ERR_INVALID' || e.code === 'ERR_NOT_FOUND')) throw new HostApiError(e.code, e.message);
    throw e;
  }
  throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
}

// ─── DNS protection of the VPN devices (permissions.vpnDns) ─────────────
//
// gc.vpnDns.* — services/vpnDns.js. The server filters (its own filter
// service behind dnsmasq); the plugin says what is blocked for whom, suspends
// the protection and reads counters. Reading works anywhere (also in a tick or
// a hook). Changes need an acting person:
//   - the one person with a changing request (POST/PUT/PATCH/DELETE) to this
//     plugin in flight, or
//   - the person the plugin names itself — { actor: userId } — e.g. because
//     several people are changing something at once, or for an automation.
// The actor is written to the activity log. Settings, the restart of the
// filter service and the log need an administrator as
// the actor (ERR_NOT_ADMIN). Suspending is open to everybody; who may do it
// for whom and for how long is the plugin's decision — the host only keeps
// two fixed rules (ERR_FORBIDDEN): for all devices only an administrator,
// and for an administrator's devices nobody but an administrator or the
// owner.

const VPN_DNS_READ = new Set(['status', 'catalog', 'get', 'devices', 'lists', 'stats', 'test', 'pauses', 'log', 'homes']);
const VPN_DNS_ADMIN = new Set(['set', 'restart', 'clearLog', 'refreshLists']);
const VPN_DNS_CODES = new Set(['ERR_INVALID', 'ERR_NOT_FOUND', 'ERR_FORBIDDEN', 'ERR_NOT_PERSON', 'ERR_UNAVAILABLE', 'ERR_LOG_OFF', 'ERR_NOT_FILTERING',
  'ERR_PAGES_OFF', 'ERR_PAGE_SUFFIX', 'ERR_PAGE_DANGER', 'ERR_PAGE_DENIED', 'ERR_PAGE_LIMIT', 'ERR_NOT_HOME', 'ERR_GATEWAY_OLD', 'ERR_LIMIT', 'ERR_CHANGED', 'ERR_NOT_ADMIN']);
const VPN_DNS_PAGES = new Set(['grants', 'checkPage', 'recent', 'grant', 'endGrant']);
// the same at home without the VPN (services/homePages.js): a person's own device only inside their own request
const HOME_PAGES = new Set(['homeWhere', 'homeProve', 'homeGrants', 'homeCheckPage', 'homeRecent', 'homeGrant', 'homeEndGrant', 'homeRequest', 'homeWithdraw', 'homeRequests', 'homeAnswer']);
async function homePagesCall(plugin, op, a) {
  const hp = require('../homePages');
  const ctx = require('./personContext');
  const ids = (v) => (Array.isArray(v) ? new Set(v.filter((x) => Number.isSafeInteger(x)).slice(0, 500)) : new Set());
  const minor = (list) => { const s = ids(list); return (id) => s.has(id); };
  if (op === 'homeGrants') return hp.list(a.who && typeof a.who === 'object' ? a.who : {});
  // the request itself, only while the person who made it is still in it
  const ref = a.ref === undefined || a.ref === null ? null : require('./requestRefs').get(plugin.id, a.ref);
  const request = ref && ref.userId != null && ctx.has(plugin.id, ref.userId) ? ref : null;
  if (['homeWhere', 'homeProve', 'homeCheckPage', 'homeRecent'].includes(op)) {
    need(request, 'ERR_NOT_IN_REQUEST', `${op}(…, req) only while answering that request (req.homeRef)`);
    const u = db().prepare('SELECT id, username, display_name, role FROM users WHERE id = ? AND enabled = 1').get(request.userId);
    need(u, 'ERR_NOT_PERSON', 'unknown or disabled person');
    const actor = { id: u.id, name: u.display_name || u.username, role: u.role };
    if (op === 'homeWhere') return hp.where(request);
    if (op === 'homeProve') return hp.begin(request);
    if (op === 'homeRecent') return hp.recent({ actor, request });
    return hp.check(a.domain, { homeDevice: a.homeDevice, actor, request });
  }
  const act = vpnDnsActor(plugin, a);
  if (op === 'homeRequests') { need(act.actor.role === 'admin', 'ERR_NOT_ADMIN', 'only an administrator'); return hp.requests(minor(a.minors)); }
  const t = a.target && typeof a.target === 'object' ? a.target : {};
  const mine = request && request.userId === act.actor.id ? request : null;
  if (op === 'homeGrant') return hp.grant(t, { ...act, request: mine });
  if (op === 'homeEndGrant') return hp.end(t, act);
  if (op === 'homeAnswer') { need(!act.automated, 'ERR_NOT_PERSON', 'only inside a changing request of that administrator'); return hp.answer(t, act, minor(a.minors)); }
  need(mine, 'ERR_NOT_IN_REQUEST', `${op}(req) only while answering that request (req.homeRef)`);
  return op === 'homeRequest' ? hp.request({ actor: act.actor, request: mine }) : hp.withdraw({ actor: act.actor, request: mine });
}

/** { pluginId, actor: { id, name, role }, automated } of a changing gc.vpnDns call. */
function vpnDnsActor(plugin, args) {
  const ctx = require('./personContext');
  let id = namedActor(args);
  let automated = false;
  if (id) {
    automated = !ctx.has(plugin.id, id, { write: true });
  } else {
    const writers = ctx.writers(plugin.id);
    need(writers.length > 0, 'ERR_NOT_PERSON', 'only inside a changing request (POST/PUT/PATCH/DELETE) of a signed-in person, or with { actor }');
    need(writers.length === 1, 'ERR_NOT_PERSON', 'several people are changing something right now — name the acting person with { actor }');
    id = writers[0];
  }
  const u = db().prepare('SELECT id, username, display_name, role FROM users WHERE id = ? AND enabled = 1').get(id);
  need(u, 'ERR_NOT_PERSON', 'unknown or disabled person');
  return { pluginId: plugin.id, actor: { id: u.id, name: u.display_name || u.username, role: u.role }, automated };
}

async function vpnDnsCall(plugin, op, args) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.vpnDns === true, 'ERR_VPN_DNS_DENIED', 'this plugin has no vpnDns permission');
  const vd = require('../vpnDns');
  const a = args && typeof args === 'object' ? args : {};
  const pages = require('../vpnDnsPages');
  need(!(VPN_DNS_PAGES.has(op) || HOME_PAGES.has(op)) || plugin.manifest.permissions.vpnDnsPages === true, 'ERR_VPN_DNS_DENIED', 'this plugin has no vpnDnsPages permission');
  const who = a.who && typeof a.who === 'object' ? a.who : {};
  try {
    if (HOME_PAGES.has(op)) return await homePagesCall(plugin, op, a);
    if (op === 'grants') return pages.list(who);
    if (op === 'checkPage') return await pages.check(a.domain, who);
    // only for the person of the device, and only while that person is asking
    if (op === 'recent') return await pages.recent(who, (userId) => require('./personContext').has(plugin.id, userId));
    if (VPN_DNS_READ.has(op)) {
      if (op === 'status') return vd.status();
      if (op === 'catalog') return vd.catalog();
      if (op === 'get') return vd.get();
      if (op === 'devices') return vd.devices();
      if (op === 'lists') return vd.lists();
      if (op === 'stats') return vd.stats(a.opts);
      if (op === 'pauses') return vd.pauses();
      if (op === 'homes') return vd.homes();
      if (op === 'log') return vd.log(a.query);
      return await vd.test(a.domain, a.who);
    }
    const ctx = vpnDnsActor(plugin, a);
    if (VPN_DNS_ADMIN.has(op)) {
      need(ctx.actor.role === 'admin', 'ERR_NOT_ADMIN', 'only an administrator');
      if (op === 'set') return vd.set(a.patch, ctx);
      if (op === 'restart') return await vd.restart(ctx);
      if (op === 'clearLog') return vd.clearLog(ctx);
      return await vd.refreshLists();
    }
    if (op === 'pause') return vd.pause(a.target, ctx);
    if (op === 'resume') return vd.resume(a.target, ctx);
    if (op === 'grant') return await pages.grant(a.target, ctx);
    if (op === 'endGrant') return pages.end(a.target, ctx);
  } catch (e) {
    if (e && VPN_DNS_CODES.has(e.code)) throw new HostApiError(e.code, e.message);
    throw e;
  }
  throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
}

// ─── Messenger bridges (permissions.bridges) ───────────────────────────
//
// gc.bridges.* — services/bridges (docs/feature-messenger-bridges.md). The
// bridges to outside messengers run next to the server; a plugin never talks
// to them itself. status() is free to read. configure() only inside a
// changing request of an administrator. Everything about a person's own link
// (flows, start, step, cancel, logins, logout) only while THAT person has a
// request to this plugin in flight — nobody links, reads or unlinks for
// somebody else, not the plugin in a tick and not an administrator. The one
// exception ends a link and never makes or reads one: unlinkFor({ userId,
// network, actor }) — a parent taking a child's permission back. `actor`
// must be a person with a changing request in flight right now (to this
// plugin or to the plugin whose service call this plugin is answering), the
// target is never an administrator, and the call is written to the activity
// log with both. Whether the actor is that child's parent is the plugin's
// rule (the family plugin's roles).
// Version 3 (messages): events.pull / events.ack hand the plugin what the
// bridges delivered for ALL linked people (the plugin files it into each
// person's chats) and need no person — they read no bridge and send nothing.
// send, react, redact, read and typing act AS a person towards the outside
// messenger: only inside a changing request of exactly that person. chats()
// only inside a request of that person.
// Version 4 (files, a new chat by number): media.fetch({ userId, network, ref }) streams a file the bridges
// delivered for that person (a reference from an event — never an address) into THIS plugin's media, with
// GateControl's virus scan, like gc.media.fetch; it needs no person (it sends nothing and reads only what was
// delivered for them). send() takes a file of this plugin (message.media.mediaId) — only one the virus scan let
// through. resolve / createDm ask the bridge about a phone number: inside a changing request of that person.
// Version 5 (history, health): history.get / history.set — what of the older messages a person wants — inside a
// request (set: a changing request) of that person. history.pull / history.ack hand the plugin the history the
// people wanted (it files it at night in small portions) and need no person, like events.pull. health({ userIds,
// network }) reads the state of those people's logins at the bridge (a phone not seen for 12 days, a version the
// messenger turns away) without a person: it sends nothing and names nobody. A file taken over with media.fetch may
// go at the homeserver afterwards (services/bridges mediaFetched).
// Version 6 (a new chat with a contact): contacts / matchNumbers read the person's contacts at the bridge (its own
// store — no question to the messenger) inside a request of that person; createDmByRef starts a chat with one of them
// by its sealed reference inside a changing request of that person. No number, id or address goes to the plugin.
// Version 8 (the user profile, docs/feature-user-profile.md): matchAccounts — which of the person's contacts at the
// bridge are accounts here ({ contactId, userId, strength, via }) — inside a request of that person; the comparison
// stays in the server (services/profile.matchContacts). (Version 7 is the channels of chats v2.)
// Version 9 (chats v2, persons): recognition.get / recognition.set — the person's own consent "Andere dürfen mich an
// meinem WhatsApp erkennen" (the profile's "Erkennung"), asked by the messenger where WhatsApp is linked — inside a request
// (set: a changing request) of that person; set goes through services/profile.update (time of the answer, activity log).
// Version 10 (stage 7a, Signal): the network 'signal' everywhere a network is named; recognition per network ('whatsapp',
// 'signal', 'telegram'); nothing else changes here — what differs per network lies in services/bridges (NET).
// Version 11 (stage 7b, Telegram): the network 'telegram'; configure({ telegramApp }) takes the administrator's Telegram
// application id (kept encrypted by services/bridges, never returned or logged — nothing here keeps or logs the
// arguments of a host call); login.step passes the number, the code and the password of a Telegram login straight on.
// Version 13 (old media from the phone): configure({ mediaRequests }) — passed on like every other key of the patch.

const BRIDGES_CODES = new Set(['ERR_INVALID', 'ERR_BRIDGES_UNAVAILABLE', 'ERR_BRIDGE_UNREACHABLE', 'ERR_BRIDGE', 'ERR_BUSY', 'ERR_RATE_LIMIT']);
const BRIDGE_FILE_TIMEOUT_MS = 200000;

/** gc.bridges.media.fetch: a file of a bridged chat into the plugin's media → { mediaId, mime, bytes, name, scan } */
async function bridgeFetch(plugin, br, a) {
  const media = needMedia(plugin);
  const decl = media.declOf(plugin);
  need(a.name == null || (typeof a.name === 'string' && a.name.length <= 4096), 'ERR_INVALID', 'invalid name');
  need(media.usage(plugin.id).bytes < media.quotaOf(plugin), 'ERR_MEDIA_QUOTA', 'media quota exhausted');
  let file;
  try { file = await br.openFile(a.userId, a.network, a.ref, { max: decl.maxBytes }); } catch (e) {
    if (e && e.reason === 'too_large') throw new HostApiError('ERR_MEDIA_TOO_LARGE', `the file is larger than ${decl.maxBytes} bytes`);
    throw e;
  }
  // the type the homeserver names; a file of another type is kept as a download when the plugin takes those
  let mime = media.baseType(file.mime);
  if (!media.typeAllowed(decl, mime) && media.typeAllowed(decl, 'application/octet-stream') && !/^(image|audio|video)\//.test(mime)) mime = 'application/octet-stream';
  if (!media.typeAllowed(decl, mime)) { file.stream.destroy(); throw new HostApiError('ERR_MEDIA_TYPE', `type ${mime || '(none)'} is not declared in media.types`); }
  try {
    return await media.storeStream(plugin, file.stream, { length: file.length, mime, name: a.name == null ? null : a.name, owner: null, scanKind: 'bridge' });
  } catch (e) {
    file.stream.destroy();
    if (e instanceof media.MediaError && MEDIA_ERRORS[e.code]) throw new HostApiError(MEDIA_ERRORS[e.code], e.code === 'empty' ? 'the file is empty' : e.code);
    if (e instanceof media.MediaError) throw Object.assign(new HostApiError('ERR_BRIDGE_UNREACHABLE', 'the file did not arrive whole', 'unreachable'), { detail: e.code });
    throw e;
  }
}

// A file that could not be fetched: one warning per plugin and code/reason in FETCH_WARN_MS — the code and the reason
// only (never the reference, a name or an address), so "wird geladen" that never ends shows in the server's log.
const FETCH_WARN_MS = 3600000;
const fetchWarned = new Map();
function noteFetchFailure(plugin, e) {
  const code = String((e && e.code) || 'error').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40);
  const reason = e && typeof e.reason === 'string' ? e.reason.replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) : null;
  const k = `${plugin.id}|${code}|${reason}`;
  const now = Date.now();
  if (now - (fetchWarned.get(k) || 0) < FETCH_WARN_MS) return;
  if (fetchWarned.size > 200) fetchWarned.clear();
  fetchWarned.set(k, now);
  const detail = e && typeof e.detail === 'string' ? e.detail.replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) : undefined;
  logger.warn({ plugin: plugin.id, code, reason, detail }, 'bridges: a file was not fetched');
}

/** A file of this plugin to be sent over a bridge: its own, stored, let through by the virus scan → what bridges.send reads. */
function bridgeFile(plugin, mediaId) {
  const media = needMedia(plugin);
  need(typeof mediaId === 'string' && media.ID_RE.test(mediaId), 'ERR_INVALID', 'media.mediaId: a media id');
  const r = media.row(plugin.id, mediaId);
  need(r, 'ERR_NOT_FOUND', 'no such media of this plugin');
  needServable(r);
  return { key: `${plugin.id}:${r.id}`, length: r.bytes, mime: r.mime, source: () => media.readRange(r, 0, r.bytes - 1) };
}

async function bridgesCall(plugin, op, args) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.bridges === true, 'ERR_BRIDGES_DENIED', 'this plugin has no bridges permission');
  const br = require('../bridges');
  const a = args && typeof args === 'object' ? args : {};
  try {
    if (op === 'status') return br.status();
    if (op === 'configure') {
      const ctx = vpnDnsActor(plugin, {});
      need(ctx.actor.role === 'admin', 'ERR_NOT_ADMIN', 'only an administrator');
      return br.configure(a.patch, ctx);
    }
    if (op === 'events.pull') return br.events.pull({ after: a.after, limit: a.limit });
    if (op === 'events.ack') return br.events.ack(a.upTo);
    // version 5: the history the people wanted, and the state of their logins — no person needed
    if (op === 'history.pull') return br.history.pull({ limit: a.limit, chatId: a.chatId, userId: a.userId });
    if (op === 'history.ack') return br.history.ack(a.seqs);
    if (op === 'health') return await br.health({ userIds: a.userIds, network: a.network });
    const uid = a.userId;
    need(Number.isSafeInteger(uid) && uid > 0, 'ERR_INVALID', 'invalid user id');
    if (op === 'media.fetch') {
      let r;
      try { r = await bridgeFetch(plugin, br, a); } catch (e) { noteFetchFailure(plugin, e); throw e; }
      // version 5: taken over — the homeserver's copy may go
      try { br.mediaFetched(uid, a.ref); } catch { /* noted at the next fetch */ }
      return r;
    }
    if (op === 'unlinkFor') {
      const actorId = a.actor;
      need(Number.isSafeInteger(actorId) && actorId > 0 && actorId !== uid, 'ERR_INVALID', 'actor: another person');
      need(require('./personContext').writing(actorId), 'ERR_NOT_PERSON', 'only while the acting person has a changing request (POST/PUT/PATCH/DELETE) in flight');
      const actor = db().prepare('SELECT id, username, display_name FROM users WHERE id = ? AND enabled = 1').get(actorId);
      need(actor, 'ERR_NOT_PERSON', 'unknown or disabled person');
      const target = db().prepare('SELECT id, role FROM users WHERE id = ?').get(uid);
      need(target, 'ERR_INVALID', 'unknown user');
      need(target.role !== 'admin', 'ERR_BRIDGES_DENIED', "an administrator's link is never ended by somebody else");
      return await br.unlinkFor(uid, a.network, { actor: { id: actor.id, name: actor.display_name || actor.username }, pluginId: plugin.id });
    }
    const write = op !== 'login.flows' && op !== 'logins' && op !== 'chats' && op !== 'history.get' && op !== 'contacts' && op !== 'matchNumbers' && op !== 'matchAccounts' && op !== 'recognition.get';
    // a file to send: checked before anybody is asked (its own, servable)
    const file = op === 'send' && a.message && typeof a.message === 'object' && a.message.media != null
      ? bridgeFile(plugin, a.message.media && a.message.media.mediaId) : null;
    need(require('./personContext').has(plugin.id, uid, { write }), 'ERR_NOT_PERSON', write
      ? 'only inside a changing request (POST/PUT/PATCH/DELETE) of that person'
      : 'only inside a request of that person');
    if (op === 'login.flows') return await br.login.flows(uid, a.network);
    if (op === 'login.start') return await br.login.start(uid, a.network, a.flowId);
    if (op === 'login.step') return await br.login.step(uid, a.network, a.processId, a.stepId, a.kind, a.input);
    if (op === 'login.cancel') return await br.login.cancel(uid, a.network, a.processId);
    if (op === 'logins') return await br.logins(uid, a.network);
    if (op === 'logout') return await br.logout(uid, a.network, a.loginId);
    if (op === 'chats') return br.chats(uid, a.network);
    if (op === 'send') return await br.send(uid, a.network, a.chatId, a.message, file);
    if (op === 'resolve') return await br.resolve(uid, a.network, a.number);
    if (op === 'createDm') return await br.createDm(uid, a.network, a.number);
    // version 6: the person's contacts at the bridge
    if (op === 'contacts') return await br.contacts(uid, a.network, { query: a.query });
    if (op === 'matchNumbers') return await br.matchNumbers(uid, a.network, a.numbers);
    if (op === 'createDmByRef') return await br.createDmByRef(uid, a.network, a.ref);
    // version 8: which contacts are accounts here (the user profile)
    if (op === 'matchAccounts') return await br.matchAccounts(uid, a.network);
    // version 9: the person's consent to be recognised by the own WhatsApp (the user profile)
    if (op === 'recognition.get') return br.recognition.get(uid, a.network == null ? 'whatsapp' : a.network);
    if (op === 'recognition.set') return br.recognition.set(uid, a.allowed, { source: 'user', actorId: uid }, a.network == null ? 'whatsapp' : a.network);
    if (op === 'react') return await br.react(uid, a.network, a.chatId, a.reaction);
    if (op === 'redact') return await br.redact(uid, a.network, a.chatId, a.redaction);
    if (op === 'read') return await br.read(uid, a.network, a.chatId, a.messageId, a.status === true ? { status: true } : null);
    if (op === 'typing') return await br.typing(uid, a.network, a.chatId, a.on === true);
    if (op === 'history.get') return br.history.get(uid);
    if (op === 'history.set') return br.history.set(uid, a.days);
  } catch (e) {
    if (e && BRIDGES_CODES.has(e.code)) {
      const he = new HostApiError(e.code, e.code === 'ERR_BRIDGE' ? 'the bridge refused or failed' : e.message, e.reason);
      if (e.retryAfterS) he.retryAfterS = e.retryAfterS;
      throw he;
    }
    throw e;
  }
  throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
}

// ─── Home cache (permissions.homeCache, phase 3b) ──────────────────────
//
// gc.homeCache.offer({ mediaId, kind, userIds?, priority?, preview? }) /
// withdraw(mediaId, { preview? }) / lanHint(sha256 | { mediaId, preview? }, req)
// / lanHints([…], req) — services/homeCache.js. A plugin offers its own media
// (sha256 and size come from the stored file) and, since 1.249.0, GateControl's
// previews of it (media.previews); a lan hint only for the request it answers
// right now (req.homeRef, requestRefs.js), only when that client is in the home
// network of a gateway holding the file.

/** The sha256 a lan hint is asked for (sha256 | { mediaId, preview? }) — only of blobs this plugin offered, else null. */
async function hintSha(plugin, what) {
  const hc = require('../homeCache');
  const w = what && typeof what === 'object' ? what : {};
  let sha = typeof w.sha256 === 'string' ? w.sha256.toLowerCase() : null;
  if (!sha && typeof w.mediaId === 'string') {
    if (w.preview != null) {
      need(hc.PREVIEW_SIZES.includes(w.preview), 'ERR_INVALID', 'preview: small or large');
      sha = await hc.previewSha(plugin.id, w.mediaId, w.preview);
      if (!sha) return null;
    } else {
      const r = require('./media').row(plugin.id, w.mediaId);
      need(r, 'ERR_NOT_FOUND', 'no such media of this plugin');
      sha = String(r.sha256 || '').toLowerCase();
    }
  }
  need(typeof sha === 'string' && /^[0-9a-f]{64}$/.test(sha), 'ERR_INVALID', 'sha256: 64 hex characters');
  // only what this plugin offered (never another plugin's file or an app update by guessing its sha256)
  const own = db().prepare("SELECT 1 FROM home_cache_blobs WHERE sha256 = ? AND source IN ('plugin', 'preview') AND plugin_id = ?").get(sha, plugin.id);
  return own ? sha : null;
}

async function homeCacheCall(plugin, op, args) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.homeCache === true, 'ERR_HOME_CACHE_DENIED', 'this plugin has no homeCache permission');
  const hc = require('../homeCache');
  const a = args && typeof args === 'object' ? args : {};
  try {
    if (op === 'offer') return await hc.offer(plugin.id, a, { plugin });
    if (op === 'withdraw') return hc.withdraw(plugin.id, a.mediaId, { preview: a.preview == null ? null : a.preview });
    if (op === 'lanHint' || op === 'lanHints') {
      const ctx = require('./requestRefs').get(plugin.id, a.ref);
      need(ctx, 'ERR_NOT_IN_REQUEST', `${op}(…, req) only while answering that request (req.homeRef)`);
      if (op === 'lanHint') {
        const sha = await hintSha(plugin, a);
        return sha ? await hc.lanFor(ctx, sha) : null;
      }
      need(Array.isArray(a.items) && a.items.length <= hc.HINTS_MAX, 'ERR_INVALID', `items: up to ${hc.HINTS_MAX}`);
      // one bad entry is null, not the whole answer
      const shas = [];
      for (const it of a.items) {
        try { shas.push(await hintSha(plugin, typeof it === 'string' ? { sha256: it } : it)); } catch (e) {
          if (!(e instanceof HostApiError)) throw e;
          shas.push(null);
        }
      }
      return await hc.lanForMany(ctx, shas);
    }
  } catch (e) {
    if (e && ['ERR_INVALID', 'ERR_NOT_FOUND', 'ERR_PREVIEW_PENDING', 'ERR_MEDIA_DENIED'].includes(e.code) && !(e instanceof HostApiError)) throw new HostApiError(e.code, e.message);
    throw e;
  }
  throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
}

// ─── Drucken & Scannen (permissions.print, phase 3c) ───────────────────
//
// gc.print.devices() / discover() / submit() / testPage() / job() / jobs() /
// cancel() / pages() / scan() / scanStatus() / cancelScan() / pdf() /
// ocrAvailable() / ocr() / ocrStatus() / cancelOcr() —
// services/homePrint.js, docs/plugins.md "Print & scan". The plugin names
// device ids only; jobs and scans belong to the plugin that made them, files
// are its own media. Rights per person are the plugin's to check before
// each call — the host checks that the person exists and is enabled.

async function printCall(plugin, op, args, ctx) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.print === true, 'ERR_PRINT_DENIED', 'this plugin has no print permission');
  const hp = require('../homePrint');
  const a = args && typeof args === 'object' ? args : {};
  try {
    switch (op) {
      case 'devices': return hp.devices().map(hp.deviceView);
      case 'discover': return await hp.discover({ retrust: typeof a.retrust === 'string' ? a.retrust : null });
      case 'submit': return await hp.submit(plugin, a);
      case 'testPage': return await hp.testPage(plugin, a, (a.lang === 'en' || (ctx && ctx.lang === 'en')) ? 'en' : 'de');
      case 'job': return hp.job(plugin, a.id);
      case 'jobs': return hp.jobs(plugin, a);
      case 'cancel': return hp.cancel(plugin, a.id);
      case 'pages': return await hp.pagesOf(plugin, a);
      case 'scan': return await hp.scan(plugin, a);
      case 'scanStatus': return hp.scanStatus(plugin, a.id);
      case 'cancelScan': return await hp.cancelScan(plugin, a.id);
      case 'pdf': return await hp.makePdf(plugin, a);
      case 'ocrAvailable': return hp.ocrAvailable();
      case 'ocr': return await hp.ocr(plugin, a);
      case 'ocrStatus': return hp.ocrStatus(plugin, a.id);
      case 'cancelOcr': return await hp.cancelOcr(plugin, a.id);
      default: break;
    }
  } catch (e) {
    if (e instanceof hp.PrintError) throw new HostApiError(hp.HOST_CODES[e.code] || 'ERR_PRINT_FAILED', e.message, e.reason);
    throw e;
  }
  throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
}

// ─── Funk (permissions.radio, phase 3c step 2) ─────────────────────────
//
// gc.radio.sensors() — services/homeRadio.js pluginSensors(): only the
// Bluetooth sensors the administrator took over, of gateways with
// Bluetooth on; addresses of the sensors, never of anything else.
// gc.radio.zigbee() — pluginZigbee(): the devices of the gateways that run
// zigbee2mqtt (paired in GateControl, Gateway › Funk) with their values;
// gc.radio.command({ id, set }) — zigbeeCommand(): switch one of them
// ({ on, bri, ct, xy, hue, sat, cover, pos }, checked; the gateway sends it).

//
// Since 1.354.0 the administrator's actions of Gateway › Funk, for a plugin page ("Gateway ersetzen" in Smart Home) —
// only for an administrator whose request to this plugin is in flight right now (personContext.js; a changing one
// for the actions), the same as the admin API of the tab (routes/api/gatewayRadio.js) and logged like it:
// gc.radio.gateways(actorId) — the gateways with their radio (stack, pairing, Touchlink; for the Smart Home plugin
// also whether "Im Smart Home einbinden" is offered and the index of its access target);
// gc.radio.pair(gatewayId, { seconds, actorId }) / pairState(gatewayId, actorId) — "Anlernen starten" and its
// remaining time with the devices that joined last; gc.radio.touchlinkScan / touchlinkResult / touchlinkIdentify /
// touchlinkReset (capability radio-touchlink); gc.radio.connectSmarthome(gatewayId, actorId) — "Im Smart Home
// einbinden" (only the Smart Home plugin: route, access target, deCONZ unlocked, its hook connectFromGateway).

// gc.radio.events(gatewayId, { actorId, since, ieee, limit }) — the Zigbee events of a gateway (last 48 hours, its ring
// buffer; capability radio-diag) for the timeline „Was ist passiert?“ of the Smart Home plugin: fetched from the
// gateway only on this call, never stored here (services/zigbeeDiag.js events).
const RADIO_ADMIN_OPS = new Set(['gateways', 'pair', 'pairState', 'touchlinkScan', 'touchlinkResult', 'touchlinkIdentify', 'touchlinkReset', 'connectSmarthome', 'events']);
const RADIO_READS = new Set(['gateways', 'pairState', 'touchlinkResult', 'events']);
// what "Im Smart Home einbinden" answers (gatewayWizard WizardError codes) → the host error
const RADIO_LINK_CODES = { not_found: 'ERR_NOT_FOUND', plugin_not_running: 'ERR_NOT_RUNNING' };

/** The administrator behind a radio action: signed in, enabled, his request to this plugin in flight. → { id, username } */
function radioActor(plugin, actorId, write) {
  const id = Number(actorId);
  need(Number.isSafeInteger(id) && id > 0, 'ERR_INVALID', 'actorId: the administrator of the request');
  const u = db().prepare('SELECT username, role, enabled FROM users WHERE id = ?').get(id);
  need(u && u.enabled === 1 && u.role === 'admin' && require('./personContext').has(plugin.id, id, { write }), 'ERR_FORBIDDEN',
    write ? 'only an administrator, in a changing request of his to this plugin' : 'only an administrator, in a request of his to this plugin');
  return { id, username: u.username };
}

function radioAudit(plugin, actor, g, event, text, details = {}) {
  try {
    require('../activity').log(event, text, { source: 'admin', severity: 'info', details: { peer_id: g.id, user: actor.username, plugin: plugin.id, ...details } });
  } catch { /* best-effort */ }
}

/** gc.radio.gateways(): every enabled gateway with the radio function. */
function radioGateways(plugin) {
  const hr = require('../homeRadio');
  const gf = require('../gatewayFeatures');
  const wizard = require('../gatewayWizard');
  const own = plugin.id === wizard.SMARTHOME_PLUGIN;
  const rows = db().prepare("SELECT p.id, m.alive FROM peers p JOIN gateway_meta m ON m.peer_id = p.id WHERE p.enabled = 1 AND p.peer_type = 'gateway' ORDER BY p.name, p.id").all();
  const out = [];
  for (const r of rows) {
    let g;
    try { g = gf.needGateway(r.id); } catch { continue; }
    const tel = gf.telemetryOf(g);
    if (!hr.supported(tel)) continue;
    const s = hr.normalizeSettings(gf.get(g.id).radio);
    const item = { id: g.id, name: g.name, online: r.alive === 1, stack: s.zigbee === false ? null : s.stack, touchlink: hr.touchlinkSupported(tel) };
    if (own) {
      const st = wizard.setupStatus(g.id);
      item.smarthome = { offer: wizard.smarthomeOffer(g.id, s), index: st && st.smarthome.assigned ? st.smarthome.index : null };
    }
    out.push(item);
  }
  return { gateways: out };
}

/** gc.radio.connectSmarthome(): what POST /api/v1/gateways/:id/smarthome does, for the Smart Home plugin itself. */
async function radioConnect(plugin, gatewayId) {
  const wizard = require('../gatewayWizard');
  need(plugin.id === wizard.SMARTHOME_PLUGIN, 'ERR_FORBIDDEN', 'only the Smart Home plugin');
  const g = require('../gatewayFeatures').needGateway(gatewayId);
  try {
    const out = await wizard.connectSmarthome(g.id, {});
    let unlocked = false;
    try { unlocked = !!(await require('../homeRadio').unlock(g.id)).accepted; } catch { unlocked = false; }
    // logged by the wizard (plugin_target_changed, smarthome_gateway_linked)
    const smarthome = await wizard.linkSmarthome(g.id, { index: out.target.index, unlocked });
    return { index: out.target.index, routeCreated: out.route.created, unlocked, smarthome };
  } catch (e) {
    if (e instanceof wizard.WizardError) throw new HostApiError(RADIO_LINK_CODES[e.code] || 'ERR_SMARTHOME_LINK', e.message, e.code);
    throw e;
  }
}

async function radioCall(plugin, op, args) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.radio === true, 'ERR_RADIO_DENIED', 'this plugin has no radio permission');
  const hr = require('../homeRadio');
  const a = args && typeof args === 'object' ? args : {};
  const actor = RADIO_ADMIN_OPS.has(op) ? radioActor(plugin, a.actorId, !RADIO_READS.has(op)) : null;
  try {
    if (op === 'sensors') return hr.pluginSensors();
    if (op === 'zigbee') return hr.pluginZigbee();
    if (op === 'command') return await hr.zigbeeCommand(a.id, a.set);
    if (op === 'gateways') return radioGateways(plugin);
    if (op === 'connectSmarthome') return await radioConnect(plugin, a.gatewayId);
    const g = require('../gatewayFeatures').needGateway(a.gatewayId);
    if (op === 'pairState') return await hr.pairState(g.id);
    if (op === 'events') {
      const alive = db().prepare('SELECT alive FROM gateway_meta WHERE peer_id = ?').get(g.id);
      const out = await require('../zigbeeDiag').events(g.id, { since: a.since, ieee: a.ieee, limit: a.limit });
      return { gateway: { id: g.id, name: g.name, online: !!(alive && alive.alive === 1) }, events: out.events };
    }
    if (op === 'touchlinkResult') return (await hr.touchlinkResult(g.id)).touchlink;
    if (op === 'pair') {
      need(a.seconds == null || (Number.isInteger(a.seconds) && a.seconds >= 60 && a.seconds <= 254), 'ERR_INVALID', 'seconds: 60…254');
      const seconds = a.seconds == null ? 180 : a.seconds;
      const r = await hr.pair(g.id, seconds);
      radioAudit(plugin, actor, g, 'gateway_zigbee_pairing', `Zigbee pairing started on gateway "${g.name}"`, {});
      return { accepted: r.accepted === true, seconds, permitUntil: new Date(Date.now() + seconds * 1000).toISOString() };
    }
    if (op === 'touchlinkScan') return await hr.touchlinkScan(g.id);
    if (op === 'touchlinkIdentify') return await hr.touchlinkAction(g.id, 'identify', a.ieee);
    if (op === 'touchlinkReset') {
      const r = await hr.touchlinkAction(g.id, 'reset', a.ieee);
      const ieee = String(a.ieee).trim().toLowerCase();
      const name = typeof a.name === 'string' ? a.name.replace(/\p{Cc}/gu, ' ').trim().slice(0, 60) : '';
      radioAudit(plugin, actor, g, 'gateway_zigbee_touchlink_reset', `Lamp ${ieee}${name ? ' (' + name + ')' : ''} reset over Touchlink on gateway "${g.name}"`, { ieee, ...(name ? { lamp: name } : {}) });
      return r;
    }
  } catch (e) {
    if (e instanceof hr.RadioError) throw new HostApiError(hr.HOST_CODES[e.code] || 'ERR_RADIO_FAILED', e.message, e.code);
    if (e instanceof require('../gatewayFeatures').FeatureError && e.code === 'not_found') throw new HostApiError('ERR_NOT_FOUND', 'gateway not found');
    throw e;
  }
  throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
}

// ─── Kameras im Heimnetz (permissions.cameras, phase 3c step 4) ───────
//
// gc.cameras.available() / list() / discover() / test() / add() / update() /
// remove() / snapshot() / snapshotUrl() / live() / events() / deleteEvent() —
// services/homeCameras.js, docs/plugins.md "Cameras". The plugin never gets a
// camera password back; live video only for a request from the VPN or the
// server's LAN (req.homeRef, requestRefs.js). Who may see which camera is the
// plugin's to check.

async function camerasCall(plugin, op, args) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.cameras === true, 'ERR_CAMERAS_DENIED', 'this plugin has no cameras permission');
  const hc = require('../homeCameras');
  const a = args && typeof args === 'object' ? args : {};
  try {
    switch (op) {
      case 'available': return hc.available();
      case 'list': return hc.list();
      case 'discover': return await hc.discover({ gatewayId: a.gatewayId == null ? undefined : a.gatewayId });
      case 'test': return await hc.test(a.opts);
      case 'add': return await hc.add(plugin, a.opts);
      case 'update': return hc.update(a.id, a.patch);
      case 'remove': return await hc.remove(a.id, a.opts || {});
      case 'snapshot': return await hc.snapshot(a.id, a.opts || {});
      case 'snapshotUrl': return hc.snapshotUrl(plugin.id, a.id);
      case 'live': return await hc.live(plugin.id, a.id, require('./requestRefs').get(plugin.id, a.ref));
      case 'events': return hc.events(plugin.id, a.opts || {});
      case 'deleteEvent': return await hc.deleteEvent(a.id);
      default: break;
    }
  } catch (e) {
    if (e instanceof hc.CameraError) throw new HostApiError(hc.HOST_CODES[e.code] || 'ERR_CAMERA_FAILED', e.message);
    throw e;
  }
  throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
}

// ─── Hausalarm (permissions.homeAlarm) ────────────────────────────────
//
// gc.homeAlarm.state() / events({ after, limit }) / gateways() and the hook
// homeAlarm (gc.homeAlarm.on) — services/homeAlarm.js, docs/plugins.md
// "Home alarm". The WLAN-Wächter's transitions (raised / cleared) with level,
// kind, cause, gateway and counters; never a MAC address or a BSSID.

function homeAlarmCall(plugin, op, args) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.homeAlarm === true, 'ERR_HOME_ALARM_DENIED', 'this plugin has no homeAlarm permission');
  const ha = require('../homeAlarm');
  const a = args && typeof args === 'object' ? args : {};
  try {
    switch (op) {
      case 'state': return ha.state();
      case 'gateways': return ha.gateways();
      case 'events': {
        const o = a.opts && typeof a.opts === 'object' ? a.opts : {};
        return ha.events({ after: o.after == null ? 0 : o.after, limit: o.limit == null ? undefined : o.limit });
      }
      default: break;
    }
  } catch (e) {
    if (e instanceof ha.HomeAlarmError) throw new HostApiError('ERR_INVALID', e.message);
    throw e;
  }
  throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
}

// ─── Videos umwandeln (permissions.transcode) ─────────────────────────
//
// gc.transcode.available() / report() / status() / probe() / submit() / cancel() /
// pause() / resume() / ack() / restore() / purge() / settings() —
// services/homeTranscode.js, docs/plugins.md "Video conversion" and the
// gateway's docs/transcode.md. The plugin decides which files, when and in
// which order; the host checks the gateway (capability, switch, online), the
// job id and that a path lies under a media folder of that gateway. Errors
// carry the gateway's own code as `reason` (bad_path, queue_full, no_space …).

async function transcodeCall(plugin, op, args) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.transcode === true, 'ERR_TRANSCODE_DENIED', 'this plugin has no transcode permission');
  const ht = require('../homeTranscode');
  const a = args && typeof args === 'object' ? args : {};
  try {
    switch (op) {
      case 'available': return ht.available();
      case 'report': return ht.report(a.gatewayId);
      case 'status': return await ht.status(a.gatewayId);
      case 'probe': return await ht.probe(a.gatewayId, a.path);
      case 'submit': return await ht.submit(plugin, a.opts);
      case 'cancel': return await ht.cancel(a.gatewayId, a.id);
      case 'pause': return await ht.pause(a.gatewayId, a.opts);
      case 'resume': return await ht.resume(a.gatewayId, a.opts);
      case 'ack': return await ht.ack(a.gatewayId, a.ids);
      case 'restore': return await ht.restore(plugin, a.gatewayId, a.id);
      case 'purge': return await ht.purge(plugin, a.gatewayId, a.opts);
      case 'settings': return ht.setSettings(plugin, a.gatewayId, a.opts);
      default: break;
    }
  } catch (e) {
    if (e instanceof ht.TranscodeError) throw new HostApiError(ht.HOST_CODES[e.code] || 'ERR_TRANSCODE_FAILED', e.message, e.reason);
    throw e;
  }
  throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
}

// ─── Fernzugriff (permissions.remote, services/remote, gc.remote version 9) ───
//
// gc.remote.session() / end() / sessions() / vault.put|remove|info|list() /
// probe() / wake() / listener() / listener.remove() / listeners() / gateways() /
// hubAddress() / peerAddress() (version 2) /
// recordings.available|list|stream|remove() /
// vault.generate() / tmux.list() / hostKeys.pin|list|remove() (version 3) /
// screen() (version 4; mode control version 5; a PC as sender version 6) /
// candidates() / scan(), listener listenPort 'auto', wake by target.watch (version 7) /
// hostKeys.scan() / installKey() / testKey() / removeKey() / tmux.list windows / tmux.kill() / enrollment.* (version 9) /
// coreKey.* / gatewaySsh.list|open|end, credential 'gc:server', installKey coreKey (version 11)
// — docs/plugins.md "Remote access".
// The plugin names person and target; the core owns guacd, the session page,
// the tunnel and the secrets (a plugin only ever holds vault handles). Who may
// connect where is the plugin's to check before each call — the host checks
// that the person exists and is enabled and that the plugin is licensed.

async function remoteCall(plugin, op, args) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.remote === true, 'ERR_REMOTE_DENIED', 'this plugin has no remote permission');
  const remote = require('../remote');
  try {
    return await remote.call(plugin, op, args);
  } catch (e) {
    if (e && e.code === 'unknown_api') throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
    if (remote.isServiceError(e)) throw new HostApiError(remote.hostCode(e.code), e.message);
    throw e;
  }
}

// ─── Uploads to a home target (gc.net.uploadTarget → target.upload, since 1.193.0) ────
//
// gc.net.uploadTarget(id, path, { index, method, query, headers, form: {
// fields, file: { field, mediaId, name, mime } }, mediaFrom: { plugin,
// mediaId }, timeoutMs, binary }) — a multipart/form-data request (POST,
// or PUT) to an assigned home target like fetchTarget (same target and
// protocol checks, the route's headers win, no redirects), the file streamed
// from the media store: the plugin's own file (form.file.mediaId), or
// `mediaFrom` — a file of another plugin that could hand it over to this one
// (it lists one of this plugin's services). Answer like fetchTarget (≤ 5 MB).

const UPLOAD_TIMEOUT_DEFAULT_MS = 10 * 60 * 1000;
const UPLOAD_TIMEOUT_MAX_MS = 30 * 60 * 1000;
const FORM_FIELDS_MAX = 50;
const FORM_FIELDS_BYTES = 64 * 1024;
const FORM_NAME_RE = /^[\x21\x23-\x5b\x5d-\x7e]{1,100}$/; // printable ASCII without " and \
const MIME_SHAPE_RE = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,99}$/;

/** A name in a multipart header the way browsers write it (HTML: ", CR, LF percent-encoded). */
function formQuoted(v) { return String(v).replace(/"/g, '%22').replace(/\r/g, '%0D').replace(/\n/g, '%0A'); }

function uploadOptions(plugin, args) {
  const o = args && args.opts != null ? args.opts : {};
  need(typeof o === 'object' && !Array.isArray(o), 'ERR_INVALID', 'invalid options');
  need(o.method == null || o.method === 'POST' || o.method === 'PUT', 'ERR_INVALID', 'method must be POST or PUT');
  need(o.headers == null || (typeof o.headers === 'object' && !Array.isArray(o.headers)), 'ERR_INVALID', 'invalid headers');
  need(o.query == null || (typeof o.query === 'object' && !Array.isArray(o.query)), 'ERR_INVALID', 'invalid query');
  need(o.timeoutMs == null || Number.isFinite(o.timeoutMs), 'ERR_INVALID', 'invalid timeoutMs');
  const form = o.form;
  need(form && typeof form === 'object' && !Array.isArray(form), 'ERR_INVALID', 'form required');
  const fields = [];
  let size = 0;
  if (form.fields != null) {
    need(typeof form.fields === 'object' && !Array.isArray(form.fields), 'ERR_INVALID', 'invalid form.fields');
    for (const [k, v] of Object.entries(form.fields)) {
      need(FORM_NAME_RE.test(k), 'ERR_INVALID', 'invalid form field name');
      need(['string', 'number', 'boolean'].includes(typeof v), 'ERR_INVALID', 'form field values must be strings, numbers or booleans');
      fields.push([k, String(v)]);
      size += k.length + Buffer.byteLength(String(v));
    }
  }
  need(fields.length <= FORM_FIELDS_MAX && size <= FORM_FIELDS_BYTES, 'ERR_INVALID', 'form fields too large');
  const file = form.file;
  need(file && typeof file === 'object' && !Array.isArray(file), 'ERR_INVALID', 'form.file required');
  need(typeof file.field === 'string' && FORM_NAME_RE.test(file.field), 'ERR_INVALID', 'invalid form.file.field');
  need(file.name == null || (typeof file.name === 'string' && file.name.length <= 4096), 'ERR_INVALID', 'invalid form.file.name');
  need(file.mime == null || (typeof file.mime === 'string' && MIME_SHAPE_RE.test(file.mime.toLowerCase())), 'ERR_INVALID', 'invalid form.file.mime');
  const media = require('./media');
  let row;
  if (o.mediaFrom != null) {
    const mf = o.mediaFrom;
    need(file.mediaId == null, 'ERR_INVALID', 'form.file.mediaId or mediaFrom, not both');
    need(mf && typeof mf === 'object' && typeof mf.mediaId === 'string' && media.ID_RE.test(mf.mediaId), 'ERR_INVALID', 'invalid mediaFrom');
    const { ID_RE } = require('./constants');
    need(typeof mf.plugin === 'string' && ID_RE.test(mf.plugin), 'ERR_INVALID', 'invalid mediaFrom.plugin');
    let source = null;
    try { source = require('./registry').resolve(mf.plugin); } catch { source = null; }
    need(source && source.id !== plugin.id && handOverAllowed(source, plugin), 'ERR_MEDIA_DENIED', 'that plugin cannot hand files over to this one');
    row = media.row(source.id, mf.mediaId);
  } else {
    needMedia(plugin);
    need(typeof file.mediaId === 'string' && media.ID_RE.test(file.mediaId), 'ERR_INVALID', 'invalid form.file.mediaId');
    row = media.row(plugin.id, file.mediaId);
  }
  need(row, 'ERR_INVALID', 'unknown media id');
  needServable(row);
  const timeoutMs = Math.max(1000, Math.min(UPLOAD_TIMEOUT_MAX_MS, o.timeoutMs == null ? UPLOAD_TIMEOUT_DEFAULT_MS : o.timeoutMs));
  return {
    o, fields, row, timeoutMs, method: o.method || 'POST',
    field: file.field, name: media.cleanName(file.name) || row.name || row.id, mime: file.mime ? file.mime.toLowerCase() : row.mime,
  };
}

async function targetUpload(plugin, args) {
  const { id, index } = targetArgs(args);
  const path = String((args && args.path) || '/');
  need(path.startsWith('/') && path.length <= 4096 && !/[\s\\]/.test(path), 'ERR_INVALID', 'path must start with /');
  const u = uploadOptions(plugin, args);
  let ep;
  try { ep = await targets.resolve(plugin, id, index, 'http', netOpts()); } catch (e) { throw netError(e); }
  const hostPart = ep.host.includes(':') ? `[${ep.host}]` : ep.host;
  const base = new URL(`${ep.scheme}://${hostPart}:${ep.port}`);
  const url = new URL(path, base);
  if (url.origin !== base.origin) throw new HostApiError('ERR_INVALID', 'path leaves the target');
  for (const [k, v] of Object.entries(u.o.query || {})) {
    need(typeof k === 'string' && k.length <= 200 && ['string', 'number', 'boolean'].includes(typeof v), 'ERR_INVALID', 'invalid query');
    url.searchParams.append(k, String(v));
  }
  need(url.href.length <= 8192, 'ERR_INVALID', 'url too long');
  const boundary = `----GateControl${require('node:crypto').randomBytes(16).toString('hex')}`;
  const head = Buffer.from(u.fields.map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('')
    + `--${boundary}\r\nContent-Disposition: form-data; name="${u.field}"; filename="${formQuoted(u.name)}"\r\nContent-Type: ${u.mime}\r\n\r\n`, 'utf8');
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const media = require('./media');
  const row = u.row;
  async function* body() {
    yield head;
    for await (const part of media.readRange(row, 0, row.bytes - 1)) yield part;
    yield tail;
  }
  const headers = {};
  for (const [k, v] of Object.entries(u.o.headers || {})) if (k.toLowerCase() !== 'content-type') headers[k] = v;
  for (const k of Object.keys(headers)) if (ep.headers[k.toLowerCase()] !== undefined) delete headers[k];
  Object.assign(headers, ep.headers, { 'content-type': `multipart/form-data; boundary=${boundary}` });
  const check = async (next) => {
    const nu = new URL(next);
    if (nu.origin !== base.origin) return { ok: false, reason: 'redirect_off_target' };
    return { ok: true, url: nu, port: ep.port, address: ep.address, family: ep.family };
  };
  let res;
  try {
    res = await netPolicy.fetchWithPolicy(null, url.href, {
      method: u.method, headers, bodyStream: { length: head.length + row.bytes + tail.length, read: body },
      timeoutMs: u.timeoutMs, maxBytes: LIMITS.fetchResponseBytes, redirect: 'manual', check,
    });
  } catch (e) {
    if (String((e && e.message) || e) === 'timeout') throw new HostApiError('ERR_TIMEOUT', 'the upload did not finish in time');
    throw netError(e);
  }
  return fetchResult(res, u.o);
}

// ─── Mail (permissions.mail, services/plugins/mail/, since 1.216.0) ────
//
// gc.mail.imap.connect / session commands / smtp.send / smtp.verify / compose / parse /
// sanitize / autoconfig, dav.request (since 1.219.0, permissions.mail.dav) — docs/plugins.md "Mail". The host holds the IMAP
// sessions; their events go to the plugin process as { t: 'mail', id, ev, data }.

async function mailCall(plugin, api, args, ctx) {
  const mail = require('./mail');
  const o = netOpts();
  try {
    switch (api) {
      case 'mail.imap.connect': return await mail.imapConnect(plugin, args, ctx, o);
      case 'mail.imap.call': return await mail.imapCall(plugin, args);
      case 'mail.imap.close': return mail.imapClose(plugin, args);
      case 'mail.smtp.send': return await mail.smtpSend(plugin, args, o);
      case 'mail.smtp.verify': return await mail.smtpVerify(plugin, args, o);
      case 'mail.compose': return await mail.compose(plugin, args);
      case 'mail.parse': return await mail.parse(plugin, args);
      case 'mail.sanitize': return mail.sanitize(plugin, args);
      case 'mail.autoconfig': return await mail.autoconfig(plugin, args, o);
      case 'mail.dav.request': return await mail.davRequest(plugin, args, o);
      default: throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
    }
  } catch (e) {
    if (e instanceof HostApiError) throw e;
    if (e instanceof mail.MailError) {
      throw Object.assign(new HostApiError(e.code, String(e.message).slice(0, 300)), typeof e.serverText === 'string' ? { serverText: e.serverText } : {},
        typeof e.responseCode === 'string' ? { responseCode: e.responseCode } : {});
    }
    throw e;
  }
}

/** gc.http.fetchImage(url, { maxBytes, timeoutMs }) — permissions.network.images (fetchImage.js). */
async function fetchImageCall(plugin, args) {
  const fi = require('./fetchImage');
  try { return await fi.fetchImage(plugin, args, netOpts()); } catch (e) {
    if (e instanceof fi.ImageError) throw Object.assign(new HostApiError(e.code, e.message), Number.isInteger(e.status) ? { status: e.status } : {});
    throw e;
  }
}

// ─── AI requests (permissions.ai, services/ai/, since 1.214.0) ────
//
// gc.ai.available / status / extract / generate — docs/plugins.md "AI
// requests". The plugin names pictures by media id; the AI service reads
// them itself. No key and no picture byte ever reaches the plugin process.

// twice the request's time limit (+ 15 s) — at least 5 minutes for the local AI on a CPU (services/ai/local.js)
function aiCallTimeout(args) {
  return require('../ai').callLimitMs(args);
}

async function aiCall(plugin, op, args) {
  const ai = require('../ai');
  if (op === 'available') return ai.available(plugin, args);
  if (op === 'status') return ai.status(plugin);
  return ai.request(plugin, op, args);
}

/**
 * How long the host waits for one call (runtime.js): TIMEOUTS.hostCall,
 * longer for the calls moving big files (since 1.193.0).
 */
function callTimeout(api, args) {
  // gc.http.fetch with bodyMedia (since 1.217.0): a file streamed out, like target.upload
  if (api === 'target.upload' || (api === 'http.fetch' && args && args.opts && args.opts.bodyMedia != null)) {
    const o = args && args.opts;
    const t = o && Number.isFinite(o.timeoutMs) ? o.timeoutMs : UPLOAD_TIMEOUT_DEFAULT_MS;
    return Math.max(1000, Math.min(UPLOAD_TIMEOUT_MAX_MS, t)) + 5000;
  }
  if (api === 'media.handOver') return HANDOVER_TIMEOUT_MS;
  // gc.media.copy ends within media.COPY_TIMEOUT_MS itself (and may wait for a free copy slot first)
  if (api === 'media.copy') return require('./media').COPY_TIMEOUT_MS + 60 * 1000;
  // the other plugins' groupDeleting hooks run first (≤ 30 s in total)
  if (api === 'groups.remove') return 45000;
  // the licence server answers within 20 s (licensing.refresh), then the plugins are reconciled
  if (api === 'license.refresh') return 45000;
  // gc.ai: a provider call (+ correction round or fallback) within twice the request's time limit
  if (api === 'ai.extract' || api === 'ai.generate') return aiCallTimeout(args);
  // a file from Google Drive / OneDrive into the media store (cloud.js ends it within its own limit first)
  if (api === 'cloud.import') return require('./cloud').CALL_TIMEOUT_MS;
  // gc.mail: a connect within its timeoutMs, big messages and SMTP sends longer (mail/index.js)
  if (api.startsWith('mail.')) return require('./mail').callTimeout(api, args);
  if (api === 'http.fetchImage') return 20000;
  // gc.radio.connectSmarthome: route, access target, then the plugin's own hook connectFromGateway (≤ 60 s)
  if (api === 'radio.connectSmarthome') return 75000;
  // gc.remote.installKey: log in, sudo, write, test — within 40 s (keySetup.TOTAL_MS) and the login before it
  if (api === 'remote.installKey') return 70000;
  if (api === 'remote.testKey' || api === 'remote.removeKey' || api === 'remote.tmux.kill' || api === 'remote.tmux.list') return 45000;
  // gc.bridges: a file streamed from / to the homeserver (≤ 2 min), then the virus scan (≤ 15 s)
  if (api === 'bridges.media.fetch' || (api === 'bridges.send' && args && args.message && args.message.media != null)) return BRIDGE_FILE_TIMEOUT_MS;
  // gc.bridges.health: one question to the bridge per person (≤ 20 s each) — a plugin asks for a few at a time
  if (api === 'bridges.health') return 120000;
  // gc.print: a file up to 50 MB read, converted (sharp) and written; a PDF of up to 100 pages
  if (api === 'print.submit' || api === 'print.pdf' || api === 'print.testPage' || api === 'print.pages' || api === 'print.ocr') return 120000;
  // gc.edge.call: the call's own limit (≤ 30 s) and the way to the gateway and back
  if (api === 'edge.call') {
    const t = args && Number.isFinite(args.timeoutMs) ? Math.max(100, Math.min(30000, args.timeoutMs)) : 30000;
    return t + 5000;
  }
  return TIMEOUTS.hostCall;
}

function _resetBudgetsForTest() {
  if (process.env.NODE_ENV !== 'test') return;
  chatWindow.clear();
  chatUserWindow.clear();
  chatCounts.clear();
  servicesWindow.clear();
  serviceWindows.clear();
  notifyWindow.clear();
  dataWindow.clear();
  handOverWindow.clear();
  copySlots.clear();
}

// ─── Plugin-to-plugin actions (permissions.actions) ────
//
// gc.actions.list({ userId, lang, interactive?, withWidget? }) / gc.actions.get({ userId, actionId | plugin + id, lang, interactive?, withWidget? }) /
// gc.actions.run({ userId, actionId | plugin + id, params?, lang, state?, via?, interactive? }):
// the quick actions (quickActions.js) other plugins offer to one user, run as
// that user like the apps do — the target plugin gets the viewer
// { id, name, role, portal: true, loggedIn: true, automation: true, via: '<caller id>' }
// and decides itself. The user must exist and be enabled; the caller is never
// asked or run itself. Only plugins that may run (enabled, licensed,
// compatible, signed) and are running are asked (quickActions.eligible).
// `actionId` is the listed '<plugin>/<id>' (neither may contain '/');
// `params.state` / `state` ('on'|'off') is the state a toggle should end
// in, handled by quickActions.run like for the apps (`target` / the host's
// fallback, `unchanged`); `via`, when given, must be the caller's own id (the
// host always names the caller). `interactive: true` (needs
// permissions.actions { interactive: true }): a person pressed a button for
// exactly this action in the caller's UI just now — the target plugin then
// sees { ..., automation: false, interactive: true, via: '<caller id>' } and
// treats it like that person's tap in the apps. 60 runs per minute per
// calling plugin, an activity row `plugin_automation` per run naming the user
// and the caller (ids, the account's name and ok only — no text of either plugin).
// `withWidget: true` (list / get, since 1.181.0) adds each action's widget
// values (widgetView) — what a rule needs to compare a device value; `get`
// asks only the named plugin's hook and answers that one action or null.
// An action that is only under way answers `pending: true` and a `runId`;
// gc.actions.report({ runId, result, message? }) of the plugin that runs it
// says later how it ended (since 1.391.0, actionResults.js).

const ACTIONS_PER_MINUTE = 60;
const ACTIONS_WINDOW_MS = 60000;
const actionsWindow = new Map();
const LANGS = new Set(['de', 'en']);
const RUN_PARAMS = new Set(['state']);
// what quickActions.run answers when the action did not run → `code`
const RUN_CODES = new Map([
  ['not_found', 'ERR_NOT_FOUND'], ['invalid_state', 'ERR_INVALID_STATE'], ['state_unknown', 'ERR_STATE_UNKNOWN'],
  ['plugin_error', 'ERR_PLUGIN_FAILED'], ['timeout', 'ERR_TIMEOUT'],
]);

function needActions(plugin) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.actions, 'ERR_ACTIONS_DENIED', 'this plugin has no actions permission');
}

/**
 * `interactive` of a call: true (a person pressed the button in the caller's
 * UI) only with permissions.actions { interactive: true }; absent / null /
 * false = an automation run.
 */
function interactiveOf(plugin, args) {
  const v = args && args.interactive;
  if (v === undefined || v === null || v === false) return false;
  need(v === true, 'ERR_INVALID', 'interactive must be a boolean');
  need(plugin.manifest.permissions.actionsInteractive === true, 'ERR_ACTIONS_DENIED', 'this plugin may not run actions interactively (permissions.actions { interactive: true })');
  return true;
}

/**
 * The user an action runs for: an existing, enabled account → { user (viewer), lang }.
 * An automation run: { automation: true, via }; an interactive one:
 * { automation: false, interactive: true, via } — like that person's tap.
 */
function automationViewer(plugin, args, interactive = false) {
  const userId = args && args.userId;
  need(Number.isSafeInteger(userId) && userId > 0, 'ERR_INVALID', 'invalid user id');
  const lang = args.lang;
  need(lang == null || (typeof lang === 'string' && LANGS.has(lang)), 'ERR_INVALID', "lang must be 'de' or 'en'");
  const u = db().prepare('SELECT id, username, display_name, role, enabled, language FROM users WHERE id = ?').get(userId);
  need(u && u.enabled === 1, 'ERR_INVALID', 'unknown or disabled user');
  const own = typeof u.language === 'string' ? u.language.slice(0, 2).toLowerCase() : '';
  return {
    user: {
      id: u.id, name: u.display_name || u.username, role: u.role, portal: true, loggedIn: true,
      automation: !interactive, ...(interactive ? { interactive: true } : {}), via: plugin.id,
    },
    lang: lang || (LANGS.has(own) ? own : 'de'),
  };
}

/** The viewer of an earlier run, for its result (actionResults.js); throws for an account that is gone or disabled. */
function actionViewer(plugin, userId, interactive) { return automationViewer(plugin, { userId }, interactive); }

/** Count one run against the calling plugin's budget per minute. */
function actionsBudget(plugin) {
  const now = Date.now();
  const w = (actionsWindow.get(plugin.id) || []).filter((t) => now - t < ACTIONS_WINDOW_MS);
  need(w.length < ACTIONS_PER_MINUTE, 'ERR_RATE_LIMIT', `too many quick action runs (${ACTIONS_PER_MINUTE} per minute)`);
  w.push(now);
  actionsWindow.set(plugin.id, w);
}

/**
 * Should the person be asked before the plain run (a press of the button)?
 * `confirm`, or a toggle whose run switches into its `confirmWhen` state —
 * a plain run flips, so the state it ends in is the other one; a toggle
 * without a listed state could end in either, so it asks as well.
 */
function needsConfirm(a) {
  if (a.confirm === true) return true;
  if (a.kind !== 'toggle' || !a.confirmWhen) return false;
  if (a.state === null) return true;
  return (a.state === 'on' ? 'off' : 'on') === a.confirmWhen;
}

/** `withWidget` of a list / get call: true, or false when absent / null / false. */
function withWidgetOf(args) {
  const v = args && args.withWidget;
  if (v === undefined || v === null || v === false) return false;
  need(v === true, 'ERR_INVALID', 'withWidget must be a boolean');
  return true;
}

/**
 * The values of a (sanitised) widget another plugin gets with withWidget —
 * { value, unit, label, badge: { value, unit, label, state } | null,
 *   readings: [{ id, label, value, unit }], state, status } or null. No
 * controls, icons or power: reading values, not drawing the card.
 */
function widgetView(w) {
  if (!w) return null;
  return {
    value: w.value, unit: w.unit, label: w.label,
    badge: w.badge ? { value: w.badge.value, unit: w.badge.unit, label: w.badge.label, state: w.badge.state } : null,
    readings: w.readings.map((r) => ({ id: r.id, label: r.label, value: r.value, unit: r.unit })),
    state: w.state, status: w.status,
  };
}

/** One listed action as gc.actions.list / get answer it (+ widget with withWidget). */
function actionView(a, withWidget) {
  return {
    actionId: `${a.plugin}/${a.id}`, plugin: a.plugin, pluginName: a.pluginName, id: a.id, label: a.title, title: a.title,
    subtitle: a.subtitle, icon: a.icon, kind: a.kind, state: a.state, needsConfirm: needsConfirm(a), confirmWhen: a.confirmWhen,
    verbs: a.verbs, targets: a.targets, device: a.device,
    ...(withWidget ? { widget: widgetView(a.widget) } : {}),
  };
}

/**
 * gc.actions.list → [{ actionId, plugin, pluginName, id, label, title, subtitle, icon, kind, state,
 * needsConfirm, confirmWhen, verbs, targets, device, widget? }] of every other plugin
 * (widget only with withWidget: true).
 */
async function actionsList(plugin, args) {
  needActions(plugin);
  const interactive = interactiveOf(plugin, args);
  const withWidget = withWidgetOf(args);
  const { user, lang } = automationViewer(plugin, args, interactive);
  const all = await require('./quickActions').list(user, lang, { exclude: plugin.id });
  return all.map((a) => actionView(a, withWidget));
}

/** The action a run names: `actionId` '<plugin>/<id>', or `plugin` + `id` → { target, actionId }. */
function runTarget(plugin, args, ACTION_ID_RE) {
  const { ID_RE } = require('./constants');
  let target;
  let actionId;
  if (args.actionId !== undefined && args.actionId !== null) {
    need(args.plugin == null && args.id == null, 'ERR_INVALID', 'actionId or plugin + id, not both');
    const ref = args.actionId;
    need(typeof ref === 'string' && ref.length <= 129, 'ERR_INVALID', "actionId must be '<plugin>/<id>'");
    const slash = ref.indexOf('/');
    need(slash > 0, 'ERR_INVALID', "actionId must be '<plugin>/<id>'");
    target = ref.slice(0, slash);
    actionId = ref.slice(slash + 1);
  } else {
    target = args.plugin;
    actionId = args.id;
  }
  need(typeof target === 'string' && target.length >= 2 && target.length <= 64 && ID_RE.test(target), 'ERR_INVALID', 'invalid plugin id');
  let resolved = null;
  try { resolved = require('./registry').resolve(target); } catch { resolved = null; }
  need(target !== plugin.id && (!resolved || resolved.id !== plugin.id), 'ERR_INVALID', 'a plugin cannot use its own quick actions through gc.actions');
  need(typeof actionId === 'string' && ACTION_ID_RE.test(actionId), 'ERR_INVALID', 'invalid action id');
  return { target, actionId };
}

/** The state a run asks for: `params.state` or `state` (not both) — validated by quickActions.run. */
function runState(args) {
  const params = args.params;
  if (params === undefined || params === null) return args.state;
  need(typeof params === 'object' && !Array.isArray(params), 'ERR_INVALID', 'params must be an object');
  for (const k of Object.keys(params)) need(RUN_PARAMS.has(k), 'ERR_INVALID', `unknown param ${String(k).slice(0, 32)}`);
  if (params.state === undefined || params.state === null) return args.state;
  need(args.state === undefined || args.state === null, 'ERR_INVALID', 'state or params.state, not both');
  return params.state;
}

/**
 * gc.actions.get → one action of another plugin, exactly as list() would
 * answer it for that user (widget only with withWidget: true), or null when
 * that plugin does not offer it to the user (unknown, not eligible, not
 * listed, the hook failed). Only the named plugin's hook is asked; not
 * counted in the run budget.
 */
async function actionsGet(plugin, args) {
  needActions(plugin);
  const quickActions = require('./quickActions');
  need(args && typeof args === 'object', 'ERR_INVALID', 'invalid arguments');
  const { target, actionId } = runTarget(plugin, args, quickActions.ACTION_ID_RE);
  const withWidget = withWidgetOf(args);
  const interactive = interactiveOf(plugin, args);
  const { user, lang } = automationViewer(plugin, args, interactive);
  const found = (await quickActions.listOf(target, user, lang)).find((a) => a.id === actionId);
  return found ? actionView(found, withWidget) : null;
}

/**
 * gc.actions.run → { ok, message, state, unchanged, result?, code?, error? }:
 * result { message, state, unchanged } when the target plugin answered (or
 * the host skipped an unchanged toggle); ok false → code ERR_NOT_FOUND |
 * ERR_INVALID_STATE | ERR_STATE_UNKNOWN | ERR_PLUGIN_FAILED | ERR_TIMEOUT
 * (did not run; + error 'not_found'|'invalid_state'|'state_unknown'|
 * 'plugin_error'|'timeout') or ERR_ACTION_FAILED (ran, the plugin said no).
 * pending: true (only then there): under way, not done; + runId when the result will come (hook actionResult).
 */
async function actionsRun(plugin, args) {
  needActions(plugin);
  const quickActions = require('./quickActions');
  need(args && typeof args === 'object', 'ERR_INVALID', 'invalid arguments');
  const { target, actionId } = runTarget(plugin, args, quickActions.ACTION_ID_RE);
  need(args.via === undefined || args.via === null || args.via === plugin.id, 'ERR_INVALID', "via must be the calling plugin's own id");
  const want = runState(args);
  const interactive = interactiveOf(plugin, args);
  const { user, lang } = automationViewer(plugin, args, interactive);
  actionsBudget(plugin);
  const results = require('./actionResults');
  let resolved = null; // the plugin that answers, also for the id of one it replaced
  try { resolved = require('./registry').resolve(target); } catch { /* unknown: the run answers not_found */ }
  const runId = results.begin(resolved ? resolved.id : target);
  let r;
  try { r = await quickActions.run(target, actionId, user, lang, { state: want, runId }); } catch { r = { status: 502, body: { ok: false, error: 'plugin_error' } }; }
  const pending = r.status === 200 && r.body.pending === true;
  let open = false;
  try { open = results.answered(runId, { pending, caller: plugin.id, action: actionId, userId: user.id, interactive }); } catch (e) { logger.warn({ plugin: plugin.id, target, err: e.message }, 'quick action: open run not kept'); }
  const ok = r.status === 200 && r.body.ok === true;
  let out;
  if (r.status === 200) {
    const result = { message: r.body.message, state: r.body.state, unchanged: r.body.unchanged === true };
    out = { ok: r.body.ok, ...result, result, ...(ok ? {} : { code: 'ERR_ACTION_FAILED' }), ...(pending ? { pending: true } : {}), ...(open ? { runId } : {}) };
  } else {
    const error = r.body.error;
    out = { ok: false, message: null, state: null, unchanged: false, error, code: RUN_CODES.get(error) || 'ERR_PLUGIN_FAILED' };
  }
  try {
    require('../activity').log('plugin_automation', `Quick action "${actionId}" of plugin "${target}" run for user "${user.name}" via plugin "${plugin.id}"${interactive ? ' (interactive)' : ''} (${ok ? (pending ? 'pending' : 'ok') : 'failed'})`, {
      source: 'plugin', severity: ok ? 'info' : 'warning',
      details: {
        plugin: plugin.id, via: plugin.id, target, action: actionId, userId: user.id, ok,
        ...(interactive ? { interactive: true } : {}),
        ...(quickActions.TOGGLE_STATES.has(want) ? { state: want } : {}),
        ...(out.unchanged ? { unchanged: true } : {}),
        ...(pending ? { pending: true } : {}),
        ...(out.error ? { error: out.error } : {}),
      },
    });
  } catch { /* the run happened; the log is best-effort */ }
  return out;
}

/**
 * gc.actions.report → { accepted }: how a run that answered `pending` ended. Any plugin that offers quick actions; false for
 * a run that is not its own, is over, was reported already or never was — without saying which.
 */
function actionsReport(plugin, args) {
  need(plugin.manifest.permissions && plugin.manifest.permissions.portal, 'ERR_ACTIONS_DENIED', 'this plugin offers no quick actions (permissions.portal)');
  const results = require('./actionResults');
  need(args && typeof args === 'object', 'ERR_INVALID', 'invalid arguments');
  need(typeof args.runId === 'string' && results.RUN_ID_RE.test(args.runId), 'ERR_INVALID', 'invalid runId');
  need(typeof args.result === 'string' && results.RESULTS.has(args.result), 'ERR_INVALID', "result must be 'ok', 'failed' or 'unknown'");
  need(args.message === undefined || args.message === null || typeof args.message === 'string', 'ERR_INVALID', 'message must be a text');
  return { accepted: results.report(plugin.id, args) };
}

function _resetActionsBudgetForTest() {
  if (process.env.NODE_ENV === 'test') actionsWindow.clear();
}

/**
 * @param {object} plugin  registry entry (with manifest)
 * @param {string} api
 * @param {object} args
 */
async function handle(plugin, api, args, ctx) {
  switch (api) {
    case 'http.fetch': return httpFetch(plugin, args);
    case 'http.fetchImage': return fetchImageCall(plugin, args);
    case 'mail.imap.connect': case 'mail.imap.call': case 'mail.imap.close': case 'mail.smtp.send': case 'mail.smtp.verify':
    case 'mail.compose': case 'mail.parse': case 'mail.sanitize': case 'mail.autoconfig': case 'mail.dav.request':
      return mailCall(plugin, api, args, ctx);
    case 'ws.connect': return wsConnect(plugin, args, ctx);
    case 'ws.send': return wsSend(plugin, args);
    case 'ws.close': return wsClose(plugin, args);
    case 'target.tcp': return tcpConnect(plugin, args, ctx);
    case 'tcp.write': return tcpWrite(plugin, args);
    case 'tcp.end': sockOf(plugin, args).end(); return null;
    case 'tcp.destroy': sockOf(plugin, args).destroy(); return null;
    case 'tcp.setTimeout': sockOf(plugin, args).setTimeout(Math.max(0, Math.min(3600000, Number(args.ms) || 0))); return null;
    case 'target.fetch': return targetFetch(plugin, args);
    case 'target.upload': return targetUpload(plugin, args);
    case 'target.udp': return udpTarget(plugin, args);
    case 'targets.list': return targets.listFor(plugin);
    case 'discover': return discover(plugin, args);
    case 'storage.get': return (await needStorage(plugin).call('kv.get', { key: keyOf(args) })).value;
    case 'storage.set': await needStorage(plugin).call('kv.set', { key: keyOf(args), value: args.value }); return null;
    case 'storage.delete': return (await needStorage(plugin).call('kv.delete', { key: keyOf(args) })).deleted > 0;
    case 'storage.list': return (await needStorage(plugin).call('kv.list', { prefix: typeof args.prefix === 'string' ? args.prefix.slice(0, 200) : '' })).keys;
    case 'db.query': {
      const mode = ['all', 'get', 'run'].includes(args.mode) ? args.mode : 'all';
      return needStorage(plugin).call('query', { sql: args.sql, params: args.params, mode }, TIMEOUTS.db);
    }
    case 'db.exec': await needStorage(plugin).call('exec', { sql: args.sql }, TIMEOUTS.db); return null;
    case 'settings.all': return pluginSettings.forPlugin(plugin);
    case 'settings.get': { const all = await pluginSettings.forPlugin(plugin); const k = keyOf(args); return all[k] === undefined ? null : all[k]; }
    case 'settings.set': {
      const r = await pluginSettings.save(plugin, { [keyOf(args)]: args.value === undefined ? null : args.value }, { fromPlugin: true });
      if (!r.ok) throw new HostApiError('ERR_INVALID', 'invalid setting');
      return null;
    }
    case 'settings.setSecret': {
      const v = args && args.value;
      need(v === null || v === undefined || (typeof v === 'string' && v.length <= 4000), 'ERR_INVALID', 'invalid secret');
      const r = await pluginSettings.saveSecret(plugin, keyOf(args), v == null || v === '' ? null : v);
      if (!r.ok) throw new HostApiError('ERR_INVALID', 'invalid setting');
      return null;
    }
    case 'users.list': {
      need(plugin.manifest.permissions && plugin.manifest.permissions.users, 'ERR_USERS_DENIED', 'this plugin has no users permission');
      const reader = usersReader(plugin, args);
      // never the household account (a system account, services/household.js): it is no person
      const rows = db().prepare(`SELECT ${USER_COLS} FROM users WHERE enabled = 1 AND system_account IS NULL ORDER BY id LIMIT 5000`).all();
      const looks = require('../avatars').infoMany(rows, reader);
      return rows.map((u) => userView(u, looks.get(u.id)));
    }
    case 'users.get': {
      need(plugin.manifest.permissions && plugin.manifest.permissions.users, 'ERR_USERS_DENIED', 'this plugin has no users permission');
      const id = Number(args && args.id);
      need(Number.isInteger(id) && id > 0, 'ERR_INVALID', 'invalid user id');
      const reader = usersReader(plugin, args);
      const u = db().prepare(`SELECT ${USER_COLS} FROM users WHERE id = ? AND enabled = 1`).get(id);
      return u ? userView(u, require('../avatars').infoMany([u], reader).get(u.id)) : null;
    }
    case 'users.setAvatarVisibility': {
      // "Wer sieht dein Bild?" changed through the plugin (an older app writing the Messenger's privacy.avatar): only
      // for the person whose changing request to this plugin is in flight — never for somebody else
      need(plugin.manifest.permissions && plugin.manifest.permissions.users, 'ERR_USERS_DENIED', 'this plugin has no users permission');
      const id = Number(args && args.userId);
      need(Number.isSafeInteger(id) && id > 0, 'ERR_INVALID', 'invalid user id');
      need(typeof (args && args.level) === 'string' && AVATAR_LEVEL_RE.test(args.level), 'ERR_INVALID', 'level must be all, contacts, family or self');
      need(require('./personContext').has(plugin.id, id, { write: true }), 'ERR_FORBIDDEN', 'only for the person of a changing request in flight');
      try {
        return { level: require('../profile').setAvatarLevel(id, args.level, { source: 'plugin', actorId: id }) };
      } catch (e) {
        if (e && e.code === 'ERR_NOT_FOUND') throw new HostApiError('ERR_NOT_FOUND', 'unknown user');
        throw e;
      }
    }
    case 'users.adoptAvatarVisibility': {
      // the one-time takeover of a plugin's old setting: only a narrower level, only while the person chose nothing
      need(plugin.manifest.permissions && plugin.manifest.permissions.users, 'ERR_USERS_DENIED', 'this plugin has no users permission');
      const id = Number(args && args.userId);
      need(Number.isSafeInteger(id) && id > 0, 'ERR_INVALID', 'invalid user id');
      need(typeof (args && args.level) === 'string' && AVATAR_LEVEL_RE.test(args.level), 'ERR_INVALID', 'level must be all, contacts, family or self');
      try {
        return require('../profile').adoptAvatarLevel(id, args.level, { source: 'plugin' });
      } catch (e) {
        if (e && e.code === 'ERR_NOT_FOUND') throw new HostApiError('ERR_NOT_FOUND', 'unknown user');
        throw e;
      }
    }
    case 'profile.get': {
      // the user profile (docs/feature-user-profile.md): only the fields of permissions.profile, only what the viewer
      // may see. A viewer counts only while that person has a request to this plugin in flight — else the view of
      // somebody without relation (what everybody sees).
      const allowed = plugin.manifest.permissions && Array.isArray(plugin.manifest.permissions.profile) ? plugin.manifest.permissions.profile : [];
      need(allowed.length > 0, 'ERR_PROFILE_DENIED', 'this plugin has no profile permission');
      const id = Number(args && args.id);
      need(Number.isSafeInteger(id) && id > 0, 'ERR_INVALID', 'invalid user id');
      const v = args && args.viewer != null ? Number(args.viewer) : null;
      need(v === null || (Number.isSafeInteger(v) && v > 0), 'ERR_INVALID', 'invalid viewer');
      const viewer = v !== null && require('./personContext').has(plugin.id, v) ? v : null;
      return require('../profile').viewFor(id, viewer, allowed);
    }
    case 'places.list':
    case 'places.get':
    case 'places.resolve':
    case 'places.markUsed':
    case 'places.reportUsage':
    case 'places.importFor':
    // gc.places version 2
    case 'places.create':
    case 'places.update':
    case 'places.remove':
    case 'places.search':
      return placesCall(plugin, api.slice(7), args || {});
    case 'kiosk.allow': {
      // docs/feature-kiosk-devices.md: mark/unmark a user as a kiosk user (never an admin or a disabled account)
      need(plugin.manifest.permissions && plugin.manifest.permissions.kiosk, 'ERR_KIOSK_DENIED', 'this plugin has no kiosk permission');
      const id = Number(args && args.userId);
      need(Number.isSafeInteger(id) && id > 0, 'ERR_INVALID', 'invalid user id');
      need(typeof (args && args.allowed) === 'boolean', 'ERR_INVALID', 'allowed must be true or false');
      try {
        require('../kiosk').allow(plugin, id, args.allowed);
      } catch (e) {
        if (e && e.code === 'ERR_INVALID') throw new HostApiError('ERR_INVALID', e.message);
        throw e;
      }
      return null;
    }
    case 'kiosk.list':
      need(plugin.manifest.permissions && plugin.manifest.permissions.kiosk, 'ERR_KIOSK_DENIED', 'this plugin has no kiosk permission');
      return require('../kiosk').listAllowed(plugin.id);
    case 'actions.list': return actionsList(plugin, args);
    case 'actions.get': return actionsGet(plugin, args);
    case 'actions.run': return actionsRun(plugin, args);
    case 'actions.report': return actionsReport(plugin, args);
    case 'notify': return notify(plugin, await notifyImageFromMedia(plugin, args));
    case 'notify.routes.get': return notifyRoutes(plugin, 'get', args);
    case 'notify.routes.set': return notifyRoutes(plugin, 'set', args);
    case 'media.info': return mediaCall(plugin, 'info', args);
    case 'media.claim': return mediaCall(plugin, 'claim', args);
    case 'media.areas.ensure': return mediaAreasCall(plugin, 'ensure', args);
    case 'media.areas.info': return mediaAreasCall(plugin, 'info', args);
    case 'media.areas.list': return mediaAreasCall(plugin, 'list', args);
    case 'media.areas.remove': return mediaAreasCall(plugin, 'remove', args);
    case 'media.areas.scan': return mediaAreasCall(plugin, 'scan', args);
    case 'media.areas.changes': return mediaAreasCall(plugin, 'changes', args);
    case 'media.move': return mediaCall(plugin, 'move', args);
    case 'media.version': return mediaCall(plugin, 'version', args);
    case 'media.restore': return mediaCall(plugin, 'restore', args);
    case 'media.delete': return mediaCall(plugin, 'delete', args);
    case 'media.usage': return mediaCall(plugin, 'usage', args);
    case 'media.url': return mediaCall(plugin, 'url', args);
    case 'media.previews': return mediaCall(plugin, 'previews', args);
    case 'media.fetch': return mediaFetch(plugin, args);
    case 'media.handOver': return mediaHandOver(plugin, args);
    case 'media.copy': return mediaCopy(plugin, args);
    case 'publicLinks.create': return publicLinksCall(plugin, 'create', args);
    case 'publicLinks.list': return publicLinksCall(plugin, 'list', args);
    case 'publicLinks.get': return publicLinksCall(plugin, 'get', args);
    case 'publicLinks.revoke': return publicLinksCall(plugin, 'revoke', args);
    case 'publicLinks.events': return publicLinksCall(plugin, 'events', args);
    case 'publicLinks.uploads': return publicLinksCall(plugin, 'uploads', args);
    case 'publicEndpoints.token': return publicEndpointsCall(plugin, 'token', args);
    case 'publicEndpoints.base': return publicEndpointsCall(plugin, 'base', args);
    case 'devices.list': return devicesList(plugin, args);
    // presence over the home network (permissions.homePresence, homePresence.js — phase 3a)
    case 'homeNetwork.presence.list': return presenceCall(plugin, 'list', args);
    case 'homeNetwork.presence.consent': return presenceCall(plugin, 'consent', args);
    case 'homeNetwork.presence.setConsent': return presenceCall(plugin, 'setConsent', args);
    case 'homeNetwork.presence.devices': return presenceCall(plugin, 'devices', args);
    case 'homeNetwork.presence.setCounts': return presenceCall(plugin, 'setCounts', args);
    // internet at home (permissions.homeInternet, homeInternet.js — phase 3b)
    case 'homeNetwork.internet.status': return internetCall(plugin, 'status', args);
    case 'homeNetwork.internet.pause': return internetCall(plugin, 'pause', args);
    case 'homeNetwork.internet.resume': return internetCall(plugin, 'resume', args);
    case 'homeNetwork.internet.extend': return internetCall(plugin, 'extend', args);
    // DNS protection of the VPN devices (permissions.vpnDns, vpnDns.js)
    case 'vpnDns.status': case 'vpnDns.catalog': case 'vpnDns.get': case 'vpnDns.set': case 'vpnDns.devices': case 'vpnDns.lists':
    case 'vpnDns.refreshLists': case 'vpnDns.stats': case 'vpnDns.test': case 'vpnDns.pauses': case 'vpnDns.pause': case 'vpnDns.resume':
    case 'vpnDns.restart': case 'vpnDns.log': case 'vpnDns.clearLog': case 'vpnDns.homes':
    case 'vpnDns.grants': case 'vpnDns.checkPage': case 'vpnDns.recent': case 'vpnDns.grant': case 'vpnDns.endGrant':
    case 'vpnDns.homeWhere': case 'vpnDns.homeProve': case 'vpnDns.homeGrants': case 'vpnDns.homeCheckPage': case 'vpnDns.homeRecent': case 'vpnDns.homeGrant':
    case 'vpnDns.homeEndGrant': case 'vpnDns.homeRequest': case 'vpnDns.homeWithdraw': case 'vpnDns.homeRequests': case 'vpnDns.homeAnswer':
      return vpnDnsCall(plugin, api.slice('vpnDns.'.length), args);
    // messenger bridges (permissions.bridges, services/bridges)
    case 'bridges.status': case 'bridges.configure': case 'bridges.login.flows': case 'bridges.login.start': case 'bridges.login.step':
    case 'bridges.login.cancel': case 'bridges.logins': case 'bridges.logout': case 'bridges.unlinkFor':
    case 'bridges.events.pull': case 'bridges.events.ack': case 'bridges.chats': case 'bridges.send': case 'bridges.react':
    case 'bridges.redact': case 'bridges.read': case 'bridges.typing':
    case 'bridges.media.fetch': case 'bridges.resolve': case 'bridges.createDm':
    case 'bridges.history.get': case 'bridges.history.set': case 'bridges.history.pull': case 'bridges.history.ack': case 'bridges.health':
    case 'bridges.contacts': case 'bridges.matchNumbers': case 'bridges.createDmByRef': case 'bridges.matchAccounts': case 'bridges.recognition.get': case 'bridges.recognition.set':
      return bridgesCall(plugin, api.slice('bridges.'.length), args);
    // home cache (permissions.homeCache, homeCache.js — phase 3b)
    case 'homeCache.offer': return homeCacheCall(plugin, 'offer', args);
    case 'homeCache.withdraw': return homeCacheCall(plugin, 'withdraw', args);
    case 'homeCache.lanHint': return homeCacheCall(plugin, 'lanHint', args);
    case 'homeCache.lanHints': return homeCacheCall(plugin, 'lanHints', args);
    // Drucken & Scannen (permissions.print, homePrint.js — phase 3c)
    case 'print.devices': case 'print.discover': case 'print.submit': case 'print.testPage': case 'print.job': case 'print.jobs':
    case 'print.cancel': case 'print.pages': case 'print.scan': case 'print.scanStatus': case 'print.cancelScan': case 'print.pdf':
    case 'print.ocrAvailable': case 'print.ocr': case 'print.ocrStatus': case 'print.cancelOcr':
      return printCall(plugin, api.slice('print.'.length), args, ctx);
    // Funk (permissions.radio, homeRadio.js — phase 3c, step 2)
    case 'radio.sensors': return radioCall(plugin, 'sensors');
    case 'radio.zigbee': return radioCall(plugin, 'zigbee');
    case 'radio.command': return radioCall(plugin, 'command', args);
    // the administrator's actions of Gateway › Funk for a plugin page (since 1.354.0)
    case 'radio.gateways': case 'radio.pair': case 'radio.pairState': case 'radio.touchlinkScan': case 'radio.touchlinkResult':
    case 'radio.touchlinkIdentify': case 'radio.touchlinkReset': case 'radio.connectSmarthome': case 'radio.events':
      return radioCall(plugin, api.slice('radio.'.length), args);
    // Kameras (permissions.cameras, homeCameras.js — phase 3c, step 4)
    case 'cameras.available': case 'cameras.list': case 'cameras.discover': case 'cameras.test': case 'cameras.add': case 'cameras.update':
    case 'cameras.remove': case 'cameras.snapshot': case 'cameras.snapshotUrl': case 'cameras.live': case 'cameras.events': case 'cameras.deleteEvent':
      return camerasCall(plugin, api.slice('cameras.'.length), args);
    // Hausalarm (permissions.homeAlarm, homeAlarm.js)
    case 'homeAlarm.state': case 'homeAlarm.events': case 'homeAlarm.gateways':
      return homeAlarmCall(plugin, api.slice('homeAlarm.'.length), args);
    // Videos umwandeln (permissions.transcode, homeTranscode.js)
    case 'transcode.available': case 'transcode.report': case 'transcode.status': case 'transcode.probe': case 'transcode.submit':
    case 'transcode.cancel': case 'transcode.pause': case 'transcode.resume': case 'transcode.ack': case 'transcode.restore':
    case 'transcode.purge': case 'transcode.settings':
      return transcodeCall(plugin, api.slice('transcode.'.length), args);
    // Fernzugriff (permissions.remote, services/remote — gc.remote version 1)
    case 'remote.session': case 'remote.end': case 'remote.sessions':
    case 'remote.vault.put': case 'remote.vault.remove': case 'remote.vault.info': case 'remote.vault.list':
    case 'remote.probe': case 'remote.wake': case 'remote.listener': case 'remote.listener.remove': case 'remote.listeners': case 'remote.gateways':
    case 'remote.hubAddress': case 'remote.peerAddress':
    case 'remote.recordings.available': case 'remote.recordings.list': case 'remote.recordings.stream': case 'remote.recordings.remove':
    // version 3 (stage 3: SSH terminal and recordings)
    case 'remote.vault.generate': case 'remote.tmux.list': case 'remote.hostKeys.pin': case 'remote.hostKeys.list': case 'remote.hostKeys.remove':
    // version 4 (stage 5: the screen relay of the phones)
    case 'remote.screen':
    case 'remote.candidates': case 'remote.scan':
    // version 9 (GateControl's key onto a device, tmux windows and kill, device codes of the Linux agent)
    case 'remote.hostKeys.scan': case 'remote.installKey': case 'remote.testKey': case 'remote.removeKey': case 'remote.tmux.kill':
    case 'remote.enrollment.create': case 'remote.enrollment.status': case 'remote.enrollment.revoke':
    // version 12 (the one line for a Linux computer)
    case 'remote.enrollment.installer':
    // version 17 (the version of the agent and the line that updates it)
    case 'remote.enrollment.agent':
    // version 11 (the GateControl SSH key of the core, gateways with „Fernwartung per SSH“)
    case 'remote.coreKey.info': case 'remote.coreKey.lineFor': case 'remote.coreKey.adopt': case 'remote.coreKey.update':
    case 'remote.coreKey.agentKeys': case 'remote.coreKey.report': case 'remote.coreKey.forget':
    case 'remote.gatewaySsh.list': case 'remote.gatewaySsh.open': case 'remote.gatewaySsh.end':
      return remoteCall(plugin, api.slice('remote.'.length), args);
    // person groups (permissions.groups, groups.js): read; ensure / remove need "manage"
    case 'groups.list': return require('./groups').call(plugin, 'list', args);
    case 'groups.get': return require('./groups').call(plugin, 'get', args);
    case 'groups.members': return require('./groups').call(plugin, 'members', args);
    case 'groups.isMember': return require('./groups').call(plugin, 'isMember', args);
    case 'groups.leadersOf': return require('./groups').call(plugin, 'leadersOf', args);
    case 'groups.ensure': return require('./groups').call(plugin, 'ensure', args);
    case 'groups.remove': return require('./groups').call(plugin, 'remove', args);
    case 'events.emit': return eventsEmit(plugin, args);
    case 'services.call': return servicesCall(plugin, args);
    case 'services.available': return servicesAvailable(plugin, args);
    case 'ai.available': return aiCall(plugin, 'available', args);
    case 'ai.status': return aiCall(plugin, 'status', args);
    case 'ai.extract': return aiCall(plugin, 'extract', args);
    case 'ai.generate': return aiCall(plugin, 'generate', args);
    case 'license.status': {
      const s = licensing.status(plugin);
      return { required: s.required, licensed: s.licensed, state: s.state, expiresAt: s.expiresAt || null };
    }
    // since 1.206.0: tier and seats of the licence; a refresh right after a purchase
    case 'license.info': return licensing.info(plugin);
    case 'license.refresh': return licensing.refresh(plugin);
    // permissions.cloudImport: Google Drive / OneDrive of a person (cloud.js, docs/plugins.md "Cloud import")
    case 'cloud.available': case 'cloud.connectUrl': case 'cloud.connections': case 'cloud.disconnect': case 'cloud.list': case 'cloud.import':
      return require('./cloud').call(plugin, api.slice('cloud.'.length), args);
    // plugin.json `edge`: the plugin's edge part on home gateways (services/edge, docs/plugins.md "Edge part") —
    // errors carry the codes gateway_offline, not_enabled, timeout, edge_error, denied, busy
    case 'edge.gateways': return require('../edge').hostGateways(plugin);
    // since 1.317.0: optional capabilities (plugin.json edge.optionalCapabilities) — confirmed per gateway, asked for on demand
    case 'edge.capabilities': return require('../edge').hostCapabilities(plugin, args);
    case 'edge.requestCapability': return require('../edge').hostRequestCapability(plugin, args);
    case 'edge.call': return require('../edge').hostCall(plugin, args);
    case 'edge.configure': return require('../edge').hostConfigure(plugin, args);
    // device accounts of the gateway's MQTT broker, only below the plugin's edge mqtt topics
    case 'mqtt.accounts.create': return require('../edge').hostMqtt(plugin, 'create', args);
    case 'mqtt.accounts.list': return require('../edge').hostMqtt(plugin, 'list', args);
    case 'mqtt.accounts.remove': return require('../edge').hostMqtt(plugin, 'remove', args);
    default:
      throw new HostApiError('ERR_UNKNOWN_API', 'unknown host API');
  }
}

module.exports = {
  handle, closeSockets, HostApiError, ACTIONS_PER_MINUTE, CHAT_PER_HOUR, CHAT_PER_USER_HOUR, SERVICES_PER_HOUR, SERVICE_JSON_MAX, SERVICE_PAYLOAD_MAX,
  DATA_PER_HOUR, HANDOVER_PER_HOUR, callTimeout, aiCallTimeout, handOverAllowed,
  flushChatSummary, actionViewer, _resetActionsBudgetForTest, _resetBudgetsForTest, _lookup: null, _udpTargets: null, _serviceTimeoutMs: null,
};
