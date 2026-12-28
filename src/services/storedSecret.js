'use strict';

// A stored password, key or token goes only to the place it was entered for. Whoever changes a form keeps the stored
// one by leaving its field empty — so the moment the address, the port, the way there, the encryption or the account
// differ, it has to be entered again (code `secret_again` / SECRET_AGAIN), when saving and when testing. No new
// destination: another trusted certificate for the same server (own CA, pin), and http → https on the same server.
// Used by mail (email.js), storage targets, off-site backup targets, the directory connection, the AI server in the
// home network and the DNS provider of the VPN certificate; each names what its destination is.

const plain = (v) => (v == null ? '' : (typeof v === 'string' ? v.trim() : JSON.stringify(v)));

/**
 * The same server, only encrypted now: http → https with the same host and the same port (or both without one of their
 * own: 80 → 443). Never the other way round.
 */
function upgraded(before, after) {
  const [a, b] = [plain(before), plain(after)];
  if (!/^http:\/\//i.test(a) || !/^https:\/\//i.test(b)) return false;
  try {
    const [u, w] = [new URL(a), new URL(b)];
    return u.hostname === w.hostname && (u.port || '80') === (w.port || '80');
  } catch { return false; }
}

/** One value of a destination before and after: unchanged, or the same server encrypted now. */
function same(before, after) { return plain(before) === plain(after) || upgraded(before, after); }

/** Two destinations (lists of values; null, undefined and '' are the same) → is `after` the same place as `before`? */
function samePlace(before, after) {
  return Array.isArray(before) && Array.isArray(after) && before.length === after.length && before.every((v, i) => same(v, after[i]));
}

/** scheme, host and port of a URL (never its path), or the text itself when it is none. */
function originOf(url) {
  try { return new URL(String(url || '')).origin; } catch { return plain(url); }
}

/** "Verbindung" (storageTargets/via.js) as values: an own address, a VPN device with its port, or a route. */
function viaOf(via, host = null, port = null) {
  const v = via && via.kind ? via : { kind: 'host' };
  if (v.kind === 'peer') return ['peer', String(v.peerId), String(v.port == null ? '' : v.port)];
  if (v.kind === 'route') return ['route', String(v.routeId), ''];
  return ['host', String(v.host || host || '').toLowerCase(), String(v.port || port || '')];
}

/** SMB encryption switched off: the stored password would sign in without it. Switching it on is no reason to ask. */
function unprotected(before, after) { return !!before && before.encrypt === true && after.encrypt !== true; }

module.exports = { unprotected, same, samePlace, originOf, viaOf };
