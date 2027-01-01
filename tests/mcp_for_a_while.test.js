'use strict';

// What Claude Code may for a while (docs/feature-mcp.md „Persönliches“, „Zugriff auf Zeit“): the person gives it, for one
// kind or for everyday changes, and it is over at its time, at every other end at once, and never gives what is not hers.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const HOME = '10.8.0.40';
const DAY = '2026-07-28';
const META = { 'io.modelcontextprotocol/protocolVersion': DAY, 'io.modelcontextprotocol/clientCapabilities': {} };
const MIN = 60000;
let w, kim, lisa, pc, access, key, grants, phone, theirs, gw, n = 0;
/** Both clocks move together; each can be moved alone. */
const time = { now: 0, up: 0 };

const gc = async (name, args = {}) => {
  const r = await supertest(w.app).post('/mcp').set({ 'X-Forwarded-For': HOME, Authorization: `Bearer ${key}`, 'MCP-Protocol-Version': DAY, 'Mcp-Method': 'tools/call', 'Mcp-Name': name })
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } });
  if (r.status !== 200) return { error: `http ${r.status}` };
  return JSON.parse(r.body.result.content[0].text);
};
const look = (f, params, more = {}) => gc('gc_read', { function: f, ...(params ? { params } : {}), ...more });
const change = (f, params) => gc('gc_change', { steps: [{ function: f, params }], request_key: `key-${String(++n).padStart(8, '0')}` });
const areas = (a) => w.store.setAccess(access.id, { enabled: true, areas: { ...require('../src/services/mcp/stage').defaults(), ...a } });
const A = () => `/api/v1/mcp/accesses/${access.id}`;
const request = async (id) => (await kim.get(`/api/v1/mcp/requests/${id}`).expect(200)).body.request;
/** The person allows what a reading call asked for. */
const allow = async (r, minutes = 60) => { const x = await request(r.request); const a = await kim.confirmed('post', `/api/v1/mcp/requests/${x.id}/approve`, `/api/v1/mcp/requests/${x.id}/confirm`, { digest: x.digest, minutes }); await w.requests._idle(); return a; };
const see = (kind, minutes = 60) => grants.start(w.store.access(access.id), kind, minutes);
const full = (minutes = 60) => kim.confirmed('post', `${A()}/full`, `${A()}/full/confirm`, { minutes });
const log = (type, message, o) => require('../src/services/activity').log(type, message, o);
const own = (ms) => w.db.prepare('UPDATE mcp_device_since SET since = ?').run(ms);
const app = (peer, user) => { const t = Number(w.db.prepare('SELECT id FROM api_tokens WHERE peer_id = ?').get(peer).id); w.db.prepare('UPDATE api_tokens SET user_id = ? WHERE id = ?').run(user, t); w.db.prepare("INSERT INTO notify_device_prefs (token_id, enabled, topics) VALUES (?, 1, '[]')").run(t); return t; };
const notes = () => w.db.prepare("SELECT event_type AS t, title, body FROM notifications WHERE event_type LIKE 'mcp_full_%' ORDER BY id").all();

before(async () => {
  w = await world();
  require('../src/services/mcp/functions')._setForTest([]);
  require('../src/services/license')._overrideForTest({ api_tokens: true, http_routes: -1, vpn_peers: -1, gateway_peers: 40, internal_dns: true });
  grants = require('../src/services/mcp/grants');
  grants._clock.now = () => Date.now() + time.now;
  grants._clock.up = () => performance.now() + time.up;
  kim = await w.person('kim');
  lisa = await w.person('lisa');
  pc = w.peer('werkstatt', HOME);
  phone = w.peer('handy-kim', '10.8.0.50', kim.id);
  theirs = w.peer('handy-lisa', '10.8.0.51', lisa.id);
  const gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async () => {};
  gw = (await gateways.createGateway({ name: 'haus' })).peer.id;
  access = await w.access(kim, pc);
  key = require('../src/services/mcp/keys').issue(pc, 'demo', HOME).token;
});
after(() => w.teardown());
beforeEach(() => {
  time.now = 0; time.up = 0;
  for (const t of ['mcp_freed_names', 'mcp_grants', 'mcp_requests', 'mcp_actions', 'mcp_reads', 'activity_log', 'notification_deliveries', 'notifications']) w.db.prepare(`DELETE FROM ${t}`).run();
  grants._forgetForTest();
  w.db.prepare('UPDATE mcp_accesses SET brake_at = NULL').run();
  require('../src/services/mcp/accesses').setStopped(null);
  areas({ personal: 'ask', devices: 'ask' });
  require('../src/services/settings').set('mcp.accounts_since', '0');
  w.db.prepare("UPDATE users SET created_at = datetime('now', '-1 minute') WHERE id = ?").run(kim.id);
  own(1);
});

describe('something personal', () => {
  it('is asked for by its kind, once for all functions of it, and read after the person said how long', async () => {
    const r = await look('logs.activity', {}, { reason: 'Ich suche den Ausfall' });
    assert.equal(r.state, 'waiting', JSON.stringify(r));
    assert.match((await kim.post(`/api/v1/mcp/requests/${r.request}/confirm`, { digest: (await request(r.request)).digest })).body.error, /wie lange|how long/);
    assert.equal((await look('logs.activity', { limit: 5 })).request, r.request, 'the same question');
    const other = await look('home.devices', { id: gw });
    assert.notEqual(other.request, r.request, 'another kind, another question');
    const x = await request(r.request);
    assert.deepEqual([x.reason, x.steps.length, x.steps[0].effect], ['Ich suche den Ausfall', 1, 'personal']);
    const t = x.steps[0].texts;
    for (const l of ['de', 'en']) for (const k of [t.title.key, t.did.key, t.sum.key, ...t.lines.flatMap((y) => [y.key, y.params.word]), ...t.warnings.map((y) => y.key)]) assert.ok(require(`../src/i18n/${l}.json`)[k], `${l} ${k}`);
    for (const minutes of [undefined, 0, 30, 2880, '60', 61]) assert.equal((await kim.post(`/api/v1/mcp/requests/${x.id}/confirm`, { digest: x.digest, minutes })).body.field, 'minutes', String(minutes));
    assert.equal((await allow(r, 15)).status, 202);
    const g = grants.live(access.id, 'activity');
    assert.equal(g.ends_at - g.started_at, 15 * MIN);
    assert.ok(Array.isArray((await look('logs.activity')).result.entries));
    assert.equal((await gc('gc_wait', { request: r.request })).steps[0].result.kind, 'activity');
    for (const [f, p] of [['logs.requests'], ['status.traffic'], ['notices.history'], ['ai.usage'], ['home.devices', { id: gw }]]) assert.equal((await look(f, p)).state, 'waiting', `${f} is another kind`);
  });

  it('what was confirmed for a quarter of an hour cannot become a day', async () => {
    const r = await look('logs.activity');
    const x = await request(r.request);
    const c = (await kim.post(`/api/v1/mcp/requests/${x.id}/confirm`, { digest: x.digest, minutes: 15 }).expect(200)).body;
    const no = await kim.post(`/api/v1/mcp/requests/${x.id}/approve`, { digest: x.digest, minutes: 1440, confirmation: { passkey: kim.key.get(c.passkeyOptions) } });
    assert.notEqual(no.status, 202);
    assert.equal(grants.live(access.id, 'activity'), null);
  });

  it('with the area off nobody is asked; what is closed is never to be had', async () => {
    areas({ personal: 'off' });
    assert.equal((await look('logs.activity')).error, 'refused');
    areas({ personal: 'ask' });
    for (const [f, p] of [['people.sessions', { id: kim.id }], ['people.device_places', { id: kim.id, peerId: phone }], ['people.profile', { id: lisa.id }], ['people.activity', { id: lisa.id }], ['home.dns', { id: gw }], ['home.wlan_events', { id: gw }], ['gateways.discovered', { id: gw }], ['waf.bans'], ['settings.lockout'], ['peers.all_support_bundles'], ['logs.recent']]) assert.equal((await look(f, p)).error, 'not_given', f);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM mcp_requests').get().n, 0);
  });

  it('every personal function has a kind with its words, or is closed', () => {
    const { KINDS } = require('../src/services/mcp/personal');
    const all = [...require('../src/services/mcp/catalog').all().values()].filter((e) => e.effect === 'personal');
    assert.deepEqual([...new Set(all.filter((e) => e.kind).map((e) => e.kind))].sort(), [...KINDS].sort());
    for (const e of all) assert.equal(!!e.locked, !e.kind, e.id);
    for (const l of ['de', 'en']) for (const k of KINDS) for (const x of ['', '.sees', '.also', '.not']) assert.ok(require(`../src/i18n/${l}.json`)[`mcp.word.personal.${k}${x}`]);
  });

  it('a changing function needs a right that exists, by its name of today, and is never personal itself', () => {
    const { all, rights } = require('../src/services/mcp/catalog/changes');
    const { KINDS } = require('../src/services/mcp/personal');
    const some = [...all().values()].filter((e) => e.right || e.aloneWith);
    assert.ok(some.length >= 4);
    for (const e of all().values()) {
      for (const k of ['right', 'aloneWith']) if (k in e) assert.ok(KINDS.includes(e[k]), `${e.id} ${k} ${e[k]}`);
      assert.ok(e.area !== 'personal' && e.effect !== 'personal', e.id);
    }
    for (const k of ['right', 'aloneWith']) {
      for (const bad of ['personal', 'household', 'full', 'Home', '', null, undefined, true, ['home']]) assert.throws(() => rights('x.y', { area: 'home', effect: 'change', [k]: bad }), /right that is not there/, `${k} ${bad}`);
      rights('x.y', { area: 'home', effect: 'change', [k]: 'home' });
    }
    for (const bad of [{ area: 'personal', effect: 'change' }, { area: 'home', effect: 'personal' }]) assert.throws(() => rights('x.y', bad), /not personal/);
  });

  it('during access for a while it is asked for all the same', async () => {
    see('full');
    assert.equal((await look('logs.activity')).state, 'waiting');
  });
});

describe('the end', () => {
  const on = async () => (await look('logs.activity')).result !== undefined;
  it('comes at the minute, and a request that was already at work does not get its answer any more', async (t) => {
    see('activity', 15);
    time.now = time.up = 15 * MIN - 2000;
    assert.equal(await on(), true);
    time.now = time.up = 15 * MIN;
    assert.equal(await on(), false);
    assert.equal(w.db.prepare("SELECT reason FROM mcp_grants WHERE kind = 'activity'").get().reason, 'time');
    see('home', 15);
    const dispatch = require('../src/services/mcp/dispatch');
    const { call } = dispatch;
    t.mock.method(dispatch, 'call', async (...a) => { const r = await call(...a); time.now = time.up = 31 * MIN; return r; });
    const r = await look('home.devices', { id: gw });
    assert.deepEqual([r.error, r.result], ['ask', undefined]);
  });

  it('goes by both clocks: whichever is through first, and a jump of the one on the wall ends it', () => {
    for (const [now, up, reason] of [[60 * MIN, 0, 'time'], [0, 60 * MIN, 'time'], [-5 * MIN, 0, 'clock'], [5 * MIN, 0, 'clock'], [-24 * 60 * MIN, 0, 'clock'], [0.5 * MIN, 0, null], [59 * MIN, 59 * MIN, null]]) {
      time.now = time.up = 0;
      const g = see('activity');
      [time.now, time.up] = [now, up];
      assert.equal(!!grants.live(access.id, 'activity'), reason === null, `${now} ${up}`);
      assert.equal(grants.row(g.id).reason, reason);
      time.now = time.up = 0;
      grants.endAll('person');
    }
  });

  it('comes at once with everything that takes the access away, for what is personal and for access for a while', async () => {
    const ends = {
      person: () => Promise.all([kim.del(`${A()}/personal/activity`).expect(200), kim.del(`${A()}/full`).expect(200)]),
      'another administrator': () => Promise.all([lisa.del(`${A()}/personal/activity`).expect(200), lisa.del(`${A()}/full`).expect(200)]),
      'from the computer itself': () => Promise.all([kim.del(`${A()}/personal/activity`, {}, HOME).expect(200), kim.del(`${A()}/full`, {}, HOME).expect(200)]),
      off: () => kim.put(A(), { enabled: false }).expect(200),
      stop: () => kim.post('/api/v1/mcp/stop').expect(200),
      restart: () => grants._forgetForTest(),
      license: () => require('../src/services/license')._overrideForTest({ api_tokens: false }),
      computer: () => w.db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(pc),
      restored: () => require('../src/services/mcp').beforeRestore()(),
    };
    for (const [what, end] of Object.entries(ends)) {
      const both = [see('activity'), see('full')];
      assert.deepEqual([grants.live(access.id, 'activity') !== null, grants.full(access.id)], [true, true], what);
      await end();
      assert.deepEqual([grants.live(access.id, 'activity'), grants.full(access.id)], [null, false], what);
      // back as it was: what is over stays over
      require('../src/services/license')._overrideForTest({ api_tokens: true, http_routes: -1, vpn_peers: -1, gateway_peers: 40, internal_dns: true });
      w.db.prepare('UPDATE peers SET enabled = 1 WHERE id = ?').run(pc);
      require('../src/services/mcp/accesses').setStopped(null);
      areas({ personal: 'ask' });
      const { _personBasis, _computerBasis, peer } = require('../src/services/mcp/accesses');
      w.store.setBasis(access.id, _personBasis(kim.id), _computerBasis(peer(pc)));
      assert.equal(require('../src/services/mcp/accesses').problemOf(w.store.access(access.id)), null, what);
      assert.deepEqual([grants.live(access.id, 'activity'), grants.full(access.id)], [null, false], `${what}, on again`);
      assert.ok(both.every((g) => grants.row(g.id).ended_at), what);
      assert.equal(Number(require('../src/services/settings').get('mcp.accounts_since', '0')) > 0, what === 'restored', what);
    }
  });

  it('an area that goes off takes what is personal with it, not the rest', async () => {
    see('activity'); see('full');
    await kim.put(A(), { areas: { personal: 'off' } }).expect(200);
    assert.deepEqual([grants.live(access.id, 'activity'), grants.full(access.id)], [null, true]);
  });

  it('parts of a long answer are gone with it', async () => {
    see('activity');
    const parts = require('../src/services/mcp/parts');
    parts.keep(access.id, 'x', 'long');
    await kim.del(`${A()}/personal/activity`).expect(200);
    assert.equal(parts.find(access.id, 'x'), null);
    see('activity');
    assert.equal((await look('logs.activity', {}, { part: 2 })).error, 'part_gone');
  });

  it('it cannot be made longer, only ended and given anew', async () => {
    see('activity', 15);
    assert.throws(() => see('activity', 1440), { code: 'running' });
    assert.equal((await change('personal.look', { kind: 'activity' })).error, 'no_change');
    see('full', 15);
    assert.equal((await kim.post(`${A()}/full/confirm`, { minutes: 60 })).body.code, 'running');
  });
});

describe('only what is hers, and nobody\'s', () => {
  const bait = (x) => assert.ok(!/lisa|203\.0\.113|10\.8\.0\.51|198\.51\.100|KOEDER/i.test(JSON.stringify(x)), JSON.stringify(x).match(/.{0,80}(?:lisa|10\.8\.0\.51|198\.51\.100|KOEDER).{0,40}/i)?.[0]);

  it('activity: her own, GateControl and gateways; no number, page or total tells of the rest', async () => {
    see('activity');
    const seen = async () => (await look('logs.activity')).result;
    log('avatar_changed', 'her own', { source: 'admin', details: { userId: kim.id, actorId: kim.id }, ipAddress: '203.0.113.9' });
    log('login', 'User kim logged in', { source: 'admin', ipAddress: '203.0.113.9' });
    log('peer_connected', 'her phone', { details: { peerId: phone } });
    log('gateway_down', 'Gateway haus is offline', { details: { peerId: gw }, severity: 'warning' });
    log('system_start', 'started', {});
    const before = await seen();
    assert.deepEqual([before.entries.length, before.total], [6, 6], 'with the one that she allowed this');
    for (const [t, m, o] of [
      ['login', 'User lisa logged in', { source: 'admin', ipAddress: '198.51.100.7' }],
      ['login_failed', 'Failed login for user: lisa', { source: 'admin' }],
      // at her account, by somebody else or by nobody knows whom
      ['login_failed', 'Failed login for user: kim', { source: 'admin', ipAddress: '198.51.100.7' }],
      ['user_password_reset', 'KOEDER', { source: 'admin', details: { userId: kim.id, actorId: lisa.id }, ipAddress: '198.51.100.7' }],
      ['profile_updated', 'KOEDER', { source: 'admin', details: { userId: kim.id, by: lisa.id }, ipAddress: '198.51.100.7' }],
      ['group_member_added', 'KOEDER', { source: 'admin', details: { userId: kim.id, actorId: null } }],
      ['token_created', 'KOEDER', { source: 'admin', details: { userId: kim.id, tokenId: 3 } }],
      ['user_updated', 'KOEDER', { source: 'admin', details: { userId: kim.id } }],
      ['peer_updated', 'KOEDER', { source: 'admin', details: { peerId: phone } }],
      ['peer_connected', 'KOEDER', { details: { peerId: theirs } }],
      ['peer_updated', 'KOEDER', { source: 'admin', details: { userId: lisa.id, peerId: phone } }],
      ['peer_updated', 'KOEDER', { source: 'admin' }],
      ['peer_disconnected', 'KOEDER', { details: { peerId: pc } }],
      ['gateway_down', 'KOEDER', { details: { peerId: theirs } }],
      ['system_start', 'KOEDER', { source: 'admin' }],
      ['netwatch_new_device', 'KOEDER', { details: { peerId: gw } }],
      ['something_new', 'KOEDER', {}],
      ['rdp_session_start', 'KOEDER', { details: { user: 'lisa' } }],
    ]) log(t, m, o);
    const after = await seen();
    assert.deepEqual(after, before, 'not one thing moves when somebody else does something');
    bait(after);
    assert.deepEqual((await look('logs.activity', { page: 2, limit: 4 })).result.entries.length, 2);
    const a = await look('logs.activity');
    assert.equal(a.left_out, require('../src/services/mcp/personal').LEFT_OUT);
  });

  it('a device that was with somebody else tells of her only from then on', async () => {
    see('activity'); see('traffic');
    const box = w.peer('geerbt', '10.8.0.52', lisa.id);
    log('peer_connected', 'KOEDER', { details: { peerId: box } });
    w.db.prepare("UPDATE activity_log SET created_at = datetime('now', '-1 hour')").run();
    w.db.prepare("INSERT INTO peer_traffic_snapshots (peer_id, upload_bytes, download_bytes, recorded_at) VALUES (?, 777, 777, datetime('now', '-1 hour'))").run(box);
    assert.equal((await look('peers.traffic', { id: box })).error, 'not_found');
    w.db.prepare('UPDATE peers SET user_id = ? WHERE id = ?').run(kim.id, box);
    bait((await look('logs.activity')).result.entries);
    assert.ok((await look('peers.traffic', { id: box })).result.data.every((x) => x.upload === 0));
    assert.deepEqual((await look('status.top_devices')).result.peers, []);
  });

  it('after a backup was put in, or before her account was there, a number or a name may have been somebody else', async () => {
    see('activity'); see('ai'); see('notices');
    log('password_changed', 'KOEDER', { source: 'user', details: { userId: kim.id } });
    log('login', 'User kim logged in', { source: 'admin', ipAddress: '198.51.100.7' });
    w.db.prepare("UPDATE activity_log SET created_at = datetime('now', '-10 minutes')").run();
    const ago = Date.now() - 10 * MIN;
    w.db.prepare("INSERT INTO ai_requests (at, plugin_id, user_id, kind, outcome) VALUES (?, 'KOEDER', ?, 'text', 'ok')").run(ago, kim.id);
    const id = Number(w.db.prepare("INSERT INTO notifications (event_id, event_type, source, priority, title, created_at) VALUES ('x', 'gateway_down', 'system', 'normal', 'KOEDER', ?)").run(new Date(ago).toISOString()).lastInsertRowid);
    w.db.prepare("INSERT INTO notification_deliveries (notification_id, token_id, user_id, state) VALUES (?, 1, ?, 'sent')").run(id, kim.id);
    const all = async () => [(await look('logs.activity')).result.entries, (await look('ai.requests')).result.requests, (await look('ai.usage')).result.usage.requests, (await look('notices.history')).result.items, (await look('notices.get', { id })).error];
    bait(await all()); // her account is younger
    w.db.prepare("UPDATE users SET created_at = datetime('now', '-1 day') WHERE id = ?").run(kim.id);
    assert.deepEqual((await all()).map((x) => (Array.isArray(x) ? JSON.stringify(x).includes('KOEDER') : x)), [true, true, 1, true, undefined]);
    require('../src/services/mcp/personal').renumbered();
    const now = await all();
    bait(now);
    assert.deepEqual([now[2], now[4]], [0, 'not_found']);
    w.db.prepare('DELETE FROM ai_requests').run();
  });

  it('requests: from her devices by address; not from others, the internet or the network behind a gateway', async () => {
    see('requests');
    const { LOG_FILE } = require('../src/services/accessLog');
    // in the folder of this test alone: written anew, and gone afterwards
    fs.mkdirSync(require('node:path').dirname(LOG_FILE), { recursive: true });
    const gwIp = String(w.db.prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(gw).allowed_ips).split('/')[0];
    const line = (ip, uri) => `${JSON.stringify({ ts: Date.now() / 1000, status: 200, duration: 0.1, size: 1, request: { remote_ip: ip, method: 'GET', host: 'cloud.example.com', uri } })}\n`;
    fs.writeFileSync(LOG_FILE, line('10.8.0.50', '/mine') + line(gwIp, '/api/v1/gateway/heartbeat'));
    const before = (await look('logs.requests')).result;
    assert.deepEqual(before.entries.map((e) => e.uri).sort(), ['/api/v1/gateway/heartbeat', '/mine']);
    fs.appendFileSync(LOG_FILE, ['10.8.0.51', '198.51.100.7', HOME, '::ffff:10.8.0.51', gwIp, ''].map((ip) => line(ip, '/KOEDER')).join(''));
    assert.deepEqual((await look('logs.requests')).result, before);
    const ev = w.db.prepare("INSERT INTO waf_events (ts, host, client_ip, method, uri, rule_id, action) VALUES (?, 'cloud.example.com', ?, 'GET', ?, 1, 'blocked')");
    for (const [ip, uri] of [['10.8.0.50', '/mine'], ['10.8.0.51', '/KOEDER'], ['198.51.100.7', '/KOEDER']]) ev.run(new Date().toISOString(), ip, uri);
    const waf = (await look('waf.events', { limit: 1 })).result;
    assert.deepEqual([waf.events.map((e) => e.uri), waf.next_cursor], [['/mine'], null]);
    fs.rmSync(LOG_FILE, { force: true });
  });

  it('home: the whole list to manage it, but who is there only of her own devices, also in the order and the sums', async () => {
    see('home');
    w.db.prepare('DELETE FROM netwatch_devices').run();
    const add = (mac, name, owner, online, seen) => w.db.prepare("INSERT INTO netwatch_devices (peer_id, mac, ip, name, vendor, status, owner_user_id, online, ports, first_seen, last_seen, created_at) VALUES (?, ?, '192.168.1.9', ?, 'Firma', 'known', ?, ?, '[{\"port\":22}]', 5, ?, 1)").run(gw, mac, name, owner, online, seen);
    add('02:00:00:00:01:01', 'Tablet L', lisa.id, 0, 1000); add('02:00:00:00:01:02', 'Laptop K', kim.id, 0, 1000); add('02:00:00:00:01:03', 'Unbekannt', null, 0, 1000);
    const get = async () => (await look('home.devices', { id: gw })).result;
    const before = await get();
    assert.deepEqual(before.devices.map((d) => [d.name, d.yours, d.online, d.lastSeen !== undefined, d.ports !== undefined]), [['Tablet L', false, undefined, false, false], ['Laptop K', true, false, true, true], ['Unbekannt', false, undefined, false, false]]);
    assert.deepEqual(Object.keys(before.devices[0]).sort(), ['hostname', 'id', 'ip', 'mac', 'name', 'profile', 'randomMac', 'status', 'vendor', 'yours']);
    assert.ok(before.devices.every((d) => typeof d.profile === 'string'));
    w.db.prepare("UPDATE netwatch_devices SET online = 1, last_seen = ?, presence_online = 1, ports = '[]' WHERE name <> 'Laptop K'").run(Date.now());
    assert.deepEqual(await get(), before, 'somebody comes home: nothing moves');
    w.db.prepare("UPDATE netwatch_devices SET online = 1 WHERE name = 'Laptop K'").run();
    assert.equal((await get()).devices[1].online, true);
  });

  it('traffic: her devices, never a gateway or the sum of all', async () => {
    see('traffic');
    const put = (id, b) => w.db.prepare('INSERT INTO peer_traffic_snapshots (peer_id, upload_bytes, download_bytes) VALUES (?, ?, ?)').run(id, b, b);
    w.db.prepare('DELETE FROM peer_traffic_snapshots').run();
    put(phone, 10); put(gw, 5);
    const all = async () => [(await look('status.traffic')).result.data.reduce((s, x) => s + x.upload, 0), (await look('status.top_devices')).result.peers.map((p) => [p.name, p.upload])];
    assert.deepEqual(await all(), [10, [['handy-kim', 10]]]);
    put(theirs, 1000); put(pc, 1000); put(gw, 1000);
    assert.equal((await look('peers.traffic', { id: gw })).error, 'not_found');
    w.db.prepare('INSERT INTO traffic_snapshots (upload_bytes, download_bytes, peer_count) VALUES (5000, 5000, 3)').run();
    assert.deepEqual(await all(), [10, [['handy-kim', 10]]]);
    assert.equal((await look('peers.traffic', { id: theirs })).error, 'not_found');
    assert.deepEqual(await look('peers.traffic', { id: theirs }), { ...await look('peers.traffic', { id: 999999 }) }, 'the same as one that is not there');
  });

  it('notices: to her and about GateControl; AI: what she caused; logs of plugins: what went wrong', async () => {
    see('notices'); see('ai'); see('plugins');
    const note = (type, source, user, title = 'KOEDER') => { const id = Number(w.db.prepare("INSERT INTO notifications (event_id, event_type, source, priority, title, body, created_at) VALUES ('x', ?, ?, 'normal', ?, ?, ?)").run(type, source, title, title, new Date().toISOString()).lastInsertRowid); w.db.prepare("INSERT INTO notification_deliveries (notification_id, token_id, user_id, state) VALUES (?, 1, ?, 'sent')").run(id, user); return id; };
    const mine = note('gateway_down', 'system', kim.id, 'haus');
    const bad = [note('gateway_down', 'system', lisa.id), note('peer_connected', 'system', kim.id), note('plugin_notice', 'plugin:gatecontrol-mail', kim.id), note('x', `manual:${lisa.id}`, kim.id)];
    w.db.prepare("INSERT INTO notification_deliveries (notification_id, token_id, user_id, state) VALUES (?, 2, ?, 'sent')").run(mine, lisa.id);
    assert.deepEqual((await look('notices.history')).result.items.map((x) => x.id), [mine]);
    assert.equal((await look('notices.get', { id: mine })).result.deliveries.length, 1);
    for (const id of bad) assert.equal((await look('notices.get', { id })).error, 'not_found');
    const ai = w.db.prepare("INSERT INTO ai_requests (at, plugin_id, user_id, kind, outcome, cost_microcents) VALUES (?, ?, ?, 'text', 'ok', 1000000)");
    ai.run(Date.now(), 'gatecontrol-a', kim.id); ai.run(Date.now(), 'KOEDER', lisa.id); ai.run(Date.now(), 'KOEDER', null);
    const [r, u] = [(await look('ai.requests')).result, (await look('ai.usage')).result];
    assert.deepEqual([r.requests.length, u.usage.requests], [1, 1]);
    bait([r, u]);
  });
});

describe('nothing personal in the logs', () => {
  it('of the access, the activity log or the server: the kind, how long and how often', async (t) => {
    const logger = require('../src/utils/logger');
    const lines = [];
    for (const l of ['info', 'warn', 'error', 'debug']) t.mock.method(logger, l, (...a) => { lines.push(JSON.stringify(a)); });
    await allow(await look('home.devices', { id: gw }));
    w.db.prepare('DELETE FROM netwatch_devices').run();
    w.db.prepare("INSERT INTO netwatch_devices (peer_id, mac, name, status, owner_user_id, first_seen, last_seen, created_at) VALUES (?, '02:00:00:00:02:01', 'KOEDER-Tablet', 'known', ?, 1, 1, 1)").run(gw, lisa.id);
    assert.ok(JSON.stringify(await look('home.devices', { id: gw, q: 'KOEDER' })).includes('KOEDER-Tablet'));
    t.mock.method(require('../src/services/netwatch'), 'list', () => { throw new Error('KOEDER in an error'); });
    assert.equal((await look('home.devices', { id: gw })).error, 'failed');
    see('activity');
    t.mock.method(require('../src/services/activity'), 'filterSql', () => { throw new Error('KOEDER in an error'); });
    assert.equal((await look('logs.activity')).error, 'failed');
    const mine = lines.filter((x) => /mcp/.test(x) && /KOEDER/.test(x));
    assert.deepEqual(mine, []);
    for (const table of ['activity_log', 'mcp_reads', 'mcp_grants', 'mcp_requests', 'mcp_request_steps', 'notifications']) assert.ok(!JSON.stringify(w.db.prepare(`SELECT * FROM ${table}`).all()).includes('KOEDER'), table);
    const { entries } = (await kim.get(`${A()}/log`).expect(200)).body;
    assert.deepEqual(entries.filter((e) => e.kind === 'grant_started').map((e) => [e.grant, e.minutes]), [['activity', 60], ['home', 60]]);
  });
});

describe('access for a while', () => {
  it('needs her, her passkey, a time that exists, and a backup first', async (t) => {
    for (const minutes of [undefined, 14, 2880, '60']) assert.equal((await kim.post(`${A()}/full/confirm`, { minutes })).body.code, 'invalid');
    assert.equal((await lisa.post(`${A()}/full/confirm`, { minutes: 15 })).body.code, 'not_yours');
    assert.equal((await kim.post(`${A()}/full/confirm`, { minutes: 15 }, HOME)).body.code, 'same_computer');
    assert.equal((await kim.post(`${A()}/full`, { minutes: 15 })).body.code, 'confirm_required');
    for (const minutes of [480, 1440]) assert.equal((await kim.post(`${A()}/full/confirm`, { minutes })).body.code, 'no_device');
    const auto = require('../src/services/autobackup');
    const real = auto.runBackup;
    const broken = t.mock.method(auto, 'runBackup', async () => { throw new Error('disk full'); });
    assert.equal((await full()).body.code, 'no_backup');
    assert.equal(grants.full(access.id), false);
    // stopped while the backup was made
    broken.mock.mockImplementation(async (...a) => { const f = await real(...a); await kim.post('/api/v1/mcp/stop').expect(200); return f; });
    assert.equal((await full()).body.code, 'stopped');
    assert.equal(grants.full(access.id), false);
    require('../src/services/mcp/accesses').setStopped(null);
    broken.mock.restore();
    const ok = await full(15);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.access.full.minutes, 15);
    const g = grants.live(access.id, 'full');
    assert.ok(auto.listBackupFiles().some((f) => f.filename === g.backup));
    assert.deepEqual([...grants.backups()], [g.backup]);
    time.now = time.up = 15 * MIN; grants.tick();
    assert.equal(grants.backups().size, 1, 'kept for a week after the end');
    time.now = 15 * MIN + 7 * 86400000 + 1;
    assert.equal(grants.backups().size, 0);
  });

  it('changes at once what is everyday; the rest asks; afterwards it asks again, in the middle of a request as well', async () => {
    const rename = (name) => change('peers.rename', { id: pc, name });
    assert.equal((await rename('eins')).state, 'waiting');
    w.db.prepare('DELETE FROM mcp_requests').run();
    see('full');
    assert.ok((await gc('gc_status')).without_questions_until);
    const r = await rename('zwei');
    assert.equal(r.state, 'done', JSON.stringify(r));
    const dev = w.peer('weg', '10.8.0.77');
    for (const [f, p] of [['peers.hostname', { id: dev, hostname: 'x' }], ['routes.delete', { address: 'x.example.com' }]]) { const x = await change(f, p); assert.notEqual(x.state, 'done', f); }
    areas({ devices: 'off', personal: 'ask' });
    assert.equal((await rename('drei')).error, 'refused', 'off stays off');
    areas({ devices: 'ask', personal: 'ask' });
    const two = await kim.get(`${A()}/full`).expect(200);
    assert.deepEqual([two.body.entries.length, two.body.entries[0].id, two.body.entries[0].undo], [1, r.request, true]);
    // two steps, and it ends between them
    const names = require('../src/services/mcp/functions').get('peers.rename');
    assert.ok(names);
    const peers = require('../src/services/peers');
    const { update } = peers;
    peers.update = async (...a) => { const x = await update(...a); grants.endAll('person'); return x; };
    let c;
    try { c = await gc('gc_change', { steps: [{ function: 'peers.rename', params: { id: pc, name: 'vier' } }, { function: 'peers.rename', params: { id: dev, name: 'fuenf' } }], request_key: `key-${String(++n).padStart(8, '0')}` }); } finally { peers.update = update; }
    assert.deepEqual([c.state, c.code, c.steps.map((s) => s.state)], ['changed', 'stricter', ['done', 'skipped']]);
    assert.equal(w.db.prepare('SELECT name FROM peers WHERE id = ?').get(dev).name, 'weg');
    const left = (await kim.get(`${A()}/full`).expect(200)).body;
    assert.deepEqual([left.full.reason, left.entries.length], ['person', 2]);
    assert.equal((await rename('sechs')).state, 'waiting');
  });

  it('tells her: on, every three hours, and when it ended without her; her phone ends it', async () => {
    const token = app(phone, kim.id);
    see('full', 1440);
    assert.deepEqual(notes().map((x) => x.t), ['mcp_full_on']);
    time.now = time.up = 180 * MIN - 1000; grants.tick();
    assert.equal(notes().length, 1);
    w.db.prepare('UPDATE mcp_grants SET backup_at = ends_at').run();
    time.now = time.up = 181 * MIN; grants.tick(); grants.tick();
    assert.deepEqual(notes().map((x) => x.t).filter((x) => x === 'mcp_full_still').length, 1);
    const last = w.db.prepare("SELECT id FROM notifications WHERE event_type = 'mcp_full_still' ORDER BY id DESC").get().id;
    const mcp = require('../src/services/mcp');
    assert.equal(mcp.onAck([{ notification_id: last, user_id: lisa.id }], 'mcp_full_end', kim.id), 0);
    assert.equal(mcp.onAck([{ notification_id: last, user_id: lisa.id }], 'mcp_full_end', lisa.id), 0, 'not hers');
    assert.equal(mcp.onAck([{ notification_id: last, user_id: kim.id }], 'mcp_full_end', kim.id), 1);
    assert.equal(grants.full(access.id), false);
    assert.ok(!notes().some((x) => x.t === 'mcp_full_ended'), 'she did it herself');
    time.now = time.up = 0;
    see('full', 15);
    time.now = time.up = 15 * MIN; grants.tick();
    assert.ok(notes().some((x) => x.t === 'mcp_full_ended'));
    for (const x of notes()) assert.ok(!/demo|werkstatt|kim/i.test(`${x.title} ${x.body}`), 'names nothing');
    w.db.prepare('DELETE FROM notify_device_prefs WHERE token_id = ?').run(token);
  });

  it('another backup after six hours when something changed; without it, it ends', async (t) => {
    const g = see('full', 480);
    w.db.prepare('UPDATE mcp_grants SET backup = ?, backup_at = started_at').run('gatecontrol-20270101-000000.json');
    const auto = require('../src/services/autobackup');
    const run = t.mock.method(auto, 'runBackup', async () => { throw new Error('disk full'); });
    time.now = time.up = 361 * MIN;
    grants.tick(); await new Promise((r) => { setTimeout(r, 20); });
    assert.equal(run.mock.callCount(), 0, 'nothing changed');
    w.db.prepare("INSERT INTO mcp_requests (id, access_id, state, stage, digest, content, catalog_version, request_key, created_at, expires_at, decided_at, via, grant_id) VALUES ('req_000000000000000000000001', ?, 'done', 'alone', 'x', 'x', 'x', 'kkkkkkkk', 1, 1, ?, 'rule', ?)").run(access.id, g.started_at + 1000, g.id);
    grants.tick(); await new Promise((r) => { setTimeout(r, 50); });
    assert.equal(run.mock.callCount(), 1);
    assert.equal(grants.row(g.id).reason, 'backup');
  });

  it('takes a list back with one confirmation: exactly the one she saw, newest first, and only hers', async () => {
    see('full');
    const [a, b] = [w.peer('eins', '10.8.0.81'), w.peer('zwei', '10.8.0.82')];
    const name = (id) => w.db.prepare('SELECT name FROM peers WHERE id = ?').get(id).name;
    for (const [id, to] of [[a, 'eins-a'], [b, 'zwei-a'], [a, 'eins-b']]) assert.equal((await change('peers.rename', { id, name: to })).state, 'done');
    await kim.del(`${A()}/full`).expect(200);
    const U = `${A()}/full/undo`;
    const ids = (await kim.get(`${A()}/full`).expect(200)).body.entries.map((x) => x.id);
    for (const requests of [undefined, [], ['req_000000000000000000000009'], [ids[0], ids[0]], [...ids, 'x'], 'x']) assert.equal((await kim.post(`${U}/confirm`, { requests })).body.code, 'invalid', JSON.stringify(requests));
    assert.equal((await lisa.post(`${U}/confirm`, { requests: ids })).body.code, 'not_yours');
    assert.equal((await kim.post(`${U}/confirm`, { requests: ids }, HOME)).body.code, 'same_computer');
    assert.equal((await kim.post(U, { requests: ids })).body.code, 'confirm_required');
    // confirmed for two, sent for three
    const c = (await kim.post(`${U}/confirm`, { requests: ids.slice(0, 2) }).expect(200)).body;
    assert.notEqual((await kim.post(U, { requests: ids, confirmation: { passkey: kim.key.get(c.passkeyOptions) } })).status, 202);
    assert.equal(name(a), 'eins-b');
    assert.equal((await kim.confirmed('post', U, `${U}/confirm`, { requests: ids })).status, 202);
    for (let i = 0; i < 100 && (await kim.get(`${A()}/full`)).body.busy; i += 1) await new Promise((r) => { setTimeout(r, 50); });
    assert.deepEqual([name(a), name(b)], ['eins', 'zwei']);
    const left = (await kim.get(`${A()}/full`).expect(200)).body;
    assert.ok(left.entries.every((x) => x.undone && !x.undo));
    const back = w.db.prepare('SELECT by_person, via, decided_by FROM mcp_requests WHERE undo_of IS NOT NULL').all();
    assert.ok(back.length === 3 && back.every((r) => r.by_person === 1 && r.via === 'portal' && r.decided_by === kim.id));
  });

  it('the band is on every page of an administrator while it runs, and on none for others', async () => {
    const nora = await w.person('nora', { role: 'user' });
    w.db.prepare("UPDATE peers SET client_platform = 'linux', name = 'werkstatt' WHERE id = ?").run(pc);
    const band = async (who, path) => /id="claude-band"[^>]*data-running="([^"]*)"/.exec((await who.get(path)).text)?.[1];
    assert.equal(await band(kim, '/dashboard'), '[]');
    see('full');
    for (const path of ['/dashboard', '/peers', '/settings', `/settings/mcp/computers/${pc}`]) assert.match(await band(kim, path), /werkstatt/, path);
    assert.match(await band(lisa, '/dashboard'), /werkstatt/);
    assert.equal(await band(nora, '/profile'), undefined);
    assert.equal((await nora.get('/api/v1/mcp/full')).status, 403);
    const r = (await lisa.get('/api/v1/mcp/full').expect(200)).body.running;
    assert.deepEqual([r.length, r[0].computer, r[0].secondsLeft > 3500 && r[0].secondsLeft <= 3600], [1, 'werkstatt', true]);
    for (const [path, ok] of [[`/settings/mcp/access/${access.id}/start`, 200], [`/settings/mcp/access/${access.id}/changes`, 200], [`/settings/mcp/access/${access.id}/other`, 302], ['/settings/mcp/access/9999/start', 302]]) assert.equal((await kim.get(path)).status, ok, path);
    assert.match((await kim.get(`/settings/mcp/access/${access.id}/start`)).headers['content-security-policy'], /frame-ancestors 'none'/);
  });

  it('very many changes in a short time end it, she hears of it, and it asks', async () => {
    const g = see('full');
    const act = w.db.prepare("INSERT INTO mcp_actions (access_id, user_id, at, kind) VALUES (?, ?, ?, 'change')");
    for (let i = 0; i < 29; i += 1) act.run(access.id, kim.id, Date.now());
    const rename = (name) => change('peers.rename', { id: theirs, name });
    assert.equal((await rename('dreissig')).state, 'done');
    assert.equal((await rename('einunddreissig')).state, 'waiting');
    assert.deepEqual([grants.full(access.id), grants.row(g.id).reason], [false, 'brake']);
    assert.ok(notes().some((x) => x.t === 'mcp_full_brake') && !notes().some((x) => x.t === 'mcp_full_ended'));
    // on again by herself: counted anew
    w.db.prepare('DELETE FROM mcp_requests').run();
    assert.equal((await full(15)).status, 201);
    assert.equal((await rename('wieder')).state, 'done');
    w.db.prepare("UPDATE peers SET name = 'handy-lisa' WHERE id = ?").run(theirs);
  });

  it('a backup that lacks something: says what, and only a second confirmation of exactly that switches it on', async (t) => {
    const auto = require('../src/services/autobackup');
    const real = auto.filesWithInfo;
    const lacks = (list) => () => real().map((f) => ({ ...f, incomplete: list }));
    const runs = t.mock.method(auto, 'runBackup', auto.runBackup);
    const info = t.mock.method(auto, 'filesWithInfo', lacks([{ id: 'gatecontrol-mail', name: 'Mail', parts: [{ part: 'database', reason: 'too_large' }] }]));
    const first = await full(15);
    assert.deepEqual([first.status, first.body.code, first.body.missing], [409, 'backup_incomplete', [{ name: 'Mail', parts: ['database'] }]]);
    assert.equal(grants.full(access.id), false);
    const go = (without) => kim.confirmed('post', `${A()}/full`, `${A()}/full/confirm`, { minutes: 15, without });
    assert.equal((await go('x')).body.code, 'confirm_expired');
    // confirmed without saying so, sent with it
    const c = (await kim.post(`${A()}/full/confirm`, { minutes: 15 }).expect(200)).body;
    assert.notEqual((await kim.post(`${A()}/full`, { minutes: 15, without: first.body.without, confirmation: { passkey: kim.key.get(c.passkeyOptions) } })).status, 201);
    const before = runs.mock.callCount();
    assert.equal((await go(first.body.without)).status, 201);
    assert.equal(runs.mock.callCount(), before, 'the same backup');
    const g = grants.live(access.id, 'full');
    // the next one: as incomplete as that is agreed to, more is not
    const again = async () => { w.db.prepare("UPDATE mcp_grants SET backup_at = backup_at - 21700000 WHERE id = ?").run(g.id); w.db.prepare("INSERT INTO mcp_requests (id, access_id, state, stage, digest, content, catalog_version, request_key, created_at, expires_at, decided_at, via, grant_id) VALUES (?, ?, 'done', 'alone', 'x', 'x', 'x', ?, 1, 1, ?, 'rule', ?)").run(`req_${String(++n).padStart(24, '0')}`, access.id, `k${String(n).padStart(8, '0')}`, Date.now() + 5, g.id); grants.tick(); for (let i = 0; i < 100 && grants.row(g.id).backup_at < Date.now() - 60000 && !grants.row(g.id).ended_at; i += 1) await new Promise((r) => { setTimeout(r, 20); }); };
    await again();
    assert.equal(grants.row(g.id).ended_at, null);
    info.mock.mockImplementation(lacks([{ id: 'gatecontrol-mail', name: 'Mail', parts: [{ part: 'database' }] }, { id: 'gatecontrol-foto', name: 'Fotos', parts: [{ part: 'files' }] }]));
    await again();
    assert.equal(grants.row(g.id).reason, 'backup');
  });
});

describe('who is in the VPN, without being allowed anything', () => {
  it('is told of her own devices, gateways and those of nobody; whatever Lisa\'s does, no answer moves', async (t) => {
    const read = require('../src/services/mcp/read');
    const catalog = require('../src/services/mcp/catalog');
    const wg = require('../src/services/wireguard');
    const r = Number(w.db.prepare("INSERT INTO routes (domain, target_ip, target_port, peer_id, enabled, external_enabled, route_type, https_enabled, monitoring_enabled, monitoring_status) VALUES ('lisas-seite.example.com', '10.8.0.51', 80, ?, 1, 0, 'http', 1, 1, 'down')").run(theirs).lastInsertRowid);
    const mine = Number(w.db.prepare("INSERT INTO routes (domain, target_ip, target_port, peer_id, enabled, external_enabled, route_type, https_enabled, monitoring_enabled, monitoring_status) VALUES ('kims-seite.example.com', '10.8.0.50', 80, ?, 1, 0, 'http', 1, 1, 'up')").run(phone).lastInsertRowid);
    const online = new Set();
    t.mock.method(wg, 'getStatus', async () => ({ running: true, interface: { listenPort: 1 }, peers: w.db.prepare('SELECT public_key, allowed_ips, id FROM peers').all().map((p) => ({ publicKey: p.public_key, allowedIps: p.allowed_ips, isOnline: online.has(p.id), latestHandshake: online.has(p.id) ? Math.floor(Date.now() / 1000) : 0, transferRx: 0, transferTx: 0, hasPresharedKey: false })) }));
    const set = (id, yes) => { if (yes) online.add(id); else online.delete(id); w.db.prepare('UPDATE peers SET latest_handshake = ? WHERE id = ?').run(yes ? Math.floor(Date.now() / 1000) : 0, id); };
    const ids = { 'GET /peers/:id': theirs, 'GET /routes/:id': r, 'GET /gateways/:id': gw, 'GET /edge/gateways/:id': gw, 'GET /users/:id': lisa.id };
    const all = async (over = {}) => {
      const out = {};
      for (const e of catalog.all().values()) {
        if (e.effect !== 'read' || e.id === 'system.load' || /^(?:backups|offsite)\./.test(e.id)) continue;
        const params = Object.fromEntries(e.path.map((p, i) => [p, /plugins\/:|plugin-catalog\/:/.test(e.route) ? 'hello' : (i ? 1 : ({ ...ids, ...over })[Object.keys(ids).find((x) => e.route.startsWith(x))] || 1)]));
        try { out[e.id] = JSON.stringify((await read.run(e, params, { accessId: access.id, userId: kim.id })).result).replace(/("(?:generated_at|uptime\w*|checked_?at|at|now|from|to)"):(?:"[^"]*"|[\d.]+)/gi, '$1:0'); } catch (x) { out[e.id] = x.code; }
      }
      return out;
    };
    set(theirs, false); set(phone, true);
    await all();
    const before = await all();
    set(theirs, true);
    w.db.prepare("UPDATE routes SET monitoring_status = 'up', monitoring_last_change = datetime('now'), monitoring_response_time = 12 WHERE id = ?").run(r);
    const after = await all();
    assert.deepEqual(Object.keys(after).filter((k) => after[k] !== before[k]), []);
    const of = (x, id) => JSON.parse(x['peers.list']).peers.find((p) => p.id === id).isOnline;
    assert.equal(of(after, theirs), 'not shown');
    assert.match(after['routes.get'], /"monitoring_status":"not shown"/);
    assert.match(after['routes.targets'], /"isOnline":"not shown"/);
    // hers is there, and it moves
    const own = await all({ 'GET /peers/:id': phone, 'GET /routes/:id': mine });
    assert.deepEqual([of(own, phone), of(own, pc)], [true, false]);
    assert.match(own['routes.get'], /"monitoring_status":"up"/);
    const figures = JSON.parse(own['status.figures']);
    assert.deepEqual([figures.peers.clients.online, figures.monitoring], [1, { total: 1, up: 1, down: 0 }]);
    // the log of the server: that it did not answer, by number, by name, or only in words
    const { filterOf } = require('../src/services/logPeople');
    const may = (fields, msg = 'x') => filterOf('0')('warn', fields, msg);
    for (const [fields, msg] of [[{ routeId: r }, 'Failed to sync'], [{ domain: 'Lisas-Seite.example.com' }, 'x'], [{ routeIds: [1, r] }, 'x'], [{ err: 'x', more: { route_id: r } }, 'x'], [{}, 'Circuit breaker opened'], [{ routeId: 999999 }, 'Circuit breaker re-opened from half-open'], [{ target_id: theirs }, 'access reconcile removePeer failed'], ...['household sign-in (x) failed', 'Passkey login error', 'kiosk: pairing failed', 'portal: PIN check failed', 'me: listing devices failed', 'remote session token failed', 'bridges: an event was not understood', 'public link: upload failed', 'Heartbeat failed', 'cloud connection failed'].map((m) => [{ err: 'x' }, m])]) assert.equal(may(fields, msg), false, JSON.stringify(fields) + msg);
    assert.equal(may({ routeId: 999999 }), true, 'an address that leads to nobody');
    for (const m of ['Off-site upload hook failed', 'Caddy does not have the stored configuration yet', 'bridges: clean-up failed', 'portal: caddy sync failed', 'gateway phase 3b admin API failed', 'Failed to restore backup']) assert.equal(may({ err: 'x' }, m), true, m);
    assert.equal(filterOf(undefined), null, 'the pages of the administrator show everything');
    for (const e of catalog.all().values()) if (e.effect === 'read' && !/^(?:gateways|home|edge|pools)\./.test(e.id) && e.id !== 'peers.gateway_info') assert.ok(!/last_used|last_seen|last_login|last_handshake|lastSeen|lastUsed/.test(JSON.stringify(e.out)), e.id);
    set(phone, false);
    assert.equal(JSON.parse((await all())['status.figures']).peers.clients.online, 0);
    assert.equal((await change('routes.check', { id: r })).error, 'not_shown');
    w.db.prepare('DELETE FROM routes WHERE id IN (?, ?)').run(r, mine);
  });
});

describe('afterwards', () => {
  it('a backup that is really put in ends all of it', async () => {
    const backup = require('../src/services/backup');
    const both = [see('full'), see('home')];
    const file = JSON.parse(JSON.stringify(await backup.createBackup()));
    await backup.restoreBackup(file);
    assert.deepEqual(both.map((g) => grants.row(g.id).reason).filter(Boolean).length, 2);
    assert.ok(both.every((g) => grants.row(g.id).ended_at));
    assert.deepEqual([grants.full(access.id), grants.live(access.id, 'home')], [false, null]);
    assert.ok(Number(require('../src/services/settings').get('mcp.accounts_since', '0')) > 0);
  });
});
