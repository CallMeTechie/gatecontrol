'use strict';

// Default addresses of the licence server and how a configured value is read.
//
// The licence server moved from the website (callmetechie.de) to ACTIV.8
// (activ8.dev). The defaults are ordered lists: the ACTIV.8 address first, the
// former address of the website behind it as fallback. The website keeps the
// former addresses (proxy for the licence check, 308 for JWKS and EOL), so an
// installation reaches the licence server as long as one of the two answers.
// The next address is asked only after a network error, a timeout or a 5xx
// (licenseV2.urlList; EOL: any answer without a valid file).
//
// Rule for a value set in the environment (GC_LICENSE_*):
//   - not set or empty → the default list
//   - an entry that is a former address of the website and no entry of the
//     list names activ8.dev → the matching ACTIV.8 address is put directly in
//     front of the first such entry. Everything else stays as configured: own addresses,
//     their order and their place before or after the website.
//   - a list that already names activ8.dev, or that has no former address of
//     the website (an own licence server, a mirror) → unchanged
// So an .env that carries the former default (copied from .env.example or set
// by hand) gets the same order as a fresh install, and nothing configured is
// removed. The issuer of the tokens stays fixed (licenseV2.ISSUER), it never
// follows an address.

const ACTIV8_HOST = 'activ8.dev';
const WEBSITE_HOSTS = new Set(['callmetechie.de', 'www.callmetechie.de']);

// variable → [ACTIV.8 address, former address of the website]
const PAIRS = new Map([
  ['GC_LICENSE_SERVER', ['https://activ8.dev/api/licenses/validate', 'https://callmetechie.de/api/licenses/validate']],
  ['GC_LICENSE_SERVER_V2', ['https://activ8.dev/api/v2/licenses', 'https://callmetechie.de/api/v2/licenses']],
  ['GC_LICENSE_JWKS_URL', ['https://activ8.dev/v/callmetechie/keys', 'https://callmetechie.de/api/licenses/keys']],
  ['GC_LICENSE_EOL_URL', ['https://activ8.dev/v/callmetechie/eol/gatecontrol', 'https://callmetechie.de/api/eol/gatecontrol']],
]);

// The release asset outlives both servers (docs/feature-license-eol.md).
const EOL_RELEASE_ASSET = 'https://github.com/CallMeTechie/gatecontrol/releases/download/eol/eol.json';

const DEFAULT_LISTS = new Map([...PAIRS].map(([key, pair]) => [
  key, (key === 'GC_LICENSE_EOL_URL' ? [...pair, EOL_RELEASE_ASSET] : pair).join(','),
]));
const DEFAULTS = Object.freeze(Object.fromEntries(DEFAULT_LISTS));

function parse(u) {
  try { return new URL(u); } catch { return null; }
}

/** Former website address of `key`: https, the website's host, the same path (trailing slash ignored). */
function isFormerAddress(pair, entry) {
  const u = parse(entry);
  const former = parse(pair[1]);
  if (!u || !former || u.protocol !== 'https:' || u.port !== '' || u.search || u.hash) return false;
  return WEBSITE_HOSTS.has(u.hostname) && u.pathname.replace(/\/+$/, '') === former.pathname;
}

function namesActiv8(entry) {
  const u = parse(entry);
  return !!u && (u.hostname === ACTIV8_HOST || u.hostname.endsWith('.' + ACTIV8_HOST));
}

/**
 * The address list of a licence variable, with the rule above applied.
 * @param {string} key  GC_LICENSE_SERVER, GC_LICENSE_SERVER_V2, GC_LICENSE_JWKS_URL or GC_LICENSE_EOL_URL
 * @param {string|undefined} value  the configured value (process.env)
 * @returns {{value:string, supplemented:boolean}}
 */
function resolve(key, value) {
  const pair = PAIRS.get(key);
  if (!pair) throw new Error(`no licence default for ${key}`);
  if (value === undefined || value === null || String(value).trim() === '') {
    return { value: DEFAULT_LISTS.get(key), supplemented: false };
  }
  const raw = String(value);
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (list.some(namesActiv8) || !list.some((e) => isFormerAddress(pair, e))) return { value: raw, supplemented: false };
  const out = [];
  let added = false;
  for (const entry of list) {
    if (!added && isFormerAddress(pair, entry)) { out.push(pair[0]); added = true; }
    out.push(entry);
  }
  return { value: out.join(','), supplemented: true };
}

module.exports = { DEFAULTS, EOL_RELEASE_ASSET, resolve };
