'use strict';

// A stored password, key or token goes only to the place it was entered for. Whoever changes a form keeps the stored
// one by leaving its field empty — so the moment the address, the port, the way there, the encryption or the account
// differ, it has to be entered again (code `secret_again` / SECRET_AGAIN), when saving and when testing. Used by mail
// (email.js), storage targets, off-site backup targets, the directory connection and the DNS provider of the VPN
// certificate; each names what its destination is.

const plain = (v) => (v == null ? '' : (typeof v === 'string' ? v.trim() : JSON.stringify(v)));

/** Two destinations (lists of values; null, undefined and '' are the same) → is it the same place? */
function samePlace(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => plain(v) === plain(b[i]));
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

module.exports = { unprotected, samePlace, originOf, viaOf };
