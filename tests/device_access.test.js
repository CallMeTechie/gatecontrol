'use strict';

// A device in the VPN and the access of its app belong together (docs/feature-device-access.md).

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let app; let admin; let db; let peers; let tokens; let users; let device; let n = 0;
before(async () => {
  ({ app, agent: admin } = await setup());
  db = require('../src/db/connection').getDb();
  [peers, tokens, users, device] = ['peers', 'tokens', 'users', 'deviceAccess'].map((x) => require(`../src/services/${x}`));
  require('../src/services/license')._overrideForTest({ vpn_peers: -1, http_routes: -1, route_auth: true, api_tokens: true });
});
after(teardown);
beforeEach(() => { n += 1; });

const person = async (name) => (await users.create({ username: `${name}${n}`, role: 'user' })).id;
const phone = async (user, x = {}) => (await peers.create({ name: `phone-${n}-${Math.random().toString(36).slice(2, 7)}`, userId: user, ...x })).id;
const access = (peer, user, x = {}) => { const t = tokens.create({ name: `App ${n}`, scopes: ['client'], userId: user, peerId: peer, ...x }); return { id: t.token.id, raw: t.rawToken }; };
const ask = (t, path = 'ping', method = 'get') => supertest(app)[method](`/api/v1/client/${path}`).set('Authorization', `Bearer ${t.raw}`).set('X-Client-Platform', 'android');
const status = async (t, path, method) => (await ask(t, path, method)).status;
const on = (id) => { const p = db.prepare('SELECT enabled FROM peers WHERE id = ?').get(id); return p ? p.enabled === 1 : null; };
const as = (m, p, body = {}) => admin[m](`/api/v1${p}`).set('X-CSRF-Token', getCsrf()).send(body);
const token = (id) => db.prepare('SELECT * FROM api_tokens WHERE id = ?').get(id);

describe('a device is deleted', () => {
  it('its accesses end, one by one or many at once; others stay', async () => {
    const kim = await person('kim');
    const [a, b, c] = [await phone(kim), await phone(kim), await phone(kim)];
    const [ta, ta2, tb, tc] = [access(a, kim), access(a, null), access(b, kim), access(c, kim)];
    await as('delete', `/peers/${a}`).expect(200);
    assert.deepEqual([await status(ta), await status(ta2), await status(tb)], [401, 401, 200]);
    await as('post', '/peers/batch', { action: 'delete', ids: [b] }).expect(200);
    assert.deepEqual([await status(tb), await status(tc), token(tb.id)], [401, 200, undefined]);
  });

  it('nothing ends when the device could not be deleted', async () => {
    const id = await phone(null);
    const t = access(id, null);
    db.exec(`CREATE TRIGGER no_delete BEFORE DELETE ON peers BEGIN SELECT RAISE(ABORT, 'no'); END`);
    try { await assert.rejects(peers.remove(id)); } finally { db.exec('DROP TRIGGER no_delete'); }
    assert.deepEqual([on(id), await status(t)], [true, 200]);
  });

  it('the access of CON10ER is not one of a device', async () => {
    const id = await phone(null);
    const t = access(id, null);
    db.prepare("UPDATE api_tokens SET installation_id = 'x' WHERE id = ?").run(t.id);
    await peers.toggle(id);
    assert.equal(await status(t), 200);
    await peers.remove(id);
    assert.ok(token(t.id));
  });
});

describe('a device is switched off', () => {
  it('its access rests: only how the app learns of it, and never 401 or 403', async () => {
    const id = await phone(null);
    const t = access(id, null);
    await as('put', `/peers/${id}/toggle`).expect(200);
    for (const p of ['ping', `peer-info?peerId=${id}`, 'policy']) assert.equal(await status(t, p), 200, p);
    assert.equal((await ask(t, `peer-info?peerId=${id}`)).body.peer.enabled, false);
    const beat = await ask(t, 'heartbeat', 'post').send({ peerId: id });
    assert.deepEqual([beat.status, beat.body.peerEnabled], [200, false]);
    for (const [m, p] of [['get', `config?peerId=${id}`], ['post', 'register'], ['post', 'portal-link'], ['get', 'services'], ['get', 'permissions'], ['get', 'push/inbox'], ['get', 'plugins/x/api/y'], ['get', 'ping/x'], ['get', 'pingx']]) {
      const r = await ask(t, p, m);
      assert.deepEqual([r.status, r.body.error, r.headers['retry-after']], [503, 'device_disabled', '300'], `${m} ${p}`);
    }
    await as('put', `/peers/${id}/toggle`).expect(200);
    assert.deepEqual([await status(t, `config?peerId=${id}`), await status(t, 'permissions')], [200, 200], 'on again: as before, with the same access');
  });

  it('the same when it ran out, also in the minutes before that is noticed', async () => {
    const id = await phone(null);
    const t = access(id, null);
    db.prepare("UPDATE peers SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(id);
    assert.deepEqual([on(id), await status(t, 'permissions'), await status(t)], [true, 503, 200]);
    await peers.checkExpiredPeers();
    assert.deepEqual([on(id), await status(t, 'permissions')], [false, 503]);
  });

  it('an access with more rights rests as well', async () => {
    const id = await phone(null);
    const t = access(id, null, { scopes: ['full-access'] });
    await peers.toggle(id);
    const r = await supertest(app).get('/api/v1/peers').set('Authorization', `Bearer ${t.raw}`);
    assert.equal(r.status, 503);
    assert.equal((await supertest(app).post('/api/v1/peers/batch').set('Authorization', `Bearer ${t.raw}`)).status, 503);
  });

  it('the push stream tells it that it is off, and nothing else', async () => {
    const stream = require('../src/services/notify/stream');
    const id = await phone(null);
    const wrote = [];
    const conn = { peerId: id, res: { write: (x) => { wrote.push(/event: (\w+)/.exec(x)[1]); return true; } } };
    await peers.toggle(id);
    for (const e of ['hello', 'control', 'notification', 'plugin', 'revoke']) stream.writeEvent(conn, e, {});
    assert.deepEqual(wrote, ['hello', 'control']);
    await peers.toggle(id);
    assert.equal(stream.writeEvent(conn, 'notification', {}), true);
  });

  it('what the app opened without a sign-in page rests and ends with it, and so does the portal', async () => {
    const auth = require('../src/services/routeAuth');
    const kim = await person('kim');
    const id = await phone(kim);
    const t = access(id, kim);
    const web = Number(db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, route_type, https_enabled, external_enabled) VALUES (?, '10.8.0.9', 80, 1, 'http', 1, 1)").run(`w${n}.example.com`).lastInsertRowid);
    const s = auth.createSession(web, `app:user:${kim}`, null, 3600000, false, t.id).id;
    const other = auth.createSession(web, 'kim@example.com', null, 3600000).id;
    const inside = () => [!!auth.verifySession(s, web), !!auth.verifySession(other, web), require('../src/services/portalDevices').userMayUseDevice(kim, id)];
    assert.deepEqual(inside(), [true, true, true]);
    await peers.toggle(id);
    assert.deepEqual(inside(), [false, true, false]);
    await peers.toggle(id);
    assert.deepEqual(inside(), [true, true, true]);
    tokens.revoke(t.id);
    assert.equal(!!auth.verifySession(s, web), false);
  });
});

describe('an access ends', () => {
  it('revoked: the device leaves the VPN, and says so', async () => {
    const id = await phone(null);
    const t = access(id, null);
    assert.equal((await as('delete', `/tokens/${t.id}`).expect(200)).body.device_off, true);
    assert.deepEqual([on(id), await status(t)], [false, 401]);
  });

  it('another access is still on it: it stays until the last one ends', async () => {
    const id = await phone(null);
    const [a, b] = [access(id, null), access(id, null)];
    assert.equal((await as('delete', `/tokens/${a.id}`)).body.device_off, false);
    assert.deepEqual([on(id), await status(b)], [true, 200]);
    await as('delete', `/tokens/${b.id}`);
    assert.equal(on(id), false);
  });

  it('an access without a device, and one of a gateway: no device goes off', async () => {
    const t = access(null, null);
    assert.equal((await as('delete', `/tokens/${t.id}`).expect(200)).body.device_off, false);
    const gw = await phone(null);
    db.prepare("UPDATE peers SET peer_type = 'gateway' WHERE id = ?").run(gw);
    const g = access(gw, null);
    await as('delete', `/tokens/${g.id}`).expect(200);
    assert.equal(on(gw), true);
  });

  it('a person locks an own device: every access of theirs on it; set up again it is back in the VPN', async () => {
    const kim = await person('kim');
    const id = await phone(kim);
    const [a, b] = [access(id, kim), access(id, kim)];
    const enroll = require('../src/services/clientEnrollment');
    const before_ = enroll.createCode({ peerId: id, userId: kim }).code;
    assert.deepEqual(await device.lock(a.id, kim, null), { device_off: true });
    assert.deepEqual([on(id), await status(a), await status(b)], [false, 401, 401]);
    await assert.rejects(enroll.redeemCode(before_, { hostname: 'x', platform: 'android' }), { code: 'invalid_or_expired' });
    assert.equal(await device.lock(b.id, kim, null), null);
    const again = await enroll.redeemCode(enroll.createCode({ peerId: id, userId: kim }).code, { hostname: 'x', platform: 'android' });
    assert.deepEqual([again.peerId, on(id)], [id, true]);
    // set up once more: the old access is replaced, the device stays
    await enroll.redeemCode(enroll.createCode({ peerId: id, userId: kim }).code, { hostname: 'x', platform: 'android' });
    assert.equal(on(id), true);
  });

  it('switched off by hand, a new code does not switch it on', async () => {
    const id = await phone(null);
    const enroll = require('../src/services/clientEnrollment');
    await peers.toggle(id);
    await enroll.redeemCode(enroll.createCode({ peerId: id }).code, { hostname: 'x', platform: 'android' });
    assert.equal(on(id), false);
  });
});

describe('an account is disabled', () => {
  it('its devices leave the VPN; enabled, only those come back', async () => {
    const [kim, sam] = [await person('kim'), await person('sam')];
    const [own, byAccess, offBefore, shared, others, ranOut, gateway] = [await phone(kim), await phone(null), await phone(kim), await phone(kim), await phone(sam), await phone(kim), await phone(kim)];
    access(byAccess, kim);
    access(shared, sam);
    await peers.toggle(offBefore);
    db.prepare("UPDATE peers SET peer_type = 'gateway' WHERE id = ?").run(gateway);
    const all = [own, byAccess, offBefore, shared, others, ranOut, gateway];
    const r = await as('put', `/users/${kim}/toggle`).expect(200);
    assert.deepEqual(r.body.devices, { off: 3 });
    assert.deepEqual(all.map(on), [false, false, false, true, true, false, true]);
    // for a while: an app must not forget its setup, also an older one that does so with 403
    const mine = access(own, kim);
    for (const p_ of ['ping', 'permissions', 'push/inbox']) { const x = await ask(mine, p_); assert.deepEqual([x.status, x.body.error], [503, 'account_disabled'], p_); }
    db.prepare("UPDATE peers SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(ranOut);
    assert.deepEqual((await as('put', `/users/${kim}/toggle`).expect(200)).body.devices, { on: 2, left: 0 });
    assert.deepEqual(all.map(on), [true, true, false, true, true, false, true]);
  });

  it('no more than the licence allows, and it says how many are left', async () => {
    const kim = await person('kim');
    const mine = [await phone(kim), await phone(kim)];
    await as('put', `/users/${kim}/toggle`).expect(200);
    const count = db.prepare('SELECT COUNT(*) AS n FROM peers WHERE enabled = 1').get().n;
    const license = require('../src/services/license');
    license._overrideForTest({ vpn_peers: count + 1 });
    try { assert.deepEqual((await as('put', `/users/${kim}/toggle`)).body.devices, { on: 1, left: 1 }); } finally { license._overrideForTest({ vpn_peers: -1 }); }
    assert.equal(mine.map(on).filter(Boolean).length, 1);
  });
});

describe('a person is deleted', () => {
  it('their devices are off, in the VPN and the app; gateways and what others use stay on', async () => {
    const [kim, sam] = [await person('kim'), await person('sam')];
    const [own, byAccess, wasOff, shared, gateway, web] = [await phone(kim), await phone(null), await phone(kim), await phone(kim), await phone(kim), await phone(kim)];
    const [t, t2, nobodys, other, script] = [access(own, kim), access(byAccess, kim), access(own, null), access(shared, sam), access(null, kim)];
    await peers.toggle(wasOff);
    db.prepare("UPDATE peers SET peer_type = 'gateway' WHERE id = ?").run(gateway);
    db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, route_type, peer_id) VALUES (?, '10.8.0.99', 80, 1, 'http', ?)").run(`d${n}.example.com`, web);
    const im = (await admin.get(`/api/v1/users/${kim}/delete-impact`).expect(200)).body.impact.devices;
    assert.deepEqual([im.off.map((p) => p.id).sort(), im.stay.map((p) => p.id), im.gateways.map((p) => p.id)], [[own, byAccess, wasOff, web].sort(), [shared], [gateway]]);
    assert.deepEqual([im.off.find((p) => p.id === web).addresses, im.off.find((p) => p.id === own).addresses, im.off.find((p) => p.id === wasOff).on], [1, 0, false]);
    await as('delete', `/users/${kim}`).expect(200);
    assert.deepEqual([own, byAccess, wasOff, shared, gateway, web].map(on), [false, false, false, true, true, false]);
    assert.deepEqual([t, t2, nobodys, other, script].map((x) => !!token(x.id)), [false, false, false, true, false]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM peers WHERE user_id = ?').get(kim).n, 0);
    // given to somebody else and set up again it is back
    const enroll = require('../src/services/clientEnrollment');
    await peers.update(own, { userId: sam });
    await enroll.redeemCode(enroll.createCode({ peerId: own, userId: sam }).code, { hostname: 'x', platform: 'android' });
    assert.equal(on(own), true);
  });

  it('nothing changes when the person could not be deleted; the last administrator and the own account stay', async () => {
    const kim = await person('kim');
    const id = await phone(kim);
    const t = access(id, kim);
    db.exec("CREATE TRIGGER no_delete BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, 'no'); END");
    try { await as('delete', `/users/${kim}`).expect(500); } finally { db.exec('DROP TRIGGER no_delete'); }
    assert.deepEqual([on(id), await status(t)], [true, 200]);
    const me = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
    await as('delete', `/users/${me}`).expect(400);
    assert.ok(users.getById(me));
  });

  it('it goes out of the running interface', async (t) => {
    const wg = require('../src/services/wireguard');
    const gone = [];
    t.mock.method(wg, 'removePeer', async (k) => { gone.push(k); });
    const kim = await person('kim');
    const id = await phone(kim);
    await as('delete', `/users/${kim}`).expect(200);
    assert.deepEqual(gone, [db.prepare('SELECT public_key FROM peers WHERE id = ?').get(id).public_key]);
  });
});

describe('what comes back, and how', () => {
  const row = (id) => db.prepare('SELECT enabled, off_reason, new_keys, public_key FROM peers WHERE id = ?').get(id);
  const enroll = () => require('../src/services/clientEnrollment');
  const code = (peerId, user) => enroll().createCode({ peerId, userId: user });
  const redeem = (c) => enroll().redeemCode(c.code, { hostname: 'x', platform: 'android' });
  const account = (id) => as('put', `/users/${id}/toggle`).expect(200);

  it('its access ended while the account was disabled: it does not come back with the account', async () => {
    const kim = await person('kim');
    const [a, b, c] = [await phone(kim), await phone(kim), await phone(kim)];
    const [ta, tc] = [access(a, kim), access(c, kim)];
    await account(kim);
    await as('delete', `/tokens/${ta.id}`).expect(200);
    assert.deepEqual([row(a).off_reason, row(a).new_keys, row(b).off_reason], ['access', 1, 'account']);
    await device.lock(tc.id, kim, null);
    assert.deepEqual((await account(kim)).body.devices, { on: 1, left: 0 });
    assert.deepEqual([a, b, c].map(on), [false, true, false]);
  });

  it('switched by hand meanwhile: it stays as the hand left it', async () => {
    const kim = await person('kim');
    const [a, b] = [await phone(kim), await phone(kim)];
    await account(kim);
    await as('put', `/peers/${a}/toggle`).expect(200);
    await as('put', `/peers/${a}`, { enabled: false }).expect(200);
    await account(kim);
    assert.deepEqual([on(a), on(b)], [false, true]);
  });

  it('two people use one device: it is on as long as one of them is', async () => {
    const [kim, eva] = [await person('kim'), await person('eva')];
    const x = await phone(null);
    const [k, e] = [access(x, kim), access(x, eva)];
    await account(kim);
    assert.equal(on(x), true);
    await account(eva);
    assert.equal(on(x), false);
    await account(kim);
    assert.deepEqual([on(x), await status(k, 'permissions'), await status(e, 'permissions')], [true, 200, 503]);
    await account(eva);
    assert.equal(on(x), true);
  });

  it('new keys before it is on again, whatever way: set up anew, by hand, edited, many at once', async () => {
    const kim = await person('kim');
    const ways = {
      code: async (id) => { const r = await redeem(code(id, kim)); assert.ok(r.config.includes('[Interface]')); assert.equal(r.config, await peers.getClientConfig(id)); },
      hand: (id) => as('put', `/peers/${id}/toggle`).expect(200),
      edit: (id) => as('put', `/peers/${id}`, { enabled: true }).expect(200),
      many: (id) => as('post', '/peers/batch', { action: 'enable', ids: [id] }).expect(200),
    };
    for (const [name, way] of Object.entries(ways)) {
      const id = await phone(kim);
      const was = [row(id).public_key, await peers.getClientConfig(id)];
      await device.lock(access(id, kim).id, kim, null);
      assert.deepEqual([on(id), row(id).new_keys, row(id).public_key], [false, 1, was[0]], name);
      await way(id);
      assert.deepEqual([on(id), row(id).new_keys, row(id).off_reason], [true, 0, null], name);
      assert.notEqual(row(id).public_key, was[0], name);
      assert.notEqual(await peers.getClientConfig(id), was[1], name);
    }
    // off and on without its access having ended: the same keys
    const id = await phone(kim);
    const key = row(id).public_key;
    await peers.toggle(id);
    await peers.toggle(id);
    assert.equal(row(id).public_key, key);
  });

  it('new keys cannot be made: it stays off', async (t) => {
    const id = await phone(null);
    await device.shut(id);
    t.mock.method(require('../src/utils/crypto'), 'generateKeyPair', async () => { throw new Error('no'); });
    await as('put', `/peers/${id}/toggle`).expect(500);
    assert.deepEqual([on(id), row(id).new_keys], [false, 1]);
  });

  it('switched off by hand: setting the app up does not switch it on, and that is said', async () => {
    const id = await phone(null);
    assert.equal(code(id, null).deviceOff, false);
    await peers.toggle(id);
    assert.equal((await as('post', '/enrollment', { peerId: id }).expect(201)).body.device_off, true);
    await device.shut(id);
    assert.equal((await as('post', '/enrollment', { peerId: id }).expect(201)).body.device_off, undefined);
  });

  it('a person deleted: only what goes off by it comes back with a new setup; all get new keys', async () => {
    const kim = await person('kim');
    const [a, byHand] = [await phone(kim), await phone(kim)];
    await peers.toggle(byHand);
    await as('delete', `/users/${kim}`).expect(200);
    assert.deepEqual([row(a).off_reason, row(byHand).off_reason, row(a).new_keys, row(byHand).new_keys], ['access', null, 1, 1]);
  });

  it('while a device is being set up, its access ends or the account is disabled or deleted: nothing is left on', async (t) => {
    const real = peers.create;
    const between = async (during, how) => {
      n += 1;
      const kim = await person('kim');
      let made;
      const m = t.mock.method(peers, 'create', async (...a) => { made = await real(...a); await during(kim); return made; });
      const r = await how(kim);
      m.mock.restore();
      const p = row(made.id);
      assert.ok(!p || p.enabled === 0 || db.prepare('SELECT COUNT(*) AS n FROM api_tokens WHERE peer_id = ?').get(made.id).n > 0, 'on without an access');
      assert.ok(!r.config, 'a config given');
      return r;
    };
    let tok;
    const register = async (kim) => { tok = access(null, kim); const r = await ask(tok, 'register', 'post').send({ hostname: `mitten-${n}`, platform: 'android' }); return { status: r.status, config: r.body.config }; };
    const redeemed = async (kim) => redeem(code(null, kim)).catch((e) => ({ code: e.code }));
    assert.equal((await between(() => device.revoke(tok.id, null), register)).status, 401);
    assert.equal((await between((kim) => account(kim), register)).status, 503);
    assert.equal((await between((kim) => as('delete', `/users/${kim}`), register)).status, 401);
    assert.equal((await between((kim) => account(kim), redeemed)).code, 'user_disabled');
    assert.equal((await between((kim) => as('delete', `/users/${kim}`), redeemed)).code, 'user_not_found');
  });

  it('locked in the middle of a new setup: the code gives nothing', async (t) => {
    const kim = await person('kim');
    const id = await phone(kim);
    const first = access(id, kim);
    await device.lock(first.id, kim, null);
    const c = code(id, kim);
    const crypto = require('../src/utils/crypto');
    const real = crypto.generateKeyPair;
    t.mock.method(crypto, 'generateKeyPair', async () => { const k = await real(); const now = db.prepare('SELECT id FROM api_tokens WHERE peer_id = ?').get(id); await device.lock(now.id, kim, null); return k; });
    await assert.rejects(redeem(c), { code: 'invalid_or_expired' });
    assert.deepEqual([on(id), row(id).off_reason, db.prepare('SELECT COUNT(*) AS n FROM api_tokens WHERE peer_id = ?').get(id).n], [false, 'access', 0]);
  });

  it('the running VPN does not take it over: said, pointed out, and tried again', async (t) => {
    const wg = require('../src/services/wireguard');
    let works = false;
    const out = [];
    t.mock.method(wg, 'isInterfaceUp', async () => true);
    t.mock.method(wg, 'getStatus', async () => ({ peers: [] }));
    t.mock.method(wg, 'removePeer', async (k) => { if (!works) return null; out.push(k); return ''; });
    peers._retryWgMs = 20;
    const problem = async () => (await require('../src/services/dashboardProblems').list({ access: null })).problems.some((p) => p.kind === 'vpn_pending');
    const id = await phone(null);
    const tok = access(id, null);
    const r = await as('delete', `/tokens/${tok.id}`).expect(200);
    assert.deepEqual([r.body.vpn_pending, await problem(), on(id)], [true, true, false]);
    works = true;
    for (let i = 0; i < 100 && peers.vpnPending(); i++) await new Promise((x) => setTimeout(x, 10));
    assert.deepEqual([peers.vpnPending(), out.includes(row(id).public_key), await problem()], [false, true, false]);
    delete peers._retryWgMs;
    // without an interface nobody is in it
    wg.isInterfaceUp.mock.mockImplementation(async () => false);
    works = false;
    assert.equal((await as('put', `/peers/${await phone(null)}/toggle`)).body.vpn_pending, false);
    // at the start: who is off and still inside
    wg.isInterfaceUp.mock.mockImplementation(async () => true);
    works = true;
    const [off, still] = [await phone(null), await phone(null)];
    db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(off);
    wg.getStatus.mock.mockImplementation(async () => ({ peers: [off, still].map((x) => ({ publicKey: row(x).public_key })) }));
    out.length = 0;
    await peers.settleWg();
    assert.deepEqual(out, [row(off).public_key]);
  });

  it('a backup keeps why each one is off', async () => {
    const kim = await person('kim');
    const [a, b, c] = [await phone(kim), await phone(kim), await phone(kim)];
    const names = [a, b, c].map((id) => peers.getById(id).name);
    await device.lock(access(a, kim).id, kim, null);
    await peers.toggle(c);
    await account(kim);
    const backup = require('../src/services/backup');
    const file = JSON.parse(JSON.stringify(await backup.createBackup()));
    for (let i = 0; i < 3; i++) await phone(null);
    await backup.restoreBackup(file);
    const user = db.prepare('SELECT id FROM users WHERE username = ?').get(`kim${n}`).id;
    users.toggle(user);
    assert.deepEqual(await device.personOn(user), { on: 1, left: 0 });
    assert.deepEqual(names.map((x) => db.prepare('SELECT enabled, off_reason, new_keys FROM peers WHERE name = ?').get(x)), [{ enabled: 0, off_reason: 'access', new_keys: 1 }, { enabled: 1, off_reason: null, new_keys: 0 }, { enabled: 0, off_reason: null, new_keys: 0 }]);
  });

  it('the update: web addresses opened by an app are opened anew; what a directory switched off is known as that', () => {
    const { migrations } = require('../src/db/migrationList');
    const m = migrations.find((x) => x.name === 'device_access');
    const old = new (require('better-sqlite3'))(':memory:');
    old.exec(`CREATE TABLE peers (id INTEGER PRIMARY KEY, enabled INTEGER); CREATE TABLE route_auth_sessions (id TEXT, email TEXT); CREATE TABLE directory_links (user_id INTEGER, disabled_peer_ids TEXT);
      INSERT INTO peers VALUES (1, 0), (2, 1), (3, 0); INSERT INTO directory_links VALUES (1, '[1,2]'), (2, NULL), (3, 'x');
      INSERT INTO route_auth_sessions VALUES ('a', 'app:user:1'), ('b', 'app:token:2'), ('c', 'kim@example.com'), ('d', 'share');`);
    old.exec(m.sql);
    assert.deepEqual(old.prepare('SELECT id FROM route_auth_sessions ORDER BY id').all().map((x) => x.id), ['c', 'd']);
    assert.deepEqual(old.prepare('SELECT off_reason, new_keys FROM peers ORDER BY id').all(), [{ off_reason: 'directory', new_keys: 0 }, { off_reason: null, new_keys: 0 }, { off_reason: null, new_keys: 0 }]);
    old.close();
  });
});

describe('from before', () => {
  it('accesses of apps without a device are listed, not ended; one can be all right', async () => {
    const settings = require('../src/services/settings');
    db.prepare('DELETE FROM api_tokens').run();
    const kim = await person('kim');
    const [app_, old, waiting, script, con10er] = [access(null, kim), access(null, null), access(null, null), access(null, null, { scopes: ['peers'] }), access(null, null)];
    db.prepare('UPDATE api_tokens SET enrolled = 1 WHERE id = ?').run(app_.id);
    db.prepare("UPDATE api_tokens SET last_used_at = '2026-01-01 00:00:00' WHERE id IN (?, ?, ?)").run(old.id, script.id, con10er.id);
    db.prepare("UPDATE api_tokens SET installation_id = 'x' WHERE id = ?").run(con10er.id);
    db.prepare('DELETE FROM settings WHERE key = ?').run(device.KNOWN);
    const said = () => db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE event_type = 'tokens_without_device'").get().n;
    const start = said();
    device.report();
    device.report();
    assert.equal(said() - start, 1);
    const get = async () => (await admin.get('/api/v1/users/tokens-without-device').expect(200)).body.tokens;
    assert.deepEqual((await get()).map((t) => t.id), [old.id, app_.id]);
    assert.ok(!JSON.stringify(await get()).includes('token_hash'));
    assert.equal(await status(old), 200);
    await as('put', `/users/tokens-without-device/${old.id}/keep`).expect(200);
    await as('put', `/users/tokens-without-device/${script.id}/keep`).expect(404);
    assert.deepEqual((await get()).map((t) => t.id), [app_.id]);
    assert.ok(waiting.id && settings.get(device.KNOWN));
  });

  it('devices of a disabled account that are still on are listed and pointed out, and go off only when somebody says so', async () => {
    const kim = await person('kim');
    const [a, off, gw] = [await phone(kim), await phone(kim), await phone(kim)];
    db.prepare("UPDATE peers SET peer_type = 'gateway' WHERE id = ?").run(gw);
    await peers.toggle(off);
    db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(kim);
    const mine = async () => (await admin.get('/api/v1/users/tokens-without-device').expect(200)).body.devices.filter((d) => d.user_id === kim).map((d) => d.id);
    const problem = async () => (await require('../src/services/dashboardProblems').list({ access: null })).problems.find((p) => p.kind === 'account_off');
    assert.deepEqual(await mine(), [a]);
    assert.ok((await problem()).devices.count >= 1);
    device.report();
    assert.equal(on(a), true);
    await as('put', `/users/devices-of-disabled/${off}/off`).expect(404);
    await as('put', `/users/devices-of-disabled/${gw}/off`).expect(404);
    await as('put', `/users/devices-of-disabled/${a}/off`).expect(200);
    assert.deepEqual([on(a), await mine(), await problem()], [false, [], undefined]);
    await as('put', `/users/${kim}/toggle`).expect(200);
    assert.deepEqual([on(a), on(off)], [true, false], 'back with the account');
  });

  it('the device a request comes from', async () => {
    const id = await phone(null);
    const ip = String(db.prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(id).allowed_ips).split('/')[0];
    assert.deepEqual([device.deviceAt(ip), device.deviceAt(`::ffff:${ip}`), device.deviceAt('203.0.113.9'), device.deviceAt('%'), device.deviceAt(null)], [id, id, null, null, null]);
  });
});

describe('locked again while it is switched on', () => {
  // the access ends in the very moment between the new keys and „on“
  const during = async (id, fn) => {
    const wg = require('../src/services/wireguard');
    const real = wg.removePeer;
    let once = false;
    wg.removePeer = async (...a) => { if (!once) { once = true; await device.shut(id); } return real(...a); };
    try { await fn(); } finally { wg.removePeer = real; }
    assert.ok(once);
  };
  const row = (id) => db.prepare('SELECT enabled, new_keys, public_key FROM peers WHERE id = ?').get(id);

  for (const [name, go] of [['toggle', (id) => peers.toggle(id)], ['several at once', (id) => peers.batch('enable', [id])], ['the form', (id) => peers.update(id, { enabled: true, name: `neu-${n}` })]]) {
    it(`${name}: on only with keys made after that`, async () => {
      const id = await phone(await person('kim'));
      await device.shut(id);
      const first = row(id).public_key;
      const rotated = () => db.prepare("SELECT COUNT(*) AS c FROM activity_log WHERE event_type = 'peer_keys_rotated' AND details LIKE ?").get(`%"peerId":${id},%`).c;
      await during(id, () => go(id));
      const now = row(id);
      assert.deepEqual([now.enabled, now.new_keys, now.public_key !== first, rotated()], [1, 0, true, 2]);
    });
  }

  it('switching off needs no new keys', async () => {
    const id = await phone(null);
    db.prepare('UPDATE peers SET new_keys = 1 WHERE id = ?').run(id);
    await peers.toggle(id);
    assert.deepEqual([row(id).enabled, row(id).new_keys], [0, 1]);
  });
});

describe('a new licence', () => {
  it('gives back no device of a disabled account; that one comes with the account', async () => {
    const license = require('../src/services/license');
    const [kim, alex] = [await person('kim'), await person('alex')];
    const [a, b, c] = [await phone(kim), await phone(alex), await phone(null)];
    access(c, kim);
    db.prepare(`UPDATE peers SET enabled = 0, license_disabled = 1 WHERE id IN (${a}, ${b}, ${c})`).run();
    await as('put', `/users/${kim}/toggle`).expect(200);
    await license.enforceLimits({ restoreOnly: true });
    assert.deepEqual([on(a), on(b), on(c)], [false, true, false]);
    await as('put', `/users/${kim}/toggle`).expect(200);
    assert.deepEqual([on(a), on(c)], [true, true]);
  });
});

describe('devices whose app access ended before that ended the VPN', () => {
  const all = async () => (await as('get', '/users/tokens-without-device').expect(200)).body;
  const settings = () => require('../src/services/settings');
  /** as it was before: the access goes, the device stays */
  const revokeOnly = (t) => tokens.revoke(t.id, null, {});
  beforeEach(() => { db.prepare('DELETE FROM api_tokens').run(); db.prepare("DELETE FROM peers WHERE peer_type <> 'gateway'").run(); db.prepare("DELETE FROM activity_log WHERE event_type = 'devices_access_ended'").run(); for (const k of ['peers.access_ended_known', 'peers.access_ended_told']) settings().set(k, '[]'); });

  it('by the log, by a redeemed code, by the version of the app; not one with an access, with a file only, renewed since, or that waits for its account', async () => {
    const kim = await person('kim');
    const [a, b, c, d, e, f, g, h] = [await phone(kim), await phone(kim), await phone(null), await phone(kim), await phone(kim), await phone(kim), await phone(kim), await phone(kim)];
    revokeOnly(access(a, kim));
    require('../src/services/activity').log('client_enrollment_redeemed', 'x', { source: 'api', details: { peerId: b } });
    db.prepare("UPDATE peers SET client_version = '1.2.3', enabled = 0 WHERE id = ?").run(c);
    revokeOnly(access(d, kim));
    access(d, kim);
    revokeOnly(access(f, kim));
    db.prepare("UPDATE peers SET keys_rotated_at = datetime('now', '+1 minute') WHERE id = ?").run(f);
    revokeOnly(access(g, kim));
    db.prepare("UPDATE peers SET enabled = 0, off_reason = 'directory' WHERE id = ?").run(g);
    await device.shut(h);
    const r = await all();
    assert.deepEqual(r.ended.map((x) => [x.id, x.on]).sort((x, y) => x[0] - y[0]), [[a, true], [b, true], [c, false]]);
    assert.ok(r.ended.find((x) => x.id === a).ended_at);
    assert.equal(r.plain, 1, `only ${e} has no app at all`);
    assert.deepEqual([a, b, d, e, f].map(on), [true, true, true, true, true], 'nothing is switched off by looking');
  });

  it('switched off for good: never on again with its old keys, also one that is off already', async () => {
    const [a, b] = [await phone(null), await phone(null)];
    for (const id of [a, b]) revokeOnly(access(id, null));
    await peers.toggle(b);
    const key = (id) => db.prepare('SELECT public_key FROM peers WHERE id = ?').get(id).public_key;
    const was = [key(a), key(b)];
    for (const id of [a, b]) await as('put', `/users/devices-ended/${id}/off`).expect(200);
    assert.deepEqual([on(a), on(b), (await all()).ended], [false, false, []]);
    for (const id of [a, b]) await as('put', `/peers/${id}/toggle`).expect(200);
    assert.ok(on(a) && on(b) && key(a) !== was[0] && key(b) !== was[1]);
    await as('put', `/users/devices-ended/${await phone(null)}/off`).expect(404);
  });

  it('done for good: not back when the log was cleaned up, nor out of a backup, and no notice about it', async () => {
    const [off, fine, open] = [await phone(null), await phone(null), await phone(null)];
    db.prepare("UPDATE peers SET client_version = '1.2.3' WHERE id IN (?, ?, ?)").run(off, fine, open);
    for (const id of [off, fine, open]) revokeOnly(access(id, null));
    await as('put', `/users/devices-ended/${off}/off`).expect(200);
    await as('put', `/users/devices-ended/${fine}/keep`).expect(200);
    await as('put', `/peers/${off}/toggle`).expect(200); // on again, with new keys
    db.prepare("DELETE FROM activity_log WHERE event_type IN ('token_deleted', 'devices_access_ended')").run();
    settings().set('peers.access_ended_told', '[]');
    const names = async () => (await all()).ended.map((x) => x.name);
    const name = peers.getById(open).name;
    assert.deepEqual(await names(), [name]);
    device.reportEnded();
    assert.deepEqual(db.prepare("SELECT details FROM activity_log WHERE event_type = 'devices_access_ended'").all().map((x) => JSON.parse(x.details).count), [1]);
    const backup = require('../src/services/backup');
    const file = JSON.parse(JSON.stringify(await backup.createBackup()));
    const was = peers.rewriteWgConfig;
    peers.rewriteWgConfig = async () => {};
    try { file.data.users = []; await backup.restoreBackup(file); } finally { peers.rewriteWgConfig = was; }
    assert.deepEqual(device.accessEnded().devices.map((x) => x.name), [name]);
  });

  it('„Ist in Ordnung“: not asked about again; told once, and only those that are new', async () => {
    const said = () => db.prepare("SELECT details FROM activity_log WHERE event_type = 'devices_access_ended' ORDER BY id").all().map((x) => JSON.parse(x.details).count);
    device.reportEnded();
    assert.deepEqual(said(), []);
    const a = await phone(null);
    revokeOnly(access(a, null));
    device.reportEnded();
    device.reportEnded();
    assert.deepEqual(said(), [1]);
    await as('put', `/users/devices-ended/${a}/keep`).expect(200);
    assert.deepEqual([(await all()).ended, on(a)], [[], true]);
    const [rules, text] = ['rules', 'text'].map((m) => require(`../src/services/notify/${m}`));
    assert.ok(rules.get(rules.eventForType('devices_access_ended').eventId).enabled);
    for (const l of ['de', 'en']) assert.ok(text.has(l, 'push.body.devices_access_ended'));
  });
});
