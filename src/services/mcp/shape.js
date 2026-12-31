'use strict';

// What of an answer reaches the model (docs/feature-mcp.md „Lesen“). An entry of the catalogue names every field; what
// it does not name is left out and only its name is told. So a field that somebody adds to an endpoint later — a key,
// a password — does not go out until somebody has looked at it.
//
//   shape(value, spec)  → { value, hidden: ['peers[].private_key', …] }
//
//   spec   1               a plain value: number, true/false, text (cleaned and shortened)
//          'flat'          a number or true/false, no text: settings of others
//          'url'           an address without its query and without a user name in it
//          'log'           a requested path of an access log: no query, long random parts shortened
//          'trace'         free text of a log: also without addresses of people and devices
//          'error'         the same, or the message of an error object
//          'key'           a public key or a fingerprint, in exactly that form
//          'origin'        only the server of an address: its path is a password (webhooks)
//          [spec]          a list
//          { field: spec } exactly these fields
//          { '*': spec }   a map whose keys are data (numbers, names)
//
// A value of another kind than the spec says is left out.

const { text, trace, secretName } = require('./cleaner');

const LIST_MAX = 500;
const HIDDEN_MAX = 40;
/** Everything from „?“ or „#“ on is gone, before that the user name of an address (its password may hold a „?“). */
const url = (s) => text(s).split(/[?#]/)[0];
/** A part of a path that nobody types: long, with digits and letters mixed. */
const RANDOM = /^(?=[^/]*\d)(?=[^/]*[A-Za-z])[^/]{20,}$/;
const log = (s) => url(s).split('/').map((p) => (RANDOM.test(p) ? `${p.slice(0, 4)}…` : p)).join('/');
const origin = (s) => { try { const u = new URL(String(s)); return `${u.protocol}//${u.host}/…`; } catch { return '[hidden]'; } };
/** The public half of a key, or the sum of one: long and random by nature, so exactly in that form and nothing else. */
const key = (s) => (/^(?:(?:SHA256|MD5):)?[A-Za-z0-9+/=:]{16,100}$/.test(s) ? s : '[hidden]');
/** An error as a text, or the object a logger makes of it. */
const error = trace;
const PLAIN = { flat: null, 1: text, url, log, trace, origin, key, error };

const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,60}$/;

function shape(value, spec) {
  const hidden = new Set();
  const skip = (path) => { if (hidden.size < HIDDEN_MAX) hidden.add(path || '.'); return undefined; };
  (function known(s) { // a mistake in the catalogue is an error, never an open door
    if (s === 1 || (typeof s === 'string' && s !== '1' && Object.hasOwn(PLAIN, s))) return;
    if (Array.isArray(s) && s.length === 1) return void known(s[0]);
    if (!isMap(s)) throw new Error('mcp: unknown shape');
    for (const v of Object.values(s)) known(v);
  }(spec));

  function walk(v, s, path) {
    if (v === null || v === undefined) return v === undefined ? undefined : null;
    if (s === 1 || typeof s === 'string') {
      if (s === 'flat' && typeof v === 'string') return skip(path);
      if (typeof v === 'string') return PLAIN[s](v);
      if (s === 'error' && isMap(v) && typeof (v.message || v.code) === 'string') return error(v.message || v.code);
      if (typeof v === 'number' || typeof v === 'boolean') return v;
      return skip(path);
    }
    if (Array.isArray(s)) {
      if (!Array.isArray(v)) return skip(path);
      const out = [];
      for (const x of v.slice(0, LIST_MAX)) { const y = walk(x, s[0], `${path}[]`); if (y !== undefined) out.push(y); }
      if (v.length > LIST_MAX) skip(`${path}[${LIST_MAX}…]`);
      return out;
    }
    if (!isMap(v)) return skip(path);
    const out = {};
    const any = Object.hasOwn(s, '*') ? s['*'] : null;
    for (const [k, x] of Object.entries(v)) {
      const own = Object.hasOwn(s, k) ? s[k] : null;
      const next = own ?? any;
      // a name that is data is not told either
      if (next === null) { skip(NAME_RE.test(k) ? (path ? `${path}.${k}` : k) : `${path}.?`); continue; }
      // in a map of settings somebody may have given a password a name of its own
      if (!own && typeof x === 'string' && x !== '' && secretName(k)) { skip(`${path}.*`); continue; }
      const y = walk(x, next, own ? (path ? `${path}.${k}` : k) : `${path}.*`);
      if (y !== undefined) Object.defineProperty(out, own ? k : text(k), { value: y, enumerable: true, configurable: true, writable: true });
    }
    return out;
  }
  const out = walk(value, spec, '');
  return { value: out === undefined ? null : out, hidden: [...hidden].sort() };
}

module.exports = { shape, text, trace, url, log, origin };
