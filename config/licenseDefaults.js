'use strict';

// Default addresses of the licence server and how a configured value is read.
//
// The licence server is ACTIV.8 (activ8.dev). The defaults name ACTIV.8 only;
// the former addresses on the website (callmetechie.de) are no longer a
// fallback. GC_LICENSE_EOL_URL keeps the signed release asset on GitHub behind
// ACTIV.8 on purpose: an EOL file is published only at the end of life and has
// to be reachable even when no licence server answers any more
// (docs/feature-license-eol.md). Lists are tried in order; the next address is
// asked only after a network error, a timeout or a 5xx (licenseV2.urlList;
// EOL: any answer without a valid file).
//
// Rule for a value set in the environment (GC_LICENSE_*):
//   - not set or empty → the default list
//   - an entry that is the former default address on the website (https,
//     callmetechie.de or www.callmetechie.de, the same path; a trailing slash
//     does not count) → replaced by the matching ACTIV.8 address; when the
//     list names that ACTIV.8 address already, the entry is dropped instead
//     (no duplicate)
//   - every other entry stays as configured: own addresses, their order, other
//     paths or spellings on the website
//   - a list without a former default address (an own licence server, a
//     mirror) → unchanged
// So an .env that carries the former default (copied from .env.example or set
// by hand) gets the same list as a fresh install. The issuer of the tokens
// stays fixed (licenseV2.ISSUER, the string 'callmetechie.de'); it is no
// address and never follows one.

const WEBSITE_HOSTS = new Set(['callmetechie.de', 'www.callmetechie.de']);

// variable → [ACTIV.8 address, former default address on the website]
const PAIRS = new Map([
  ['GC_LICENSE_SERVER', ['https://activ8.dev/api/licenses/validate', 'https://callmetechie.de/api/licenses/validate']],
  ['GC_LICENSE_SERVER_V2', ['https://activ8.dev/api/v2/licenses', 'https://callmetechie.de/api/v2/licenses']],
  ['GC_LICENSE_JWKS_URL', ['https://activ8.dev/v/callmetechie/keys', 'https://callmetechie.de/api/licenses/keys']],
  ['GC_LICENSE_EOL_URL', ['https://activ8.dev/v/callmetechie/eol/gatecontrol', 'https://callmetechie.de/api/eol/gatecontrol']],
]);

// Second source of the EOL file, independent of any licence server (docs/feature-license-eol.md).
const EOL_RELEASE_ASSET = 'https://github.com/CallMeTechie/gatecontrol/releases/download/eol/eol.json';

const DEFAULT_LISTS = new Map([...PAIRS].map(([key, pair]) => [
  key, (key === 'GC_LICENSE_EOL_URL' ? [pair[0], EOL_RELEASE_ASSET] : [pair[0]]).join(','),
]));
const DEFAULTS = Object.freeze(Object.fromEntries(DEFAULT_LISTS));

function parse(u) {
  try { return new URL(u); } catch { return null; }
}

/** https, no port/query/fragment, the host is one of `hosts`, the path equals `pathname` (trailing slash ignored). */
function sameAddress(entry, hosts, pathname) {
  const u = parse(entry);
  if (!u || u.protocol !== 'https:' || u.port !== '' || u.search || u.hash) return false;
  return hosts.has(u.hostname) && u.pathname.replace(/\/+$/, '') === pathname;
}

/** Former default address of the website for this variable. */
function isFormerAddress(pair, entry) {
  return sameAddress(entry, WEBSITE_HOSTS, parse(pair[1]).pathname);
}

/** The ACTIV.8 address of this variable (trailing slash ignored). */
function isActiv8Address(pair, entry) {
  const a = parse(pair[0]);
  return sameAddress(entry, new Set([a.hostname]), a.pathname);
}

/**
 * The address list of a licence variable, with the rule above applied.
 * @param {string} key  GC_LICENSE_SERVER, GC_LICENSE_SERVER_V2, GC_LICENSE_JWKS_URL or GC_LICENSE_EOL_URL
 * @param {string|undefined} value  the configured value (process.env)
 * @returns {{value:string, replaced:boolean}}  replaced: a former website address was replaced or dropped
 */
function resolve(key, value) {
  const pair = PAIRS.get(key);
  if (!pair) throw new Error(`no licence default for ${key}`);
  if (value === undefined || value === null || String(value).trim() === '') {
    return { value: DEFAULT_LISTS.get(key), replaced: false };
  }
  const raw = String(value);
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.some((e) => isFormerAddress(pair, e))) return { value: raw, replaced: false };
  let hasActiv8 = list.some((e) => isActiv8Address(pair, e));
  const out = [];
  for (const entry of list) {
    if (!isFormerAddress(pair, entry)) { out.push(entry); continue; }
    if (hasActiv8) continue;
    out.push(pair[0]);
    hasActiv8 = true;
  }
  return { value: out.join(','), replaced: true };
}

module.exports = { DEFAULTS, EOL_RELEASE_ASSET, resolve };
