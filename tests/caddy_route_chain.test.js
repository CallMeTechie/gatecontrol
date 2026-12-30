'use strict';

// The two ways a web address is built (services/caddyConfig.js): the plain one, and the one with the question to
// /route-auth/verify in front (a login or an IP filter). Every setting of a route is built both ways here and compared on
// every way that leads to its target: nothing a route has may be missing in the other way, and an IP filter and a password
// count together, the filter first.

process.env.GC_WAF_ENGINE = '1';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown } = require('./helpers/setup');

let db;
let caddy;
let peer;
let gateway;
const D = 'app.example.com';
const HASH = '$2a$14$Zkx19XLiW6VYouLHR5NmfOFU0z2GTNmpkT/5qqR7hx4IjWJPDhjvG';
const FILTER = { ip_filter_enabled: 1, ip_filter_mode: 'whitelist', ip_filter_rules: JSON.stringify([{ type: 'ip', value: '203.0.113.7' }]) };
const BASIC = { basic_auth_enabled: 1, basic_auth_user: 'kim', basic_auth_password_hash: HASH };

before(async () => {
  await setup();
  db = require('../src/db/connection').getDb();
  caddy = require('../src/services/caddyConfig');
  require('../src/services/license')._overrideForTest({ vpn_peers: -1, http_routes: -1, gateway_peers: -1, gateway_http_targets: -1 });
  peer = Number(db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled, peer_type) VALUES ('Laptop', 'k-1', '10.8.0.77/32', 1, 'regular')").run().lastInsertRowid);
  gateway = (await require('../src/services/gateways').createGateway({ name: 'Zuhause' })).peer.id;
  db.prepare("UPDATE gateway_meta SET alive = 1, last_seen_at = ? WHERE peer_id = ?").run(Date.now(), gateway);
});
after(() => { delete process.env.GC_WAF_ENGINE; teardown(); });
beforeEach(() => { for (const t of ['route_auth', 'route_peer_acl', 'routes', 'service_bundles']) db.prepare(`DELETE FROM ${t}`).run(); });

/** The configuration with this one route. host: further names; login: with a login in front; acl: allowed devices */
function build(x = {}, { host, login, acl } = {}) {
  for (const t of ['route_auth', 'route_peer_acl', 'routes', 'service_bundles']) db.prepare(`DELETE FROM ${t}`).run();
  const bundle = host ? Number(db.prepare('INSERT INTO service_bundles (name, domain, aliases, alias_mode) VALUES (?, ?, ?, ?)').run('x', D, JSON.stringify(host.aliases), host.mode).lastInsertRowid) : null;
  const r = { id: 7, domain: D, target_ip: '10.8.0.9', target_port: 80, enabled: 1, route_type: 'http', https_enabled: 1, external_enabled: 1, target_kind: 'peer', bundle_id: bundle, ...x };
  db.prepare(`INSERT INTO routes (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(', ')})`).run(...Object.values(r));
  if (login) db.prepare("INSERT INTO route_auth (route_id, auth_type, email) VALUES (7, 'email_code', 'kim@example.com')").run();
  if (acl) db.prepare('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (7, ?)').run(peer);
  return JSON.parse(JSON.stringify(caddy.buildCaddyConfig()));
}

const isQuestion = (h) => h.handler === 'reverse_proxy' && !!h.rewrite && h.rewrite.uri === '/route-auth/verify';
const isLoginPage = (r) => JSON.stringify(r.match) === JSON.stringify([{ path: ['/route-auth/*'] }]);
const isCookie = (h) => h.handler === 'headers' && JSON.stringify(h).includes('gc\\\\.route\\\\.sid');

/** Every way a request for one of the names takes: { hosts, ranges, chain } with the handlers in their order. */
function ways(config, names = [D]) {
  const out = [];
  const go = (routes, at) => {
    for (const r of routes || []) {
      if (isLoginPage(r)) continue;
      for (const m of r.match && r.match.length ? r.match : [{}]) {
        if (m.host && !m.host.some((h) => names.includes(h))) continue;
        if (!m.host && !at.hosts) continue;
        const here = { hosts: m.host || at.hosts, ranges: [...at.ranges, ...(m.remote_ip ? [m.remote_ip.ranges] : [])], other: [...at.other, ...Object.keys(m).filter((k) => !['host', 'remote_ip'].includes(k))] };
        const sub = r.handle.find((h) => h.handler === 'subroute');
        if (sub) go(sub.routes, here); else out.push({ ...here, chain: r.handle });
      }
    }
  };
  for (const s of Object.values(config.apps.http.servers)) go(s.routes, { ranges: [], other: [] });
  return out;
}
/** Only those that lead to the target, not a page of the web server itself. */
const toTarget = (config, names) => ways(config, names).filter((w) => w.chain.some((h) => h.handler === 'reverse_proxy' && !isQuestion(h)));

// every setting of a route that has a place in the chain or beside it; `needs`: more than its columns
const SETTINGS = {
  nothing: {},
  'rate limit': { rate_limit_enabled: 1, rate_limit_requests: 5, rate_limit_window: '1m' },
  'size limit': { max_body_mb: 5 },
  'WAF, detect': { waf_enabled: 1, waf_mode: 'detect' },
  'WAF, block': { waf_enabled: 1, waf_mode: 'block' },
  'bot blocker': { bot_blocker_enabled: 1, bot_blocker_mode: 'block' },
  headers: { custom_headers: JSON.stringify({ request: [{ name: 'X-Eins', value: 'a' }, { name: '-X-Zwei', value: '' }], response: [{ name: 'X-Drei', value: 'b' }, { name: '-Server', value: '' }] }) },
  compression: { compress_enabled: 1 },
  debug: { debug_enabled: 1 },
  mirroring: { mirror_enabled: 1, get mirror_targets() { return JSON.stringify([{ peer_id: peer, port: 8080 }]); } },
  HSTS: { hsts_enabled: 1, hsts_max_age: 31536000 },
  retry: { retry_enabled: 1, retry_count: 3, retry_match_status: '502,503' },
  'several targets': { get backends() { return JSON.stringify([{ peer_id: peer, port: 80, weight: 1 }, { ip: '10.8.0.9', port: 81, weight: 2 }]); }, sticky_enabled: 1 },
  'HTTPS target': { backend_https: 1 },
  'client certificate': { mtls_enabled: 1, mtls_ca_pem: '-----BEGIN CERTIFICATE-----\nMA==\n-----END CERTIFICATE-----' },
  'behind a gateway': { target_kind: 'gateway', get target_peer_id() { return gateway; }, target_lan_host: '192.0.2.40', target_lan_port: 8080 },
  'only in the VPN': { external_enabled: 0 },
  'only in the VPN, no page for others': { external_enabled: 0, external_block_action: 'empty' },
  'without HTTPS': { https_enabled: 0 },
};
const ALL = ['rate limit', 'size limit', 'WAF, block', 'bot blocker', 'headers', 'compression', 'debug', 'mirroring', 'HSTS', 'retry'];
const cols = (k) => { const o = {}; for (const n of Object.keys(SETTINGS[k])) o[n] = SETTINGS[k][n]; return o; };
const everything = () => Object.assign({}, ...ALL.map(cols));

/** What stands beside the chains and belongs to the route: certificates asked of a client, the pages of others, the listeners. */
const beside = (c) => Object.values(c.apps.http.servers).map((s) => ({ listen: s.listen, tls: s.tls_connection_policies || null, errors: s.errors || null }));

function compare(what, x, opts = {}) {
  const names = [D, ...((opts.host && opts.host.aliases) || []).map((a) => `${a}.${D}`)];
  const plain = build(x, opts);
  const before = toTarget(plain, names);
  assert.ok(before.length, `${what}: there is a way`);
  for (const [front, y, more] of [['an IP filter', FILTER, {}], ['a login', {}, { login: true }], ['both', FILTER, { login: true }]]) {
    // Basic Auth and a login of GateControl exclude each other: then the login is not asked
    const c = build({ ...x, ...y }, { ...opts, ...more });
    const now = toTarget(c, names);
    const at = `${what}, with ${front}`;
    if (more.login && x.basic_auth_enabled && !y.ip_filter_enabled) { assert.deepEqual(now.map((w) => w.chain), before.map((w) => w.chain), at); continue; }
    assert.equal(now.length, before.length, `${at}: as many ways`);
    now.forEach((w, i) => {
      const chain = w.chain;
      const q = chain.findIndex(isQuestion);
      assert.ok(q >= 0, `${at}: asked`);
      assert.equal(chain.filter(isQuestion).length, 1, at);
      // nothing but these stands before the question, and nothing that answers with the target
      assert.ok(chain.slice(0, q).every((h) => ['defender', 'trace'].includes(h.handler)), at);
      const rest = chain.filter((h) => !isQuestion(h) && !isCookie(h));
      const was = before[i].chain;
      const auth = was.filter((h) => h.handler === 'authentication');
      assert.deepEqual(rest.filter((h) => h.handler === 'authentication'), auth, `${at}: the password`);
      assert.deepEqual(rest.filter((h) => h.handler !== 'authentication'), was.filter((h) => h.handler !== 'authentication'), `${at}: every other setting, in the same order`);
      if (auth.length) assert.ok(chain.findIndex((h) => h.handler === 'authentication') === q + 1, `${at}: first the filter, then at once the password`);
      assert.deepEqual([[...w.hosts].sort(), [...new Set(w.ranges.map(String))], w.other], [[...before[i].hosts].sort(), [...new Set(before[i].ranges.map(String))], before[i].other], `${at}: the same names, for the same addresses`);
    });
    assert.deepEqual(beside(c), beside(plain), `${at}: beside the chain`);
  }
}

describe('nothing is lost when the question comes in front', () => {
  for (const k of Object.keys(SETTINGS)) {
    it(`${k}, without and with a password`, () => { compare(k, cols(k)); compare(`${k} + Basic Auth`, { ...cols(k), ...BASIC }); });
  }
  it('every setting really changes what is built, else there would be nothing to compare', () => {
    const w = (x) => JSON.stringify([ways(build(x)), beside(build(x))]);
    const none = w({});
    for (const k of Object.keys(SETTINGS)) if (k !== 'nothing') assert.notEqual(w(cols(k)), none, k);
  });
  it('everything at once', () => { compare('everything', everything()); compare('everything + Basic Auth', { ...everything(), ...BASIC }); });
  it('a list of allowed devices, from outside and in the VPN', () => {
    for (const external_enabled of [1, 0]) for (const b of [{}, BASIC]) compare(`list, external ${external_enabled}`, { acl_enabled: 1, external_enabled, ...b }, { acl: true });
  });
  it('a list with nobody in it any more', () => {
    for (const external_enabled of [1, 0]) compare('nobody', { acl_enabled: 1, user_ids: '[999999]', acl_people: 1, external_enabled, ...BASIC });
  });
  it('further names, served and passed on', () => {
    for (const mode of ['serve', 'redirect']) for (const external_enabled of [1, 0]) for (const b of [{}, BASIC]) compare(`names, ${mode}`, { external_enabled, ...b }, { host: { aliases: ['zwei', 'drei'], mode } });
  });
  it('every column of a route that switches something on is in this test', () => {
    const known = new Set([...Object.values(SETTINGS), FILTER, BASIC].flatMap((o) => Object.keys(o)));
    const others = { acl_enabled: 'own test', monitoring_enabled: 'no part of the web server', on_demand: 'no part of the web server', circuit_breaker_enabled: 'a page instead of the target', wol_enabled: 'the gateway' };
    const list = db.prepare("SELECT name FROM pragma_table_info('routes')").all().map((c) => c.name).filter((n) => /_enabled$|^on_demand$/.test(n));
    assert.deepEqual(list.filter((n) => !known.has(n) && !others[n]), []);
  });
});

describe('an IP filter and a password', () => {
  it('both stand in the way, on every way to the target', () => {
    for (const x of [{}, { external_enabled: 0 }, { https_enabled: 0 }, cols('behind a gateway')]) {
      const w = toTarget(build({ ...x, ...FILTER, ...BASIC }));
      assert.equal(w.length, 1);
      const order = w[0].chain.map((h) => (isQuestion(h) ? 'question' : h.handler));
      assert.deepEqual(order.filter((h) => ['question', 'authentication'].includes(h)), ['question', 'authentication']);
      assert.deepEqual(w[0].chain.find((h) => h.handler === 'authentication').providers.http_basic.accounts, [{ username: 'kim', password: HASH }]);
    }
  });
});
