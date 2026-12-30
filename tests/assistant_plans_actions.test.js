'use strict';

// The actions a plan can hold (docs/feature-ki-assistent-plaene.md "Aktionsverzeichnis"): each one proposed, run, checked,
// taken back — and what it refuses. The services are the real ones, only the outside world (gateway, web server, DNS) is a stub.

process.env.GC_DEFAULT_LANGUAGE = 'de';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { world } = require('./helpers/plans');

let w;
before(async () => { w = await world(); await w.areas(w.ALL); });
after(() => w.close());
beforeEach(() => { w.fresh(); w.telemetry(); });

const undo = async (p) => { await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(202); return w.rest(p.id); };
const first = (p) => [p.state, p.steps[0].state, p.steps[0].result && p.steps[0].result.text];
/** Replace a function of a service for one test. */
async function swap(service, name, fn, run) { const was = service[name]; service[name] = fn; try { return await run(was); } finally { service[name] = was; } }

describe('the directory', () => {
  const { define, ACTIONS } = require('../src/services/assistant/plans/actions');
  it('every entry has all functions; what removes something or cannot be taken back has no place yet', () => {
    const f = () => {};
    const ok = { id: 'x', area: 'dns', risk: 'low', reversible: 'yes', resolve: f, prepare: f, read: f, apply: f, reached: f, verify: f, undo: f };
    assert.equal(define([ok]).size, 1);
    for (const bad of [{ risk: 'high' }, { area: 'vpn' }, { reversible: 'maybe' }, { verify: undefined }, { undo: undefined }, { reversible: 'no' }, { needs: ['vpn'] }]) assert.throws(() => define([{ ...ok, ...bad }]), /action x/);
    assert.throws(() => define([ok, ok]), /twice/);
    assert.equal(ACTIONS.size, 15);
    assert.throws(() => define([{ ...ok, confirm: 'sometimes' }]), /action x/);
  });
  it('the tools of the model still only read', () => {
    const tools = require('../src/services/assistant/tools');
    assert.deepEqual([...tools.RUNNABLE], ['read']);
    assert.ok(![...tools.TOOLS.keys()].includes('propose_plan'));
    assert.equal(tools.TOOLS.size, 14);
  });
});

describe('selftest_run, zigbee_check', () => {
  const step = () => [{ action: 'selftest_run', gateway: w.gateway }];
  const handled = (at) => w.telemetry({ platformCheck: { dhcp: { ok: true }, vip: { ok: false, reason: 'no_net_raw' } }, platformCheckRun: { at: Date.now(), handled: at, running: false } });
  const features = () => require('../src/services/gatewayFeatures');
  const reset = () => w.db.prepare('DELETE FROM gateway_features').run();

  it('waits for the new result of the gateway', async () => {
    reset();
    const p = await w.propose('Starte den Selbsttest.', step());
    assert.equal(p.steps[0].before.text, 'Zuletzt geprüft: noch nie');
    const real = features().set;
    const r = await swap(features(), 'set', (...a) => { const s = real(...a); handled(s.platformCheck.runAt); return s; }, () => w.go(p));
    assert.deepEqual(first(r), ['done', 'ok', 'Geprüft: 1 von 2 Punkten gehen.']);
    assert.equal(r.can.undo, false);
    assert.equal(w.log('gateway_features_changed').source, 'assistant');
  });
  it('no answer: failed, the old result stays; offline or too old: not proposed', async () => {
    reset();
    const r = await w.go(await w.propose('Starte den Selbsttest.', step()));
    assert.deepEqual(first(r), ['failed', 'failed', 'Es kam kein neues Ergebnis. Das alte bleibt stehen.']);
    reset();
    w.telemetry({}, 0);
    assert.match(await w.refused('Starte den Selbsttest.', step()), /nicht erreichbar/);
    w.telemetry({ capabilities: [] });
    assert.match(await w.refused('Starte den Selbsttest.', step()), /kann das nicht/);
    assert.match(await w.refused('Starte den Selbsttest.', [{ action: 'selftest_run', gateway: 9999 }]), /Dieses Gateway gibt es nicht/);
  });
  it('the Zigbee diagnosis is measured anew', async () => {
    const zigbee = [{ action: 'zigbee_check', gateway: w.gateway }];
    const p = await w.propose('Miss Zigbee neu.', zigbee);
    w.answers['/api/radio/zigbee/diag'] = { status: 200, body: { diag: { at: new Date().toISOString(), stack: 'deconz', score: 80, findings: [], devices: [], channel: { current: 15, best: 25 } } } };
    assert.deepEqual(first(await w.go(p)), ['done', 'ok', 'Neu gemessen: Note 80 von 100, 0 Befunde.']);
    assert.equal(w.gatewayCalls.at(-1).body.refresh, true);
    w.answers = {};
    assert.deepEqual(first(await w.go(await w.propose('Miss Zigbee neu.', zigbee))), ['failed', 'failed', 'Das Gateway ist nicht erreichbar.']);
  });
});

describe('backup_create', () => {
  const step = [{ action: 'backup_create' }];
  const service = () => require('../src/services/autobackup');
  const dir = () => service().BACKUP_DIR;
  const old = (n) => { for (let i = 1; i <= n; i++) { const f = path.join(dir(), `gatecontrol-2026010${i}-030000.json`); fs.writeFileSync(f, '{"plugins_incomplete":[],"data":{}}'); fs.utimesSync(f, new Date(2026, 0, i), new Date(2026, 0, i)); } };
  beforeEach(() => { fs.rmSync(dir(), { recursive: true, force: true }); fs.mkdirSync(dir(), { recursive: true }); });

  it('says which backup it pushes out, makes one and checks the file; only once a day', async () => {
    old(5);
    const p = await w.propose('Leg eine Sicherung an.', step);
    assert.deepEqual(p.steps[0].warnings.map((x) => x.code), ['backup_drop']);
    assert.match(p.steps[0].warnings[0].text, /^Es bleiben 5 Sicherungen\. Die älteste vom 01\.01\.26/);
    const r = await w.go(p);
    assert.equal(r.steps[0].state, 'ok', JSON.stringify(r.steps[0]));
    assert.match(r.steps[0].result.text, /vollständig/);
    const files = service().listBackupFiles().map((f) => f.filename);
    assert.equal(files.length, 5);
    assert.ok(!files.includes('gatecontrol-20260101-030000.json'));
    assert.match(await w.refused('Noch eine Sicherung.', step), /heute|Heute/);
  });
  it('another backup would be pushed out than the plan says: it stops', async () => {
    old(5);
    const p = await w.propose('Leg eine Sicherung an.', step);
    fs.unlinkSync(path.join(dir(), 'gatecontrol-20260101-030000.json'));
    assert.deepEqual([(await w.go(p)).result.code, service().listBackupFiles().length], ['changed', 4]);
  });
  it('a full disk and an incomplete backup are said', async () => {
    const p = await w.propose('Leg eine Sicherung an.', step);
    const r = await swap(service(), 'runBackup', async () => { throw Object.assign(new Error('no'), { code: 'NO_SPACE' }); }, () => w.go(p));
    assert.deepEqual(first(r), ['failed', 'failed', 'Auf dem Laufwerk ist nicht genug Platz.']);
    assert.ok(r.result.help.text);
    const q = await w.propose('Leg eine Sicherung an.', step);
    const f = 'gatecontrol-20261228-120000.json';
    const s = await swap(service(), 'runBackup', async () => { fs.writeFileSync(path.join(dir(), f), '{"plugins_incomplete":[{"id":"x","parts":[]}],"data":{}}'); return f; }, () => w.go(q));
    assert.match(first(s)[2], /unvollständig/);
  });
});

describe('problem_mute', () => {
  const problems = () => require('../src/services/logProblems');
  const mute = (problem) => [{ action: 'problem_mute', problem }];
  const row = (code) => w.db.prepare('SELECT * FROM log_problems WHERE key = ?').get(`c:${code}`);
  const list = (code, extra = {}) => ({ counts: {}, problems: [{ key: `c:${code}`, code, count: 7, plugins: {}, guarded: false, ...extra }] });
  beforeEach(() => { w.db.prepare('DELETE FROM log_problems').run(); w.db.prepare("DELETE FROM activity_log WHERE event_type = 'wlan_outage'").run(); });
  const logged = (plugin) => w.db.prepare("INSERT INTO plugin_logs (plugin_id, level, message, created_at) VALUES (?, 'error', 'Sirene: storage timed out', ?)").run(plugin, Date.now());
  const withProblem = (code, run) => swap(problems(), 'listProblems', async () => list(code), run);
  const named = (code) => require('../src/i18n/de.json')[`lg.code.${code}.title`] || code;

  it('mutes for seven days by the title the model saw, and back', async () => {
    await withProblem('slow_disk', async () => {
      const p = await w.propose('Schalte die Meldung stumm.', mute(named('slow_disk')));
      assert.equal(p.steps[0].before.text, 'Aktiv, 7-mal in 7 Tagen');
      const r = await w.go(p);
      assert.equal(r.steps[0].state, 'ok');
      assert.deepEqual([row('slow_disk').status, row('slow_disk').updated_by], ['muted', null], 'not in the name of the person');
      assert.ok(Math.abs(row('slow_disk').muted_until - Date.now() - 7 * 86400000) < 60000);
      assert.equal((await undo(p)).steps[0].state, 'undone');
      assert.equal(row('slow_disk').status, 'open');
    });
  });
  it('muted again by a person in between: their mute stays', async () => {
    await withProblem('slow_disk', async () => {
      const p = await w.propose('Schalte die Meldung stumm.', mute('slow_disk'));
      await w.go(p);
      w.db.prepare('UPDATE log_problems SET muted_until = muted_until + 5').run();
      assert.equal((await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(409)).body.code, 'undo_changed');
    });
  });
  it('never what is about security or the alarm, by its code or by what is behind it', async () => {
    for (const code of ['login_failed', 'no_right', 'lock_unreachable', 'malformed_body', 'EACCES', 'CERT_HAS_EXPIRED', 'SQLITE_CORRUPT', 'plugin_start_timeout', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'EPIPE']) {
      await withProblem(code, async () => { assert.match(await w.refused('Schalte die Meldung stumm.', mute(named(code))), /nicht stummschalten/, code); });
    }
    // the real log: a plugin that may be the alarm, an entry about the alarm itself
    const bad = () => w.refused('Schalte die Meldung stumm.', mute('storage_timeout'));
    logged('hausalarm');
    assert.match(await bad(), /nicht stummschalten/);
    w.db.prepare('DELETE FROM plugin_logs').run();
    w.db.prepare("INSERT INTO activity_log (event_type, message, source, severity) VALUES ('wlan_outage', 'sensor: storage timed out', 'gateway', 'warning')").run();
    assert.match(await bad(), /nicht stummschalten/);
    w.db.prepare("DELETE FROM activity_log WHERE event_type = 'wlan_outage'").run();
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM log_problems').get().n, 0);
  });
  it('holds for entries without a plugin: when one reports the same later, the problem is open again', async () => {
    const list7 = async () => (await problems().listProblems({ allowed: ['server', 'plugins', 'activity'] })).problems.filter((p) => p.key === 'c:storage_timeout').length;
    w.db.prepare("INSERT INTO activity_log (event_type, message, source, severity) VALUES ('x_storage', 'storage timed out', 'system', 'warning')").run();
    assert.equal(await list7(), 1);
    const p = await w.propose('Schalte storage_timeout stumm.', mute('storage_timeout'));
    assert.deepEqual(p.steps[0].warnings, []);
    assert.equal((await w.go(p)).steps[0].state, 'ok');
    assert.deepEqual([row('storage_timeout').scope, await list7()], ['core', 0]);
    logged('hausalarm');
    assert.equal(await list7(), 1, 'shown again');
    // a person mutes all of it, as before
    problems().setState('c:storage_timeout', { status: 'muted' }, w.adminId);
    assert.deepEqual([row('storage_timeout').scope, await list7()], [null, 0]);
    w.db.prepare('DELETE FROM plugin_logs').run();
    w.db.prepare("DELETE FROM activity_log WHERE event_type = 'x_storage'").run();
  });
  it('a problem that is not there', async () => {
    await swap(problems(), 'listProblems', async () => ({ problems: [] }), async () => { assert.match(await w.refused('Stumm.', mute('slow_disk')), /gibt es gerade nicht/); });
    assert.match(await w.refused('Stumm.', mute('Haustür offen')), /gibt es gerade nicht/);
  });
});

describe('device_rename, gateway_rename', () => {
  const nameOf = (id) => w.db.prepare('SELECT name FROM peers WHERE id = ?').get(id).name;
  beforeEach(() => { w.db.prepare("UPDATE peers SET name = 'Laptop-Alt' WHERE id = ?").run(w.device); w.db.prepare("UPDATE peers SET name = 'Zuhause' WHERE id = ?").run(w.gateway); });

  it('renames and back', async () => {
    const p = await w.propose('Benenne Laptop-Alt in Laptop-Neu um und das Gateway in Haus.', [{ action: 'device_rename', device: 'laptop-alt', name: 'laptop-neu' }, { action: 'gateway_rename', gateway: w.gateway, name: 'Haus' }]);
    assert.deepEqual(p.steps.map((s) => s.after.text), ['Name: Laptop-Neu', 'Name: Haus'], 'as the person wrote it');
    const r = await w.go(p);
    assert.deepEqual([r.state, nameOf(w.device), nameOf(w.gateway)], ['done', 'Laptop-Neu', 'Haus']);
    assert.equal(JSON.parse(w.log('peer_updated').details).actor, 'assistant');
    await undo(p);
    assert.deepEqual([nameOf(w.device), nameOf(w.gateway)], ['Laptop-Alt', 'Zuhause']);
  });
  it('a taken name, a name the portal refuses, the same name', async () => {
    const other = w.peer('Drucker');
    const to = (name) => w.refused(`Benenne Laptop-Alt in ${name} um.`, [{ action: 'device_rename', device: 'Laptop-Alt', name }]);
    assert.match(await to('drucker'), /schon vergeben/);
    for (const bad of ['Büro', '-x', 'a/b', 'x'.repeat(64)]) assert.match(await to(bad), /Name geht nicht/, bad);
    assert.match(await to('Laptop-Alt'), /schon so/);
    w.db.prepare('DELETE FROM peers WHERE id = ?').run(other);
  });
  it('the old name was given away meanwhile: needs a look, the new one stays', async () => {
    const p = await w.propose('Benenne Laptop-Alt in Laptop-Neu um.', [{ action: 'device_rename', device: 'Laptop-Alt', name: 'Laptop-Neu' }]);
    await w.go(p);
    const other = w.peer('Laptop-Alt');
    const r = await undo(p);
    assert.deepEqual([r.state, nameOf(w.device)], ['needs_attention', 'Laptop-Neu']);
    w.db.prepare('DELETE FROM peers WHERE id = ?').run(other);
  });
  it('the service fails half way: what it wrote is taken back', async () => {
    const peers = require('../src/services/peers');
    const p = await w.propose('Benenne Laptop-Alt in Laptop-Neu um.', [{ action: 'device_rename', device: 'Laptop-Alt', name: 'Laptop-Neu' }]);
    let n = 0;
    const r = await swap(peers, 'update', async (id, d) => { w.db.prepare('UPDATE peers SET name = ? WHERE id = ?').run(d.name, id); if (n++ === 0) throw new Error('wg away'); }, () => w.go(p));
    assert.deepEqual([...first(r), nameOf(w.device)], ['failed', 'rolled_back', 'GateControl hat die Änderung nicht angenommen.', 'Laptop-Alt']);
    const q = await w.propose('Benenne Laptop-Alt in Laptop-Neu um.', [{ action: 'device_rename', device: 'Laptop-Alt', name: 'Laptop-Neu' }]);
    const s = await swap(peers, 'update', async (id, d) => { if (d.name === 'Laptop-Neu') w.db.prepare("UPDATE peers SET name = 'Halb' WHERE id = ?").run(id); throw new Error('x'); }, () => w.go(q));
    assert.deepEqual([s.state, s.steps[0].state, nameOf(w.device)], ['needs_attention', 'attention', 'Halb']);
  });
});

describe('dns_block, dns_allow', () => {
  const dns = (action, page, extra = {}) => [{ action, profile: 'Kinder', page, ...extra }];
  let device;
  before(() => {
    w.db.prepare("INSERT INTO netwatch_devices (peer_id, mac, ip, name, online, first_seen, last_seen, created_at) VALUES (@g, 'aa:bb:cc:00:00:01', '192.0.2.10', 'Tablet', 1, @t, @t, @t)").run({ g: w.gateway, t: Date.now() });
    device = w.db.prepare('SELECT id FROM netwatch_devices').get().id;
  });
  beforeEach(() => w.dns.updateProfile(w.gateway, w.kids, { deny: ['alt.example.net'], allow: [], devices: [device] }));

  it('asks the gateway as a device of the profile whether the page is blocked now', async () => {
    const p = await w.propose('Sperr video.example.com für die Kinder.', dns('dns_block', '[Domain-1]'));
    w.answers['/api/dns/test'] = (b) => ({ status: 200, body: { action: w.kid().deny.includes(b.domain) ? 'block' : 'allow' } });
    assert.deepEqual(first(await w.go(p)), ['done', 'ok', 'Geprüft: Das Gateway sperrt video.example.com.']);
    assert.deepEqual(w.gatewayCalls.at(-1).body, { domain: 'video.example.com', mac: 'aa:bb:cc:00:00:01' });
    const q = await w.propose('Erlaube video.example.com für die Kinder.', dns('dns_allow', '[Domain-1]'));
    assert.deepEqual(first(await w.go(q)), ['done', 'ok', 'Geprüft: Das Gateway lässt video.example.com zu.']);
    assert.deepEqual([w.kid().deny, w.kid().allow], [['alt.example.net'], []], 'the entry goes, no exception is added');
    await undo(q);
    assert.deepEqual(w.kid().deny, ['alt.example.net', 'video.example.com']);
  });
  it('no effect at the gateway: taken back', async () => {
    w.answers['/api/dns/test'] = { status: 200, body: { action: 'allow' } };
    const r = await w.go(await w.propose('Sperr video.example.com für die Kinder.', dns('dns_block', '[Domain-1]')));
    assert.deepEqual(first(r), ['failed', 'rolled_back', 'Das Gateway hat die Seite danach nicht gesperrt.']);
    assert.deepEqual(w.kid().deny, ['alt.example.net']);
  });
  it('allowing a page a list blocks makes an exception, and only that goes again', async () => {
    const p = await w.propose('Erlaube video.example.com für die Kinder.', dns('dns_allow', '[Domain-1]'));
    await w.go(p);
    assert.deepEqual(w.kid().allow, ['video.example.com']);
    w.dns.updateProfile(w.gateway, w.kids, { allow: ['a.example.org', 'video.example.com'] });
    await undo(p);
    assert.deepEqual(w.kid().allow, ['a.example.org']);
  });
  it('other changes of the list in between neither stop it nor get lost', async () => {
    const p = await w.propose('Sperr video.example.com für die Kinder.', dns('dns_block', '[Domain-1]'));
    w.dns.updateProfile(w.gateway, w.kids, { deny: ['neu.example.org'] });
    await w.go(p);
    assert.deepEqual(w.kid().deny, ['neu.example.org', 'video.example.com']);
  });
  it('never a whole ending, never GateControl itself, not twice, not what an exception allows', async () => {
    const no = (page, re, action = 'dns_block') => w.refused(`Sperr ${page} für die Kinder.`, dns(action, page)).then((t) => assert.match(t, re, page));
    for (const page of ['*.de', 'co.uk', '*.com.au', '*']) await no(page, /ganze Endung|keine gültige Domain|passen nicht/);
    for (const page of ['test.example.com', 'example.com']) await no(page, /GateControl selbst/);
    await no('alt.example.net', /schon so/);
    await no('nicht mal eine', /keine gültige Domain/);
    w.dns.updateProfile(w.gateway, w.kids, { allow: ['example.org'] });
    await no('video.example.org', /Ausnahme/);
    await no('video.example.org', /schon so/, 'dns_allow');
    w.dns.setGeneral(w.gateway, { enabled: false });
    await no('video.example.net', /ausgeschaltet/);
    w.dns.setGeneral(w.gateway, { enabled: true });
  });
  it('the profile has to be named; a wrong one is not guessed', async () => {
    assert.match(await w.refused('Sperr video.example.com.', [{ action: 'dns_block', page: '[Domain-1]' }]), /Welches DNS-Profil/);
    assert.match(await w.refused('Sperr video.example.com für alle.', dns('dns_block', '[Domain-1]', { profile: 'Alle' })), /Welches DNS-Profil/);
  });
});

describe('route_on, route_off', () => {
  const caddy = () => require('../src/services/caddyConfig');
  const sw = (action, route = '[Domain-1]', extra = {}) => [{ action, route, ...extra }];
  const on = (id) => w.db.prepare('SELECT enabled FROM routes WHERE id = ?').get(id).enabled;
  const live = (...ids) => async () => ({ apps: { http: { servers: { srv0: { routes: ids.map((i) => ({ '@id': `gc_route_${i}` })) } } } } });
  beforeEach(() => w.db.prepare('UPDATE routes SET enabled = 1 WHERE id = ?').run(w.photos));

  it('is checked at the web server; without effect it is switched back', async () => {
    const p = await w.propose('Schalte fotos.example.com aus.', sw('route_off'));
    assert.deepEqual(first(await swap(caddy(), 'caddyApi', live(), () => w.go(p))), ['done', 'ok', 'Geprüft: fotos.example.com ist aus.']);
    w.db.prepare('UPDATE routes SET enabled = 1 WHERE id = ?').run(w.photos);
    const q = await w.propose('Schalte fotos.example.com aus.', sw('route_off'));
    const r = await swap(caddy(), 'caddyApi', live(w.photos), () => w.go(q));
    assert.deepEqual([...first(r), on(w.photos)], ['failed', 'rolled_back', 'Die Änderung ist beim Webserver nicht angekommen.', 1]);
  });
  it('says when the route is reachable from the internet; stops when that changed', async () => {
    const id = w.route('laden.example.com', { enabled: 0, external: 1 });
    const p = await w.propose('Schalte laden.example.com ein.', sw('route_on'));
    assert.deepEqual(p.steps[0].warnings.map((x) => x.code), ['public_open']);
    w.db.prepare('UPDATE routes SET external_enabled = 0 WHERE id = ?').run(id);
    assert.equal((await w.go(p)).result.code, 'changed');
    assert.equal(on(id), 0);
  });
  it('never GateControl, the portal, the address in use, a CON10ER route or a port it lives on', async () => {
    w.route('test.example.com');
    w.route('localhost.example.com');
    const portal = require('../src/services/portalConfig').effectivePortalHost().host;
    w.route(portal);
    w.route('verwaltet.example.com', { managed: 'c1' });
    w.route('tcp.example.com', { type: 'l4', port: '443' });
    const no = async (d, re) => assert.match(await w.refused(`Schalte ${d} aus.`, sw('route_off', d)), re, d);
    for (const d of ['test.example.com', portal, 'tcp.example.com']) await no(d, /GateControl selbst/);
    await no('verwaltet.example.com', /CON10ER/);
    const { ACTIONS } = require('../src/services/assistant/plans/actions');
    assert.throws(() => ACTIONS.get('route_off').prepare({ route: w.photos }, { hosts: ['FOTOS.example.com.'] }), (e) => e.code === 'route_own');
    // the address counts where the plan is approved as well
    const p = await w.propose('Schalte fotos.example.com aus.', sw('route_off'));
    await w.me.post(`${w.P}/${p.id}/approve`, { digest: p.digest, upTo: 1 }).set('Host', 'fotos.example.com').expect(202);
    const r = await w.rest(p.id);
    assert.deepEqual([r.state, r.steps[0].state, on(w.photos)], ['failed', 'failed', 1]);
  });
  it('the limit of the licence holds, also for taking back', async () => {
    const license = require('../src/services/license');
    const id = w.route('zwei.example.com', { enabled: 0 });
    {
      const p = await w.propose('Schalte fotos.example.com aus.', sw('route_off'));
      await w.go(p);
      license._overrideForTest({ http_routes: 1, l4_routes: 0 });
      assert.match(await w.refused('Schalte zwei.example.com ein.', sw('route_on', '[Domain-1]')), /Lizenz/);
      const r = await undo(p);
      assert.equal(r.state, 'needs_attention');
      assert.match(r.steps[0].result.text, /Lizenz/);
      license._overrideForTest({ http_routes: -1, l4_routes: -1 });
    }
    assert.equal(on(id), 0);
  });
  it('a web and a TCP route of one domain are told apart', async () => {
    const web = w.route('doppelt.example.com');
    const tcp = w.route('doppelt.example.com', { type: 'l4', port: '2222' });
    const a = await w.propose('Schalte doppelt.example.com aus.', sw('route_off'));
    assert.equal(w.store.steps(a.id)[0].params.route, web);
    const b = await w.propose('Schalte doppelt.example.com aus, das TCP.', sw('route_off', '[Domain-1]', { kind: 'tcp' }));
    assert.deepEqual([w.store.steps(b.id)[0].params.route, b.steps[0].warnings[0].code], [tcp, 'tcp']);
  });
});

describe('cert_retry', () => {
  const tls = () => require('../src/services/tlsGuard');
  const retry = [{ action: 'cert_retry', route: '[Domain-1]' }];
  const state = (s, x = {}) => w.db.prepare("INSERT INTO tls_status (host, state, last_error_code, not_after) VALUES ('cloud.example.com', @s, @c, @n) ON CONFLICT(host) DO UPDATE SET state = @s, last_error_code = @c, not_after = @n").run({ s, c: x.code || null, n: x.until || null });
  before(() => w.route('cloud.example.com'));
  beforeEach(() => state('failed', { code: 'dns' }));
  const pre = (r) => async () => ({ ok: r === 'ok', code: r, detail: null, records: {} });

  it('requests it anew and waits for it; cannot be taken back', async () => {
    const p = await w.propose('Fordere das Zertifikat für cloud.example.com neu an.', retry);
    assert.match(p.steps[0].before.text, /^DNS-Prüfung fehlgeschlagen/);
    const real = tls().retryHost;
    const until = new Date(Date.now() + 90 * 86400000).toISOString();
    const r = await swap(tls(), 'retryHost', async (h) => { await real(h); state('issued', { until }); }, () => w.go(p));
    assert.match(first(r)[2], /^Geprüft: Das neue Zertifikat für cloud\.example\.com gilt bis/);
    assert.equal(r.can.undo, false);
    assert.equal(w.log('tls_retry').source, 'assistant');
    // at most once a day for one domain
    state('failed', { code: 'dns' });
    assert.match(await w.refused('Noch einmal für cloud.example.com.', retry), /24 Stunden/);
  });
  it('only after the check beforehand, never a healthy one, never a name without a public certificate', async () => {
    await swap(tls(), 'preflight', pre('a_mismatch'), async () => assert.match(await w.refused('Zertifikat für cloud.example.com neu.', retry), /Vorprüfung nicht bestanden/));
    const p = await w.propose('Zertifikat für cloud.example.com neu.', retry);
    let asked = 0;
    const r = await swap(tls(), 'retryHost', async () => { asked += 1; }, () => swap(tls(), 'preflight', pre('a_mismatch'), () => w.go(p)));
    assert.deepEqual([r.state, r.steps[0].result.text, asked], ['failed', 'Vorprüfung nicht bestanden, darum nicht angefordert: Der DNS-Eintrag zeigt nicht auf diesen Server.', 0]);
    state('issued', { until: new Date(Date.now() + 80 * 86400000).toISOString() });
    assert.match(await w.refused('Zertifikat für cloud.example.com neu.', retry), /in Ordnung/);
    w.route('nas.internal');
    assert.match(await w.refused('Zertifikat für nas.internal neu.', retry), /kein öffentliches Zertifikat/);
  });
  it('the authority refuses: said with its reason; still waiting is no failure', async () => {
    const p = await w.propose('Zertifikat für cloud.example.com neu.', retry);
    const r = await swap(tls(), 'retryHost', async () => state('failed', { code: 'rate_limited' }), () => w.go(p));
    assert.equal(r.state, 'failed');
    w.db.prepare('DELETE FROM assistant_plans').run();
    state('failed', { code: 'dns' });
    const q = await w.propose('Zertifikat für cloud.example.com neu.', retry);
    assert.match(first(await w.go(q))[2], /dauert noch/);
  });
});

describe('zigbee_channel', () => {
  const zd = () => require('../src/services/zigbeeDiag');
  const change = (channel = 25) => [{ action: 'zigbee_channel', gateway: w.gateway, channel }];
  const stop = () => w.settings.set(`zigbee_channel_plan_${w.gateway}`, 'null');
  beforeEach(stop);

  it('only for the night; can be called off until then', async () => {
    const p = await w.propose('Wechsle den Zigbee-Kanal auf 25.', change());
    assert.match(p.steps[0].after.text, /^Kanal 25, Wechsel am .* 03:00$/);
    assert.deepEqual([p.steps[0].reversible, p.steps[0].warnings.map((x) => x.code)], ['until', ['repair']]);
    const r = await w.go(p);
    assert.equal(r.steps[0].state, 'ok');
    const plan = zd().planned(w.gateway);
    assert.deepEqual([plan.to, plan.by], [25, 'KI-Assistent, freigegeben von Kim Muster']);
    assert.equal(w.gatewayCalls.length, 0, 'nothing goes to the gateway before');
    assert.equal(w.log('gateway_zigbee_channel_change').source, 'assistant');
    assert.match(await w.refused('Wechsle auf 20.', change(20)), /schon ein Wechsel geplant/);
    assert.equal((await undo(p)).steps[0].state, 'undone');
    assert.equal(zd().planned(w.gateway), null);
  });
  it('once it ran there is nothing to call off; a change of somebody else is not touched', async () => {
    const p = await w.propose('Wechsle den Zigbee-Kanal auf 25.', change());
    await w.go(p);
    stop();
    assert.equal((await w.me.post(`${w.P}/${p.id}/undo`, { digest: p.digest }).expect(409)).body.code, 'undo_changed');
    await zd().channelChange(w.gateway, { channel: 11, at: 'night', confirm: true }, {});
    await w.me.post(`${w.P}/stop-all`).expect(200);
    assert.equal(zd().planned(w.gateway).to, 11);
    w.settings.set('assistant.plans_stopped', '');
  });
  it('the emergency stop calls off what is planned for the night', async () => {
    const p = await w.propose('Wechsle den Zigbee-Kanal auf 25.', change());
    await w.go(p);
    await w.me.post(`${w.P}/stop-all`).expect(200);
    assert.equal(zd().planned(w.gateway), null);
    assert.equal((await w.plan(p.id)).steps[0].state, 'undone');
    w.settings.set('assistant.plans_stopped', '');
  });
  it('the locks of the portal hold: home alarm, firmware, no Zigbee, same or unknown channel', async () => {
    const hr = require('../src/services/homeRadio');
    await swap(hr, 'alarmState', () => ({ armed: true }), async () => assert.match(await w.refused('Kanal 25.', change()), /Hausalarm/));
    const p = await w.propose('Wechsle den Zigbee-Kanal auf 25.', change());
    const r = await swap(hr, 'alarmState', () => ({ armed: true }), () => w.go(p));
    assert.deepEqual([r.steps[0].state, zd().planned(w.gateway)], ['failed', null], 'armed between plan and approval');
    assert.match(await w.refused('Kanal 15.', change(15)), /schon so/);
    assert.match(await w.refused('Kanal 14.', change(14)), /nur die Kanäle/);
  });
  it('a channel nobody named is marked', async () => {
    const p = await w.propose('Zigbee hakt, mach was.', change(20));
    assert.ok(p.steps[0].warnings.some((x) => x.code === 'assistant_value'));
  });
});
