'use strict';

// A stored password goes only to the address and the account it was entered for (services/storedSecret.js): mail,
// storage targets, off-site backup targets and the DNS provider of the VPN certificate — saving and testing. What does
// not change the destination (folder, name, the NAS's new certificate) keeps it. The directory connection:
// directory_api.test.js, the local AI: ai_local.test.js.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getAgent, getCsrf } = require('./helpers/setup');
const { CA_PEM } = require('./helpers/secopt_ca');

let app, db, peerId, routeId;
before(async () => {
  ({ app } = await setup());
  db = require('../src/db/connection').getDb();
  peerId = Number(db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled) VALUES ('nas-peer', 'k1', '10.8.0.50/32', 1)").run().lastInsertRowid);
  routeId = Number(db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, route_type, l4_protocol, l4_listen_port) VALUES ('nas-l4', '192.0.2.9', 445, 1, 'l4', 'tcp', '9445')").run().lastInsertRowid);
});
after(teardown);

const req = (m, p, b) => getAgent()[m](p).set('X-CSRF-Token', getCsrf()).send(b);
const { decrypt } = require('../src/utils/crypto');

it('the same server, encrypted now or with another certificate, is no new destination', () => {
  const { same } = require('../src/services/storedSecret');
  for (const [a, b, ok] of [['http://nas.example.com:5005', 'https://nas.example.com:5005', true], ['http://nas.example.com', 'https://nas.example.com', true],
    ['http://nas.example.com:80', 'https://nas.example.com:443', true], ['https://nas.example.com', 'http://nas.example.com', false],
    ['http://nas.example.com:5005', 'https://nas.example.com:5006', false], ['http://nas.example.com', 'https://other.example.com', false],
    [null, '', true], ['a', 'b', false]]) assert.equal(same(a, b), ok, `${a} → ${b}`);
});

describe('mail (SMTP)', () => {
  const S = '/api/v1/smtp/settings';
  const base = { host: 'mail.example.com', port: 587, user: 'gate', from: 'gate@example.com', secure: false };
  const email = () => require('../src/services/email');
  const stored = () => { const e = email().getSmtpSettings(); return [e.host, e.port, e.user, e.passwordEncrypted ? decrypt(e.passwordEncrypted) : null]; };

  it('another host, port, encryption or user: the password again, nothing saved', async () => {
    await req('put', S, { ...base, password: 'pw-one' }).expect(200);
    for (const c of [{ host: 'other.example.com' }, { port: 2525 }, { secure: true }, { user: 'other' }]) {
      const r = await req('put', S, { ...base, ...c });
      assert.deepEqual([r.status, r.body.code], [400, 'SECRET_AGAIN'], JSON.stringify(c));
      assert.ok(r.body.fields.password && !r.body.fields.password.startsWith('smtp.'));
      assert.deepEqual(stored(), ['mail.example.com', 587, 'gate', 'pw-one']);
    }
    await req('put', S, { ...base, from: 'neu@example.com', host: 'MAIL.example.com' }).expect(200);
    assert.equal(stored()[3], 'pw-one');
    await req('put', S, { ...base, host: 'other.example.com', password: 'pw-two' }).expect(200);
    assert.deepEqual(stored(), ['other.example.com', 587, 'gate', 'pw-two']);
  });

  it('the same with an API token (scope settings)', async () => {
    const t = require('../src/services/tokens').create({ name: 'cfg', scopes: ['settings'] }, '127.0.0.1').rawToken;
    const put = (b) => supertest(app).put(S).set('Authorization', 'Bearer ' + t).send(b);
    assert.equal((await put({ ...base, host: 'third.example.com' })).body.code, 'SECRET_AGAIN');
    assert.equal(stored()[0], 'other.example.com');
  });

  it('without a user or with the password removed nothing is left to send', async () => {
    await req('put', S, { ...base, host: 'relay.example.com', user: '' }).expect(200);
    assert.deepEqual(stored(), ['relay.example.com', 587, '', null]);
    await req('put', S, { ...base, password: 'pw-three' }).expect(200);
    await req('put', S, { ...base, host: 'x.example.com', clear_password: true }).expect(200);
    assert.equal(stored()[3], null);
    // no password stored: a new address as before
    await req('put', S, { ...base, host: 'y.example.com' }).expect(200);
  });
});

describe('storage targets', () => {
  const ST = '/api/v1/storage-targets';
  const st = () => require('../src/services/storageTargets');
  const secret = (id) => st().secretOf(st().rowOf(id));
  const KINDS = {
    smb: {
      base: { kind: 'smb', label: 'NAS', host: 'nas.example.com', share: 'drive', folder: 'a', username: 'gc', domain: '', encrypt: true },
      field: 'password',
      away: () => [{ host: 'other.example.com' }, { port: 4455 }, { username: 'admin' }, { domain: 'CORP' }, { encrypt: false }, { via: { kind: 'peer', peerId } }, { via: { kind: 'route', routeId } }],
      stay: [{ folder: 'b' }, { label: 'NAS 2' }, { share: 'media' }],
    },
    webdav: {
      base: { kind: 'webdav', label: 'DAV', url: 'https://dav.example.com:5006/a/', username: 'gc' },
      field: 'password',
      away: () => [{ url: 'https://other.example.com:5006/a/' }, { url: 'https://dav.example.com:5007/a/' }, { url: 'http://dav.example.com:5006/a/' }, { username: 'admin' }, { via: { kind: 'peer', peerId, port: 5006 } }, { via: { kind: 'route', routeId } }],
      stay: [{ url: 'https://dav.example.com:5006/b/' }, { tlsCa: CA_PEM }],
    },
    s3: {
      base: { kind: 's3', label: 'S3', endpoint: 'https://s3.example.com', bucket: 'media', accessKeyId: 'AKIAEXAMPLE' },
      field: 'secretAccessKey',
      away: () => [{ endpoint: 'https://s3.example.net' }, { endpoint: 'http://s3.example.com' }, { accessKeyId: 'AKIAOTHER' }],
      stay: [{ prefix: 'x' }, { region: 'eu-central-1' }, { tlsCa: CA_PEM }],
    },
  };
  for (const [kind, k] of Object.entries(KINDS)) {
    it(`${kind}: "Prüfen" and saving ask again for another destination, not for the rest`, async () => {
      const id = (await req('post', ST, { ...k.base, [k.field]: 'geheim-1' }).expect(201)).body.target.id;
      for (const c of k.away()) {
        for (const [m, p, b] of [['post', ST + '/check', { ...k.base, ...c, id }], ['patch', `${ST}/${id}`, { ...k.base, ...c }]]) {
          const r = await req(m, p, b);
          assert.deepEqual([r.status, r.body.code, r.body.field], [400, 'secret_again', k.field], m + JSON.stringify(c));
          assert.ok(!/plugins\.stg/.test(r.body.error));
        }
      }
      assert.equal(secret(id)[k.field], 'geheim-1');
      for (const c of k.stay) {
        await req('patch', `${ST}/${id}`, { ...k.base, ...c }).expect(200);
        assert.equal(secret(id)[k.field], 'geheim-1', JSON.stringify(c));
      }
      const c = k.away()[0];
      await req('patch', `${ST}/${id}`, { ...k.base, ...c, [k.field]: 'geheim-2' }).expect(200);
      assert.equal(secret(id)[k.field], 'geheim-2');
    });
  }

  it('SMB: switching the encryption on asks nothing; without a user the password goes', async () => {
    const b = { ...KINDS.smb.base, label: 'alt', encrypt: false };
    const id = (await req('post', ST, { ...b, password: 'geheim-1' }).expect(201)).body.target.id;
    // a target from before has no `encrypt`
    const cfg = st().configOf(st().rowOf(id));
    delete cfg.encrypt;
    db.prepare('UPDATE storage_targets SET config_json = ? WHERE id = ?').run(JSON.stringify(cfg), id);
    await req('patch', `${ST}/${id}`, { ...b, encrypt: undefined, folder: 'c' }).expect(200);
    await req('patch', `${ST}/${id}`, { ...b, encrypt: true }).expect(200);
    assert.equal(secret(id).password, 'geheim-1');
    await req('patch', `${ST}/${id}`, { ...b, host: 'gast.example.com', username: '' }).expect(200);
    assert.equal(secret(id).password, undefined);
  });
});

describe('off-site backup targets', () => {
  const API = '/api/v1/settings/backup';
  const cfgOf = (id) => JSON.parse(decrypt(db.prepare('SELECT config_enc FROM backup_targets WHERE id = ?').get(id).config_enc));
  const T = {
    smb: {
      config: { host: 'nas.example.com', share: 'backup', username: 'gc', password: 'geheim-1' }, field: 'password',
      away: () => [{ host: 'other.example.com' }, { port: 4455 }, { username: 'admin' }, { domain: 'CORP' }, { encrypt: false }, { via: { kind: 'peer', peerId, port: 445 } }, { via: { kind: 'route', routeId } }],
      stay: [{ path: 'gc' }, { share: 'b2' }],
    },
    webdav: {
      config: { url: 'https://dav.example.com:5006/a/', username: 'gc', password: 'geheim-1' }, field: 'password',
      away: () => [{ url: 'https://other.example.com:5006/a/' }, { url: 'http://dav.example.com:5006/a/' }, { username: 'admin' }, { via: { kind: 'peer', peerId, port: 5006 } }],
      stay: [{ url: 'https://dav.example.com:5006/b/' }, { tls_ca: CA_PEM }],
    },
    s3: {
      config: { endpoint: 'https://s3.example.com', bucket: 'backup', access_key_id: 'AKIAEXAMPLE', secret_access_key: 'geheim-1', path_style: true }, field: 'secret_access_key',
      away: () => [{ endpoint: 'https://s3.example.net' }, { access_key_id: 'AKIAOTHER' }, { via: { kind: 'peer', peerId, port: 443 } }],
      stay: [{ prefix: 'x' }, { tls_ca: CA_PEM }],
    },
  };
  for (const [type, k] of Object.entries(T)) {
    it(`${type}: another destination needs the secret again; a folder or a new certificate does not`, async () => {
      const id = (await req('post', `${API}/targets`, { name: type, type, config: k.config }).expect(201)).body.target.id;
      for (const c of k.away()) {
        const r = await req('put', `${API}/targets/${id}`, { config: c });
        assert.deepEqual([r.status, r.body.code, r.body.field], [400, 'SECRET_AGAIN', k.field], JSON.stringify(c));
      }
      const before = cfgOf(id);
      assert.equal(before[k.field], 'geheim-1');
      for (const c of k.stay) {
        await req('put', `${API}/targets/${id}`, { config: c }).expect(200);
        assert.equal(cfgOf(id)[k.field], 'geheim-1', JSON.stringify(c));
      }
      await req('put', `${API}/targets/${id}`, { config: { ...k.away()[0], [k.field]: 'geheim-2' } }).expect(200);
      assert.equal(cfgOf(id)[k.field], 'geheim-2');
      // a target from before `via`: renaming and the same address go on
      const old = cfgOf(id);
      delete old.via;
      db.prepare('UPDATE backup_targets SET config_enc = ? WHERE id = ?').run(require('../src/utils/crypto').encrypt(JSON.stringify(old)), id);
      await req('put', `${API}/targets/${id}`, { config: {} }).expect(200);
      assert.equal(cfgOf(id)[k.field], 'geheim-2');
    });
  }

  it('http → https on the same port keeps the password, back to http asks', async () => {
    const id = (await req('post', `${API}/targets`, { name: 'auf', type: 'webdav', config: { url: 'http://dav.example.com:5006/a/', username: 'gc', password: 'geheim-1' } }).expect(201)).body.target.id;
    await req('put', `${API}/targets/${id}`, { config: { url: 'https://dav.example.com:5006/a/', tls_ca: CA_PEM } }).expect(200);
    assert.equal(cfgOf(id).password, 'geheim-1');
    assert.equal((await req('put', `${API}/targets/${id}`, { config: { url: 'http://dav.example.com:5006/a/' } })).body.code, 'SECRET_AGAIN');
  });

  it('"Speicherziel übernehmen" copies the password only for that storage target\'s address and user', async () => {
    const src = require('../src/services/storageTargets').create('webdav', { label: 'Quelle', url: 'https://quelle.example.com/drive/', username: 'gc', password: 'kopie-1' });
    const make = (c) => req('post', `${API}/targets`, { name: 'Kopie', type: 'webdav', config: { url: 'https://quelle.example.com/backup/', username: 'gc', password_from_storage_target: src.id, ...c } });
    for (const c of [{ url: 'https://other.example.com/backup/' }, { username: 'admin' }]) assert.equal((await make(c)).body.code, 'SECRET_AGAIN', JSON.stringify(c));
    const ok = (await make({}).expect(201)).body.target;
    assert.equal(cfgOf(ok.id).password, 'kopie-1');
  });
});

describe('DNS provider with an own address (acme-dns)', () => {
  it('another server or user needs the password again', () => {
    const cert = require('../src/services/vpnCert');
    const settings = require('../src/services/settings');
    const creds = { server_url: 'https://acme-dns.example.net', username: 'u1', password: 'geheim-1', subdomain: 's1', fulldomain: 's1.acme-dns.example.net' };
    settings.set(cert.KEY.provider, 'acmedns');
    settings.set(cert.KEY.credentials, require('../src/utils/crypto').encrypt(JSON.stringify(creds)));
    const check = (c) => cert._mergeAndCheck('acmedns', c);
    for (const c of [{ server_url: 'https://other.example.net' }, { username: 'u2' }]) {
      assert.throws(() => check(c), (e) => e.code === 'secret_again' && e.field === 'password', JSON.stringify(c));
    }
    assert.equal(check({ subdomain: 's2' }).password, 'geheim-1');
    assert.equal(check({ server_url: 'https://other.example.net', password: 'geheim-2' }).password, 'geheim-2');
  });
});
