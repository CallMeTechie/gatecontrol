'use strict';

// The last place before the provider (docs/feature-ki-assistent.md "Ersetzen"):
// every text the assistant sends goes through one Redactor per conversation —
// the question, the page context, the history, tool results, the handbook, the
// system instruction. It
//   - removes keys, tokens, passwords and PEM blocks ("[entfernt]", no mapping),
//   - replaces e-mail addresses, MAC addresses, IP addresses, domains and the
//     names of the GateControl users (also inside other words) by placeholders
//     that stay the same for the whole conversation,
//   - with replaceDeviceNames also the names of devices, rooms and gateways.
// In doubt it replaces too much: candidates are found generously, without asking
// what stands next to them, and only then trimmed to what they are. The text is
// brought into one form first (compatibility characters, invisible ones out).
//
// Only what varies is replaced. Text everybody can read — the instruction, the
// handbooks (those of signed plugins too), labels, names of signed plugins, the
// example questions — goes out as it is written: an account called "Kurz" would otherwise
// be readable from the gap in a sentence everybody knows. So the ways in are:
//   part(raw) / name() / person()   a value of a person, a device or the database,
//                      everything replaced. A placeholder somebody typed is made
//                      harmless — it could point at others.
//   fixed(raw)         public text, no account changes it; only shapes of keys go
//   plain(raw)         a checked value that only looks like an address (a version)
//   message() / system()   values put into fixed text → frozen and sealed for the
//                      AI service, which refuses anything that did not come this
//                      way (services/ai/chat.js). Outside the marks only the shapes
//                      of keys and addresses are looked for, never what this
//                      GateControl knows: no gap depends on an account.
//
// Inside the pipeline a placeholder is wrapped in private marks with a random
// word, so nothing in a text can pass for one. name(), person() and part() hand
// tools such marked texts; text() turns them into "[Person-1]".
//
// restore() puts the real values back — for the display only, never for something
// that is sent.

const net = require('node:net');
const url = require('node:url');
const crypto = require('node:crypto');
const ai = require('../ai');

const LABEL = Object.freeze({ person: 'Person', email: 'E-Mail', ip_internal: 'Adresse-intern', ip_external: 'Adresse-extern', mac: 'MAC', domain: 'Domain', device: 'Gerät' });
const REMOVED = '[entfernt]';
const KINDS = 'Person|E-Mail|Adresse-intern|Adresse-extern|MAC|Domain|Gerät';
const TOKEN_RE = new RegExp(`\\[(${KINDS})-(\\d{1,5})\\]`, 'g');
// what a model makes of a placeholder now and then: without brackets, with a space
const LOOSE_RE = new RegExp(`\\[(${KINDS})[ -](\\d{1,5})\\]|(?<![\\p{L}\\p{N}-])(${KINDS})-(\\d{1,5})(?![\\p{L}\\p{N}])`, 'gu');
const TYPED_RE = new RegExp(`\\[\\s{0,3}(${KINDS})[\\s_-]{0,3}(\\d{1,9})\\s{0,3}\\]|(${KINDS})-(\\d{1,9})`, 'giu');
const OPEN = '\uE000';
const CLOSE = '\uE001';

// login names that are a role, no person — they stand in every chapter of the handbook
const ROLE_NAMES = new Set(['admin', 'administrator', 'root']);
const MAX_ENTRIES = 20000;

// file names of the documentation and of the gateways that look like a domain
const FILE_NAMES = new Set(['update.sh', 'setup.sh', 'readme.md', 'install.md', 'changelog.md', 'docker-compose.yml', 'node.js', 'next.js']);
const FILE_ENDINGS = new Set(['yml', 'yaml', 'env', 'conf', 'json', 'js', 'txt', 'log', 'tar', 'gz', 'img', 'iso', 'pem', 'crt', 'exe', 'msi', 'apk', 'html', 'service', 'csv', 'pdf', 'xml', 'ini', 'cfg', 'db', 'tgz', 'xz', 'png', 'jpg', 'bak']);

// ─── One form of a text ─────────────────────────

/** Compatibility characters to plain ones (full width …), invisible ones and controls out, "example[.]org" → "example.org". */
function plainForm(v) {
  return String(v == null ? '' : v).normalize('NFKC').replace(/[\p{Cf}\p{Co}]/gu, '').replace(/[^\P{Cc}\n\t]/gu, ' ')
    .replace(/[。｡]/g, '.').replace(/İ/g, 'I').replace(/ı/g, 'i').replace(/([A-Za-z])\p{M}+/gu, '$1').replace(/[[(](?:\.|dot|punkt)[\])]/gi, '.').replace(/ {0,3}[[(](?:at|@)[\])] {0,3}/gi, '@');
}

/** A typed placeholder points at nobody: "[Person-1]" → "(Person 1)". */
const harmless = (t) => t.replace(TYPED_RE, (m, a, an, b, bn) => (a ? `(${a} ${an})` : `${b} ${bn}`));

/** Cut a text that is replaced already, never through a placeholder. */
function cut(text, max) {
  if (text.length <= max) return text;
  let s = text.slice(0, max);
  for (const [a, b] of [[OPEN, CLOSE], ['[', ']']]) {
    const from = s.lastIndexOf(a);
    if (from > s.lastIndexOf(b) && max - from < 80) s = s.slice(0, from);
  }
  // half a surrogate pair or half a word tells more than none
  return `${s.replace(/[\uD800-\uDBFF]$/, '').replace(/[^\s\uE001\]]{1,60}$/, '').trimEnd()} …`;
}

// ─── Secrets ────────────────────────────────────

const SECRET_RES = [
  /-----BEGIN [A-Z0-9 ]{1,60}-----[\s\S]{0,20000}?(?:-----END [A-Z0-9 ]{1,60}-----|$)/g,
  // well-known shapes: GateControl, OpenAI/Anthropic/OpenRouter, Google, GitHub, Slack, AWS, JWT
  /gc_[A-Za-z0-9_-]{8,}/g,
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{8,}/g,
  /AIza[A-Za-z0-9_-]{8,}/g,
  /(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /AKIA[A-Z0-9]{12,}/g,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/g,
  // WireGuard keys (32 bytes base64) and long hex strings
  /[A-Za-z0-9+/]{43}=/g,
  /[0-9a-fA-F]{32,}/g,
];
// any other long run of letters and digits in which both cases and digits mix: a key nobody told us about
const RANDOM_RE = /[A-Za-z0-9_-]{28,}/g;
const looksRandom = (m) => (m.match(/\d/g) || []).length >= 4 && /[a-z]/.test(m) && /[A-Z]/.test(m);
const BEARER_RE = /\b(bearer|basic)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi;
const URL_AUTH_RE = /([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/@]{1,200}@/gi;
// "WLAN-Schlüssel: Sommer 2026" — a word for a secret, alone or in a compound, up to three words or a bracket after it, and a
// colon or an equals sign: the rest of the line goes, the next line when there is nothing left on this one
const SECRET_WORD = "(?:passwor[dt]|passwd|passphrase|passcode|kennwort|schl(?:ü|ue)ssel|secret|geheimnis|token|credential|zugangsdaten|zugangscode)[\\p{L}\\p{N}_-]{0,20}|(?<!\\p{L})(?:(?:api|access|private|public)?key|pass(?=[\"'“”„]?[ \\t]{0,3}[:=])|pwd|pw|psk|pin|puk|tan|otp)(?!\\p{L})";
const LABELLED_RE = new RegExp(`((?:${SECRET_WORD})["'“”„]?(?:[ \\t]{1,3}[\\p{L}\\p{N}-]{1,20}){0,3}(?:[ \\t]{0,3}\\([^()\\n]{0,40}\\))?[ \\t]{0,5}[:=]+(?:[ \\t]{0,5}\\n){0,3}[ \\t]{0,5})([^\\n]+)`, 'giu');
// "das Passwort ist hunter2!", "Passwort hunter2" — only a word that looks like one: "das Passwort ist abgelaufen" stays a question
const SAID_RE = new RegExp(`((?:${SECRET_WORD})["'“”„]?[ \\t]{1,5}(?:(?:ist|war|lautet|heißt|is|was)[ \\t]{1,5})?["'“”„]?)([^\\s\\d!$%&#@*+]{0,40}[\\d!$%&#@*+][^\\s]{0,200})`, 'giu');
const HARMLESS = /^["'“”„]?(?:null|true|false|none|nein|ja|aus|an|–|-)?["'“”„]?[,;.}\]]?\s*$/i;
// "Schlüssel: Wie erneuere ich den?" — a whole question of three words or more, no digit in it
const QUESTION_RE = /^(?:wie|was|warum|wieso|weshalb|wozu|wo|woher|wohin|wann|wer|wem|wen|welche[rsnm]?|kann|how|what|why|where|when|who|which|can)(?:[ \t]+[\p{L},-]{1,40}){2,40}[ \t]{0,3}\?\s*$/iu;

/** Keys by their shape alone. */
function stripShapes(text) {
  let s = text;
  for (const re of SECRET_RES) s = s.replace(re, REMOVED);
  s = s.replace(RANDOM_RE, (m) => (looksRandom(m) ? REMOVED : m));
  return s.replace(BEARER_RE, `$1 ${REMOVED}`).replace(URL_AUTH_RE, `$1${REMOVED}@`);
}

/** Keys and whatever follows a word for one. */
function stripSecrets(text) {
  const s = stripShapes(text).replace(LABELLED_RE, (m, k, v) => (HARMLESS.test(v) || v.trim() === REMOVED || QUESTION_RE.test(v) ? m : k + REMOVED));
  return s.replace(SAID_RE, `$1${REMOVED}`);
}

/** The words of a person as they wrote them, without keys and passwords: for their own history. */
function withoutSecrets(raw) {
  const form = plainForm(raw);
  const s = stripSecrets(form);
  return s === form ? String(raw) : s;
}

// ─── Addresses ──────────────────────────────────

const EMAIL_RE = /[\p{L}\p{N}._%+'-]{1,64}@[\p{L}\p{N}_-]{1,63}(?:\.[\p{L}\p{N}_-]{1,63}){0,8}/gu;
const HEX = '[0-9A-Fa-f]';
// six pairs or more with one separator; the short form a:b:1:… only with colons; aabb.ccdd.eeff
// "MAC:aa:bb:…", "xAC-…": a pair glued to a word before a whole address belongs to the word
const GLUED_PAIR = `(?!(?<=\\p{L})${HEX}{2}(?<gs>[:_.\\- ])(?:${HEX}{1,2}\\k<gs>){5}(?:${HEX}{1,2}\\k<gs>${HEX}{1,2}\\k<gs>)?${HEX}{1,2}(?!\\k<gs>?${HEX}))`;
const MAC_RES = [
  new RegExp(`(?<!${HEX})${GLUED_PAIR}${HEX}{2}(?<s>[:_.\\- ])(?:${HEX}{2}\\k<s>){4,}${HEX}{2}(?!${HEX})`, 'gu'),
  new RegExp(`(?<!${HEX})${GLUED_PAIR}${HEX}{1,2}(?::${HEX}{1,2}){5}(?:(?::${HEX}{1,2}){2})?(?!${HEX}|:${HEX})`, 'gu'),
  new RegExp(`(?<!${HEX})${HEX}{4}([._-])${HEX}{4}\\1${HEX}{4}(?:\\1${HEX}{4})?(?!${HEX})`, 'g'),
];
const HEX_RUN_RE = /(?:0x)?[0-9A-Fa-f]{12,}/g;
const V6_RUN_RE = /[0-9A-Fa-f:.]{3,}(?:%[0-9A-Za-z_.-]{1,15})?(?:\/\d{1,3})?/g;
const V4_RE = /(?<!\d)(\d{1,3})([._-])(\d{1,3})\2(\d{1,3})\2(\d{1,3})(?!\d)(?:\/\d{1,2}(?!\d))?/g;
const HOST_RUN_RE = /[\p{L}\p{N}_.*-]+/gu;

function v4Internal([a, b]) {
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)
    // the documentation nets of examples count as internal: they belong to nobody
    || (a === 192 && b === 0);
}

function v6Internal(ip) {
  if (ip === '::' || ip === '::1') return true;
  // ::ffff:192.168.0.1 in the one spelling: ::ffff:c0a8:1
  const m = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(ip);
  if (m) { const a = parseInt(m[1], 16); return v4Internal([a >> 8, a & 255]); }
  return /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip);
}

/** One spelling per IPv6 address: 2001:db8::1 = 2001:0DB8:0::0001. */
function v6Canonical(ip) {
  try { return new URL(`http://[${ip}]/`).hostname.slice(1, -1); } catch { return ip.toLowerCase(); }
}

/** Part of an address: groups enough that they tell the network, though it is no whole address. */
const v6Rest = (s) => { const g = s.split(':').filter(Boolean); return g.length >= 4 && g.some((x) => x.length >= 3) && g.every((x) => /^[0-9A-Fa-f]{1,4}$/.test(x)); };

/** The IPv6 address in a run of hex digits, colons and dots: [from, to] of the longest one, null without. */
function v6In(run, glued) {
  if (run.length > 160) return /::|(?:[0-9A-Fa-f]{1,4}:){4}/.test(run) ? [0, run.length] : null;
  // "src:2001:db8::1" — the c belongs to the word before
  const first = run.indexOf(':');
  if (glued && first > 0 && net.isIPv6(run.slice(first + 1))) return [first + 1, run.length];
  const starts = [0];
  const ends = [run.length];
  for (let i = 0; i < run.length; i++) {
    if (run[i] !== ':' && run[i] !== '.') continue;
    starts.push(i, i + 1);
    ends.push(i, i + 1);
  }
  let best = null;
  for (const a of starts) for (const b of ends) {
    if (b - a < 3 || (best && b - a <= best[1] - best[0])) continue;
    const s = run.slice(a, b);
    if (net.isIPv6(s)) best = [a, b];
  }
  if (best) return best;
  const trimmed = run.replace(/^[:.]+|[:.]+$/g, '');
  return v6Rest(trimmed) ? [run.indexOf(trimmed), run.indexOf(trimmed) + trimmed.length] : null;
}

/** The domain at the start of "kunde.example_error.log": its length, 0 when there is none. */
function domainLength(run) {
  const labels = run.split('.');
  let best = 0;
  let at = labels[0].length + 1;
  for (let i = 1; i < labels.length; i++) {
    const tld = /^(?:xn--[a-z0-9-]{2,59}|\p{L}{2,63})(?=$|[\d_*-])/iu.exec(labels[i]);
    if (tld && !(FILE_ENDINGS.has(tld[0].toLowerCase()) && (i === labels.length - 1 || tld[0] !== labels[i]))) best = at + tld[0].length;
    at += labels[i].length + 1;
  }
  return best;
}

function domainKey(d) {
  const l = d.toLowerCase();
  return url.domainToASCII(l) || l;
}

// ─── Names ──────────────────────────────────────

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const literal = (s) => s.split(/\s+/).map(esc).join('\\s+');
const TRANSLIT = { ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss', æ: 'ae', ø: 'oe', å: 'aa' };
const FROM_TWO = { ae: 'ä', oe: 'ö', ue: 'ü', ss: 'ß' };
const isLetter = (c) => !!c && /[\p{L}\p{M}]/u.test(c);
const isUpper = (c) => !!c && c !== c.toLowerCase();
/** A script without upper and lower case (Chinese, Arabic …): words have no shape to go by, such a name is replaced wherever it stands. */
const caseless = (s) => /\p{L}/u.test(s) && s.toLowerCase() === s.toUpperCase();
const size = (s) => [...s].length;

/**
 * A name as a pattern that takes every spelling, mixed ones too: ä or ae or a, ß or
 * ss, é or e (and the other way round), blanks as dots, dashes or nothing.
 */
function namePattern(name) {
  let out = '';
  for (let i = 0; i < name.length;) {
    const two = name.slice(i, i + 2);
    const c = String.fromCodePoint(name.codePointAt(i));
    const sep = /^[\s._'’-]+/.exec(name.slice(i));
    if (sep) { out += "[\\s._'’-]{0,3}"; i += sep[0].length; continue; }
    if (FROM_TWO[two]) { out += `(?:${two}|${FROM_TWO[two]})`; i += 2; continue; }
    const bare = c.normalize('NFD').replace(/\p{M}/gu, '');
    const forms = [c, TRANSLIT[c], bare !== c && bare ? bare : null].filter(Boolean).map(esc);
    out += forms.length > 1 ? `(?:${forms.join('|')})` : forms[0];
    i += c.length;
  }
  return out;
}

/** Every string that names a person: the whole display name, its parts, the login name and its parts. */
function namesOf(user) {
  const out = new Set();
  for (const v of [user.display_name, user.username]) {
    if (typeof v !== 'string') continue;
    // a login that is an address: the address rule takes it whole, its local part is a name
    const base = plainForm(v.includes('@') ? v.split('@')[0] : v).trim().toLowerCase();
    if (!base || ROLE_NAMES.has(base)) continue;
    out.add(base);
    // an initial or a number alone names nobody
    for (const part of base.split(/[\s._'’-]+/)) if (size(part) >= 2 && !ROLE_NAMES.has(part) && !/^\d+$/.test(part)) out.add(part);
  }
  return [...out];
}

/** The words of GateControl's own texts (handbook, interface): "Benutzer" is no Ben. */
let vocabulary = null;
function knownWords() {
  if (vocabulary) return vocabulary;
  const words = new Set();
  const add = (t) => { for (const w of plainForm(t).toLowerCase().match(/[\p{L}\p{M}]{4,40}/gu) || []) words.add(w); };
  try {
    const handbook = require('./handbook');
    for (const lang of ['de', 'en']) for (const s of handbook.guideSections(lang)) add(s.text);
    for (const lang of ['de', 'en']) for (const v of Object.values(require(`../../i18n/${lang}.json`))) add(v);
  } catch { /* without them more is replaced */ }
  vocabulary = words;
  return words;
}

/** The whole word (letters only) a match stands in. */
function wordAround(text, at, length) {
  let a = at;
  let b = at + length;
  while (a > 0 && at - a < 40 && isLetter(text[a - 1])) a--;
  while (b < text.length && b - at < 80 && isLetter(text[b])) b++;
  return text.slice(a, b);
}

/** A name as a word of its own, with a genitive s, or at a change of case: "Kims", "KimsLaptop", "laptopKim". */
function standsAlone(text, at, m) {
  const before = text[at - 1];
  const next = text.slice(at + m.length, at + m.length + 2);
  const startOk = !isLetter(before) || (!isUpper(before) && isUpper(m[0]));
  let endOk = !isLetter(next[0]) || (isUpper(next[0]) && !isUpper(m[m.length - 1]));
  if (!endOk && (next[0] === 's' || next[0] === 'S')) endOk = !isLetter(next[1]) || (isUpper(next[1]) && next[0] === 's');
  return startOk && endOk;
}

/** Whole names, not inside a longer word. */
function wordRe(names) {
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${names.sort((a, b) => b.length - a.length).map(esc).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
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
  const add = (v) => {
    const d = plainForm(v).trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
    if (d && d.includes('.') && !net.isIP(d) && d.length <= 253) domains.add(d);
  };
  for (const r of rows('SELECT domain FROM domains')) add(r.domain);
  for (const r of rows('SELECT domain FROM routes WHERE domain IS NOT NULL')) add(r.domain);
  for (const r of rows('SELECT domain FROM service_bundles WHERE domain IS NOT NULL')) add(r.domain);
  for (const r of rows('SELECT host FROM tls_status')) add(r.host);
  try {
    const config = require('../../../config/default');
    add(new URL(config.app.baseUrl).hostname);
    add(config.wireguard.host);
  } catch { /* no base URL */ }
  try { const z = require('../vpnNames').current(); add(z.primary); add(z.legacy); } catch { /* no VPN names */ }
  const devices = new Set();
  const addDevice = (v) => { const d = plainForm(v).replace(/\s+/g, ' ').trim(); if (size(d) >= 2 && d.length <= 120) devices.add(d); };
  for (const r of rows('SELECT name, hostname FROM peers')) { addDevice(r.name); addDevice(r.hostname); }
  for (const r of rows('SELECT name, hostname FROM netwatch_devices')) { addDevice(r.name); addDevice(r.hostname); }
  return { users, domains: [...domains], devices: [...devices] };
}

// ─── The redactor of one conversation ───────────

class Redactor {
  /**
   * @param {object} [stored]  toJSON() of an earlier question of the conversation
   * @param {{ replaceDeviceNames?: boolean, cover?: boolean, known?: object }} [opts]
   *   cover: the conversation is about something the server noticed by itself: names of devices, rooms and gateways go
   *   everywhere but in what the person types, whatever the switch says — also in every later question (kept in toJSON)
   */
  constructor(stored, { replaceDeviceNames = false, cover = false, known } = {}) {
    this.entries = [];             // { kind, n, value, key, names? }
    this.byKey = new Map();        // kind:key → entry
    this.byToken = new Map();      // [Person-1] → entry
    this.count = {};
    this.dry = false;
    this.deviceNames = replaceDeviceNames;
    this.cover = cover || !!(stored && stored.cover === true);
    const word = crypto.randomBytes(6).toString('hex');
    this.word = word;
    this.mark = (t) => `${OPEN}${word}|${t.slice(1, -1)}${CLOSE}`;
    this.markRe = new RegExp(`${OPEN}${word}\\|((?:${KINDS})-\\d{1,5}|\\?|=[^${CLOSE}]{1,200})${CLOSE}`, 'gu');
    for (const e of stored && Array.isArray(stored.entries) ? stored.entries : []) {
      if (LABEL[e.kind] && Number.isSafeInteger(e.n)) this._store(e.kind, e.key, e.value, e.n, e.names);
    }
    this.refresh(known);
  }

  /** Read users, domains and devices again (new question, new names). */
  refresh(known = knowledge()) {
    this.people = new Map(known.users.map((u) => [`u${u.id}`, { key: `u${u.id}`, label: u.display_name || u.username, names: namesOf(u) }]));
    const all = [...this.people.values()];
    // people of earlier questions stay known, even when the account is gone or renamed
    for (const e of this.entries) if (e.kind === 'person' && Array.isArray(e.names)) all.push({ key: e.key, label: e.value, names: e.names });
    // the first account a spelling fits owns it; longer names are tried first
    this.names = [];
    const seen = new Set();
    for (const p of all) for (const n of p.names) if (!seen.has(n)) { seen.add(n); this.names.push({ p, n, pattern: namePattern(n) }); }
    this.names.sort((a, b) => b.n.length - a.n.length);
    this.personRe = this.names.length ? new RegExp(this.names.map((x) => x.pattern).join('|'), 'giu') : null;
    this.owners = new Map();
    const domains = new Set();
    for (const d of known.domains) for (const x of [d, url.domainToUnicode(d), url.domainToASCII(d)]) if (x) domains.add(x.toLowerCase());
    this.domainRe = domains.size ? new RegExp(`(?:\\*\\.)?(?:[\\p{L}\\p{N}_-]{1,63}\\.){0,8}(?:${[...domains].sort((a, b) => b.length - a.length).map(esc).join('|')})`, 'giu') : null;
    this.knownDevices = known.devices;
    this._deviceRe();
  }

  _deviceRe() {
    if (!this.deviceNames && !this.cover) { this.deviceRe = null; return; }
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

  /** The marked placeholder of a value (a new one the first time). */
  _token(kind, key, value, names) {
    let e = this.byKey.get(`${kind}:${key}`);
    if (!e) {
      if (this.dry) return this.mark('[?]');
      if (this.entries.length >= MAX_ENTRIES) return REMOVED;
      e = this._store(kind, key, value, (this.count[kind] || 0) + 1, names);
    }
    return this.mark(`[${LABEL[kind]}-${e.n}]`);
  }

  /** Run fn over the parts of a text that are no placeholder. */
  _outside(text, fn) {
    let out = '';
    let last = 0;
    for (const m of text.matchAll(this.markRe)) {
      out += fn(text.slice(last, m.index)) + m[0];
      last = m.index + m[0].length;
    }
    return out + fn(text.slice(last));
  }

  /** The name a match is: { p, n }, null without one. */
  _nameOf(m) {
    const l = m.toLowerCase();
    if (!this.owners.has(l)) {
      for (const x of this.names) x.whole = x.whole || new RegExp(`^(?:${x.pattern})$`, 'iu');
      const hit = this.names.find((x) => x.whole.test(l));
      if (this.owners.size > 5000) this.owners.clear();
      this.owners.set(l, hit || null);
    }
    return this.owners.get(l);
  }

  /** skip: names (as in this.names) that cannot stand for a person in this text. */
  _people(text, skip) {
    if (!this.personRe) return text;
    return text.replace(this.personRe, (m, ...rest) => {
      const at = rest[rest.length - 2];
      const hit = this._nameOf(m);
      if (!hit || (skip && skip.has(hit.n))) return m;
      if (!caseless(m) && !standsAlone(text, at, m)) {
        // inside another word: names of one or two letters are part of nearly every word; longer ones go
        // unless the word is one of GateControl's own ("Benutzer")
        if (size(m) < 3 || knownWords().has(wordAround(text, at, m.length).toLowerCase())) return m;
      }
      return this._token('person', hit.p.key, hit.p.label, hit.p.names);
    });
  }

  _v6(text) {
    return text.replace(V6_RUN_RE, (m, at) => {
      const body = /^[0-9A-Fa-f:.]+/.exec(m)[0];
      if (body.indexOf(':') === body.lastIndexOf(':')) return m;
      const hit = v6In(body, /[\p{L}\p{N}]/u.test(text[at - 1] || ''));
      if (!hit) return m;
      const [a, b] = hit;
      const ip = body.slice(a, b);
      if (ip === '::') return m;
      const c = net.isIPv6(ip) ? v6Canonical(ip) : ip.toLowerCase();
      // zone and prefix length belong to the address
      const tail = b === body.length ? m.slice(body.length) : '';
      const bits = /\/\d+$/.exec(tail);
      const token = this._token(v6Internal(c) ? 'ip_internal' : 'ip_external', c + (bits ? bits[0] : ''), ip + tail);
      return this._v6(body.slice(0, a)) + token + (b === body.length ? '' : this._v6(m.slice(b)));
    });
  }

  _macs(text) {
    const token = (m) => this._token('mac', m.toLowerCase().replace(/^0x/, '').split(/[:_. -]/).map((x, i, a) => (a.length > 4 ? x.padStart(2, '0') : x)).join(''), m);
    let s = text;
    // numbers with blanks or dots between them may be anything, with a letter from a to f they are one
    for (const re of MAC_RES) s = this._outside(s, (t) => t.replace(re, (m) => (/[ .]/.test(m) && !/[a-f]/i.test(m) ? m : token(m))));
    return this._outside(s, (t) => t.replace(HEX_RUN_RE, (m) => (/^20[2-4]\d[01]\d[0-3]\d\d*$/.test(m) || (/^\d+$/.test(m) && ![12, 16].includes(m.length)) ? m : token(m))));
  }

  _hosts(text, frame) {
    // every run of letters, digits and dots, taken apart at double dots and the dots at its ends
    return text.replace(HOST_RUN_RE, (run) => (run.includes('.') ? run.split(/(\.{2,}|^\.|\.$)/).map((x) => (x.length > 3 && x.includes('.') ? this._host(x, frame) : x)).join('') : run));
  }

  _host(m, frame) {
    const hit = frame ? null : this._nameOf(m); // a login like kim.muster
    if (hit) return this._token('person', hit.p.key, hit.p.label, hit.p.names);
    if (FILE_NAMES.has(m.toLowerCase())) return m;
    const n = domainLength(m);
    return n ? this._domain(m.slice(0, n)) + m.slice(n) : m;
  }

  _domain(m) { return this._token('domain', domainKey(m), m); }

  _v4(text) {
    return text.replace(V4_RE, (m, a, sep, b, c, d) => {
      const parts = [a, b, c, d].map(Number);
      if (parts.some((x) => x > 255)) return m;
      // masks and "any" name nobody
      if (parts[0] === 255 || parts.every((x) => x === 0)) return m;
      const bits = /\/\d+$/.exec(m);
      return this._token(v4Internal(parts) ? 'ip_internal' : 'ip_external', parts.join('.') + (bits ? bits[0] : ''), m);
    });
  }

  /** A value in its one form → marked text, everything replaced. */
  _pass(s0, typed = false) {
    let s = this._outside(s0, stripSecrets);
    s = this._outside(s, (t) => t.replace(EMAIL_RE, (m) => this._token('email', m.toLowerCase(), m)));
    if (this.domainRe) s = this._outside(s, (t) => t.replace(this.domainRe, (m) => this._domain(m)));
    s = this._addresses(s, false);
    // with cover alone the words of the person stay as in step 1
    if (this.deviceRe && (this.deviceNames || !typed)) s = this._outside(s, (t) => t.replace(this.deviceRe, (m) => this._token('device', m.toLowerCase(), m)));
    return this._outside(s, (t) => this._people(t));
  }

  _addresses(s0, frame) {
    let s = this._macs(s0);
    s = this._outside(s, (t) => this._v6(t));
    s = this._outside(s, (t) => this._hosts(t, frame));
    return this._outside(s, (t) => this._v4(t));
  }

  /** Fixed text with values in it: around the values only shapes count, nothing this GateControl knows. */
  _frame(s0) {
    const s = this._outside(this._outside(s0, stripShapes), (t) => t.replace(EMAIL_RE, (m) => this._token('email', m.toLowerCase(), m)));
    return this._show(this._addresses(s, true));
  }

  _show(s) { return s.replace(this.markRe, (m, t) => (t[0] === '=' ? t.slice(1) : `[${t}]`)); }

  /** Text without the marks of anybody else, a typed placeholder made harmless ("[Person-1]" → "(Person 1)"). */
  _clean(raw) {
    let out = '';
    let last = 0;
    const s = String(raw == null ? '' : raw);
    const clean = (t) => harmless(plainForm(t));
    for (const m of s.matchAll(this.markRe)) { out += clean(s.slice(last, m.index)) + m[0]; last = m.index + m[0].length; }
    return out + clean(s.slice(last));
  }

  /** Replace a value; marked, to be cut and put into fixed text. */
  part(raw) { return this._pass(this._clean(raw)); }

  /** Replace what a person typed → bracket form, as it is stored. */
  text(raw) { return this._show(this._pass(this._clean(raw), true)); }

  /** Public text — the caller knows it is (tools/context.js): no account, domain or device changes it. The shapes of keys still go. */
  fixed(raw) { return stripShapes(harmless(String(raw == null ? '' : raw).replace(/\p{Co}/gu, ''))); }

  /** A value the caller checked (a version): it only looks like an address. */
  plain(v) { return v == null || v === '' ? v : `${OPEN}${this.word}|=${plainForm(v).slice(0, 200)}${CLOSE}`; }

  /** What stands in marked text, readable. */
  show(marked) { return this._show(String(marked == null ? '' : marked)); }

  _marked(text) { return String(text).replace(TOKEN_RE, (m) => (this.byToken.has(m) ? this.mark(m) : m)); }

  /** A value that was replaced before, once more: its placeholders stay, whatever else turns up goes. Marked. */
  partAgain(text, { typed = false } = {}) { return this._pass(this._marked(text), typed); }

  /** A text of the server whose values were replaced one by one: only marked again. Replacing it as a whole would tell a name that is a word of the sentence by its gap. */
  replaced(text) { return this._marked(text); }

  again(text) { return this._show(this.partAgain(text)); }

  /**
   * An answer of a model for the history. It never saw the names that were known
   * then: where one stands, it is a word of its own. Only later accounts are replaced.
   */
  answerAgain(text, knownThen) { return this._outside(this._marked(text), (t) => this._people(t, new Set(knownThen))); }

  /** The names of now, for answerAgain() later. */
  knownNames() { return this.names.map((x) => x.n); }

  /** A name of a device, room or gateway: one line, people in it replaced, with the switch (or cover) the whole name. */
  name(value) {
    if (value == null) return null;
    const v = plainForm(value).replace(/\s+/g, ' ').trim();
    if (!v || (!this.deviceNames && !this.cover)) return this.part(v);
    const key = v.toLowerCase();
    const known = this.byKey.has(`device:${key}`);
    const t = this._token('device', key, v);
    if (!known && !this.dry) this._deviceRe();
    return t;
  }

  /** A user by the number of the account, whatever the name looks like; null without one. */
  person(id) {
    if (id == null) return null;
    let p = this.people.get(`u${id}`);
    if (!p) {
      const u = rows(`SELECT id, username, display_name FROM users WHERE id = ${Number(id)}`)[0];
      if (!u) return null;
      p = { key: `u${u.id}`, label: u.display_name || u.username, names: namesOf(u) };
    }
    return this._token('person', p.key, p.label, p.names);
  }

  /**
   * Does a value fit a filter of the model? Compared is what the model may see: a
   * name or a domain is found by its placeholder only, so nothing can be guessed.
   */
  matcher(filter) {
    const f = String(filter || '').trim().toLowerCase();
    return (marked) => !f || this._show(marked()).toLowerCase().includes(f);
  }

  /** fn() without handing out new placeholders (unknown ones read "[?]"). */
  looking(fn) {
    const was = this.dry;
    this.dry = true;
    try { return fn(); } finally { this.dry = was; }
  }

  /**
   * What decides which values are replaced, as one string: the names, domains and (when they go) devices known now, the
   * switches, the version of the rules. A text replaced under the same basis would come out the same today.
   */
  basis() {
    const devices = this.deviceNames || this.cover ? this.knownDevices : [];
    const list = [[...new Set(this.names.map((x) => x.n))], this.domainRe ? this.domainRe.source.split('|') : [], devices].map((l) => [...l].sort());
    return crypto.createHash('sha256').update(JSON.stringify([require('../../../package.json').version, this.deviceNames, this.cover, list])).digest('hex');
  }

  // ─── Sealed for the AI service ────────────────

  /** The instruction: fixed text of GateControl (prompt.js), as it is. */
  system(text) { return ai.chat.seal({ text }); }

  /**
   * A neutral message (services/ai/chat.js): fixed text with marked values in it.
   * The calls and the raw blocks of an answer came from the provider and go back
   * as they are. fixed: public text only (a handbook, an example question).
   */
  message(m) {
    const out = (text, fixed) => (fixed ? this._show(text) : this._frame(text));
    if (m.role === 'user') return ai.chat.seal({ role: 'user', text: out(m.text, m.fixed) });
    if (m.role === 'tool') return ai.chat.seal({ role: 'tool', results: m.results.map((r) => Object.freeze({ id: r.id, name: r.name, error: !!r.error, text: out(r.text, r.own) })) });
    if (m.raw) return ai.chat.seal({ role: 'assistant', text: m.text || '', calls: m.calls || [], raw: m.raw });
    return ai.chat.seal({ role: 'assistant', text: this._show(m.text), calls: [] });
  }

  // ─── Back, for the display ────────────────────

  restore(text) {
    return String(text == null ? '' : text).replace(LOOSE_RE, (m, a, an, b, bn) => {
      const e = this.byToken.get(`[${a || b}-${Number(an || bn)}]`);
      return e ? e.value : m;
    });
  }

  /**
   * The value a model gives back, in the words of the person: a placeholder of a name stands for whatever part of it
   * was typed ("Laptop [Person-1]" → "Laptop Lena", not the whole account name). originals: what the person wrote.
   * → { value, typed } — typed: it stands there as a whole word; null with a placeholder nobody handed out.
   */
  written(value, originals) {
    const text = plainForm(value).trim();
    let pattern = '';
    let last = 0;
    for (const m of text.matchAll(LOOSE_RE)) {
      const e = this.byToken.get(`[${m[1] || m[3]}-${Number(m[2] || m[4])}]`);
      if (!e) return null;
      const names = [e.value, ...(e.names || [])].map((x) => plainForm(x).trim()).filter(Boolean).sort((a, b) => b.length - a.length);
      pattern += literal(text.slice(last, m.index)) + (e.kind === 'person' ? `(?:${names.map(namePattern).join('|')})` : literal(plainForm(e.value).trim()));
      last = m.index + m[0].length;
    }
    pattern += literal(text.slice(last));
    if (!pattern) return null;
    const re = new RegExp(`(?<![\\p{L}\\p{N}._*-])${pattern}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, 'iu');
    for (const o of originals) { const m = re.exec(plainForm(o)); if (m) return { value: m[0], typed: true }; }
    return { value: this.restore(text), typed: false };
  }

  /** The placeholders that occur in the given texts: [{ kind, original, placeholder }]. */
  mapping(texts) {
    const seen = new Set();
    for (const t of texts) for (const m of String(t).matchAll(TOKEN_RE)) if (this.byToken.has(m[0])) seen.add(m[0]);
    return [...seen].map((t) => ({ kind: this.byToken.get(t).kind, original: this.byToken.get(t).value, placeholder: t }));
  }

  toJSON() { return { v: 1, entries: this.entries, ...(this.cover ? { cover: true } : {}) }; }
}

module.exports = { Redactor, knowledge, namesOf, cut, plainForm, withoutSecrets, REMOVED, LABEL };
