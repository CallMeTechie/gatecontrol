'use strict';

// What of an answer reaches the model (docs/feature-mcp.md „Lesen“). An entry of the catalogue names every field; what
// it does not name is left out and only its name is told. So a field that somebody adds to an endpoint later — a key,
// a password — does not go out until somebody has looked at it.
//
//   shape(value, spec)  → { value, hidden: ['peers[].private_key', …] }
//
//   spec   1               a plain value: number, true/false, text (cleaned and shortened)
//          'url'           an address without its query and without a user name in it
//          'log'           a requested path of an access log: no query, long random parts shortened
//          'line'          free text of a log: the addresses in it like 'log'
//          'origin'        only the server of an address: its path is a password (webhooks)
//          [spec]          a list
//          { field: spec } exactly these fields
//          { '*': spec }   a map whose keys are data (numbers, names)
//
// A value of another kind than the spec says is left out.

const TEXT_MAX = 2000;
const LIST_MAX = 500;
const HIDDEN_MAX = 40;
// whatever a text field is called: what looks like key material does not leave (keys of WireGuard, PEM, tokens of
// GateControl, JWT, usual API keys, a password in an address)
const SECRETS = [
  [/-----BEGIN [A-Z ]*(?:PRIVATE KEY|CERTIFICATE REQUEST)-----[\s\S]*?(?:-----END [A-Z ]*-----|$)/g, '[hidden]'],
  [/\bgc[a-z]{0,2}_(?:[a-z]{2,4}_)?[A-Za-z0-9_-]{20,}/g, '[hidden]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[hidden]'],
  [/\b(?:sk|pk|rk|ghp|gho|ghs|xox[abpr]|glpat|AKIA)[-_A-Za-z0-9]{16,}/g, '[hidden]'],
  [/(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=(?![A-Za-z0-9+/=])/g, '[hidden]'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1'],
  [/\b(authorization|bearer|password|passwd|passwort|secret|token|api[-_]?key)(["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi, '$1$2[hidden]'],
];

function text(s) {
  let out = String(s);
  if (out.length > TEXT_MAX * 4) out = out.slice(0, TEXT_MAX * 4);
  for (const [re, by] of SECRETS) out = out.replace(re, by);
  return out.length > TEXT_MAX ? `${out.slice(0, TEXT_MAX)}…` : out;
}
/** Everything from „?“ or „#“ on is gone, and the user name of an address. */
const url = (s) => text(String(s).split(/[?#]/)[0]);
/** A part of a path that nobody types: long, with digits and letters mixed. */
const RANDOM = /^(?=[^/]*\d)(?=[^/]*[A-Za-z])[^/]{20,}$/;
const log = (s) => url(s).split('/').map((p) => (RANDOM.test(p) ? `${p.slice(0, 4)}…` : p)).join('/');
/** Free text: everything from „?“ to the next space, and random parts between slashes. */
const line = (s) => text(String(s).replace(/(\/[^\s?"'<>]*)\?[^\s"'<>]*/g, '$1').replace(/(?<=\/)[^\s/"'<>]{20,}/g, (p) => (RANDOM.test(p) ? `${p.slice(0, 4)}…` : p)));
const origin = (s) => { try { const u = new URL(String(s)); return `${u.protocol}//${u.host}/…`; } catch { return '[hidden]'; } };
const PLAIN = { 1: text, url, log, line, origin };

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
      if (typeof v === 'string') return PLAIN[s](v);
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
      const y = walk(x, next, own ? (path ? `${path}.${k}` : k) : `${path}.*`);
      if (y !== undefined) Object.defineProperty(out, own ? k : text(k), { value: y, enumerable: true, configurable: true, writable: true });
    }
    return out;
  }
  const out = walk(value, spec, '');
  return { value: out === undefined ? null : out, hidden: [...hidden].sort() };
}

module.exports = { shape, text, url, log, line, origin };
