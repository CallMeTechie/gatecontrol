'use strict';

// Settings of a gateway on trial (docs/feature-net-trial.md): only named fields, back by itself, what the person changes
// meanwhile stays, and a gateway that is away has not begun.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const OUT = '203.0.113.9';
let w, kim, trials, dns, features, gateways, told, at, g = 0;
let gw, token;

const line = () => features.get(gw).uplink;
const state = () => { const t = w.db.prepare('SELECT state, code FROM net_trials ORDER BY id DESC LIMIT 1').get(); return t ? [t.state, t.code] : null; };
const off = (more = {}) => trials.run({ place: 'gateway_dns', gateway: gw, userId: kim.id, change: async () => dns.setGeneral(gw, { enabled: false }), ...more });
const uplink = (patch) => trials.run({ place: 'gateway_uplink', gateway: gw, userId: kim.id, change: async () => features.set(gw, { uplink: patch }) });
const wait = (ms) => { at.up += ms; at.wall += ms; };
const me = () => ({ userId: kim.id, ip: OUT });
const view = () => trials.current(me());
const online = (id, on) => w.db.prepare('UPDATE gateway_meta SET alive = ?, last_seen_at = 1, last_health = ? WHERE peer_id = ?').run(on ? 1 : 0, JSON.stringify({ telemetry: { capabilities: ['failover-uplink', 'dns'] } }), id);
/** The gateway asks for its settings as it does by itself. */
const pull = (path = '/config') => supertest(w.app).get(`/api/v1/gateway${path}`).set('X-Gateway-Token', token).set('Authorization', `Bearer ${token}`);

before(async () => {
  w = await world();
  require('../src/services/license')._overrideForTest({ api_tokens: true, http_routes: -1, vpn_peers: -1, gateway_peers: 40 });
  trials = require('../src/services/netTrial');
  dns = require('../src/services/homeDns');
  features = require('../src/services/gatewayFeatures');
  gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async (id) => { told.push(id); };
  kim = await w.person('kim');
});
after(() => { trials.stop(); w.teardown(); });
beforeEach(async () => {
  trials.stop();
  w.db.prepare('DELETE FROM net_trials').run();
  at = { wall: Date.now(), up: 5000000, boot: 'eins' };
  trials._clock.now = () => ({ ...at });
  told = [];
  const made = await gateways.createGateway({ name: `pi-${++g}` });
  gw = made.peer.id;
  token = made.apiToken;
  online(gw, true);
  dns.setGeneral(gw, { enabled: true });
  features.set(gw, { uplink: { enabled: true, router: '192.168.9.1' } });
  told = [];
});

describe('a gateway on trial', () => {
  it('counts at once and goes back by itself; the gateway is told both times, nothing beside it is touched', async () => {
    const was = [JSON.stringify(dns.get(gw)), JSON.stringify(features.get(gw))];
    await off();
    assert.deepEqual([dns.get(gw).enabled, state()[0], told.includes(gw)], [false, 'trial', true]);
    told = [];
    wait(trials.TRIAL_MS + 1);
    await trials._look();
    assert.deepEqual([state(), told.includes(gw)], [['returned', 'time'], true]);
    assert.deepEqual([JSON.stringify(dns.get(gw)), JSON.stringify(features.get(gw))], was);
    await uplink({ router: '192.168.9.2', enabled: false });
    assert.deepEqual([line().router, line().enabled], ['192.168.9.2', false]);
    await trials.giveBack(trials.running().id, me());
    assert.deepEqual([JSON.stringify(dns.get(gw)), JSON.stringify(features.get(gw))], was);
  });

  it('what the person changes meanwhile stays: the same field ends the trial, another one goes on beside it', async () => {
    await off();
    dns.setGeneral(gw, { allowAll: ['a.example.com'] });
    wait(trials.TRIAL_MS + 1);
    await trials._look();
    assert.deepEqual([state()[0], dns.get(gw).enabled, dns.get(gw).allowAll], ['returned', true, ['a.example.com']]);
    await uplink({ router: '192.168.9.2' });
    features.set(gw, { uplink: { limitMb: 77 } });
    features.set(gw, { uplink: { router: '192.168.9.3' } });
    wait(trials.TRIAL_MS + 1);
    await trials._look();
    assert.deepEqual([state()[0], line().router, line().limitMb], ['changed', '192.168.9.3', 77]);
  });

  it('while the change is being made somebody saves the same by hand: theirs holds', async () => {
    let go;
    const gate = new Promise((ok) => { go = ok; });
    const running = trials.run({ place: 'gateway_uplink', gateway: gw, userId: kim.id, change: async () => { features.set(gw, { uplink: { router: '192.168.9.2' } }); await gate; } });
    await new Promise((ok) => { setImmediate(ok); });
    features.set(gw, { uplink: { router: '192.168.9.3' } });
    go();
    assert.equal((await running).state, 'changed');
    assert.equal(line().router, '192.168.9.3');
  });

  it('a change that fails goes back at once, also half of one', async () => {
    await assert.rejects(trials.run({ place: 'gateway_dns', gateway: gw, userId: kim.id, change: async () => { dns.setGeneral(gw, { enabled: false }); throw new Error('halb'); } }), /halb/);
    assert.equal(dns.get(gw).enabled, true);
  });

  it('after a restart: over while the server was down goes back before anything else', async () => {
    await off();
    trials.stop();
    at = { wall: at.wall + trials.TRIAL_MS + 1, up: 1000, boot: 'zwei' };
    trials.beforeStart();
    assert.deepEqual([state()[0], dns.get(gw).enabled], ['returning', true]);
    await trials.start();
    assert.deepEqual(state(), ['returned', 'time']);
  });

  it('a backup that is put in: the old state first, for gateways are not in it', async () => {
    await off();
    assert.ok(!trials.untried([]).some((r) => r.key.startsWith('gateway:')), 'nothing of it among the settings of a backup');
    trials.dropAll();
    assert.deepEqual([state(), dns.get(gw).enabled], [['replaced', 'restored'], true]);
  });

  it('a home with two gateways is one: both go, both come back', async (t) => {
    const other = (await gateways.createGateway({ name: `pi-${++g}` })).peer.id;
    t.mock.method(require('../src/services/homeNetwork'), 'homeOf', () => [gw, other]);
    dns.setGeneral(other, { enabled: true });
    dns.reconcileHomes();
    await off();
    assert.deepEqual([dns.get(gw).enabled, dns.get(other).enabled], [false, false]);
    await trials.giveBack(trials.running().id, me());
    assert.deepEqual([dns.get(gw).enabled, dns.get(other).enabled], [true, true]);
  });

  it('a gateway that is deleted meanwhile does not keep anything from ending', async () => {
    await off();
    w.db.prepare('DELETE FROM peers WHERE id = ?').run(gw);
    wait(trials.TRIAL_MS + 1);
    await trials._look();
    assert.equal(trials.running(), null);
  });
});

describe('the backup line jumps in while it is on trial', () => {
  const jump = () => w.db.prepare("INSERT INTO uplink_events (peer_id, uid, kind, at, created_at) VALUES (?, 'u9', 'failover', 9, 9)").run(gw);
  const mainLine = () => w.db.prepare("INSERT INTO uplink_events (peer_id, uid, kind, at, created_at) VALUES (?, 'u10', 'restored', 10, 10)").run(gw);
  beforeEach(() => w.db.prepare('DELETE FROM uplink_events').run());

  it('nothing goes back by itself until the main line is there, also over a restart; then it does', async () => {
    await uplink({ router: '192.168.9.2' });
    jump();
    assert.ok(view().until && view().onBackupLine, 'the three minutes go on');
    wait(trials.TRIAL_MS + 1);
    await trials._look();
    assert.deepEqual([state()[0], line().router, view().waits, view().until], ['trial', '192.168.9.2', 'main_line', undefined]);
    trials.stop();
    at = { wall: at.wall + 60000, up: 1000, boot: 'zwei' };
    trials.beforeStart();
    await trials.start();
    assert.deepEqual([state()[0], line().router], ['trial', '192.168.9.2']);
    assert.deepEqual(trials.running(), { id: view().id, place: 'gateway_uplink', waits: 'main_line' });
    await assert.rejects(off(), (e) => e.code === 'trial_running' && e.extra.waits === 'main_line' && e.extra.until === undefined);
    mainLine();
    await trials._look();
    assert.deepEqual([state(), line().router], [['returned', 'time'], '192.168.9.1']);
  });

  it('the person hears once that it waits, and again when it is put back; after an hour it is in the list of problems', async () => {
    const told_ = () => w.db.prepare("SELECT event_type FROM notifications WHERE event_type LIKE 'net_trial_%' ORDER BY rowid").all().map((x) => x.event_type.slice(10));
    const problem = async () => (await require('../src/services/dashboardProblems').list()).problems.find((p) => p.kind === 'net_trial_waits');
    w.db.prepare('DELETE FROM notifications').run();
    await uplink({ router: '192.168.9.2' });
    jump();
    wait(trials.TRIAL_MS + 1);
    await trials._look();
    await trials._look();
    trials.stop();
    await trials.start();
    assert.deepEqual(told_(), ['started', 'waits']);
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE event_type = 'net_trial_waits' AND details LIKE ?").get(`%"trialId":${view().id},%`).n, 1);
    assert.equal(await problem(), undefined);
    wait(3600000);
    // it is not heard of any more: nobody can know when the main line is back
    online(gw, false);
    await trials._look();
    assert.equal(state()[0], 'trial');
    assert.deepEqual([(await problem()).severity, (await problem()).href], ['warning', '/logs']);
    mainLine();
    await trials._look();
    assert.deepEqual(told_(), ['started', 'waits', 'returned']);
    assert.equal(await problem(), undefined);
  });

  it('what the gateway last said counts as well', async () => {
    await uplink({ router: '192.168.9.2' });
    w.db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: ['failover-uplink'], uplink: { enabled: true, state: 'failover', active: 'backup' } } }), gw);
    wait(trials.TRIAL_MS + 1);
    await trials._look();
    assert.equal(view().waits, 'main_line');
  });

  it('by hand only when they say so anyway, and it can still be kept', async () => {
    await uplink({ router: '192.168.9.2' });
    trials.gatewayHas(gw);
    jump();
    wait(trials.TRIAL_MS + 1);
    await trials._look();
    const { id } = trials.running();
    assert.deepEqual(view().can, { keep: true, return: true });
    await assert.rejects(trials.giveBack(id, me()), { code: 'on_backup_line' });
    assert.equal(line().router, '192.168.9.2');
    const no = await kim.post(`/api/v1/net-trial/${id}/return`).send({});
    assert.deepEqual([no.status, no.body.code], [409, 'on_backup_line']);
    assert.equal((await kim.post(`/api/v1/net-trial/${id}/return`).send({ anyway: true })).status, 200);
    assert.deepEqual([state(), line().router], [['returned', 'person'], '192.168.9.1']);
  });

  it('kept, changed by the person, or the gateway is gone: it does not wait for ever', async () => {
    await uplink({ router: '192.168.9.2' });
    trials.gatewayHas(gw);
    jump();
    wait(trials.TRIAL_MS + 1);
    assert.equal(trials.keep(trials.running().id, me()).state, 'kept');
    await uplink({ router: '192.168.9.4' });
    wait(trials.TRIAL_MS + 1);
    features.set(gw, { uplink: { router: '192.168.9.5' } });
    await trials._look();
    assert.deepEqual([state()[0], line().router], ['changed', '192.168.9.5']);
    await uplink({ router: '192.168.9.6' });
    wait(trials.TRIAL_MS + 1);
    w.db.prepare('DELETE FROM peers WHERE id = ?').run(gw);
    await trials._look();
    assert.equal(trials.running(), null);
  });

  it('a real backup, and the gateway stays: it has what it had before the trial, the trial is over', async () => {
    const backup = require('../src/services/backup');
    require('../src/services/peers').rewriteWgConfig = async () => {};
    require('../src/services/routes').syncToCaddy = async () => {};
    await off();
    const file = JSON.parse(JSON.stringify(await backup.createBackup()));
    await backup.restoreBackup(file);
    const same = w.db.prepare('SELECT id FROM peers WHERE name = ?').get(`pi-${g}`).id;
    assert.deepEqual([same, dns.get(gw).enabled, line().router, state()[0], trials.running()], [gw, true, '192.168.9.1', 'replaced', null]);
    wait(trials.TRIAL_MS + 1);
    await trials._look();
    assert.equal(dns.get(gw).enabled, true);
  });

  it('a backup that is put in does not cut it off, and the DNS filter goes back all the same', async () => {
    await uplink({ router: '192.168.9.2' });
    jump();
    trials.dropAll();
    assert.deepEqual([state(), line().router], [['replaced', 'line_kept'], '192.168.9.2']);
    await off();
    wait(trials.TRIAL_MS + 1);
    await trials._look();
    assert.deepEqual([state()[0], dns.get(gw).enabled], ['returned', true]);
  });
});

describe('„Passt so“', () => {
  it('only once the gateway has it; away: has not begun there', async () => {
    online(gw, false);
    await off();
    assert.deepEqual([view().whyNot, view().gateways.map((x) => [x.has, x.online])], ['gateway_offline', [[false, false]]]);
    assert.throws(() => trials.keep(trials.running().id, me()), { code: 'gateway_offline' });
    online(gw, true);
    assert.equal(view().whyNot, 'gateway_waits');
    const c = await pull().expect(200);
    assert.equal(c.body.features.dns.enabled, false);
    assert.equal(view().can.keep, true);
    assert.equal(trials.keep(trials.running().id, me()).state, 'kept');
    wait(trials.TRIAL_MS + 1);
    await trials._look();
    assert.equal(dns.get(gw).enabled, false);
  });

  it('a gateway that asks and has it already counts; an old state does not', async () => {
    const old = (await pull().expect(200)).body.config_hash;
    await off();
    await pull(`/config/check?hash=${encodeURIComponent(old)}`).expect(200);
    assert.equal(view().whyNot, 'gateway_waits');
    const now = gateways.computeConfigHash(gw);
    await pull(`/config/check?hash=${encodeURIComponent(now)}`).expect(304);
    assert.equal(view().can.keep, true);
    // put back: what it has is asked anew
    await trials.giveBack(trials.running().id, me());
    assert.deepEqual([view().state, view().gateways[0].has], ['returned', false]);
    await pull(`/config/check?hash=${encodeURIComponent(old)}`).expect(304);
    assert.equal(view().gateways[0].has, true);
  });

  it('the page of an earlier trial hears of it as well, also after another one', async () => {
    await off();
    const first = trials.running().id;
    await trials.giveBack(first, me());
    await uplink({ router: '192.168.9.2' });
    await trials.giveBack(trials.running().id, me());
    assert.equal(trials.get(first, me()).gateways[0].has, false);
    await pull().expect(200);
    assert.equal(trials.get(first, me()).gateways[0].has, true);
  });

  it('one that is away does not hold up the other of the same home', async (t) => {
    const other = (await gateways.createGateway({ name: `pi-${++g}` })).peer.id;
    online(other, false);
    t.mock.method(require('../src/services/homeNetwork'), 'homeOf', () => [gw, other]);
    await off();
    assert.equal(view().whyNot, 'gateway_waits');
    trials.gatewayHas(gw);
    assert.equal(view().can.keep, true);
  });

  it('not somebody else, and never a place or a field nobody named', async () => {
    const alex = await w.person(`alex${++g}`);
    await off();
    trials.gatewayHas(gw);
    assert.throws(() => trials.keep(trials.running().id, { userId: alex.id, ip: OUT }), { code: 'not_yours' });
    await trials.giveBack(trials.running().id, me());
    const store = require('../src/services/netTrialGateway');
    for (const key of ['gateway:dns:1:upstream', 'gateway:uplink:1:limitMb', 'gateway:dhcp:1:stage', 'gateway:__proto__:1:enabled']) assert.equal(store.read(key), null, key);
    store.write({ [`gateway:dns:${gw}:allowAll`]: '["x.example.com"]' });
    assert.deepEqual(dns.get(gw).allowAll, []);
    await assert.rejects(trials.run({ place: 'gateway_dhcp', gateway: gw, userId: kim.id, change: async () => {} }), /unknown place/);
  });
});

describe('the backup line for Claude Code', () => {
  let access, entry;
  const ctx = (more = {}) => ({ access, userId: kim.id, requestId: null, undo: false, ...more });
  before(async () => { access = await w.access(kim, w.peer('werkstatt', '10.8.0.40')); entry = require('../src/services/mcp/catalog/changes').get('home.backup_line'); });

  it('refused while the gateway is on it, by its last switch or by what it says', async () => {
    const p = { gateway: gw, on: false };
    w.db.prepare("INSERT INTO uplink_events (peer_id, uid, kind, at, created_at) VALUES (?, 'u1', 'failover', 5, 5)").run(gw);
    await assert.rejects(entry.prepare(p, ctx()), (e) => e.extra.reason === 'on_backup_line');
    w.db.prepare('DELETE FROM uplink_events').run();
    w.db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: ['failover-uplink'], uplink: { enabled: true, state: 'failover', active: 'backup' } } }), gw);
    await assert.rejects(entry.prepare(p, ctx()), (e) => e.extra.reason === 'on_backup_line');
    online(gw, true);
    const r = await entry.prepare(p, ctx());
    assert.deepEqual(r.texts.warnings.map((x) => x.key.slice(9)), ['trial_first', 'trial_gateway', 'uplink_off_means']);
    assert.deepEqual(r.undo.params, { gateway: gw, on: true, router: '192.168.9.1', prefix: 24, address: '' });
  });

  it('says what is wrong before anybody is asked', async () => {
    for (const [p, field, reason] of [[{ router: 'x' }, 'router', 'invalid'], [{ address: '10.1.1.1' }, 'address', 'invalid'], [{ router: '' }, 'router', 'missing'], [{}, 'on', 'missing'], [{ limit: 5 }, 'limit', 'unknown']]) {
      await assert.rejects(entry.prepare({ gateway: gw, ...p }, ctx()), (e) => e.extra.field === field && e.extra.reason === reason, JSON.stringify(p));
    }
    await assert.rejects(entry.prepare({ gateway: gw, on: true }, ctx()), { code: 'no_change' });
    features.set(gw, { uplink: { enabled: false } });
    w.db.prepare('UPDATE gateway_meta SET last_health = ? WHERE peer_id = ?').run(JSON.stringify({ telemetry: { capabilities: ['dns'] } }), gw);
    await assert.rejects(entry.prepare({ gateway: gw, on: true }, ctx()), (e) => e.extra.reason === 'gateway_too_old');
  });

  it('every sentence is there in both languages', () => {
    for (const l of ['de', 'en']) for (const k of ['mcp.ui.trial.gateway_not_back', 'net_trial.err.gateway_waits', 'net_trial.err.gateway_offline', 'mcp.warn.uplink_off_means', 'mcp.warn.uplink_uses_data', 'mcp.warn.uplink_router_dhcp', ...['gateway_dns', 'gateway_uplink'].flatMap((p) => [`mcp.ui.trial.hint.${p}`, `mcp.ui.trial.works.text.${p}`, `mcp.ui.trial.works.note.${p}`])]) assert.ok(require(`../src/i18n/${l}.json`)[k], `${l} ${k}`);
  });
});
