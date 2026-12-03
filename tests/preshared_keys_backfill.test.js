'use strict';

// Missing WireGuard PresharedKeys (services/presharedKeys.js): filled only for
// peers whose app reloads the config; gateways and peers without an app (a
// downloaded .conf / QR) stay as they are. Idempotent; also after a restore.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const tmpDb = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-test-psk-')), 'test.db');
process.env.GC_DB_PATH = tmpDb;
process.env.GC_ENCRYPTION_KEY = 'b'.repeat(64);

describe('PresharedKey backfill', () => {
  let db, closeDb, encrypt, decrypt, psk, peersService, backup;

  before(() => {
    const conn = require('../src/db/connection');
    closeDb = conn.closeDb;
    require('../src/db/migrations').runMigrations();
    db = conn.getDb();
    ({ encrypt, decrypt } = require('../src/utils/crypto'));
    psk = require('../src/services/presharedKeys');
    peersService = require('../src/services/peers');
    backup = require('../src/services/backup');
    // no real WireGuard / Caddy in tests
    peersService.rewriteWgConfig = async () => {};
    require('../src/services/routes').syncToCaddy = async () => {};
  });

  after(() => {
    closeDb();
    try { fs.unlinkSync(tmpDb); } catch { /* temp */ }
  });

  let n = 0;
  function peer(name, { type = 'regular', withPsk = false, pskValue = null } = {}) {
    n += 1;
    const value = withPsk ? encrypt('existing-psk') : pskValue;
    return Number(db.prepare(`INSERT INTO peers (name, public_key, private_key_encrypted, preshared_key_encrypted, allowed_ips, enabled, peer_type)
      VALUES (?, ?, ?, ?, ?, 1, ?)`).run(name, `pub-${name}-${n}`, encrypt('priv'), value, `10.8.0.${n + 1}/32`, type).lastInsertRowid);
  }
  function token(peerId, { scopes = ['client'], expiresAt = null } = {}) {
    n += 1;
    db.prepare('INSERT INTO api_tokens (name, token_hash, scopes, expires_at, peer_id) VALUES (?, ?, ?, ?, ?)')
      .run(`t${n}`, `hash-${n}`, JSON.stringify(scopes), expiresAt, peerId);
  }
  function pskOf(id) { return db.prepare('SELECT preshared_key_encrypted AS v FROM peers WHERE id = ?').get(id).v; }

  beforeEach(() => {
    db.prepare('DELETE FROM api_tokens').run();
    db.prepare('DELETE FROM gateway_meta').run();
    db.prepare('DELETE FROM routes').run();
    db.prepare('DELETE FROM peers').run();
  });

  it('newPresharedKey: 32 random bytes in base64, like `wg genpsk`', () => {
    const a = psk.newPresharedKey();
    assert.match(a, /^[A-Za-z0-9+/]{43}=$/);
    assert.equal(Buffer.from(a, 'base64').length, 32);
    assert.notEqual(a, psk.newPresharedKey());
  });

  it('fills peers with an app, leaves gateways and peers without an app alone', async () => {
    const app = peer('phone');
    token(app);
    const empty = peer('tv', { pskValue: '' });
    token(empty);
    const manual = peer('laptop-wg-conf');
    const gw = peer('home-gw', { type: 'gateway' });
    token(gw, { scopes: ['gateway'] });
    const has = peer('has-psk', { withPsk: true });
    token(has);
    const before = pskOf(has);

    const r = psk.backfill();
    assert.deepEqual(r.filled.sort(), [app, empty].sort());
    assert.deepEqual(r.gateways, [{ id: gw, name: 'home-gw' }]);
    assert.deepEqual(r.manual, [{ id: manual, name: 'laptop-wg-conf' }]);

    for (const id of [app, empty]) {
      const key = decrypt(pskOf(id));
      assert.equal(Buffer.from(key, 'base64').length, 32);
    }
    assert.equal(pskOf(manual), null);
    assert.equal(pskOf(gw), null);
    assert.equal(pskOf(has), before, 'an existing key is never replaced');

    // the app's config now carries the key, the downloaded config stays as it was
    assert.ok((await peersService.getClientConfig(app)).includes(`PresharedKey = ${decrypt(pskOf(app))}\n`));
    assert.doesNotMatch(await peersService.getClientConfig(manual), /PresharedKey/);
  });

  it('is idempotent: a second run changes nothing', () => {
    const app = peer('phone');
    token(app);
    peer('manual');
    const first = psk.atStart();
    assert.deepEqual(first.filled, [app]);
    const key = pskOf(app);
    const second = psk.atStart();
    assert.deepEqual(second.filled, []);
    assert.equal(second.manual.length, 1, 'skipped peers are reported again');
    assert.equal(pskOf(app), key);
  });

  it('an expired token or one without the client scope does not count as an app', () => {
    const expired = peer('expired');
    token(expired, { expiresAt: new Date(Date.now() - 86400000).toISOString() });
    const admin = peer('admin-token');
    token(admin, { scopes: ['full-access'] });
    const broken = peer('broken-scopes');
    db.prepare("INSERT INTO api_tokens (name, token_hash, scopes, peer_id) VALUES ('x', 'hash-broken', 'not json', ?)").run(broken);
    const valid = peer('valid-later');
    token(valid, { expiresAt: new Date(Date.now() + 86400000).toISOString() });

    const r = psk.backfill();
    assert.deepEqual(r.filled, [valid]);
    assert.deepEqual(r.manual.map((p) => p.id).sort(), [expired, admin, broken].sort());
  });

  it('plan names the reason per peer without writing', () => {
    const app = peer('phone');
    token(app);
    const gw = peer('gw', { type: 'gateway' });
    const manual = peer('manual');
    assert.deepEqual(psk.plan().map((p) => [p.id, p.action]), [[app, 'fill'], [gw, 'gateway'], [manual, 'manual']]);
    assert.equal(pskOf(app), null);
  });

  it('restore: a backup without keys gets them where an app is bound', async () => {
    const app = peer('restored-phone');
    token(app);
    peer('restored-manual');
    peer('restored-gw', { type: 'gateway' });
    const data = await backup.createBackup();
    assert.equal(data.data.peers.every((p) => !p.preshared_key_encrypted), true);

    await backup.restoreBackup(data);

    const rows = db.prepare('SELECT name, preshared_key_encrypted AS v FROM peers ORDER BY name').all();
    const byName = Object.fromEntries(rows.map((r) => [r.name, r.v]));
    assert.ok(byName['restored-phone'], 'peer with an app got a key');
    assert.equal(Buffer.from(decrypt(byName['restored-phone']), 'base64').length, 32);
    assert.equal(byName['restored-manual'], null);
    assert.equal(byName['restored-gw'], null);
  });

  it('the start runs the backfill before WireGuard is written', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    const step = src.indexOf("require('./services/presharedKeys').atStart()");
    assert.ok(step > src.indexOf('runMigrations()'), 'after the migrations');
    assert.ok(step < src.indexOf('rewriteWgConfig()'), 'before wg0.conf is written');
  });
});
