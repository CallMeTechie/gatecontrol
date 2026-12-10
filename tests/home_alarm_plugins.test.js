'use strict';

// Hausalarm for plugins (permissions.homeAlarm, services/homeAlarm.js, docs/plugins.md "Home alarm"): the
// permission in plugin.json and the install dialog, the hook homeAlarm only to running plugins with the
// permission (raised "mittel", raised "hoch", cleared; the radio sensor; new figures are no transition),
// the payload (counters only — never a MAC address or a BSSID), gc.homeAlarm.events({ after }) with its
// cursor to fetch what a plugin missed (24 hours), state() / gateways(), ERR_HOME_ALARM_DENIED.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { helloPackage, HELLO } = require('./helpers/plugins');
const { setup, teardown, getCsrf } = require('./helpers/setup');

const API = '/api/v1/plugins';
const MIN = 60 * 1000;
const helloManifest = JSON.parse(fs.readFileSync(path.join(HELLO, 'plugin.json'), 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));
const CAM1 = 'aa:bb:cc:00:00:21';
const CAM2 = 'aa:bb:cc:00:00:22';
const CAM3 = 'aa:bb:cc:00:00:23';
const AP = 'aa:bb:cc:00:00:01';
const MAC_RE = /(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}/i;

const HOOK_JS = `'use strict';
module.exports = {
  async start(gc) {
    if (!gc.homeAlarm) return;
    // hooks can overlap: one after the other, so that no read-modify-write loses an event
    let chain = Promise.resolve();
    gc.homeAlarm.on((ev) => {
      chain = chain.then(async () => {
        const prev = (await gc.storage.get('seen')) || [];
        await gc.storage.set('seen', prev.concat([ev]));
      });
      return chain;
    });
  },
  async request(req, gc) {
    if (req.path === '/kv') {
      if (req.method === 'POST') { await gc.storage.set(String(req.body.key), req.body.value); return { json: { ok: true } }; }
      return { json: { ok: true, value: await gc.storage.get(String(req.query.key)) } };
    }
    if (req.path === '/has') return { json: { has: !!gc.homeAlarm } };
    try {
      if (req.path === '/events') {
        const o = {};
        if (req.query.after != null) o.after = Number(req.query.after);
        if (req.query.limit != null) o.limit = Number(req.query.limit);
        return { json: await gc.homeAlarm.events(o) };
      }
      if (req.path === '/state') return { json: await gc.homeAlarm.state() };
      if (req.path === '/gateways') return { json: await gc.homeAlarm.gateways() };
    } catch (e) { return { status: 400, json: { code: e.code || null, message: e.message } }; }
    return { status: 404, json: { ok: false } };
  },
  async render() { return { html: '<p>alarm</p>' }; },
};
`;

let app, agent, csrf, db, gw, wlan, ha, runtime, plugins, supertest;
let uidSeq = 0;
const uid = (p) => `${p}-${++uidSeq}`;

function pkg(id, withAlarm) {
  const permissions = { ...clone(helloManifest.permissions), storage: true, ...(withAlarm ? { homeAlarm: true } : {}) };
  return helloPackage({ overrides: { id, name: { de: id, en: id }, entry: 'server/alarm.js', permissions }, extra: new Map([['server/alarm.js', HOOK_JS]]) });
}
async function install(buf) {
  const r = await agent.post(API + '/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(buf).expect(200);
  assert.equal(r.body.canInstall, true, JSON.stringify(r.body.checks));
  await agent.post(API + '/install').set('X-CSRF-Token', csrf).send({ token: r.body.token, accept: true }).expect(200);
}
const kv = (id, key, value) => agent.post(`${API}/${id}/api/kv`).set('X-CSRF-Token', csrf).send({ key, value }).expect(200);
const seen = async (id) => (await agent.get(`${API}/${id}/api/kv`).query({ key: 'seen' }).expect(200)).body.value || [];
const pluginGet = (id, p, query = {}) => agent.get(`${API}/${id}/api${p}`).query(query);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(50);
  }
}
/** The plugin got (at least) n hooks → the list. */
const seenN = (id, n) => until(async () => { const s = await seen(id); return s.length >= n ? s : null; });
const report = (events) => supertest(app).post('/api/v1/gateway/wlanguard').set('Authorization', 'Bearer ' + gw.apiToken).send({ events }).expect(200);

function reset() {
  db.prepare('DELETE FROM wlan_events').run();
  db.prepare('DELETE FROM wlan_incidents').run();
  db.prepare('DELETE FROM home_alarm_events').run();
}

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  supertest = require('supertest');
  require('../src/services/license')._overrideForTest({ gateway_peers: 10, email_alerts: true });
  const gateways = require('../src/services/gateways');
  gw = await gateways.createGateway({ name: 'Gateway Zuhause' });
  gateways.notifyConfigChanged = async () => {};
  db = require('../src/db/connection').getDb();
  db.prepare('UPDATE gateway_meta SET last_health = ?, alive = 1, last_seen_at = ? WHERE peer_id = ?')
    .run(JSON.stringify({ telemetry: { gateway_version: '1.52.0', capabilities: ['netwatch', 'wlanguard'] } }), Date.now(), gw.peer.id);
  wlan = require('../src/services/wlanGuard');
  ha = require('../src/services/homeAlarm');
  runtime = require('../src/services/plugins/runtime');
  plugins = require('../src/services/plugins');
  await install(pkg('ha-hook', true));
  await install(pkg('ha-none', false));
  for (const id of ['ha-hook', 'ha-none']) assert.equal(await runtime.waitRunning(id), true, id);
});
after(async () => { ha._hookMs = null; await plugins.stop(); teardown(); });
beforeEach(async () => {
  reset();
  for (const id of ['ha-hook', 'ha-none']) await kv(id, 'seen', null);
});

describe('permission homeAlarm', () => {
  it('plugin.json: a boolean; anything else is refused; older manifests default to false', () => {
    const manifest = require('../src/services/plugins/manifest');
    const base = clone(helloManifest);
    const ok = manifest.validate({ ...base, permissions: { ...base.permissions, homeAlarm: true } });
    assert.equal(ok.ok, true, JSON.stringify(ok.errors));
    assert.equal(ok.manifest.permissions.homeAlarm, true);
    const none = manifest.validate(base);
    assert.equal(none.manifest.permissions.homeAlarm, false);
    const bad = manifest.validate({ ...base, permissions: { ...base.permissions, homeAlarm: 'ja' } });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => /permissions\.homeAlarm: invalid/.test(e)), JSON.stringify(bad.errors));
  });

  it('the install dialog names it ("Hausalarm-Ereignisse empfangen"); the summary of an installed plugin carries it', async () => {
    const r = await agent.post(API + '/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(pkg('ha-dialog', true)).expect(200);
    assert.equal(r.body.plugin.permissions.homeAlarm, true);
    assert.equal(r.body.plugin.rights.homeAlarm, true, 'an update that adds it asks again');
    const n = await agent.post(API + '/inspect').set('X-CSRF-Token', csrf).set('Content-Type', 'application/octet-stream').send(pkg('ha-dialog', false)).expect(200);
    assert.equal(n.body.plugin.permissions.homeAlarm, false);
    const de = require('../src/i18n/de.json');
    const en = require('../src/i18n/en.json');
    assert.equal(de['plugins.perm.home_alarm'], 'Hausalarm-Ereignisse empfangen');
    for (const k of ['plugins.perm.home_alarm', 'plugins.perm.home_alarm_on']) assert.ok(de[k] && en[k], k);
    const ui = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'plugins-ui.js'), 'utf8');
    assert.match(ui, /perm\.homeAlarm\) rows\.push\(\{ label: t\('plugins\.perm\.home_alarm'\)/);
  });

  it('gc.homeAlarm exists only with the permission; the host refuses the calls without it (ERR_HOME_ALARM_DENIED)', async () => {
    assert.equal((await pluginGet('ha-hook', '/has').expect(200)).body.has, true);
    assert.equal((await pluginGet('ha-none', '/has').expect(200)).body.has, false);
    const hostApi = require('../src/services/plugins/hostApi');
    const without = { id: 'ha-none', manifest: { permissions: { homeAlarm: false } } };
    for (const api of ['homeAlarm.events', 'homeAlarm.state', 'homeAlarm.gateways']) {
      await assert.rejects(() => Promise.resolve().then(() => hostApi.handle(without, api, {})), (e) => e.code === 'ERR_HOME_ALARM_DENIED', api);
    }
    const withIt = { id: 'ha-hook', manifest: { permissions: { homeAlarm: true } } };
    assert.deepEqual(await hostApi.handle(withIt, 'homeAlarm.events', { opts: {} }), { events: [], cursor: 0, more: false });
  });
});

describe('hook homeAlarm', () => {
  it('outage "mittel" → raised; flood within ± 2 min → raised "hoch"; all clear → cleared — only to plugins with the permission', async () => {
    const t = Date.now() - 2 * MIN;
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: false, startedAt: t, at: t }]);
    await report([{ id: uid('x'), kind: 'deauth', bssid: AP, channel: 6, frames: 412, broadcast: 380, rssi: -71, beaconRssi: -48, reason: 7, spoofed: true, windowSec: 10, at: t + 20000 }]);
    // new figures of the running alarm are no transition
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2, CAM3], routerDown: false, at: t + 30000 }]);
    wlan.tick(Date.now() + 61 * 1000);
    // the radio stays quiet: the all-clear comes with the gateway's clear (+ 2 min after the flood)
    await report([{ id: uid('c'), kind: 'clear', startedAt: t, at: t + 20000 + 2 * MIN + 1000 }]);
    const got = await seenN('ha-hook', 3);
    assert.ok(got, 'ha-hook got the hooks');
    await sleep(200);
    const list = await seen('ha-hook');
    assert.equal(list.length, 3, 'one hook per transition: ' + JSON.stringify(list.map((e) => e.id)));
    const inc = db.prepare('SELECT * FROM wlan_incidents').get();
    const g = gw.peer.id;
    assert.deepEqual(list.map((e) => [e.id, e.type, e.level, e.kind, e.cause]), [
      [`wa:${g}:${inc.id}:medium`, 'raised', 'medium', 'outage', 'wifi_or_ap'],
      [`wa:${g}:${inc.id}:high`, 'raised', 'high', 'attack', 'deauth'],
      [`wa:${g}:${inc.id}:clear`, 'cleared', 'clear', 'attack', 'deauth'],
    ]);
    // seq rises
    assert.ok(list[0].seq < list[1].seq && list[1].seq < list[2].seq);
    for (const e of list) {
      assert.equal(e.incidentId, inc.id);
      assert.equal(e.gatewayId, g);
      assert.equal(e.gateway, 'Gateway Zuhause');
      assert.equal(e.startedAt, new Date(t).toISOString());
      assert.ok(Date.parse(e.at) > 0);
    }
    assert.equal(list[0].endedAt, null);
    assert.equal(list[2].endedAt, new Date(inc.ended_at).toISOString());
    assert.deepEqual([list[0].down, list[1].down, list[2].down], [2, 2, 0]);
    assert.ok(list[1].watched >= 2);
    await sleep(100);
    assert.deepEqual(await seen('ha-none'), [], 'no permission, no hook');
  });

  it('the payload: exactly the documented keys, counters only — no MAC address, no BSSID, no device name', async () => {
    db.prepare('INSERT OR REPLACE INTO netwatch_devices (peer_id, mac, ip, name, online, first_seen, last_seen, created_at, status) VALUES (?, ?, ?, ?, 1, ?, ?, ?, \'known\')')
      .run(gw.peer.id, CAM1, null, 'Kamera Einfahrt', Date.now(), Date.now(), Date.now());
    const t = Date.now();
    await report([{ id: uid('x'), kind: 'deauth', bssid: AP, channel: 6, frames: 50, broadcast: 9, at: t - 30000 }]);
    await report([{ id: uid('d'), kind: 'device_down', mac: CAM1, at: t }]);
    const list = await seenN('ha-hook', 2);
    assert.ok(list);
    assert.deepEqual(list.map((e) => [e.level, e.kind]), [['medium', 'deauth'], ['high', 'attack']]);
    for (const e of list) {
      assert.deepEqual(Object.keys(e).sort(), ['at', 'cause', 'down', 'endedAt', 'gateway', 'gatewayId', 'id', 'incidentId', 'kind', 'level', 'seq', 'startedAt', 'type', 'watched'].sort());
      const text = JSON.stringify(e);
      assert.doesNotMatch(text, MAC_RE, 'no MAC address or BSSID');
      assert.doesNotMatch(text, /aa:bb:cc|bssid|mac/i);
      assert.doesNotMatch(text, /Kamera Einfahrt/, 'no device name');
    }
    // the stored rows (the cursor's source) hold no address either
    for (const r of db.prepare('SELECT payload FROM home_alarm_events').all()) assert.doesNotMatch(r.payload, MAC_RE);
  });

  it('the radio sensor down / back: raised "mittel" kind sensor, cleared — without counters', async () => {
    const t = Date.now();
    await report([{ id: uid('s'), kind: 'sensor_down', source: 'watchdog', reason: 'restarts_exhausted', at: t - MIN }]);
    await report([{ id: uid('s'), kind: 'sensor_up', source: 'watchdog', at: t }]);
    const list = await seenN('ha-hook', 2);
    assert.ok(list);
    assert.deepEqual(list.map((e) => [e.type, e.level, e.kind, e.cause, e.watched, e.down]), [
      ['raised', 'medium', 'sensor', null, null, null],
      ['cleared', 'clear', 'sensor', null, null, null],
    ]);
  });

  it('a failing or stopped plugin never holds up the guard; a transition is stored once (no second hook)', async () => {
    ha._hookMs = 1;
    try {
      const t = Date.now();
      await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: false, at: t }]);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM wlan_incidents').get().n, 1, 'the incident is there whatever the plugin does');
    } finally { ha._hookMs = null; }
    const inc = db.prepare('SELECT * FROM wlan_incidents').get();
    const again = ha.raised({ ...inc, data: JSON.parse(inc.data) }, 'outage');
    assert.equal(again, null, 'the same transition is not announced twice');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM home_alarm_events').get().n, 1);
  });
});

describe('gc.homeAlarm.events — the cursor', () => {
  it('after = seq returns what came later, oldest first; limit and more; the cursor of an empty answer is the newest seq', async () => {
    const t = Date.now() - 3 * MIN;
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: true, startedAt: t, at: t }]);
    await report([{ id: uid('x'), kind: 'deauth', channel: 6, frames: 40, broadcast: 5, at: t + 10000 }]);
    await report([{ id: uid('c'), kind: 'clear', startedAt: t, at: t + 10000 + 2 * MIN + 1000 }]);
    const all = (await pluginGet('ha-hook', '/events').expect(200)).body;
    assert.equal(all.events.length, 3);
    assert.equal(all.more, false);
    assert.deepEqual(all.events.map((e) => e.level), ['medium', 'high', 'clear']);
    assert.equal(all.cursor, all.events[2].seq);
    // a plugin that saw the first one (stored its seq) gets the two after it — the same payloads as the hook
    const rest = (await pluginGet('ha-hook', '/events', { after: all.events[0].seq }).expect(200)).body;
    assert.deepEqual(rest.events.map((e) => e.id), all.events.slice(1).map((e) => e.id));
    const ids = new Set(rest.events.map((e) => e.id));
    const hooked = await until(async () => { const l = (await seen('ha-hook')).filter((e) => ids.has(e.id)); return l.length === ids.size ? l : null; });
    assert.deepEqual(rest.events, hooked);
    // paging
    const page = (await pluginGet('ha-hook', '/events', { after: 0, limit: 2 }).expect(200)).body;
    assert.equal(page.events.length, 2);
    assert.equal(page.more, true);
    assert.equal(page.cursor, page.events[1].seq);
    const page2 = (await pluginGet('ha-hook', '/events', { after: page.cursor, limit: 2 }).expect(200)).body;
    assert.deepEqual(page2.events.map((e) => e.level), ['clear']);
    assert.equal(page2.more, false);
    // nothing newer: the cursor stays at the newest seq
    const none = (await pluginGet('ha-hook', '/events', { after: all.cursor }).expect(200)).body;
    assert.deepEqual(none, { events: [], cursor: all.cursor, more: false });
  });

  it('a plugin that was stopped catches up after its restart: the hook missed it, events({ after }) has it', async () => {
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: false, at: Date.now() }]);
    const first = await seenN('ha-hook', 1);
    const cursor = first[0].seq;
    await plugins.setEnabled('ha-hook', false);
    await report([{ id: uid('x'), kind: 'deauth', channel: 6, frames: 40, broadcast: 5, at: Date.now() }]);
    await plugins.setEnabled('ha-hook', true);
    assert.equal(await runtime.waitRunning('ha-hook'), true);
    await sleep(200);
    assert.equal((await seen('ha-hook')).length, 1, 'not delivered while stopped, not replayed');
    const r = (await pluginGet('ha-hook', '/events', { after: cursor }).expect(200)).body;
    assert.deepEqual(r.events.map((e) => [e.type, e.level, e.kind]), [['raised', 'high', 'attack']]);
  });

  it('only 24 hours back; wrong arguments → ERR_INVALID', async () => {
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: false, at: Date.now() }]);
    db.prepare('UPDATE home_alarm_events SET at = ?').run(Date.now() - 25 * 60 * MIN);
    const r = (await pluginGet('ha-hook', '/events').expect(200)).body;
    assert.deepEqual(r.events, []);
    ha.prune();
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM home_alarm_events').get().n, 0);
    for (const q of [{ after: -1 }, { after: 1.5 }, { limit: 0 }, { limit: 501 }]) {
      const b = (await pluginGet('ha-hook', '/events', q).expect(400)).body;
      assert.equal(b.code, 'ERR_INVALID', JSON.stringify(q));
    }
  });
});

describe('gc.homeAlarm.state / gateways', () => {
  it('state: the open incidents with counters; gateways: those with the guard switched on', async () => {
    assert.deepEqual((await pluginGet('ha-hook', '/gateways').expect(200)).body, []);
    require('../src/services/gatewayFeatures').set(gw.peer.id, { wlanguard: { enabled: true, devices: [CAM1, CAM2, CAM3] } }, { user: 'system' });
    assert.deepEqual((await pluginGet('ha-hook', '/gateways').expect(200)).body, [{ id: gw.peer.id, name: 'Gateway Zuhause', watcher: true, sensor: false }]);
    const t = Date.now() - MIN;
    await report([{ id: uid('o'), kind: 'outage', down: [CAM1, CAM2], routerDown: true, startedAt: t, at: t }]);
    const st = (await pluginGet('ha-hook', '/state').expect(200)).body;
    const inc = db.prepare('SELECT id FROM wlan_incidents').get();
    assert.deepEqual(st, [{ incidentId: inc.id, gatewayId: gw.peer.id, gateway: 'Gateway Zuhause', kind: 'outage', level: 'medium', cause: 'router_or_power',
      startedAt: new Date(t).toISOString(), clearPending: false, watched: 3, down: 2 }]);
    assert.doesNotMatch(JSON.stringify(st), MAC_RE);
    await report([{ id: uid('c'), kind: 'clear', startedAt: t, at: Date.now() }]);
    assert.deepEqual((await pluginGet('ha-hook', '/state').expect(200)).body, []);
    require('../src/services/gatewayFeatures').set(gw.peer.id, { wlanguard: { enabled: false } }, { user: 'system' });
  });
});
