'use strict';

// Who is looking around, and who only asks for something that is not there? (services/ipBlock.js, source `scan`)
//
// A scanner tries MANY DIFFERENT paths nobody offers. Ordinary use answers 404 too: an app at home asks a service that is open in the VPN
// only, a media server has no picture for an old film, a mail program looks for its settings. So:
//
//   * a probe path (/.env, /wp-login.php …) counts at once, each one once within the window;
//   * everything else counts by DIFFERENT paths, ten of them one point — asking the same a thousand times is one;
//   * GateControl itself (own404): only without a valid sign-in, and under /api only a path that does not exist at all;
//   * names that are closed from outside or not there at all (Caddy's own 404): different paths, without pictures, styles and the like,
//     and with ids made equal (/Items/<id>/… is one path);
//   * a service of the person: probe paths only — its own 404s are its business. Behind a login of GateControl not even those: whoever
//     gets a 404 there is signed in.
//
// What was asked is kept in memory for as long as the window lasts, and the five most frequent go into the ban (top): host and path
// without the query, ids and anything that could be a secret replaced by „…“.

const { getDb } = require('../db/connection');

const PER_POINT = 10;
const MAX_IPS = 20000;
const MAX_PATHS = 400; // of one address; what comes on top still counts
const TOP = 5;
const HOSTS_MS = 30e3;

// Paths only a scanner asks for.
const PROBE_RE = /^\/(?:\.env|\.git\/|\.aws\/|\.ssh\/|\.DS_Store|wp-admin|wp-login\.php|wp-content|wp-includes|xmlrpc\.php|phpmyadmin|pma\/|myadmin|admin\.php|cgi-bin\/|boaform|HNAP1|vendor\/phpunit|actuator\/|server-status|backup\.(?:zip|sql|tar)|\.well-known\/security\.txt\.php|owa\/|ecp\/|solr\/|console\/login|manager\/html|setup\.cgi|shell(?:\.|$)|eval-stdin\.php)/i;
// What browsers, phones and mail programs ask every name for by themselves.
const USUAL_RE = /^\/(?:favicon[^/]*|apple-touch-icon[^/]*|robots\.txt|ads\.txt|sitemap[^/]*\.xml|browserconfig\.xml|(?:manifest|site)\.(?:json|webmanifest)|(?:sw|service-worker)\.js|\.well-known\/(?!security\.txt\.php).*|autodiscover\/.*|mail\/config-v1\.1\.xml)$/i;
const ASSET_RE = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|css|js|mjs|map|woff2?|ttf|otf|mp[34]|m4[av]|webm|mkv|ts|m3u8|vtt|srt)$|\/(?:images?|thumb(?:nail)?s?|covers?|posters?|avatars?|icons?|previews?)(?:\/|$)/i;

const seen = new Map(); // ip → { paths: Map(key → { where, n, at }), fresh: [at] }
let hosts = { at: 0, map: new Map() };

const cleanHost = (h) => String(h || '').split(':')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 100);
const pathOf = (uri) => String(uri || '/').split(/[?#]/)[0].slice(0, 1000) || '/';

/** A path as it may be shown and kept: ids and everything that may be a secret become „…“. */
function shown(p) {
  return pathOf(p).split('/').map((s) => {
    if (!s) return s;
    if (/^\d{3,}$/.test(s) || s.length >= 20 || /^[0-9a-f-]{16,}$/i.test(s) || (s.length >= 10 && /\d/.test(s) && /[a-z]/i.test(s) && !s.includes('.')) || /@|%40/i.test(s)) return '…';
    // eslint-disable-next-line no-control-regex
    return s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '');
  }).join('/').slice(0, 90);
}

/** What GateControl serves for the person: host → 'open' | 'login'. Everything else a 404 can come from is closed or unknown. */
function services(now) {
  if (now - hosts.at < HOSTS_MS && now >= hosts.at) return hosts.map;
  const map = new Map();
  try {
    const rows = getDb().prepare(`SELECT r.domain, r.external_enabled AS ext, r.basic_auth_enabled AS basic, EXISTS (SELECT 1 FROM route_auth a WHERE a.route_id = r.id) AS login, sb.aliases
      FROM routes r LEFT JOIN service_bundles sb ON sb.id = r.bundle_id WHERE r.enabled = 1 AND r.route_type = 'http' AND r.domain IS NOT NULL`).all();
    for (const r of rows) {
      if (!r.ext) continue;
      const kind = r.basic || r.login ? 'login' : 'open';
      const domain = cleanHost(r.domain);
      map.set(domain, kind);
      let aliases = [];
      try { aliases = JSON.parse(r.aliases || '[]'); } catch { aliases = []; }
      const zone = domain.split('.').slice(1).join('.');
      for (const a of Array.isArray(aliases) ? aliases : []) if (typeof a === 'string' && a) map.set(cleanHost(a.includes('.') ? a : `${a}.${zone}`), kind);
    }
  } catch (err) { require('../utils/logger').warn({ err: err.message }, 'ip block: services not read'); }
  hosts = { at: now, map };
  return map;
}

function record(ip, now, windowMs) {
  let r = seen.get(ip);
  if (r) {
    for (const [k, v] of r.paths) if (now - v.at >= windowMs) r.paths.delete(k);
    r.fresh = r.fresh.filter((t) => now - t < windowMs);
  } else {
    if (seen.size >= MAX_IPS) seen.delete(seen.keys().next().value);
    r = { paths: new Map(), fresh: [] };
    seen.set(ip, r);
  }
  return r;
}

/** Something that counts a tenth. → true when it makes a point. */
function tenth(r, now) {
  r.fresh.push(now);
  if (r.fresh.length < PER_POINT) return false;
  r.fresh = [];
  return true;
}

/** One 404. key: what makes it different. → { points, where }: points 1 when one is to be counted now. */
function note(ip, key, where, { probe = false, now, windowMs }) {
  const r = record(ip, now, windowMs);
  const known = r.paths.get(key);
  if (known) { known.n += 1; return { points: 0, where }; }
  if (r.paths.size < MAX_PATHS) r.paths.set(key, { where, n: 1, at: now });
  return { points: probe || tenth(r, now) ? 1 : 0, where };
}

/** A 404 of Caddy's access log that GateControl itself did not give. */
function foreign404(ip, host, uri, o) {
  const h = cleanHost(host);
  const p = pathOf(uri);
  const kind = services(o.now).get(h);
  if (kind === 'login' || USUAL_RE.test(p)) return null;
  const where = h + shown(p);
  if (PROBE_RE.test(p)) return note(ip, `${h} ${p.toLowerCase()}`, where, { ...o, probe: true });
  if (kind === 'open' || ASSET_RE.test(p)) return null;
  return note(ip, where, where, o);
}

/** A 404 GateControl itself gave to somebody it does not know. */
function own404(ip, host, uri, o) {
  const h = cleanHost(host);
  const p = pathOf(uri);
  if (USUAL_RE.test(p)) return null;
  const where = h + shown(p);
  if (PROBE_RE.test(p)) return note(ip, `${h} ${p.toLowerCase()}`, where, { ...o, probe: true });
  if (ASSET_RE.test(p)) return null; // a page that stayed open over an update
  return note(ip, `${h} ${p}`, where, o); // the path as it is: guessing links is trying many
}

/** What is no path: a body that is no JSON. Every ten count. */
function odd(ip, { now, windowMs }) { return tenth(record(ip, now, windowMs), now); }

/** The most frequent of an address → [{ where, n }] */
function top(ip) {
  const r = seen.get(ip);
  if (!r) return [];
  const by = new Map();
  for (const v of r.paths.values()) by.set(v.where, (by.get(v.where) || 0) + v.n);
  return [...by].map(([where, n]) => ({ where, n })).sort((a, b) => b.n - a.n).slice(0, TOP);
}

/** What is older than the window goes (with the sweep of ipBlock.js). */
function sweep(now, windowMs) {
  for (const ip of [...seen.keys()]) {
    const r = record(ip, now, windowMs);
    if (!r.paths.size && !r.fresh.length) seen.delete(ip);
  }
}

function forget(ip) { seen.delete(ip); }
function reset() { seen.clear(); hosts = { at: 0, map: new Map() }; }

module.exports = { PER_POINT, foreign404, own404, odd, top, sweep, forget, reset, shown };
