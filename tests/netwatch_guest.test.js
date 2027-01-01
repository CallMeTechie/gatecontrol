'use strict';

// "Gast (Besuch)" in the network watch (services/netwatch.js, migration 170):
// a friend's phone that visits and may use the WLAN. A guest is known (no
// "new device" notice, not "Im Blick"), belongs to nobody of the household
// (no owner, never counting for presence — homePresence, Familie, plugins),
// is merged with the other decisions over the gateways of one home network,
// and the WLAN-Wächter lists it last, marked and unticked.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const argon2 = require('argon2');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let app, agent, csrf, db, nw, a, b, annaId;
const MIN = 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const VISITOR = 'aa:00:00:00:0c:01'; // a private (random) address
const VISITOR2 = '00:1a:2b:00:0c:02';
const HOME_PC = '00:1a:2b:00:0c:03';
const ROUTER = '00:1a:2b:00:0c:fe';

const dev = (mac, extra) => ({ mac, ip: '192.168.10.' + (parseInt(mac.slice(-2), 16) % 250 + 2), vendor: null, hostname: null, randomMac: false, online: true,
  firstSeen: Date.now() - MIN, lastSeen: Date.now(), ports: null, ...extra });
const report = (g, body) => supertest(app).post('/api/v1/gateway/netwatch').set('Authorization', 'Bearer ' + g.apiToken).send(body).expect(200);
const admin = (method, g, path) => agent[method]('/api/v1/gateways/' + g.peer.id + path).set('X-CSRF-Token', csrf);
const rowOf = (g, mac) => db.prepare('SELECT * FROM netwatch_devices WHERE peer_id = ? AND mac = ?').get(g.peer.id, mac);
/** In one home and made alike before: no question whose device it is (tests/home_choice.test.js). */
const alikeBefore = () => require('../src/services/settings').set('home_choice', JSON.stringify({ agreed: [{ ids: [a.peer.id, b.peer.id], at: Date.now() }] }));
const notices = () => db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE event_type = 'netwatch_new_device'").get().n;

function clearDevices() {
  db.prepare('DELETE FROM netwatch_devices').run();
  db.prepare("DELETE FROM activity_log WHERE event_type LIKE 'netwatch%'").run();
  nw._resetForTest();
  nw._gapMs = null;
}

async function memberAgent() {
  const hash = await argon2.hash('Plain!Pass1234', require('../src/utils/argon2Options'));
  db.prepare('INSERT INTO users (username, password_hash, role, self_service_enabled) VALUES (?, ?, ?, 1)').run('guest-test-member', hash, 'user');
  const m = supertest.agent(app);
  const page = await m.get('/login').expect(200);
  const token = page.text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
  await m.post('/login').type('form').send({ username: 'guest-test-member', password: 'Plain!Pass1234', _csrf: token }).expect(302);
  const prof = await m.get('/profile');
  const mm = prof.text.match(/csrfToken:\s*'([^']+)'/);
  return { m, csrf: mm ? mm[1] : '' };
}

before(async () => {
  ({ app, agent } = await setup());
  csrf = getCsrf();
  require('../src/services/license')._overrideForTest({ gateway_peers: 10 });
  const gateways = require('../src/services/gateways');
  gateways.notifyConfigChanged = async () => {};
  a = await gateways.createGateway({ name: 'Gateway Flur' });
  b = await gateways.createGateway({ name: 'Gateway Keller' });
  db = require('../src/db/connection').getDb();
  nw = require('../src/services/netwatch');
  const pool = require('../src/services/gatewayPool');
  const p = pool.createPool({ name: 'Heimnetz', mode: 'failover', failback_cooldown_s: 0 });
  pool.addMember(p, a.peer.id, 10);
  pool.addMember(p, b.peer.id, 20);
  const anna = await require('../src/services/users').create({ username: 'guest-anna', password: 'AnnaPass123!x', role: 'user', display_name: 'Anna' });
  annaId = anna.id;
  db.prepare('INSERT OR REPLACE INTO presence_consent (user_id, enabled, updated_at) VALUES (?, 1, ?)').run(annaId, Date.now());
});

after(() => {
  nw._resetForTest();
  teardown();
});

describe('migration 170', () => {
  it('adds netwatch_devices.guest, 0 for every row', () => {
    const m = require('../src/db/migrationList').migrations.find((x) => x.version === 170);
    assert.equal(m.name, 'netwatch_guest');
    assert.equal(m.detect(db), true);
    const col = db.prepare('PRAGMA table_info(netwatch_devices)').all().find((c) => c.name === 'guest');
    assert.equal(col.notnull, 1);
    assert.equal(String(col.dflt_value), '0');
  });
});

describe('assigning "Gast (Besuch)"', () => {
  beforeEach(clearDevices);

  it('a new device confirmed as guest: known, nobody\'s, no presence; no notice for it later', async () => {
    nw._gapMs = 300;
    await report(a, { full: true, devices: [dev(ROUTER)] }); // inventory
    await report(a, { devices: [dev(HOME_PC)] }); // a new device: notified at once
    assert.equal(notices(), 1);
    // the next new device within the gap waits for the collected notice — the decision comes first
    await report(a, { devices: [dev(VISITOR, { randomMac: true })] });
    const id = rowOf(a, VISITOR).id;
    const r = await admin('put', a, '/netwatch/devices/' + id).send({ name: 'Handy Besuch', ownerUserId: null, guest: true, status: 'known' }).expect(200);
    assert.equal(r.body.device.guest, true);
    assert.equal(r.body.device.status, 'known');
    assert.equal(r.body.device.ownerUserId, null);
    assert.equal(r.body.device.presence, false);
    assert.ok(rowOf(a, VISITOR).notified_at, 'decided → never notified as new');
    await sleep(400);
    nw.flushPending();
    assert.equal(notices(), 1, 'no notice for the guest');
    // on the other gateway of the home network as well — and B seeing it later is no new device there
    await report(b, { full: true, devices: [dev(ROUTER)] });
    await report(b, { devices: [dev(VISITOR, { randomMac: true })] });
    const rb = rowOf(b, VISITOR);
    assert.equal(rb.guest, 1);
    assert.equal(rb.status, 'known');
    assert.equal(rb.name, 'Handy Besuch');
    await sleep(20);
    assert.equal(notices(), 1);
    const act = db.prepare("SELECT details FROM activity_log WHERE event_type = 'netwatch_device_changed' ORDER BY id DESC").get();
    assert.ok(JSON.parse(act.details).changes.includes('guest'));
  });

  it('a guest has no owner, is not "Im Blick" and does not count for presence (400 otherwise)', async () => {
    await report(a, { full: true, devices: [dev(ROUTER), dev(VISITOR2)] });
    const id = rowOf(a, VISITOR2).id;
    for (const body of [{ guest: true, ownerUserId: annaId }, { guest: true, status: 'watch' }, { guest: true, presence: true }, { guest: 'yes' }]) {
      const res = await admin('put', a, '/netwatch/devices/' + id).send(body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.equal(rowOf(a, VISITOR2).guest, 0);
  });

  it('can be changed later: guest ↔ person ↔ household ↔ unknown', async () => {
    await report(a, { full: true, devices: [dev(ROUTER), dev(VISITOR2)] });
    const id = rowOf(a, VISITOR2).id;
    const put = (body) => admin('put', a, '/netwatch/devices/' + id).send(body).expect(200).then((r) => r.body.device);
    // a person's counting phone becomes a guest: the owner and presence go
    let d = await put({ ownerUserId: annaId, presence: true, status: 'known' });
    assert.equal(d.presence, true);
    d = await put({ ownerUserId: null, guest: true });
    assert.deepEqual([d.guest, d.ownerUserId, d.presence, d.status], [true, null, false, 'known']);
    // guest → a person (an older client that does not know `guest`): the guest mark ends
    d = await put({ ownerUserId: annaId });
    assert.deepEqual([d.guest, d.ownerUserId], [false, annaId]);
    d = await put({ ownerUserId: null, guest: true });
    // guest → "Unbekannt – im Blick behalten"
    d = await put({ status: 'watch' });
    assert.deepEqual([d.guest, d.status], [false, 'watch']);
    d = await put({ guest: true, status: 'known' });
    // guest → household
    d = await put({ guest: false });
    assert.deepEqual([d.guest, d.ownerUserId, d.status], [false, null, 'known']);
    // the same on B (one home network)
    assert.equal(rowOf(a, VISITOR2).guest, 0);
  });

  it('the list says guest, and the filter "Gäste" shows only them', async () => {
    await report(a, { full: true, devices: [dev(ROUTER), dev(VISITOR2), dev(HOME_PC)] });
    await admin('put', a, '/netwatch/devices/' + rowOf(a, VISITOR2).id).send({ guest: true }).expect(200);
    const all = (await admin('get', a, '/netwatch').expect(200)).body;
    assert.equal(all.devices.find((x) => x.mac === VISITOR2).guest, true);
    assert.equal(all.devices.find((x) => x.mac === HOME_PC).guest, false);
    const g = (await admin('get', a, '/netwatch?filter=guest').expect(200)).body;
    assert.deepEqual(g.devices.map((x) => x.mac), [VISITOR2]);
    const owned = (await admin('get', a, '/netwatch?filter=owned').expect(200)).body;
    assert.equal(owned.devices.length, 0);
  });

  it('admins only: a member session and an API token are refused', async () => {
    await report(a, { full: true, devices: [dev(ROUTER), dev(VISITOR2)] });
    const id = rowOf(a, VISITOR2).id;
    const { m, csrf: mc } = await memberAgent();
    const res = await m.put('/api/v1/gateways/' + a.peer.id + '/netwatch/devices/' + id).set('X-CSRF-Token', mc).send({ guest: true });
    assert.equal(res.status, 403);
    const { rawToken } = require('../src/services/tokens').create({ name: 'guest-tok', scopes: ['full-access'] }, '127.0.0.1');
    const res2 = await supertest(app).put('/api/v1/gateways/' + a.peer.id + '/netwatch/devices/' + id).set('Authorization', 'Bearer ' + rawToken).send({ guest: true });
    assert.equal(res2.status, 403);
    assert.equal(rowOf(a, VISITOR2).guest, 0);
  });
});

describe('merge over the home network (reconcileHomes)', () => {
  beforeEach(clearDevices);

  function insert(g, mac, extra) {
    const r = { name: null, owner_user_id: null, status: 'new', presence: 0, guest: 0, decided_at: null, notified_at: null, ...extra };
    db.prepare(`INSERT INTO netwatch_devices (peer_id, mac, first_seen, last_seen, name, owner_user_id, status, presence, guest, decided_at, notified_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(g.peer.id, mac, Date.now() - MIN, Date.now(), r.name, r.owner_user_id, r.status, r.presence, r.guest,
      r.decided_at, r.notified_at, Date.now(), Date.now());
  }

  it('the guest decided last wins — without the owner of the other row', () => {
    alikeBefore();
    const t0 = Date.now() - 10 * MIN;
    insert(a, VISITOR2, { owner_user_id: annaId, presence: 1, status: 'known', decided_at: t0 });
    insert(b, VISITOR2, { name: 'Handy Besuch', guest: 1, status: 'known', decided_at: t0 + MIN });
    insert(a, HOME_PC, { status: 'known', guest: 1 }); // a guest on A (never decided by time)
    insert(b, HOME_PC, { status: 'new' }); // still new on B → takes the guest mark, no open notice
    nw.reconcileHomes();
    for (const g of [a, b]) {
      const r = rowOf(g, VISITOR2);
      assert.deepEqual([r.guest, r.owner_user_id, r.presence, r.status, r.name], [1, null, 0, 'known', 'Handy Besuch']);
    }
    assert.equal(rowOf(b, HOME_PC).guest, 1);
    assert.equal(rowOf(b, HOME_PC).status, 'known');
    assert.deepEqual(nw.reconcileHomes(), { devices: 0, rows: 0 });
  });

  it('a person decided later than the guest: the guest mark goes', () => {
    alikeBefore();
    const t0 = Date.now() - 10 * MIN;
    insert(a, VISITOR2, { guest: 1, status: 'known', decided_at: t0 });
    insert(b, VISITOR2, { owner_user_id: annaId, status: 'known', decided_at: t0 + MIN });
    nw.reconcileHomes();
    for (const g of [a, b]) assert.deepEqual([rowOf(g, VISITOR2).guest, rowOf(g, VISITOR2).owner_user_id], [0, annaId]);
  });
});

describe('a guest is no household device: presence, Familie, plugins, WLAN-Wächter', () => {
  beforeEach(clearDevices);

  it('never among the presence MACs of a gateway nor among a person\'s devices', async () => {
    const hp = require('../src/services/homePresence');
    await report(a, { full: true, devices: [dev(ROUTER), dev(VISITOR2)] });
    const id = rowOf(a, VISITOR2).id;
    await admin('put', a, '/netwatch/devices/' + id).send({ ownerUserId: annaId, presence: true }).expect(200);
    assert.ok(hp.macsFor(a.peer.id).includes(VISITOR2));
    assert.equal(hp.devices(annaId).length, 1);
    await admin('put', a, '/netwatch/devices/' + id).send({ ownerUserId: null, guest: true }).expect(200);
    assert.ok(!hp.macsFor(a.peer.id).includes(VISITOR2));
    assert.ok(!hp.macsFor(b.peer.id).includes(VISITOR2));
    assert.equal(hp.devices(annaId).length, 0);
    // even a row that says otherwise (written by hand) is not watched for presence
    db.prepare('UPDATE netwatch_devices SET owner_user_id = ?, presence = 1 WHERE mac = ?').run(annaId, VISITOR2);
    assert.ok(!hp.macsFor(a.peer.id).includes(VISITOR2));
  });

  it('WLAN-Wächter: marked "guest", listed after the household\'s devices, not ticked; ticking it stays possible', async () => {
    const wlan = require('../src/services/wlanGuard');
    await report(a, { full: true, devices: [dev(ROUTER), dev(VISITOR2, { hostname: 'aaa-besuch' }), dev(HOME_PC, { hostname: 'zzz-pc' })] });
    await admin('put', a, '/netwatch/devices/' + rowOf(a, VISITOR2).id).send({ guest: true }).expect(200);
    let v = wlan.view(a.peer.id);
    const macs = v.devices.map((d) => d.mac);
    const guest = v.devices.find((d) => d.mac === VISITOR2);
    assert.equal(guest.guest, true);
    assert.equal(guest.watched, false);
    assert.equal(v.devices.find((d) => d.mac === HOME_PC).guest, false);
    assert.ok(macs.indexOf(VISITOR2) > macs.indexOf(HOME_PC), 'guests after the household (although "aaa" sorts first)');
    assert.equal(macs[macs.length - 1], VISITOR2);
    // ticked by hand: it is watched like any other device and keeps its mark
    await admin('put', a, '/wlan').send({ devices: [{ mac: VISITOR2, tolerance: 'auto' }] }).expect(200);
    v = wlan.view(a.peer.id);
    assert.equal(v.devices[0].mac, VISITOR2);
    assert.equal(v.devices[0].watched, true);
    assert.equal(v.devices[0].guest, true);
    await admin('put', a, '/wlan').send({ devices: [] }).expect(200);
  });
});
