'use strict';

// The own devices of a blocked address. A ban holds for everybody behind it: at home that is the gateway too, and without its heartbeat
// and its configuration the home network would go down with one phone. So the requests of the gateways and the apps get through a ban —
// and only they: Caddy lets /api/v1/gateway/* and /api/v1/client/* of GateControl's own name pass (caddyRoute in ipBlock.js), and here
// each of them has to carry a token that is valid. Everything that works without one stays shut: pairing, signing in, redeeming a code.
//
// Guessing: after GUESSES different wrong tokens within ten minutes only tokens that were right before are looked at. So nobody behind
// the same address (a mobile network) can shut the own gateway out by guessing either.

const GATEWAY_RE = /^\/api\/v1\/gateway\//i;
const CLIENT_RE = /^\/api\/v1\/client\//i;
const SHUT_RE = /^\/api\/v1\/(?:gateway\/pair|client\/(?:enroll|signin|pair|linux-pair|household\/signin|household\/people))(?:\/|$)/i;
const GUESSES = 20;
const SPAN_MS = 10 * 60e3;
const MAX = 5000;
const PATHS = ['/api/v1/gateway/*', '/api/v1/client/*'];

const wrong = new Map(); // ip → Map(hash of a wrong token → at); the same one again is an app with an old token, no guess
const known = new Set(); // hashes of tokens that were valid: always looked at, never let through by that alone

/** Does this request of a blocked address come from an own device? Never throws. */
function own(req, ip, now = Date.now()) {
  try {
    const p = String(req.originalUrl || req.url || '').split('?')[0];
    // what express and Caddy might read differently does not pass (an encoded slash in a file name does)
    if (/\/\/|\\|\/\.\.?(?:\/|$)/.test(p) || SHUT_RE.test(decodeURIComponent(p))) return false;
    const gateway = GATEWAY_RE.test(p);
    if (!gateway && !CLIENT_RE.test(p)) return false;
    const auth = require('../middleware/gatewayAuth');
    const header = String((req.headers && req.headers.authorization) || '');
    const token = gateway ? header.replace(/^Bearer /, '').trim() : require('../middleware/auth').extractToken(req);
    if (!token) return false;
    const hash = auth.hashToken(token);
    const tried = wrong.get(ip) || new Map();
    for (const [h, t] of tried) if (now - t >= SPAN_MS) tried.delete(h);
    if (tried.size >= GUESSES && !known.has(hash)) return false;
    if (gateway ? auth.authenticate(header, ip).ok : require('./tokens').authenticate(token)) {
      if (known.size >= MAX) known.clear();
      known.add(hash);
      return true;
    }
    if (known.has(hash)) return false; // of a switched-off device: no guess, and heard at once when it is back
    tried.set(hash, now);
    if (wrong.size >= MAX && !wrong.has(ip)) wrong.delete(wrong.keys().next().value);
    wrong.set(ip, tried);
    return false;
  } catch { return false; }
}

function reset() { wrong.clear(); known.clear(); }

module.exports = { own, PATHS, GUESSES, reset };
