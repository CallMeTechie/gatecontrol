'use strict';

// The last place before the provider (docs/feature-ki-assistent.md "Ersetzen"):
// every text the assistant sends goes through one Redactor per conversation —
// the question, the page context, the history, tool results, the handbook, the
// system instruction. It
//   - removes keys, tokens, passwords and PEM blocks ("[entfernt]", no mapping),
//   - replaces e-mail addresses, MAC addresses, IP addresses, domains and the
//     names of the GateControl users (also in the middle of a device name) by
//     placeholders that stay the same for the whole conversation,
//   - with replaceDeviceNames also the names of devices, rooms and gateways.
// message() / system() redact, freeze and seal for the AI service, which refuses
// anything that did not come this way (services/ai/chat.js).
//
// restore() puts the real values back — for the display and for the arguments
// of a tool call only, never for something that is sent.

const net = require('node:net');
const ai = require('../ai');

const LABEL = Object.freeze({ person: 'Person', email: 'E-Mail', ip_internal: 'Adresse-intern', ip_external: 'Adresse-extern', mac: 'MAC', domain: 'Domain', device: 'Gerät' });
const KIND_OF = Object.freeze(Object.fromEntries(Object.entries(LABEL).map(([k, v]) => [v, k])));
const REMOVED = '[entfernt]';
const TOKEN_RE = /\[(Person|E-Mail|Adresse-intern|Adresse-extern|MAC|Domain|Gerät)-(\d{1,5})\]/g;
// what a model makes of a placeholder now and then: without brackets, with a space
const LOOSE_RE = /\[(Person|E-Mail|Adresse-intern|Adresse-extern|MAC|Domain|Gerät)[ -](\d{1,5})\]|(?<![\p{L}\p{N}-])(Person|E-Mail|Adresse-intern|Adresse-extern|MAC|Domain|Gerät)-(\d{1,5})(?![\p{L}\p{N}])/gu;

// login names that are a role, no person — they stand in every chapter of the handbook
const ROLE_NAMES = new Set(['admin', 'administrator', 'root']);
const MIN_NAME = 3;
const MIN_ANYWHERE = 5;   // from this length a name is replaced inside any word
const MAX_ENTRIES = 5000;

// file names of the documentation and of the gateways that look like a domain
const FILE_NAMES = new Set(['update.sh', 'setup.sh', 'readme.md', 'install.md', 'changelog.md', 'docker-compose.yml', 'node.js', 'next.js']);
const FILE_ENDINGS = new Set(['yml', 'yaml', 'env', 'conf', 'json', 'js', 'txt', 'log', 'tar', 'gz', 'img', 'iso', 'pem', 'crt', 'exe', 'msi', 'apk', 'html', 'service', 'csv', 'pdf', 'xml', 'ini', 'cfg', 'db', 'tgz', 'xz', 'png', 'jpg']);

// ─── Secrets ────────────────────────────────────

const SECRET_RES = [
  /-----BEGIN [A-Z0-9 ]{1,60}-----[\s\S]{0,20000}?(?:-----END [A-Z0-9 ]{1,60}-----|$)/g,
  // well-known shapes: GateControl, OpenAI/Anthropic/OpenRouter, Google, GitHub, Slack, AWS, JWT
  /\bgc_[A-Za-z0-9_-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bAIza[A-Za-z0-9_-]{8,}/g,
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[A-Z0-9]{12,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/g,
  // WireGuard keys (32 bytes base64) and long hex strings
  /(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{43}=(?![A-Za-z0-9+/=])/g,
  /(?<![A-Za-z0-9])[0-9a-fA-F]{32,}(?![A-Za-z0-9])/g,
];
// "bearer xyz", "password: xyz", "api_key=xyz" — the value goes, the word stays
const BEARER_RE = /\b(bearer|basic)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi;
const KEY_VALUE_RE = /((?:api[_-]?key|access[_-]?key|private[_-]?key|preshared[_-]?key|secret|token|passwor[dt]|passwd|passphrase|kennwort|pwd|psk|pin)["']?[ \t]{0,3}[:=][ \t]{0,3})("[^"\n]{1,400}"|'[^'\n]{1,400}'|[^\s,;"'<>]{3,400})/gi;
const URL_AUTH_RE = /([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/@]{1,200}@/gi;

// any other long run of letters and digits in which both cases and digits mix: a key nobody told us about
const RANDOM_RE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{28,512}(?![A-Za-z0-9_-])/g;
const looksRandom = (m) => (m.match(/\d/g) || []).length >= 4 && /[a-z]/.test(m) && /[A-Z]/.test(m);

function stripSecrets(text) {
  let s = text;
  for (const re of SECRET_RES) s = s.replace(re, REMOVED);
  s = s.replace(RANDOM_RE, (m) => (looksRandom(m) ? REMOVED : m));
  s = s.replace(BEARER_RE, `$1 ${REMOVED}`);
  s = s.replace(KEY_VALUE_RE, (m, k, v) => (v.includes(REMOVED) || /^(?:null|true|false|none|nein|ja|aus|an)$/i.test(v) ? m : k + REMOVED));
  return s.replace(URL_AUTH_RE, `$1${REMOVED}@`);
}

// ─── Addresses ──────────────────────────────────

const EMAIL_RE = /[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){0,8}/gu;
const MAC_RE = /(?<![0-9A-Fa-f:.-])(?:[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}(?:(?::[0-9A-Fa-f]{2}){2})?|[0-9A-Fa-f]{2}(?:-[0-9A-Fa-f]{2}){5}(?:(?:-[0-9A-Fa-f]{2}){2})?|[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}|0x[0-9A-Fa-f]{16}|[0-9A-Fa-f]{12}(?=$|[^0-9A-Fa-f]))(?![0-9A-Fa-f:]|-[0-9A-Fa-f])/g;
const V4_RE = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?(?![\d]|\.\d)/g;
const V6_RE = /(?<![0-9A-Za-z:.])(?:[0-9A-Fa-f:]{1,30}:(?:\d{1,3}\.){3}\d{1,3}|[0-9A-Fa-f:]{2,39})(?:%[0-9A-Za-z]{1,15})?(?:\/\d{1,3})?(?![0-9A-Za-z:])/g;
const DOMAIN_RE = /(?<![\p{L}\p{N}_.-])(?:\*\.)?(?:[\p{L}\p{N}_](?:[\p{L}\p{N}_-]{0,61}[\p{L}\p{N}])?\.){1,10}(?:xn--[a-z0-9-]{2,59}|\p{L}{2,63})(?![\p{L}\p{N}_-])/gu;

function v4Internal(ip) {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)
    // the documentation nets of examples count as internal: they belong to nobody
    || (a === 192 && b === 0);
}

function v6Internal(ip) {
  const s = ip.toLowerCase();
  if (s === '::' || s === '::1') return true;
  // ::ffff:192.168.0.1 in the one spelling: ::ffff:c0a8:1
  const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
  if (m) { const [a, b] = [parseInt(m[1], 16), parseInt(m[2], 16)]; return v4Internal([a >> 8, a & 255, b >> 8, b & 255].join('.')); }
  return /^f[cd]/.test(s) || /^fe[89ab]/.test(s);
}

/** One spelling per IPv6 address: 2001:db8::1 = 2001:0DB8:0::0001. */
function v6Canonical(ip) {
  try { return new URL(`http://[${ip}]/`).hostname.slice(1, -1); } catch { return ip.toLowerCase(); }
}

/** Texts of tool results that promise "no addresses": IP and MAC addresses go entirely. */
function dropAddresses(text) {
  let s = String(text == null ? '' : text).normalize('NFC');
  s = s.replace(MAC_RE, '…');
  s = s.replace(V6_RE, (m) => (net.isIPv6(m.split(/[%/]/)[0]) ? '…' : m));
  return s.replace(V4_RE, (m) => (net.isIPv4(m.split('/')[0]) ? '…' : m));
}

// ─── Names ──────────────────────────────────────

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const TRANSLIT = { ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss', æ: 'ae', ø: 'oe', å: 'aa' };

/** Spellings of one name: as written, ä → ae, and without marks (Jörg, Joerg, Jorg). */
function spellings(name) {
  const n = name.normalize('NFC').trim();
  const lower = n.toLowerCase();
  const translit = lower.replace(/[äöüßæøå]/g, (c) => TRANSLIT[c]);
  const bare = lower.normalize('NFD').replace(/\p{M}/gu, '').replace(/ß/g, 'ss');
  return [...new Set([lower, translit, bare])].filter((x) => [...x].length >= MIN_NAME);
}

/** Every string that names a person: the whole display name, its parts, the login name and its parts. */
function namesOf(user) {
  const out = new Set();
  const add = (v) => { for (const s of spellings(v)) out.add(s); };
  for (const v of [user.display_name, user.username]) {
    if (typeof v !== 'string' || !v.trim()) continue;
    if (ROLE_NAMES.has(v.trim().toLowerCase())) continue;
    // a login that is an address: the address rule takes it whole, its local part is a name
    const base = v.includes('@') ? v.split('@')[0] : v;
    add(base);
    for (const part of base.split(/[\s._-]+/)) if (!ROLE_NAMES.has(part.toLowerCase()) && !/^\d+$/.test(part)) add(part);
  }
  return [...out];
}

const L = '\\p{L}';

/**
 * Where a name may stand. Long names: anywhere, whatever is around them. Short
 * ones: as a word, with a genitive s, or at a change of case or a digit
 * ("KimsLaptop", "laptopKim", "kim2") — so "skim" stays "skim".
 */
function nameRe(names) {
  const sorted = [...new Set(names)].sort((a, b) => b.length - a.length);
  if (!sorted.length) return null;
  return new RegExp(sorted.map((n) => esc(n).replace(/ /g, '[ \\u00a0_.-]?')).join('|'), 'giu');
}

const isLetter = (c) => !!c && /\p{L}|\p{M}/u.test(c);
const isUpper = (c) => !!c && c !== c.toLowerCase();

function shortNameFits(text, at, m) {
  const before = text[at - 1];
  const next = text.slice(at + m.length, at + m.length + 2);
  const startOk = !isLetter(before) || (!isUpper(before) && isUpper(m[0]));
  let endOk = !isLetter(next[0]) || (isUpper(next[0]) && !isUpper(m[m.length - 1]));
  if (!endOk && (next[0] === 's' || next[0] === 'S')) endOk = !isLetter(next[1]) || (isUpper(next[1]) && next[0] === 's');
  return startOk && endOk;
}

// ─── What GateControl knows ─────────────────────

function rows(sql) {
  try { return require('../../db/connection').getDb().prepare(sql).all(); } catch { return []; }
}

/** Users, domains and device names as they are now. */
function knowledge() {
  // accounts GateControl made for itself name nobody
  const users = rows('SELECT id, username, display_name, email FROM users WHERE system_account IS NULL ORDER BY id');
  const domains = new Set();
  const addDomain = (v) => {
    const d = String(v || '').trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
    if (d && d.includes('.') && !net.isIP(d) && d.length <= 253) domains.add(d);
  };
  for (const r of rows('SELECT domain FROM domains')) addDomain(r.domain);
  for (const r of rows('SELECT domain FROM routes WHERE domain IS NOT NULL')) addDomain(r.domain);
  for (const r of rows('SELECT domain FROM service_bundles WHERE domain IS NOT NULL')) addDomain(r.domain);
  for (const r of rows('SELECT host FROM tls_status')) addDomain(r.host);
  try {
    const config = require('../../../config/default');
    addDomain(new URL(config.app.baseUrl).hostname);
    addDomain(config.wireguard.host);
  } catch { /* no base URL */ }
  try { const z = require('../vpnNames').current(); addDomain(z.primary); addDomain(z.legacy); } catch { /* no VPN names */ }
  const devices = new Set();
  const addDevice = (v) => { const d = String(v || '').normalize('NFC').trim(); if ([...d].length >= MIN_NAME && d.length <= 120) devices.add(d); };
  for (const r of rows('SELECT name, hostname FROM peers')) { addDevice(r.name); addDevice(r.hostname); }
  for (const r of rows('SELECT name, hostname FROM netwatch_devices')) { addDevice(r.name); addDevice(r.hostname); }
  return { users, domains: [...domains], devices: [...devices] };
}

// ─── The redactor of one conversation ───────────

class Redactor {
  /**
   * @param {object} [stored]  toJSON() of an earlier question of the conversation
   * @param {{ replaceDeviceNames?: boolean, known?: object }} [opts]
   */
  constructor(stored, { replaceDeviceNames = false, known } = {}) {
    this.entries = [];             // { kind, n, value, key }
    this.byKey = new Map();        // kind:key → entry
    this.byToken = new Map();      // [Person-1] → entry
    this.count = {};
    this.deviceNames = replaceDeviceNames;
    for (const e of stored && Array.isArray(stored.entries) ? stored.entries : []) {
      if (LABEL[e.kind] && Number.isSafeInteger(e.n)) this._store(e.kind, e.key, e.value, e.n, e.names);
    }
    this.refresh(known);
  }

  /** Read users, domains and devices again (new question, new names). */
  refresh(known = knowledge()) {
    this.people = known.users.map((u) => ({ key: `u${u.id}`, label: u.display_name || u.username, names: namesOf(u), email: u.email || null })).filter((p) => p.names.length);
    // people of earlier questions stay known, even when the account is gone or renamed
    for (const e of this.entries) if (e.kind === 'person' && Array.isArray(e.names)) this.people.push({ key: e.key, label: e.value, names: e.names, email: null });
    const owner = new Map();
    for (const p of this.people) for (const n of p.names) if (!owner.has(n)) owner.set(n, p);
    this.owner = owner;
    // "Kim Muster" is also kim.muster, kim_muster and kimmuster
    this.packed = new Map([...owner].reverse().map(([n, p]) => [n.replace(/[ \u00a0_.-]/g, ''), p]));
    this.personRe = nameRe([...owner.keys()]);
    // names of two letters ("Jo"): only as a word and written as in the account, they are too often part of others
    this.tiny = new Map();
    for (const u of known.users) {
      for (const part of [u.display_name, u.username].join(' ').split(/[\s._-]+/)) if ([...part].length === 2 && isUpper(part[0])) this.tiny.set(part, { key: `u${u.id}`, label: u.display_name || u.username });
    }
    this.tinyRe = this.tiny.size ? new RegExp(`(?<![${L}\\p{N}])(?:${[...this.tiny.keys()].map(esc).join('|')})(?![${L}\\p{N}])`, 'gu') : null;
    this.domainRe = known.domains.length
      ? new RegExp(`(?<![\\p{L}\\p{N}_-])(?:\\*\\.)?(?:[\\p{L}\\p{N}_-]{1,63}\\.){0,8}(?:${[...known.domains].sort((a, b) => b.length - a.length).map(esc).join('|')})(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, 'giu') : null;
    this.knownDevices = known.devices;
    // known device names a short person name hides in ("laptopkim"): taken apart wherever they stand
    const hides = (d) => [...d.matchAll(this.personRe)].some((m) => [...m[0]].length < MIN_ANYWHERE && !shortNameFits(d, m.index, m[0]));
    const hidden = this.personRe ? known.devices.filter(hides).map((d) => d.toLowerCase()) : [];
    this.hiddenRe = hidden.length ? wordRe([...new Set(hidden)]) : null;
    this._deviceRe();
  }

  _deviceRe() {
    if (!this.deviceNames) { this.deviceRe = null; return; }
    const list = this.knownDevices.map((d) => d.toLowerCase());
    for (const e of this.entries) if (e.kind === 'device') list.push(e.key);
    this.deviceRe = list.length ? wordRe([...new Set(list)]) : null;
  }

  _store(kind, key, value, n, names) {
    const e = { kind, key, value, n, ...(names ? { names } : {}) };
    this.entries.push(e);
    this.byKey.set(`${kind}:${key}`, e);
    this.byToken.set(`[${LABEL[kind]}-${n}]`, e);
    this.count[kind] = Math.max(this.count[kind] || 0, n);
    return e;
  }

  /** The placeholder of a value (a new one the first time). */
  token(kind, key, value, names) {
    let e = this.byKey.get(`${kind}:${key}`);
    if (!e) {
      if (this.entries.length >= MAX_ENTRIES) return REMOVED;
      e = this._store(kind, key, value, (this.count[kind] || 0) + 1, names);
    }
    return `[${LABEL[kind]}-${e.n}]`;
  }

  _personOf(m) {
    const l = m.toLowerCase();
    return this.owner.get(l) || this.packed.get(l.replace(/[ \u00a0_.-]/g, '')) || null;
  }

  _people(text, anywhere) {
    if (!this.personRe) return text;
    return text.replace(this.personRe, (m, ...rest) => {
      const at = rest[rest.length - 2];
      const p = this._personOf(m);
      if (!p) return m;
      if (!anywhere && [...m].length < MIN_ANYWHERE && !shortNameFits(text, at, m)) return m;
      return this.token('person', p.key, p.label, p.names);
    });
  }

  /** Run fn over the parts of a text that are no placeholder of this conversation. */
  _outside(text, fn) {
    let out = '';
    let last = 0;
    for (const m of text.matchAll(TOKEN_RE)) {
      if (!this.byToken.has(m[0])) continue;
      out += fn(text.slice(last, m.index)) + m[0];
      last = m.index + m[0].length;
    }
    return out + fn(text.slice(last));
  }

  /** A name of a device, room or gateway from a tool: people inside it at any place, with the switch the whole name. */
  name(value) {
    if (value == null) return null;
    const v = String(value).normalize('NFC').trim();
    if (!v) return v;
    if (this.deviceNames && [...v].length >= 1) {
      const key = v.toLowerCase();
      const known = this.byKey.has(`device:${key}`);
      const t = this.token('device', key, v);
      if (!known) this._deviceRe();
      return t;
    }
    return this._outside(v, (s) => this._people(s, true));
  }

  /** Redact a text. Doing it twice changes nothing. */
  text(value) {
    let s = String(value == null ? '' : value).normalize('NFC');
    s = this._outside(s, stripSecrets);
    s = this._outside(s, (t) => t.replace(EMAIL_RE, (m) => this.token('email', m.toLowerCase(), m)));
    s = this._outside(s, (t) => t.replace(MAC_RE, (m) => this.token('mac', m.toLowerCase().replace(/^0x|[^0-9a-f]/g, ''), m)));
    s = this._outside(s, (t) => t.replace(V6_RE, (m) => {
      const ip = m.split(/[%/]/)[0];
      if (!net.isIPv6(ip) || ip === '::') return m;
      const c = v6Canonical(ip);
      const suffix = /\/\d+$/.exec(m);
      return this.token(v6Internal(c) ? 'ip_internal' : 'ip_external', c + (suffix ? suffix[0] : ''), m);
    }));
    s = this._outside(s, (t) => t.replace(V4_RE, (m) => {
      const ip = m.split('/')[0];
      // masks and "any" name nobody
      if (/^255\.|^0\.0\.0\.0$/.test(ip)) return m;
      return net.isIPv4(ip) ? this.token(v4Internal(ip) ? 'ip_internal' : 'ip_external', m, m) : m;
    }));
    const domain = (m) => this.token('domain', m.toLowerCase(), m);
    if (this.domainRe) s = this._outside(s, (t) => t.replace(this.domainRe, domain));
    s = this._outside(s, (t) => t.replace(DOMAIN_RE, (m) => {
      const l = m.toLowerCase();
      const p = this._personOf(m); // a login like kim.muster
      if (p) return this.token('person', p.key, p.label, p.names);
      return FILE_NAMES.has(l) || FILE_ENDINGS.has(l.slice(l.lastIndexOf('.') + 1)) ? m : domain(m);
    }));
    if (this.deviceRe) s = this._outside(s, (t) => t.replace(this.deviceRe, (m) => this.token('device', m.toLowerCase(), m)));
    if (this.hiddenRe) s = this._outside(s, (t) => t.replace(this.hiddenRe, (m) => this._people(m, true)));
    s = this._outside(s, (t) => this._people(t, false));
    if (this.tinyRe) s = this._outside(s, (t) => t.replace(this.tinyRe, (m) => { const p = this.tiny.get(m); return this.token('person', p.key, p.label, namesOf({ display_name: p.label })); }));
    return s;
  }

  // ─── Sealed for the AI service ────────────────

  system(text) { return ai.chat.seal({ text: this.text(text) }); }

  /**
   * A neutral message (services/ai/chat.js) with every text redacted. The calls and
   * the raw blocks of an answer came from the provider and go back as they are.
   */
  message(m) {
    if (m.role === 'user') return ai.chat.seal({ role: 'user', text: this.text(m.text) });
    if (m.role === 'tool') return ai.chat.seal({ role: 'tool', results: m.results.map((r) => Object.freeze({ id: r.id, name: r.name, error: !!r.error, text: this.text(r.text) })) });
    if (m.raw) return ai.chat.seal({ role: 'assistant', text: m.text || '', calls: m.calls || [], raw: m.raw });
    return ai.chat.seal({ role: 'assistant', text: this.text(m.text), calls: [] });
  }

  // ─── Back, for the display ────────────────────

  restore(text) {
    return String(text == null ? '' : text).replace(LOOSE_RE, (m, a, an, b, bn) => {
      const e = this.byToken.get(`[${a || b}-${Number(an || bn)}]`);
      return e ? e.value : m;
    });
  }

  /** The strings of a tool call's arguments with the real values (the tool runs on this server). */
  restoreArgs(v) {
    if (typeof v === 'string') return this.restore(v);
    if (Array.isArray(v)) return v.map((x) => this.restoreArgs(x));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, this.restoreArgs(x)]));
    return v;
  }

  /** The placeholders that occur in the given texts: [{ kind, original, placeholder }]. */
  mapping(texts) {
    const seen = new Set();
    for (const t of texts) for (const m of String(t).matchAll(TOKEN_RE)) if (this.byToken.has(m[0])) seen.add(m[0]);
    return [...seen].map((t) => ({ kind: this.byToken.get(t).kind, original: this.byToken.get(t).value, placeholder: t }));
  }

  toJSON() { return { v: 1, entries: this.entries }; }
}

/** Whole names, not inside a longer word. */
function wordRe(names) {
  return new RegExp(`(?<![${L}\\p{N}])(?:${names.sort((a, b) => b.length - a.length).map(esc).join('|')})(?![${L}\\p{N}])`, 'giu');
}

module.exports = { Redactor, knowledge, stripSecrets, dropAddresses, namesOf, REMOVED, LABEL, KIND_OF, DOMAIN_RE };
