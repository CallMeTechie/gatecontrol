'use strict';

// Somebody set up a device in a person's name: the person is told once, when the device is really there
// (services/newDeviceNotice.js) — every way in, and none when there is nothing new.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown } = require('./helpers/setup');
const H = require('./helpers/notify');

let app, agent, csrf, adminId, enrollment, peers, tokens, wireguard;
let n = 0;

const db = () => H.db();
const post = (url, body) => agent.post(url).set('X-CSRF-Token', csrf).send(body);
const redeem = (code, over = {}) => supertest(app).post('/api/v1/client/enroll')
  .send({ code, hostname: `phone-${++n}`, platform: 'android', clientVersion: '1.10.0', ...over });
const notices = (userId) => db().prepare("SELECT * FROM notifications WHERE event_id = 'device_new_owner' ORDER BY id").all()
  .filter((x) => JSON.parse(x.target).ids[0] === userId);
const rowsOf = (id) => db().prepare('SELECT * FROM notification_deliveries WHERE notification_id = ? ORDER BY token_id').all(id);

/** The WireGuard server reports a handshake of this device. */
async function handshake(peerId) {
  const p = db().prepare('SELECT public_key FROM peers WHERE id = ?').get(peerId);
  const real = wireguard.getStatus;
  wireguard.getStatus = async () => ({ running: true, peers: [{ publicKey: p.public_key, transferRx: 1, transferTx: 1, latestHandshake: Math.floor(Date.now() / 1000), isOnline: true, allowedIps: '192.0.2.9/32', endpoint: null }] });
  try { await require('../src/services/peerStatus').pollPeerStatus(); } finally { wireguard.getStatus = real; }
}

before(async () => {
  const ctx = await setup();
  ({ app, agent } = ctx);
  csrf = ctx.csrfToken;
  adminId = db().prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  enrollment = require('../src/services/clientEnrollment');
  peers = require('../src/services/peers');
  tokens = require('../src/services/tokens');
  wireguard = require('../src/services/wireguard');
});
after(() => { require('../src/services/notify/stream')._resetForTest(); teardown(); });

let anna, phone;
beforeEach(() => {
  anna = H.makeUser(`nd-anna-${++n}`, { language: 'de' });
  phone = H.makeDevice(anna, { name: `nd-phone-${n}` });
});

describe('a device an administrator set up', () => {
  it('setup code: nothing at the code, one notice once the device is there', async () => {
    const made = await post('/api/v1/enrollment', { userId: anna, name: 'Annas Tablet' }).expect(201);
    assert.equal(notices(anna).length, 0);
    const r = await redeem(made.body.code).expect(200);
    const [x, ...more] = notices(anna);
    assert.equal(more.length, 0);
    assert.equal(x.title, 'Neues Gerät auf deinen Namen');
    assert.match(x.body, /^„Annas Tablet“ wurde am \d\d\.\d\d\.\d\d, \d\d:\d\d von einem Administrator für dich eingerichtet\. Kennst du das Gerät nicht,/);
    // no address, code or key, and nobody by name
    assert.doesNotMatch(x.body, /\d+\.\d+\.\d+\.\d+|admin\b/);
    assert.ok(!x.body.includes(made.body.code) && !x.body.includes(r.body.token));
    // the other phone and the portal, not the device it is about
    const mine = db().prepare('SELECT id FROM api_tokens WHERE peer_id = ?').get(r.body.peerId).id;
    const to = rowsOf(x.id);
    assert.deepEqual(to.map((d) => d.token_id), [0, phone.tokenId]);
    assert.ok(!to.some((d) => d.token_id === mine));
    // later handshakes say nothing more
    await handshake(r.body.peerId);
    assert.equal(notices(anna).length, 1);
  });

  it('the first device of a person: it stands in the portal', async () => {
    const ben = H.makeUser(`nd-ben-${n}`, { language: 'en' });
    const { code } = enrollment.createCode({ userId: ben, actorId: adminId });
    await redeem(code).expect(200);
    const [x] = notices(ben);
    assert.equal(x.title, 'New device in your name');
    const [row, ...more] = rowsOf(x.id);
    assert.equal(more.length, 0);
    assert.deepEqual([row.token_id, row.user_id, row.state, row.via], [0, ben, 'delivered', 'portal']);
    // nothing in the cleanup takes it away, reading it works
    require('../src/services/notify/retention').run();
    assert.equal(rowsOf(x.id)[0].state, 'delivered');
    assert.equal(require('../src/services/notify/hub').markRead(ben, null), 1);
    assert.equal(rowsOf(x.id)[0].state, 'read');
  });

  it('access with a token: when the app registers its device, once', async () => {
    const made = await post('/api/v1/enrollment', { kind: 'token', name: 'Annas PC', scopes: ['client'], userId: anna }).expect(201);
    const r = await redeem(made.body.code).expect(200);
    assert.equal(r.body.peerId, null);
    assert.equal(notices(anna).length, 0);
    const first = await supertest(app).post('/api/v1/client/register').set('Authorization', `Bearer ${r.body.token}`).send({ hostname: `pc-${n}`, platform: 'windows', clientVersion: '2.0.0' });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(notices(anna).length, 1);
    assert.match(notices(anna)[0].body, /^„Annas PC“ .* von einem Administrator/);
    await supertest(app).post('/api/v1/client/register').set('Authorization', `Bearer ${r.body.token}`).send({ hostname: `pc-${n}`, platform: 'windows', clientVersion: '2.0.1' }).expect(200);
    // an access is for one device: another computer with it gets the same one, no second
    const other = await supertest(app).post('/api/v1/client/register').set('Authorization', `Bearer ${r.body.token}`).send({ hostname: `other-${n}`, platform: 'windows', clientVersion: '2.0.1' }).expect(200);
    assert.equal(other.body.peerId, first.body.peerId);
    assert.equal(notices(anna).length, 1);
  });

  it('a configuration for the app WireGuard (iPhone): with the first handshake, once', async () => {
    const r = await post('/api/v1/peers', { name: `iphone-${n}`, user_id: anna }).expect(201);
    assert.equal(notices(anna).length, 0);
    await handshake(r.body.peer.id);
    await handshake(r.body.peer.id);
    assert.equal(notices(anna).length, 1);
    assert.match(notices(anna)[0].body, new RegExp(`^„iphone-${n}“ .* von einem Administrator`));
  });

  it('a Linux computer (Fernzugriff): when the agent used the code', async () => {
    const remote = require('../src/services/remote/enrollment');
    const made = remote.issue('#assistant', { userId: anna, name: 'Heimserver', actorId: adminId });
    assert.equal(notices(anna).length, 0);
    await redeem(made.code, { platform: 'linux', hostname: `srv-${n}` }).expect(200);
    assert.equal(notices(anna).length, 1);
    assert.match(notices(anna)[0].body, /^„Heimserver“/);
  });

  it('a child gets it like everybody', async () => {
    const child = H.makeUser(`nd-kid-${n}`, { language: 'de' });
    const g = db().prepare("INSERT INTO groups (name, kind) VALUES (?, 'family')").run(`Familie ${n}`).lastInsertRowid;
    db().prepare("INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, 'child')").run(g, child);
    const { code } = enrollment.createCode({ userId: child, actorId: adminId });
    await redeem(code).expect(200);
    assert.equal(notices(child).length, 1);
  });

  it('the quiet hours of the person hold', async () => {
    db().prepare("INSERT INTO notify_user_prefs (user_id, quiet_from, quiet_to, tz, critical_bypass) VALUES (?, '00:00', '23:59', 'UTC', 1)").run(anna);
    const { code } = enrollment.createCode({ userId: anna, actorId: adminId });
    await redeem(code).expect(200);
    const to = rowsOf(notices(anna)[0].id).find((d) => d.token_id === phone.tokenId);
    if (new Date().getUTCHours() !== 23 || new Date().getUTCMinutes() !== 59) assert.equal(to.silent, 1);
  });
});

describe('an own device', () => {
  it('an own code or the sign-in in the app: the other devices hear of it without a sound', async () => {
    const { code } = enrollment.createCode({ userId: anna, actorId: anna });
    await redeem(code).expect(200);
    const [x, ...more] = notices(anna);
    assert.equal(more.length, 0);
    assert.equal(x.priority, 'info');
    assert.match(x.body, /^Du hast .* eingerichtet\. Warst du das nicht,/);
    // somebody with a stolen password signs in in the app: the person's phone shows it, the new device does not get it.
    // „info“: the apps show it without sound; `silent` would show nothing at all on Windows
    assert.deepEqual(rowsOf(x.id).map((d) => d.token_id), [0, phone.tokenId]);
    assert.equal(x.silent, 0);
  });

  it('an administrator for themselves: the same', async () => {
    const made = await post('/api/v1/enrollment', { userId: adminId }).expect(201);
    await redeem(made.body.code).expect(200);
    const x = notices(adminId).pop();
    assert.equal(x.priority, 'info');
    assert.deepEqual(rowsOf(x.id).map((d) => d.token_id), [0]);
  });

  it('an administrator with an access of their own that registers later: the same', async () => {
    const made = await post('/api/v1/enrollment', { kind: 'token', name: 'Eigener PC', scopes: ['client'], userId: adminId }).expect(201);
    const r = await redeem(made.body.code).expect(200);
    const before = notices(adminId).length;
    await supertest(app).post('/api/v1/client/register').set('Authorization', `Bearer ${r.body.token}`).send({ hostname: `own-${n}`, platform: 'windows' }).expect(201);
    assert.equal(notices(adminId).length, before + 1);
    assert.equal(notices(adminId).pop().priority, 'info');
  });

  it('every own way names the person as the one who did it', () => {
    const fs = require('node:fs');
    for (const f of ['routes/api/me.js', 'services/appSignin.js', 'services/clientPairing.js']) {
      const src = fs.readFileSync(require('node:path').join(__dirname, '../src', f), 'utf8');
      const call = src.match(/enrollment\.createCode\(\{[^\n]*/)[0];
      assert.match(call, /actorId: (?:user|fresh)\.id/, f);
    }
  });
});

describe('nothing new', () => {
  it('the same device set up again', async () => {
    const { code } = enrollment.createCode({ userId: anna, actorId: adminId });
    const r = await redeem(code).expect(200);
    const again = enrollment.createCode({ peerId: r.body.peerId, actorId: adminId });
    await redeem(again.code).expect(200);
    assert.equal(notices(anna).length, 1);
  });

  it('a device from before the update that takes a new code', async () => {
    const { code } = enrollment.createCode({ peerId: phone.peerId, actorId: adminId });
    await redeem(code).expect(200);
    await handshake(phone.peerId);
    assert.equal(notices(anna).length, 0);
  });

  it('a device from before the update', async () => {
    const p = await peers.create({ name: `old-${n}`, userId: anna });
    db().prepare('UPDATE peers SET announce_by = NULL WHERE id = ?').run(p.id);
    await handshake(p.id);
    assert.equal(notices(anna).length, 0);
  });

  it('a household device', async () => {
    const { code } = enrollment.createCode({ userId: anna, actorId: anna, deviceRole: 'household' });
    const before = db().prepare("SELECT COUNT(*) AS c FROM notifications WHERE event_id = 'device_new_owner'").get().c;
    const r = await redeem(code, { platform: 'android-tv' }).expect(200);
    await handshake(r.body.peerId);
    assert.equal(db().prepare("SELECT COUNT(*) AS c FROM notifications WHERE event_id = 'device_new_owner'").get().c, before);
  });

  it('a device of nobody', async () => {
    const p = await peers.create({ name: `nobody-${n}` });
    await handshake(p.id);
    assert.equal(notices(anna).length, 0);
  });

  it('a code that failed says nothing', async () => {
    const { code } = enrollment.createCode({ userId: anna, actorId: adminId });
    const real = peers.getClientConfig;
    peers.getClientConfig = async () => { throw new Error('no'); };
    try { await redeem(code); } finally { peers.getClientConfig = real; }
    assert.equal(notices(anna).length, 0);
  });

  it('after a restored backup, also for a device that was still waiting', async () => {
    const name = `waiting-${n}`;
    await peers.create({ name, userId: anna });
    const backup = require('../src/services/backup');
    const data = await (backup.createBackup || backup.create)();
    data.data.peers.find((p) => p.name === name).announce_by = 0; // a file may say anything
    await backup.restoreBackup(data);
    const p = db().prepare('SELECT id, announce_by FROM peers WHERE name = ?').get(name);
    assert.equal(p.announce_by, null);
    const before = db().prepare("SELECT COUNT(*) AS c FROM notifications WHERE event_id = 'device_new_owner'").get().c;
    await handshake(p.id);
    assert.equal(db().prepare("SELECT COUNT(*) AS c FROM notifications WHERE event_id = 'device_new_owner'").get().c, before);
  });
});
