'use strict';

// What the independent review of the plans found (docs/feature-ki-assistent-plaene.md), kept as tests. The gateway, the web server
// and the authority are stubs.

process.env.GC_DEFAULT_LANGUAGE = 'de';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const OTP = require('otpauth');
const { world } = require('./helpers/plans');

let w;
before(async () => { w = await world(); await w.areas(w.ALL); });
after(() => w.close());
beforeEach(() => {
  w.fresh(); w.telemetry();
  w.settings.set(`zigbee_channel_plan_${w.gateway}`, 'null');
  w.settings.set('assistant.plans_stopped', '');
  w.db.prepare('UPDATE routes SET enabled = 1').run();
  w.db.prepare("UPDATE peers SET name = 'Zuhause' WHERE id = ?").run(w.gateway);
  w.db.prepare("UPDATE peers SET name = 'Laptop-Alt' WHERE id = ?").run(w.device);
  w.dns.updateProfile(w.gateway, w.kids, { name: 'Kinder', deny: ['alt.example.net'], allow: [], devices: [] });
});

const zd = () => require('../src/services/zigbeeDiag');
const channel = () => ({ action: 'zigbee_channel', gateway: w.gateway, channel: 25 });
const haus = () => ({ action: 'gateway_rename', gateway: w.gateway, name: 'Haus' });
const off = [{ action: 'route_off', route: '[Domain-1]' }];
const undo = (p, who = w.me, x = {}) => who.post(`${w.P}/${p.id}/undo`, { digest: p.digest, ...x });
const undone = async (p) => { await undo(p).expect(202); return w.rest(p.id); };
const stopAll = async (who = w.me) => (await who.post(`${w.P}/stop-all`).expect(200)).body;
const codes = (p, i = 0) => p.steps[i].warnings.map((x) => x.code);
async function swap(service, name, fn, run) { const was = service[name]; service[name] = fn; try { return await run(was); } finally { service[name] = was; } }

describe('the emergency stop and what is set for the night', () => {
  it('calls it off though the gateway has another name by now, in the same plan or by hand', async () => {
    for (const byHand of [false, true]) {
      const p = await w.propose('Wechsle den Zigbee-Kanal auf 25 und benenne das Gateway in Haus um.', byHand ? [channel()] : [channel(), haus()]);
      await w.go(p);
      if (byHand) w.db.prepare("UPDATE peers SET name = 'Keller' WHERE id = ?").run(w.gateway);
      const v = (await w.me.get(`${w.P}/settings`)).body;
      assert.deepEqual(v.planned.map((x) => [x.planId, x.gateway, x.to]), [[p.id, byHand ? 'Keller' : 'Haus', 25]]);
      const r = await stopAll();
      assert.deepEqual([r.calledOff, r.planned, zd().planned(w.gateway)], [1, [], null]);
      assert.equal((await w.plan(p.id)).steps[0].state, 'undone');
      w.settings.set('assistant.plans_stopped', '');
      w.db.prepare("UPDATE peers SET name = 'Zuhause' WHERE id = ?").run(w.gateway);
      w.fresh();
    }
  });

  it('calls it off though the gateway is away and reports nothing', async () => {
    const p = await w.propose('Wechsle den Zigbee-Kanal auf 25.', [channel()]);
    await w.go(p);
    w.db.prepare("UPDATE gateway_meta SET last_health = '{}', alive = 0 WHERE peer_id = ?").run(w.gateway);
    assert.equal((await stopAll()).calledOff, 1);
    assert.equal(zd().planned(w.gateway), null);
  });

  it('what could not be called off is said, and does not run at night while the stop is on', async () => {
    const p = await w.propose('Wechsle den Zigbee-Kanal auf 25.', [channel()]);
    await w.go(p);
    const r = await swap(zd(), 'callOffAssistant', () => { throw new Error('disk'); }, () => stopAll());
    assert.deepEqual([r.calledOff, r.planned.map((x) => x.planId)], [0, [p.id]]);
    assert.equal(JSON.parse(w.log('assistant_plans_stopped').details).notCalledOff, 1);
    const key = `zigbee_channel_plan_${w.gateway}`;
    const due = () => w.settings.set(key, JSON.stringify({ ...JSON.parse(w.settings.get(key)), at: Date.now() - 1 }));
    due();
    const g = require('../src/services/gatewayFeatures').needGateway(w.gateway);
    assert.equal(await zd().runPlanned(g, Date.now()), 'skipped');
    assert.equal(w.gatewayCalls.length, 0);
    assert.equal(JSON.parse(w.log('zigbee_channel_skipped').details).reason, 'assistant_stopped');
    // the change of a person goes on
    await zd().channelChange(w.gateway, { channel: 11, at: 'night', confirm: true }, {});
    due();
    await zd().runPlanned(g, Date.now());
    assert.deepEqual(w.gatewayCalls.map((c) => c.body), [{ channel: 11 }]);
  });

  it('a change that is being sent right then cannot be held, but it is said', async () => {
    const p = await w.propose('Wechsle den Zigbee-Kanal auf 25.', [channel()]);
    await w.go(p);
    const key = `zigbee_channel_plan_${w.gateway}`;
    w.settings.set(key, JSON.stringify({ ...JSON.parse(w.settings.get(key)), at: Date.now() - 1 }));
    let go; const held = new Promise((r) => { go = r; });
    w.answers['/api/radio/zigbee/channel/change'] = async () => { await held; return { status: 202, body: { job: { state: 'running', to: 25 } } }; };
    const run = zd().runPlanned(require('../src/services/gatewayFeatures').needGateway(w.gateway), Date.now());
    const r = await stopAll();
    assert.deepEqual([r.calledOff, r.planned, r.sending], [0, [], [{ planId: p.id, gateway: 'Zuhause', to: 25 }]]);
    assert.equal(JSON.parse(w.log('assistant_plans_stopped').details).sending, 1);
    go();
    assert.equal(await run, 'sent');
    assert.deepEqual((await w.me.get(`${w.P}/settings`)).body.sending, []);
  });

  it('stopped during the step and the server ended: called off at the start', async () => {
    const p = await w.propose('Wechsle den Zigbee-Kanal auf 25.', [channel()]);
    w.store.move(p.id, 'open', 'running', { phase: 'apply', approved_upto: 1, decided_by: w.adminId, decided_name: 'Kim', started_at: Date.now() });
    w.store.setStep(p.id, 1, { state: 'running', countedAt: Date.now(), was: { planned: null } });
    await zd().channelChangeLogged(w.gateway, { channel: 25, at: 'night', confirm: true }, { plan: p.id });
    w.settings.set('assistant.plans_stopped', JSON.stringify({ by: 'Kim', at: Date.now() }));
    w.plans.halt(); w.plans.start();
    assert.equal(zd().planned(w.gateway), null);
    assert.equal((await w.plan(p.id)).steps[0].state, 'undone');
  });
});

describe('taking back measures what the step changed', () => {
  it('a new name of the gateway in the same plan or by hand does not stand in the way', async () => {
    const p = await w.propose('Sperr video.example.com für die Kinder und benenne das Gateway in Haus um.', [{ action: 'dns_block', gateway: w.gateway, profile: 'Kinder', page: '[Domain-1]' }, haus()]);
    assert.equal((await w.go(p)).can.undo, true);
    assert.deepEqual((await undone(p)).steps.map((s) => s.state), ['undone', 'undone']);
    assert.deepEqual([w.kid().deny, w.db.prepare('SELECT name FROM peers WHERE id = ?').get(w.gateway).name], [['alt.example.net'], 'Zuhause']);
    const q = await w.propose('Sperr video.example.com für die Kinder.', [{ action: 'dns_block', profile: 'Kinder', page: '[Domain-1]' }]);
    await w.go(q);
    w.db.prepare("UPDATE peers SET name = 'Keller' WHERE id = ?").run(w.gateway);
    w.dns.updateProfile(w.gateway, w.kids, { name: 'Kids' });
    assert.equal((await undone(q)).steps[0].state, 'undone');
  });
  it('the change of the channel as well', async () => {
    const p = await w.propose('Wechsle den Zigbee-Kanal auf 25 und benenne das Gateway in Haus um.', [channel(), haus()]);
    await w.go(p);
    assert.deepEqual((await undone(p)).steps.map((s) => s.state), ['undone', 'undone']);
    assert.equal(zd().planned(w.gateway), null);
  });
});

describe('a certificate', () => {
  const tls = () => require('../src/services/tlsGuard');
  const retry = [{ action: 'cert_retry', route: '[Domain-1]' }];
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString();
  const state = (s, until) => w.db.prepare("INSERT INTO tls_status (host, state, not_after) VALUES ('cloud.example.com', @s, @n) ON CONFLICT(host) DO UPDATE SET state = @s, not_after = @n").run({ s, n: until });
  before(() => w.route('cloud.example.com'));

  it('the old one found again is never „the new one“; waiting is not „checked“', async () => {
    state('issued', day(10));
    const old = w.db.prepare("SELECT not_after FROM tls_status WHERE host = 'cloud.example.com'").get().not_after;
    const p = await w.propose('Fordere das Zertifikat für cloud.example.com neu an.', retry);
    // the inventory comes along while the step waits and reads the certificate that is still there
    const r = await swap(tls(), 'retryHost', async () => { state('pending', old); setTimeout(() => state('issued', old), 10); }, () => w.go(p));
    assert.deepEqual([r.state, r.steps[0].confirmed, r.result.unconfirmed, r.result.title.text], ['done', false, [1], 'Erledigt, eine Bestätigung steht noch aus.']);
    assert.match(r.steps[0].result.text, /dauert noch/);
    assert.deepEqual((({ done, unconfirmed }) => [done, unconfirmed])((await w.me.get(`${w.P}/settings`)).body.stats.find((s) => s.action === 'cert_retry')), [0, 1]);
  });
  it('a later date is the new one', async () => {
    state('issued', day(10));
    const p = await w.propose('Fordere das Zertifikat für cloud.example.com neu an.', retry);
    const r = await swap(tls(), 'retryHost', async () => state('issued', day(90)), () => w.go(p));
    assert.deepEqual([r.steps[0].confirmed, r.result.title.text], [true, 'Alles erledigt und geprüft.']);
  });
});

describe('dns_allow', () => {
  const allow = [{ action: 'dns_allow', profile: 'Kinder', page: '[Domain-1]' }];
  it('interrupted before it did anything: it says so and can be approved again', async () => {
    for (const was of [undefined, null]) {
      const p = await w.propose('Erlaube video.example.com für die Kinder.', allow);
      w.store.move(p.id, 'open', 'running', { phase: 'apply', approved_upto: 1, decided_by: w.adminId, decided_name: 'Kim', started_at: Date.now() });
      w.store.setStep(p.id, 1, { state: 'running', countedAt: Date.now(), ...(was === null ? {} : { was: { gateway: w.gateway, profile: w.kids, page: 'video.example.com', denied: false, allowed: false } }) });
      w.plans.halt(); w.plans.start();
      const r = await w.plan(p.id);
      assert.deepEqual([r.state, r.steps[0].state, r.can.approve, w.kid().allow], ['interrupted', 'waiting', [1], []]);
      await w.me.post(`${w.P}/${p.id}/renew`).expect(409);
      w.fresh();
    }
  });
  it('a call without effect is noticed', async () => {
    const p = await w.propose('Erlaube video.example.com für die Kinder.', allow);
    const r = await swap(w.dns, 'updateProfile', () => {}, () => w.go(p));
    assert.deepEqual([r.state, r.steps[0].state, r.steps[0].confirmed], ['failed', 'failed', null]);
  });
  it('is of medium risk and says that it goes before every list — but not when it only takes a block away', async () => {
    const p = await w.propose('Erlaube video.example.com für die Kinder.', allow);
    assert.deepEqual([p.risk, codes(p)], ['medium', ['allow_wins']]);
    w.dns.updateProfile(w.gateway, w.kids, { deny: ['video.example.com'] });
    assert.deepEqual(codes(await w.propose('Erlaube video.example.com für die Kinder.', allow)), []);
  });
});

describe('backups', () => {
  const ab = () => require('../src/services/autobackup');
  const bk = () => require('../src/services/backup');
  const step = [{ action: 'backup_create' }];
  const GOOD = '{"plugins_incomplete":[],"data":{}}';
  const BAD = '{"plugins_incomplete":[{"id":"x","parts":[]}],"data":{}}';
  const put = (day, text) => { const f = path.join(ab().BACKUP_DIR, `gatecontrol-202601${String(day).padStart(2, '0')}-030000.json`); fs.writeFileSync(f, text); fs.utimesSync(f, new Date(2026, 0, day), new Date(2026, 0, day)); };
  const good = () => ab().filesWithInfo().filter((f) => f.incomplete.length === 0).length;
  const writes = (text, incomplete = []) => async (f) => { fs.writeFileSync(f, text); return { incomplete }; };
  beforeEach(() => { fs.rmSync(ab().BACKUP_DIR, { recursive: true, force: true }); fs.mkdirSync(ab().BACKUP_DIR, { recursive: true }); });
  after(() => ab().updateSettings({ retention: 5 }));

  it('an incomplete one counts for the day: no second plan pushes out another good one', async () => {
    for (let i = 1; i <= 5; i++) put(i, GOOD);
    await swap(bk(), 'writeBackupFile', writes(BAD, [{ id: 'x', name: 'X', parts: [] }]), async () => {
      const p = await w.propose('Leg eine Sicherung an.', step);
      const r = await w.go(p);
      assert.deepEqual([r.steps[0].state, good()], ['failed', 4]);
      assert.match(await w.refused('Leg eine Sicherung an.', step), /heute/i);
      assert.equal((await w.me.post(`${w.P}/${p.id}/renew`).expect(409)).body.reason, 'backup_today');
    });
  });
  it('written and then failed: it counts for the day as well, a failed write does not', async () => {
    const activity = require('../src/services/activity');
    for (let i = 1; i <= 5; i++) put(i, GOOD);
    await swap(bk(), 'writeBackupFile', async () => { throw new Error('disk'); }, async () => assert.equal((await w.go(await w.propose('Leg eine Sicherung an.', step))).steps[0].state, 'failed'));
    await swap(bk(), 'writeBackupFile', writes(GOOD), () => swap(activity, 'log', null, async (log) => {
      activity.log = (type, ...a) => { if (type === 'autobackup_created') throw new Error('full'); return log(type, ...a); };
      const p = await w.propose('Leg eine Sicherung an.', step);
      const r = await w.go(p);
      assert.equal(r.steps[0].state, 'failed');
      assert.match(w.store.steps(p.id)[0].applied.file, /^gatecontrol-/);
      assert.match(await w.refused('Leg eine Sicherung an.', step), /heute/i);
    }));
  });
  it('the automatic backup: incomplete ones make room first, the last complete one never goes', async () => {
    for (let i = 1; i <= 5; i++) put(i, GOOD);
    await swap(bk(), 'writeBackupFile', writes(BAD, [{ id: 'x', name: 'X', parts: [] }]), async () => {
      for (let i = 0; i < 3; i++) { await ab().runBackup({ offsite: false }); await w.sleep(1010); }
      assert.deepEqual([ab().listBackupFiles().length, good()], [5, 4]);
      ab().updateSettings({ retention: 1 });
      await ab().runBackup({ offsite: false });
      assert.deepEqual([ab().listBackupFiles().length, good()], [2, 1], 'one more than set, but it is the last that can be used');
    });
    await w.sleep(1010);
    await swap(bk(), 'writeBackupFile', writes(GOOD), () => ab().runBackup({ offsite: false }));
    assert.deepEqual([ab().listBackupFiles().length, good()], [1, 1]);
  });
  it('one that cannot be read back pushes out nothing', async () => {
    ab().updateSettings({ retention: 2 });
    put(1, GOOD); put(2, GOOD);
    await swap(bk(), 'writeBackupFile', writes('{"pl'), () => ab().runBackup({ offsite: false }));
    assert.equal(ab().filesWithInfo().filter((f) => Array.isArray(f.incomplete)).length, 2);
    // nothing is cleaned up now: that is told to the administrator, not only to the log of the server
    const said = w.log('autobackup_incomplete');
    assert.match(said.message, /could not be read back.*not cleaned up/);
    assert.deepEqual([said.severity, JSON.parse(said.details).unreadable], ['warning', true]);
  });
  it('surplus(): the oldest go, unknown (old) files count as complete', () => {
    const f = (name, incomplete) => ({ filename: name, incomplete });
    const names = (list, keep) => ab().surplus(list, keep).map((x) => x.filename);
    assert.deepEqual(names([f('d', []), f('c', null), f('b', null), f('a', [])], 2), ['a', 'b']);
    assert.deepEqual(names([f('d', [1]), f('c', []), f('b', [1]), f('a', [])], 2), ['b', 'a']);
    assert.deepEqual(names([f('c', [1]), f('b', [1]), f('a', [])], 1), ['b']);
    assert.deepEqual(names([f('c', [1]), f('b', [1]), f('a', [1])], 1), ['a', 'b']);
    assert.deepEqual(names([f('a', [])], 1), []);
  });
});

describe('a route', () => {
  let id;
  before(() => { id = w.route('laden.example.com', { external: 1, gateway: w.gateway }); });
  const set = (cols) => w.db.prepare(`UPDATE routes SET ${Object.keys(cols).map((c) => `${c} = @${c}`).join(', ')} WHERE id = ${id}`).run(cols);
  beforeEach(() => { set({ user_ids: null, acl_people: 1, ip_filter_mode: null, ip_filter_rules: null, mtls_enabled: 0, mtls_ca_pem: null, https_enabled: 1, basic_auth_user: null, basic_auth_password_hash: null, enabled: 0, target_lan_host: '192.0.2.10', target_lan_port: 80, acl_enabled: 1, basic_auth_enabled: 0, ip_filter_enabled: 0 }); w.db.prepare('DELETE FROM route_auth').run(); w.db.prepare('DELETE FROM route_peer_acl').run(); w.db.prepare('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)').run(id, w.gateway); });
  const on = [{ action: 'route_on', route: '[Domain-1]' }];

  it('names device and port behind it and whether something protects it', async () => {
    const p = await w.propose('Schalte laden.example.com ein.', on);
    assert.deepEqual([p.steps[0].after.text, codes(p)], ['An, Ziel: Zuhause, 192.0.2.10:80', ['public_guarded']]);
    set({ acl_enabled: 0 });
    assert.deepEqual(codes(await w.propose('Schalte laden.example.com ein.', on)), ['public_open']);
    assert.ok(!JSON.stringify(w.store.steps(p.id)[0].stand).includes('password'));
  });
  it('calls it protected only when strangers are really kept out', async () => {
    const acl = (n) => { w.db.prepare('DELETE FROM route_peer_acl').run(); if (n) w.db.prepare('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)').run(id, w.gateway); };
    const login = () => w.db.prepare("INSERT INTO route_auth (route_id, auth_type) VALUES (?, 'password')").run(id);
    const rules = JSON.stringify([{ type: 'ip', value: '203.0.113.7' }]);
    const cases = [
      ['no guard', false, () => {}],
      ['ACL without entries', 'public_nobody', () => set({ acl_enabled: 1 })],
      ['ACL with a device', true, () => { set({ acl_enabled: 1 }); acl(1); }],
      ['ACL with a person who has no device', 'public_nobody', () => set({ acl_enabled: 1, user_ids: JSON.stringify([w.adminId]) })],
      ['a person, but persons do not count here', 'public_nobody', () => set({ acl_enabled: 1, acl_people: 0, user_ids: JSON.stringify([w.adminId]) })],
      ['block list', false, () => set({ ip_filter_enabled: 1, ip_filter_mode: 'blacklist', ip_filter_rules: rules })],
      ['allow list', true, () => set({ ip_filter_enabled: 1, ip_filter_mode: 'whitelist', ip_filter_rules: rules })],
      ['allow list nobody can read', false, () => set({ ip_filter_enabled: 1, ip_filter_mode: 'whitelist', ip_filter_rules: '{' })],
      ['basic auth', true, () => set({ basic_auth_enabled: 1, basic_auth_user: 'x', basic_auth_password_hash: 'y' })],
      ['basic auth without an account', false, () => { set({ basic_auth_enabled: 1 }); login(); }],
      ['login', true, login],
      ['client certificate', true, () => set({ mtls_enabled: 1, mtls_ca_pem: 'pem' })],
      ['client certificate without HTTPS', false, () => set({ mtls_enabled: 1, mtls_ca_pem: 'pem', https_enabled: 0 })],
    ];
    for (const [name, on2, make] of cases) {
      w.fresh(); acl(0); w.db.prepare('DELETE FROM route_auth').run();
      set({ acl_enabled: 0, acl_people: 1, user_ids: null, ip_filter_enabled: 0, basic_auth_enabled: 0, basic_auth_user: null, basic_auth_password_hash: null, mtls_enabled: 0, mtls_ca_pem: null, https_enabled: 1 });
      make();
      assert.deepEqual(codes(await w.propose('Schalte laden.example.com ein.', on)), [typeof on2 === 'string' ? on2 : (on2 ? 'public_guarded' : 'public_open')], name);
    }
    // the empty list of GateControl's own address does not count
    const config = require('../config/default');
    const was = config.app.baseUrl;
    config.app.baseUrl = 'https://laden.example.com';
    try {
      w.fresh(); acl(0);
      set({ acl_enabled: 1, https_enabled: 1, mtls_enabled: 0, user_ids: null, target_kind: 'peer', peer_id: null, target_ip: '127.0.0.1', target_port: config.app.port });
      assert.deepEqual(codes(await w.propose('Schalte laden.example.com ein.', on)), ['public_open'], 'GateControl itself');
    } finally { config.app.baseUrl = was; }
    // none of the web guards stands before a TCP route
    const tcp = w.route('tcp.example.com', { type: 'l4', port: '9100', external: 1 });
    w.db.prepare('UPDATE routes SET enabled = 0, acl_enabled = 1, basic_auth_enabled = 1 WHERE id = ?').run(tcp);
    w.db.prepare('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)').run(tcp, w.gateway);
    w.fresh();
    assert.ok(codes(await w.propose('Schalte tcp.example.com ein.', on)).includes('public_open'));
  });
  it('another target or another protection since the plan: it stops', async () => {
    const changes = [() => set({ target_lan_host: '192.0.2.99' }), () => set({ target_lan_port: 5000 }), () => set({ target_port: 81 }), () => set({ acl_enabled: 0 }), () => set({ basic_auth_enabled: 1 }), () => set({ ip_filter_enabled: 1 }), () => set({ user_ids: JSON.stringify([w.adminId]) }),
      () => w.db.prepare("INSERT INTO route_auth (route_id, auth_type) VALUES (?, 'password')").run(id), () => w.db.prepare('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)').run(id, w.device)];
    for (const change of changes) {
      const p = await w.propose('Schalte laden.example.com ein.', on);
      change();
      const r = await w.go(p);
      assert.deepEqual([r.result.code, w.db.prepare('SELECT enabled FROM routes WHERE id = ?').get(id).enabled], ['changed', 0], change.toString());
    }
  });
  it('switching it on again when taking back holds to the same', async () => {
    set({ enabled: 1 });
    const p = await w.propose('Schalte laden.example.com aus.', [{ action: 'route_off', route: '[Domain-1]' }]);
    await w.go(p);
    set({ acl_enabled: 0 });
    assert.equal((await undo(p).expect(409)).body.code, 'undo_changed');
  });
  it('a range of ports that holds one of GateControl’s own is never switched off', () => {
    const { ACTIONS } = require('../src/services/assistant/plans/actions');
    const config = require('../config/default');
    const was = config.app.baseUrl;
    config.app.baseUrl = 'https://gc.example.net:8443';
    try {
      for (const [port, code] of [['8443', 'route_own'], ['8443-8450', 'route_own'], ['8400-8500', 'route_own'], ['400-500', 'route_own'], ['9000-9100', null]]) {
        const r = w.route(`tcp${port}.example.com`, { type: 'l4', port });
        const prepare = () => ACTIONS.get('route_off').prepare({ route: r }, { hosts: [] });
        if (code) assert.throws(prepare, (e) => e.code === code, port); else assert.ok(prepare());
      }
    } finally { config.app.baseUrl = was; }
  });
});

describe('a target the model chose', () => {
  it('is marked at its step, for every kind; what the person named is not', async () => {
    w.route('bank.example.org');
    const p = await w.propose('Räum bitte mal auf.', off, { before: [{ name: 'routes_and_certificates' }] });
    assert.deepEqual([codes(p), p.tainted], [['target_not_named'], true]);
    assert.equal(p.steps[0].warnings[0].text, 'Dieses Ziel hat der Assistent ausgesucht, du hast es nicht genannt.');
    const only = async (q, steps) => codes(await w.propose(q, steps)).filter((c) => c === 'target_not_named').length;
    assert.equal(await only('Benenne ein Gerät in Laptop-Neu um.', [{ action: 'device_rename', device: 'Laptop-Alt', name: 'Laptop-Neu' }]), 1);
    assert.equal(await only('Benenne laptop-alt in Laptop-Neu um.', [{ action: 'device_rename', device: 'Laptop-Alt', name: 'Laptop-Neu' }]), 0);
    assert.equal(await only('Sperr video.example.com.', [{ action: 'dns_block', profile: 'Kinder', page: '[Domain-1]' }]), 1);
    // it stays when the plan is made anew
    await w.me.post(`${w.P}/${p.id}/reject`).expect(200);
    assert.deepEqual(codes((await w.me.post(`${w.P}/${p.id}/renew`).expect(201)).body.plan), ['target_not_named']);
  });
  it('the only gateway is no choice, one of two is', async () => {
    const test = () => [{ action: 'selftest_run', gateway: w.gateway }];
    assert.deepEqual(codes(await w.propose('Starte den Selbsttest.', test())), []);
    require('../src/services/license')._overrideForTest({ gateway_peers: 10 });
    const second = (await w.gateways.createGateway({ name: 'Werkstatt' })).peer.id;
    try {
      assert.deepEqual(codes(await w.propose('Starte den Selbsttest.', test())), ['target_not_named']);
      assert.deepEqual(codes(await w.propose('Starte den Selbsttest von Zuhause.', test())), []);
      assert.deepEqual(codes(await w.propose('Starte den Selbsttest.', test(), { extra: { context: { page: 'gateway', id: w.gateway } } })), []);
    } finally { w.db.prepare('DELETE FROM peers WHERE id = ?').run(second); }
  });
});

describe('what a name looks like', () => {
  it('blank-looking characters disappear; two names that read the same are not told apart by guessing', async () => {
    const text = require('../src/services/assistant/plans/text');
    for (const c of ['\u3164', '\uFFA0', '\u115F', '\u2800', '\u034F', '\uFE0F', '\u180B', '\u200B', '\u2066', '\u{E0100}']) assert.equal(text.clean(`a${c}b`), 'ab', c.codePointAt(0).toString(16));
    const twin = w.dns.createProfile(w.gateway, { name: 'Kinder\u3164' }).id;
    try { assert.match(await w.refused('Sperr video.example.com für Kinder.', [{ action: 'dns_block', profile: 'Kinder', page: '[Domain-1]' }]), /mehrere/); } finally { w.dns.deleteProfile(w.gateway, twin); }
  });
  it('xn-- is said in letters', async () => {
    const p = await w.propose('Sperr b\u0430nk.example.org für die Kinder.', [{ action: 'dns_block', profile: 'Kinder', page: '[Domain-1]' }]);
    assert.match(p.steps[0].title.text, /xn--/);
    assert.deepEqual(codes(p), ['readable_name']);
    assert.match(p.steps[0].warnings[0].text, /b\u0430nk\.example\.org/);
  });
});

describe('limits and switches', () => {
  it('the day begins at midnight also when the clock changes', () => {
    const { midnight } = require('../src/services/assistant/plans/actions/common');
    const router = require('../src/services/notify/router');
    const was = router.serverTz;
    router.serverTz = () => 'Europe/Berlin';
    try {
      for (const [now, start] of [['2026-10-25T10:00:00Z', '2026-10-24T22:00:00.000Z'], ['2026-10-25T22:59:59.500Z', '2026-10-24T22:00:00.000Z'], ['2026-10-24T22:30:00Z', '2026-10-24T22:00:00.000Z'], ['2026-03-29T10:00:00Z', '2026-03-28T23:00:00.000Z'], ['2026-03-29T00:30:00Z', '2026-03-28T23:00:00.000Z'], ['2026-12-28T12:00:00Z', '2026-12-27T23:00:00.000Z']]) {
        assert.equal(new Date(midnight(Date.parse(now))).toISOString(), start, now);
      }
    } finally { router.serverTz = was; }
  });
  it('making a plan anew asks before it replaces another open one', async () => {
    const a = await w.propose('Schalte fotos.example.com aus.', off);
    await w.me.post(`${w.P}/${a.id}/reject`).expect(200);
    const b = await w.propose('Benenne Laptop-Alt in Laptop-Neu um.', [{ action: 'device_rename', device: 'Laptop-Alt', name: 'Laptop-Neu' }], { extra: { conversationId: a.conversationId } });
    const r = await w.me.post(`${w.P}/${a.id}/renew`).expect(409);
    assert.deepEqual([r.body.code, r.body.planId, (await w.plan(b.id)).state], ['would_replace', b.id, 'open']);
    const c = (await w.me.post(`${w.P}/${a.id}/renew`, { replace: true }).expect(201)).body.plan;
    assert.deepEqual((({ state, replacedBy }) => [state, replacedBy])(await w.plan(b.id)), ['replaced', c.id]);
  });
  it('five open plans of one person do not keep the others from theirs', async () => {
    const o = await w.makeLogin('viele');
    for (let i = 0; i < 5; i++) await w.propose('Schalte fotos.example.com aus.', off, { who: o });
    assert.match(await w.refused('Schalte fotos.example.com aus.', off, { who: o }), /Von dir/);
    const mine = await w.propose('Schalte fotos.example.com aus.', off);
    // all together there is an end as well
    const row = w.store.plan(mine.id);
    for (let i = 0; i < 14; i++) w.store.create({ trigger: 'chat', requestedBy: 1000 + i, requestedName: 'x', expiresAt: row.expires_at }, w.store.steps(mine.id));
    assert.match(await w.refused('Schalte fotos.example.com aus.', off), /insgesamt/);
  });
  it('progress is not shown any more to somebody who lost the right in between', async () => {
    const o = await w.makeLogin('strom');
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    const server = http.createServer(w.app).listen(0, '127.0.0.1');
    await new Promise((r) => { server.once('listening', r); });
    try {
      const cookie = (await o.get(`${w.P}/${p.id}`)).request.header.Cookie || o.agent.jar.getCookies({ domain: '127.0.0.1', path: '/', secure: false, script: false }).toValueString();
      let got = '';
      const ended = new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port: server.address().port, path: `${w.P}/${p.id}/events?after=0`, headers: { Cookie: cookie } }, (res) => {
          assert.equal(res.statusCode, 200);
          res.on('data', (c) => { got += c; if (/event: created/.test(got) && !req.done) { req.done = true; w.db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(o.id); w.me.post(`${w.P}/${p.id}/reject`).then(() => {}, reject); } });
          res.on('end', resolve);
        });
        req.on('error', reject);
      });
      await ended;
      assert.ok(!/event: ended|rejected/.test(got), got.slice(-300));
    } finally { server.close(); server.closeAllConnections(); }
  });
});

describe('confirming with the code of the 2FA app', () => {
  const codeOf = (secret) => new OTP.TOTP({ secret: OTP.Secret.fromBase32(secret), digits: 6, period: 30 }).generate();
  /** Another time window, without waiting for it: the used codes are forgotten. */
  const later = () => w.db.prepare('DELETE FROM admin_totp_used').run();
  /** A person with 2FA switched on, whatever the way there asks for. */
  async function withCode(name, aged = true) {
    const o = await w.makeLogin(name);
    const s = (await o.post('/api/v1/profile/2fa/setup', { confirm: { password: 'OtherPass123!' } }).expect(200)).body.data;
    const used = codeOf(s.secret);
    await o.post('/api/v1/profile/2fa/confirm', { code: used, confirm: { password: 'OtherPass123!' } }).expect(200);
    if (aged) w.ageFactors(o.id);
    return { o, secret: s.secret, used };
  }

  it('asks for the code and nothing else, once for each purpose', async () => {
    const { o, secret, used } = await withCode('mitcode');
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    const begin = async (what = 'approve') => (await o.post(`${w.P}/${p.id}/confirm`, { digest: p.digest, for: what }).expect(200)).body;
    const approve = (confirmation) => w.approve(p, 1, o, confirmation ? { confirmation } : {});
    assert.equal((await w.plan(p.id, o)).needsConfirm, true);
    assert.equal((await approve().expect(403)).body.code, 'confirm_required');
    assert.deepEqual((await begin()).methods, { passkey: false, totp: true, password: false });
    assert.equal((await approve({ password: 'OtherPass123!' }).expect(403)).body.code, 'confirm_failed', 'the password is not enough');
    await begin();
    assert.equal((await approve({ code: used }).expect(403)).body.code, 'confirm_failed', 'used before');
    await begin();
    assert.equal((await approve({ code: '000000' }).expect(403)).body.code, 'confirm_failed');
    later();
    await begin();
    const good = codeOf(secret);
    const two = await Promise.all([approve({ code: good }), approve({ code: good })]);
    assert.deepEqual(two.map((r) => r.status).sort()[0], 202, JSON.stringify(two.map((r) => r.body.code)));
    assert.equal(two.filter((r) => r.status === 202).length, 1);
    await w.rest(p.id);
    await begin('undo');
    assert.equal((await undo(p, o, { confirmation: { code: good } }).expect(403)).body.code, 'confirm_failed', 'the same code again');
    later();
    await begin('approve');
    assert.equal((await undo(p, o, { confirmation: { code: codeOf(secret) } }).expect(409)).body.code, 'confirm_expired', 'begun for something else');
    await begin('undo');
    await undo(p, o, { confirmation: { code: codeOf(secret) } }).expect(202);
    assert.equal((await w.rest(p.id)).steps[0].state, 'undone');
  });
  it('lifting the emergency stop', async () => {
    const { o, secret } = await withCode('mitcode2');
    await stopAll(o);
    later();
    assert.deepEqual((await o.post(`${w.P}/resume/confirm`).expect(200)).body.methods.totp, true);
    assert.equal((await o.post(`${w.P}/resume`, { confirmation: { code: codeOf(secret) } }).expect(200)).body.stopped, null);
  });
  it('a code set up a moment ago does not count yet; the password goes on', async () => {
    const { o, secret } = await withCode('frisch', false);
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    const begin = async () => (await o.post(`${w.P}/${p.id}/confirm`, { digest: p.digest, for: 'approve' }).expect(200)).body.methods;
    const m = await begin();
    assert.deepEqual([m.totp, m.password], [false, true]);
    assert.ok(Date.parse(m.waiting) > Date.now() + 23 * 3600000);
    later();
    assert.equal((await w.approve(p, 1, o, { confirmation: { code: codeOf(secret) } }).expect(403)).body.code, 'confirm_failed');
    await begin();
    await w.approve(p, 1, o, { confirmation: { password: 'OtherPass123!' } }).expect(202);
    await w.rest(p.id);
  });
  it('after removing the own last factor the password alone does not do, and the answer says from when on', async () => {
    const o = await w.makeLogin('entfernt');
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    const confirm = () => o.post(`${w.P}/${p.id}/confirm`, { digest: p.digest, for: 'approve' });
    await confirm().expect(200);
    w.db.prepare("UPDATE users SET factor_removed_at = datetime('now') WHERE id = ?").run(o.id);
    // begun before: not a way past it
    const late = (await w.approve(p, 1, o, { confirmation: { password: 'OtherPass123!' } }).expect(409)).body;
    assert.deepEqual([late.code, late.methods.held], ['confirm_unavailable', true]);
    await stopAll(o);
    for (const r of [await confirm().expect(409), await o.post(`${w.P}/resume/confirm`).expect(409)]) {
      assert.deepEqual([r.body.code, r.body.methods.none, r.body.methods.held], ['confirm_unavailable', true, true]);
      assert.ok(Date.parse(r.body.methods.waiting) > Date.now() + 23 * 3600000);
      assert.match(r.body.error, /entfernt.*Passwort/);
      assert.ok(!r.body.error.includes('{{'), r.body.error);
    }
    w.db.prepare("UPDATE users SET factor_removed_at = datetime('now', '-25 hours') WHERE id = ?").run(o.id);
    await o.post(`${w.P}/resume/confirm`).expect(200);
  });
  it('wrong tries in one login do not lock the others of the same person', async () => {
    const o = await w.makeLogin('zweimal');
    const other = await w.login('zweimal', 'OtherPass123!');
    const p = await w.propose('Schalte fotos.example.com aus.', off);
    const go = async (who, password) => { await who.post(`${w.P}/${p.id}/confirm`, { digest: p.digest, for: 'approve' }).expect(200); return w.approve(p, 1, who, { confirmation: { password } }); };
    for (let i = 0; i < 5; i++) assert.equal((await go(o, 'nein')).body.code, 'confirm_failed');
    assert.equal((await go(o, 'OtherPass123!')).body.code, 'confirm_locked');
    assert.equal((await go(other, 'OtherPass123!')).status, 202);
    await w.rest(p.id);
  });
  it('an account with nothing to confirm with hears what helps', async () => {
    const o = await w.makeLogin('firma');
    w.db.prepare("UPDATE users SET password_hash = '!' WHERE id = ?").run(o.id);
    await stopAll(o);
    const r = await o.post(`${w.P}/resume/confirm`).expect(409);
    assert.deepEqual([r.body.code, r.body.methods.none, r.body.methods.held], ['confirm_unavailable', true, undefined]);
    assert.match(r.body.error, /Passkey/);
    const p = w.store.create({ trigger: 'chat', requestedBy: w.adminId, requestedName: 'x', expiresAt: Date.now() + 1e6 }, [{ action: 'route_off', area: 'routes', risk: 'medium', reversible: 'yes', params: { route: w.photos }, stand: {}, texts: { title: null, warnings: [] } }]);
    assert.equal((await o.post(`${w.P}/${p.id}/confirm`, { digest: p.digest, for: 'approve' }).expect(409)).body.code, 'confirm_unavailable');
  });
});

// last: the numbers of everything change
describe('a restored backup', () => {
  it('switches no area on again and takes no change for the night along', async () => {
    const p = await w.propose('Wechsle den Zigbee-Kanal auf 25.', [channel()]);
    await w.go(p);
    const backup = require('../src/services/backup');
    const data = await backup.createBackup();
    await w.areas({ dns: 'off', routes: 'off' });
    await backup.restoreBackup(data);
    assert.deepEqual([...new Set(Object.values(require('../src/services/assistant/plans/settings').get().areas))], ['off']);
    assert.deepEqual(zd().assistantPlanned(), []);
  });
});
