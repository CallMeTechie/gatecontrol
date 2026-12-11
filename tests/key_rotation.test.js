'use strict';

// "Schlüssel erneuern" (docs/feature-key-rotation.md): new key pair + PresharedKey
//   peers     POST /api/v1/peers/:id/rotate-keys (app: at once; without an app only with
//             confirm_manual), POST /api/peers/batch { action: 'rotate-keys' } (only peers
//             with an app, the others skipped), GET /api/v1/peers/:id/keys
//   gateways  POST /api/v1/gateways/:id/rotate-keys { mode: 'auto' | 'pairing' }, GET …/rekey;
//             the gateway fetches the keys with POST /api/v1/gateway/rekey (its API token),
//             sees `rekey: true` in /config, /config/check and the heartbeat answer; 15 min
//             timeout keeps the old key; 'pairing' activates the keys with the setup code
// Admin in a browser session only: an API token → 403 session_required (the admin API's
// requireAdmin keeps every other session out).

const { describe, it, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getCsrf } = require('./helpers/setup');

let ctx, agent, csrf, db, peersSvc, gateways, wireguard, control, presharedKeys, encrypt, decrypt;
const post = (url, body) => agent.post(url).set('X-CSRF-Token', csrf).send(body || {});
const removed = [];
const announced = [];
let n = 0;

function peerRow(id) { return db.prepare('SELECT * FROM peers WHERE id = ?').get(id); }
function insertPeer(name, { type = 'regular', psk = true } = {}) {
  n += 1;
  return Number(db.prepare(`INSERT INTO peers (name, public_key, private_key_encrypted, preshared_key_encrypted, allowed_ips, enabled, peer_type)
    VALUES (?, ?, ?, ?, ?, 1, ?)`).run(name, `pub-${name}-${n}-${'x'.repeat(30)}`, encrypt('priv-' + n), psk ? encrypt('psk-' + n) : null,
    `10.8.0.${100 + n}/32`, type).lastInsertRowid);
}
function bindApp(peerId, { expiresAt = null } = {}) {
  n += 1;
  db.prepare('INSERT INTO api_tokens (name, token_hash, scopes, expires_at, peer_id) VALUES (?, ?, ?, ?, ?)')
    .run(`app-${n}`, `hash-app-${n}`, JSON.stringify(['client']), expiresAt, peerId);
}
function lastActivity(type) {
  return db.prepare('SELECT * FROM activity_log WHERE event_type = ? ORDER BY id DESC LIMIT 1').get(type);
}

before(async () => {
  ctx = await setup();
  agent = ctx.agent;
  csrf = getCsrf();
  db = require('../src/db/connection').getDb();
  require('../src/services/license')._overrideForTest({ gateway_peers: 20, gateway_fleet: true });
  peersSvc = require('../src/services/peers');
  gateways = require('../src/services/gateways');
  wireguard = require('../src/services/wireguard');
  control = require('../src/services/notify/control');
  presharedKeys = require('../src/services/presharedKeys');
  ({ encrypt, decrypt } = require('../src/utils/crypto'));
  // no real WireGuard, no push to a real gateway in tests
  mock.method(wireguard, 'removePeer', async (k) => { removed.push(k); return ''; });
  mock.method(wireguard, 'getStatus', async () => ({ running: true, peers: [] }));
  mock.method(control, 'configChanged', (o) => { announced.push(...((o && o.peerIds) || [])); });
  gateways.notifyConfigChanged = async () => {};
});
after(() => teardown());
beforeEach(() => { removed.length = 0; announced.length = 0; });

describe('peer kind (services/presharedKeys.js kindOf / kindsOf)', () => {
  it('app = usable client token, manual = none or expired, gateway = peer_type', () => {
    const app = insertPeer('kind-app'); bindApp(app);
    const old = insertPeer('kind-old'); bindApp(old, { expiresAt: '2000-01-01T00:00:00Z' });
    const man = insertPeer('kind-man');
    const gw = insertPeer('kind-gw', { type: 'gateway' });
    assert.equal(presharedKeys.kindOf(peerRow(app)), 'app');
    assert.equal(presharedKeys.kindOf(peerRow(old)), 'manual');
    assert.equal(presharedKeys.kindOf(peerRow(man)), 'manual');
    assert.equal(presharedKeys.kindOf(peerRow(gw)), 'gateway');
    const kinds = presharedKeys.kindsOf([peerRow(app), peerRow(old), peerRow(man), peerRow(gw)]);
    assert.deepEqual([kinds.get(app), kinds.get(old), kinds.get(man), kinds.get(gw)], ['app', 'manual', 'manual', 'gateway']);
  });

  it('the peer list carries key_kind and has_preshared_key, never a key', async () => {
    const app = insertPeer('list-app', { psk: false }); bindApp(app);
    const r = await agent.get('/api/v1/peers?type=client').expect(200);
    const p = r.body.peers.find((x) => x.id === app);
    assert.equal(p.key_kind, 'app');
    assert.equal(p.has_preshared_key, false);
    assert.equal(p.private_key_encrypted, undefined);
    assert.equal(p.preshared_key_encrypted, undefined);
  });
});

describe('POST /api/v1/peers/:id/rotate-keys', () => {
  it('peer with an app: new key pair AND PresharedKey, old key off the interface, config_changed, audit', async () => {
    const id = insertPeer('Pixel-Telefon', { psk: false }); bindApp(id);
    const before = peerRow(id);
    const r = await post(`/api/v1/peers/${id}/rotate-keys`).expect(200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.peer.kind, 'app');
    const after = peerRow(id);
    assert.notEqual(after.public_key, before.public_key);
    assert.equal(r.body.peer.public_key, after.public_key);
    assert.notEqual(decrypt(after.private_key_encrypted), decrypt(before.private_key_encrypted));
    assert.ok(after.preshared_key_encrypted, 'a PresharedKey now');
    assert.equal(Buffer.from(decrypt(after.preshared_key_encrypted), 'base64').length, 32);
    assert.ok(after.keys_rotated_at);
    assert.equal(after.keys_fetched_at, null);
    assert.deepEqual(removed, [before.public_key], 'old key removed explicitly (syncconf keeps peers)');
    assert.ok(announced.includes(id), 'config_changed to the app');
    const a = lastActivity('peer_keys_rotated');
    assert.equal(a.severity, 'warning');
    const details = JSON.parse(a.details);
    assert.equal(details.peerId, id);
    assert.equal(details.publicKey, after.public_key.substring(0, 8) + '...', 'only a prefix of the public key');
    assert.ok(!a.details.includes(after.public_key), 'never the whole key');
    assert.ok(!a.details.includes(decrypt(after.private_key_encrypted)));
  });

  it('GET …/keys: state without secrets; the app\'s next config load is noted', async () => {
    const id = insertPeer('keys-state'); bindApp(id);
    await post(`/api/v1/peers/${id}/rotate-keys`).expect(200);
    let r = await agent.get(`/api/v1/peers/${id}/keys`).expect(200);
    const k = r.body.keys;
    assert.equal(k.kind, 'app');
    assert.equal(k.has_preshared_key, true);
    assert.equal(k.public_key, peerRow(id).public_key);
    assert.equal(k.keys_fetched_at, null);
    assert.equal(k.handshake_after_rotation, false);
    assert.ok(!JSON.stringify(r.body).includes('private'), 'no private key field');
    peersSvc.markKeysFetched(id);
    r = await agent.get(`/api/v1/peers/${id}/keys`).expect(200);
    assert.ok(r.body.keys.keys_fetched_at);
  });

  it('handshake_after_rotation: only a handshake of the NEW key after the rotation counts', async () => {
    const id = insertPeer('hs'); bindApp(id);
    await post(`/api/v1/peers/${id}/rotate-keys`).expect(200);
    const key = peerRow(id).public_key;
    const nowS = Math.floor(Date.now() / 1000) + 1;
    wireguard.getStatus.mock.mockImplementation(async () => ({ running: true, peers: [{ publicKey: key, latestHandshake: nowS, isOnline: true, transferRx: 0, transferTx: 0 }] }));
    try {
      const r = await agent.get(`/api/v1/peers/${id}/keys`).expect(200);
      assert.equal(r.body.keys.handshake_after_rotation, true);
      assert.equal(r.body.keys.online, true);
    } finally {
      wireguard.getStatus.mock.mockImplementation(async () => ({ running: true, peers: [] }));
    }
  });

  it('peer without an app: only with confirm_manual, else nothing changes', async () => {
    const id = insertPeer('NAS Keller');
    const before = peerRow(id);
    const r = await post(`/api/v1/peers/${id}/rotate-keys`).expect(400);
    assert.equal(r.body.code, 'confirm_required');
    assert.equal(peerRow(id).public_key, before.public_key);
    const ok = await post(`/api/v1/peers/${id}/rotate-keys`, { confirm_manual: true }).expect(200);
    assert.equal(ok.body.peer.kind, 'manual');
    assert.notEqual(peerRow(id).public_key, before.public_key);
    // the new config for the device: QR / download carry the new keys
    const q = await agent.get(`/api/v1/peers/${id}/qr`).expect(200);
    assert.ok(q.body.config.includes(decrypt(peerRow(id).private_key_encrypted)));
    assert.ok(q.body.config.includes('PresharedKey = ' + decrypt(peerRow(id).preshared_key_encrypted)));
  });

  it('a gateway is refused here (409, own action); unknown peer → 404', async () => {
    const gw = insertPeer('gw-here', { type: 'gateway' });
    const r = await post(`/api/v1/peers/${gw}/rotate-keys`, { confirm_manual: true }).expect(409);
    assert.equal(r.body.code, 'gateway');
    await post('/api/v1/peers/999999/rotate-keys').expect(404);
  });

  it('WireGuard config not writable → 500 wg_write_failed, the old keys stay', async () => {
    const id = insertPeer('wg-fail'); bindApp(id);
    const before = peerRow(id);
    const orig = peersSvc.rewriteWgConfig;
    peersSvc.rewriteWgConfig = async (opts) => { if (opts && opts.strict) throw new Error('disk full'); };
    try {
      const r = await post(`/api/v1/peers/${id}/rotate-keys`).expect(500);
      assert.equal(r.body.code, 'wg_write_failed');
    } finally { peersSvc.rewriteWgConfig = orig; }
    const now = peerRow(id);
    assert.equal(now.public_key, before.public_key);
    assert.equal(now.private_key_encrypted, before.private_key_encrypted);
    assert.equal(now.preshared_key_encrypted, before.preshared_key_encrypted);
    assert.equal(now.keys_rotated_at, before.keys_rotated_at);
    assert.deepEqual(removed, [], 'the old key is not removed');
  });

  it('key generation fails → 500 keygen_failed, nothing changed', async () => {
    const id = insertPeer('keygen-fail'); bindApp(id);
    const before = peerRow(id);
    const m = mock.method(require('../src/utils/crypto'), 'generatePresharedKey', async () => { throw new Error('no entropy'); });
    try {
      const r = await post(`/api/v1/peers/${id}/rotate-keys`).expect(500);
      assert.equal(r.body.code, 'keygen_failed');
    } finally { m.mock.restore(); }
    assert.equal(peerRow(id).public_key, before.public_key);
    assert.equal(peerRow(id).keys_rotated_at, null);
  });
});

describe('POST /api/peers/batch { action: rotate-keys }', () => {
  it('only peers with an app; peers without one and gateways are skipped and listed', async () => {
    const a1 = insertPeer('Laptop Büro'); bindApp(a1);
    const a2 = insertPeer('Tablet Wohnzimmer', { psk: false }); bindApp(a2);
    const m1 = insertPeer('NAS-batch');
    const g1 = insertPeer('gw-batch', { type: 'gateway' });
    const before = { a1: peerRow(a1), a2: peerRow(a2), m1: peerRow(m1), g1: peerRow(g1) };
    const r = await post('/api/v1/peers/batch', { action: 'rotate-keys', ids: [a1, a2, m1, g1] }).expect(200);
    assert.equal(r.body.affected, 2);
    assert.deepEqual(r.body.rotated.map((x) => x.id).sort(), [a1, a2].sort());
    assert.deepEqual(r.body.skipped.map((x) => [x.id, x.reason]).sort(), [[m1, 'manual'], [g1, 'gateway']].sort());
    assert.deepEqual(r.body.failed, []);
    assert.notEqual(peerRow(a1).public_key, before.a1.public_key);
    assert.ok(peerRow(a2).preshared_key_encrypted);
    assert.equal(peerRow(m1).public_key, before.m1.public_key);
    assert.equal(peerRow(g1).public_key, before.g1.public_key);
    assert.deepEqual(removed.sort(), [before.a1.public_key, before.a2.public_key].sort());
    const a = lastActivity('batch_peers_keys_rotated');
    assert.equal(a.severity, 'warning');
    assert.ok(!a.details.includes(peerRow(a1).public_key), 'only key prefixes');
  });

  it('WireGuard config not writable → every peer listed as failed, all keys back', async () => {
    const a1 = insertPeer('bf1'); bindApp(a1);
    const a2 = insertPeer('bf2'); bindApp(a2);
    const k1 = peerRow(a1).public_key, k2 = peerRow(a2).public_key;
    const orig = peersSvc.rewriteWgConfig;
    peersSvc.rewriteWgConfig = async (opts) => { if (opts && opts.strict) throw new Error('read-only'); };
    try {
      const r = await post('/api/v1/peers/batch', { action: 'rotate-keys', ids: [a1, a2] }).expect(200);
      assert.equal(r.body.affected, 0);
      assert.deepEqual(r.body.failed.map((x) => x.reason), ['wg_write_failed', 'wg_write_failed']);
    } finally { peersSvc.rewriteWgConfig = orig; }
    assert.equal(peerRow(a1).public_key, k1);
    assert.equal(peerRow(a2).public_key, k2);
  });
});

describe('rights: admin in a browser session only', () => {
  it('API token → 403 session_required (single, batch, gateway)', async () => {
    const id = insertPeer('tok-peer'); bindApp(id);
    const gw = await gateways.createGateway({ name: 'tok-gw' });
    const { rawToken } = require('../src/services/tokens').create({ name: 'rk-tok', scopes: ['full-access'] }, '127.0.0.1');
    const before = peerRow(id).public_key;
    for (const [url, body] of [[`/api/v1/peers/${id}/rotate-keys`, {}], ['/api/v1/peers/batch', { action: 'rotate-keys', ids: [id] }],
      [`/api/v1/gateways/${gw.peer.id}/rotate-keys`, { mode: 'pairing' }]]) {
      const r = await supertest(ctx.app).post(url).set('X-Api-Token', rawToken).send(body);
      assert.equal(r.status, 403, url);
      assert.equal(r.body.error, 'session_required', url);
    }
    assert.equal(peerRow(id).public_key, before);
  });

  it('a member (role user) gets 403 on the gateway rekey API — "ohne PSK" nachrüsten is for admins only', async () => {
    const argon2 = require('argon2');
    const hash = await argon2.hash('Plain!Pass1234', require('../src/utils/argon2Options'));
    db.prepare('INSERT INTO users (username, password_hash, role, self_service_enabled) VALUES (?, ?, ?, 1)').run('rk-member', hash, 'user');
    const a = supertest.agent(ctx.app);
    const page = await a.get('/login').expect(200);
    const loginCsrf = page.text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
    await a.post('/login').type('form').send({ username: 'rk-member', password: 'Plain!Pass1234', _csrf: loginCsrf }).expect(302);
    const gw = await gateways.createGateway({ name: 'member-gw' });
    db.prepare('UPDATE peers SET preshared_key_encrypted = NULL WHERE id = ?').run(gw.peer.id);
    const before = peerRow(gw.peer.id).public_key;
    assert.equal((await a.get(`/api/v1/gateways/${gw.peer.id}/rekey`)).status, 403);
    const prof = await a.get('/profile');
    const m = /name="csrf-token" content="([^"]+)"|data-csrf="([^"]+)"/.exec(prof.text || '');
    const r = await a.post(`/api/v1/gateways/${gw.peer.id}/rotate-keys`).set('X-CSRF-Token', m ? (m[1] || m[2]) : '').send({ mode: 'auto' });
    assert.equal(r.status, 403);
    assert.equal(peerRow(gw.peer.id).public_key, before);
    assert.equal(peerRow(gw.peer.id).preshared_key_encrypted, null, 'nothing set without the gateway');
  });
});

describe('gateway: automatic way (POST /api/v1/gateway/rekey)', () => {
  let gw, token;
  const gwReq = (method, url, t) => supertest(ctx.app)[method](`/api/v1/gateway${url}`).set('Authorization', `Bearer ${t || token}`);
  function setCaps(caps, writable) {
    db.prepare('UPDATE gateway_meta SET last_health = ?, last_seen_at = ? WHERE peer_id = ?')
      .run(JSON.stringify({ telemetry: { capabilities: caps, config_writable: writable, gateway_version: '3.41.0' } }), Date.now() - 60000, gw.peer.id);
  }
  before(async () => {
    gw = await gateways.createGateway({ name: 'Heimnetz-Gateway' });
    token = gw.apiToken;
    db.prepare('UPDATE peers SET preshared_key_encrypted = NULL WHERE id = ?').run(gw.peer.id);
  });

  it('only offered when the heartbeat says so: capability "rekey" AND folder config writable', async () => {
    setCaps(['setup-page'], true);
    let r = await agent.get(`/api/v1/gateways/${gw.peer.id}/rekey`).expect(200);
    assert.equal(r.body.rekey.can_auto, false);
    assert.equal(r.body.rekey.reason, 'no_capability');
    setCaps(['setup-page', 'rekey'], false);
    r = await agent.get(`/api/v1/gateways/${gw.peer.id}/rekey`).expect(200);
    assert.equal(r.body.rekey.reason, 'config_readonly');
    const refused = await post(`/api/v1/gateways/${gw.peer.id}/rotate-keys`, { mode: 'auto' }).expect(409);
    assert.equal(refused.body.code, 'rekey_unsupported');
    setCaps(['setup-page', 'rekey'], true);
    r = await agent.get(`/api/v1/gateways/${gw.peer.id}/rekey`).expect(200);
    assert.equal(r.body.rekey.can_auto, true);
    assert.equal(r.body.rekey.has_preshared_key, false);
  });

  it('keys wait: old key stays, `rekey: true` in /config, /config/check and the heartbeat answer', async () => {
    const before = peerRow(gw.peer.id);
    const r = await post(`/api/v1/gateways/${gw.peer.id}/rotate-keys`, { mode: 'auto' }).expect(200);
    assert.equal(r.body.rekey.state, 'pending');
    assert.ok(r.body.rekey.expires_at - r.body.rekey.requested_at === 15 * 60 * 1000);
    assert.equal(peerRow(gw.peer.id).public_key, before.public_key, 'the tunnel keeps running on the old key');
    const cfg = await gwReq('get', '/config').expect(200);
    assert.equal(cfg.body.rekey, true);
    const chk = await gwReq('get', `/config/check?hash=${encodeURIComponent(cfg.body.config_hash)}`).expect(200);
    assert.equal(chk.body.rekey, true, 'same hash, still 200 while keys wait');
    const hb = await gwReq('post', '/heartbeat').send({ uptime_s: 5 }).expect(200);
    assert.equal(hb.body.rekey, true);
    // the list of the page
    const list = await agent.get('/api/v1/gateways').expect(200);
    const g = list.body.gateways.find((x) => x.peer_id === gw.peer.id);
    assert.equal(g.has_preshared_key, false);
  });

  it('the gateway fetches them: keys + PSK active, new tokens, gateway.env, old key and token gone', async () => {
    const before = peerRow(gw.peer.id);
    const r = await gwReq('post', '/rekey').send({}).expect(200);
    assert.equal(r.body.ok, true);
    const env = r.body.envContent;
    const after = peerRow(gw.peer.id);
    assert.notEqual(after.public_key, before.public_key);
    assert.ok(env.includes(`WG_PUBLIC_KEY=${after.public_key}\n`));
    assert.ok(env.includes(`WG_PRIVATE_KEY=${decrypt(after.private_key_encrypted)}\n`));
    assert.ok(env.includes(`WG_PRESHARED_KEY=${decrypt(after.preshared_key_encrypted)}\n`));
    const newToken = (env.match(/^GC_API_TOKEN=(gc_gw_[0-9a-f]+)$/m) || [])[1];
    assert.ok(newToken && newToken !== token, 'new API token in the env');
    assert.ok(/^GC_GATEWAY_TOKEN=[0-9a-f]{64}$/m.test(env));
    assert.deepEqual(removed, [before.public_key]);
    // the old token is invalid now, the new one works; nothing waits any more
    await gwReq('get', '/config', token).expect(403);
    const cfg = await gwReq('get', '/config', newToken).expect(200);
    assert.equal(cfg.body.rekey, undefined);
    await gwReq('post', '/rekey', newToken).send({}).expect(409);
    const a = lastActivity('gateway_keys_rotated');
    assert.equal(a.severity, 'warning');
    assert.ok(!a.details.includes(after.public_key));
    token = newToken;
    // state for the dialog: done; after a heartbeat with the new token it counts as back
    let st = await agent.get(`/api/v1/gateways/${gw.peer.id}/rekey`).expect(200);
    assert.equal(st.body.rekey.state, 'done');
    assert.equal(st.body.rekey.has_preshared_key, true);
    await new Promise((res) => setTimeout(res, 5));
    await gwReq('post', '/heartbeat').send({ uptime_s: 1 }).expect(200);
    st = await agent.get(`/api/v1/gateways/${gw.peer.id}/rekey`).expect(200);
    assert.equal(st.body.rekey.heartbeat_after_done, true);
  });

  it('WireGuard config not writable → 500, keys keep waiting, the old token stays valid', async () => {
    setCaps(['rekey'], true);
    await post(`/api/v1/gateways/${gw.peer.id}/rotate-keys`, { mode: 'auto' }).expect(200);
    const before = peerRow(gw.peer.id);
    const orig = peersSvc.rewriteWgConfig;
    peersSvc.rewriteWgConfig = async (opts) => { if (opts && opts.strict) throw new Error('read-only'); };
    try {
      const r = await gwReq('post', '/rekey').send({}).expect(500);
      assert.equal(r.body.error, 'wg_write_failed');
    } finally { peersSvc.rewriteWgConfig = orig; }
    assert.equal(peerRow(gw.peer.id).public_key, before.public_key);
    const cfg = await gwReq('get', '/config').expect(200);
    assert.equal(cfg.body.rekey, true, 'still waiting, old token works');
  });

  it('not fetched within 15 minutes: dropped, old key stays, notice in the log', async () => {
    const before = peerRow(gw.peer.id);
    db.prepare('UPDATE gateway_meta SET rekey_requested_at = ? WHERE peer_id = ?').run(Date.now() - 16 * 60 * 1000, gw.peer.id);
    assert.equal(gateways.expireRekeys(), 1);
    assert.equal(gateways.rekeyPending(gw.peer.id), false);
    const meta = db.prepare('SELECT rekey_public_key, rekey_private_key_encrypted, rekey_preshared_key_encrypted, rekey_expired_at FROM gateway_meta WHERE peer_id = ?').get(gw.peer.id);
    assert.equal(meta.rekey_public_key, null);
    assert.equal(meta.rekey_private_key_encrypted, null);
    assert.equal(meta.rekey_preshared_key_encrypted, null);
    assert.ok(meta.rekey_expired_at);
    assert.equal(peerRow(gw.peer.id).public_key, before.public_key);
    const r = await gwReq('post', '/rekey').send({}).expect(409);
    assert.equal(r.body.error, 'no_rekey_pending');
    await gwReq('get', '/config/check?hash=x').expect(200);
    const st = await agent.get(`/api/v1/gateways/${gw.peer.id}/rekey`).expect(200);
    assert.equal(st.body.rekey.state, 'expired');
    assert.equal(lastActivity('gateway_keys_rotation_expired').severity, 'warning');
  });

  it('expiry is also checked when the gateway asks (no sweep needed)', async () => {
    await post(`/api/v1/gateways/${gw.peer.id}/rotate-keys`, { mode: 'auto' }).expect(200);
    db.prepare('UPDATE gateway_meta SET rekey_requested_at = ? WHERE peer_id = ?').run(Date.now() - 15 * 60 * 1000 - 1, gw.peer.id);
    const cfg = await gwReq('get', '/config').expect(200);
    assert.equal(cfg.body.rekey, undefined);
    await gwReq('post', '/rekey').send({}).expect(409);
  });
});

describe('gateway: fallback "Neu koppeln mit neuen Schlüsseln"', () => {
  it('setup code: access ends now, the new keys become active only with the code', async () => {
    const gw = await gateways.createGateway({ name: 'Altes-Gateway' });
    const before = peerRow(gw.peer.id);
    const r = await post(`/api/v1/gateways/${gw.peer.id}/rotate-keys`, { mode: 'pairing' }).expect(200);
    assert.match(r.body.code, /^[A-F0-9]{4}(-[A-F0-9]{4}){3}$/);
    assert.equal(r.body.rekey.state, 'pairing');
    assert.equal(peerRow(gw.peer.id).public_key, before.public_key, 'not active before the code');
    await supertest(ctx.app).get('/api/v1/gateway/config').set('Authorization', `Bearer ${gw.apiToken}`).expect(403);
    const pend = db.prepare('SELECT rekey_public_key FROM gateway_meta WHERE peer_id = ?').get(gw.peer.id).rekey_public_key;
    const pair = await supertest(ctx.app).post('/api/v1/gateway/pair').send({ code: r.body.code }).expect(200);
    const after = peerRow(gw.peer.id);
    assert.equal(after.public_key, pend);
    assert.ok(pair.body.envContent.includes(`WG_PUBLIC_KEY=${pend}\n`));
    assert.ok(pair.body.envContent.includes(`WG_PRESHARED_KEY=${decrypt(after.preshared_key_encrypted)}\n`));
    assert.equal(lastActivity('gateway_keys_rotated').severity, 'warning');
    await new Promise((res) => setTimeout(res, 20));
    assert.ok(removed.includes(before.public_key), 'old key off the interface');
  });

  it('plain "Zugang erneuern" afterwards drops waiting keys', async () => {
    const gw = await gateways.createGateway({ name: 'Drop-Gateway' });
    await post(`/api/v1/gateways/${gw.peer.id}/rotate-keys`, { mode: 'pairing' }).expect(200);
    await post(`/api/v1/gateways/${gw.peer.id}/renew-access`).expect(200);
    assert.equal(db.prepare('SELECT rekey_public_key FROM gateway_meta WHERE peer_id = ?').get(gw.peer.id).rekey_public_key, null);
  });

  it('without a setup page (setup_code false): keys wait for the next gateway.env of the file way', async () => {
    const gw = await gateways.createGateway({ name: 'Datei-Gateway' });
    const before = peerRow(gw.peer.id);
    const r = await post(`/api/v1/gateways/${gw.peer.id}/rotate-keys`, { mode: 'pairing', setup_code: false }).expect(200);
    assert.equal(r.body.code, undefined);
    await supertest(ctx.app).get('/api/v1/gateway/config').set('Authorization', `Bearer ${gw.apiToken}`).expect(200);
    const env = await post(`/api/v1/peers/${gw.peer.id}/gateway-env/rotate`).expect(200);
    const after = peerRow(gw.peer.id);
    assert.notEqual(after.public_key, before.public_key);
    assert.ok(env.body.envContent.includes(`WG_PUBLIC_KEY=${after.public_key}\n`));
  });
});
