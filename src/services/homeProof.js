'use strict';

// „Zu Hause, an diesem Gerät“ — which device of a home network an app without the VPN is on
// (docs/feature-vpn-dns-filter.md "At home without the VPN", the gateway's docs/home-proof.md).
//
//   begin()    the app is at the site of a gateway (homeNetwork.check): a random number that counts once and for 60
//              seconds, bound to the token, the person and the home network. Its SHA-256 goes to the gateway through the
//              tunnel, which listens in the home network from then on.
//   accept()   the gateway reports the MAC the number came from. Bound now: this token is on this MAC, for ten minutes.
//   current()  the proof of a token, as long as it is the same person's.
//
// What the app says about itself (X-GC-Local) decides nothing. It is used once, and only to refuse: an address the gateway
// sees that is none of the device's own belongs to another router in between.
// In memory only: after a restart the app proves it again.

const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const ipaddr = require('ipaddr.js');
const { getDb } = require('../db/connection');
const logger = require('../utils/logger');

const CAPABILITY = 'home-proof';
const LIMITS = Object.freeze({ askMs: 60_000, proofMs: 10 * 60_000, pending: 256, perToken: 6, windowMs: 60_000, proofs: 4096 });
const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const URL_RE = /^https:\/\/(?:[0-9.]{7,15}|\[[0-9a-f:]{2,39}\]):\d{2,5}\/home-proof$/;

class ProofError extends Error { constructor(code) { super(code); this.code = code; } }

const pending = new Map(); // hash → { tokenId, userId, home: [gateway ids], local: [addresses], until }
const proofs = new Map();  // tokenId → { userId, peerId, mac, until } | { userId, behindRouter: true, until }
const asked = new Map();   // tokenId → { n, until }

let mono = () => performance.now();
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const homeOf = (peerId) => require('./homeNetwork').homeOf(peerId).map(Number);

function prune(now = mono()) {
  for (const m of [pending, proofs, asked]) for (const [k, v] of m) if (v.until <= now) m.delete(k);
}

/** The gateway whose home network this request comes from, or null. Never while the app is connected over the VPN. */
async function gatewayOf(ctx) {
  if (!ctx || ctx.tokenId == null || !Number.isSafeInteger(ctx.userId) || !ctx.local) return null;
  const hn = require('./homeNetwork');
  if (hn.viaOf(ctx.ip) === 'tunnel') return null;
  const r = await hn.check(ctx.ip, ctx.peerId == null ? null : ctx.peerId, { local: ctx.local });
  return r && r.site && r.site.type === 'gateway' ? r.site.gatewayId : null;
}

/** Can this gateway do it? One that never said what it can is taken as too old. */
function supports(peerId) {
  const f = require('./gatewayFeatures');
  const g = f.gatewayPeer(peerId);
  const tel = g ? f.telemetryOf(g) : null;
  return !!tel && Array.isArray(tel.capabilities) && tel.capabilities.includes(CAPABILITY);
}

/**
 * ctx: { ip, tokenId, peerId, local, userId } of the request (requestRefs.js)
 * → { nonce, urls, tlsSha256, seconds }. Throws away | gateway_old | too_many | unavailable.
 */
async function begin(ctx) {
  const peerId = await gatewayOf(ctx);
  if (peerId === null) throw new ProofError('away');
  if (!supports(peerId)) throw new ProofError('gateway_old');
  const now = mono();
  prune(now);
  const a = asked.get(ctx.tokenId);
  if (a) { a.n += 1; if (a.n > LIMITS.perToken) throw new ProofError('too_many'); } else asked.set(ctx.tokenId, { n: 1, until: now + LIMITS.windowMs });
  // one at a time for a token: the one before does not count any more
  let drop = null;
  for (const [h, p] of pending) if (p.tokenId === ctx.tokenId) { pending.delete(h); if (p.at === Number(peerId)) drop = h; }
  if (pending.size >= LIMITS.pending) throw new ProofError('unavailable');
  const nonce = crypto.randomBytes(32).toString('base64url');
  const hash = sha256(nonce);
  pending.set(hash, { tokenId: ctx.tokenId, userId: ctx.userId, home: homeOf(peerId), at: Number(peerId), local: require('./homeNetwork').parseLocal(ctx.local).map(String), until: now + LIMITS.askMs });
  const r = await require('./gateways').mgmtCall(peerId, '/api/home-proof/open', { hash, ...(drop ? { drop } : {}) });
  const b = r && r.status === 200 && r.body && typeof r.body === 'object' ? r.body : null;
  const urls = b && Array.isArray(b.urls) ? b.urls.filter((u) => typeof u === 'string' && URL_RE.test(u)).slice(0, 8) : [];
  if (!urls.length || !HASH_RE.test(String(b.tlsSha256))) {
    pending.delete(hash);
    if (r && r.status === 404) throw new ProofError('gateway_old');
    throw new ProofError('unavailable');
  }
  return { nonce, urls, tlsSha256: b.tlsSha256, seconds: LIMITS.askMs / 1000 };
}

const plain = (ip) => { try { return ipaddr.process(String(ip).trim()).toString(); } catch { return null; } };

/** POST /api/v1/gateway/home-proof { hash, mac, ip } from the gateway `peerId` → true; false: no such number. */
function accept(peerId, body) {
  const b = body && typeof body === 'object' ? body : {};
  const now = mono();
  prune(now);
  const p = typeof b.hash === 'string' && HASH_RE.test(b.hash) ? pending.get(b.hash) : null;
  // only the gateway that was asked; another one of the same home network has never heard of the number
  if (!p || p.at !== Number(peerId)) return false;
  pending.delete(b.hash);
  const mac = typeof b.mac === 'string' ? b.mac.toLowerCase() : '';
  const ip = plain(b.ip);
  if (!MAC_RE.test(mac) || !ip) return false;
  if (proofs.size >= LIMITS.proofs && !proofs.has(p.tokenId)) return false;
  const until = now + LIMITS.proofMs;
  const behindRouter = !p.local.includes(ip) || isRouter(p.home, mac);
  proofs.set(p.tokenId, behindRouter ? { userId: p.userId, behindRouter: true, until } : { userId: p.userId, peerId: Number(peerId), mac, until });
  return true;
}

/** Is this MAC the one of a gateway of the home network itself, or of its router? */
function isRouter(home, mac) {
  try {
    return home.some((id) => {
      const g = require('./gatewayFeatures').gatewayPeer(id);
      const tel = g ? require('./gatewayFeatures').telemetryOf(g) : null;
      const ips = new Set([tel && tel.default_gateway_ip, tel && tel.lan_ip].filter(Boolean));
      return ips.size > 0 && getDb().prepare('SELECT ip FROM netwatch_devices WHERE peer_id = ? AND mac = ?').all(id, mac).some((r) => ips.has(r.ip));
    });
  } catch (e) { logger.debug({ err: e.message }, 'home proof: router not looked up'); return false; }
}

/** The valid proof of this token for this person: { peerId, mac } | { behindRouter: true } | null */
function current(ctx) {
  if (!ctx || ctx.tokenId == null) return null;
  const p = proofs.get(ctx.tokenId);
  if (!p || p.until <= mono() || p.userId !== ctx.userId) return null;
  return p.behindRouter ? { behindRouter: true } : { peerId: p.peerId, mac: p.mac };
}

function _resetForTest(clock = null) { pending.clear(); proofs.clear(); asked.clear(); mono = clock || (() => performance.now()); }

module.exports = { begin, accept, current, gatewayOf, supports, homeOf, ProofError, LIMITS, CAPABILITY, _resetForTest };
