'use strict';

// Does the login in front of a web address really hold? (docs/feature-ki-assistent-einrichten.md „Paket 4“)
// Asked while the address still is closed, and once more when it is open. Three looks, all must say yes:
//
//   stored   the database: exactly this login, and no second way with the same name
//   served   the configuration the web server runs: on every way to the route the question to /route-auth/verify comes first
//   called   real requests to the own web server without a session: they end at the login
//
// Whatever nobody could say counts as no. What an answer contains is never kept.

const https = require('node:https');
const { isDeepStrictEqual } = require('node:util');
const config = require('../../../../../config/default');
const { getDb } = require('../../../../db/connection');
const { PlanError } = require('../errors');

const CALL_MS = 8000;
// a reload of the web server, whoever asked for it, cuts the connections it has: no answer says nothing yet
const AGAIN_MS = 300;
const AGAIN_FOR_MS = 3000;
const LOOPBACK = '127.0.0.1'; // no address of the VPN: the web server takes it as one from outside
const LOGINS = Object.freeze(['email_code', 'email_password', 'totp']);
// these stand in front of the question and answer nobody with the page
const BEFORE = Object.freeze(['trace', 'defender']);

const lower = (v) => String(v || '').trim().toLowerCase();

/** One request, no redirect followed, the answer thrown away. → { status, location, length } | null */
function request({ via, name, path, method }) {
  return new Promise((resolve) => {
    const done = (v) => { clearTimeout(t); resolve(v); rq.destroy(); };
    const rq = https.request({ host: via, port: 443, servername: name, method, path, agent: false, headers: { Host: name, 'User-Agent': 'GateControl', ...(method === 'POST' ? { 'Content-Length': 0 } : {}) } }, (res) => {
      res.once('data', () => done({ status: res.statusCode, location: res.headers.location || '', empty: false }));
      res.once('end', () => done({ status: res.statusCode, location: res.headers.location || '', empty: true }));
      res.on('error', () => done(null));
    });
    const t = setTimeout(() => done(null), CALL_MS);
    rq.on('error', () => { clearTimeout(t); resolve(null); });
    rq.end();
  });
}
const svc = { request, againMs: AGAIN_MS, againForMs: AGAIN_FOR_MS };

/** The route with its login and the names it is served under, as stored. */
function row(id) {
  const r = getDb().prepare('SELECT r.*, b.aliases AS host_aliases, b.alias_mode AS host_alias_mode FROM routes r LEFT JOIN service_bundles b ON b.id = r.bundle_id WHERE r.id = ?').get(id);
  if (!r) return null;
  const zones = require('../../../domainZones');
  const names = [lower(r.domain), ...(r.host_alias_mode === 'serve' ? zones.aliasFqdns(r.domain, zones.parseAliases(r.host_aliases)).map(lower) : [])];
  return { r, names, login: getDb().prepare('SELECT * FROM route_auth WHERE route_id = ?').get(id) || null };
}

/** The login a person would meet, null when there is none that asks everybody. */
const loginOf = (x) => (x && x.login && LOGINS.includes(x.login.auth_type) && !x.r.basic_auth_enabled ? x.login : null);

/** → is it stored as wanted? email: the one the step set, null: the one that was there stays */
function stored(x, email) {
  const l = loginOf(x);
  if (!l || x.r.enabled !== 1 || x.r.route_type === 'l4') return false;
  if (email && (l.auth_type !== 'email_code' || lower(l.email) !== lower(email) || l.app_login)) return false;
  // /route-auth/verify looks the login up by the name: two of them, and it could be the wrong one
  return getDb().prepare("SELECT COUNT(*) AS n FROM routes WHERE enabled = 1 AND route_type <> 'l4' AND LOWER(domain) = ?").get(lower(x.r.domain)).n === 1;
}

const matchesHost = (m, name) => !m || !Array.isArray(m.host) || m.host.some((h) => { const v = lower(h); return v === name || v === '*' || (v.startsWith('*.') && name.endsWith(v.slice(1)) && !name.slice(0, -v.length + 1).includes('.')); });
const only = (m, key) => !!m && Object.keys(m).length === 1 && Object.hasOwn(m, key);

/** What the web server does with a request for `name`: 'held' | 'open' | 'missing' (it does not get to the route at all). */
function served(live, x, name) {
  const { buildForwardAuthSubrequest, buildRouteAuthProxy } = require('../../../caddyAuthSubroute');
  const ask = JSON.parse(JSON.stringify(buildForwardAuthSubrequest(x.r.domain)));
  const page = JSON.parse(JSON.stringify(buildRouteAuthProxy()));
  const id = `gc_route_${x.r.id}`;
  let found = false;
  let open = false;
  /** One chain: held says whether the question was asked already. → was the request answered for sure? */
  const chain = (handle, held, ours) => {
    for (const h of Array.isArray(handle) ? handle : []) {
      if (!h || typeof h !== 'object') { open = true; return true; }
      if (h.handler === 'static_response') return true; // the web server's own answer, nothing behind it
      if (isDeepStrictEqual(h, ask)) { held = true; if (ours) found = true; continue; }
      if (h.handler === 'subroute') { for (const r of Array.isArray(h.routes) ? h.routes : []) if (visit(r, held, false)) return true; continue; }
      if (held || BEFORE.includes(h.handler)) continue;
      open = true;
      return true;
    }
    return false;
  };
  /** One route. → does no later one see the request? */
  const visit = (r, held, top) => {
    if (!r || typeof r !== 'object') return false;
    const match = Array.isArray(r.match) && r.match.length ? r.match : [null];
    if (!match.some((m) => matchesHost(m, name))) return false;
    // the login page itself, and only that
    if (!top && isDeepStrictEqual({ match: r.match, handle: r.handle }, page)) return false;
    chain(r.handle, held, r['@id'] === id);
    // everybody who asks for this name ends here
    return r.terminal === true && match.some((m) => !m || only(m, 'host'));
  };
  for (const s of Object.values((((live || {}).apps || {}).http || {}).servers || {})) for (const r of Array.isArray(s && s.routes) ? s.routes : []) if (visit(r, false, true)) break;
  // an entry below HTTP that takes connections by the same name goes around all of this
  for (const s of Object.values((((live || {}).apps || {}).layer4 || {}).servers || {})) {
    if (!(Array.isArray(s && s.listen) ? s.listen : []).some((l) => /(^|:)(443|80)$/.test(String(l).replace(/^(tcp|udp)\//, '').replace(/\/(tcp|udp)$/, '')))) continue;
    for (const r of Array.isArray(s.routes) ? s.routes : []) {
      const sni = (Array.isArray(r.match) ? r.match : [{}]).map((m) => (m && m.tls ? m.tls.sni : null));
      if (sni.some((l) => !Array.isArray(l) || matchesHost({ host: l }, name))) open = true;
    }
  }
  return open ? 'open' : (found ? 'held' : 'missing');
}

/** One request; without an answer it is asked again for a moment. */
async function answered(q) {
  const until = Date.now() + svc.againForMs;
  for (;;) {
    const a = await svc.request(q);
    if (a || Date.now() >= until) return a;
    await new Promise((r) => { setTimeout(r, svc.againMs); });
  }
}

/** → do real requests without a session end at the login (from outside: at the closed door as long as it is closed)? */
async function called(x, isOpen) {
  const at = (a) => !!a && a.status === 302 && a.location.startsWith(`/route-auth/login?route=${x.r.domain}&redirect=`);
  const shut = (a) => !!a && !at(a) && (a.status >= 300 || a.empty);
  for (const name of x.names) {
    for (const [method, path] of [['GET', '/'], ['GET', '/gc-login-check/a.js?x=1'], ['POST', '/']]) {
      const [inside, outside] = await Promise.all([config.wireguard.gatewayIp, LOOPBACK].map((via) => answered({ via, name, path, method })));
      if (!at(inside) || !(isOpen ? at(outside) : shut(outside))) return false;
    }
  }
  return true;
}

/** What the web server runs right now, null when nobody could say. */
async function loaded() { try { const live = await require('../../../caddyConfig').caddyApi('/config/'); return live && live.apps ? live : null; } catch { return null; } }

/** Throws unless the login holds. open: is the address open already? email: the login the step set, null for the one that was there */
async function check(routeId, { open, email = null }) {
  const no = () => new PlanError(open ? 'publish_open' : 'publish_unchecked');
  const x = row(routeId);
  if (!stored(x, email) || (x.r.external_enabled === 1) !== open) throw no();
  const live = await loaded();
  if (!live || !x.names.every((n) => served(live, x, n) === 'held')) throw no();
  if (!(await called(x, open))) throw no();
  // that took a moment
  if (!stored(row(routeId), email)) throw no();
}

module.exports = { check, row, loginOf, stored, served, LOGINS, svc };
