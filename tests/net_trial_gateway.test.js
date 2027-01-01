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
