'use strict';

// Why a gateway update failed (services/gatewayUpdateReport.js): from the heartbeat of any gateway, from the
// report of a newer one; shown until retried, dismissed or reached; the log redacted; one notification.

const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const supertest = require('supertest');

process.env.GC_SECRET = process.env.GC_SECRET || crypto.randomBytes(32).toString('hex');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

describe('failed gateway update: reason, log, notification', () => {
  let agent, anon, csrf, gateways, svc, db, peerId, token;
  const HEX = '0123456789abcdef'.repeat(4);

  before(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-gwupr-'));
    Object.assign(process.env, {
      GC_DB_PATH: path.join(tmp, 'test.db'), GC_DATA_DIR: tmp, GC_ADMIN_PASSWORD: 'TestPass123!', GC_ADMIN_USER: 'admin',
      GC_WG_HOST: 'test.example.com', GC_BASE_URL: 'http://gate.example.org', GC_LOG_LEVEL: 'silent',
    });
    require('../src/db/migrations').runMigrations();
    await require('../src/db/seed').seedAdminUser();
    const license = require('../src/services/license');
    license._overrideForTest({ gateway_peers: 10, gateway_fleet: true });
    gateways = require('../src/services/gateways');
    svc = require('../src/services/gatewayUpdateReport');
    db = require('../src/db/connection').getDb();
    const gw = await gateways.createGateway({ name: 'pi-keller', apiPort: 9876 });
    peerId = gw.peer.id;
    token = gw.apiToken;
    const app = require('../src/app').createApp();
    anon = supertest(app);
    agent = supertest.agent(app);
    const page = await agent.get('/login');
    const form = (/name="_csrf"\s+value="([^"]+)"/.exec(page.text) || [])[1];
    await agent.post('/login').type('form').send({ username: 'admin', password: 'TestPass123!', _csrf: form });
    const dash = await agent.get('/dashboard');
    csrf = (/csrfToken:\s*'([^']+)'/.exec(dash.text) || [])[1];
  });
  beforeEach(() => {
    svc.clear(peerId); gateways._clearUpdateTracking(peerId);
    db.prepare("DELETE FROM activity_log WHERE event_type = 'gateway_update_failed'").run();
  });

  const beat = (t) => gateways.handleHeartbeat(peerId, { http_proxy_healthy: true, telemetry: { gateway_version: '1.67.1', ...t } });
  const report = (o = {}) => ({ source: 'host', request_id: 'r1', target_version: '1.67.4', running_version: '1.67.1', phase: 'health', reason: 'start_crash', exit_code: 1, oom: false, restarts: 3, rolled_back: true, at: Date.now(), log: 'signature mismatch', ...o });
  const post = (body) => anon.post('/api/v1/gateway/update-report').set('Authorization', `Bearer ${token}`).send(body);
  const listed = async () => (await agent.get('/api/v1/gateways')).body.gateways.find((g) => g.peer_id === peerId);
  const log = async () => (await agent.get(`/api/v1/gateways/${peerId}/update-failure`)).body.log;
  const notices = () => db.prepare("SELECT message, details FROM activity_log WHERE event_type = 'gateway_update_failed'").all();

  it('gateway without reports (1.67.1): failure from the heartbeat, stays after the first look, told once', async () => {
    gateways.markUpdateRequested(peerId, 'r1', '1.67.4');
    beat({ last_pull_request_id: 'r1', last_pull_ok: false });
    beat({ last_pull_request_id: 'r1', last_pull_ok: false });
    for (let i = 0; i < 2; i++) {
      const f = (await listed()).update_failure;
      assert.deepEqual([f.target, f.running, f.reason, f.has_log], ['1.67.4', '1.67.1', 'unknown', false]);
    }
    assert.equal(notices().length, 1);
  });

  it('ok=true but still the old version: not installed, nothing about a rollback', async () => {
    gateways.markUpdateRequested(peerId, 'r1', '1.67.4');
    beat({ last_pull_request_id: 'r1', last_pull_ok: true });
    assert.equal((await listed()).update_failure.reason, 'not_changed');
  });

  it('report of the gateway: reason and redacted log, no second notification', async () => {
    gateways.markUpdateRequested(peerId, 'r1', '1.67.4');
    beat({ last_pull_request_id: 'r1', last_pull_ok: false });
    const r = await post(report({ log: `resolvconf: signature mismatch\nGC_API_TOKEN=gc_gw_${HEX}\npassword: geheim1\nPOST https://gate.example.org/api\n\u001b[31mrot` }));
    assert.deepEqual([r.status, r.body.accepted], [200, true]);
    const g = await listed();
    assert.deepEqual([g.update_failure.reason, g.update_failure.exit_code, g.update_failure.rolled_back, g.update_failure.has_log], ['start_crash', 1, true, true]);
    assert.ok(!JSON.stringify(g.update_failure).includes('signature'), 'the list carries no log');
    const text = await log();
    assert.match(text, /signature mismatch[\s\S]*rot$/);
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(text, /0123456789abcdef|geheim1|gate\.example|\x1b/);
    assert.equal(notices().length, 1);
  });

  it('the failing version reports itself first, the old one knows nothing: its error is shown once the update is over', async () => {
    beat({}); // nothing left of an earlier update
    gateways.markUpdateRequested(peerId, 'r1', '1.67.5');
    assert.equal((await post(report({ source: 'start', target_version: '1.67.5', running_version: null, phase: 'start', rolled_back: null, restarts: null, log: 'Error: wg-quick' }))).body.accepted, true);
    assert.equal((await listed()).update_failure, null, 'still updating');
    assert.equal(notices().length, 0);
    beat({ last_pull_request_id: 'r1', last_pull_ok: false });
    const f = (await listed()).update_failure;
    assert.deepEqual([f.target, f.running, f.reason], ['1.67.5', '1.67.1', 'start_crash']);
    assert.match(await log(), /wg-quick/);
    assert.equal(notices().length, 1);
    // a later report without that error keeps it
    await post(report({ reason: 'unknown', log: 'health ok=false' }));
    assert.match(await log(), /wg-quick[\s\S]*health ok=false/);
    assert.equal((await listed()).update_failure.reason, 'start_crash');
  });

  it('ends with the target version, with a new request and with "Ausblenden"', async () => {
    const fail = () => { gateways.markUpdateRequested(peerId, 'r1', '1.67.4'); beat({ last_pull_request_id: 'r1', last_pull_ok: false }); };
    fail();
    beat({ gateway_version: '1.67.5' });
    assert.equal((await listed()).update_failure, null);
    fail();
    gateways.markUpdateRequested(peerId, 'r2', '1.67.5');
    assert.equal((await listed()).update_failure, null);
    assert.equal((await post(report())).body.accepted, false, 'late report of the first update');
    fail();
    const d = await agent.delete(`/api/v1/gateways/${peerId}/update-failure`).set('X-CSRF-Token', csrf);
    assert.equal(d.status, 200);
    assert.equal((await listed()).update_failure, null);
    assert.equal((await agent.get(`/api/v1/gateways/${peerId}/update-failure`)).status, 404);
  });

  it('checks who asks and what comes', async () => {
    assert.equal((await anon.post('/api/v1/gateway/update-report').send(report())).status, 401);
    assert.equal((await anon.get(`/api/v1/gateways/${peerId}/update-failure`)).status, 401);
    assert.equal((await post({ log: 'x' })).status, 400);
    gateways.markUpdateRequested(peerId, 'r1', '1.67.4');
    await post(report({ reason: '<b>x</b>', phase: 7, exit_code: 'x', log: 'y'.repeat(60_000) }));
    beat({ last_pull_request_id: 'r1', last_pull_ok: false });
    const f = (await listed()).update_failure;
    assert.deepEqual([f.reason, f.phase, f.exit_code], ['unknown', 'unknown', null]);
    assert.ok((await log()).length <= svc.MAX_LOG);
  });

  it('notification: own text in both languages, every reason translated', () => {
    const hub = require('../src/services/notify/hub');
    for (const lang of ['de', 'en']) {
      const body = hub.coreBody(lang, 'gateway_update_failed', { target: '1.67.4', running: '1.67.1', reason: 'start_crash' }, {});
      assert.match(body, /1\.67\.4.*1\.67\.1/);
      assert.doesNotMatch(body, /\{\{|push\./);
      const t = require(`../src/i18n/${lang}.json`);
      for (const r of ['pull_failed', 'no_space', 'up_failed', 'start_crash', 'unhealthy', 'health_timeout', 'out_of_memory', 'interrupted', 'not_changed', 'unknown']) assert.ok(t[`gwp.upf.reason.${r}`] && t[`push.gateway_update.reason.${r}`], r);
    }
    assert.equal(hub.coreContext('gateway_update_failed', { peer_id: peerId }).collapseKey, `gateway-update:${peerId}`);
  });
});
