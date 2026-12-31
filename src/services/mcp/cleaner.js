'use strict';

// Free text on its way to the model (docs/feature-mcp.md „Freitext“): names people typed, messages of other programs,
// lines of logs. What looks like a secret goes, whatever the field is called. This is a net with holes: a password that
// is an ordinary word in an ordinary sentence gets through. What must not go out at all is not named in the catalogue.
//
//   text(s)   the net
//   trace(s)  the net, and without addresses of devices and people: for logs

const TEXT_MAX = 2000;
const HIDDEN = '[hidden]';

// control, direction and invisible characters: they could make a text look like another one, or carry words nobody sees
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}]/gu;
const visible = (s) => s.toWellFormed().replace(/\r\n?|[\u2028\u2029\u0085]/g, '\n').replace(/\t/g, ' ').replace(UNSEEN, (c) => (c === '\n' ? c : ''));

// ─── Names of secrets ───

// anywhere in a name: smtp_password, dbPasswd, clientSecret
const PART = /pass(?:word|wd|phrase|code|wort)|kennwort|passwort|secret|geheim|token|credential|apikey|accesskey|privatekey|secretkey|presharedkey|authorization|cookie|signature|installcode|setupcode|zugangscode|einrichtungscode|recoverycode|schl(?:ü|ue)ssel/;
// only as a word of its own: „pin“ is also in „shipping“
const WORD = new Set(['pwd', 'pw', 'pass', 'psk', 'pin', 'puk', 'otp', 'totp', 'sid', 'sig', 'jwt', 'key', 'auth', 'bearer', 'nonce', 'seed', 'salt', 'hash', 'cred', 'creds', 'session', 'sessionid', 'code']);
// only a fact about one, not the thing itself
const FACT = /(?:^|[_.-])(?:has|is|needs?|must|num|count|max|min)(?=[_A-Z.-])|(?:_|-|\.)?(?:set|count|enabled|required|type|kind|at|id|age|state|status|len|length|name|ms|days)$/;

function secretName(name) {
  const lower = name.toLowerCase();
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-zäöüß0-9]+/).filter(Boolean);
  if (FACT.test(name) && !/(?:pass|pwd|secret|pin)/i.test(words[words.length - 1] || '')) return null;
  if (PART.test(lower.replace(/[^a-zäöüß]/g, ''))) return words.length > 1 ? 'compound' : 'plain';
  return words.some((w) => WORD.has(w)) ? (words.length > 1 ? 'compound' : 'short') : null;
}
/** Nothing worth hiding: true, null, a small number. */
/** Names of a password in the narrow sense: it may have several words. */
const LONG = /pass(?:word|wort|phrase|wd)?$|pwd$|kennwort$|secret$|geheimnis$|token$/i;
const HARMLESS = /^(?:true|false|null|none|undefined|\d{1,3})$/i;
// „code“ is mostly the name of an error: ECONNREFUSED, http_502, not_found
const ERROR_NAME = /^(?:[A-Z][A-Z_]*|[a-z][a-z_]*|[A-Za-z_]+\d{1,4})$/;
const NUMBER_WORD = /(?:^|[^a-z])(?:pin|puk|otp|totp)$/i;
const isCode = (name) => /(?:^|[^a-z])code$/i.test(name);
/** Does a word after „token “ look like one? Digits, or capitals inside: no word of a sentence. */
const odd = (v) => (/\d/.test(v) || /[a-z][A-Z]/.test(v) || /[^\p{L}\d.,;:!?'")\]}-]/u.test(v)) && !HARMLESS.test(v.replace(/[.,;:!?'")\]}]+$/, ''));

const QUOTED = '"(?:[^"\\\\]|\\\\.)*"|\'(?:[^\'\\\\]|\\\\.)*\'';
const NAME = '[A-Za-zÄÖÜäöüß_][\\wÄÖÜäöüß.-]{0,63}';
// name=value, "name": "value", name => value
const PAIR = new RegExp(`(?:(?<![\\w.]|\\w-)|(?<=%[0-9A-Fa-f]{2}))(${NAME})(["'\\]]{0,2}\\s{0,3}(?:=>|->|[→:=;|]|%3[ADad])\\s{0,3})([bBrRuU]{0,2}(?:${QUOTED})|["'][^\\n]*|\\[[^\\]\\n]{0,400}\\]|[^\\s,;&|"'<>{}\\[\\]]+)`, 'g');
// after „password: “ several words may follow: up to a sign that ends them, or the next name
const MORE = /^(?:\s{1,2}(?![\w-]+\s{0,2}[:=])[^\s,;&|"'<>{}·]+)+/;
// --name value, name value, name "value"
const SPACED = new RegExp(`(?<![\\w.-])(--?)?(${NAME})(\\s{1,3})(${QUOTED}|[^\\s·|<>]+)`, 'g');

/** Looks at every name, also at one that stands where a value would be. */
function named(s, re, decide, more = () => 0) {
  let out = '';
  let from = 0;
  re.lastIndex = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const cut = decide(m);
    if (cut === null) { re.lastIndex = m.index + (m[0].indexOf(m[1] && /^--?$/.test(m[1]) ? m[2] : m[1] || m[2]) + (/^--?$/.test(m[1] || '') || !m[1] ? m[2] : m[1]).length); continue; }
    out += s.slice(from, m.index) + cut;
    from = m.index + m[0].length;
    from += more(m, s.slice(from, from + 200));
    re.lastIndex = from;
  }
  return out + s.slice(from);
}
const pairs = (s) => named(s, PAIR, (m) => {
  const v = m[3].replace(/^[bru]{0,2}["']|["']$/gi, '');
  if (!v || v.startsWith(HIDDEN) || HARMLESS.test(v) || !secretName(m[1]) || (isCode(m[1]) && ERROR_NAME.test(v) && !/pass|setup|install|recovery|access/i.test(m[1]))) return null;
  const q = /^["']/.test(m[3]) ? m[3][0] : '';
  return `${m[1]}${m[2]}${q}${HIDDEN}${q}`;
}, (m, rest) => (/^["'[]/.test(m[3]) || !LONG.test(m[1]) ? 0 : (MORE.exec(rest) || [''])[0].length));
const spaced = (s) => named(s, SPACED, (m) => {
  const kind = secretName(m[2]);
  const v = m[4].replace(/^["']|["']$/g, '');
  if (!kind || !v || v.startsWith(HIDDEN) || HARMLESS.test(v) || /^[:=]/.test(m[4])) return null;
  if (/^[A-Za-z_-]+$/.test(v) && secretName(v.replace(/^-+/, ''))) return null; // „token client_secret x“: the next one is the name
  if (isCode(m[2]) && ERROR_NAME.test(v) && !m[1]) return null;
  if (NUMBER_WORD.test(m[2]) && /^\d{4,10}$/.test(v)) return `${m[1] || ''}${m[2]}${m[3]}${HIDDEN}`;
  const quoted = /^["']/.test(m[4]);
  if (!m[1] && !(quoted && kind !== 'short') && !(kind === 'short' ? v.length >= 6 && odd(v) : odd(v)) && !(kind === 'compound' && /_|[a-z][A-Z]/.test(m[2]) && v.length >= 6)) return null;
  return `${m[1] || ''}${m[2]}${m[3]}${HIDDEN}`;
});

// ─── Shapes of secrets ───

const SHAPES = [
  // JSON inside JSON: the quotes count, not how often they are masked
  [/\\+(?=["'])|\\+u0022/g, (m) => (m.endsWith('u0022') ? '"' : '')],
  // quotes as an address or a page writes them
  [/%22|&quot;|&#(?:34|x22);/gi, '"'],
  [/%27|&apos;|&#(?:39|x27);/gi, "'"],
  // YAML: the value stands in the lines below
  [/^([ \t-]{0,40}["']?([\w.-]{2,60})["']?:[ \t]{0,4}[|>][+-]?\d?[ \t]{0,4}\r?\n)(?:[ \t]+[^\n]*(?:\n|$))+/gm, (m, a, name) => (secretName(name) ? `${a}  ${HIDDEN}\n` : m)],
  // plist
  [/(<key>([^<]{1,60})<\/key>\s{0,20}<(\w{1,20})>)[^<]{1,2000}(?=<\/\3>)/gi, (m, a, name) => (secretName(name.trim()) ? `${a}${HIDDEN}` : m)],
  // a name and its value as two fields, in either order; a tag; what a shell or a database is told
  [/((?:name|key|field|param|parameter|header|id)["']?\s{0,2}[:=]\s{0,2}["']?([\w.-]{2,60})["']?[\s,;]{1,4}(?:["']?[\w.-]{1,40}["']?\s{0,2}[:=]\s{0,2}(?:"[^"\n]{0,200}"|'[^'\n]{0,200}'|[^\s,;}>"']{1,200})[\s,;]{1,4}){0,2}["']?(?:value|val|content|data|text)["']?\s{0,2}[:=]\s{0,2})("[^"\n]*"?|'[^'\n]*'?|[^\s,;}>]+)/gi, (m, a, name) => (secretName(name) ? `${a}${HIDDEN}` : m)],
  [/((?:value|val|content|data|text)["']?\s{0,2}[:=]\s{0,2})("[^"\n]*"|'[^'\n]*'|[^\s,;}>]+)([\s,;]{1,4}["']?(?:name|key|field|param|parameter|header|id)["']?\s{0,2}[:=]\s{0,2}["']?([\w.-]{2,60}))/gi, (m, a, v, b, name) => (secretName(name) ? `${a}${HIDDEN}${b}` : m)],
  [/<([\w:.-]{2,60})(\s[^<>]{0,200})?>(<!\[CDATA\[[^\]]{0,2000}\]\]>|[^<]{1,2000})<\/\1>/g, (m, tag, attr = '') => (secretName(tag.split(':').pop()) ? `<${tag}${attr}>${HIDDEN}</${tag}>` : m)],
  [/(?<=^|\s)(-u|--user|--proxy-user)([\s=]{1,3})[^\s:"']+:[^\s"']+/g, `$1$2${HIDDEN}`],
  [/\b((?:sshpass|mysql\w*|mariadb\w*|docker login|podman login|smbclient|ldap\w+|redis-cli|psql|mongo\w*)\b(?:[^\n]{0,200}?\s)?-(?:p|w|a)\s?)(?!\s)(?:"[^"\n]*"|'[^'\n]*'|[^\s"']+)/g, `$1${HIDDEN}`],
  [/\b(identified\s+(?:with\s+\S+\s+)?(?:by|as)\s+)(?:'[^'\n]*'?|"[^"\n]*"?|\S+)/gi, `$1${HIDDEN}`],
  [/(\bWIFI:[^\n]{0,300}?\bP:)(?:\\.|[^;\\\n])*/g, `$1${HIDDEN}`],
  [/-----BEGIN [A-Z0-9 ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*-----|$)/g, HIDDEN],
  // the rest of the line belongs to it
  [/\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?)[^\n"']+/gi, `$1${HIDDEN}`],
  [/\b((?:set-)?cookie2?["']?\s*[:=]\s*["']?)[^\n"']+/gi, `$1${HIDDEN}`],
  [/\b(bearer|negotiate)\s+[^\s"',;]{4,}/gi, `$1 ${HIDDEN}`],
  [/\b(basic|digest)\s+(?=[^\s"',;]*[\dA-Z=])[A-Za-z0-9+/_=-]{8,}/g, `$1 ${HIDDEN}`],
  // user and password of an address, also with a slash in the password
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s@"'<>]*:[^\s@"'<>]*@/gi, '$1'],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'<>]+@/gi, '$1'],
  // what an address asks for, and what stands behind „#“ when it is more than a place on the page
  [/((?:\b[a-z][a-z0-9+.-]*:\/\/[^\s?#"'<>]+|(?<![\w.])\/[^\s?#"'<>]*))\?[^\s"'<>]*/gi, '$1'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s#"'<>]+)#[^\s"'<>]*[=&%][^\s"'<>]*/gi, '$1'],
  // known tokens
  [/\bgc[a-z]{0,2}_(?:[a-z]{2,4}_)?[A-Za-z0-9_-]{16,}/g, HIDDEN],
  [/\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*){1,4}/g, HIDDEN],
  [/\b(?:sk|pk|rk|whsec|ghp|gho|ghu|ghs|ghr|github_pat|glpat|gldt|xox[abeoprs]|xapp|npm|hf|dop_v1|shpat|sq0atp|pypi|tskey|ntn|secret)[-_][A-Za-z0-9_-]{12,}/g, HIDDEN],
  [/\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{12,}\b/g, HIDDEN],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, HIDDEN],
  [/\bya29\.[0-9A-Za-z_-]{10,}/g, HIDDEN],
  [/\bSG\.[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{10,}/g, HIDDEN],
  [/\b\d{6,12}:[A-Za-z0-9_-]{30,}/g, HIDDEN], // Telegram
  [/\$(?:argon2\w*|2[abxy]|5|6|scrypt)\$[^\s"']+/g, HIDDEN],
  // codes in groups: set-up, recovery, HomeKit, Matter (a UUID has another form)
  [/(?<![\w-])(?:[0-9A-Z]{4,5}-){2,}[0-9A-Z]{4,5}(?![\w-])/g, HIDDEN],
  // the set-up code of a device, however somebody typed it (services/clientEnrollment.js normalizeCode)
  [/(?<![\w-])(?=[0-9a-f -]*\d)(?=[0-9 -]*[a-f])(?:[0-9a-f]{4}([ -]?)[0-9a-f]{4}\1[0-9a-f]{4}\1[0-9a-f]{4})(?![\w-])/gi, HIDDEN],
  [/(?<![\w-])(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{4}-[A-Z0-9]{4}(?![\w-])/g, HIDDEN],
  [/(?<![\w.-])(?:\d{3}-\d{2}-\d{3}|\d{4}-\d{3}-\d{4}|\d{3} \d{3} ?\d{3})(?![\w-])/g, HIDDEN],
  [/(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=(?![A-Za-z0-9+/=])/g, HIDDEN],
  // a password glued to its option: mysql -pGeheim1
  [/(?<=\s|^)-p(?=\S*\d)[^\s"'-][^\s"']{5,}/g, `-p${HIDDEN}`],
];

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** How often digits, small and capital letters change places, per character. Thrown dice: 0.5 to 0.6, words and numbers: under 0.2. */
function turns(s) {
  let n = 0;
  const kind = (c) => (c >= '0' && c <= '9' ? 0 : (c >= 'a' && c <= 'z' ? 1 : 2));
  for (let i = 1; i < s.length; i++) if (kind(s[i]) !== kind(s[i - 1])) n += 1;
  return n / s.length;
}
/** Long and thrown together. A date, a version or the address of a device is too short or has its own signs in between. */
function random(s) {
  if (/^[0-9a-f]{32,}$/i.test(s)) return true;
  return s.length >= 20 && !UUID.test(s) && /\d/.test(s) && /[A-Za-z]/.test(s) && turns(s) >= 0.22;
}
const RUN = /[A-Za-z0-9_+/=~-]{20,}/g;
const runs = (s) => s.replace(RUN, (r) => {
  if (UUID.test(r)) return r;
  // with signs in between it has to be clearer: a path or a file name also has them
  const bare = r.replace(/[^A-Za-z0-9]/g, '');
  if (bare.length >= 20 && /[a-z]/.test(bare) && /[A-Z]/.test(bare) && turns(bare) >= (/\d/.test(bare) ? 0.36 : 0.42)) return HIDDEN;
  // or one of its parts: backup-2026-<random>
  return r.split(/([-_+/=~]+)/).map((p) => (random(p) ? HIDDEN : p)).join('');
});

/** The part of a path nobody types is shortened, so that lines about the same thing still look alike. */
const segments = (s) => s.replace(/(?<=\/)[^\s/?#"'<>]{16,}/g, (p) => (/\d/.test(p) && /[A-Za-z]/.test(p) && !p.includes('.') && (random(p) || (/[a-z]/.test(p) && /[A-Z]/.test(p) && !/[-_ ]/.test(p))) ? `${p.slice(0, 4)}…` : p));

function text(given) {
  let s = visible(String(given).slice(0, TEXT_MAX * 4));
  // cut in the middle: the last word may be half a secret that no longer looks like one
  if (String(given).length > TEXT_MAX * 4) s = s.replace(/\S*$/, '');
  for (const [re, by] of SHAPES) s = s.replace(re, by);
  s = runs(segments(spaced(pairs(s))));
  return s.length > TEXT_MAX ? `${s.slice(0, TEXT_MAX)}…` : s;
}

const PLACE = [
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[address]'],
  [/\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi, '[address]'],
  [/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?(?![\w.]|\.\d)/g, '[address]'],
  [/(?<![\w:])(?=[0-9a-f:.]*:[0-9a-f:.]*:)(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?:%\w+)?(?![\w:])/gi, (m) => (/^\d{1,2}:\d{2}:\d{2}$/.test(m) ? m : '[address]')],
];
function trace(given) {
  let s = text(given);
  for (const [re, by] of PLACE) s = s.replace(re, by);
  return s;
}

module.exports = { text, trace, visible, random, secretName, TEXT_MAX, HIDDEN };
