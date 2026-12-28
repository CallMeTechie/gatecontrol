'use strict';

// Notices that were missing: certificates (services/certAlerts.js), the copy of
// a backup on an external target (services/offsite), a gateway that keeps
// dropping out (services/gatewayFlap.js), the disk of a gateway and the starting
// values of the regular checks (services/alertChecks.js). Each: once per
// disturbance, the all-clear, after a restart, nothing about old news, no names
// in the title or text.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, teardown, getAgent, getCsrf } = require('./helpers/setup');
const H = require('./helpers/notify');

const MIN = 60_000;
const HOUR = 60 * MIN;
const realNow = Date.now;
let clock = null;
const at = (ms) => { clock = ms; };
const pass = (ms) => { clock += ms; };

let settings, activity, license, webhook, hub;
const hooks = [];

before(async () => {
  await setup();
  settings = require('../src/services/settings');
  activity = require('../src/services/activity');
  license = require('../src/services/license');
  webhook = require('../src/services/webhook');
  hub = require('../src/services/notify/hub');
  license._overrideForTest({ gateway_peers: 10, gateway_fleet: true, gateway_pools: 5, email_alerts: true, scheduled_backups: true });
  webhook.notify = async (type, message, details) => { hooks.push({ type, details }); };
  Date.now = () => (clock == null ? realNow() : clock);
});
after(() => { Date.now = realNow; return teardown(); });
beforeEach(() => {
  at(realNow());
  hooks.length = 0;
  H.clearNotifications();
  H.db().prepare('DELETE FROM activity_log').run();
});
afterEach(() => { clock = null; });

const logged = (type) => H.db().prepare('SELECT message, severity, details FROM activity_log WHERE event_type = ? ORDER BY id').all(type).map((r) => ({ ...r, details: JSON.parse(r.details) }));
const notices = (event) => H.db().prepare('SELECT * FROM notifications WHERE event_id = ? ORDER BY id').all(event);
const open = (event) => notices(event).filter((n) => !n.revoked_at);
const types = (event) => notices(event).map((n) => n.event_type);
/** Nothing that names an object on a locked phone. */
const neutral = (event, ...words) => {
  for (const n of notices(event)) for (const w of words) assert.ok(!`${n.title} ${n.body}`.includes(w), `${n.title} / ${n.body}`);
};

// ─── 1 Certificates ─────────────────────────────────────────────────────

describe('certificates', () => {
  let C;
  const host = (o) => ({ host: 'a.example.com', kind: 'acme', state: 'issued', attempts: 0, days_left: 60, not_after: '2030-01-01T00:00:00.000Z', paused_reason: null, last_error_code: null, ...o });
  const run = (...hosts) => C.run({ hosts });
  before(() => { C = require('../src/services/certAlerts'); });
  beforeEach(() => { settings.set(C.K_STATE, '{}'); });

  it('paused after the attempt cap: one notice, not again, all-clear when it is issued', () => {
    const bad = host({ state: 'paused', paused_reason: 'attempts', last_error_code: 'dns', attempts: 3, days_left: 25 });
    for (let i = 0; i < 5; i++) { run(bad); pass(5 * MIN); }
    assert.deepEqual(types('certificates'), ['tls_renewal_failed']);
    const [e] = logged('tls_renewal_failed');
    assert.deepEqual(e.details, { count: 1, open: 1, items: [{ host: 'a.example.com', state: 'paused', reason: 'attempts', code: 'dns', attempts: 3, days_left: 25, not_after: '2030-01-01T00:00:00.000Z' }] });
    neutral('certificates', 'example.com');
    assert.equal(JSON.parse(notices('certificates')[0].data).facts[0].value, 'a.example.com', 'the opened notice says which');

    // somebody retries: neither an all-clear nor, when it fails again, a second notice
    run(host({ state: 'pending', days_left: 25 }));
    run(bad);
    assert.equal(notices('certificates').length, 1);

    run(host());
    assert.deepEqual(types('certificates'), ['tls_renewal_failed', 'tls_recovered']);
    assert.ok(notices('certificates')[0].revoked_at);
    assert.equal(logged('tls_recovered')[0].details.open, 0);
    // the next disturbance is told again
    run(bad);
    assert.equal(logged('tls_renewal_failed').length, 2);
  });

  it('survives a restart: the state is read from the settings', () => {
    const bad = host({ state: 'paused', paused_reason: 'attempts' });
    run(bad);
    delete require.cache[require.resolve('../src/services/certAlerts')];
    C = require('../src/services/certAlerts');
    run(bad);
    assert.equal(logged('tls_renewal_failed').length, 1);
    run(host());
    assert.equal(logged('tls_recovered').length, 1);
  });

  it('what was broken before the update stays silent; a new problem of the same certificate is told', () => {
    H.db().prepare('DELETE FROM settings WHERE key = ?').run(C.K_STATE);
    const paused = host({ state: 'paused', paused_reason: 'attempts', days_left: 20 });
    const short = host({ host: 'b.example.com', days_left: 5 });
    run(paused, short);
    pass(48 * HOUR);
    run(paused, short);
    assert.equal(notices('certificates').length, 0);
    run(host({ state: 'paused', paused_reason: 'attempts', days_left: 13 }), short);
    assert.deepEqual(logged('tls_expiring').map((e) => e.details.items.map((i) => i.host)), [['a.example.com']]);
    // silent ones end silently
    run(host({ state: 'paused', paused_reason: 'attempts', days_left: 13 }), host({ host: 'b.example.com' }));
    assert.equal(logged('tls_recovered').length, 0);
  });

  it('several at once are one notice; the all-clear waits for the last one', () => {
    const p = (h) => host({ host: h, state: 'paused', paused_reason: 'attempts' });
    run(p('a.example.com'), p('b.example.com'), p('c.example.com'));
    assert.equal(notices('certificates').length, 1);
    assert.equal(logged('tls_renewal_failed')[0].details.count, 3);
    run(host(), p('b.example.com'), host({ host: 'c.example.com' }));
    assert.equal(logged('tls_recovered')[0].details.open, 1);
    assert.equal(open('certificates').length, 1, 'still one broken');
    run(host(), host({ host: 'b.example.com' }), host({ host: 'c.example.com' }));
    assert.deepEqual(open('certificates').map((n) => n.event_type), ['tls_recovered']);
  });

  it('runs out although it renews by itself: told once, also below zero', () => {
    run(host({ days_left: 14 }));
    assert.equal(notices('certificates').length, 0);
    run(host({ days_left: 13 }));
    run(host({ days_left: 3 }));
    run(host({ days_left: -1 }));
    assert.deepEqual(types('certificates'), ['tls_expiring']);
    run(host({ days_left: 89 }));
    assert.deepEqual(open('certificates').map((n) => n.event_type), ['tls_recovered']);
  });

  it('single failed attempts and a new entry whose DNS is not there yet wait', () => {
    const trying = host({ state: 'failed', attempts: 1, not_after: null, days_left: null });
    const fresh = host({ host: 'new.example.com', state: 'paused', paused_reason: 'preflight', not_after: null, days_left: null });
    run(trying, fresh);
    pass(50 * MIN);
    run(trying, fresh);
    assert.equal(notices('certificates').length, 0);
    pass(15 * MIN);
    run(trying, fresh);
    assert.deepEqual(logged('tls_renewal_failed')[0].details.items.map((i) => i.host), ['new.example.com']);
    pass(24 * HOUR);
    run(trying, fresh);
    assert.deepEqual(logged('tls_renewal_failed')[1].details.items.map((i) => i.host), ['a.example.com']);
  });

  it('a deleted domain takes its notice with it; internal certificates never count', () => {
    run(host({ state: 'paused', paused_reason: 'attempts' }), host({ host: 'nas.lan', kind: 'internal', state: 'internal', days_left: 1 }));
    assert.equal(open('certificates').length, 1);
    run();
    assert.equal(open('certificates').length, 0);
    assert.equal(logged('tls_recovered').length, 0);
  });

  it('works on the real status list', () => {
    assert.ok(C.run().state);
  });
});

// ─── 2 Off-site backup ──────────────────────────────────────────────────

describe('off-site backup', () => {
  let offsite, id, broken, restore, file;
  const row = () => H.db().prepare('SELECT * FROM backup_targets WHERE id = ?').get(id);
  before(() => {
    offsite = require('../src/services/offsite');
    const webdav = require('../src/services/offsite/webdav');
    const was = { upload: webdav.upload, list: webdav.list };
    webdav.upload = async () => { if (broken) throw new Error('the server says no'); return {}; };
    webdav.list = async () => [];
    restore = () => Object.assign(webdav, was);
    file = path.join(process.env.GC_DATA_DIR, 'gatecontrol-20300101-000000.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, data: { settings: [] } }));
  });
  after(() => restore());
  beforeEach(() => {
    H.db().prepare('DELETE FROM backup_targets').run();
    offsite.updateOffsiteSettings({ passphrase: 'a long test passphrase' });
    id = offsite.createTarget({ name: 'NAS-Keller', type: 'webdav', config: { url: 'https://nas.example.com/dav/', username: 'u', password: 'p' } }).id;
  });
  const upload = async (bad) => { broken = bad; await offsite.uploadAfterBackup(file); };

  it('one notice in the row "backup", every retry only in the log, all-clear on success', async () => {
    for (let i = 0; i < 4; i++) await upload(true);
    assert.deepEqual(types('backup_problem'), ['offsite_backup_failed']);
    assert.deepEqual(logged('offsite_backup_failed').map((e) => e.details.repeat), [false, true, true, true]);
    assert.deepEqual(logged('offsite_backup_failed')[0].details, { target_id: id, target_name: 'NAS-Keller', target_type: 'webdav', repeat: false });
    neutral('backup_problem', 'NAS-Keller', 'example.com');
    assert.equal(hooks.filter((h) => h.type === 'offsite_backup_failed').length, 4, 'webhooks get every one, as before');
    await upload(false);
    assert.deepEqual(open('backup_problem').map((n) => n.event_type), ['offsite_backup_recovered']);
    await upload(false);
    assert.equal(logged('offsite_backup_recovered').length, 1);
    await upload(true);
    assert.equal(notices('backup_problem').filter((n) => n.event_type === 'offsite_backup_failed').length, 2);
  });

  it('failing since before the update (or a restart): no notice', async () => {
    H.db().prepare("UPDATE backup_targets SET last_status = 'failed' WHERE id = ?").run(id);
    await upload(true);
    assert.equal(notices('backup_problem').length, 0);
    assert.equal(logged('offsite_backup_failed').length, 1);
  });

  it('an archive that cannot be built counts as well', async () => {
    H.db().prepare("DELETE FROM settings WHERE key = 'backup.offsite.passphrase_enc'").run();
    for (let i = 0; i < 2; i++) await offsite.uploadAfterBackup(file);
    assert.equal(row().last_status, 'failed');
    assert.equal(notices('backup_problem').length, 1);
    assert.equal(logged('offsite_backup_failed').length, 2);
  });

  it('switching the target off or deleting it takes the notice back; the reminder of the same row stays', async () => {
    activity.log('backup_reminder', 'No backup', { source: 'system', severity: 'warning', details: {} });
    await upload(true);
    assert.equal(open('backup_problem').length, 2);
    await offsite.updateTarget(id, { enabled: false });
    assert.deepEqual(open('backup_problem').map((n) => n.event_type), ['backup_reminder']);
    await offsite.deleteTarget(id);
  });
});

// ─── 3 A gateway that keeps dropping out ────────────────────────────────

describe('gateway keeps dropping out', () => {
  let gateways, health, live, flap, id;
  const beat = async () => { gateways.handleHeartbeat(id, { telemetry: {} }); await health.onHeartbeatReceived(id); };
  /** The gateway is away for `ms`: probes every 15 s, the watchdog every 30 s. */
  async function away(ms) {
    for (let t = 0; t < ms; t += 15_000) {
      pass(15_000);
      if (t >= 45_000) gateways.recordProbeResult(id, false);
      if (t % 30_000 === 15_000) await health.watchdogTick();
    }
  }
  async function there(ms) {
    for (let t = 0; t <= ms; t += 30_000) { await beat(); await health.watchdogTick(); pass(30_000); }
  }
  const dropOut = async () => { await away(2 * MIN); await there(6 * MIN); };
  /** A restart of the server: everything in memory is gone. */
  function restart() {
    gateways._resetSmCacheForTest();
    health._resetSnapshotCache();
    live._resetForTest();
    delete require.cache[require.resolve('../src/services/gatewayFlap')];
    flap = require('../src/services/gatewayFlap');
  }

  before(() => {
    gateways = require('../src/services/gateways');
    health = require('../src/services/gatewayHealth');
    live = require('../src/services/gatewayLiveState');
    flap = require('../src/services/gatewayFlap');
    require('../src/services/caddyConfig').syncToCaddy = async () => true;
  });
  beforeEach(async () => {
    H.db().prepare("DELETE FROM peers WHERE peer_type = 'gateway'").run();
    settings.set(flap.K_STATE, '{}');
    gateways._resetSmCacheForTest();
    id = (await gateways.createGateway({ name: 'pi-keller', apiPort: 9876 })).peer.id;
    await there(6 * MIN);
    H.db().prepare('DELETE FROM activity_log').run();
    H.clearNotifications();
    hooks.length = 0;
  });

  it('a single drop-out: "offline" as always, no word about dropping out', async () => {
    await dropOut();
    assert.ok(types('gateway_state').includes('gateway_down'));
    assert.equal(notices('gateway_flap').length, 0);
  });

  it('one notice per episode, not one per heartbeat, and no "offline" beside it', async () => {
    for (let i = 0; i < 3; i++) await dropOut();
    assert.equal(logged('gateway_flap_warning').length, 1);
    const [w] = logged('gateway_flap_warning');
    assert.equal(w.details.peer_id, id);
    assert.equal(w.details.peer_name, 'pi-keller');
    assert.ok(w.details.flap_count > flap.MAX_CHANGES);
    neutral('gateway_flap', 'pi-keller');
    const before = notices('gateway_state').length;
    hooks.length = 0;
    for (let i = 0; i < 4; i++) await dropOut();
    assert.equal(notices('gateway_flap').length, 1);
    assert.equal(notices('gateway_state').length, before, 'no "offline" and no "online" while it lasts');
    // the log and the webhooks (escalations) get every one
    assert.ok(logged('gateway_down').filter((e) => e.details.flapping === true).length >= 4);
    assert.ok(logged('gateway_offline').filter((e) => e.details.flapping === true).length >= 3);
    for (const type of ['gateway_down', 'gateway_offline', 'gateway.offline', 'gateway_state_change', 'gateway_alive']) assert.ok(hooks.filter((h) => h.type === type).length >= 3, type);
    // an hour without a drop-out ends it
    await there(50 * MIN);
    assert.equal(logged('gateway_flap_ended').length, 0, 'not after a short rest');
    await there(12 * MIN);
    assert.equal(logged('gateway_flap_ended')[0].details.outcome, 'stable');
    assert.deepEqual(open('gateway_flap').map((n) => n.event_type), ['gateway_flap_ended']);
    // and the next single drop-out is told again
    await dropOut();
    assert.ok(notices('gateway_state').length > before);
  });

  it('drop-outs in quick succession, which the sliding window alone does not see', async () => {
    for (let i = 0; i < 12; i++) { await away(2 * MIN); await there(MIN); }
    assert.equal(notices('gateway_flap').length, 1);
    const alarms = notices('gateway_state').filter((n) => n.event_type === 'gateway_down').length;
    assert.ok(alarms >= 1 && alarms <= 3, String(alarms));
  });

  it('survives a restart in the middle: no second notice, the episode still ends', async () => {
    for (let i = 0; i < 3; i++) await dropOut();
    restart();
    for (let i = 0; i < 3; i++) await dropOut();
    assert.equal(notices('gateway_flap').length, 1);
    await there(65 * MIN);
    assert.equal(logged('gateway_flap_ended').length, 1);
  });

  it('changes before a restart count', async () => {
    await dropOut();
    await dropOut();
    assert.equal(logged('gateway_flap_warning').length, 0);
    restart();
    await there(6 * MIN);
    await dropOut();
    assert.equal(logged('gateway_flap_warning').length, 1);
  });

  for (const how of ['plain', 'restart before the outage', 'restart during the outage']) {
    it(`stays away for good (${how}): the normal "offline" comes within minutes, once`, async () => {
      for (let i = 0; i < 3; i++) await dropOut();
      assert.equal(open('gateway_flap').length, 1);
      const before = new Set(notices('gateway_state').map((n) => n.id));
      const news = () => notices('gateway_state').filter((n) => !before.has(n.id) && !n.revoked_at && ['gateway_down', 'gateway_offline'].includes(n.event_type));
      if (how === 'restart before the outage') restart();
      await away(3 * MIN);
      if (how === 'restart during the outage') restart();
      assert.equal(news().length, 0, 'a short one is held back');
      await away(3 * MIN);
      assert.ok(news().length >= 1, 'within 6 minutes');
      assert.equal(news()[0].priority, 'critical');
      const told = news().length;
      assert.equal(logged('gateway_flap_ended')[0].details.outcome, 'offline');
      assert.equal(open('gateway_flap').length, 0, 'its place is taken');
      assert.ok(logged('gateway_down').some((e) => e.details.after_flapping === true));
      await away(30 * MIN);
      assert.ok(news().length <= told + (how === 'plain' ? 0 : 1), 'no repetition');
      // back: all-clear as always, no new episode at once
      await there(5 * MIN);
      assert.equal(news().length, 0);
      assert.equal(logged('gateway_flap_warning').length, 1);
    });
  }

  it('answers but does not work (listener_failed) for good: "offline" comes as well', async () => {
    for (let i = 0; i < 3; i++) await dropOut();
    const sick = async () => { gateways.handleHeartbeat(id, { tcp_listeners: [{ port: 1, status: 'listener_failed' }] }); await health.onHeartbeatReceived(id); await health.watchdogTick(); pass(30_000); };
    const before = notices('gateway_state').length;
    for (let i = 0; i < 20; i++) await sick();
    assert.deepEqual(types('gateway_state').slice(before), ['gateway_offline']);
    assert.equal(logged('gateway_flap_ended')[0].details.outcome, 'offline');
  });

  it('the failover of a pool does not wait for the notice', async () => {
    const pools = require('../src/services/gatewayPool');
    const other = (await gateways.createGateway({ name: 'pi-dach', apiPort: 9876 })).peer.id;
    const beatOther = async () => { gateways.handleHeartbeat(other, { telemetry: {} }); await health.onHeartbeatReceived(other); };
    await beatOther();
    const pool = pools.createPool({ name: 'haus', mode: 'failover', failback_cooldown_s: 0 });
    const poolId = pool.id || pool;
    pools.addMember(poolId, id, 1);
    pools.addMember(poolId, other, 2);
    H.db().prepare("INSERT INTO routes (domain, target_ip, target_port, target_kind, target_peer_id, enabled) VALUES ('x.example.com', '10.0.0.1', 80, 'gateway', ?, 1)").run(id);
    settings.set(flap.K_STATE, JSON.stringify({ [id]: { changes: [Date.now()], since: Date.now() } }));
    assert.equal(flap.isActive(id), true);
    pass(80_000); await beatOther(); pass(20_000);
    await health.watchdogTick();
    assert.equal(H.db().prepare("SELECT target_peer_id AS p FROM routes WHERE domain = 'x.example.com'").get().p, other, 'moved at once');
    assert.equal(logged('pool_failover_activated').length, 1);
    assert.equal(logged('gateway_down')[0].details.flapping, true);
    // and the alarm still follows
    for (let i = 0; i < 9; i++) { pass(30_000); await beatOther(); await health.watchdogTick(); }
    assert.equal(notices('gateway_state').filter((n) => n.event_type === 'gateway_down').length, 1);
    H.db().prepare("DELETE FROM routes WHERE domain = 'x.example.com'").run();
  });

  it('a restart GateControl asked for is no drop-out', () => {
    H.db().prepare("UPDATE gateway_meta SET going_down_at = ?, going_down_reason = 'update' WHERE peer_id = ?").run(Date.now() + 1, id);
    settings.set(flap.K_STATE, '{}');
    flap.noteChange(id, 'down');
    flap.noteChange(id, 'up');
    assert.equal(settings.get(flap.K_STATE), '{}');
  });
});

// ─── 4 Disk of a gateway ────────────────────────────────────────────────

describe('disk of a gateway', () => {
  let A;
  const GB = 2 ** 30;
  const gw = (percent, o = {}) => ({ id: 7, name: 'pi-keller', last_seen_at: Date.now(), last_health: JSON.stringify({ telemetry: { disk: { used: percent * GB, total: 100 * GB } } }), ...o });
  const run = (...gateways) => A.run({ gateways, resources: async () => ({}), lastBackupAt: () => Date.now() });
  before(() => { A = require('../src/services/alertChecks'); });
  beforeEach(() => {
    settings.set(A.K_STATE, JSON.stringify({ gateways: {} }));
    settings.set('alerts.resource_disk_threshold', '85');
    settings.set('alerts.backup_reminder_days', '0');
  });

  it('threshold, repetition after a day, hysteresis, all-clear', async () => {
    assert.deepEqual(await run(gw(85)), []);
    assert.deepEqual(await run(gw(91)), [{ check: 'gateway_disk', peer_id: 7, action: 'alert' }]);
    assert.deepEqual(logged('gateway_disk_alert')[0].details, { peer_id: 7, peer_name: 'pi-keller', percent: 91, threshold: 85, used: 91 * GB, total: 100 * GB, repeat: false });
    neutral('resources', 'pi-keller');
    pass(HOUR);
    assert.deepEqual(await run(gw(92)), []);
    pass(24 * HOUR);
    assert.equal((await run(gw(92)))[0].action, 'realert');
    assert.equal(logged('gateway_disk_alert')[1].details.repeat, true);
    assert.deepEqual(await run(gw(82)), [], 'between 80 and 85: still on');
    assert.equal((await run(gw(79)))[0].action, 'recovered');
    assert.deepEqual(open('resources').map((n) => n.event_type), ['gateway_disk_recovered']);
  });

  it('full already at the update: silent, only the repetition a day later', async () => {
    settings.set(A.K_STATE, JSON.stringify({ disk: { active: false } }));
    assert.deepEqual(await run(gw(95)), []);
    pass(HOUR);
    assert.deepEqual(await run(gw(95)), []);
    pass(24 * HOUR);
    assert.equal((await run(gw(95)))[0].action, 'realert');
    // full at the update, empty before anybody was told: no all-clear either
    settings.set(A.K_STATE, '{}');
    await run(gw(95));
    assert.deepEqual(await run(gw(50)), []);
    assert.equal(logged('gateway_disk_recovered').length, 0);
  });

  it('gateways without a value, with nonsense or silent for long: no error, the state stays', async () => {
    const odd = [null, '', 'x', '{}', '{"telemetry":null}', '{"telemetry":{"disk":null}}', '{"telemetry":{"disk":{"used":"9","total":10}}}', '{"telemetry":{"disk":{"used":5,"total":0}}}', '{"telemetry":{"disk":{"used":50,"total":10}}}'];
    for (const last_health of odd) assert.equal(A.diskOf(last_health), null, String(last_health));
    assert.deepEqual(await run(...odd.map((last_health, i) => gw(1, { id: 20 + i, last_health }))), []);
    await run(gw(95));
    assert.deepEqual(await run(gw(10, { last_seen_at: Date.now() - 2 * HOUR })), []);
    assert.deepEqual(await run(gw(1, { last_health: '{}' })), []);
    assert.equal(JSON.parse(settings.get(A.K_STATE)).gateways['7'].active, true);
    assert.deepEqual(await run(gw(95)), []);
  });

  it('threshold 0: nothing; dashboard: a row while it is full', async () => {
    const gateways = require('../src/services/gateways');
    const id = (await gateways.createGateway({ name: 'pi-voll', apiPort: 9876 })).peer.id;
    gateways.handleHeartbeat(id, { telemetry: { disk: { used: 95 * GB, total: 100 * GB } } });
    settings.set('alerts.resource_disk_threshold', '0');
    assert.deepEqual(await A.run({ resources: async () => ({}), lastBackupAt: () => Date.now() }), []);
    settings.set('alerts.resource_disk_threshold', '85');
    assert.deepEqual(await A.run({ resources: async () => ({}), lastBackupAt: () => Date.now() }), [{ check: 'gateway_disk', peer_id: id, action: 'alert' }], 'the real rows');
    const p = (await require('../src/services/dashboardProblems').list()).problems.find((x) => x.kind === 'gateway_disk');
    assert.equal(p.id, 'gateway_disk:' + id);
    assert.deepEqual(p.disk, { percent: 95, threshold: 85 });
    assert.equal(p.gateway.name, 'pi-voll');
  });
});

// ─── 5 Starting values ──────────────────────────────────────────────────

describe('starting values of the checks', () => {
  let A;
  const KEYS = ['alerts.backup_reminder_days', 'alerts.resource_disk_threshold'];
  const none = () => { for (const k of [...KEYS, A.K_DEFAULTS_AT]) H.db().prepare('DELETE FROM settings WHERE key = ?').run(k); };
  const values = () => KEYS.map((k) => A.value(k));
  const page = async () => (await getAgent().get('/api/v1/settings/alerts')).body.data;
  const put = (body) => getAgent().put('/api/v1/settings/alerts').set('X-CSRF-Token', getCsrf()).send(body);
  before(() => { A = require('../src/services/alertChecks'); });
  beforeEach(none);

  it('existing installation: everything stays off, the page offers the values', async () => {
    assert.deepEqual(values(), [0, 0]);
    const d = await page();
    assert.deepEqual([d.backup_reminder_days, d.resource_disk_threshold], [0, 0]);
    assert.deepEqual(d.suggestions, { backup_reminder_days: 14, resource_disk_threshold: 85 });
    assert.equal((await put(d.suggestions)).status, 200);
    assert.deepEqual(values(), [14, 85]);
    assert.deepEqual((await page()).suggestions, {});
  });

  it('a chosen 0 stays 0 and is not asked about again', async () => {
    assert.equal((await put({ backup_reminder_days: 0, resource_disk_threshold: 0 })).status, 200);
    assert.deepEqual(values(), [0, 0]);
    assert.deepEqual((await page()).suggestions, {});
    A.markNewInstall();
    assert.deepEqual(values(), [0, 0], 'also on a new installation');
  });

  it('new installation: on, without a licence off; no backup reminder before its time', async () => {
    A.markNewInstall();
    assert.deepEqual(values(), [14, 85]);
    assert.deepEqual((await page()).suggestions, {});
    const run = () => A.run({ gateways: [], resources: async () => ({ disk: { percent: 10 } }), lastBackupAt: () => null });
    settings.set(A.K_STATE, '{}');
    assert.deepEqual(await run(), []);
    pass(15 * 24 * HOUR);
    assert.deepEqual(await run(), [{ check: 'backup', action: 'alert' }]);
    at(realNow()); // the session of the test did not live that long
    license._overrideForTest({ email_alerts: false });
    try { assert.deepEqual(values(), [0, 0]); assert.deepEqual((await page()).suggestions, {}); } finally { license._overrideForTest({ email_alerts: true }); }
  });

  it('only the very first start marks a new installation', async () => {
    // setup() started an empty database: the mark was there; a second administrator does not bring it back
    const config = require('../config/default');
    const was = config.auth.adminUser;
    config.auth.adminUser = 'somebody-else';
    try { await require('../src/db/seed').seedAdminUser(); } finally { config.auth.adminUser = was; }
    assert.equal(settings.get(A.K_DEFAULTS_AT, null), null);
  });
});

// ─── Catalogue ──────────────────────────────────────────────────────────

describe('catalogue, texts, mail', () => {
  const NEW = ['tls_renewal_failed', 'tls_expiring', 'tls_recovered', 'offsite_backup_failed', 'offsite_backup_recovered', 'gateway_flap_warning', 'gateway_flap_ended', 'gateway_disk_alert', 'gateway_disk_recovered'];
  it('every type has a rule, a title and a text in both languages', () => {
    const rules = require('../src/services/notify/rules');
    const text = require('../src/services/notify/text');
    for (const type of NEW) {
      const ev = rules.eventForType(type);
      assert.ok(ev && rules.get(ev.eventId).enabled, type);
      for (const lang of ['de', 'en']) {
        assert.ok(text.has(lang, `push.type.${type}`), type);
        const body = hub.coreBody(lang, type, { count: 2, percent: 90, threshold: 85 }, {});
        assert.ok(body && !body.includes('{{'), `${lang} ${type}: ${body}`);
      }
    }
  });
  it('rows ticked for e-mail before the update mail the new types too', () => {
    const n = require('../src/services/notifications');
    const was = n.emailTypes();
    n.setEmailTypes(['autobackup_failed', 'resource_alert', 'resource_recovered']);
    for (const t of ['offsite_backup_failed', 'gateway_disk_alert', 'gateway_disk_recovered']) assert.equal(n.wantsEmail(t), true, t);
    n.setEmailTypes([]);
    for (const t of NEW) assert.equal(n.wantsEmail(t), false, t);
    n.setEmailTypes(was);
  });
});
