'use strict';

// The narrow key of the VPN service on a Windows PC (docs/feature-service-key.md): what it opens, what it does not, and that
// everything that ends or stops the access of the app holds for it as well.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getAgent, getCsrf } = require('./helpers/setup');
const { endpointsOf } = require('./helpers/routerMounts');

let app, db, tokens, serviceKeys, settings, license;
const P = '/api/v1/client';
const FP = 'a'.repeat(64);
const DAY = 24 * 3600000;
let n = 0;

function device({ scopes = ['client'], ...extra } = {}) {
  n += 1;
  const peerId = Number(db.prepare("INSERT INTO peers (name, public_key, private_key_encrypted, allowed_ips, enabled, description) VALUES (?, ?, ?, ?, 1, 'as the app said')")
    .run(`pc-${n}`, `PUB${n}=`, require('../src/utils/crypto').encrypt(`PRIV${n}=`), `10.8.0.${20 + n}/32`).lastInsertRowid);
  const t = tokens.create({ name: `pc-${n}`, scopes, peerId, ...extra }, '127.0.0.1');
  return { peerId, tokenId: t.token.id, raw: t.rawToken };
}
const get = (path, key, headers = {}) => supertest(app).get(path).set('X-API-Token', key).set(headers);
const fetchKey = (raw, headers = {}) => supertest(app).post(`${P}/service-key`).set('X-API-Token', raw).set(headers);
const withKey = async (o) => { const d = device(o); return { ...d, key: (await fetchKey(d.raw).expect(200)).body.key }; };
const keys = (d) => db.prepare('SELECT * FROM client_service_keys WHERE token_id = ? ORDER BY id').all(d.tokenId);
const events = (d) => db.prepare("SELECT event_type, message, details FROM activity_log WHERE event_type LIKE 'token_service_key%' ORDER BY id").all()
  .filter((e) => JSON.parse(e.details).tokenId === d.tokenId).map((e) => e.event_type.replace('token_service_key_', ''));
const bind = (mode) => settings.set('machine_binding.mode', mode);

before(async () => {
  app = (await setup()).app;
  db = require('../src/db/connection').getDb();
  tokens = require('../src/services/tokens');
  serviceKeys = require('../src/services/serviceKeys');
  settings = require('../src/services/settings');
  license = require('../src/services/license');
  license._overrideForTest({ machine_binding: true, vpn_peers: -1, api_tokens: true });
});
after(() => teardown());
beforeEach(() => bind('off'));

describe('what it opens', () => {
  it('configuration, policy, is the device on — without saying which device', async () => {
    const d = await withKey();
    assert.match(d.key, /^gcs_[0-9a-f]{64}$/);
    const own = (await get(`${P}/config?peerId=${d.peerId}`, d.raw).expect(200)).body;
    assert.deepEqual((await get(`${P}/config`, d.key).expect(200)).body, own);
    assert.equal((await get(`${P}/config/check?hash=${own.hash}`, d.key).expect(200)).body.updated, false);
    const policy = await get(`${P}/policy`, d.key).expect(200);
    assert.equal(policy.headers.etag, (await get(`${P}/policy`, d.raw).expect(200)).headers.etag);
    assert.deepEqual((await get(`${P}/peer-info`, d.key).expect(200)).body, { ok: true, enabled: true });
    const other = device();
    await get(`${P}/config?peerId=${other.peerId}`, d.key).expect(403);
    await get(`${P}/config`, d.key, { 'X-Peer-Id': String(other.peerId) }).expect(403);
  });

  it('nothing else: every endpoint there is, every method', async () => {
    const d = await withKey({ scopes: ['full-access'] });
    await get(`${P}/policy`, d.key).expect(200);
    const open = [];
    for (const e of endpointsOf(require('../src/routes/api'))) {
      const [method, path] = e.split(' ');
      const url = '/api/v1' + path.replace(/[{}]/g, '').replace(/\*\w+/g, 'x').replace(/:\w+/g, '1');
      const r = await supertest(app)[method === 'ALL' ? 'post' : method.toLowerCase()](url).set('X-API-Token', d.key);
      if (r.status !== 403 && !/^\/client\/(?:update|enroll|pair|linux-pair|signin)(?:\/|$)/.test(path)) open.push(`${e} ${r.status}`);
    }
    assert.deepEqual(open.sort(), ['GET /client/config 200', 'GET /client/config/check 200', 'GET /client/peer-info 200', 'GET /client/policy 200']);
    for (const url of [`${P}/Config`, `${P}/config/`, `/api/v1//client/config`, `${P}/%63onfig`, `${P}/push`, `${P}/plugins/x/api/y`, '/api/v1/events']) {
      const r = await get(url, d.key);
      assert.equal(r.status, 403, url);
    }
    await supertest(app).head(`${P}/config`).set('X-API-Token', d.key).expect(403);
    assert.notEqual((await supertest(app).get('/metrics').set('X-API-Token', d.key)).status, 200);
    assert.equal((await supertest(app).get('/api/v1/integrations/con10er/status').set('X-API-Token', d.key)).status === 200, false);
  });

  it('only from its own header', async () => {
    const d = await withKey();
    await supertest(app).get(`${P}/policy`).set('Authorization', `Bearer ${d.key}`).expect(401);
    await supertest(app).get(`${P}/policy`).set('X-API-Key', d.key).expect(401);
    for (const bad of ['gcs_', `gcs_${'0'.repeat(64)}`, d.key.toUpperCase(), `${d.key}0`]) await get(`${P}/policy`, bad).expect(401);
  });
});

describe('what holds for the access holds for it', () => {
  it('device off, ran out; on again', async () => {
    const d = await withKey();
    for (const off of ["UPDATE peers SET enabled = 0 WHERE id = ?", "UPDATE peers SET enabled = 1, expires_at = '2020-01-01T00:00:00Z' WHERE id = ?"]) {
      db.prepare(off).run(d.peerId);
      const r = await get(`${P}/config`, d.key).expect(503);
      assert.equal(r.body.code, 'device_disabled');
      assert.deepEqual((await get(`${P}/peer-info`, d.key).expect(200)).body, { ok: true, enabled: false });
    }
    db.prepare('UPDATE peers SET enabled = 1, expires_at = NULL WHERE id = ?').run(d.peerId);
    await get(`${P}/config`, d.key).expect(200);
  });

  it('account disabled, access ran out, scope taken away, revoked', async () => {
    const userId = Number(db.prepare("INSERT INTO users (username, password_hash, role, enabled) VALUES ('service-person', '!', 'user', 1)").run().lastInsertRowid);
    const d = await withKey({ userId });
    await get(`${P}/config`, d.key).expect(200);
    db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(userId);
    assert.equal((await get(`${P}/config`, d.key).expect(503)).body.code, 'account_disabled');
    db.prepare('UPDATE users SET enabled = 1 WHERE id = ?').run(userId);
    const set = (column, value) => db.prepare(`UPDATE api_tokens SET ${column} = ? WHERE id = ?`).run(value, d.tokenId);
    set('expires_at', '2020-01-01T00:00:00Z');
    await get(`${P}/config`, d.key).expect(401);
    set('expires_at', null);
    set('scopes', '["client:dns"]');
    await get(`${P}/config`, d.key).expect(403);
    set('scopes', '["client"]');
    await get(`${P}/config`, d.key).expect(200);
    tokens.revoke(d.tokenId, '127.0.0.1');
    await get(`${P}/config`, d.key).expect(401);
    assert.equal(keys(d).length, 0);
  });

  it('bound to a PC: compares, never binds', async () => {
    const d = await withKey();
    bind('global');
    await get(`${P}/config`, d.key, { 'X-Machine-Fingerprint': FP }).expect(403);
    assert.equal(tokens.getById(d.tokenId).machine_fingerprint, null, 'the app binds, not the service');
    await get(`${P}/policy`, d.raw, { 'X-Machine-Fingerprint': FP }).expect(200);
    await get(`${P}/config`, d.key, { 'X-Machine-Fingerprint': FP }).expect(200);
    for (const other of [{}, { 'X-Machine-Fingerprint': 'b'.repeat(64) }, { 'X-Machine-Fingerprint': 'x' }]) await get(`${P}/policy`, d.key, other).expect(403);
    await fetchKey(d.raw, { 'X-Machine-Fingerprint': 'b'.repeat(64) }).expect(403);
    tokens.resetMachineBinding(d.tokenId);
    await get(`${P}/config`, d.key, { 'X-Machine-Fingerprint': FP }).expect(403);
  });
});

describe('it leaves the device as the app described it', () => {
  it('no version, platform, owner, household; own count of requests', async () => {
    const userId = Number(db.prepare("INSERT INTO users (username, password_hash, role, enabled) VALUES ('tv-person', '!', 'user', 1)").run().lastInsertRowid);
    const d = await withKey({ userId });
    const row = () => [db.prepare('SELECT * FROM peers WHERE id = ?').get(d.peerId), db.prepare('SELECT user_id, device_role, scopes, last_used_at FROM api_tokens WHERE id = ?').get(d.tokenId)];
    const was = row();
    const told = { 'X-Client-Version': '9.9.9', 'X-Client-Type': 'pro', 'X-Client-Platform': 'android-tv', 'X-GC-Session': 'x'.repeat(40) };
    for (const p of ['config', 'policy', 'peer-info']) await get(`${P}/${p}`, d.key, told).expect(200);
    await get(`${P}/update/check?version=1.0.0&client=pro&platform=windows`, d.key, told);
    assert.deepEqual(row(), was);
    const left = async (key) => Number((await get(`${P}/policy`, key).expect(200)).headers['ratelimit-remaining']);
    const app1 = await left(d.raw);
    await left(d.key);
    assert.equal(await left(d.raw), app1 - 1);
  });

  it('update check: the channel of the device; any refusal is the general answer, never 401', async () => {
    const d = await withKey();
    const update = require('../src/routes/api/client').updateRouter;
    for (const channel of ['stable', 'beta']) update._setReleaseForTest('pro', channel, null);
    require('../src/services/clientUpdates').setPeerChannel(d.peerId, 'beta');
    const channel = async (key, path = 'update/check', more = {}) => (await get(`${P}/${path}?version=1.0.0&client=pro&platform=windows`, key, more).expect(200)).body.channel;
    assert.equal(await channel(d.raw), 'beta');
    const described = db.prepare('SELECT * FROM peers WHERE id = ?').get(d.peerId);
    assert.equal(await channel(d.key), 'beta');
    assert.equal(await channel(`gcs_${'0'.repeat(64)}`), 'stable');
    bind('global');
    assert.equal(await channel(d.key, 'update/check', { 'X-Machine-Fingerprint': FP }), 'stable');
    bind('off');
    db.prepare(`UPDATE api_tokens SET scopes = '["client:dns"]' WHERE id = ?`).run(d.tokenId);
    assert.equal(await channel(d.key), 'stable');
    assert.deepEqual(db.prepare('SELECT * FROM peers WHERE id = ?').get(d.peerId), described);
  });

  it('two keys in one request: the one of the app decides, with its own rules', async () => {
    const [a, b] = [await withKey(), await withKey()];
    const both = (path) => supertest(app).get(`${P}/${path}`).set('Authorization', `Bearer ${a.raw}`).set('X-API-Token', b.key);
    assert.equal((await both('peer-info').query({ peerId: a.peerId }).expect(200)).body.peer.id, a.peerId);
    await both('peer-info').query({ peerId: b.peerId }).expect(403);
    await supertest(app).get(`${P}/permissions`).set('Authorization', `Bearer gc_${'0'.repeat(96)}`).set('X-API-Token', b.key).expect(403);
  });
});

describe('fetching and replacing', () => {
  it('only for the app of a device; the permissions say that it can be fetched', async () => {
    const d = await withKey();
    assert.equal((await get(`${P}/permissions`, d.raw).expect(200)).body.serviceKey, true);
    await fetchKey(d.key).expect(403);
    const loose = tokens.create({ name: 'loose', scopes: ['client'] }, '127.0.0.1').rawToken;
    assert.equal((await fetchKey(loose).expect(403)).body.code, 'no_device');
    assert.equal((await get(`${P}/permissions`, loose).expect(200)).body.serviceKey, false);
    const con10er = device();
    db.prepare("UPDATE api_tokens SET installation_id = 'inst-1' WHERE id = ?").run(con10er.tokenId);
    assert.equal((await fetchKey(con10er.raw).expect(403)).body.code, 'no_device');
    await fetchKey(tokens.create({ name: 'r', scopes: ['read-only'], peerId: d.peerId }, '127.0.0.1').rawToken).expect(403);
    await supertest(app).post(`${P}/service-key`).expect(401);
    const r = await fetchKey(d.raw).expect(200);
    assert.equal(r.headers['cache-control'], 'no-store');
  });

  it('the old one goes on until the new one is used; a third replaces only the unused one', async () => {
    const d = await withKey();
    await get(`${P}/policy`, d.key).expect(200);
    const second = (await fetchKey(d.raw).expect(200)).body.key;
    const third = (await fetchKey(d.raw).expect(200)).body.key;
    assert.equal(keys(d).length, 2);
    await get(`${P}/policy`, second).expect(401);
    await get(`${P}/policy`, d.key).expect(200);
    await get(`${P}/mail`, third).expect(403);
    await get(`${P}/policy`, d.key).expect(200); // a refused request does not count as use
    await Promise.all([get(`${P}/policy`, third).expect(200), get(`${P}/peer-info`, third).expect(200)]);
    await get(`${P}/policy`, d.key).expect(401);
    assert.equal(keys(d).length, 1);
    assert.deepEqual(events(d), ['issued', 'used', 'issued', 'issued', 'replaced']);
    const log = JSON.stringify(db.prepare('SELECT * FROM activity_log').all());
    for (const k of [d.key, second, third]) assert.ok(!log.includes(k) && !log.includes(k.slice(4)));
  });

  it('an unused one ends after a day, one in use does not', () => {
    const d = device();
    const t0 = Date.now() - 40 * DAY;
    const old = serviceKeys.issue(d.tokenId, null, t0);
    serviceKeys.used(serviceKeys.find(old, t0), null, t0);
    const fresh = serviceKeys.issue(d.tokenId, null, t0 + DAY);
    assert.ok(serviceKeys.find(fresh, t0 + 2 * DAY - 1));
    assert.equal(serviceKeys.find(fresh, t0 + 2 * DAY), null);
    assert.ok(serviceKeys.find(old), 'weeks later');
  });

  it('five a day', async () => {
    const d = device();
    for (let i = 0; i < 5; i++) await fetchKey(d.raw).expect(200);
    await fetchKey(d.raw).expect(429);
  });

  it('an administrator ends both at once; not with a token; the app stays', async () => {
    const d = await withKey();
    await get(`${P}/policy`, d.key).expect(200);
    const fresh = (await fetchKey(d.raw).expect(200)).body.key;
    const url = `/api/v1/tokens/${d.tokenId}/service-key`;
    await supertest(app).delete(url).set('X-API-Token', tokens.create({ name: 'all', scopes: ['full-access'] }, '127.0.0.1').rawToken).expect(403);
    await supertest(app).delete(url).expect(401);
    const agent = getAgent();
    await agent.delete(url).expect(403); // without the page's CSRF token
    assert.equal((await agent.delete(url).set('X-CSRF-Token', getCsrf()).expect(200)).body.revoked, 2);
    await agent.delete('/api/v1/tokens/999999/service-key').set('X-CSRF-Token', getCsrf()).expect(404);
    for (const k of [d.key, fresh]) await get(`${P}/policy`, k).expect(401);
    await get(`${P}/policy`, d.raw).expect(200);
    assert.equal(events(d).at(-1), 'revoked');
  });
});

describe('household devices, backup', () => {
  it('a household device gets one too, and keeps it on the way there and back', async () => {
    const d = await withKey();
    const role = (r) => db.prepare('UPDATE api_tokens SET device_role = ? WHERE id = ?').run(r, d.tokenId);
    role('household');
    await get(`${P}/config`, d.key).expect(200);
    await fetchKey(d.raw).expect(200);
    role('personal');
    await get(`${P}/policy`, d.key).expect(200);
  });

  it('in no backup; gone after a restore, the app fetches another', async () => {
    const d = await withKey();
    await get(`${P}/policy`, d.key).expect(200);
    const backup = require('../src/services/backup');
    const data = await backup.createBackup();
    assert.ok(!JSON.stringify(data).includes('client_service_keys'));
    assert.ok(!JSON.stringify(data).includes(keys(d)[0].key_hash));
    assert.ok(data.data.api_tokens.length > 0);
    require('../src/services/peers').rewriteWgConfig = async () => {};
    require('../src/services/routes').syncToCaddy = async () => {};
    const { copy } = (await backup.restoreBackup(JSON.parse(JSON.stringify(data))));
    // the copy of the database made before holds none of them either
    const file = new (require('better-sqlite3'))(require('../src/db/preMigrationBackup').snapshotPath(db.name, copy), { readonly: true });
    assert.equal(file.prepare('SELECT COUNT(*) AS n FROM client_service_keys').get().n, 0);
    file.close();
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM client_service_keys').get().n, 0);
    await get(`${P}/policy`, d.key).expect(401);
    // the access of the device itself stays
    await get(`${P}/policy`, (await fetchKey(d.raw).expect(200)).body.key).expect(200);
  });
});
