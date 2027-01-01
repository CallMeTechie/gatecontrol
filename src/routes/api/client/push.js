'use strict';

/**
 * Push channel of the apps (notification center, docs/feature-notification-center.md
 * "Vertrag Gerät ↔ Server" — binding for the server and both apps):
 *
 *   GET  /api/v1/client/push          SSE stream (mounted in routes/index.js
 *                                     before the apiLimiter, own limiter per token);
 *                                     hello (+ state), notification, read, revoke,
 *                                     control (services/notify/control.js)
 *   POST /api/v1/client/push/ack      { seqs, state, action? } → { ok } — state 'read' with the
 *                                     id of a `callback` button reaches the sending plugin's
 *                                     notifyAction hook (services/plugins/notifyActions.js)
 *   GET  /api/v1/client/push/inbox    ?limit&before → { items, unread }
 *   GET  /api/v1/client/push/prefs    → { ok, enabled, mode, muted_topics, restricted,
 *                                         quiet: { from, to, tz, critical_bypass } | null,
 *                                         email_topics: [{ id, label, enabled }], email_to, email_ready }
 *   PUT  /api/v1/client/push/prefs    { enabled, mode, muted_topics, restricted, email_topics } → { ok }
 *                                     email_topics (since 1.225.0): [{ id, enabled }] — the token
 *                                     owner's e-mail channel of plugin topics (per person, like the
 *                                     portal; services/notify/personMail.js); 400 invalid_email_topics,
 *                                     token without an owner → 403 no_user
 *   POST /api/v1/client/push/test     → { ok, seq }   (≤ 5/min)
 *   GET  /api/v1/client/push/routes   where the token owner's notifications appear —
 *   PUT  /api/v1/client/push/routes   same shapes as /api/v1/me/notify/routes
 *                                     (services/notify/chatRoutes.js); token without
 *                                     an owner → 403 { error: 'no_user' }
 *
 * Token only (scope `client` or `full-access`), machine binding like the
 * other client routes. Push switched off → 503 { error: 'push_disabled' }.
 * Every device sees only its own deliveries.
 */

const { Router } = require('express');
const ipaddr = require('ipaddr.js');
const appConfig = require('../../../../config/default');
const { verifyMachineBinding } = require('./helpers');
const { pushTestLimiter } = require('../../../middleware/rateLimit');
const config = require('../../../services/notify/config');
const store = require('../../../services/notify/store');
const stream = require('../../../services/notify/stream');
const hub = require('../../../services/notify/hub');
const control = require('../../../services/notify/control');
const vpnPresence = require('../../../services/notify/vpnPresence');
const pushRouter = require('../../../services/notify/router');
const text = require('../../../services/notify/text');
const chatRoutes = require('../../../services/notify/chatRoutes');
const personMail = require('../../../services/notify/personMail');
const { ACK_STATES, TOPIC_RE, LIMITS } = require('../../../services/notify/constants');
const eventBus = require('../../../services/eventBus');
const logger = require('../../../utils/logger');

const router = Router();
vpnPresence.install();

/** 'tunnel' when the request comes from inside the WireGuard network. */
function viaOf(ip) {
  try {
    let addr = ipaddr.parse(String(ip || ''));
    if (addr.kind() === 'ipv6' && addr.isIPv4MappedAddress()) addr = addr.toIPv4Address();
    const [net, bits] = ipaddr.parseCIDR(appConfig.wireguard.subnet);
    return addr.kind() === net.kind() && addr.match(net, bits) ? 'tunnel' : 'direct';
  } catch { return 'direct'; }
}

/**
 * The path of a stream for plugins (gc.devices.list `via`, since 1.193.0):
 * 'vpn' through the tunnel, 'lan' from a private address (the server in the
 * same home network), else 'internet'.
 */
function netOf(ip, via) {
  if (via === 'tunnel') return 'vpn';
  try {
    let addr = ipaddr.parse(String(ip || ''));
    if (addr.kind() === 'ipv6' && addr.isIPv4MappedAddress()) addr = addr.toIPv4Address();
    return ['private', 'uniqueLocal', 'linkLocal', 'loopback'].includes(addr.range()) ? 'lan' : 'internet';
  } catch { return 'internet'; }
}

function platformOf(h) {
  const s = String(h || '').trim().toLowerCase();
  if (s === 'win32' || s === 'windows') return 'windows';
  // GateControl TV is an Android device for the notification center and the plugins
  if (s === 'android-tv') return 'android';
  // linux: the Linux agent of "Fernzugriff" (gatecontrol-agent, stage 4) — gc.devices.list shows it as linux
  return s === 'android' || s === 'linux' ? s : null;
}
/** X-Client-Type, else GateControl TV by its X-Client-Platform (gc.devices.list clientType 'android-tv'). */
function clientTypeOf(h, platformHeader) {
  const s = String(h || '').trim().toLowerCase();
  if (s === 'pro' || s === 'community') return s;
  return String(platformHeader || '').trim().toLowerCase() === 'android-tv' ? 'android-tv' : null;
}
function versionOf(h) {
  const s = String(h || '').trim();
  return /^[0-9A-Za-z.+-]{1,32}$/.test(s) ? s : null;
}

/** Token, scope, machine binding, push on. false = answered. */
function guard(req, res) {
  if (!req.tokenAuth) { res.status(403).json({ ok: false, error: 'token_required' }); return false; }
  const scopes = req.tokenScopes || [];
  if (!scopes.includes('client') && !scopes.includes('full-access')) {
    res.status(403).json({ ok: false, error: 'scope_required' });
    return false;
  }
  if (!verifyMachineBinding(req, res)) return false;
  if (!config.value('enabled')) { res.status(503).json({ ok: false, error: 'push_disabled' }); return false; }
  return true;
}

function recordApp(req, via) {
  store.touchDevice(req.tokenId, {
    platform: platformOf(req.headers['x-client-platform']),
    clientType: clientTypeOf(req.headers['x-client-type'], req.headers['x-client-platform']),
    appVersion: versionOf(req.headers['x-client-version']),
    via,
  });
}

// ─── GET /api/v1/client/push (SSE) ──────────────────────────────────────

async function streamHandlerAsync(req, res) {
  if (!guard(req, res)) return;
  const cfg = config.get();
  const via = viaOf(require('../../../utils/doors').place(req));
  const peerId = req.tokenPeerId == null ? null : req.tokenPeerId;
  // Push only through the VPN: a split tunnel reaches us from the device's
  // public address — fine while that is where its tunnel is connected from.
  let vpnPeerId = null;
  if (!cfg.allow_direct && via === 'direct') {
    if (!(await vpnPresence.connectedFrom(peerId, require('../../../utils/doors').place(req)))) return res.status(403).json({ ok: false, error: 'direct_not_allowed' });
    if (res.headersSent || res.destroyed || (req.socket && req.socket.destroyed)) return;
    vpnPeerId = peerId;
  }
  if (!stream.isConnected(req.tokenId) && stream.count() >= cfg.max_streams) {
    return res.status(503).json({ ok: false, error: 'too_many_streams' });
  }
  // hello.state.config_hash needs the rendered client config (async); the
  // rest of hello.state is read synchronously right before the stream is
  // registered, so no control event can fall between snapshot and stream.
  const configSeqBefore = control.configSeq();
  const configHash = await control.configHashFor(peerId);
  if (res.headersSent || res.destroyed || (req.socket && req.socket.destroyed)) return;
  try {
    openStream(req, res, { cfg, via, vpnPeerId, peerId, configHash, configSeqBefore });
  } catch (err) {
    logger.error({ err: err.message, tokenId: req.tokenId }, 'push stream failed');
    if (!res.headersSent) res.status(500).json({ ok: false, error: 'internal' });
    else { try { res.end(); } catch { /* gone */ } }
  }
}

/** Express 4 does not catch rejected promises — hand errors to next(). */
function streamHandler(req, res, next) {
  return streamHandlerAsync(req, res).catch((err) => (typeof next === 'function' ? next(err) : undefined));
}

function openStream(req, res, { cfg, via, vpnPeerId, peerId, configHash, configSeqBefore }) {
  const rawSince = req.headers['last-event-id'] != null ? req.headers['last-event-id'] : req.query.since;
  const since = /^\d{1,15}$/.test(String(rawSince == null ? '' : rawSince).trim()) ? Number(String(rawSince).trim()) : null;

  const prev = store.devicePrefs(req.tokenId);
  recordApp(req, via);
  if (peerId != null) {
    require('../../../services/clientUpdates').recordClientVersion(peerId, {
      version: req.headers['x-client-version'], product: req.headers['x-client-type'], platform: req.headers['x-client-platform'],
    });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const tokenId = req.tokenId;
  const userId = req.tokenUserId == null ? null : req.tokenUserId;
  const off = require('../../../services/deviceAccess').resting({ peer_id: peerId });
  const state = control.stateFor(tokenId, peerId, off ? null : configHash);
  const conn = stream.add({ tokenId, userId, peerId, via, net: netOf(require('../../../utils/doors').place(req), via), vpnPeerId, res, connectedAt: store.iso() });

  stream.writeEvent(conn, 'hello', {
    server_time: new Date().toISOString(),
    keepalive_s: cfg.keepalive_s,
    retention_h: cfg.retention_h,
    via,
    // switched off, it hears nothing of the person (services/deviceAccess.js)
    unread: off ? 0 : store.unreadCount(tokenId),
    topics: off ? [] : hub.topicsForUser(userId, text.userLang(userId)),
    quiet: pushRouter.quietOf(off ? null : userId),
    state,
  });
  // A config change while the hash was being computed: hello may carry the
  // old hash, so say it explicitly.
  if (peerId != null && control.configSeq() !== configSeqBefore) control.write(conn, { type: 'config_changed' });
  for (const row of store.pendingForToken(tokenId, since)) {
    if (!hub.writeDelivery(conn, row.seq)) break;
  }
  const revoked = store.revokedForToken(tokenId, prev && prev.last_seen_at);
  if (revoked.length) stream.writeEvent(conn, 'revoke', { ids: revoked });

  // After backpressure: held-back control events, then what is still queued.
  conn.onDrain = () => {
    control.flush(conn);
    for (const row of store.pendingForToken(tokenId, null)) {
      if (row.state !== 'queued') continue;
      if (!hub.writeDelivery(conn, row.seq)) break;
    }
  };
  conn.onClose = () => { try { store.seen(tokenId); } catch { /* db closed */ } };

  let pings = 0;
  conn.keepalive = setInterval(() => {
    if (!pushRouter.tokenAlive(tokenId) || !config.value('enabled')) { stream.close(conn, 'revoked'); return; }
    stream.ping(conn);
    pings += 1;
    if (pings % 10 === 0) { try { store.seen(tokenId); } catch { /* ignore */ } }
  }, module.exports._keepaliveMs || cfg.keepalive_s * 1000);
  if (conn.keepalive.unref) conn.keepalive.unref();

  req.on('close', () => stream.close(conn, 'client_closed'));
  logger.debug({ tokenId, via, since }, 'push stream opened');
}

// ─── POST /api/v1/client/push/ack ───────────────────────────────────────

router.post('/push/ack', (req, res) => {
  if (!guard(req, res)) return;
  const b = req.body || {};
  const seqs = Array.isArray(b.seqs) ? b.seqs : null;
  if (!seqs || !seqs.length || seqs.length > LIMITS.ackSeqs || !seqs.every((s) => Number.isSafeInteger(s) && s > 0)) {
    return res.status(400).json({ ok: false, error: 'invalid_seqs' });
  }
  if (!ACK_STATES.includes(b.state)) return res.status(400).json({ ok: false, error: 'invalid_state' });
  let action = null;
  if (b.action != null) {
    // ≤ 64: the id of a quick_action (a quick action id) fits too
    if (typeof b.action !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(b.action)) return res.status(400).json({ ok: false, error: 'invalid_action' });
    action = b.action;
  }
  try {
    const changed = store.ack(req.tokenId, [...new Set(seqs)], b.state, action);
    hub.onAck(req.tokenId, req.tokenUserId == null ? null : req.tokenUserId, changed, b.state);
    if (changed.length) eventBus.publish('notify', { id: changed[0].notification_id });
    // a callback button of a plugin push: the plugin's hook, in the background
    // (once per push and button; its outcome never reaches the app)
    if (action && b.state === 'read' && changed.length) require('../../../services/plugins/notifyActions').onAck(changed, action);
    // „Ablehnen“ on a waiting plan of the assistant (docs/feature-ki-assistent-plaene.md): rejecting is all it can do
    if (action && b.state === 'read' && changed.length) require('../../../services/assistant/plans').onAck(changed, action, req.tokenUserId);
    // „Ablehnen“ on a waiting request of Claude Code (docs/feature-mcp.md): the same, never a confirmation
    if (action && b.state === 'read' && changed.length) require('../../../services/mcp').onAck(changed, action, req.tokenUserId);
    // "Gesehen" on a Hausalarm push (docs/feature-wlan-guard.md): the alarm counts as seen in the portal
    if (action === 'ack' && b.state === 'read' && changed.length) require('../../../services/wlanGuard').onAck(changed, req.tokenUserId);
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err: err.message, tokenId: req.tokenId }, 'push ack failed');
    res.status(500).json({ ok: false, error: 'internal' });
  }
});

// ─── GET /api/v1/client/push/inbox ──────────────────────────────────────

router.get('/push/inbox', (req, res) => {
  if (!guard(req, res)) return;
  const limit = /^\d{1,3}$/.test(String(req.query.limit || '')) ? Math.min(LIMITS.inbox, Math.max(1, Number(req.query.limit))) : LIMITS.inbox;
  const before = /^\d{1,15}$/.test(String(req.query.before || '')) ? Number(req.query.before) : null;
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, items: store.inbox(req.tokenId, { limit, before }), unread: store.unreadCount(req.tokenId) });
});

// ─── GET /api/v1/client/push/prefs ──────────────────────────────────────
// What the server holds for this device (as last sent with PUT) plus the
// quiet hours of its person (set in the portal) — read-only, records nothing.

router.get('/push/prefs', (req, res) => {
  if (!guard(req, res)) return;
  const cur = store.devicePrefs(req.tokenId);
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    enabled: !cur || cur.enabled !== 0,
    mode: (cur && cur.mode) || null,
    muted_topics: (cur && Array.isArray(cur.muted_topics)) ? cur.muted_topics : [],
    restricted: !!cur && cur.restricted === 1,
    quiet: pushRouter.quietOf(req.tokenUserId == null ? null : req.tokenUserId),
    ...emailPrefs(req.tokenUserId == null ? null : req.tokenUserId),
  });
});

/** The token owner's e-mail channel of plugin topics (personMail.js); none without an owner. */
function emailPrefs(userId) {
  if (userId == null) return { email_topics: [], email_to: null, email_ready: personMail.smtpReady() };
  const topics = hub.topicsForUser(userId, text.userLang(userId)).filter((t) => personMail.mailTopic(t.id));
  return {
    email_topics: topics.map((t) => ({ id: t.id, label: t.label, enabled: personMail.emailOn(userId, t.id) })),
    email_to: personMail.addressOf(userId) || null,
    email_ready: personMail.smtpReady(),
  };
}

// ─── PUT /api/v1/client/push/prefs ──────────────────────────────────────

router.put('/push/prefs', (req, res) => {
  if (!guard(req, res)) return;
  const b = req.body || {};
  const cur = store.devicePrefs(req.tokenId) || { enabled: 1, mode: null, muted_topics: [], restricted: 0 };
  const next = { enabled: cur.enabled !== 0, mode: cur.mode || null, muted_topics: cur.muted_topics || [], restricted: cur.restricted === 1 };
  if (b.enabled !== undefined) {
    if (typeof b.enabled !== 'boolean') return res.status(400).json({ ok: false, error: 'invalid_enabled' });
    next.enabled = b.enabled;
  }
  if (b.mode !== undefined) {
    if (b.mode !== 'always' && b.mode !== 'vpn_only') return res.status(400).json({ ok: false, error: 'invalid_mode' });
    next.mode = b.mode;
  }
  if (b.muted_topics !== undefined) {
    const m = b.muted_topics;
    if (!Array.isArray(m) || m.length > LIMITS.mutedTopics || !m.every((t) => typeof t === 'string' && TOPIC_RE.test(t))) {
      return res.status(400).json({ ok: false, error: 'invalid_topics' });
    }
    next.muted_topics = [...new Set(m)];
  }
  if (b.restricted !== undefined) {
    if (typeof b.restricted !== 'boolean') return res.status(400).json({ ok: false, error: 'invalid_restricted' });
    next.restricted = b.restricted;
  }
  let mails = [];
  if (b.email_topics !== undefined) {
    if (req.tokenUserId == null) return res.status(403).json({ ok: false, error: 'no_user' });
    const uid = req.tokenUserId;
    const m = b.email_topics;
    const allowed = new Set(hub.topicsForUser(uid, text.userLang(uid)).map((t) => t.id));
    if (!Array.isArray(m) || m.length > LIMITS.mutedTopics
      || !m.every((t) => t && typeof t.id === 'string' && typeof t.enabled === 'boolean' && allowed.has(t.id) && personMail.mailTopic(t.id))) {
      return res.status(400).json({ ok: false, error: 'invalid_email_topics' });
    }
    mails = m;
  }
  recordApp(req, viaOf(require('../../../utils/doors').place(req)));
  store.setDevicePrefs(req.tokenId, next);
  for (const t of mails) personMail.setEmail(req.tokenUserId, t.id, t.enabled);
  const conn = stream.get(req.tokenId);
  eventBus.publish('push_presence', {
    token_id: req.tokenId,
    state: conn ? (next.restricted ? 'restricted' : 'connected') : 'offline',
    via: conn ? conn.via : null,
  });
  res.json({ ok: true });
});

// ─── POST /api/v1/client/push/test ──────────────────────────────────────

router.post('/push/test', pushTestLimiter, (req, res) => {
  if (!guard(req, res)) return;
  try {
    if (!store.devicePrefs(req.tokenId)) recordApp(req, viaOf(require('../../../utils/doors').place(req)));
    const r = hub.sendTest({ tokenIds: [req.tokenId], userId: req.tokenUserId, lang: text.userLang(req.tokenUserId) });
    const row = store.deliveriesOf(r.id).find((d) => d.token_id === req.tokenId);
    res.json({ ok: true, seq: row ? row.seq : null });
  } catch (err) {
    logger.error({ err: err.message, tokenId: req.tokenId }, 'push test failed');
    res.status(500).json({ ok: false, error: 'internal' });
  }
});

// ─── GET / PUT /api/v1/client/push/routes ───────────────────────────────
// Where notifications appear (inbox, family chat, own chat) — the token
// owner's choices, same shapes as the web API (routes/api/meNotify.js).

function routesUser(req, res) {
  if (!guard(req, res)) return null;
  if (req.tokenUserId == null) { res.status(403).json({ ok: false, error: 'no_user' }); return null; }
  return req.tokenUserId;
}

router.get('/push/routes', async (req, res) => {
  const uid = routesUser(req, res);
  if (uid == null) return;
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await chatRoutes.view(uid, text.userLang(uid)));
  } catch (err) {
    logger.error({ err: err.message, tokenId: req.tokenId }, 'push routes failed');
    res.status(500).json({ ok: false, error: 'internal' });
  }
});

router.put('/push/routes', async (req, res) => {
  const uid = routesUser(req, res);
  if (uid == null) return;
  const b = req.body || {};
  try {
    const r = await chatRoutes.setRoute(uid, b.topic, b.dest);
    if (r.status !== 200) return res.status(r.status).json({ ok: false, error: r.error });
    res.json({ ...(await chatRoutes.view(uid, text.userLang(uid))), chat: r.chat || null });
  } catch (err) {
    logger.error({ err: err.message, tokenId: req.tokenId }, 'push routes update failed');
    res.status(500).json({ ok: false, error: 'internal' });
  }
});

module.exports = router;
module.exports.stream = streamHandler;
module.exports.viaOf = viaOf;
module.exports.netOf = netOf;
module.exports._keepaliveMs = null; // tests only
module.exports.platformOf = platformOf;
module.exports.clientTypeOf = clientTypeOf;
