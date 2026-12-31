'use strict';

// Open push streams (GET /api/v1/client/push): at most one per device token —
// a new stream ends the old one. Writes are framed as SSE; under
// backpressure nothing is written (the queue keeps the messages, a
// reconnect replays them) and a stream that does not drain within 30 s is
// closed, like the admin stream in routes/api/events.js.

const eventBus = require('../eventBus');
const logger = require('../../utils/logger');

const DRAIN_TIMEOUT_MS = 30000;
const conns = new Map(); // tokenId → conn

function count() { return conns.size; }
function get(tokenId) { return conns.get(tokenId) || null; }
function isConnected(tokenId) { return conns.has(tokenId); }
function list() { return [...conns.values()]; }

function presence(conn, state) {
  try { eventBus.publish('push_presence', { token_id: conn.tokenId, state, via: conn.via }); } catch { /* bus is best-effort */ }
}

/**
 * Register an open stream. conn: { tokenId, userId, via, res, connectedAt }.
 * Replaces (and ends) an older stream of the same token.
 */
function add(conn) {
  const old = conns.get(conn.tokenId);
  if (old) close(old, 'replaced', conn);
  conn.lagging = false;
  conn.openedMs = Date.now();
  conn.closed = false;
  conns.set(conn.tokenId, conn);
  presence(conn, 'connected');
  return conn;
}

// A stream the client itself ends after this long is routine (app closed,
// network change); a shorter one, or any server-side reason, is logged at
// info so a flapping stream ("Push connected" every few seconds) can be
// traced to its cause without debug logging.
const SHORT_STREAM_MS = 30000;

function logClose(conn, reason, by) {
  const livedMs = conn.openedMs ? Date.now() - conn.openedMs : null;
  const info = reason !== 'client_closed' || (livedMs != null && livedMs < SHORT_STREAM_MS);
  const fields = { tokenId: conn.tokenId, reason, via: conn.via, lived_s: livedMs == null ? null : Math.round(livedMs / 100) / 10 };
  if (by) fields.replaced_by_via = by.via;
  if (info && reason !== 'test') logger.info(fields, 'push stream closed');
  else logger.debug(fields, 'push stream closed');
}

/** End a stream (and forget it). `by`: the stream that replaces it (reason 'replaced'). */
function close(conn, reason, by) {
  if (!conn || conn.closed) return;
  conn.closed = true;
  if (conn.keepalive) clearInterval(conn.keepalive);
  if (conn.drainTimer) clearTimeout(conn.drainTimer);
  if (conns.get(conn.tokenId) === conn) {
    conns.delete(conn.tokenId);
    presence(conn, 'offline');
    if (typeof conn.onClose === 'function') { try { conn.onClose(reason); } catch { /* ignore */ } }
  }
  try { conn.res.end(); } catch { /* already gone */ }
  logClose(conn, reason, by);
}

function closeToken(tokenId, reason = 'closed') { const c = conns.get(tokenId); if (c) close(c, reason); }

function closeAll(filter = () => true, reason = 'closed') {
  for (const c of list()) if (filter(c)) close(c, reason);
}

/** Raw write with backpressure handling. Returns true when written. */
function rawWrite(conn, chunk) {
  if (!conn || conn.closed || conn.lagging) return false;
  let ok;
  try { ok = conn.res.write(chunk); } catch { close(conn, 'write_failed'); return false; }
  if (ok === false) {
    conn.lagging = true;
    conn.drainTimer = setTimeout(() => close(conn, 'drain_timeout'), DRAIN_TIMEOUT_MS);
    if (conn.drainTimer.unref) conn.drainTimer.unref();
    conn.res.once('drain', () => {
      conn.lagging = false;
      if (conn.drainTimer) { clearTimeout(conn.drainTimer); conn.drainTimer = null; }
      if (typeof conn.onDrain === 'function') { try { conn.onDrain(); } catch { /* ignore */ } }
    });
  }
  // The chunk itself is in the socket buffer even when write() said "full".
  return true;
}

/** Write one SSE event (`id` optional) to a connection. A device that is switched off hears only that (services/deviceAccess.js). */
function writeEvent(conn, event, data, id) {
  if (conn && conn.peerId != null && event !== 'hello' && event !== 'control' && require('../deviceAccess').resting({ peer_id: conn.peerId })) return false;
  const head = id != null ? `id: ${id}\n` : '';
  return rawWrite(conn, `${head}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function send(tokenId, event, data, id) {
  const c = conns.get(tokenId);
  return c ? writeEvent(c, event, data, id) : false;
}

function ping(conn) { return rawWrite(conn, ': ping\n\n'); }

function _resetForTest() { closeAll(() => true, 'test'); conns.clear(); }

module.exports = { add, close, closeToken, closeAll, get, isConnected, list, count, writeEvent, send, ping, _resetForTest };
