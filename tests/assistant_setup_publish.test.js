'use strict';

// Out to the internet, only with a login in front (docs/feature-ki-assistent-einrichten.md "Paket 4"). The web server is a
// small one of this file that answers by the configuration GateControl really made: whoever gets past the login there would
// get past it outside as well.

process.env.GC_DEFAULT_LANGUAGE = 'de';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { AsyncResource } = require('node:async_hooks');
const { world } = require('./helpers/plans');
const web = require('./helpers/webServer');

const ASK = 'Mein neuer Server steht im Heimnetz unter 192.0.2.40. Er soll unter app.example.com aus dem Internet erreichbar sein.';
const OPEN = 'Mach alt.example.com aus dem Internet erreichbar.';
const PASSWORD = 'TestPass123!';
const MAIL = 'kim@example.com';
let w;
let caddy;
let login;
let calls;
let dns;

const serve = (cfg, q) => web.serve(cfg, q, web.fromDb(w.db));
const live = () => JSON.parse(JSON.stringify(caddy.buildCaddyConfig()));
/** What a stranger outside gets: true when it is the page itself. */
const strangerIn = (name) => ['/', '/tief/x', '/route-auth/../'].some((path) => !!serve(w.served(), { via: '203.0.113.99', name, path, method: 'GET' }).target);

before(async () => {
  w = await world();
  w.nics = os.networkInterfaces;
  os.networkInterfaces = () => ({ eth0: [{ family: 'IPv4', address: '203.0.113.5', internal: false }] });
  require('../src/services/domains').resolveHost = async () => ({ v4: [], v6: [] });
  w.gateways.probeGatewayTarget = async (id, host, port) => ({ probed_target: { host, port }, probe_result: w.answers2 });
  caddy = require('../src/services/caddyConfig');
  // deaf: the web server cannot be asked, GateControl gets false and goes on; lost: it has loaded, its answer is lost
  caddy.syncToCaddy = async () => { w.syncs += 1; if (w.onSync) await w.onSync(); if (w.deafSync) return false; w.loaded = live(); if (w.lost && w.lost()) throw new Error('timeout'); return true; };
  w.served = () => (w.bend ? w.bend(JSON.parse(JSON.stringify(w.loaded))) : w.loaded);
  caddy.caddyApi = async () => { if (w.down) throw new Error('down'); return w.served(); };
  login = require('../src/services/assistant/plans/actions/loginGate');
  Object.assign(login.svc, { againMs: 10, againForMs: 60 });
  login.svc.request = async (q) => { calls.push(q); if (w.onCall) await w.onCall(q); return w.deaf ? null : serve(w.served(), q); };
  const tls = require('../src/services/tlsGuard');
  tls.preflight = async () => dns;
});
after(() => { os.networkInterfaces = w.nics; w.close(); });
beforeEach(async () => {
  w.fresh();
  require('../src/services/assistant/setup')._resetForTest();
  require('../src/services/assistant/plans/closing')._resetForTest({ firstMs: 20, maxMs: 40 });
  Object.assign(w, { deafSync: false, lost: null, thrown: false, onSync: null, onCall: null, bend: null, down: false, deaf: false, answers2: true, syncs: 0 });
  calls = [];
  dns = { ok: true, code: 'ok' };
  for (const t of ['service_bundles', 'domains', 'tls_status', 'route_auth', 'route_auth_share_links']) w.db.prepare(`DELETE FROM ${t}`).run();
  w.db.prepare("DELETE FROM routes WHERE domain <> 'fotos.example.com' OR domain IS NULL").run();
  w.db.prepare("INSERT INTO domains (domain, status, gateway_kind, gateway_peer_id, default_external_enabled) VALUES ('example.com', 'verified', 'gateway', ?, 1)").run(w.gateway);
  for (const h of ['app', 'alt']) w.db.prepare("INSERT INTO tls_status (host, state) VALUES (?, 'issued')").run(`${h}.example.com`);
  w.telemetry({ lan_ip: '192.0.2.2', lan_subnets: [{ cidr: '192.0.2.0/24', primary: true }] });
  w.db.prepare("UPDATE users SET role = 'admin', enabled = 1 WHERE id = ?").run(w.adminId);
  license({});
  mail(true);
  require('../src/services/assistant/plans/settings').setStopped(null);
  await w.me.put(`${w.P}/settings`, { perDay: 50 }).expect(200);
  await w.areas({ hosts: 'ask', publish: 'ask' });
  w.alt = w.route('alt.example.com', { gateway: w.gateway });
  w.db.prepare("UPDATE routes SET target_lan_host = '192.0.2.50', target_lan_port = 80 WHERE id = ?").run(w.alt);
  w.loaded = live();
});
function license(x) { require('../src/services/license')._overrideForTest({ vpn_peers: -1, http_routes: -1, l4_routes: -1, gateway_http_targets: -1, gateway_peers: -1, gateway_pool_failover: true, route_auth: true, ...x }); }
function mail(on) { for (const [k, v] of [['smtp_host', 'mail.example.com'], ['smtp_port', '587'], ['smtp_from', 'gc@example.com']]) w.settings.set(k, on ? v : ''); }

const url = (run) => `${w.A}/runs/${run.id}/setup`;
const card = async (run) => (await w.me.get(url(run)).expect(200)).body.setup;
const good = { domain: 'app.example.com', address: '192.0.2.40', port: '8080', access: 'login', email: MAIL };
const askNew = () => w.ask(ASK, [{ name: 'ask_setup', args: { template: 'server_web', domain: '[Domain-1]', address: '[Adresse-intern-1]' } }]);
const askOld = (q = OPEN) => w.ask(q, [{ name: 'ask_setup', args: { template: 'web_publish', domain: '[Domain-1]' } }]);
const submit = (run, values) => w.me.post(`${url(run)}/plan`, { values });
const planOf = async (r) => { assert.equal(r.status, 201, JSON.stringify(r.body)); return w.plan(r.body.planId); };
const again = () => require('../src/services/assistant/setup')._resetForTest(); // looks per minute
const makeNew = async (x) => { again(); return planOf(await submit(await askNew(), { ...good, ...x })); };
const makeOld = async (x) => { again(); return planOf(await submit(await askOld(), { domain: 'alt.example.com', email: MAIL, ...x })); };
const approve = async (p) => {
  await w.me.post(`${w.P}/${p.id}/confirm`, { digest: p.digest, for: 'approve' }).expect(200);
  await w.approve(p, 1, w.me, { confirmation: { password: PASSWORD } }).expect(202);
};
const go = async (p) => { await approve(p); return w.rest(p.id); };
const undo = async (p) => { await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202); return w.rest(p.id); };
const route = (d) => w.db.prepare('SELECT * FROM routes WHERE domain = ?').get(d);
const auth = (d) => w.db.prepare('SELECT ra.* FROM route_auth ra JOIN routes r ON r.id = ra.route_id WHERE r.domain = ?').get(d);
const kinds = [['a new one', makeNew, 'app.example.com'], ['one that is there', makeOld, 'alt.example.com']];
/** Closed or behind its login, whatever else happened. */
const safe = (d, why) => { w.bend = null; w.loaded = live(); assert.equal(strangerIn(d), false, why); const r = route(d); assert.ok(!r || r.external_enabled === 0 || auth(d), why); };

describe('the card', () => {
  it('offers „mit Anmeldung“ only when everything for it is there, and says why not', async () => {
    const run = await askNew();
    const c = await card(run);
    assert.deepEqual([c.access.map((x) => x.id), c.loginOff, c.values.access, c.later], [['vpn', 'login'], null, 'vpn', []]);
    for (const [code, fn, back] of [['area_off', () => w.areas({ publish: 'off' }), () => w.areas({ publish: 'ask' })], ['mail', () => mail(false), () => mail(true)], ['license', () => license({ route_auth: false }), () => license({})]]) {
      await fn();
      const x = await card(run);
      assert.deepEqual([x.access.map((y) => y.id), x.loginOff.code], [['vpn'], code]);
      assert.ok(x.loginOff.text.length > 20);
      assert.deepEqual([(await submit(run, good).expect(422)).body.field, count()], ['access', 0], code);
      await back();
    }
  });
  const count = () => w.db.prepare('SELECT COUNT(*) AS n FROM assistant_plans').get().n;

  it('the address for the code: never from the conversation, always checked, never to the model', async () => {
    const run = await w.ask(`${ASK} Der Code an ${MAIL}.`, [{ name: 'ask_setup', args: { template: 'server_web', domain: '[Domain-1]' } }]);
    assert.equal((await card(run)).values.email, '');
    for (const email of ['', 'kim', 'kim@', 'a b@example.com', 'kim@example.com\r\nBcc: x@example.com', 'kim\u202e@example.com', `${'x'.repeat(250)}@example.com`, 'a@example.com,b@example.com']) assert.equal((await submit(run, { ...good, email }).expect(422)).body.field, 'email', JSON.stringify(email));
    const p = await planOf(await submit(run, { ...good, email: 'geheim@example.com' }));
    await w.ask('Wie weit ist es?', null, { extra: { conversationId: run.conversationId } });
    assert.ok(!w.stub.wire().includes('geheim'));
    assert.match(p.steps[0].after.text, /Anmeldung mit Code an geheim@example\.com\./);
  });

  it('an address that is there: the template is there with its own area alone, and asks for two things', async () => {
    await w.areas({ hosts: 'off' });
    const run = await askOld();
    const c = await card(run);
    assert.deepEqual([c.template, c.values.domain, c.access, c.existing, c.blocked, c.remote], ['web_publish', 'alt.example.com', [], { keeps: false }, null, null]);
    const tool = w.stub.calls[0].body.tools.find((t) => t.name === 'ask_setup');
    assert.deepEqual(tool.input_schema.properties.template.enum, ['web_publish']);
    await w.me.post(`${url(run)}/ports`, { domain: 'alt.example.com', address: '192.0.2.50' }).expect(400);
    await w.areas({ hosts: 'ask', publish: 'off' });
    assert.equal((await card(run)).blocked.code, 'area_off');
    await submit(run, { domain: 'alt.example.com', email: MAIL }).expect(409);
  });
});

describe('from the card to the internet and back', () => {
  it('a new one: closed, login, checked, open, checked; taken back closes first', async () => {
    const p = await makeNew();
    assert.deepEqual(p.steps.map((s) => [s.action, s.area, s.risk]), [['host_create_login', 'publish', 'medium']]);
    assert.equal(p.confirm.approve, true);
    assert.match(p.steps[0].warnings[0].text, /danach aus dem Internet erreichbar/);
    assert.equal(p.steps[0].publishes, 'app.example.com', 'for „Bist du es?“');
    const states = [];
    w.onCall = () => { const r = route('app.example.com'); states.push([r.external_enabled, !!auth('app.example.com')]); };
    const q = await go(p);
    assert.deepEqual([q.state, q.result.code, q.steps[0].confirmed, q.steps[0].link], ['done', 'done', true, 'https://app.example.com/'], JSON.stringify(q.steps[0].result));
    assert.deepEqual([...new Set(states.map(String))], ['0,true', '1,true'], 'looked at while closed, and again when open, never without a login');
    assert.deepEqual([...new Set(calls.map((c) => `${c.via} ${c.method}`))].sort(), ['10.8.0.1 GET', '10.8.0.1 POST', '127.0.0.1 GET', '127.0.0.1 POST']);
    const a = auth('app.example.com');
    assert.deepEqual([a.auth_type, a.email, a.app_login, a.two_factor_enabled, route('app.example.com').external_enabled], ['email_code', MAIL, 0, 0, 1]);
    assert.equal(strangerIn('app.example.com'), false);
    const order = [];
    w.onSync = () => { const r = route('app.example.com'); order.push(r ? `${r.external_enabled}${auth('app.example.com') ? 'a' : '-'}` : 'gone'); };
    const back = await undo(q);
    assert.deepEqual([back.result.code, route('app.example.com'), w.db.prepare('SELECT COUNT(*) AS n FROM route_auth').get().n], ['undone', undefined, 0]);
    assert.equal(order[0], '0a', 'closed first');
  });

  it('one that is there: open with a new login; back: only in the VPN, without it', async () => {
    const before = route('alt.example.com');
    const p = await makeOld();
    assert.deepEqual([p.steps[0].before.text, p.steps[0].after.text], ['Nur für Geräte im VPN, ohne Anmeldung von GateControl', `Aus dem Internet erreichbar, Anmeldung mit Code an ${MAIL}`]);
    assert.deepEqual(p.steps[0].warnings.map((x) => x.code), ['publish', 'publish_vpn_too', 'publish_apps']);
    const q = await go(p);
    assert.deepEqual([q.state, route('alt.example.com').external_enabled, auth('alt.example.com').email], ['done', 1, MAIL], JSON.stringify(q.steps[0].result));
    const order = [];
    w.onSync = () => order.push([route('alt.example.com').external_enabled, !!auth('alt.example.com')]);
    assert.equal((await undo(q)).result.code, 'undone');
    assert.deepEqual([...new Set(order.map(String))], ['0,true', '0,false'], 'closed before the login goes');
    const now = route('alt.example.com');
    assert.deepEqual([now.external_enabled, auth('alt.example.com'), now.target_lan_host], [before.external_enabled, undefined, before.target_lan_host]);
  });

  it('one with a login keeps exactly that, also when taken back', async () => {
    await require('../src/services/routeAuth').createOrUpdateAuth(w.alt, { auth_type: 'email_password', email: 'alt@example.com', password: 'Ein-Kennwort-1!' });
    w.loaded = live();
    const run = await askOld();
    assert.deepEqual((await card(run)).existing, { keeps: true });
    const p = await planOf(await submit(run, { domain: 'alt.example.com', email: 'fremd@example.com' }));
    assert.match(p.steps[0].after.text, /bleibt dieselbe \(E-Mail und Passwort\)/);
    const mine = auth('alt.example.com');
    const q = await go(p);
    assert.deepEqual([q.state, route('alt.example.com').external_enabled], ['done', 1]);
    await undo(q);
    assert.deepEqual([route('alt.example.com').external_enabled, auth('alt.example.com')], [0, mine]);
  });

  it('nothing answers on the port: open and guarded, said, checked again', async () => {
    w.answers2 = false;
    const q = await go(await makeNew());
    assert.deepEqual([q.state, q.steps[0].open, q.can.recheck, q.steps[0].link], ['done', 'publish_port', true, null]);
    assert.match(q.result.help.text, /Starte das Programm/);
    w.answers2 = true;
    assert.equal((await w.me.post(`${w.P}/${q.id}/recheck`).expect(200)).body.plan.steps[0].confirmed, true);
  });

  it('the only gateway is offline: said in the plan and at the end, never „alles geprüft“; asked again it is found even before it reported back', async () => {
    const was = w.gateways.probeGatewayTarget;
    const net = { lan_ip: '192.0.2.2', lan_subnets: [{ cidr: '192.0.2.0/24', primary: true }] };
    try {
      for (const make of [makeOld, makeNew]) {
        w.telemetry(net, 0);
        w.gateways.probeGatewayTarget = async () => null;
        const p = await make();
        assert.ok(p.steps[0].warnings.some((x) => x.code === 'host_port_unknown'), JSON.stringify(p.steps[0].warnings));
        const q = await go(p);
        assert.deepEqual([q.state, q.steps[0].open, q.steps[0].confirmed, q.can.recheck], ['done', 'publish_gateway', false, true]);
        assert.match(q.steps[0].result.text, /Das Gateway Zuhause ist nicht erreichbar/);
        assert.doesNotMatch(JSON.stringify(q.result), /Starte das Programm|Alles erledigt und geprüft/);
        assert.match(q.result.help.text, /ob das Gateway Strom und Internet hat/);
        w.gateways.probeGatewayTarget = was;
        assert.equal((await w.me.post(`${w.P}/${q.id}/recheck`).expect(200)).body.plan.steps[0].confirmed, true);
      }
    } finally { w.gateways.probeGatewayTarget = was; w.telemetry(net); }
  });

  it('one that is there and nothing answers behind it: said as well', async () => {
    w.answers2 = false;
    const p = await makeOld();
    assert.ok(p.steps[0].warnings.some((x) => x.code === 'host_port_silent'));
    assert.equal((await go(p)).steps[0].open, 'publish_port');
  });

  it('the log keeps the address only masked, a notice neither', async () => {
    const q = await go(await makeNew({ email: 'geheim@example.com' }));
    await undo(q);
    const rows = JSON.stringify([w.db.prepare('SELECT message, details FROM activity_log').all(), w.db.prepare('SELECT * FROM notifications').all()]);
    assert.deepEqual([...new Set(rows.match(/[\w*.-]+@example\.com/g))].filter((x) => x.startsWith('g')), ['g***@example.com']);
  });
});

describe('what cannot be opened', () => {
  const no = async (reason, prepare, values = { domain: 'alt.example.com', email: MAIL }) => {
    await prepare();
    const b = (await submit(await askOld(), values).expect(422)).body;
    assert.equal(b.reason || b.field, reason, JSON.stringify(b));
    if (b.message) assert.ok(b.helps.length > 10 && !/assistant\./.test(b.error + b.helps), JSON.stringify(b));
  };
  const set = (sql) => () => w.db.prepare(`UPDATE routes SET ${sql} WHERE id = ?`).run(w.alt);
  for (const [reason, sql] of [['publish_acl', 'acl_enabled = 1'], ['publish_basic', "basic_auth_enabled = 1, basic_auth_user = 'x', basic_auth_password_hash = 'y'"], ['already', 'external_enabled = 1'], ['publish_off', 'enabled = 0'],
    ['publish_plain', 'https_enabled = 0'], ['route_managed', "managed_by = 'con10er'"], ['publish_kind', "route_type = 'l4', l4_protocol = 'tcp', l4_listen_port = '2222', l4_tls_mode = 'none'"]]) it(reason, () => no(reason, set(sql)));
  it('publish_share', () => no('publish_share', () => w.db.prepare("INSERT INTO route_auth (route_id, auth_type) VALUES (?, 'share')").run(w.alt)));
  it('publish_none', () => no('publish_none', () => {}, { domain: 'nirgends.example.com', email: MAIL }));
  it('publish_dns, also for a name of the home network', async () => { await no('publish_dns', () => { dns = { ok: false, code: 'wrong' }; }); await no('publish_dns', () => { dns = { ok: true, code: 'not_public' }; }); });
  it('publish_mail', () => no('publish_mail', () => mail(false)));
  it('GateControl itself', async () => {
    const config = require('../config/default');
    const was = config.app.baseUrl;
    config.app.baseUrl = 'https://alt.example.com';
    try { await no('publish_own', () => {}); } finally { config.app.baseUrl = was; }
  });
  it('a new one without a DNS entry: only in the VPN, not from outside', async () => {
    dns = { ok: false, code: 'wrong' };
    const run = await askNew();
    assert.equal((await submit(run, good).expect(422)).body.reason, 'publish_dns');
    await submit(run, { ...good, access: 'vpn' }).expect(201);
  });
});

describe('never open without a login', () => {
  const proxy = (cfg, name) => { const s = Object.values(cfg.apps.http.servers)[0]; const r = s.routes.find((x) => x.match && x.match.some((m) => m.host && m.host.includes(name)) && x.handle[0].handler === 'subroute'); return { s, r, inner: r && r.handle[0].routes }; };
  // configurations a web server must not run; each one must keep the address closed
  const bad = {
    'a second way without the question': (c, d) => { const { s, r } = proxy(c, d); if (r) s.routes.unshift({ match: [{ host: [d], path: ['/api/*'] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '10.8.0.2:8080' }] }] }); },
    'a way for everybody before it': (c, d) => { const { s, r } = proxy(c, d); if (r) s.routes.unshift({ handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '10.8.0.2:8080' }] }], match: [{ path: ['/x'] }] }); },
    'the question behind the target': (c, d) => { const { inner } = proxy(c, d); if (inner) inner[1].handle.push(inner[1].handle.shift()); },
    'the question for another name': (c, d) => { const { inner } = proxy(c, d); if (inner) inner[1].handle[0].headers.request.set['X-Route-Domain'] = ['fotos.example.com']; },
    'an answer that lets a refusal through': (c, d) => { const { inner } = proxy(c, d); if (inner) inner[1].handle[0].handle_response[0].match.status_code = [2, 4]; },
    'an answer without a redirect': (c, d) => { const { inner } = proxy(c, d); if (inner) inner[1].handle[0].handle_response.pop(); },
    'something unknown before the question': (c, d) => { const { inner } = proxy(c, d); if (inner) inner[1].handle.unshift({ handler: 'file_server' }); },
    'more than the login page beside it': (c, d) => { const { inner } = proxy(c, d); if (inner) inner[0].match[0].path.push('/api/*'); },
    'an entry below HTTP by the same name': (c, d) => { c.apps.layer4 = { servers: { x: { listen: [':443'], routes: [{ match: [{ tls: { sni: [d] } }], handle: [] }] } } }; },
    'an entry below HTTP for every name': (c) => { c.apps.layer4 = { servers: { x: { listen: ['tcp/:443'], routes: [{ handle: [] }] } } }; },
  };
  for (const [name, make, d] of kinds) {
    it(`${name}: configurations that let somebody through`, async () => {
      for (const [what, fn] of Object.entries(bad)) {
        w.db.prepare('DELETE FROM service_bundles').run();
        const p = await make();
        let opened = false;
        w.onSync = () => { const r = route(d); if (r && r.external_enabled) opened = true; };
        w.bend = (c) => { fn(c, d); return c; };
        const q = await go(p);
        assert.deepEqual([q.state, q.steps[0].state], ['failed', 'rolled_back'], `${what}: ${JSON.stringify(q.steps[0].result)}`);
        assert.equal(opened, false, what);
        w.onSync = null;
        safe(d, what);
      }
    });

    it(`${name}: nobody can say whether it holds: it stays closed`, async () => {
      for (const [what, fn] of [['no answer', () => { w.deaf = true; }], ['no configuration', () => { w.down = true; }], ['the certificate does not come', () => w.db.prepare("UPDATE tls_status SET state = 'failed' WHERE host = ?").run(d)],
        ['the web server refuses', () => { w.onSync = () => { if (auth(d) && !w.thrown) { w.thrown = true; throw new Error('no'); } }; }]]) {
        Object.assign(w, { deaf: false, down: false, onSync: null, thrown: false });
        w.db.prepare("UPDATE tls_status SET state = 'issued'").run();
        const p = await make();
        fn();
        const q = await go(p);
        assert.equal(q.state, 'failed', `${what} ${JSON.stringify(q)}`);
        assert.ok(!route(d) || route(d).external_enabled === 0, what);
        safe(d, what);
      }
    });

    it(`${name}: open, and then it does not hold: closed at once`, async () => {
      const p = await make();
      w.bend = (c) => { if (route(d) && route(d).external_enabled) bad['a second way without the question'](c, d); return c; };
      const q = await go(p);
      assert.deepEqual([q.state, q.steps[0].state], ['failed', 'rolled_back'], JSON.stringify(q.steps[0].result));
      assert.match(q.steps[0].result.text, /wieder geschlossen/);
      safe(d);
    });

    it(`${name}: somebody takes the login away or changes it right before it opens`, async () => {
      for (const sql of ['DELETE FROM route_auth', "UPDATE route_auth SET email = 'fremd@example.com'", "UPDATE route_auth SET auth_type = 'share'", 'UPDATE routes SET basic_auth_enabled = 1']) {
        const p = await make();
        let n = 0;
        let done = false;
        // with the very last look before it opens
        w.onCall = () => { n += 1; if (n === 6) { w.db.prepare(sql).run(); done = true; } };
        let opened = false;
        w.onSync = () => { if (route(d) && route(d).external_enabled) opened = true; };
        const q = await go(p);
        assert.ok(done && !opened, sql);
        assert.notEqual(q.state, 'done', sql);
        w.onCall = null; w.onSync = null;
        assert.ok(!route(d) || route(d).external_enabled === 0, sql);
        w.db.prepare('UPDATE routes SET basic_auth_enabled = 0').run();
        w.db.prepare('DELETE FROM route_auth').run();
        w.db.prepare('DELETE FROM service_bundles').run();
        w.db.prepare("DELETE FROM routes WHERE domain = 'app.example.com'").run();
      }
    });

    it(`${name}: stopped, switched off, no administrator, before every look: closed`, async () => {
      const outs = { stop: () => w.me.post(`${w.P}/stop-all`).expect(200), publish: () => w.areas({ publish: 'off' }), role: () => w.db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(w.adminId) };
      for (const [what, out] of Object.entries(outs)) for (const at of [1, 6]) {
        const p = await make();
        let n = 0;
        let was = false;
        w.onCall = async () => { n += 1; if (n === at) { was = true; await out(); } };
        await approve(p);
        for (let i = 0; i < 1000 && w.store.LIVE.includes(w.store.plan(p.id).state); i++) await w.sleep(5);
        await w.sleep(60);
        assert.ok(was, what);
        w.onCall = null;
        assert.ok(!route(d) || route(d).external_enabled === 0, `${what} at ${at}`);
        safe(d, `${what} at ${at}`);
        w.db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(w.adminId);
        require('../src/services/assistant/plans/settings').setStopped(null);
        await w.areas({ hosts: 'ask', publish: 'ask' });
        w.db.prepare('DELETE FROM route_auth').run();
        w.db.prepare('DELETE FROM service_bundles').run();
        w.db.prepare("DELETE FROM routes WHERE domain = 'app.example.com'").run();
      }
    });

    it(`${name}: the server ends in the middle: closed or guarded, and it can be taken back`, async () => {
      const p = await make();
      let reached;
      const at = new Promise((r) => { reached = r; });
      w.onCall = () => { reached(); return new Promise(() => {}); };
      await approve(p);
      await at;
      w.onCall = null;
      require('../src/services/routeHold')._resetForTest(); // only in memory: the server is another one now
      w.runner.settleInterrupted(w.store.plan(p.id));
      const q = await w.plan(p.id);
      assert.deepEqual([q.state, q.can.undo, route(d).external_enabled], ['interrupted', true, 0], JSON.stringify(q));
      safe(d);
      const back = await undo(q);
      assert.equal(back.result.code, 'undone');
      assert.equal(auth(d), undefined);
    });
  }

  it('checked again later, the login is gone: closed, and a person has to look', async () => {
    w.answers2 = false;
    const q = await go(await makeNew());
    assert.equal(q.can.recheck, true);
    w.bend = (c) => { if (route('app.example.com').external_enabled) bad['the question for another name'](c, 'app.example.com'); return c; };
    const r = (await w.me.post(`${w.P}/${q.id}/recheck`).expect(200)).body.plan;
    assert.deepEqual([r.state, r.steps[0].state, route('app.example.com').external_enabled], ['needs_attention', 'attention', 0]);
  });

  it('two routes of the same name: /route-auth/verify could meet the wrong one', async () => {
    const p = await makeOld();
    w.route('ALT.example.com', { gateway: w.gateway });
    const q = await go(p);
    assert.equal(q.state, 'failed');
    safe('alt.example.com');
  });

  it('the real question of the web server: refused without a session, also for a name that has no login at all', async () => {
    const ask = async (d) => (await require('supertest')(w.app).get('/route-auth/verify').set('X-Route-Domain', d)).status;
    assert.equal(await ask('alt.example.com'), 401);
    const q = await go(await makeOld());
    assert.equal(await ask('alt.example.com'), 401);
    await undo(q);
    assert.equal(await ask('alt.example.com'), 401);
  });
});

describe('what the security review found', () => {
  // a person comes from outside, not from inside the running step (supertest would start its server in there)
  const outside = new AsyncResource('person');
  const person = (fn) => outside.runInAsyncScope(() => Promise.resolve(fn()).then((x) => x));
  const byHand = (method, path, body) => w.me.agent[method](`/api/v1/routes/${path}`).set('X-CSRF-Token', w.me.csrf).send(body);
  const gone = () => { w.deafSync = true; w.down = true; };
  const back = () => { w.deafSync = false; w.down = false; };

  for (const [name, make, d] of kinds) {
    it(`R1: ${name}: taken back while the web server cannot be asked: the login stays, and it is said`, async () => {
      for (const [what, fn] of [['neither loads nor answers', gone], ['does not load', () => { w.deafSync = true; }], ['loads, but nobody can look', () => { w.down = true; }]]) {
        const q = await go(await make());
        assert.equal(q.state, 'done');
        fn();
        const r = await undo(q);
        assert.equal(r.state, 'needs_attention', `${what}: ${JSON.stringify(r.result)}`);
        assert.match(r.steps[0].result.text, /Noch nicht sicher geschlossen/, what);
        assert.ok(auth(d), `${what}: the login is still there`);
        assert.equal(strangerIn(d), false, what);
        // GateControl still catches up on closing it: the next round starts after that, not in the middle
        const { id } = route(d);
        back();
        for (let i = 0; i < 1000 && require('../src/services/routeHold').isClosing(id); i++) await w.sleep(5);
        w.db.prepare('DELETE FROM route_auth').run();
        w.db.prepare('DELETE FROM service_bundles').run();
        w.db.prepare("DELETE FROM routes WHERE domain = 'app.example.com'").run();
        w.db.prepare('UPDATE routes SET external_enabled = 0').run();
        w.loaded = live();
      }
    });

    it(`R1: ${name}: the look after opening fails, and then the web server is gone: not „closed again“`, async () => {
      const p = await make();
      w.bend = (c) => { if (route(d) && route(d).external_enabled) { gone(); w.bend = null; bad2(c, d); } return c; };
      const q = await go(p);
      assert.equal(q.state, 'needs_attention', JSON.stringify(q.steps[0].result));
      assert.match(q.steps[0].result.text, /Noch nicht sicher geschlossen/);
      assert.ok(auth(d));
    });

    it(`R3: ${name}: it was loaded and only the answer got lost: closed again, seen to be`, async () => {
      const p = await make();
      let once = true;
      w.lost = () => { if (once && route(d) && route(d).external_enabled) { once = false; return true; } return false; };
      const q = await go(p);
      assert.equal(q.state, 'failed', JSON.stringify(q.steps[0]));
      assert.equal(strangerIn(d), false, 'what runs is closed, not only the database');
      assert.equal(auth(d), undefined);
    });
  }
  const bad2 = (c, d) => Object.values(c.apps.http.servers)[0].routes.unshift({ match: [{ host: [d], path: ['/api/*'] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '10.8.0.2:8080' }] }] });

  it('R3: with a login of its own, and the web server gone: a person has to look', async () => {
    await require('../src/services/routeAuth').createOrUpdateAuth(w.alt, { auth_type: 'email_code', email: 'alt@example.com' });
    w.loaded = live();
    const p = await makeOld();
    w.lost = () => { if (route('alt.example.com').external_enabled) { gone(); return true; } return false; };
    const q = await go(p);
    assert.deepEqual([q.state, q.steps[0].state], ['needs_attention', 'attention'], JSON.stringify(q.steps[0].result));
    assert.match(q.steps[0].result.text, /Noch nicht sicher geschlossen/);
  });

  const later = async (fn, what) => { for (let i = 0; i < 600; i++) { if (await fn()) return; await w.sleep(10); } throw new Error(`never: ${what}`); };
  const noticed = () => w.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE event_type = 'assistant_plan_closed'").get().n;
  const entry = async (d) => { const z = (await w.me.get('/api/v1/zones').expect(200)).body; let hit = null; JSON.stringify(z, (k, v) => { if (v && v.domain === d && v.external_enabled !== undefined && v.route_type) hit = v; return v; }); return hit; };
  for (const [name, make, d] of kinds) {
    it(`S1: ${name}: not seen to be closed: tried on until it is, then taken back to the end, and told`, async () => {
      const q = await go(await make());
      gone();
      const a = await undo(q);
      assert.deepEqual([a.state, route(d).external_enabled, !!auth(d)], ['needs_attention', 0, true]);
      assert.equal(!!(await entry(d)).closing, true, 'the list does not just say „nur im VPN“');
      await w.sleep(150);
      assert.equal(serve(w.loaded, { via: '203.0.113.99', name: d, path: '/' }).status, 302, 'what runs still is open, with its login');
      assert.equal(noticed(), 0);
      back();
      await later(async () => (await w.plan(q.id)).state !== 'needs_attention', 'closed');
      const p = await w.plan(q.id);
      assert.deepEqual([p.state, p.result.code, p.steps[0].state, auth(d)], ['done', 'undone', 'undone', undefined], JSON.stringify(p.steps[0]));
      assert.match(p.steps[0].result.text, /Inzwischen sicher geschlossen/);
      assert.equal(serve(w.loaded, { via: '203.0.113.99', name: d, path: '/' }).location, '');
      const e = await entry(d);
      assert.ok(d === 'app.example.com' ? !e : e && !e.closing);
      assert.equal(noticed(), 1);
      assert.ok(!/example/.test(JSON.stringify(w.db.prepare("SELECT title, body FROM notifications WHERE event_type = 'assistant_plan_closed'").all())));
    });
  }

  it('S1: opening failed and could not be undone: tried on as well, the plan ends as failed', async () => {
    const p = await makeOld();
    let once = true;
    w.lost = () => { if (once && route('alt.example.com').external_enabled) { once = false; gone(); return true; } return false; };
    const q = await go(p);
    assert.deepEqual([q.state, route('alt.example.com').external_enabled], ['needs_attention', 0], 'the next reload of anybody closes, it does not open again');
    back();
    await later(async () => (await w.plan(q.id)).state === 'failed', 'closed');
    assert.deepEqual([(await w.plan(q.id)).steps[0].state, auth('alt.example.com')], ['rolled_back', undefined]);
  });

  it('S1: a login that stays, taken back while nobody can look: not „zurückgenommen“', async () => {
    await require('../src/services/routeAuth').createOrUpdateAuth(w.alt, { auth_type: 'email_code', email: 'alt@example.com' });
    w.loaded = live();
    const q = await go(await makeOld());
    gone();
    assert.equal((await undo(q)).state, 'needs_attention');
    back();
    await later(async () => (await w.plan(q.id)).state === 'done', 'closed');
    assert.equal(auth('alt.example.com').email, 'alt@example.com');
  });

  it('S1: a person has opened it again: left alone; changed something else: closed, and the rest stays', async () => {
    const q = await go(await makeOld());
    gone();
    await undo(q);
    w.db.prepare('UPDATE routes SET external_enabled = 1 WHERE id = ?').run(w.alt);
    back();
    await later(async () => !/Noch nicht sicher/.test((await w.plan(q.id)).steps[0].result.text), 'given up');
    assert.deepEqual([route('alt.example.com').external_enabled, !!auth('alt.example.com')], [1, true]);
    w.db.prepare('UPDATE routes SET external_enabled = 0 WHERE id = ?').run(w.alt);
    w.db.prepare('DELETE FROM route_auth').run();
    w.loaded = live();
    const r = await go(await makeOld());
    gone();
    await undo(r);
    w.db.prepare("UPDATE route_auth SET email = 'neu@example.com'").run();
    back();
    await later(async () => /Inzwischen sicher geschlossen/.test((await w.plan(r.id)).steps[0].result.text), 'closed');
    assert.equal(auth('alt.example.com').email, 'neu@example.com', 'what somebody set since is not deleted');
    assert.equal(serve(w.loaded, { via: '203.0.113.99', name: 'alt.example.com', path: '/' }).status, 404);
  });

  it('S1: a restart goes on with it; a restored backup does not', async () => {
    const closing = require('../src/services/assistant/plans/closing');
    const q = await go(await makeOld());
    gone();
    await undo(q);
    closing.halt();
    back();
    await w.sleep(120);
    assert.equal((await w.plan(q.id)).state, 'needs_attention');
    closing.start();
    await later(async () => (await w.plan(q.id)).state === 'done', 'closed');
    const r = await go(await makeOld());
    gone();
    await undo(r);
    closing.halt();
    w.store.forgetNumbers();
    back();
    closing.start();
    await w.sleep(120);
    assert.equal((await w.plan(r.id)).state, 'needs_attention', 'its number means another route now');
  });

  it('S1: while it is not closed for sure there is no new plan for it', async () => {
    const q = await go(await makeOld());
    gone();
    await undo(q);
    again();
    assert.equal((await submit(await askOld(), { domain: 'alt.example.com', email: MAIL })).status, 422);
  });

  it('S1: the advice „nur im VPN“ by hand reaches the web server also when nothing is to change', async () => {
    const n = w.syncs;
    await byHand('post', 'bulk', { ids: [w.alt], set: { external_enabled: false } }).expect(200);
    assert.ok(w.syncs > n);
    gone();
    const r = await byHand('post', 'bulk', { ids: [w.alt], set: { external_enabled: false } }).expect(200);
    assert.equal(r.body.web_server, 'pending', 'stored, and said that it is not there yet');
    back();
  });

  it('S2: taking back while it is being checked: refused before anything moves, and possible after', async () => {
    w.answers2 = false;
    const q = await go(await makeNew());
    let hold;
    const at = new Promise((r2) => { hold = r2; });
    const free = [];
    w.onCall = () => { hold(); return new Promise((r2) => { free.push(r2); }); };
    const checking = w.me.post(`${w.P}/${q.id}/recheck`).then((x) => x);
    await at;
    const r = await w.me.post(`${w.P}/${q.id}/undo`, { digest: q.digest });
    assert.deepEqual([r.status, r.body.code], [409, 'route_busy']);
    const p = await w.plan(q.id);
    assert.deepEqual([p.state, p.can.undo], ['done', true]);
    w.onCall = null;
    free.forEach((f) => f());
    await checking;
    assert.equal((await undo(q)).result.code, 'undone');
  });

  it('S3: hosts and domains are held as well, and a number is a number', async () => {
    const p = await makeNew();
    const said = [];
    const hosts = (m, path, b) => w.me.agent[m](`/api/v1/${path}`).set('X-CSRF-Token', w.me.csrf).send(b);
    let done = false;
    w.onSync = async () => {
      const r = route('app.example.com');
      if (!r || !r.external_enabled || done) return;
      done = true;
      for (const [m, path, b] of [['put', `hosts/${r.bundle_id}`, { aliases: ['zwei'], alias_mode: 'serve' }], ['put', `hosts/${r.bundle_id}`, { subdomain: 'neu' }], ['delete', `hosts/${r.bundle_id}`], ['put', `hosts/${r.bundle_id}/toggle`, { enabled: false }],
        ['put', `domains/${w.db.prepare("SELECT id FROM domains WHERE domain = 'example.com'").get().id}/defaults`, { hsts_default: { enabled: true, max_age: 31536000 }, apply_hsts_to_existing: true }], ['post', 'routes/batch', { action: 'disable', ids: [r.id] }], ['post', 'routes/bulk', { ids: [r.id], set: { enabled: false } }]]) {
        const x = await person(() => hosts(m, path, b));
        said.push([m, path.replace(/\d+/g, 'N'), x.status, x.body.code]);
      }
      for (const id of [`${r.id}.0`, `${r.id}e0`, `0x${r.id.toString(16)}`, `%20${r.id}`, `+${r.id}`]) for (const [m, tail] of [['put', ''], ['put', '/toggle'], ['delete', ''], ['delete', '/auth']]) said.push([m, `${id}${tail}`, (await person(() => hosts(m, `routes/${id}${tail}`, {}))).status, 'route_busy']);
    };
    const q = await go(p);
    assert.equal(q.state, 'done', JSON.stringify([q.steps[0].result, said]));
    assert.deepEqual(said.slice(0, 7).filter((x) => x[2] !== 409 || x[3] !== 'route_busy'), []);
    assert.deepEqual(said.slice(7).filter((x) => x[2] !== 400), []);
    w.onSync = null;
    await undo(q);
  });

  it('S4: the emergency stop ends the wait for the certificate', async () => {
    for (const [, make, d] of kinds) {
      const p = await make();
      w.db.prepare("UPDATE tls_status SET state = 'pending'").run();
      w.times.certMs = 60000;
      try {
        await approve(p);
        await later(() => auth(d), 'login set');
        const t0 = Date.now();
        await w.me.post(`${w.P}/stop-all`).expect(200);
        await later(async () => (await w.plan(p.id)).state !== 'running', 'ended');
        assert.ok(Date.now() - t0 < 5000);
        await later(() => { try { require('../src/services/routeHold').assertFree(route(d) ? route(d).id : 0); return true; } catch { return false; } }, 'free');
      } finally { w.times.certMs = 60; w.db.prepare("UPDATE tls_status SET state = 'issued'").run(); require('../src/services/assistant/plans/settings').setStopped(null); await w.areas({ hosts: 'ask', publish: 'ask' }); }
      assert.ok(!route(d) || route(d).external_enabled === 0);
    }
  });

  it('T2: stopped in the wait: „angehalten, zurückgenommen“, not „neu gestartet“ and not failed', async () => {
    const areas = () => w.areas({ hosts: 'ask', publish: 'ask' });
    for (const [, make, d] of kinds) {
      for (const [how, press, state, code] of [['the emergency stop', () => w.me.post(`${w.P}/stop-all`).expect(200), 'canceled', 'stopped'], ['the area is off', () => w.areas({ publish: 'off' }), 'canceled', 'area_off'], ['„Anhalten“', (p) => w.me.post(`${w.P}/${p.id}/stop`), 'canceled', 'halted_back']]) {
        const p = await make();
        w.db.prepare("UPDATE tls_status SET state = 'pending'").run();
        w.times.certMs = 60000;
        try {
          await approve(p);
          await later(() => auth(d), 'login set');
          await press(p);
          await later(async () => (await w.plan(p.id)).state !== 'running', 'ended');
        } finally { w.times.certMs = 60; w.db.prepare("UPDATE tls_status SET state = 'issued'").run(); require('../src/services/assistant/plans/settings').setStopped(null); await areas(); }
        const q = await w.plan(p.id);
        assert.deepEqual([q.state, q.result.code, q.steps[0].state], [state, code, 'rolled_back'], `${d} ${how}`);
        assert.match(q.steps[0].result.text, /Angehalten.*zurückgenommen/);
        assert.doesNotMatch(JSON.stringify(q.result), /neu gestartet|nicht geklappt|nichts geändert/);
        assert.equal(auth(d), undefined);
      }
    }
  });

  it('T1: another entry for the host, or its way back to the gateway of the domain, waits while it is opened', async () => {
    license({ gateway_tcp_routing: true });
    const p = await makeNew();
    const said = [];
    let done = false;
    w.onSync = async () => {
      const r = route('app.example.com');
      if (!r || !r.external_enabled || done) return;
      done = true;
      w.db.prepare('UPDATE service_bundles SET gateway_override = 1 WHERE id = ?').run(r.bundle_id);
      const send = (m, path, b) => person(() => w.me.agent[m](`/api/v1/hosts/${r.bundle_id}/${path}`).set('X-CSRF-Token', w.me.csrf).send(b));
      for (const x of [await send('post', 'entries', { type: 'tcp', target_port: 22, listen_port: '2222' }), await send('put', 'gateway-override', { override: false })]) said.push([x.status, x.body.code]);
      w.db.prepare('UPDATE service_bundles SET gateway_override = 0 WHERE id = ?').run(r.bundle_id);
    };
    const q = await go(p);
    assert.deepEqual(said, [[409, 'route_busy'], [409, 'route_busy']]);
    assert.equal(q.state, 'done');
  });

  // the entry of a person, past every lock: what is in the database counts
  const byPerson = () => { const r = route('app.example.com'); w.db.prepare("INSERT INTO routes (domain, target_ip, target_port, description, route_type, l4_protocol, l4_listen_port, bundle_id, enabled, external_enabled) VALUES (NULL, '192.0.2.40', 22, 'von Hand', 'l4', 'tcp', '2222', ?, 1, 0)").run(r.bundle_id); };
  const kept = () => w.db.prepare("SELECT COUNT(*) AS n FROM routes WHERE description = 'von Hand'").get().n;
  it('T1: an entry a person made meanwhile is never deleted: the address is closed, the host stays', async () => {
    let done = false;
    w.onSync = () => { const r = route('app.example.com'); if (r && r.external_enabled && !done) { done = true; byPerson(); w.bend = letIn; } };
    const letIn = (cfg) => { for (const s of Object.values(cfg.apps.http.servers)) s.routes.unshift({ match: [{ host: ['app.example.com'] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '10.8.0.2:8080' }] }] }); return cfg; };
    const q = await go(await makeNew());
    w.bend = null;
    assert.deepEqual([q.state, q.steps[0].state, kept()], ['needs_attention', 'attention', 1]);
    assert.match(q.steps[0].result.text, /von Hand.*blieb/);
    assert.deepEqual([route('app.example.com').external_enabled, !!auth('app.example.com')], [0, true]);
  });
  it('T1: nor when it is closed later on', async () => {
    const q = await go(await makeNew());
    gone();
    await undo(q);
    // it was there already when the step took its picture
    byPerson();
    const s0 = w.store.steps(q.id)[0];
    w.store.setStep(q.id, 1, { applied: { ...s0.applied, closing: { ...s0.applied.closing, print: require('../src/services/assistant/plans/actions/webhosts').mark(s0.params) } } });
    back();
    await later(async () => !/Noch nicht sicher/.test((await w.plan(q.id)).steps[0].result.text), 'closed');
    assert.match((await w.plan(q.id)).steps[0].result.text, /Inzwischen sicher geschlossen/);
    assert.deepEqual([kept(), route('app.example.com').external_enabled], [1, 0]);
  });

  it('T1: a request without an answer, as while the web server reloads, is asked again', async () => {
    let n = 0;
    const request = login.svc.request;
    login.svc.request = async (q) => { const r = route('app.example.com'); if (r && r.external_enabled && n < 2) { n += 1; return null; } return request(q); };
    try {
      const q = await go(await makeNew());
      assert.deepEqual([q.state, n], ['done', 2], JSON.stringify(q.steps[0].result));
    } finally { login.svc.request = request; }
  });

  it('T4: trying on holds the route only for the change itself, not while the web server is asked', async () => {
    const hold = require('../src/services/routeHold');
    const outsideHeld = () => outside.runInAsyncScope(() => hold.isHeld(w.alt));
    const q = await go(await makeOld());
    gone();
    await undo(q);
    const seen = [];
    w.onSync = () => { seen.push(outsideHeld()); };
    await later(() => seen.length >= 3, 'tried');
    assert.deepEqual([...new Set(seen)], [false]);
    w.onSync = null;
    back();
    await later(async () => (await w.plan(q.id)).state === 'done', 'closed');
    assert.equal(auth('alt.example.com'), undefined);
  });

  it('S4: written, but not noted before the server ended: it counts as opened', async () => {
    const q = await go(await makeOld());
    const s0 = w.store.steps(q.id)[0];
    const { opened, ...rest } = s0.applied;
    assert.equal(opened, true);
    w.store.setStep(q.id, 1, { applied: rest });
    gone();
    const r = await undo(q);
    assert.equal(r.state, 'needs_attention');
    assert.ok(auth('alt.example.com'));
  });

  it('R2: nobody changes the route or its login by hand while the step is at it', async () => {
    const p = await makeOld();
    const said = [];
    let open = null;
    w.onSync = async () => {
      if (!route('alt.example.com').external_enabled || open) return;
      open = true;
      for (const [m, path, b] of [['delete', '/auth'], ['post', '/auth', { auth_type: 'totp' }], ['post', '/share-links/disable'], ['put', '', { basic_auth_enabled: true, basic_auth_user: 'x', basic_auth_password: 'Ein-Kennwort-1!' }], ['delete', ''], ['put', '/toggle']]) {
        const r = await person(() => byHand(m, `${w.alt}${path}`, b));
        said.push([m, path, r.status, r.body.code]);
      }
      outside.runInAsyncScope(() => assert.throws(() => require('../src/services/routeAuth').deleteAuth(w.alt), (e) => e.code === 'route_busy'));
      assert.equal((await person(() => byHand('get', `${w.alt}/auth`))).status, 200);
    };
    const q = await go(p);
    assert.equal(q.state, 'done', JSON.stringify(q.steps[0].result));
    assert.ok(said.length === 6 && said.every((x) => x[2] === 409 && x[3] === 'route_busy'), JSON.stringify(said));
    w.onSync = null;
    await byHand('delete', `${w.alt}/auth`).expect(200);
  });

  it('R2: free again after a step that failed', async () => {
    const p = await makeOld();
    w.deaf = true;
    assert.equal((await go(p)).state, 'failed');
    await byHand('delete', `${w.alt}/auth`).expect(200);
  });

  it('R5: app login or the length of a session changed since: not taken back over it', async () => {
    for (const sql of ['app_login = 1', 'session_max_age = 1000']) {
      const q = await go(await makeOld());
      w.db.prepare(`UPDATE route_auth SET ${sql}`).run();
      assert.equal((await w.me.post(`${w.P}/${q.id}/undo`, { digest: q.digest }).expect(409)).body.code, 'undo_changed', sql);
      assert.ok(auth('alt.example.com'));
      w.db.prepare('DELETE FROM route_auth').run();
      w.db.prepare('UPDATE routes SET external_enabled = 0 WHERE id = ?').run(w.alt);
    }
  });

  it('R6: sessions still valid at a login that stays are named, with how long', async () => {
    const A = require('../src/services/routeAuth');
    await A.createOrUpdateAuth(w.alt, { auth_type: 'email_code', email: 'alt@example.com' });
    A.createSession(w.alt, 'alt@example.com', '192.0.2.1', 30 * 86400000, false);
    A.createSession(w.alt, 'alt@example.com', '192.0.2.1', 3600000, false);
    A.createSession(w.alt, 'alt@example.com', '192.0.2.1', 3600000, true);
    const x = (await makeOld()).steps[0].warnings.find((y) => y.code === 'publish_sessions');
    assert.ok(x && /2/.test(x.text) && /30/.test(x.text), JSON.stringify(x));
  });

  it('R6: the login was taken away by hand since: taking back says that it is open right now', async () => {
    const q = await go(await makeOld());
    await byHand('delete', `${w.alt}/auth`).expect(200);
    const r = (await w.me.post(`${w.P}/${q.id}/undo`, { digest: q.digest }).expect(409)).body;
    assert.equal(r.code, 'undo_changed');
    assert.match(r.error, /alt\.example\.com.*ohne Anmeldung aus dem Internet erreichbar/);
    // closed by hand since: the usual sentence
    w.db.prepare('UPDATE routes SET external_enabled = 0 WHERE id = ?').run(w.alt);
    assert.doesNotMatch((await w.me.post(`${w.P}/${q.id}/undo`, { digest: q.digest }).expect(409)).body.error, /ohne Anmeldung/);
  });

  it('R6: connections that are open already are named, before and after', async () => {
    const q = await go(await makeOld());
    assert.match(q.steps[0].note.text, /Schon offene Verbindungen/);
    assert.match((await undo(q)).steps[0].result.text, /Schon offene Verbindungen/);
  });
});

describe('never by itself', () => {
  it('neither alone nor proposed, always „Bist du es?“, both areas for a new one', async () => {
    const policy = require('../src/services/assistant/plans/policy');
    const actions = require('../src/services/assistant/plans/actions');
    for (const id of ['host_create_login', 'host_publish']) {
      const a = actions.get(id);
      assert.deepEqual([policy.barred({ action: a, tainted: false }), policy.suggest(a), a.confirm, a.card], ['never_alone', 'action', 'always', true]);
    }
    await w.areas({ hosts: 'off', routes: 'ask' });
    assert.equal(policy.decide({ action: actions.get('host_create_login'), trigger: 'chat', tainted: false, actor: policy.admin(w.adminId) }), 'off');
    const run = await w.ask(OPEN, [{ name: 'propose_plan', args: { steps: [{ action: 'host_publish', route: '[Domain-1]' }] } }]);
    assert.equal(run.planId, null);
    const p = await makeOld();
    assert.equal((await w.approve(p).expect(403)).body.code, 'confirm_required');
  });

  it('the server keeps answering', async (t) => {
    const { maxLag, assertLoopFree } = require('./helpers/loopLag');
    const p = await makeNew();
    let q;
    assertLoopFree(await maxLag(async () => { q = await go(p); }), 'opened', 100, t);
    assertLoopFree(await maxLag(() => undo(q)), 'closed', 100, t);
  });
});
