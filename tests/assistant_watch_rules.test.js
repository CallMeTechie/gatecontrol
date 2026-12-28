'use strict';

// The rules of the watching (docs/feature-ki-assistent-beobachten.md): each one wakes, waits, settles by itself, comes back,
// is bundled in a flood and survives a restart.

process.env.GC_DEFAULT_LANGUAGE = 'de';
process.env.TZ = 'Europe/Berlin';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const watchWorld = require('./helpers/watch');

let w;
before(async () => { w = await watchWorld(); });
after(() => w.close());
beforeEach(() => w.fresh());
const on = (areas, extra = {}) => w.set({ areas, ...extra });

describe('everything off', () => {
  it('leaves no entry, no row, no request, and remembers nothing', async () => {
    w.cert('laden.example.com', 'failed', 3);
    w.entry('gateway_offline', { peer_id: w.gateway });
    const before = w.db.prepare('SELECT COUNT(*) AS n FROM activity_log').get().n;
    const changes = w.db.prepare('SELECT total_changes() AS n').get().n;
    await w.pass(60);
    assert.equal(w.db.prepare('SELECT total_changes() AS n').get().n, changes, 'not one write');
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM activity_log').get().n, before);
    assert.equal(w.requests().length, 0);
    const s = (await w.me.get(w.A).expect(200)).body.watch;
    assert.deepEqual(s, { version: 1, enabled: false, stopped: false, warming: false, open: 0, orders: { enabled: false, active: 0, max: 20 }, flood: null, hasData: false });
  });
  it('is what the server starts with', () => {
    for (const k of ['assistant.watch', 'assistant.watch_ai', 'assistant.watch_orders', 'assistant.watch_report', 'assistant.watch_quiet', 'assistant.watch_budget_cents']) w.db.prepare('DELETE FROM settings WHERE key = ?').run(k);
    assert.deepEqual(w.wset.get(), { ...w.OFF, quiet: { from: '22:00', to: '07:00' } });
  });
});

describe('cert', () => {
  it('waits an hour, opens once, names reason and days, and settles by itself', async () => {
    await on({ certs: 'watch' });
    const c = w.cert('laden.example.com', 'failed', 9);
    await w.pass(50);
    assert.equal((await w.obs()).length, 0, 'not ripe');
    await w.pass(14);
    const [o] = await w.obs();
    assert.equal(o.title.text, 'Das Zertifikat von laden.example.com erneuert sich nicht');
    assert.match(o.say.text, /noch 9 Tage/);
    assert.deepEqual([o.rule, o.area.id, o.level, o.by, o.explanation.state, o.go.href], ['cert', 'certs', 1, 'rule', 'none', '/certificates']);
    assert.ok(o.evidence.some((e) => /3 Versuche/.test(e.text)));
    assert.equal(o.planNote.code, 'watch_only');
    await w.pass(30);
    assert.deepEqual(await w.counts(), { open: 1, done: 0, self: 0, mute: 0 }, 'one, however often it looks');
    Object.assign(c, { state: 'issued', days_left: 80 });
    await w.pass(10);
    const [s] = await w.obs('self');
    assert.deepEqual([s.id, s.end.code, s.end.text.text], [o.id, 'solved', 'Von selbst gelöst.']);
  });
  it('over before it was ripe: only „von selbst gelöst“, nobody is told', async () => {
    await on({ certs: 'suggest' }, {});
    await w.all();
    const c = w.cert('laden.example.com', 'failed', 9);
    await w.pass(20);
    Object.assign(c, { state: 'issued', days_left: 80 });
    await w.pass(10);
    assert.deepEqual(await w.counts(), { open: 0, done: 0, self: 1, mute: 0 });
    assert.equal(w.notes().length, 0);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM assistant_plans').get().n, 0);
  });
  it('counts what comes back within a week to the old one; the third time it does not wait', async () => {
    await on({ certs: 'watch' });
    const c = w.cert('laden.example.com', 'failed', 9);
    const good = async () => { Object.assign(c, { state: 'issued', days_left: 80 }); await w.pass(10); };
    const bad = () => Object.assign(c, { state: 'failed', days_left: 9 });
    await w.pass(70); await good(); bad(); await w.pass(70);
    let [o] = await w.obs();
    assert.deepEqual([o.episodes, o.again], [2, false]);
    await good(); bad(); await w.look(2);
    [o] = await w.obs();
    assert.deepEqual([o.episodes, o.again], [3, true]);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM assistant_observations').get().n, 1);
  });
  it('is a new one after more than a week', async () => {
    await on({ certs: 'watch' });
    const c = w.cert('laden.example.com', 'failed', 9);
    await w.pass(70); Object.assign(c, { state: 'issued', days_left: 80 }); await w.pass(10);
    w.t += 8 * w.DAY;
    Object.assign(c, { state: 'failed', days_left: 9 });
    await w.pass(70);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM assistant_observations').get().n, 2);
  });
  it('says nothing about a certificate that was just asked for, a private one, or one without a route', async () => {
    await on({ certs: 'watch' });
    w.cert('a.example.com', 'pending', 3);
    w.cert('b.example.com', 'failed', 3, { kind: 'internal' });
    w.cert('c.example.com', 'failed', 3, { route_id: null });
    await w.pass(80);
    assert.deepEqual(await w.counts(), { open: 0, done: 0, self: 0, mute: 0 });
  });
});

describe('gateway', () => {
  it('counts the third outage in 7 days, once for each, and sees the internet at the same time', async () => {
    await on({ gateways: 'watch' });
    await w.look();
    w.drop(w.gateway, { ago: 3 * w.HOUR }); w.drop(w.gateway, { ago: 2 * w.HOUR });
    w.entry('gateway_down', { peerId: w.gateway }, { ago: 2 * w.HOUR - 60000 }); // the other way of the server says the same
    await w.look();
    assert.equal((await w.obs()).length, 0);
    w.drop(w.gateway, { ago: w.HOUR });
    for (const h of [3, 2, 1]) w.db.prepare('INSERT INTO inetq_outages (peer_id, start_at, end_at, cause) VALUES (?, ?, ?, ?)').run(w.gateway, w.t - h * w.HOUR, w.t - h * w.HOUR + 4 * w.MIN, 'isp');
    await w.look();
    const [o] = await w.obs();
    assert.equal(o.title.text, '„Zuhause“ war 3-mal weg in 7 Tagen');
    assert.match(o.say.text, /auch das Internet dort/);
    assert.deepEqual([o.rule, o.count, o.go.href], ['gateway', 3, `/gateways#gw/${w.gateway}`]);
  });
  it('30 minutes away in one piece; shorter ends as solved', async () => {
    await on({ gateways: 'watch' });
    await w.look();
    w.away(w.gateway); // the last heartbeat was 10 minutes ago
    await w.pass(16);
    assert.equal((await w.obs()).length, 0);
    await w.pass(8);
    const [o] = await w.obs();
    assert.equal(o.title.text, '„Zuhause“ ist nicht erreichbar');
    w.online();
    await w.pass(10);
    assert.equal((await w.obs('self'))[0].id, o.id);
  });
  it('a flapping gateway that reports itself with every heartbeat is one', async () => {
    await on({ gateways: 'watch' });
    await w.look();
    for (let i = 0; i < 40; i++) w.entry('gateway_flap_warning', { peer_id: w.gateway, flap_count: 7, window_min: 60 }, { ago: i * 30000 });
    await w.look();
    const list = await w.obs();
    assert.equal(list.length, 1);
    assert.equal(list[0].count, 7);
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM assistant_watch_events WHERE type = 'gw_flap'").get().n, 1);
  });
  it('what hangs on a gateway that is away is counted there', async () => {
    await on({ gateways: 'watch', zigbee: 'watch', internet: 'watch' });
    await w.look();
    for (const h of [1, 2, 3]) w.db.prepare('INSERT INTO inetq_outages (peer_id, start_at, end_at, cause) VALUES (?, ?, ?, ?)').run(w.gateway, w.t - h * w.HOUR, w.t - h * w.HOUR + 4 * w.MIN, 'isp');
    w.away(w.gateway);
    await w.pass(34);
    const list = await w.obs();
    assert.deepEqual(list.map((o) => [o.rule, o.attached]), [['gateway', 1]]);
  });
});

describe('gateway_update', () => {
  it('one per failed update, with the reason; gone when the notice is closed', async () => {
    await on({ gateways: 'suggest' }); await w.all();
    const set = (f) => w.db.prepare('UPDATE gateway_meta SET update_failure = ? WHERE peer_id = ?').run(f && JSON.stringify(f), w.gateway);
    set({ request_id: 'r1', confirmed: true, target: '1.68.0', running: '1.67.0', reason: 'no_space', at: w.t, log: 'GEHEIM' });
    await w.pass(14);
    const [o] = await w.obs();
    assert.match(o.say.text, /Speicher war voll/);
    assert.deepEqual([o.plan, o.planNote, o.can.plan], [null, null, false], 'there is no action for it');
    assert.ok(!JSON.stringify(w.db.prepare('SELECT * FROM assistant_observations').all()).includes('GEHEIM'));
    set(null);
    await w.pass(10);
    assert.equal((await w.counts()).self, 1);
  });
});

describe('zigbee', () => {
  it('one observation per gateway, whatever devices; unknown is not solved', async () => {
    await on({ zigbee: 'watch' });
    w.zigbee([{ name: 'Lampe Garten' }]);
    await w.pass(64);
    let [o] = await w.obs();
    assert.equal(o.title.text, 'Lampe Garten ist im Zigbee-Funk nicht mehr zu sehen');
    const was = w.diag; w.diag = null; // a restart: no diagnosis yet
    w.t += 40 * w.MIN;
    await w.pass(20);
    assert.equal((await w.obs()).length, 1);
    w.diag = was;
    w.zigbee([]);
    await w.pass(10);
    [o] = await w.obs('self');
    assert.equal(o.end.code, 'solved');
  });
  it('two devices in one, the channel only with a better one from GateControl', async () => {
    await on({ zigbee: 'watch' });
    w.zigbee([{ name: 'A' }, { name: 'B' }, { name: 'C' }], { channel: { current: 11, best: 25 } });
    await w.pass(64);
    const [o] = await w.obs();
    assert.deepEqual([o.level, o.count], [2, 3]);
    assert.ok(o.evidence.some((e) => /empfiehlt 25/.test(e.text)));
    assert.equal(w.wstore.get(o.id).action.id, 'zigbee_channel');
  });
});

describe('backup, storage, disk', () => {
  it('incomplete, failed, overdue; a full disk stands in the way of a plan', async () => {
    await on({ backups: 'suggest' }); await w.all();
    w.files = [{ filename: 'a', created: new Date(w.t).toISOString(), incomplete: [{ id: 'x', name: 'X' }] }];
    w.disk = 96;
    await w.pass(34);
    const o = (await w.obs()).find((x) => x.rule === 'backup');
    assert.equal(o.title.text, 'Die letzte Sicherung ist unvollständig');
    assert.equal(o.planNote.code, 'no_space');
    w.disk = 40;
    w.files.unshift({ filename: 'b', created: new Date(w.t).toISOString() });
    await w.pass(10);
    assert.equal((await w.obs()).filter((x) => x.rule === 'backup').length, 0);
    w.entry('autobackup_failed', {});
    w.t += 1000;
    await w.pass(36);
    assert.equal((await w.obs()).find((x) => x.rule === 'backup').title.text, 'Die letzte Sicherung ist gescheitert');
  });
  it('an external target and a storage target by their names', async () => {
    await on({ backups: 'watch' });
    w.db.prepare("INSERT INTO backup_targets (id, name, type, config_enc, last_run_at, last_status, created_at) VALUES (5, 'NAS Keller', 'smb', '', ?, 'failed', '')").run(new Date(w.t).toISOString());
    w.db.prepare("INSERT INTO storage_targets (id, kind, label, failing_since) VALUES (6, 'smb', 'NAS Dach', ?)").run(w.t);
    await w.pass(18);
    assert.deepEqual((await w.obs()).map((o) => o.title.text), ['Speicherziel „NAS Dach“ ist nicht erreichbar']);
    await w.pass(50);
    assert.equal((await w.obs()).length, 2);
  });
  it('a disk above the threshold, with hysteresis, and one that fills up', async () => {
    await on({ backups: 'watch' });
    w.disk = 91;
    await w.pass(64);
    assert.match((await w.obs())[0].title.text, /91 % voll/);
    w.disk = 88;
    await w.pass(20);
    assert.equal((await w.obs()).length, 1, 'not back far enough');
    w.disk = 80;
    await w.pass(10);
    assert.equal((await w.obs()).length, 0);
    w.db.prepare('DELETE FROM assistant_observations').run();
    w.db.prepare("INSERT INTO assistant_watch_events (type, key, at, value) VALUES ('disk', 'disk:server', ?, 60)").run(w.t - 10 * w.DAY);
    await w.pass(64);
    assert.match((await w.obs())[0].title.text, /bald voll/);
  });
});

describe('internet and new devices', () => {
  it('three outages in a day; one short one goes straight to „von selbst gelöst“', async () => {
    await on({ internet: 'watch' });
    await w.look();
    w.entry('inet_outage', { peer_id: w.gateway, minutes: 7 });
    await w.look();
    const [s] = await w.obs('self');
    assert.equal(s.title.text, 'Internet bei „Zuhause“ kurz weg');
    for (const h of [1, 2, 3]) w.db.prepare('INSERT INTO inetq_outages (peer_id, start_at, end_at, cause) VALUES (?, ?, ?, ?)').run(w.gateway, w.t - h * w.HOUR, w.t - h * w.HOUR + 4 * w.MIN, 'isp');
    await w.look();
    assert.match((await w.obs())[0].title.text, /heute oft ausgefallen/);
    assert.equal(w.notes().length, 1);
  });
  it('always at the same time, on four days, also over midnight', async () => {
    await on({ internet: 'watch' });
    const { at, local } = require('../src/services/assistant/watch/time');
    const l = local(w.t);
    [[1, 1435], [2, 5], [3, 1438], [4, 2]].forEach(([d, m]) => w.db.prepare('INSERT INTO inetq_outages (peer_id, start_at, end_at, cause) VALUES (?, ?, ?, ?)').run(w.gateway, at(l.y, l.m, l.d - d - 1, m), at(l.y, l.m, l.d - d - 1, m) + 60000, 'isp'));
    await w.look();
    assert.match((await w.obs())[0].title.text, /fällt immer gegen/);
  });
  it('a new device is a number: neither name nor address is stored or shown', async () => {
    await on({ devices: 'watch' });
    await w.look();
    w.db.prepare("INSERT INTO netwatch_devices (peer_id, mac, ip, hostname, vendor, online, first_seen, last_seen, status, created_at) VALUES (?, 'aa:bb:cc:00:00:09', '192.0.2.77', 'Handy-von-Gast', 'Firma', 1, ?, ?, 'new', ?)").run(w.gateway, w.t, w.t, w.t);
    w.entry('netwatch_new_device', { peer_id: w.gateway, count: 1, devices: [{ label: 'Handy-von-Gast', ip: '192.0.2.77' }] });
    await w.pass(16);
    const [o] = await w.obs();
    assert.equal(o.title.text, 'Ein neues Gerät im Netz von „Zuhause“');
    const all = JSON.stringify([o, w.db.prepare('SELECT * FROM assistant_observations').all(), w.db.prepare('SELECT * FROM assistant_watch_events').all()]);
    for (const bad of ['Handy', '192.0.2.77', 'Firma', 'aa:bb']) assert.ok(!all.includes(bad), bad);
    w.db.prepare("UPDATE netwatch_devices SET status = 'known'").run();
    await w.pass(10);
    assert.equal((await w.counts()).self, 1);
  });
});

describe('reading the log', () => {
  it('goes on after a restart; nothing is lost, nothing counted twice, nothing judged for 15 minutes', async () => {
    await on({ gateways: 'watch' });
    await w.look();
    w.drop(w.gateway, { ago: 90 * w.MIN }); w.drop(w.gateway, { ago: 80 * w.MIN });
    await w.look();
    w.watch.stop();
    w.drop(w.gateway, { ago: 60 * w.MIN }); // while the server was down
    w.entry('system_start', {});
    w.watch.start(w.t); w.watch.stop();
    w.entry('gateway_offline', { peer_id: w.gateway }, { ago: -60000 }); // everything looks gone right after the start
    await w.pass(12);
    assert.equal((await w.obs()).length, 0);
    assert.equal((await w.me.get(w.A)).body.watch.warming, true);
    await w.pass(8);
    const [o] = await w.obs();
    assert.equal(o.count, 3, 'the one of the start does not count');
  });
  it('what happened before it was switched on wakes nothing', async () => {
    for (const h of [4, 3, 2, 1]) w.drop(w.gateway, { ago: h * w.HOUR });
    await on({ gateways: 'watch' });
    await w.pass(10);
    assert.deepEqual(await w.counts(), { open: 0, done: 0, self: 0, mute: 0 });
  });
  it('entries of the assistant never wake it', async () => {
    await on({ gateways: 'watch', internet: 'watch', backups: 'watch' });
    await w.look();
    for (const h of [1, 2, 3]) { w.entry('gateway_offline', { peer_id: w.gateway }, { ago: h * w.HOUR, source: 'assistant' }); w.entry('gateway_recovered', { peer_id: w.gateway, actor: 'assistant' }, { ago: h * w.HOUR - 60000 }); }
    w.entry('autobackup_failed', { actor: 'assistant' });
    w.entry('inet_outage', { peer_id: w.gateway, minutes: 9 }, { source: 'assistant' });
    await w.pass(40);
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM assistant_watch_events WHERE type <> 'disk'").get().n, 0);
    assert.deepEqual(await w.counts(), { open: 0, done: 0, self: 0, mute: 0 });
  });
  it('a long backlog is read in slices, the server goes on in between', async () => {
    await on({ gateways: 'watch' });
    await w.look();
    const ins = w.db.prepare("INSERT INTO activity_log (event_type, message, details, source, severity, created_at) VALUES ('peer_connected', 'x', '{}', 'system', 'info', datetime('now'))");
    w.db.transaction(() => { for (let i = 0; i < 30000; i++) ins.run(); })();
    for (const h of [3, 2, 1]) w.drop(w.gateway, { ago: h * w.HOUR });
    let turns = 0; let run = true;
    const count = () => { turns += 1; if (run) setImmediate(count); };
    setImmediate(count);
    await w.look();
    run = false;
    assert.ok(turns >= 10, `${turns} turns of the loop`);
    assert.equal((await w.obs()).length, 1);
  });
  it('damaged details, an emptied log and a log that starts again do no harm', async () => {
    await on({ gateways: 'watch' });
    await w.look();
    w.db.prepare("INSERT INTO activity_log (event_type, message, details, source) VALUES ('gateway_offline', 'x', '{kaputt', 'system')").run();
    w.entry('gateway_offline', { peer_id: 'abc' }); w.entry('gateway_offline', null);
    await w.look();
    w.db.prepare('DELETE FROM activity_log').run();
    w.db.prepare("UPDATE sqlite_sequence SET seq = 0 WHERE name = 'activity_log'").run();
    await w.look();
    for (const h of [3, 2, 1]) w.drop(w.gateway, { ago: h * w.HOUR });
    await w.look();
    w.drop(w.gateway, { ago: 30 * w.MIN });
    await w.look();
    assert.equal((await w.obs()).length, 1);
  });
  it('a source that breaks is unknown, not solved', async () => {
    await on({ certs: 'watch', gateways: 'watch' });
    w.cert('laden.example.com', 'failed', 9);
    await w.pass(64);
    const tls = require('../src/services/tlsGuard');
    const was = tls.listStatus;
    tls.listStatus = () => { throw new Error('weg'); };
    await w.pass(30);
    tls.listStatus = was;
    assert.equal((await w.obs()).length, 1);
  });
  it('a clock that jumps: it waits anew and nothing lies in the future', async () => {
    await on({ certs: 'watch' });
    w.cert('laden.example.com', 'failed', 9);
    await w.pass(10);
    w.t += 400 * w.DAY; // the clock went to the wrong year …
    w.watch._clockSet(w.t);
    await w.look();
    assert.equal((await w.obs()).length, 0, 'not ripe because of a jump');
    w.t -= 400 * w.DAY; // … and back
    w.watch._clockSet(w.t);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM assistant_observations WHERE last_at > ? OR first_at > ? OR wait_since > ?').get(w.t, w.t, w.t).n, 0);
    await w.pass(16);
    await w.pass(64);
    assert.equal((await w.obs()).length, 1);
  });
});

describe('a flood', () => {
  it('is told once; plans and requests pause until it is quiet', async () => {
    await w.all();
    await on({ gateways: 'watch', certs: 'suggest' });
    w.H.makeDevice(w.adminId);
    await w.look();
    for (let i = 1; i <= 38; i++) w.entry('route_down', { routeId: i });
    for (const n of ['a', 'b', 'c']) w.cert(`${n}.example.com`, 'paused', 9);
    await w.pass(8);
    for (let i = 1; i <= 38; i++) w.entry('route_down', { routeId: i });
    await w.pass(6);
    const s = (await w.me.get(w.A)).body.watch;
    assert.equal(s.flood.count, 38);
    const list = await w.obs();
    assert.deepEqual(list.map((o) => o.planNote.code), ['flood', 'flood', 'flood']);
    assert.deepEqual(w.notes('assistant_watch%').map((n) => n.event_type), ['assistant_watch_digest']);
    await w.pass(24);
    assert.equal((await w.me.get(w.A)).body.watch.flood, null);
    assert.ok((await w.obs()).every((o) => o.plan && o.plan.state === 'open'));
    assert.equal(w.notes('assistant_watch%').length, 1);
  });
});
