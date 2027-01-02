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
// What was asked is kept in memory for as long as the window lasts: a short hash to tell paths apart, and the text to show. Both are
// small and there is a limit for all addresses together — whoever asks here has not signed in, and with IPv6 has any number of
// addresses. The five most frequent go into the ban (top): host and path without the query, ids and anything that could be a secret
// replaced by „…“.

const crypto = require('node:crypto');
const { getDb } = require('../db/connection');

const PER_POINT = 10;
const MAX_IPS = 20000;
const MAX_PATHS = 400; // of one address; what comes on top still counts
const MAX_ALL = 50000; // of all together; then the address seen first goes
const TOP = 5;
const HOSTS_MS = 30e3;

// Paths only a scanner asks for.
const PROBE_RE = /^\/(?:\.env|\.(?:git|aws|ssh)\/|\.DS_Store|wp-admin|wp-login\.php|wp-content|wp-includes|xmlrpc\.php|phpmyadmin|pma\/|myadmin|admin\.php|cgi-bin\/|boaform|HNAP1|vendor\/phpunit|actuator\/|server-status|backup\.(?:zip|sql|tar)|\.well-known\/security\.txt\.php|owa\/|ecp\/|solr\/|console\/login|manager\/html|setup\.cgi|shell(?:\.|$)|eval-stdin\.php)/i;
// Some of them in any folder — only where nothing of the person answers: who uploads a folder with .git or .env to an own service (WebDAV)
// has each file asked for before, and gets a 404 for each.
const DEEP_RE = /\/(?:\.env(?:[./]|$)|\.(?:git|aws|ssh)\/|wp-login\.php|xmlrpc\.php|eval-stdin\.php|vendor\/phpunit)/i;
// What browsers, phones and mail programs ask every name for by themselves.
const USUAL_RE = /^\/(?:favicon[^/]*\.(?:ico|png|svg)|apple-touch-icon[^/]*\.png|robots\.txt|ads\.txt|sitemap[^/]*\.xml|browserconfig\.xml|(?:manifest|site)\.(?:json|webmanifest)|(?:sw|service-worker)\.js|\.well-known\/(?:caldav|carddav|autoconfig\/mail\/config-v1\.1\.xml|change-password|openid-configuration|oauth-authorization-server|oauth-protected-resource|assetlinks\.json|apple-app-site-association|security\.txt|webfinger|nodeinfo|host-meta(?:\.json)?|matrix\/(?:client|server|support)|mta-sts\.txt|dnt-policy\.txt|gpc\.json|traffic-advice|passkey-endpoints|acme-challenge\/[^/.]*)|autodiscover\/autodiscover\.(?:xml|json|svc)(?:\/v1\.0\/[^/]*)?|mail\/config-v1\.1\.xml)$/i;
// Pictures, styles, media: by their ending, or in such a folder without any ending.
const ASSET_RE = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|css|js|mjs|map|woff2?|ttf|otf|mp[34]|m4[av]|webm|mkv|ts|m3u8|vtt|srt)$|\/(?:images?|thumb(?:nail)?s?|covers?|posters?|avatars?|icons?|previews?)(?:\/[^.]*)?$/i;

const seen = new Map(); // ip → { paths: Map(key → { where, n, at }), fresh: [at] }
let all = 0; // entries of all addresses
let hosts = { at: 0, map: new Map() };

const cleanHost = (h) => String(h || '').split(':')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 100);
const pathOf = (uri) => String(uri || '/').split(/[?#]/)[0].slice(0, 1000) || '/';

/** A path with its ids made equal: what tells paths apart. */
function alike(p) {
  return p.split('/').map((s) => (/^\d{3,}$/.test(s) || s.length >= 20 || /^[0-9a-f-]{16,}$/i.test(s) || (s.length >= 10 && /\d/.test(s) && /[a-z]/i.test(s) && !s.includes('.')) ? '…' : s)).join('/');
}

// A part of a path that may be shown is a word: letters with - _ . between them, a short number or a version at most.
const WORD_RE = /^(?:v\d{1,2}(?:\.\d{1,2})?|\d{1,2}|(?:[a-z]{1,15}|[A-Z]{1,4}|[A-Z][a-z]{1,14}(?:[A-Z][a-z]{1,14}){0,3}|[a-z]{1,14}(?:[A-Z][a-z]{1,14}){1,3})\d{0,2}(?:[-_.](?:[a-z]{1,15}|[A-Z][a-z]{1,14}|\d{1,2})){0,4})$/;
const SECRET_AFTER_RE = /^(?:s|i|t|invite|join|share|shares|link|links|token|tokens|key|keys|code|codes|reset|verify|confirm|password|secret|auth)$/i;

/** A path as it may be shown and kept: whatever is no plain word, or follows one like „share“, becomes „…“. */
function shown(p) {
  const parts = pathOf(p).split('/');
  return parts.map((s, i) => {
    if (!s) return s;
    const plain = s.replace(/^\./, '');
    return WORD_RE.test(plain) && !(i > 0 && SECRET_AFTER_RE.test(parts[i - 1])) ? s : '…';
  }).join('/').slice(0, 90);
}

/** As its own short string (a piece of a long one would keep the long one in memory). */
const own = (s) => Buffer.from(s).toString();
const hash = (s) => crypto.createHash('sha1').update(s).digest('base64').slice(0, 12);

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
    for (const [k, v] of r.paths) if (now - v.at >= windowMs) { r.paths.delete(k); all -= 1; }
    r.fresh = r.fresh.filter((t) => now - t < windowMs);
  } else {
    if (seen.size >= MAX_IPS) forget(seen.keys().next().value);
    r = { paths: new Map(), fresh: [] };
    seen.set(own(ip), r);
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

/** One 404. path: what makes it different. → { points, where }: points 1 when one is to be counted now. */
function note(ip, path, text, { probe = false, now, windowMs }) {
  const r = record(ip, now, windowMs);
  const key = hash(path);
  const where = own(text);
  const known = r.paths.get(key);
  if (known) { known.n += 1; return { points: 0, where }; }
  if (r.paths.size < MAX_PATHS) {
    for (const first of seen.keys()) {
      if (all < MAX_ALL) break;
      if (first !== ip) forget(first);
    }
    r.paths.set(key, { where, n: 1, at: now });
    all += 1;
  }
  return { points: probe || tenth(r, now) ? 1 : 0, where };
}

/** A 404 of Caddy's access log that GateControl itself did not give. */
function foreign404(ip, host, uri, o) {
  const h = cleanHost(host);
  const p = pathOf(uri);
  const kind = services(o.now).get(h);
  if (kind === 'login' || USUAL_RE.test(p)) return null;
  const where = h + shown(p);
  const probe = PROBE_RE.exec(p);
  // at an own service each kind of them once: everything below /.git/ may be a folder on its way to a share
  if (probe || (!kind && DEEP_RE.test(p))) return note(ip, `${h} ${(kind ? probe[0] : p).toLowerCase()}`, where, { ...o, probe: true });
  if (kind || ASSET_RE.test(p)) return null;
  return note(ip, `${h} ${alike(p)}`, where, o);
}

/** A 404 GateControl itself gave to somebody it does not know. */
function own404(ip, host, uri, o) {
  const h = cleanHost(host);
  const p = pathOf(uri);
  if (USUAL_RE.test(p)) return null;
  const where = h + shown(p);
  if (PROBE_RE.test(p) || DEEP_RE.test(p)) return note(ip, `${h} ${p.toLowerCase()}`, where, { ...o, probe: true });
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
    if (!r.paths.size && !r.fresh.length) forget(ip);
  }
}

function forget(ip) {
  const r = seen.get(ip);
  if (!r) return;
  all -= r.paths.size;
  seen.delete(ip);
}
function size() { return { ips: seen.size, paths: all }; }
function reset() { seen.clear(); all = 0; hosts = { at: 0, map: new Map() }; }

module.exports = { PER_POINT, foreign404, own404, odd, top, sweep, forget, reset, shown, size, MAX_ALL };
