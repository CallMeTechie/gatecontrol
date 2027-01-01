'use strict';

// Web addresses and hosts of the person for Claude Code (docs/feature-mcp.md „Webadressen und Hosts (F2)“): everything
// asks, what opens something to the internet warns and stands alone, and what cannot be is said before anybody confirms it.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const HOME = '10.8.0.40';
const DAY = '2026-07-28';
const META = { 'io.modelcontextprotocol/protocolVersion': DAY, 'io.modelcontextprotocol/clientCapabilities': {} };
let lan = [];
let w, kim, pc, nas, tv, access, key, gw, gw2, zone, publish, web, n = 0;

const gc = async (name, args = {}) => {
  const r = await supertest(w.app).post('/mcp').set({ 'X-Forwarded-For': HOME, Authorization: `Bearer ${key}`, 'MCP-Protocol-Version': DAY, 'Mcp-Method': 'tools/call', 'Mcp-Name': name })
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return JSON.parse(r.body.result.content[0].text);
};
const steps = (list) => gc('gc_change', { steps: list.map(([f, params]) => ({ function: f, params })), request_key: `key-${String(++n).padStart(8, '0')}` });
const change = (f, params) => steps([[f, params]]);
const undo = (r) => gc('gc_undo', { request: r.request });
const seen = async (id) => {
  const r = (await kim.get(`/api/v1/mcp/requests/${id}`).expect(200)).body.request;
  for (const { texts: t } of r.steps) {
    const keys = [t.title.key, t.did.key, t.sum.key, ...t.lines.flatMap((l) => [l.key, ...(l.params.word ? [l.params.word] : [])]), ...t.warnings.map((x) => x.key)];
    for (const l of ['de', 'en']) for (const k of keys) assert.ok(require(`../src/i18n/${l}.json`)[k], `${l} ${k}`);
  }
  return r;
};
const yes = async (r) => { assert.equal(r.state, 'waiting', JSON.stringify(r)); await w.approve(kim, await seen(r.request)); await w.requests._idle(); return gc('gc_wait', { request: r.request }); };
const done = async (r) => { const x = await yes(r); assert.equal(x.state, 'done', JSON.stringify(x)); return x; };
/** [[line, value]], warnings, effect */
const page = async (r) => {
  assert.equal(r.state, 'waiting', JSON.stringify(r));
  const s = (await seen(r.request)).steps[0];
  const of = (p) => (p.word ? p.word.slice(9) + (p.n === undefined ? '' : ` ${p.n}`) + (p.to === undefined ? '' : ` ${p.to}`) : [p.value, p.rest].filter(Boolean).join(' '));
  return { lines: s.texts.lines.map((l) => [l.key.slice(9), of(l.params)]), warnings: s.texts.warnings.map((x) => x.key.slice(9)), effect: s.effect };
};
const says = async (f, p) => { const r = await change(f, p); return [r.error, r.field, r.reason].filter(Boolean); };
const row = (id) => w.db.prepare('SELECT * FROM routes WHERE id = ?').get(id);
const at = (d) => w.db.prepare('SELECT * FROM routes WHERE domain = ?').get(d);
const host = (d) => w.db.prepare('SELECT * FROM service_bundles WHERE domain = ?').get(d);
function route(domain, extra = {}) {
  const f = { domain, target_ip: '10.8.0.60', target_port: 5000, peer_id: nas, enabled: 1, external_enabled: 0, route_type: 'http', https_enabled: 1, ...extra };
  return Number(w.db.prepare(`INSERT INTO routes (${Object.keys(f).join(', ')}) VALUES (${Object.keys(f).map(() => '?').join(', ')})`).run(...Object.values(f)).lastInsertRowid);
}
const behind = (extra = {}) => ({ peer_id: null, target_ip: '127.0.0.1', target_kind: 'gateway', target_peer_id: gw, target_lan_host: '192.168.1.20', target_lan_port: 80, target_port: 80, ...extra });
/** The module is a list with functions on it: node's mock does not take one. */
function swap(t, name, fn) { const real = publish[name]; publish[name] = fn; t.after(() => { publish[name] = real; }); }

before(async () => {
  w = await world();
  // where the names of GateControl lead: nobody asks the network for it here
  const domains = require('../src/services/domains');
  domains.resolveHost = async () => ({ v4: lan, v6: [] });
  domains.getServerPublicIps = async () => ({ v4: '203.0.113.1', v6: null });
  require('../src/services/mcp/functions')._setForTest([]);
  require('../src/services/license')._overrideForTest({ api_tokens: true, http_routes: -1, l4_routes: -1, vpn_peers: -1, gateway_peers: 10, gateway_http_targets: -1, gateway_tcp_routing: true, uptime_monitoring: true, circuit_breaker: true, custom_branding: true });
  const gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async () => {};
  [publish, web] = [require('../src/services/assistant/plans/actions/publish'), require('../src/services/mcp/web')];
  kim = await w.person('kim');
  w.db.prepare("UPDATE users SET email = 'kim@example.com' WHERE id = ?").run(kim.id);
  pc = w.peer('werkstatt', HOME);
  [nas, tv] = [w.peer('nas', '10.8.0.60'), w.peer('fernseher', '10.8.0.61')];
  access = await w.access(kim, pc);
  key = require('../src/services/mcp/keys').issue(pc, 'demo', HOME).token;
  gw = (await gateways.createGateway({ name: 'pi-keller' })).peer.id;
  gw2 = (await gateways.createGateway({ name: 'pi-dach' })).peer.id;
  for (const g of [gw, gw2]) w.db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { lan_subnets: ['192.168.1.0/24'], lan_ip: g === gw ? '192.168.1.2' : '192.168.1.3' } }), g);
});
after(() => { require('../src/services/mcp').halt(); w.teardown(); });
beforeEach(() => {
  // more decisions than a person makes in this time
  for (const { sid } of w.db.prepare('SELECT sid FROM sessions').all()) require('../src/middleware/rateLimit').mcpDecisionLimiter.resetKey(`mcp-decision:${kim.id}:${sid}`);
  require('../src/middleware/rateLimit').mcpLimiter.resetKey(`mcp:${HOME}`);
  for (const t of ['mcp_requests', 'mcp_web', 'mcp_actions', 'routes', 'service_bundles', 'domains']) w.db.prepare(`DELETE FROM ${t}`).run();
  zone = Number(w.db.prepare("INSERT INTO domains (domain, status, gateway_kind, gateway_peer_id, default_external_enabled) VALUES ('example.com', 'verified', 'gateway', ?, 0)").run(gw).lastInsertRowid);
  w.store.setAccess(access.id, { enabled: true, areas: require('../src/services/mcp/stage').defaults() });
});

describe('a new web address', () => {
  it('for a device of the VPN: asked, only in the VPN, taken back by deleting it', async () => {
    const r = await change('routes.add', { address: 'Fotos.example.com', device: nas, port: 5000, visible: 'vpn', note: 'Bilder' });
    assert.deepEqual(await page(r), { lines: [['address', 'fotos.example.com'], ['leads_to', 'nas 10.8.0.60:5000'], ['who', 'who_vpn'], ['new_note', 'Bilder'], ['ends', 'never']], warnings: ['name_listed'], effect: 'change' });
    assert.equal(at('fotos.example.com'), undefined);
    const x = await done(r);
    assert.deepEqual([x.steps[0].result.url, x.steps[0].result.visible, x.can_be_taken_back], ['https://fotos.example.com', 'vpn', true]);
    const f = at('fotos.example.com');
    assert.deepEqual([f.peer_id, f.target_port, f.external_enabled, f.description, f.claude_ref], [nas, 5000, 0, 'Bilder', null], 'it is hers, without an end');
    const back = await undo(r);
    assert.ok((await page(back)).warnings.includes('all_goes'));
    await done(back);
    assert.equal(at('fotos.example.com'), undefined);
  });

  it('into a home network, through a gateway or a group', async () => {
    await done(await change('routes.add', { address: 'cam.example.com', gateway: gw, host: '192.168.1.30', port: 443, https: true, visible: 'vpn' }));
    const f = at('cam.example.com');
    assert.deepEqual([f.target_kind, f.target_peer_id, f.target_lan_host, f.target_lan_port, f.backend_https, f.peer_id], ['gateway', gw, '192.168.1.30', 443, 1, null]);
    const pool = Number(w.db.prepare("INSERT INTO gateway_pools (name, mode, enabled, failback_cooldown_s, created_at) VALUES ('Verbund', 'failover', 1, 300, 1)").run().lastInsertRowid);
    try {
      assert.deepEqual(await says('routes.add', { address: 'x.example.com', group: pool, host: '192.168.1.30', port: 80, visible: 'vpn' }), ['params', 'group', 'empty']);
      for (const g of [gw, gw2]) w.db.prepare('INSERT INTO gateway_pool_members (pool_id, peer_id, priority) VALUES (?, ?, 1)').run(pool, g);
      const r = await change('routes.add', { address: 'x.example.com', group: pool, host: '192.168.1.30', port: 80, visible: 'vpn' });
      assert.deepEqual((await page(r)).lines.slice(1, 5), [['leads_to', '192.168.1.30:80'], ['via_group', 'Verbund'], ['via_gateway', 'pi-keller'], ['via_gateway', 'pi-dach']]);
      await done(r);
      assert.equal(at('x.example.com').target_pool_id, pool);
    } finally { w.db.prepare('DELETE FROM routes').run(); w.db.prepare('DELETE FROM gateway_pool_members').run(); w.db.prepare('DELETE FROM gateway_pools').run(); }
  });

  it('to the internet: warns, stands alone, is closed until its name leads here, and gone when that is not so', async (t) => {
    const open = { address: 'offen.example.com', device: nas, port: 5000, visible: 'internet' };
    const r = await change('routes.add', open);
    const p = await page(r);
    assert.deepEqual([p.effect, p.warnings, p.lines.filter(([k]) => ['who', 'login'].includes(k))], ['outward', ['open_to_all', 'name_listed'], [['who', 'who_internet'], ['login', 'login_none']]]);
    // not even beside another opening
    for (const other of [['routes.add', { ...open, address: 'zwei.example.com' }], ['routes.add', { ...open, address: 'drei.example.com', visible: 'vpn' }]]) assert.equal((await steps([['routes.add', { ...open, address: 'eins.example.com' }], other])).error, 'apart');
    swap(t, 'reachable', async () => { throw new Error('dns'); });
    const x = await yes(r);
    assert.deepEqual([x.state, x.steps[0].code, at('offen.example.com')], ['failed', 'name_leads_elsewhere', undefined]);
    publish.reachable = async () => {};
    await done(await change('routes.add', open));
    assert.equal(at('offen.example.com').external_enabled, 1);
    assert.equal(w.db.prepare('SELECT default_external_enabled AS e FROM domains').get().e, 0, 'the preset of the domain does not move with it');
  });

  it('with a sign-in in front: opened only behind it; when it does not hold nothing stays', async (t) => {
    swap(t, 'reachable', async () => {});
    swap(t, 'missing', () => null);
    let seenClosed = null;
    swap(t, 'guard', async (id) => { seenClosed = row(id).external_enabled; w.db.prepare("INSERT INTO route_auth (route_id, auth_type, email) VALUES (?, 'email_code', 'kim@example.com')").run(id); await require('../src/services/routes').bulkUpdate({ ids: [id], set: { external_enabled: true } }); });
    assert.equal((await seen((await change('routes.add', { address: 'lieber.example.com', device: nas, port: 5000, visible: 'internet' })).request)).behindSignIn, true, 'offered instead');
    const p = { address: 'mit.example.com', device: nas, port: 5000, visible: 'internet', login: true };
    const r = await change('routes.add', p);
    assert.deepEqual([(await page(r)).lines.find(([k]) => k === 'login')[1], (await page(r)).warnings], ['login_mail kim@example.com', ['name_listed']]);
    await done(r);
    assert.deepEqual([seenClosed, at('mit.example.com').external_enabled], [0, 1]);
    publish.guard = async () => { throw Object.assign(new Error('x'), { code: 'publish_unchecked' }); };
    const x = await yes(await change('routes.add', { ...p, address: 'ohne.example.com' }));
    assert.deepEqual([x.steps[0].code, at('ohne.example.com')], ['login_not_held', undefined]);
  });

  it('says before anybody confirms it what cannot be', async () => {
    route('da.example.com');
    w.db.prepare("INSERT INTO service_bundles (name, domain, domain_id, subdomain, aliases, alias_mode) VALUES ('h', 'haus.example.com', ?, 'haus', '[\"www\"]', 'serve')").run(zone);
    const base = { address: 'neu.example.com', port: 80, visible: 'vpn' };
    const off = w.peer('aus', '10.8.0.62');
    w.db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(off);
    for (const [p, ...e] of [
      [{ ...base, device: nas, address: 'da.example.com' }, 'params', 'address', 'taken'], [{ ...base, device: nas, address: 'www.haus.example.com' }, 'params', 'address', 'taken'], [{ ...base, device: nas, address: 'fremd.org' }, 'params', 'address', 'public_domain_use_verified'],
      [base, 'params', 'device', 'missing'], [{ ...base, device: nas, gateway: gw }, 'params', 'gateway', 'only_one'], [{ ...base, device: nas, host: '192.168.1.5' }, 'params', 'host', 'only_home'], [{ ...base, gateway: gw }, 'params', 'host', 'missing'],
      [{ ...base, device: off }, 'params', 'device', 'off'], [{ ...base, device: 9999 }, 'not_found', 'device'], [{ ...base, gateway: nas, host: '192.168.1.5' }, 'not_found', 'gateway'],
      [{ ...base, device: pc, port: 22 }, 'params', 'port', 'reserved'], [{ ...base, device: nas, login: true }, 'params', 'login', 'only_internet'],
      ...['127.0.0.1', '0.0.0.0', '169.254.1.1', '224.0.0.1'].map((h) => [{ ...base, gateway: gw, host: h }, 'params', 'host', 'invalid']), ...['192.168.1.2', '192.168.1.3', '10.8.0.1', '10.8.0.60'].map((h) => [{ ...base, gateway: gw, host: h }, 'params', 'host', 'own']), [{ ...base, gateway: gw, host: 'nas.local' }, 'params', 'host', 'only_ipv4'],
    ]) assert.deepEqual(await says('routes.add', p), e, JSON.stringify(p));
    // what GateControl cannot know stands on the page
    assert.deepEqual((await page(await change('routes.add', { ...base, gateway: gw, host: '172.20.5.5' }))).warnings.slice(0, 1), ['net_other']);
    w.store.setAccess(access.id, { enabled: true, areas: { ...require('../src/services/mcp/stage').defaults(), read: 'off' } });
    assert.deepEqual(await says('routes.add', { ...base, device: nas, address: 'da.example.com' }), ['params', 'address', 'not_possible']);
  });

  it('a domain without a target takes this one as its rule: the page says so', async () => {
    w.db.prepare('UPDATE domains SET gateway_kind = NULL, gateway_peer_id = NULL').run();
    assert.ok((await page(await change('routes.add', { address: 'erste.example.com', device: nas, port: 80, visible: 'vpn' }))).warnings.includes('sets_rule'));
  });

  it('a port: in the VPN and on the internet, never one of GateControl nor a taken one', async () => {
    const r = await change('routes.add_port', { protocol: 'tcp', listen: 2222, device: nas, port: 22, visible: 'internet' });
    const p = await page(r);
    assert.deepEqual([p.effect, p.warnings, p.lines[0], p.lines[1]], ['outward', ['port_to_all', 'remote_port'], ['address', 'Port 2222'], ['leads_to', 'nas 10.8.0.60:22']]);
    await done(r);
    const f = w.db.prepare("SELECT * FROM routes WHERE route_type = 'l4'").get();
    assert.deepEqual([f.l4_protocol, f.l4_listen_port, f.external_enabled, f.target_port], ['tcp', '2222', 1, 22]);
    assert.deepEqual(await says('routes.add_port', { protocol: 'tcp', listen: 2222, device: tv, port: 22, visible: 'vpn' }), ['params', 'listen', 'taken']);
    for (const listen of [22, 80, 443]) assert.deepEqual(await says('routes.add_port', { protocol: 'tcp', listen, device: tv, port: 22, visible: 'vpn' }), ['params', 'listen', 'reserved'], String(listen));
    assert.deepEqual(await says('routes.add_port', { protocol: 'udp', listen: 4000, gateway: gw, host: '192.168.1.9', port: 4000, visible: 'vpn' }), ['params', 'gateway', 'gateway_too_old']);
    await done(await undo(r));
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM routes').get().n, 0);
    const u = await done(await change('routes.add_port', { protocol: 'udp', listen: 4000, device: nas, port: 4000, visible: 'vpn' }));
    assert.deepEqual(u.steps[0].result.protocol, 'udp');
  });
});

describe('an address that is there', () => {
  it('leads elsewhere: shows where it led and leads, back again, exactly as it was', async () => {
    const id = route('wiki.example.com');
    const r = await change('routes.point', { id, gateway: gw, host: '192.168.1.44', port: 8080, https: true });
    const p = await page(r);
    assert.deepEqual([p.effect, p.lines, p.warnings], ['change', [['address', 'wiki.example.com'], ['led_to', 'nas 10.8.0.60:5000'], ['leads_then', 'pi-keller 192.168.1.44:8080'], ['speaks', 'speaks_https'], ['who', 'who_vpn'], ['login', 'login_none']], []]);
    await done(r);
    assert.deepEqual([row(id).target_kind, row(id).target_peer_id, row(id).target_lan_host, row(id).target_lan_port, row(id).peer_id, row(id).backend_https], ['gateway', gw, '192.168.1.44', 8080, null, 1]);
    await done(await undo(r));
    assert.deepEqual([row(id).target_kind, row(id).peer_id, row(id).target_ip, row(id).target_port, row(id).target_lan_host, row(id).backend_https], ['peer', nas, '10.8.0.60', 5000, null, 0]);
    assert.equal((await change('routes.point', { id, device: nas, port: 5000 })).error, 'no_change');
  });

  it('open to the internet it counts as opening, whatever is changed; several with several of the same kind, each with its own lines', async () => {
    const [a, b] = [route('a.example.com', { external_enabled: 1 }), route('b.example.com', { external_enabled: 1 })];
    const p = await page(await change('routes.point', { id: a, device: tv, port: 80 }));
    assert.deepEqual([p.effect, p.warnings], ['outward', ['open_to_all', 'open_elsewhere']]);
    const r = await steps([['routes.point', { id: a, device: tv, port: 80 }], ['routes.point', { id: b, device: tv, port: 80 }]]);
    assert.equal((await seen(r.request)).steps.length, 2);
    assert.equal((await steps([['routes.point', { id: a, device: tv, port: 80 }], ['routes.note', { id: b, note: 'x' }]])).error, 'apart');
  });

  it('what hangs on the device of before is said, and nobody promises a way back that is none', async () => {
    const id = route('auf.example.com', behind({ wol_enabled: 1, wol_mac: 'aa:bb:cc:dd:ee:ff' }));
    assert.deepEqual((await page(await change('routes.point', { id, gateway: gw, host: '192.168.1.21', port: 80 }))).warnings, ['wakes_other']);
    const r = await change('routes.point', { id, device: nas, port: 80 });
    assert.deepEqual((await page(r)).warnings, ['no_way_back']);
    assert.equal((await done(r)).can_be_taken_back, false);
    assert.deepEqual(await says('routes.point', { id: route('viele.example.com', { backends: JSON.stringify([{ peer_id: nas, port: 1 }, { peer_id: tv, port: 2 }]) }), device: nas, port: 80 }), ['params', 'id', 'several_targets']);
    assert.deepEqual(await says('routes.point', { id: route('ersatz.example.com', behind({ original_peer_id: gw2 })), device: nas, port: 80 }), ['params', 'id', 'stand_in']);
  });

  it('to the internet and back into the VPN: opening alone, closing with others', async (t) => {
    swap(t, 'reachable', async () => {});
    const [a, b] = [route('a.example.com'), route('b.example.com')];
    const r = await change('routes.visible', { id: a, visible: 'internet' });
    const p = await page(r);
    assert.deepEqual([p.effect, p.warnings, p.lines.slice(-2)], ['outward', ['open_to_all', 'name_listed'], [['who', 'who_internet'], ['login', 'login_none']]]);
    assert.equal((await steps([['routes.visible', { id: a, visible: 'internet' }], ['routes.visible', { id: b, visible: 'internet' }]])).error, 'apart');
    await done(r);
    assert.equal(row(a).external_enabled, 1);
    w.db.prepare('UPDATE routes SET external_enabled = 1 WHERE id = ?').run(b);
    const shut = await steps([['routes.visible', { id: a, visible: 'vpn' }], ['routes.visible', { id: b, visible: 'vpn' }]]);
    assert.deepEqual((await page(shut)).warnings, ['gone_outside']);
    await done(shut);
    assert.equal(row(a).external_enabled + row(b).external_enabled, 0);
    // the way back opens both, as they were; the person sees each
    const back = await undo(shut);
    assert.deepEqual((await seen(back.request)).steps.map((s) => s.effect), ['outward', 'outward']);
    await done(back);
    assert.equal(row(a).external_enabled + row(b).external_enabled, 2);
    // switched off it is not open yet, but it is told what it will be
    const off = route('aus.example.com', { enabled: 0 });
    const q = await page(await change('routes.visible', { id: off, visible: 'internet' }));
    assert.deepEqual([q.effect, q.warnings[0], q.lines.slice(-1)], ['outward', 'open_to_all', [['state', 'is_off']]]);
  });

  it('another name: old and new, moved back; one that is part of a host goes with the host', async (t) => {
    let asked = [];
    swap(t, 'reachable', async (d) => { asked.push(d); });
    const id = route('alt.example.com', { external_enabled: 1 });
    const r = await change('routes.rename', { id, address: 'neu.example.com' });
    const p = await page(r);
    assert.deepEqual([p.effect, p.lines.slice(0, 2), p.warnings], ['outward', [['old_address', 'alt.example.com'], ['new_address', 'neu.example.com']], ['open_to_all', 'address_moves', 'name_listed']]);
    await done(r);
    assert.deepEqual([row(id).domain, asked], ['neu.example.com', ['neu.example.com']]);
    await done(await undo(r));
    assert.equal(row(id).domain, 'alt.example.com');
    route('da.example.com');
    assert.deepEqual(await says('routes.rename', { id, address: 'da.example.com' }), ['params', 'address', 'taken']);
    w.db.prepare("INSERT INTO service_bundles (id, name, domain, domain_id, subdomain, aliases) VALUES (77, 'h', 'teil.example.com', ?, 'teil', '[\"www\"]')").run(zone);
    assert.deepEqual(await says('routes.rename', { id: route('teil.example.com', { bundle_id: 77 }), address: 'x.example.com' }), ['params', 'id', 'use_hosts_change']);
  });

  it('note, label, monitoring: asked, taken back', async (t) => {
    const monitor = require('../src/services/monitor');
    t.mock.method(monitor, 'checkRouteById', async () => ({ up: true, status: 'up', responseTime: 12 }));
    const id = route('notiz.example.com', { description: 'alt', label: 'Wiki' });
    let r = await change('routes.note', { id, note: '', label: 'Lexikon' });
    assert.deepEqual((await page(r)).lines, [['address', 'notiz.example.com'], ['old_label', 'Wiki'], ['new_label', 'Lexikon'], ['old_note', 'alt'], ['new_note', '–']]);
    await done(r);
    assert.deepEqual([row(id).description, row(id).label], ['', 'Lexikon']);
    await done(await undo(r));
    assert.deepEqual([row(id).description, row(id).label], ['alt', 'Wiki']);
    assert.deepEqual(await says('routes.note', { id, label: 'www.bank.example' }), ['params', 'label', 'looks_like_address']);
    r = await change('routes.watch', { id, on: true });
    await done(r);
    assert.equal(row(id).monitoring_enabled, 1);
    const back = await undo(r);
    assert.deepEqual((await page(back)).warnings, ['nobody_told']);
    await done(back);
    assert.equal(row(id).monitoring_enabled, 0);
    const c = await done(await change('routes.check', { id }));
    assert.deepEqual([c.steps[0].result, c.can_be_taken_back], [{ answers: true, milliseconds: 12 }, false]);
    assert.deepEqual(await says('routes.check', { id: route('heim.example.com', behind()) }), ['params', 'id', 'not_through_gateway']);
  });

  it('deleted: shows all it was, by number, name or port, and nothing leads back', async () => {
    const id = route('weg.example.com', { external_enabled: 1 });
    const r = await change('routes.delete', { id });
    const p = await page(r);
    assert.deepEqual([p.effect, p.warnings, p.lines.map(([k]) => k)], ['hard', ['all_goes', 'no_way_back'], ['address', 'leads_to', 'who', 'login']]);
    assert.equal((await done(r)).can_be_taken_back, false);
    assert.equal(row(id), undefined);
    assert.deepEqual(await says('routes.delete', { address: 'weg.example.com' }), ['not_found', 'address']);
    assert.deepEqual(await says('routes.delete', { id, address: 'weg.example.com' }), ['params', 'id', 'only_one']);
    assert.deepEqual(await says('routes.delete', { protocol: 'tcp' }), ['params', 'listen', 'missing']);
  });

  it('pictures of the sign-in page, the emergency cut-off, certificate and name', async (t) => {
    const id = route('bild.example.com', { branding_logo: 'gibtsnicht.png', circuit_breaker_enabled: 1, circuit_breaker_status: 'open' });
    const r = await change('routes.remove_logo', { id });
    assert.deepEqual((await page(r)).warnings, ['no_way_back']);
    await done(r);
    assert.equal(row(id).branding_logo, null);
    assert.equal((await change('routes.remove_background', { id })).error, 'no_change');
    await done(await change('routes.reset_breaker', { id }));
    assert.equal(row(id).circuit_breaker_status, 'closed');
    assert.equal((await change('routes.reset_breaker', { id })).error, 'no_change');
    const guard = require('../src/services/tlsGuard');
    let state = 'issued';
    t.mock.method(guard, 'statusFor', () => [{ state }]);
    t.mock.method(guard, 'retryHost', async () => ({ state: 'pending' }));
    assert.equal((await change('routes.certificate_retry', { address: 'bild.example.com' })).error, 'no_change');
    state = 'failed';
    assert.deepEqual((await done(await change('routes.certificate_retry', { address: 'bild.example.com' }))).steps[0].result, { state: 'pending' });
    // a name nobody serves here would carry something out of the house
    for (const f of ['routes.check_name', 'routes.certificate_retry']) assert.deepEqual(await says(f, { address: 'geheimnis.fremd.org' }), ['not_found', 'address']);
    assert.equal((await change('routes.check_name', { address: 'bild.example.com' })).state, 'waiting');
  });

  it('not what another program manages, what Claude made with an end, nor the way to GateControl', async () => {
    const managed = route('box.example.com', { managed_by: 'con10er' });
    const own = route('mein.example.com', { claude_ref: 'abc', claude_from: Date.now(), claude_until: Date.now() + 3600000 });
    const portal = require('../src/services/assistant/plans/actions/hosts').own()[0];
    const way = route(portal, { external_enabled: 1 });
    for (const [f, p] of [['routes.point', { device: tv, port: 80 }], ['routes.visible', { visible: 'internet' }], ['routes.rename', { address: 'x.example.com' }], ['routes.note', { note: 'x' }], ['routes.watch', { on: true }]]) {
      assert.equal((await change(f, { id: managed, ...p })).error, 'managed', f);
      assert.equal((await change(f, { id: own, ...p })).error, 'made_by_claude', f);
    }
    assert.equal((await change('routes.delete', { id: managed })).error, 'managed');
    for (const [f, p] of [['routes.point', { device: tv, port: 80 }], ['routes.visible', { visible: 'vpn' }], ['routes.rename', { address: 'x.example.com' }], ['routes.delete', {}], ['routes.switch', { on: false }]]) assert.equal((await change(f, { id: way, ...p })).error, 'own_way', f);
    // an address Claude itself still has open: closed with routes.close
    await gc('gc_change', { steps: [{ function: 'routes.create', params: { address: 'e.werkstatt.example.com', port: 3000, visible: 'vpn' } }], request_key: 'key-eigene-1' });
    const r = w.store.liveOf(access.id)[0];
    if (r) { await w.approve(kim, await seen(r.id)); await w.requests._idle(); }
    assert.equal((await change('routes.delete', { address: 'e.werkstatt.example.com' })).error, 'made_by_claude');
    assert.ok(web.openOf(access.id, 'e.werkstatt.example.com'));
  });

  it('does not run when anything about it changed since', async () => {
    const id = route('lauf.example.com');
    for (const [f, p] of [['routes.point', { device: tv, port: 80 }], ['routes.visible', { visible: 'internet' }], ['routes.rename', { address: 'x.example.com' }], ['routes.note', { note: 'x' }], ['routes.watch', { on: true }], ['routes.delete', {}]]) {
      const r = await change(f, { id, ...p });
      w.db.prepare('UPDATE routes SET custom_headers = ? WHERE id = ?').run(`"${f}"`, id);
      assert.equal((await yes(r)).state, 'changed', f);
      assert.ok(row(id));
    }
  });
});

describe('from the review of F2', () => {
  const login = { address: 'tot.example.com', visible: 'internet', login: true };

  it('A1: not opened as wanted and not removable: over at once, not served again, removed as soon as that goes', async (t) => {
    swap(t, 'reachable', async () => {});
    swap(t, 'missing', () => null);
    swap(t, 'guard', async (id) => { w.db.prepare('UPDATE routes SET external_enabled = 1 WHERE id = ?').run(id); throw new Error('no'); });
    const routes = require('../src/services/routes');
    const real = routes.remove;
    let down = true;
    t.mock.method(routes, 'remove', async (id) => { if (down) throw new Error('caddy away'); return real(id); });
    const x = await yes(await change('routes.add', { ...login, device: nas, port: 80 }));
    assert.deepEqual([x.state, x.steps[0].code], ['needs_attention', 'not_closed']);
    assert.ok(at('tot.example.com').claude_until <= Date.now());
    assert.equal(JSON.stringify(require('../src/services/caddyConfig').buildCaddyConfig()).includes('"tot.example.com"'), false, 'no later reload serves it');
    await web.sweep();
    assert.ok(at('tot.example.com'));
    down = false;
    await web.sweep();
    assert.equal(at('tot.example.com'), undefined);
  });

  it('A1: a round while it is being made leaves it alone; a server that went down on the way leaves nothing behind', async (t) => {
    swap(t, 'reachable', async () => {});
    swap(t, 'missing', () => null);
    let marked = null;
    let break_ = false;
    swap(t, 'guard', async (id) => { marked = row(id).claude_until; await web.sweep(); assert.ok(row(id), 'still there'); if (break_) throw Object.assign(new Error('gone'), { finished: new Promise(() => {}) }); await require('../src/services/routes').bulkUpdate({ ids: [id], set: { external_enabled: true } }); });
    await done(await change('routes.add', { ...login, address: 'gut.example.com', gateway: gw, host: '192.168.1.70', port: 80 }));
    assert.ok(marked > Date.now());
    assert.deepEqual([at('gut.example.com').claude_ref, at('gut.example.com').external_enabled, w.db.prepare('SELECT COUNT(*) AS n FROM mcp_web').get().n], [null, 1, 0], 'hers, without an end');
    await web.sweep(Date.now() + 400 * 86400000);
    assert.ok(at('gut.example.com'));
    // the row as a server that stopped here leaves it
    const id = web.begin({ accessId: access.id, domain: 'halb.example.com', targetIp: '10.8.0.60', port: 80, internet: true, hours: 1 });
    web.link(id, route('halb.example.com', { target_port: 80 }));
    await web.sweep();
    assert.equal(at('halb.example.com'), undefined);
  });

  it('A1: no answer in time, but made and opened: hers; made and not opened: gone', async (t) => {
    swap(t, 'reachable', async () => {});
    const dispatch = require('../src/services/mcp/dispatch');
    const { McpError } = require('../src/services/mcp/errors');
    const real = dispatch.call;
    let late = 'POST /routes/bulk';
    t.mock.method(dispatch, 'call', async (f, g, who, fin = () => {}) => { if (f !== late) return real(f, g, who, fin); await real(f, g, who); setTimeout(fin, 30); throw new McpError('timeout'); });
    const wait = () => new Promise((ok) => { setTimeout(ok, 120); });
    let x = await yes(await change('routes.add', { address: 'spaet.example.com', device: nas, port: 80, visible: 'internet' }));
    await wait();
    assert.deepEqual([x.state, at('spaet.example.com').claude_ref, at('spaet.example.com').external_enabled], ['needs_attention', null, 1]);
    assert.equal((await gc('gc_wait', { request: x.request })).can_be_taken_back, true);
    late = 'POST /routes';
    x = await yes(await change('routes.add', { address: 'nie.example.com', device: nas, port: 80, visible: 'internet' }));
    await wait();
    assert.equal(x.state, 'needs_attention');
    await web.sweep();
    assert.equal(at('nie.example.com'), undefined);
  });

  it('A2: an open address moved into another domain does not open what comes later there', async (t) => {
    swap(t, 'reachable', async () => {});
    const other = Number(w.db.prepare("INSERT INTO domains (domain, status) VALUES ('zweite.example', 'verified')").run().lastInsertRowid);
    const id = route('offen.example.com', { external_enabled: 1 });
    require('../src/services/hosts').assignRoute(id);
    await done(await change('routes.rename', { id, address: 'neu.zweite.example' }));
    assert.deepEqual(w.db.prepare('SELECT gateway_kind AS k, default_external_enabled AS e FROM domains WHERE id = ?').get(other), { k: 'peer', e: 0 });
    assert.equal((await page(await change('hosts.add_entry', { id: host('neu.zweite.example').id, kind: 'tcp', port: 1, listen: 7777 }))).effect, 'change');
  });

  it('A3: a gateway is no device to lead to, on no way; back to where a person had led it is', async () => {
    assert.deepEqual(await says('routes.add', { address: 'z.example.com', device: gw, port: 80, visible: 'vpn' }), ['params', 'device', 'is_gateway']);
    assert.deepEqual(await says('routes.add_port', { protocol: 'tcp', listen: 7000, device: gw, port: 9876, visible: 'vpn' }), ['params', 'device', 'is_gateway']);
    const id = route('alt.example.com', { peer_id: gw, target_ip: '10.8.0.2' });
    const r = await change('routes.point', { id, device: nas, port: 80 });
    await done(r);
    await done(await undo(r));
    assert.equal(row(id).peer_id, gw);
    w.db.prepare("UPDATE domains SET gateway_kind = 'peer' WHERE id = ?").run(zone);
    assert.deepEqual(await says('hosts.create', { domain: zone, name: 'h', port: 80 }), ['params', 'domain', 'is_gateway']);
  });

  it('A4, own way: neither opened nor closed nor switched off', async () => {
    const way = route(require('../src/services/assistant/plans/actions/hosts').own()[0]);
    for (const [f, p] of [['routes.visible', { visible: 'internet' }], ['routes.switch', { on: false }]]) assert.equal((await change(f, { id: way, ...p })).error, 'own_way', f);
  });

  it('A5: an address in the home network that is GateControl itself: said on the page and not done', async (t) => {
    const config = require('../config/default');
    const was = config.wireguard.host;
    config.wireguard.host = 'vpn.example.com';
    lan = ['192.168.1.77'];
    t.after(() => { config.wireguard.host = was; lan = []; });
    const home = { gateway: gw, host: '192.168.1.77', port: 443 };
    const id = route('da.example.com');
    for (const [f, p] of [['routes.add', { address: 'z.example.com', visible: 'vpn', ...home }], ['routes.add_port', { protocol: 'tcp', listen: 7000, visible: 'vpn', ...home }], ['routes.point', { id, ...home }], ['hosts.create', { domain: zone, name: 'h', host: home.host, port: 443 }]]) {
      const r = await change(f, p);
      assert.ok((await seen(r.request)).notes.includes('own_target'), f);
      const x = await yes(r);
      assert.deepEqual([x.state, x.steps[0].code], ['failed', 'leads_to_gatecontrol'], f);
    }
    assert.deepEqual([w.db.prepare('SELECT COUNT(*) AS n FROM routes').get().n, row(id).peer_id], [1, nas]);
    await done(await change('hosts.create', { domain: zone, name: 'h', host: '192.168.1.78', port: 443 }));
    assert.equal((await yes(await change('hosts.change', { id: host('h.example.com').id, host: '192.168.1.77' }))).steps[0].code, 'leads_to_gatecontrol');
    for (const l of ['de', 'en']) for (const k of ['mcp.warn.own_target', 'mcp.warn.own_not_known', 'mcp.ui.reason.leads_to_gatecontrol']) assert.ok(require(`../src/i18n/${l}.json`)[k]);
  });

  it('A5: not known whether it is GateControl itself: said only for ports GateControl runs on, with the address', async (t) => {
    const domains = require('../src/services/domains');
    const real = domains.getServerPublicIps;
    domains.getServerPublicIps = async () => { throw new Error('nobody could say'); };
    t.after(() => { domains.getServerPublicIps = real; });
    const own = Number(require('../config/default').app.port);
    const notes = async (f, p) => { const r = await change(f, p); const x = (await seen(r.request)).notes; w.db.prepare('DELETE FROM mcp_requests').run(); return x; };
    const home = { gateway: gw, host: '192.168.1.20' };
    const said = [{ word: 'own_not_known', params: { host: '192.168.1.20' } }];
    for (const port of [80, 443, own]) assert.deepEqual(await notes('routes.add', { address: 'z.example.com', visible: 'vpn', ...home, port }), said, port);
    for (const port of [8123, 22]) assert.deepEqual(await notes('routes.add', { address: 'z.example.com', visible: 'vpn', ...home, port }), [], port);
    assert.deepEqual(await notes('hosts.create', { domain: zone, name: 'h', host: home.host, port: 443 }), said);
    assert.deepEqual(await notes('hosts.create', { domain: zone, name: 'h', host: home.host, port: 8123 }), []);
    await done(await change('hosts.create', { domain: zone, name: 'h', host: '192.168.1.78', port: 80 }));
    assert.deepEqual(await notes('hosts.change', { id: host('h.example.com').id, host: home.host }), said);
    for (const l of ['de', 'en']) assert.ok(require(`../src/i18n/${l}.json`)['mcp.warn.own_not_known'].includes('{{host}}'));
  });

  it('A6: renamed into a host that is there already: no way back, and the page says so before', async () => {
    const hosts = require('../src/services/hosts');
    const port = route(null, { route_type: 'l4', l4_protocol: 'tcp', l4_listen_port: '7001', l4_tls_mode: 'none' });
    hosts.assignRoute(port);
    w.db.prepare("UPDATE service_bundles SET domain = 'box.example.com', domain_id = ?, subdomain = 'box' WHERE id = ?").run(zone, row(port).bundle_id);
    const id = route('solo.example.com');
    hosts.assignRoute(id);
    const r = await change('routes.rename', { id, address: 'box.example.com' });
    assert.deepEqual((await page(r)).warnings.slice(-2), ['joins_host', 'no_way_back']);
    assert.equal((await done(r)).can_be_taken_back, false);
    const other = route('drei.example.com');
    hosts.assignRoute(other);
    assert.deepEqual(await says('hosts.change', { id: row(other).bundle_id, name: 'box' }), ['params', 'name', 'taken']);
  });

  it('A7: switched off but set to the internet: says what comes with switching it on', async () => {
    const id = route('off.example.com', { external_enabled: 1, enabled: 0 });
    const p = await page(await change('routes.point', { id, device: tv, port: 1 }));
    assert.deepEqual([p.effect, p.warnings], ['change', ['opens_when_on']]);
  });

  it('only the name of the device behind it is another one: it can be taken back, but a request shown with the old name does not run', async () => {
    const id = route('name.example.com');
    const r = await change('routes.note', { id, note: 'x' });
    await done(r);
    w.db.prepare("UPDATE peers SET name = 'nas-neu' WHERE id = ?").run(nas);
    try {
      const back = await undo(r);
      assert.equal(back.state, 'waiting', JSON.stringify(back));
      const p = await change('routes.delete', { id });
      w.db.prepare("UPDATE peers SET name = 'nas-anders' WHERE id = ?").run(nas);
      assert.equal((await yes(p)).state, 'changed');
      assert.ok(row(id));
      // another address of it is another place
      const q = await change('routes.note', { id, note: 'y' });
      await done(q);
      w.db.prepare("UPDATE peers SET allowed_ips = '10.8.0.99/32' WHERE id = ?").run(nas);
      assert.equal((await undo(q)).error, 'changed_since');
    } finally { w.db.prepare("UPDATE peers SET name = 'nas', allowed_ips = '10.8.0.60/32' WHERE id = ?").run(nas); }
  });

  it('sums of the version before still lead back', async () => {
    const place = require('../src/services/mcp/catalog/changes/place');
    const id = route('zwei.example.com');
    const r = await change('routes.note', { id, note: 'x' });
    await done(r);
    const f = require('../src/services/mcp/functions').get('routes.note');
    const after = await place.asOf(2, () => f.state({ id, note: '' }, { access, userId: kim.id, undo: true }));
    assert.match(after.sum, /^2\./);
    w.db.prepare('UPDATE mcp_request_steps SET after = ? WHERE request_id = ?').run(w.store.canonical(after), r.request);
    assert.equal((await undo(r)).state, 'waiting');
    w.db.prepare("UPDATE routes SET custom_headers = '{}' WHERE id = ?").run(id);
    w.db.prepare('DELETE FROM mcp_requests WHERE undo_of IS NOT NULL').run();
    assert.equal((await undo(r)).error, 'cannot_compare');
  });
});

describe('hosts', () => {
  const make = (p) => change('hosts.create', { domain: zone, name: 'nas', host: '192.168.1.50', ...p });

  it('a new one, also from a template: only in the VPN, every entry shown, taken back whole', async () => {
    w.db.prepare('UPDATE domains SET default_external_enabled = 1').run();
    const r = await make({ template: 'nas' });
    const p = await page(r);
    assert.deepEqual([p.effect, p.lines], ['change', [['address', 'nas.example.com'], ['entry', 'entry_https 5001'], ['entry', 'entry_tcp 2022 22'], ['leads_to', 'pi-keller 192.168.1.50'], ['who', 'who_vpn']]]);
    const x = await done(r);
    assert.deepEqual([x.steps[0].result.address, x.steps[0].result.entries], ['nas.example.com', [{ type: 'http', port: 5001 }, { type: 'tcp', port: 22, listen: 2022 }]]);
    assert.deepEqual(w.db.prepare('SELECT external_enabled AS e FROM routes').all().map((y) => y.e), [0, 0], 'whatever the domain says');
    assert.deepEqual((await change('hosts.create', { domain: zone, name: 'nas', host: '192.168.1.50', port: 80 })).reason, 'taken');
    const back = await undo(r);
    assert.deepEqual((await page(back)).lines.filter(([k]) => k === 'address').length, 2);
    await done(back);
    assert.deepEqual([w.db.prepare('SELECT COUNT(*) AS n FROM routes').get().n, host('nas.example.com')], [0, undefined]);
    for (const [q, ...e] of [[{ host: '192.168.1.2', port: 80 }, 'params', 'host', 'own'], [{}, 'params', 'port', 'missing'], [{ port: 80, template: 'nas' }, 'params', 'port', 'only_one'], [{ port: 80, name: 'a b' }, 'params', 'name', 'invalid'], [{ template: 'gibtsnicht' }, 'params', 'template', 'invalid'], [{ port: 80, domain: 9999 }, 'not_found', 'domain']]) assert.deepEqual(await says('hosts.create', { domain: zone, name: 'nas', host: '192.168.1.50', ...q }), e, JSON.stringify(q));
  });

  it('changed: name, device, other names and note, and all of it back', async (t) => {
    swap(t, 'reachable', async () => {});
    await done(await make({ template: 'nas' }));
    const { id } = host('nas.example.com');
    const before = w.db.prepare('SELECT domain, target_lan_host FROM routes ORDER BY id').all();
    const r = await change('hosts.change', { id, name: 'speicher', host: '192.168.1.51', aliases: 'www, Fotos', serve: true, note: 'Keller' });
    const p = await page(r);
    assert.deepEqual([p.effect, p.lines.slice(0, 7), p.warnings], ['change', [['old_address', 'nas.example.com'], ['new_address', 'speicher.example.com'], ['new_name_also', 'www.speicher.example.com'], ['new_name_also', 'fotos.speicher.example.com'], ['names_do', 'names_serve'], ['led_to', '192.168.1.50'], ['old_note', '–']], ['address_moves', 'name_listed']]);
    await done(r);
    const h = host('speicher.example.com');
    assert.deepEqual([h.id, JSON.parse(h.aliases), h.alias_mode, h.description], [id, ['www', 'fotos'], 'serve', 'Keller']);
    assert.ok(w.db.prepare('SELECT target_lan_host AS l FROM routes').all().every((x) => x.l === '192.168.1.51'));
    await done(await undo(r));
    assert.deepEqual([w.db.prepare('SELECT domain, target_lan_host FROM routes ORDER BY id').all(), host('nas.example.com').aliases, host('nas.example.com').alias_mode, host('nas.example.com').description], [before, null, 'redirect', null]);
    // open: counts as opening, a new name stands alone
    w.db.prepare("UPDATE routes SET external_enabled = 1 WHERE route_type = 'http'").run();
    const q = await page(await change('hosts.change', { id, aliases: 'www' }));
    assert.deepEqual([q.effect, q.warnings.includes('open_to_all')], ['outward', true]);
    assert.equal((await page(await change('hosts.change', { id, note: 'nur Text' }))).effect, 'change');
    route('www.nas.example.com');
    assert.deepEqual(await says('hosts.change', { id, aliases: 'www' }), ['params', 'aliases', 'taken']);
    assert.deepEqual(await says('hosts.change', { id, host: '127.0.0.1' }), ['params', 'host', 'invalid']);
  });

  it('switched as a whole; half on goes by single addresses', async () => {
    await done(await make({ template: 'nas' }));
    const { id } = host('nas.example.com');
    const r = await change('hosts.switch', { id, on: false });
    await done(r);
    assert.ok(w.db.prepare('SELECT enabled AS e FROM routes').all().every((x) => x.e === 0));
    await done(await undo(r));
    assert.ok(w.db.prepare('SELECT enabled AS e FROM routes').all().every((x) => x.e === 1));
    w.db.prepare("UPDATE routes SET enabled = 0 WHERE route_type = 'http'").run();
    assert.deepEqual(await says('hosts.switch', { id, on: false }), ['params', 'id', 'use_routes_switch']);
    w.db.prepare('UPDATE routes SET enabled = 0, external_enabled = 1').run();
    const p = await page(await change('hosts.switch', { id, on: true }));
    assert.deepEqual([p.effect, p.warnings], ['outward', ['open_to_all', 'port_to_all', 'remote_port']]);
  });

  it('one more entry: where the domain opens new ones, the page says so and it stands alone', async () => {
    await done(await make({ port: 80 }));
    const { id } = host('nas.example.com');
    let r = await change('hosts.add_entry', { id, kind: 'tcp', listen: 2022, port: 22 });
    assert.deepEqual([(await page(r)).effect, (await page(r)).lines.slice(0, 3)], ['change', [['host', 'nas.example.com'], ['entry', 'entry_tcp 2022 22'], ['leads_to', 'pi-keller 192.168.1.50:22']]]);
    await done(r);
    assert.equal(w.db.prepare("SELECT bundle_id AS b FROM routes WHERE l4_listen_port = '2022'").get().b, id);
    await done(await undo(r));
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM routes WHERE route_type = 'l4'").get().n, 0);
    w.db.prepare('UPDATE domains SET default_external_enabled = 1').run();
    r = await change('hosts.add_entry', { id, kind: 'tcp', listen: 2022, port: 22 });
    assert.deepEqual([(await page(r)).effect, (await page(r)).warnings], ['outward', ['port_to_all', 'remote_port', 'domain_opens']]);
    assert.deepEqual(await says('hosts.add_entry', { id, kind: 'web', port: 81 }), ['params', 'kind', 'taken']);
  });

  it('follows its domain again, and is deleted with everything', async () => {
    await done(await make({ port: 80 }));
    const { id } = host('nas.example.com');
    assert.equal((await change('hosts.follow_domain', { id })).error, 'no_change');
    w.db.prepare('UPDATE routes SET target_peer_id = ?').run(gw2);
    w.db.prepare('UPDATE service_bundles SET gateway_override = 1').run();
    const r = await change('hosts.follow_domain', { id });
    const p = await page(r);
    assert.deepEqual([p.lines[1], p.lines[3], p.warnings], [['led_to', 'pi-dach 192.168.1.50:80'], ['leads_then', 'pi-keller 192.168.1.50:80'], ['no_way_back']]);
    assert.equal((await done(r)).can_be_taken_back, false);
    assert.equal(w.db.prepare('SELECT target_peer_id AS t FROM routes').get().t, gw);
    const d = await change('hosts.delete', { address: 'nas.example.com' });
    assert.deepEqual([(await page(d)).effect, (await page(d)).warnings], ['hard', ['all_goes', 'no_way_back']]);
    await done(d);
    assert.deepEqual([host('nas.example.com'), w.db.prepare('SELECT COUNT(*) AS n FROM routes').get().n], [undefined, 0]);
  });
});

describe('the web server does not take it over', () => {
  // the normal way: made like on the page
  const made = async (domain, extra = {}) => (await require('../src/services/routes').create({ domain, target_kind: 'peer', peer_id: nas, target_port: 5000, external_enabled: false, ...extra })).id;
  it('no change of an address or a host is called done then, and GateControl goes on trying', async (t) => {
    const caddy = require('../src/services/caddyConfig');
    const sync = require('../src/services/caddySync');
    let takes = true;
    t.mock.method(caddy, 'syncToCaddy', async () => takes);
    t.after(() => { sync._resetForTest({ firstMs: 3000, maxMs: 60000 }); });
    const a = await made('a1.example.com');
    const b = await made('b1.example.com', { external_enabled: true });
    const gone = await made('c1.example.com');
    await done(await change('hosts.create', { domain: zone, name: 'h1', host: '192.168.1.77', port: 8123 }));
    const h = host('h1.example.com').id;
    const settle = async (x) => (x.state === 'waiting' ? yes(x) : x);
    assert.equal((await settle(await change('routes.create', { address: 'e.werkstatt.example.com', port: 3000, visible: 'vpn' }))).state, 'done');
    takes = false;
    for (const [f, p] of [['routes.point', { id: a, device: tv, port: 80 }], ['routes.rename', { id: a, address: 'a2.example.com' }], ['routes.visible', { id: b, visible: 'vpn' }], ['routes.switch', { id: b, on: false }], ['routes.delete', { id: gone }], ['routes.close', { address: 'e.werkstatt.example.com' }],
      ['hosts.change', { id: h, name: 'h2' }], ['hosts.follow_domain', { id: h }], ['hosts.switch', { id: h, on: false }], ['hosts.delete', { id: h }]]) {
      if (f === 'hosts.follow_domain') { w.db.prepare('UPDATE routes SET target_peer_id = ? WHERE bundle_id = ?').run(gw2, h); w.db.prepare('UPDATE service_bundles SET gateway_override = 1 WHERE id = ?').run(h); }
      const x = await settle(await change(f, p));
      assert.deepEqual([x.state, x.steps[0].code], ['needs_attention', 'not_served'], f);
      assert.ok(x.steps[0].why, f);
    }
    // it is stored, as the page says
    assert.deepEqual([row(a).domain, row(a).peer_id, row(b).external_enabled, row(b).enabled, row(gone)], ['a2.example.com', tv, 0, 0, undefined]);
    assert.equal(sync.isPending(), true);
    takes = true;
    assert.equal(await sync.syncUntilDone('test'), true);
    assert.equal(sync.isPending(), false);
    await done(await change('routes.point', { id: a, device: nas, port: 81 }));
    for (const l of ['de', 'en']) assert.ok(require(`../src/i18n/${l}.json`)['mcp.ui.reason.not_served']);
  });

  it('refused and taken back: „as before“ only when the web server has the old state again', async (t) => {
    const caddy = require('../src/services/caddyConfig');
    const sync = require('../src/services/caddySync');
    const id = await made('d1.example.com');
    let again = true;
    let n2 = 0;
    t.mock.method(caddy, 'syncToCaddy', async () => { n2 += 1; if (n2 === 1 || !again) throw new Error('no'); return true; });
    t.after(() => { sync._resetForTest({ firstMs: 3000, maxMs: 60000 }); });
    let x = await yes(await change('routes.point', { id, device: tv, port: 80 }));
    assert.equal(x.state, 'failed', JSON.stringify(x));
    again = false;
    x = await yes(await change('routes.point', { id, device: tv, port: 80 }));
    assert.deepEqual([x.state, x.steps[0].code, row(id).peer_id], ['needs_attention', 'putting_back', nas]);
    assert.ok(x.steps[0].why);
  });

  it('a new address or host is there, but nobody says that it can be opened', async (t) => {
    const caddy = require('../src/services/caddyConfig');
    const sync = require('../src/services/caddySync');
    let takes = true;
    t.mock.method(caddy, 'syncToCaddy', async () => takes);
    t.after(() => { sync._resetForTest({ firstMs: 3000, maxMs: 60000 }); });
    swap(t, 'reachable', async () => {});
    await done(await change('hosts.create', { domain: zone, name: 'h1', host: '192.168.1.77', port: 8123 }));
    const { id } = host('h1.example.com');
    takes = false;
    const settle = async (x) => (x.state === 'waiting' ? yes(x) : x);
    let first;
    for (const [f, p] of [['routes.add', { address: 'n1.example.com', device: nas, port: 5000, visible: 'vpn' }], ['routes.add', { address: 'n2.example.com', device: nas, port: 5000, visible: 'internet' }], ['routes.add_port', { protocol: 'tcp', listen: 7001, device: nas, port: 22, visible: 'vpn' }],
      ['routes.create', { address: 'n3.werkstatt.example.com', port: 3000, visible: 'vpn' }], ['hosts.create', { domain: zone, name: 'h2', host: '192.168.1.78', port: 8123 }], ['hosts.add_entry', { id, kind: 'tcp', port: 22, listen: 7002 }]]) {
      const x = await settle(await change(f, p));
      assert.deepEqual([x.state, x.steps[0].code, x.can_be_taken_back], ['needs_attention', 'not_served', true], `${f} ${JSON.stringify(x)}`);
      if (p.address === 'n1.example.com') first = x;
    }
    // all of it is stored, hers, and stays
    assert.ok(at('n1.example.com') && at('n2.example.com').external_enabled === 1 && host('h2.example.com'));
    assert.equal(at('n1.example.com').claude_ref, null);
    assert.ok(web.openOf(access.id, 'n3.werkstatt.example.com'), 'still closed at its end, and by Claude');
    assert.equal(sync.isPending(), true);
    takes = true;
    await done(await undo(first));
    assert.equal(at('n1.example.com'), undefined);
  });
});

describe('access for a while', () => {
  let grants;
  const fresh = () => { for (const t of ['mcp_requests', 'mcp_actions']) w.db.prepare(`DELETE FROM ${t}`).run(); };
  const own = (address, more = {}) => gc('gc_web_address', { address, port: 3000, visible: 'vpn', request_key: `key-${String(++n).padStart(8, '0')}`, ...more });
  const on = (id, yesNo) => { fresh(); return change('routes.switch', { id, on: yesNo }); };
  beforeEach(() => {
    grants = require('../src/services/mcp/grants');
    grants.endAll('person');
    w.db.prepare('DELETE FROM mcp_freed_names').run();
    w.db.prepare('UPDATE mcp_accesses SET web_domain = ?, brake_at = NULL').run('werkstatt.example.com');
    w.store.setAccess(access.id, { enabled: true, areas: { ...require('../src/services/mcp/stage').defaults(), vpn_own: 'ask' } });
    grants.start(w.store.access(access.id), 'full', 60);
  });
  after(() => { grants.endAll('person'); w.db.prepare('UPDATE mcp_accesses SET web_domain = NULL').run(); });

  it('only what Claude itself made for this computer runs without a question', async () => {
    const made = await own('vorschau.werkstatt.example.com');
    assert.equal(made.state, 'done', JSON.stringify(made));
    const { id } = made.steps[0].result;
    assert.equal((await on(id, false)).state, 'done');
    assert.equal((await on(id, true)).state, 'done');
    // somebody switched it off: that is their word
    await require('../src/services/routes').toggle(id);
    assert.equal(row(id).enabled, 0);
    assert.equal((await on(id, true)).state, 'waiting', 'switched off by a person');
  });

  it('every other address asks, whatever is done with it', async () => {
    const olga = await w.person('olga');
    const phone = w.peer('handy-olga', '10.8.0.70', olga.id);
    const list = {
      'on the internet, off': ['routes.switch', { id: route('offen.example.com', { external_enabled: 1 }), on: false }],
      'hers, in the VPN': ['routes.switch', { id: route('innen.example.com'), on: false }],
      'of somebody else': ['routes.switch', { id: route('olga.example.com', { peer_id: phone, target_ip: '10.8.0.70' }), on: false }],
      'to the router': ['routes.switch', { id: route('router.example.com', behind({ target_lan_host: '192.168.1.1', enabled: 0 })), on: true }],
      'to this computer, but made by a person': ['routes.switch', { id: route('hand.example.com', { peer_id: pc, target_ip: HOME }), on: false }],
      'pointed to this computer': ['routes.point', { id: route('nas.example.com'), device: pc, port: 8080 }],
      'pointed elsewhere': ['routes.point', { id: route('nas2.example.com'), device: tv, port: 80 }],
      renamed: ['routes.rename', { id: route('bank.example.com'), address: 'alt.example.com' }],
      'made for the person': ['routes.add', { address: 'neu.example.com', device: nas, port: 5000, visible: 'vpn' }],
      'made for this computer, not below her domain': ['routes.add', { address: 'neu2.example.com', device: pc, port: 5000, visible: 'vpn' }],
      opened: ['routes.visible', { id: route('zu.example.com'), visible: 'internet' }],
      deleted: ['routes.delete', { id: route('weg.example.com') }],
    };
    for (const [what, [f, p]] of Object.entries(list)) { fresh(); const r = await change(f, p); assert.equal(r.state, 'waiting', `${what}: ${JSON.stringify(r)}`); }
  });

  it('a name that was something else, or is no plain word, asks: also with „Allein“ alone', async () => {
    const routes = require('../src/services/routes');
    const was = route('bank.werkstatt.example.com');
    const moved = route('konto.werkstatt.example.com');
    await routes.remove(was);
    w.db.prepare("UPDATE routes SET domain = 'anders.example.com' WHERE id = ?").run(moved);
    for (const full of [true, false]) {
      if (!full) { grants.endAll('person'); w.store.setAccess(access.id, { enabled: true, areas: require('../src/services/mcp/stage').defaults() }); }
      for (const [name, warning] of [['bank', 'name_was_other'], ['konto', 'name_was_other'], ['geheimnis-kontostand-1234', 'name_not_plain'], ['a1b2c3d4e5', 'name_not_plain'], ['das-ist-ein-ganzer-satz', 'name_not_plain'], ['x.y.z', 'name_not_plain'], ['aabbccddeeffgghhiijjkk', 'name_not_plain']]) {
        fresh();
        const r = await own(`${name}.werkstatt.example.com`);
        assert.ok((await page(r)).warnings.includes(warning), `${name} ${full}`);
      }
      fresh();
      assert.equal((await own(`${full ? 'eins' : 'zwei'}.werkstatt.example.com`)).state, 'done');
      fresh();
      assert.equal((await own(`drei.${full ? 'eins' : 'zwei'}-neu.werkstatt.example.com`)).state, 'done', 'two labels');
    }
    // its own names it may use again
    fresh(); w.store.setAccess(access.id, { enabled: true, areas: require('../src/services/mcp/stage').defaults() });
    await change('routes.close', { address: 'zwei.werkstatt.example.com' });
    fresh();
    assert.equal((await own('zwei.werkstatt.example.com')).state, 'done');
  });

  it('whether an address of somebody else answers is not to be had, with a question neither', async () => {
    const olga = await w.person('olga2');
    const phone = w.peer('handy-olga2', '10.8.0.71', olga.id);
    const id = route('olga2.example.com', { peer_id: phone, target_ip: '10.8.0.71', monitoring_enabled: 1, monitoring_status: 'up' });
    fresh();
    assert.equal((await change('routes.check', { id })).error, 'not_shown');
  });
});

it('nothing of it ever runs alone without a setting, and „Allein“ of the other areas stays what it was', () => {
  const { all } = require('../src/services/mcp/catalog/changes');
  const mine = [...all().values()].filter((f) => f.area === 'outward');
  assert.equal(mine.length, 33);
  assert.deepEqual(mine.filter((f) => f.always === false).map((f) => f.id).sort(), ['routes.check', 'routes.check_name']);
  assert.deepEqual(mine.filter((f) => f.timed).map((f) => f.id), ['routes.switch'], 'during access for a while: its own');
  for (const l of ['de', 'en']) for (const f of mine) assert.ok(require(`../src/i18n/${l}.json`)[`mcp.fn.${f.id}`], `${l} ${f.id}`);
});
