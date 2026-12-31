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
    assert.deepEqual([r.body.devices, r.body.user.disabled_peer_ids], [{ off: 3 }, undefined]);
    assert.deepEqual(all.map(on), [false, false, false, true, true, false, true]);
    // for a while: an app must not forget its setup, also an older one that does so with 403
    const mine = access(own, kim);
    for (const p_ of ['ping', 'permissions', 'push/inbox']) { const x = await ask(mine, p_); assert.deepEqual([x.status, x.body.error], [503, 'account_disabled'], p_); }
    db.prepare("UPDATE peers SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(ranOut);
    assert.deepEqual((await as('put', `/users/${kim}/toggle`).expect(200)).body.devices, { on: 2, left: 0 });
    assert.deepEqual(all.map(on), [true, true, false, true, true, false, true]);
    assert.equal(db.prepare('SELECT disabled_peer_ids AS j FROM users WHERE id = ?').get(kim).j, null);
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

  it('the device a request comes from', async () => {
    const id = await phone(null);
    const ip = String(db.prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(id).allowed_ips).split('/')[0];
    assert.deepEqual([device.deviceAt(ip), device.deviceAt(`::ffff:${ip}`), device.deviceAt('203.0.113.9'), device.deviceAt('%'), device.deviceAt(null)], [id, id, null, null, null]);
  });
});
