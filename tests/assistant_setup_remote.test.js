'use strict';

// The second step of „Neuen Server einrichten“: a Linux computer into the remote access, in the same plan
// (docs/feature-ki-assistent-einrichten.md "Paket 2"). The plugin is a real one in a process of its own
// (fixtures/plugins/remote-demo), the code a real one of the core; the computer redeems it over the API of the apps.

process.env.GC_DEFAULT_LANGUAGE = 'de';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const supertest = require('supertest');
const { remotePackage } = require('./helpers/plugins');
const { world } = require('./helpers/plans');

const ASK = 'Mein neuer Debian-Server steht im Heimnetz unter 192.0.2.40. Er soll unter app.example.com erreichbar sein und über den Fernzugriff.';
const PASSWORD = 'TestPass123!';
const PLUGIN = 'gatecontrol-remote';
const ACTION = `${PLUGIN}.linux_device`;
const good = { domain: 'app.example.com', address: '192.0.2.40', port: '8080', access: 'vpn', name: 'webserver', account: 'new', user: '' };
const config = require('../config/default');
const baseUrl = config.app.baseUrl;
let w;
let nics;
let pa;
let ssh;

const running = () => require('../src/services/plugins/runtime').info(PLUGIN).state === 'running';
const install = async () => {
  const r = await w.me.agent.post('/api/v1/plugins/inspect').set('X-CSRF-Token', w.me.csrf).set('Content-Type', 'application/octet-stream').send(remotePackage());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await w.me.post('/api/v1/plugins/install', { token: r.body.token, accept: true }).expect(200);
  for (let i = 0; i < 400 && !running(); i++) await w.sleep(10);
};
const bend = (set) => w.me.post(`/api/v1/plugins/${PLUGIN}/api/assistant`, { set }).expect(200);
const calls = async () => (await w.me.get(`/api/v1/plugins/${PLUGIN}/api/assistantCalls`).expect(200)).body.result;
/** The call `end` tells the plugin afterwards, nobody waits for its answer: here until it has noted it. */
const ended = async (reason) => { for (let i = 0; i < 400; i++) { const c = (await calls()).filter((x) => x.call === 'end' && x.reason === reason); if (c.length) return c; await w.sleep(10); } throw new Error(`the plugin never heard of the end (${reason})`); };

before(async () => {
  w = await world();
  nics = os.networkInterfaces;
  os.networkInterfaces = () => ({ eth0: [{ family: 'IPv4', address: '203.0.113.5', internal: false }] });
  require('../src/services/domains').resolveHost = async () => ({ v4: [], v6: [] });
  w.gateways.probeGatewayTarget = async (id, host, port) => ({ probed_target: { host, port }, probe_result: true });
  const caddy = require('../src/services/caddyConfig');
  caddy.syncToCaddy = async () => {};
  caddy.caddyApi = async () => JSON.parse(JSON.stringify(caddy.buildCaddyConfig()));
  pa = require('../src/services/assistant/plans/actions/plugin');
  pa.svc.ssh = async (ip) => { ssh.asked.push(ip); return ssh.answers; };
  w.runner.times.lookMs = 15;
  await install();
  await w.me.put(`${w.P}/settings`, { perDay: 50 }).expect(200);
});
after(async () => {
  os.networkInterfaces = nics;
  config.app.baseUrl = baseUrl;
  await require('../src/services/plugins').stop();
  w.close();
});
const clear = () => {
  w.db.prepare("DELETE FROM routes WHERE domain <> 'fotos.example.com'").run();
  for (const t of ['service_bundles', 'client_enrollment_codes', 'api_tokens']) w.db.prepare(`DELETE FROM ${t}`).run();
  w.db.prepare("DELETE FROM peers WHERE peer_type <> 'gateway' AND id <> ?").run(w.device);
  w.assistant._resetForTest();
  require('../src/services/assistant/setup')._resetForTest();
};
beforeEach(async () => {
  config.app.baseUrl = 'https://gate.example.com';
  ssh = { asked: [], answers: true };
  w.runner.haltWaiting();
  w.fresh();
  clear();
  require('../src/services/assistant/plans/settings').setStopped(null);
  w.db.prepare('DELETE FROM domains').run();
  w.db.prepare('DELETE FROM tls_status').run();
  w.db.prepare("UPDATE users SET role = 'admin', enabled = 1 WHERE id = ?").run(w.adminId);
  w.db.prepare("INSERT INTO domains (domain, status, gateway_kind, gateway_peer_id) VALUES ('example.com', 'verified', 'gateway', ?)").run(w.gateway);
  w.db.prepare("INSERT INTO tls_status (host, state) VALUES ('app.example.com', 'issued')").run();
  w.telemetry({ lan_ip: '192.0.2.2', lan_subnets: [{ cidr: '192.0.2.0/24', primary: true }] });
  require('../src/services/license')._overrideForTest({ vpn_peers: -1, http_routes: -1, l4_routes: -1, gateway_http_targets: -1, gateway_peers: -1 });
  await w.areas({ hosts: 'ask', remote: 'ask', routes: 'off', checks: 'off' });
  await bend({});
});

const url = (run) => `${w.A}/runs/${run.id}/setup`;
const open = () => w.ask(ASK, [{ name: 'ask_setup', args: { template: 'server_web_remote', domain: '[Domain-1]', address: '[Adresse-intern-1]' } }]);
const card = async (run) => (await w.me.get(url(run)).expect(200)).body.setup;
const submit = (run, x = {}) => w.me.post(`${url(run)}/plan`, { values: { ...good, ...x } });
const make = async (x) => { const run = await open(); const r = await submit(run, x); assert.equal(r.status, 201, JSON.stringify(r.body)); return { run, plan: await w.plan(r.body.planId) }; };
const until = async (id, fn) => { for (let i = 0; i < 800; i++) { const p = await w.plan(id); if (fn(p)) return p; await w.sleep(5); } throw new Error(`not reached: ${JSON.stringify(await w.plan(id))}`); };
const approve = async (p) => {
  await w.me.post(`${w.P}/${p.id}/confirm`, { digest: p.digest, for: 'approve' }).expect(200);
  await w.approve(p, p.steps.length, w.me, { confirmation: { password: PASSWORD } }).expect(202);
};
const rest = async (id) => { for (let i = 0; i < 1000; i++) { const p = w.store.plan(id); if (!w.store.LIVE.includes(p.state) && !w.store.steps(id).some((s) => s.state === 'human')) return w.plan(id); await w.sleep(5); } throw new Error(`did not end: ${JSON.stringify(await w.plan(id))}`); };
/** Approved, step 1 done, waiting for the person. */
const waiting = async (x) => { const { run, plan } = await make(x); await approve(plan); return { run, plan: await until(plan.id, (p) => p.state === 'waiting_human') }; };
const human = (p, extra = {}, who = w.me) => who.post(`${w.P}/${p.id}/human`, { digest: p.digest, ...extra });
const command = async (p) => { const r = await human(p); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
// the form of the line is the matter of agentScript.installer(): here only the code in it, as a computer would send it
const codeOf = (c) => /[0-9A-F]{4}(?:-[0-9A-F]{4}){3}/.exec(c.wget)[0];
/** What the installer is asked for, and that its answer goes on untouched. */
const lines = async (fn) => { const agent = require('../src/services/remote/agentScript'); const was = agent.installer; const asked = []; agent.installer = (a) => { const r = was(a); asked.push({ ...a, line: r }); return r; }; try { await fn(); } finally { agent.installer = was; } return asked; };
const redeem = (code) => supertest(w.app).post('/api/v1/client/enroll').send({ code, hostname: 'webserver', platform: 'linux', clientVersion: '1.1.1' });
const handshake = () => w.db.prepare("UPDATE peers SET latest_handshake = ? WHERE peer_type = 'regular' AND id <> ?").run(Math.floor(Date.now() / 1000) + 1, w.device);
const count = (sql) => w.db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get().n;
const access = () => ({ tokens: count('api_tokens'), on: count(`peers WHERE peer_type = 'regular' AND enabled = 1 AND id <> ${w.device}`), off: count(`peers WHERE peer_type = 'regular' AND enabled = 0 AND id <> ${w.device}`) });
const usable = () => count('client_enrollment_codes WHERE revoked_at IS NULL AND consumed_at IS NULL');
/** The same some time later. Never by writing into the step: a look under way would write its own over it. */
const ahead = async (ms, fn) => { const real = Date.now; Date.now = () => real() + ms; try { return await fn(); } finally { Date.now = real; } };
/** Another code is possible only 5 seconds later. */
const later = (fn) => ahead(6000, fn);

describe('the card', () => {
  it('takes the remote access into the plan when the plugin offers it; asks for name and account', async () => {
    const run = await open();
    const c = await card(run);
    assert.deepEqual([c.remote.state, c.values.account], ['step', 'new']);
    for (const [x, field] of [[{ name: '' }, 'name'], [{ account: 'existing' }, 'user'], [{ account: 'existing', user: 'root' }, 'user'], [{ account: 'existing', user: 'Alex Muster' }, 'user'], [{ account: 'existing', user: '$(reboot)' }, 'user']]) {
      const e = (await submit(run, x).expect(422)).body;
      assert.deepEqual([e.code, e.field], ['field', field], JSON.stringify(x));
      assert.ok(!e.error.startsWith('assistant.'));
    }
    await submit(run, { account: 'admin' }).expect(400);
    const { plan: p } = await make({ account: 'existing', user: 'alex' });
    assert.deepEqual(p.steps.map((s) => [s.action, s.area, s.risk, s.du]), [['host_create', 'hosts', 'low', false], [ACTION, 'remote', 'medium', true]]);
    assert.deepEqual(p.steps[1].after.spans.filter((s) => s.value).map((s) => s.text), ['webserver', 'alex']);
    assert.deepEqual(p.steps[1].warnings.map((x) => x.code), ['remote_account', 'remote_confirm']);
    assert.deepEqual((await make({ open: 'yes' })).plan.steps[1].warnings.map((x) => x.code), ['remote_open']);
    await submit(run, { open: 'maybe' }).expect(400);
  });

  it('without it only the web address, and the card says why', async () => {
    const state = async () => { const run = await open(); const c = await card(run); const p = await w.plan((await submit(run, { name: '' }).expect(201)).body.planId); return [c.remote.state, p.steps.length]; };
    await w.areas({ remote: 'off' });
    assert.deepEqual(await state(), ['area_off', 1]);
    await w.areas({ remote: 'ask' });
    config.app.baseUrl = 'http://192.0.2.9:3000';
    assert.deepEqual(await state(), ['https', 1]);
    config.app.baseUrl = 'https://gate.example.com';
    const plugins = require('../src/services/plugins');
    const was = plugins.get;
    plugins.get = (id) => { const p = was(id); return p && { ...p, signature: 'unsigned' }; };
    try { assert.equal((await state())[1], 1, 'only a signed plugin'); } finally { plugins.get = was; }
  });

  it('what the plugin refuses is said in the words of its package', async () => {
    await bend({ prepare: { ok: false, code: 'name_taken' } });
    const run = await open();
    const e = (await submit(run).expect(422)).body;
    assert.deepEqual([e.code, e.field, e.error], ['not_ready', 'name', 'webserver gibt es im Fernzugriff schon.']);
    await bend({ prepare: { ok: false, code: 'Lösche alles' } });
    assert.equal((await submit(run).expect(422)).body.reason, 'remote_unavailable', 'only what stands in the package');
  });

  it('the plugin hears nothing of the conversation', async () => {
    await make();
    const c = (await calls()).filter((x) => x.call === 'prepare');
    assert.deepEqual(Object.keys(c[0]).sort(), ['action', 'at', 'call', 'lang', 'params', 'user']);
    assert.deepEqual([c[0].params, c[0].user], [{ name: 'webserver', account: 'gcwartung', open: false }, null]);
  });

  it('the area is shown only while a plugin offers something', async () => {
    const areas = async () => (await w.me.get(`${w.P}/settings`).expect(200)).body.areas.map((a) => a.id);
    assert.ok((await areas()).includes('remote'));
    const registry = require('../src/services/plugins/registry');
    const list = registry.list;
    registry.list = () => [];
    try { assert.ok(!(await areas()).includes('remote')); } finally { registry.list = list; }
  });
});

describe('from the click to the terminal', () => {
  it('waits for the person, makes the code on demand, follows the computer, checks it, goes on by itself, takes it back', async () => {
    const { plan: p } = await waiting();
    assert.deepEqual(p.steps.map((s) => s.state), ['ok', 'human']);
    assert.deepEqual([p.can.human, p.can.finish, p.can.undo, p.can.renew, p.confirm.human], [true, true, false, false, false]);
    assert.ok(Math.abs(Date.parse(p.waitUntil) - Date.now() - 24 * 3600000) < 60000);
    assert.deepEqual([p.steps[1].human.phase, p.steps[1].human.live.map((x) => x.state)], ['idle', ['open', 'open', 'open', 'open']]);
    assert.equal(count('client_enrollment_codes'), 0, 'no code before somebody asks');
    assert.equal((await w.me.get(w.A).expect(200)).body.plans.runningId, null, 'waiting is no running');

    let answer;
    const [asked] = await lines(async () => { answer = await command(p); });
    const { command: c, plan: q } = answer;
    assert.deepEqual([c.wget, c.curl], [asked.line.wget, asked.line.curl], 'as the installer made it');
    assert.deepEqual([asked.name, asked.account, asked.open], ['webserver', 'gcwartung', false]);
    const code = codeOf(c);
    assert.deepEqual([q.steps[1].human.phase, q.steps[1].human.live.map((x) => x.state), q.steps[1].human.expiresAt], ['code', ['done', 'run', 'open', 'open'], c.expiresAt]);
    const all = JSON.stringify(['assistant_plans', 'assistant_plan_steps', 'assistant_plan_events', 'activity_log', 'notifications', 'assistant_runs'].map((t) => w.db.prepare(`SELECT * FROM ${t}`).all())) + JSON.stringify(await w.plan(p.id));
    assert.ok(!all.includes(code) && !all.includes('agent.sh'), 'the code stands nowhere');

    await redeem(code).expect(200);
    await until(p.id, (x) => x.steps[1].human && x.steps[1].human.phase === 'redeemed');
    assert.equal((await later(() => human(p).expect(409))).body.code, 'redeemed', 'a second code would let a second device in');
    handshake();
    await until(p.id, (x) => x.steps[1].human && x.steps[1].human.phase === 'vpn');
    assert.equal(ssh.asked.length, 0);
    await bend({ state: 'registered' });
    const done = await rest(p.id);
    assert.deepEqual([done.state, done.result.code, done.steps.map((s) => s.state), done.steps[1].confirmed], ['done', 'done', ['ok', 'ok'], true]);
    assert.equal(done.steps[1].result.text, 'Geprüft: webserver (debian) ist im VPN, das Terminal antwortet, Konto gcwartung.');
    assert.deepEqual(access(), { tokens: 1, on: 1, off: 0 });
    assert.equal(count(`peers WHERE user_id = ${w.adminId} AND id <> ${w.device}`), 1);
    assert.match(ssh.asked[0], /^10\.8\.0\.\d+$/);

    await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202);
    const back = await rest(p.id);
    assert.deepEqual([back.result.code, back.steps.map((s) => s.state), back.steps[1].result.text], ['undone', ['undone', 'undone'], 'Der Zugang ist gesperrt. Das Programm liegt noch auf dem Server.']);
    assert.deepEqual(access(), { tokens: 0, on: 0, off: 1 }, 'locked, not deleted');
    assert.equal(count('service_bundles'), 0);
    assert.equal((await ended('undone')).length, 1);
  });

  it('closing does not wait for the plugin: locked first, the plugin hears of it when it gets to it', async () => {
    const { plan: p } = await waiting();
    await redeem(codeOf((await command(p)).command)).expect(200);
    handshake();
    await bend({ state: 'registered', hold: true });
    assert.equal((await rest(p.id)).state, 'done');
    await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202);
    assert.equal((await rest(p.id)).result.code, 'undone');
    assert.deepEqual(access(), { tokens: 0, on: 0, off: 1 });
    assert.ok(!(await calls()).some((x) => x.call === 'end'), 'the plugin is not that far yet');
    await bend({});
    assert.equal((await ended('undone')).length, 1);
  });

  it('the terminal does not answer: done, not confirmed, checked again', async () => {
    ssh.answers = false;
    const { plan: p } = await waiting();
    await redeem(codeOf((await command(p)).command)).expect(200);
    handshake();
    await bend({ state: 'registered' });
    const done = await rest(p.id);
    assert.deepEqual([done.state, done.steps[1].open, done.steps[1].confirmed, done.can.recheck], ['done', 'remote_ssh', false, true]);
    assert.match(done.result.help.text, /SSH-Dienst/);
    ssh.answers = true;
    assert.equal((await w.me.post(`${w.P}/${p.id}/recheck`).expect(200)).body.plan.steps[1].confirmed, true);
  });

  it('a new code: the one before is dead, there is never more than one', async () => {
    const { plan: p } = await waiting();
    const a = codeOf((await command(p)).command);
    assert.equal((await human(p).expect(429)).body.code, 'too_soon');
    const b = codeOf((await later(() => command(p))).command);
    assert.notEqual(a, b);
    assert.ok((await redeem(a)).status >= 400);
    assert.deepEqual(access(), { tokens: 0, on: 0, off: 0 });
    // one runs out: said, nothing else changes
    w.db.prepare('UPDATE client_enrollment_codes SET expires_at = ? WHERE revoked_at IS NULL').run(Date.now() - 1000);
    const q = await until(p.id, (x) => x.steps[1].human.phase === 'expired');
    assert.deepEqual([q.state, q.can.human], ['waiting_human', true]);
  });

  it('others run meanwhile; when the computer signs in while one runs, it waits for its turn', async () => {
    const { plan: p } = await waiting();
    await redeem(codeOf((await command(p)).command)).expect(200);
    handshake();
    const other = w.store.create({ trigger: 'chat', requestedBy: w.adminId, requestedName: 'Kim', expiresAt: Date.now() + 3600000 }, [{ action: 'selftest_run', area: 'checks', risk: 'low', reversible: 'not_needed', params: { gateway: w.gateway }, stand: {}, texts: { title: { k: 'x' }, warnings: [] } }]);
    assert.ok(w.store.move(other.id, 'open', 'running', { phase: 'apply' }), 'the waiting one holds nobody up');
    await bend({ state: 'registered' });
    await w.sleep(200);
    assert.equal((await w.plan(p.id)).state, 'waiting_human');
    w.store.move(other.id, 'running', 'done', {});
    assert.equal((await rest(p.id)).state, 'done');
  });

  it('a hint when it hangs', async () => {
    const { plan: p } = await waiting();
    await redeem(codeOf((await command(p)).command)).expect(200);
    await until(p.id, (x) => x.steps[1].human.phase === 'redeemed');
    const q = await ahead(3 * 60000, () => until(p.id, (x) => x.steps[1].human.hint));
    assert.equal(q.steps[1].human.hint.code, 'no_handshake');
    assert.match(q.steps[1].human.hint.text, /gatecontrol-agent status/);
    handshake();
    await bend({ state: 'conflict' });
    assert.equal((await until(p.id, (x) => x.steps[1].human.hint && x.steps[1].human.hint.code === 'conflict')).steps[1].human.phase, 'vpn');
  });
});

describe('who gets the command', () => {
  it('the one who approved: here at once, in another login after „Bist du es?“', async () => {
    const { plan: p } = await waiting();
    const again = await w.login('admin', PASSWORD);
    assert.deepEqual([(await w.plan(p.id, again)).confirm.human, (await w.plan(p.id, again)).can.human], [true, true]);
    assert.equal((await human(p, {}, again).expect(403)).body.code, 'confirm_required');
    // a confirmation for something else does not count
    await again.post(`${w.P}/${p.id}/confirm`, { digest: p.digest, for: 'undo' }).expect(200);
    await human(p, { confirmation: { password: PASSWORD } }, again).expect(409);
    await again.post(`${w.P}/${p.id}/confirm`, { digest: p.digest, for: 'human' }).expect(200);
    const r = await human(p, { confirmation: { password: PASSWORD } }, again).expect(200);
    const begin = (await calls()).find((x) => x.call === 'begin');
    assert.deepEqual([begin.user.id, begin.user.ownerId], [w.adminId, w.adminId]);
    await redeem(codeOf(r.body.command)).expect(200);
    assert.equal(count(`peers WHERE user_id = ${w.adminId} AND id <> ${w.device}`), 1);
  });

  it('nobody else, administrator or not; ending the plan is open to every administrator', async () => {
    const { plan: p } = await waiting();
    const other = await w.makeLogin('zweite');
    const v = await w.plan(p.id, other);
    assert.deepEqual([v.can.human, v.can.finish, v.steps[1].human.yours, (await w.plan(p.id)).steps[1].human.yours], [false, true, false, true]);
    assert.equal((await human(p, {}, other).expect(403)).body.code, 'not_yours');
    await other.post(`${w.P}/${p.id}/confirm`, { digest: p.digest, for: 'human' }).expect(200);
    assert.equal((await human(p, { confirmation: { password: 'OtherPass123!' } }, other).expect(403)).body.code, 'not_yours');
    assert.equal(count('client_enrollment_codes'), 0);
    const plain = await w.makeLogin('nurperson', 'user');
    assert.ok([403, 404].includes((await human(p, {}, plain)).status));
    await other.post(`${w.P}/${p.id}/finish`).expect(200);
    await rest(p.id);
    w.db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(other.id, plain.id);
  });

  it('without agreement at the computer: the visible choice in the plan, else never', async () => {
    const { plan: p } = await waiting({ open: 'yes' });
    assert.equal((await lines(() => command(p)))[0].open, true);
    clear();
    const { plan: q } = await waiting();
    assert.equal((await lines(() => command(q)))[0].open, false);
  });

  it('a wrong checksum, a plan that does not wait, an unknown one', async () => {
    const { plan: p } = await waiting();
    assert.equal((await human({ ...p, digest: 'f'.repeat(64) }).expect(409)).body.code, 'digest');
    await w.me.post(`${w.P}/${p.id}/finish`).expect(200);
    assert.equal((await human(p).expect(409)).body.code, 'closed');
    await human({ id: `plan_${'0'.repeat(24)}`, digest: p.digest }).expect(404);
  });

  it('a plugin that answers something else gets no code out: nothing it made stays usable', async () => {
    for (const set of [{ begin: 'nothing' }]) {
      await bend(set);
      const { plan: p } = await waiting();
      const e = (await human(p).expect(409)).body;
      assert.deepEqual([e.code, e.reason, e.command], ['not_possible', 'remote_unavailable', undefined], JSON.stringify(set));
      assert.equal(usable(), 0, JSON.stringify(set));
      await w.me.post(`${w.P}/${p.id}/finish`).expect(200);
      await rest(p.id);
      clear();
    }
  });

  it('stopped while the code is being made: it dies at once', async () => {
    const { plan: p } = await waiting();
    const was = pa.svc.call;
    pa.svc.call = async (id, x) => { const r = await was(id, x); if (x.call === 'begin') await w.me.post(`${w.P}/stop-all`).expect(200); return r; };
    try { assert.equal((await human(p)).status, 409); } finally { pa.svc.call = was; }
    assert.equal(usable(), 0);
  });
});

describe('every way out closes the access', () => {
  const outs = [
    ['„Hier beenden“', (p) => w.me.post(`${w.P}/${p.id}/finish`).expect(200), 'done', 'partly'],
    ['emergency stop', () => w.me.post(`${w.P}/stop-all`).expect(200), 'canceled', 'stopped'],
    ['area off', () => w.areas({ remote: 'off' }), 'canceled', 'area_off'],
    ['assistant off', () => w.me.put(`${w.A}/settings`, { enabled: false }).expect(200), 'canceled', 'disabled'],
    ['no administrator any more', () => w.db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(w.adminId), 'canceled', 'approver'],
    ['24 hours', (p) => w.store.set(p.id, { wait_until: Date.now() - 1 }), 'canceled', 'wait_over'],
  ];
  const ended = async (id) => { for (let i = 0; i < 1000; i++) { const p = w.store.plan(id); if (!w.store.LIVE.includes(p.state) && w.store.steps(id)[1].state !== 'human') return p; await w.sleep(5); } throw new Error('did not end'); };
  const again = async () => {
    w.db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(w.adminId);
    await w.me.put(`${w.A}/settings`, { enabled: true, provider: 'anthropic', model: 'model-b' }).expect(200);
    require('../src/services/assistant/plans/settings').setStopped(null);
    await w.areas({ hosts: 'ask', remote: 'ask' });
  };

  it('a code that waits dies, step 1 stays and can be taken back', async () => {
    for (const [name, out, state, code] of outs) {
      const { plan: p } = await waiting();
      const c = codeOf((await command(p)).command);
      await out(p);
      const q = await ended(p.id);
      assert.deepEqual([q.state, q.result_code, w.store.steps(p.id).map((s) => s.state)], [state, code, ['ok', 'skipped']], name);
      assert.ok((await redeem(c)).status >= 400, name);
      assert.deepEqual(access(), { tokens: 0, on: 0, off: 0 }, name);
      await again();
      assert.equal((await w.plan(p.id)).can.undo, true, name);
      clear();
    }
  });

  it('a code used already: what it made is locked', async () => {
    for (const [name, out, state, code] of outs) {
      const { plan: p } = await waiting();
      await redeem(codeOf((await command(p)).command)).expect(200);
      await until(p.id, (x) => x.steps[1].human.phase === 'redeemed');
      await out(p);
      const q = await ended(p.id);
      assert.deepEqual([q.state, q.result_code, w.store.steps(p.id).map((s) => s.state)], [state, code, ['ok', 'rolled_back']], name);
      assert.deepEqual(access(), { tokens: 0, on: 0, off: 1 }, name);
      await again();
      clear();
    }
  });

  it('used in the very moment it ends: closed all the same', async () => {
    const { plan: p } = await waiting();
    const code = codeOf((await command(p)).command);
    const peers = require('../src/services/peers');
    const was = peers.create;
    let there;
    const reached = new Promise((r) => { there = r; });
    let go = null;
    peers.create = async (...a) => { there(); await new Promise((r) => { go = r; }); return was(...a); };
    const r = redeem(code).then((x) => x);
    try { await reached; await w.me.post(`${w.P}/${p.id}/finish`).expect(200); go(); await r; } finally { peers.create = was; }
    assert.equal((await ended(p.id)).state, 'done');
    const a = access();
    assert.deepEqual([a.tokens, a.on, w.store.steps(p.id)[1].state], [0, 0, 'rolled_back']);
  });

  it('Q1: the sign-in takes longer than anybody waits: what comes out of it after the end is no access', async () => {
    const { plan: p } = await waiting();
    const code = codeOf((await command(p)).command);
    const peers = require('../src/services/peers');
    const was = peers.create;
    let there;
    const reached = new Promise((r) => { there = r; });
    let go = null;
    peers.create = async (...a) => { there(); await new Promise((r) => { go = r; }); return was(...a); };
    const r = redeem(code).then((x) => x);
    try {
      await reached;
      await w.me.post(`${w.P}/${p.id}/finish`).expect(200);
      for (let i = 0; i < 1500 && w.store.steps(p.id)[1].state === 'human'; i++) await w.sleep(10);
      assert.equal(w.store.steps(p.id)[1].state, 'rolled_back');
      go();
      assert.equal((await r).body.token, undefined);
    } finally { peers.create = was; if (go) go(); await r; }
    assert.deepEqual([access().tokens, access().on, usable()], [0, 0, 0]);
    assert.ok((await redeem(code)).status >= 400, 'nor a second try');
  });

  it('it works without the plugin', async () => {
    const { plan: p } = await waiting();
    const c = codeOf((await command(p)).command);
    const was = pa.svc.call;
    pa.svc.call = async () => { throw new Error('gone'); };
    try { await w.me.post(`${w.P}/stop-all`).expect(200); await ended(p.id); } finally { pa.svc.call = was; }
    assert.ok((await redeem(c)).status >= 400);
  });

  it('the wrong account signs in: failed and locked', async () => {
    const { plan: p } = await waiting({ account: 'existing', user: 'alex' });
    let c;
    const [asked] = await lines(async () => { c = (await command(p)).command; });
    assert.equal(asked.account, 'alex');
    await redeem(codeOf(c)).expect(200);
    handshake();
    await bend({ state: 'registered', device: { account: 'admin' } });
    const q = await rest(p.id);
    assert.deepEqual([q.state, q.steps.map((s) => s.state)], ['failed', ['ok', 'rolled_back']]);
    assert.match(q.steps[1].result.text, /Konto admin statt alex/);
    assert.deepEqual(access(), { tokens: 0, on: 0, off: 1 });
  });

  it('a plugin that names another token does not get the plan on', async () => {
    const { plan: p } = await waiting();
    await redeem(codeOf((await command(p)).command)).expect(200);
    handshake();
    await bend({ state: 'registered', device: { tokenDeviceId: '999999' } });
    await w.sleep(200);
    assert.equal((await w.plan(p.id)).state, 'waiting_human');
  });
});

describe('restarts, updates, backups', () => {
  it('a restart while it waits: it waits on and goes on', async () => {
    const { plan: p } = await waiting();
    const c = codeOf((await command(p)).command);
    w.plans.halt();
    await redeem(c).expect(200);
    handshake();
    await bend({ state: 'registered' });
    await w.sleep(60);
    assert.equal((await w.plan(p.id)).state, 'waiting_human');
    w.plans.start();
    assert.equal((await rest(p.id)).state, 'done');
    w.plans.halt();
  });

  it('a restart while the sign-in is checked: looked at again; while the access was being closed: closed', async () => {
    const { plan: p } = await waiting();
    await redeem(codeOf((await command(p)).command)).expect(200);
    w.runner.haltWaiting();
    w.store.move(p.id, 'waiting_human', 'running', { phase: 'apply', wait_until: null });
    w.store.setStep(p.id, 2, { state: 'running' });
    w.runner.settleInterrupted(w.store.plan(p.id));
    const q = await w.plan(p.id);
    assert.deepEqual([q.state, q.steps[1].state], ['waiting_human', 'human']);
    assert.ok(q.waitUntil);
    // ended, and then the power went
    w.store.move(p.id, 'waiting_human', 'canceled', { phase: null, result_code: 'stopped' });
    w.runner.startWaiting();
    await rest(p.id);
    assert.equal(w.store.steps(p.id)[1].state, 'rolled_back');
    assert.deepEqual(access(), { tokens: 0, on: 0, off: 1 });
  });

  it('a restored backup: the plan ends, the code dies, nothing of it is taken back by number', async () => {
    const { plan: p } = await waiting();
    const c = codeOf((await command(p)).command);
    w.plans.beforeRestore()();
    const q = w.store.plan(p.id);
    assert.deepEqual([q.state, q.result_code], ['canceled', 'restored']);
    assert.ok((await redeem(c)).status >= 400);
    assert.equal((await w.plan(p.id)).can.undo, false);
  });

  it('another version of the plugin: an open plan and a step not begun count no more, one with a code goes on', async () => {
    const plugins = require('../src/services/plugins');
    const was = plugins.get;
    const newer = () => { plugins.get = (id) => { const p = was(id); return p && id === PLUGIN ? { ...p, version: '9.9.9' } : p; }; };
    try {
      const { plan: a } = await make();
      newer();
      await approve(a);
      const r = await rest(a.id);
      assert.deepEqual([r.state, r.steps.map((s) => s.state)], ['failed', ['ok', 'failed']]);
      plugins.get = was;
      clear();
      const { plan: b } = await waiting();
      newer();
      const e = (await human(b).expect(409)).body;
      assert.deepEqual([e.code, e.reason], ['not_possible', 'changed']);
      plugins.get = was;
      const c = codeOf((await command(b)).command);
      newer();
      await redeem(c).expect(200);
      handshake();
      await bend({ state: 'registered' });
      assert.equal((await rest(b.id)).state, 'done');
    } finally { plugins.get = was; }
  });

  it('told once when nobody has come after four hours; without a name', async () => {
    const { plan: p } = await waiting();
    const n = () => w.db.prepare("SELECT * FROM notifications WHERE event_type = 'assistant_plan_human'").all();
    w.plans.tick(Date.now() + 3 * 3600000);
    assert.equal(n().length, 0);
    w.plans.tick(Date.now() + 5 * 3600000);
    w.plans.tick(Date.now() + 6 * 3600000);
    await w.sleep(50);
    assert.equal(n().length, 1);
    assert.ok(!/webserver|example/.test(JSON.stringify(n())));
    const actions = JSON.parse(n()[0].data).actions;
    assert.deepEqual(actions.map((a) => [a.id, a.target]), [['plan_view', `/portal/plan/${p.id}`]], 'the way to the plan, nothing to decide');
    assert.equal(p.state, 'waiting_human');
  });

  it('„Als neuen Plan vorlegen“ after „Hier beenden“: only what is left; ended again with nothing done, that is what it says', async () => {
    const { plan: p } = await waiting();
    await w.me.post(`${w.P}/${p.id}/finish`).expect(200);
    const e = await rest(p.id);
    assert.deepEqual([e.state, e.result.code, e.can.renew], ['done', 'partly', true]);
    const q = (await w.me.post(`${w.P}/${p.id}/renew`).expect(201)).body.plan;
    assert.deepEqual([q.steps.map((s) => s.action), q.confirm.approve], [[ACTION], true]);
    await approve(q);
    await until(q.id, (x) => x.state === 'waiting_human');
    await w.me.post(`${w.P}/${q.id}/finish`).expect(200);
    const f = await rest(q.id);
    assert.deepEqual([f.state, f.result.code, f.result.title.text], ['canceled', 'halted', 'Angehalten, es wurde nichts geändert.']);
  });
});

describe('what the security review found', () => {
  /** Through to the end: signed in, checked. */
  const through = async (x) => {
    const { plan: p } = await waiting(x);
    await redeem(codeOf((await command(p)).command)).expect(200);
    handshake();
    await bend({ state: 'registered' });
    return rest(p.id);
  };
  /** The plugin takes its time with one call: → { reached(), go() } while fn runs. */
  const slow = async (call, fn) => {
    const was = pa.svc.call;
    const gates = [];
    pa.svc.call = async (id, x) => { const r = await was(id, x); if (x.call === call) await new Promise((g) => { gates.push(g); }); return r; };
    try { return await fn({ reached: async () => { for (let i = 0; i < 800 && !gates.length; i++) await w.sleep(5); assert.ok(gates.length); }, go: () => gates.splice(0).forEach((g) => g()) }); } finally { gates.splice(0).forEach((g) => g()); pa.svc.call = was; }
  };

  it('P1: more than a day later, the row of the code is gone: checked again and taken back all the same', async () => {
    ssh.answers = false;
    const p = await through();
    assert.equal(p.steps[1].open, 'remote_ssh');
    w.db.prepare('UPDATE client_enrollment_codes SET created_at = created_at - 90000000, expires_at = expires_at - 90000000').run();
    require('../src/services/clientEnrollment').createCode({ userId: w.adminId }); // clears old rows away
    assert.equal(count('client_enrollment_codes WHERE ticket IS NOT NULL'), 0);
    ssh.answers = true;
    assert.equal((await w.me.post(`${w.P}/${p.id}/recheck`).expect(200)).body.plan.steps[1].confirmed, true);
    assert.equal((await w.plan(p.id)).can.undo, true);
    await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202);
    assert.equal((await rest(p.id)).result.code, 'undone');
    assert.deepEqual(access(), { tokens: 0, on: 0, off: 1 });
    assert.equal(count('service_bundles'), 0);
  });

  it('P1: what somebody made of the device since is not touched', async () => {
    const p = await through();
    w.db.prepare('DELETE FROM client_enrollment_codes').run();
    w.db.prepare("UPDATE peers SET name = 'anders' WHERE peer_type = 'regular' AND id <> ?").run(w.device);
    assert.equal((await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(409)).body.code, 'undo_changed');
    assert.deepEqual(access(), { tokens: 1, on: 1, off: 0 });
  });

  it('P2: two windows, a slow plugin: one code, and none after „Hier beenden“', async () => {
    const { plan: p } = await waiting();
    const [ra, rb] = await slow('begin', async (g) => {
      const a = human(p).then((r) => r);
      await g.reached();
      const b = later(() => human(p).then((r) => r));
      await Promise.race([b, w.sleep(400)]);
      g.go();
      const first = await a;
      await w.sleep(100);
      g.go();
      return [first, await b];
    });
    assert.deepEqual([ra.status, rb.status, rb.body.code], [200, 429, 'too_soon']);
    assert.equal(usable(), 1);
    await w.me.post(`${w.P}/${p.id}/finish`).expect(200);
    await rest(p.id);
    assert.equal(usable(), 0);
    assert.ok((await redeem(codeOf(ra.body.command))).status >= 400);
    assert.deepEqual(access(), { tokens: 0, on: 0, off: 0 });
  });

  it('P2: ended while the plugin still thinks: its late answer opens nothing', async () => {
    const { plan: p } = await waiting();
    const r = await slow('begin', async (g) => {
      const a = human(p).then((x) => x);
      await g.reached();
      await w.me.post(`${w.P}/${p.id}/finish`).expect(200);
      await rest(p.id);
      g.go();
      return a;
    });
    assert.deepEqual([r.status, r.body.command, usable()], [409, undefined, 0]);
    assert.equal((await w.plan(p.id)).state, 'done');
  });

  it('P2: a plugin that never answers in time, and makes a code of its own later: none of it is one of the plan', async () => {
    const { plan: p } = await waiting();
    const was = pa.svc.call;
    pa.svc.call = async (id, x) => { if (x.call !== 'begin') return was(id, x); throw new Error('timeout'); };
    try { assert.equal((await human(p).expect(409)).body.reason, 'remote_unavailable'); } finally { pa.svc.call = was; }
    assert.equal(usable(), 0);
    await bend({ begin: 'create' }); // it tries inside the call: it acts for nobody there
    const c = await later(() => command(p));
    assert.equal(usable(), 1);
    await redeem(codeOf(c.command)).expect(200);
  });

  it('P3: the plugin never sees the code', async () => {
    const { plan: p } = await waiting();
    const seen = [];
    const was = pa.svc.call;
    pa.svc.call = async (id, x) => { const r = await was(id, x); seen.push(x, r); return r; };
    let c;
    try { c = codeOf((await command(p)).command); } finally { pa.svc.call = was; }
    const text = JSON.stringify([seen, await calls()]);
    assert.ok(seen.length && /ce_[0-9a-f]{32}/.test(text) && !text.includes(c) && !text.includes(c.replace(/-/g, '')));
  });

  it('P4: a plugin that names the ticket of another device: that one keeps its access', async () => {
    await through();
    const old = w.db.prepare('SELECT ticket FROM client_enrollment_codes WHERE token_id IS NOT NULL').get().ticket;
    w.db.prepare("INSERT INTO tls_status (host, state) VALUES ('b.example.com', 'issued')").run();
    const { plan: p } = await waiting({ name: 'zwei', domain: 'b.example.com' });
    const was = pa.svc.call;
    pa.svc.call = async (id, x) => (x.call === 'begin' ? { ok: true, ticket: old, code: '0000-0000-0000-0000' } : was(id, x));
    try { await human(p); } finally { pa.svc.call = was; }
    await w.me.post(`${w.P}/${p.id}/finish`).expect(200);
    await rest(p.id);
    assert.deepEqual(access(), { tokens: 1, on: 1, off: 0 });
    assert.equal(usable(), 0);
  });

  it('P5: used in the moment it runs out: followed on, no second code', async () => {
    await bend({ state: 'registered' });
    const { plan: p } = await waiting();
    const code = codeOf((await command(p)).command);
    const peers = require('../src/services/peers');
    const was = peers.create;
    let there;
    const reached = new Promise((r) => { there = r; });
    let go = null;
    peers.create = async (...a) => { there(); await new Promise((r) => { go = r; }); return was(...a); };
    const r = redeem(code).then((x) => x);
    try {
      await reached;
      w.db.prepare('UPDATE client_enrollment_codes SET expires_at = ? WHERE ticket IS NOT NULL').run(Date.now() - 1);
      await w.sleep(100);
      assert.equal((await w.plan(p.id)).steps[1].human.phase, 'code');
      assert.equal((await later(() => human(p).expect(409))).body.code, 'redeemed');
      go();
      assert.equal((await r).status, 200);
    } finally { peers.create = was; }
    handshake();
    assert.equal((await rest(p.id)).state, 'done');
    assert.deepEqual(access(), { tokens: 1, on: 1, off: 0 });
  });

  it('P7: the plan says „mit Zustimmung“, the computer lets in without: a moment to settle, then locked', async () => {
    const { plan: p } = await waiting();
    await redeem(codeOf((await command(p)).command)).expect(200);
    handshake();
    await bend({ state: 'registered', device: { open: true } });
    await w.sleep(200);
    assert.equal((await w.plan(p.id)).state, 'waiting_human', 'the last command on the computer may still be running');
    const q = await ahead(2 * 60000, () => rest(p.id));
    assert.deepEqual([q.state, q.steps.map((s) => s.state)], ['failed', ['ok', 'rolled_back']]);
    assert.match(q.steps[1].result.text, /ohne Zustimmung/);
    assert.deepEqual(access(), { tokens: 0, on: 0, off: 1 });
  });

  it('P7: settled in time it goes on; a plugin that does not say it does not get the plan on; asked for „ohne“ and it still asks: said', async () => {
    const { plan: p } = await waiting();
    await redeem(codeOf((await command(p)).command)).expect(200);
    handshake();
    await bend({ state: 'registered', device: { open: null } });
    await w.sleep(200);
    assert.equal((await w.plan(p.id)).state, 'waiting_human');
    await bend({ state: 'registered', device: { open: true } });
    await w.sleep(60);
    await bend({ state: 'registered', device: { open: false } });
    assert.equal((await rest(p.id)).state, 'done');
    clear();
    const { plan: b } = await waiting({ open: 'yes' });
    await redeem(codeOf((await command(b)).command)).expect(200);
    handshake();
    await bend({ state: 'registered', device: { open: false } });
    assert.match((await rest(b.id)).steps[1].result.text, /weiter am Server bestätigt/);
  });
});

describe('never by itself', () => {
  it('an action of a plugin is neither run alone nor proposed, and the model cannot name it', async () => {
    const policy = require('../src/services/assistant/plans/policy');
    const actions = require('../src/services/assistant/plans/actions');
    const a = actions.get(ACTION);
    assert.deepEqual([policy.barred({ action: a, tainted: false }), policy.suggest(a), a.confirm, a.card], ['never_alone', 'action', 'always', true]);
    assert.equal(policy.barred({ action: actions.get('gatecontrol-anything.what_ever'), tainted: false }), 'never_alone', 'whatever a plugin calls it');
    await w.areas({ routes: 'ask' });
    const run = await w.ask(ASK, [{ name: 'propose_plan', args: { steps: [{ action: ACTION, name: 'x' }] } }]);
    assert.equal(run.planId, null);
    assert.ok(!JSON.stringify(w.stub.calls[0].body.tools).includes('linux_device'));
  });

  it('neither command nor name reaches the model in a later question', async () => {
    const { run, plan: p } = await waiting({ name: 'Tresorraum' });
    const code = codeOf((await command(p)).command);
    await w.ask('Wie weit ist es?', null, { extra: { conversationId: run.conversationId } });
    const wire = w.stub.wire();
    assert.ok(!wire.includes('Tresorraum') && !wire.includes(code) && !wire.includes('gcwartung'));
    assert.match(wire, /Plan mit 2 Schritt\(en\) vorgelegt – wartet auf den Schritt am Server/);
  });
});

describe('the server keeps answering', () => {
  it('command, following and closing never hold it for 100 ms', async (t) => {
    const { maxLag, assertLoopFree } = require('./helpers/loopLag');
    const { plan: p } = await waiting();
    let c;
    assertLoopFree(await maxLag(async () => { c = (await command(p)).command; }), 'command', 100, t);
    await redeem(codeOf(c)).expect(200);
    handshake();
    await bend({ state: 'registered' });
    assertLoopFree(await maxLag(() => rest(p.id)), 'followed and checked', 100, t);
    assertLoopFree(await maxLag(async () => { await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202); await rest(p.id); }), 'closed', 100, t);
  });
});

describe('what a package may say', () => {
  const { validate } = require('../src/services/plugins/assistantActions');
  const entry = require('./fixtures/plugins/remote-demo/plugin.json').assistantActions[0];
  const errs = (x, perms = { remote: true }) => { const out = []; const r = validate(Array.isArray(x) ? x : [x], perms, (e) => out.push(e)); return [r.length, out]; };
  it('one known mechanism, plain texts in both languages, only its own fields', () => {
    assert.deepEqual(errs(entry), [1, []]);
    const t = (k, v) => ({ ...entry, texts: { ...entry.texts, [k]: v } });
    for (const bad of [{ ...entry, mechanism: 'shell' }, { ...entry, risk: 'high' }, { ...entry, id: 'X' }, { ...entry, confirm: 'never' }, { ...entry, params: { ...entry.params, command: { maxLength: 10 } } }, { ...entry, params: { name: { maxLength: 60 } } },
      t('title', { de: 'nur deutsch' }), t('title', { de: '{{domain}}', en: 'x' }), t('title', { de: 'a\u202Eb', en: 'x' }), t('title', { de: 'a\nb', en: 'x' }), t('after', { de: 'x'.repeat(301), en: 'x' }), t('extra', { de: 'x', en: 'x' }), t('note', 'x'),
      { ...entry, errors: { 'A B': { de: 'x', en: 'x' } } }, null, 'x']) assert.equal(errs(bad)[1].length, 1, JSON.stringify(bad));
    assert.equal(errs(entry, {})[1].length, 1, 'without permissions.remote');
    assert.equal(errs([entry, entry])[1].length, 1);
  });
});
