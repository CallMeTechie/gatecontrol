'use strict';

// World of the plan tests (docs/feature-ki-assistent-plaene.md): a GateControl with a gateway, a device, routes and a DNS
// filter, a made-up AI provider (aiChatStub.js) and the services with an outside world replaced by stubs. Made-up data only.

const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./setup');
const H = require('./notify');
const stubLib = require('./aiChatStub');

const A = '/api/v1/assistant';
const P = `${A}/plans`;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const ALL = { checks: 'ask', backups: 'ask', problems: 'ask', names: 'ask', dns: 'ask', routes: 'ask', zigbee: 'ask' };

async function login(app, name, password) {
  const a = supertest.agent(app);
  const page = await a.get('/login');
  await a.post('/login').type('form').send({ username: name, password, _csrf: page.text.match(/name="_csrf"\s+value="([^"]+)"/)[1] }).expect(302);
  const m = (await a.get('/dashboard')).text.match(/csrfToken:\s*'([^']+)'/);
  return client(a, m ? m[1] : '');
}
function client(agent, csrf) {
  return {
    agent, csrf, get: (u) => agent.get(u), post: (u, b) => agent.post(u).set('X-CSRF-Token', csrf).send(b || {}), put: (u, b) => agent.put(u).set('X-CSRF-Token', csrf).send(b),
  };
}

async function world() {
  const { app, agent } = await setup();
  const w = { app, A, P, ALL, sleep, H, me: client(agent, getCsrf()) };
  w.db = require('../../src/db/connection').getDb();
  w.plans = require('../../src/services/assistant/plans');
  w.store = require('../../src/services/assistant/plans/store');
  w.runner = require('../../src/services/assistant/plans/runner');
  w.assistant = require('../../src/services/assistant');
  w.settings = require('../../src/services/settings');
  w.times = require('../../src/services/assistant/plans/actions/common').TIMES;
  Object.assign(w.times, { selftestMs: 300, dnsMs: 60, certMs: 60, pollMs: 5 });
  w.adminId = w.db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  w.db.prepare("UPDATE users SET display_name = 'Kim Muster' WHERE id = ?").run(w.adminId);
  // the name of this server exists in no DNS, and nobody asks the real one: a slow answer there would be another result (place.js waits 3 s)
  require('../../src/services/domains')._setServerIpsForTest({});
  w.gateways = require('../../src/services/gateways');
  w.gateways.notifyConfigChanged = async () => {};
  w.answers = {};
  w.gatewayCalls = [];
  w.gateways.mgmtCall = async (id, path, body) => { w.gatewayCalls.push({ id, path, body }); const a = w.answers[path]; return typeof a === 'function' ? a(body, id) : (a === undefined ? null : a); };
  w.gateway = (await w.gateways.createGateway({ name: 'Zuhause' })).peer.id;
  w.telemetry = (extra = {}, alive = 1) => w.db.prepare('UPDATE gateway_meta SET last_health = ?, alive = ?, last_seen_at = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: {
    gateway_version: '1.67.0', capabilities: ['platform-check', 'radio', 'radio-stacks', 'radio-diag', 'radio-channel'], hardware: { platform: 'rpi-image' },
    features: { radio: { enabled: true, stack: 'deconz', sticks: [], zigbee: { stack: 'deconz', want: true, service: 'managed', state: 'running', channel: 15 }, ble: { enabled: false, state: 'off' }, thread: { sticks: 0, models: [], otbr: false } } }, ...extra } }), alive, Date.now(), w.gateway);
  w.telemetry();
  w.peer = (name, user = null) => Number(w.db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled, peer_type, user_id) VALUES (?, ?, ?, 1, 'regular', ?)").run(name, `k-${w.n = (w.n || 0) + 1}`, `10.8.0.${100 + w.n}/32`, user).lastInsertRowid);
  w.route = (domain, x = {}) => Number(w.db.prepare('INSERT INTO routes (domain, target_ip, target_port, enabled, route_type, https_enabled, external_enabled, l4_listen_port, l4_protocol, l4_tls_mode, managed_by, target_kind, target_peer_id) VALUES (?, ?, 80, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)')
    .run(domain, '10.8.0.5', x.enabled ?? 1, x.type || 'http', x.external ?? 0, x.port || null, x.type === 'l4' ? 'tcp' : null, x.type === 'l4' ? 'none' : null, x.managed || null, x.gateway ? 'gateway' : 'peer', x.gateway || null).lastInsertRowid);
  w.device = w.peer('Laptop-Alt');
  w.photos = w.route('fotos.example.com', { gateway: w.gateway });
  w.dns = require('../../src/services/homeDns');
  w.dns.setGeneral(w.gateway, { enabled: true });
  w.kids = w.dns.createProfile(w.gateway, { name: 'Kinder', deny: ['alt.example.net'] }).id;
  w.kid = () => w.dns.get(w.gateway).profiles.find((p) => p.id === w.kids);
  w.login = (name, pw) => login(app, name, pw);
  w.makeLogin = async (name, role = 'admin', display = name) => {
    const hash = await require('argon2').hash('OtherPass123!');
    const id = H.makeUser(name, { role });
    w.db.prepare('UPDATE users SET username = ?, password_hash = ?, display_name = ?, self_service_enabled = 1 WHERE id = ?').run(name, hash, display, id);
    return { id, ...(await login(app, name, 'OtherPass123!')) };
  };

  // the provider
  w.stub = await stubLib.start();
  const ai = require('../../src/services/ai');
  ai._testBase.anthropic = `${w.stub.base}/anthropic`;
  await w.me.put('/api/v1/ai/providers/anthropic', { key: 'sk-ant-test-1111-SECRET' }).expect(200);
  await w.me.put(`${A}/settings`, { enabled: true, provider: 'anthropic', model: 'model-b', areas: { people: true } }).expect(200);

  // the web server serves exactly the routes that are on; a test may swap this
  require('../../src/services/caddyConfig').caddyApi = async () => ({ apps: { http: { servers: { srv0: { routes: w.db.prepare("SELECT id FROM routes WHERE enabled = 1 AND route_type = 'http'").all().map((r) => ({ '@id': `gc_route_${r.id}` })) } } } } });

  /** The factors of a person were set up long enough ago to count (services/reauth.js). */
  w.ageFactors = (userId, hours = 25) => {
    w.db.prepare("UPDATE users SET totp_confirmed_at = datetime('now', ?) WHERE id = ? AND totp_enabled = 1").run(`-${hours} hours`, userId);
    w.db.prepare("UPDATE admin_passkeys SET created_at = datetime('now', ?) WHERE user_id = ?").run(`-${hours} hours`, userId);
  };

  w.areas = (areas) => w.me.put(`${P}/settings`, { areas }).expect(200);
  w.settled = async (id, who = w.me) => {
    for (let i = 0; i < 600; i++) { const r = (await who.get(`${A}/runs/${id}`).expect(200)).body.run; if (r.state !== 'running') return r; await sleep(5); }
    throw new Error('run did not end');
  };
  /** The question of a person and what the model makes of it: the calls, then a sentence. → the run */
  w.ask = async (question, calls, { who = w.me, extra = {}, then = { text: 'Bitte ansehen.' } } = {}) => {
    w.stub.script('anthropic', ...(calls ? [{ calls }, then] : [then]));
    const r = await who.post(`${A}/runs`, { question, ...extra }).expect(202);
    return w.settled(r.body.run.id, who);
  };
  /** Ask for a plan with these steps. → the plan */
  w.propose = async (question, steps, opts = {}) => {
    const run = await w.ask(question, [...(opts.before || []), { name: 'propose_plan', args: { steps } }], opts);
    if (!run.planId) throw new Error(`no plan: ${w.lastResult()}`);
    return w.plan(run.planId, opts.who);
  };
  /** What the model heard to its last call. */
  w.lastResult = () => { const c = w.stub.calls[w.stub.calls.length - 1]; const last = c.body.messages.filter((m) => Array.isArray(m.content) && m.content.some((x) => x.type === 'tool_result')).pop(); return last.content.filter((x) => x.type === 'tool_result').pop().content; };
  w.refused = async (question, steps, opts) => { const run = await w.ask(question, [{ name: 'propose_plan', args: { steps } }], opts); if (run.planId) throw new Error('a plan was made'); return w.lastResult(); };
  w.plan = async (id, who = w.me) => (await who.get(`${P}/${id}`).expect(200)).body.plan;
  w.approve = (p, upTo = p.steps.length, who = w.me, extra = {}) => who.post(`${P}/${p.id}/approve`, { digest: p.digest, upTo, ...extra });
  w.rest = async (id, who = w.me) => { for (let i = 0; i < 1500; i++) { const p = await w.plan(id, who); if (p.state !== 'open' && p.state !== 'running') return p; await sleep(5); } throw new Error('plan did not rest'); };
  w.go = async (p, upTo) => { await w.approve(p, upTo).expect(202); return w.rest(p.id); };
  w.fresh = () => {
    w.stub.reset(); w.assistant._resetForTest(); w.gatewayCalls.length = 0; w.answers = {};
    w.db.prepare('DELETE FROM assistant_plans').run(); w.db.prepare('DELETE FROM assistant_conversations').run(); w.db.prepare('DELETE FROM assistant_action_stats').run();
    require('../../src/services/reauth')._resetForTest();
    w.H.clearNotifications();
  };
  w.log = (type) => w.db.prepare('SELECT * FROM activity_log WHERE event_type = ? ORDER BY id DESC LIMIT 1').get(type);
  w.close = () => { w.stub.server.close(); w.assistant.stop(); teardown(); };
  return w;
}

module.exports = { world };
