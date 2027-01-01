'use strict';

// `installation` in the answers to the apps (docs/feature-installation.md)

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const supertest = require('supertest');
const { setup, teardown } = require('./helpers/setup');

const KEY = 'plugins.install_secret';
const PATHS = ['ping', 'permissions', 'me/profile'].map((p) => `/api/v1/client/${p}`);
let agent, app, db, token, settings, backup;
const secret = () => settings.get(KEY, null);
const forget = () => db.prepare('DELETE FROM settings WHERE key = ?').run(KEY);
const get = (p, t = token) => supertest(app).get(p).set('Authorization', `Bearer ${t}`);
const told = async () => (await get(PATHS[0]).expect(200)).body.installation;
const copy = async () => JSON.parse(JSON.stringify(await backup.createBackup()));
/** A restore brings the tokens of the file: the one of this test is in it. */
const restore = (file) => backup.restoreBackup(file);

before(async () => {
  ({ agent, app } = await setup());
  db = require('../src/db/connection').getDb();
  settings = require('../src/services/settings');
  backup = require('../src/services/backup');
  require('../src/services/peers').rewriteWgConfig = async () => {};
  require('../src/services/routes').syncToCaddy = async () => {};
  require('../src/services/license')._overrideForTest({ api_tokens: true });
  const user = db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get().id;
  token = require('../src/services/tokens').create({ name: 'handy', scopes: ['client'], userId: user }, '127.0.0.1').rawToken;
});
after(() => teardown());
beforeEach(forget);

describe('which installation this is', () => {
  it('the same in every answer, 64 characters, made with the fixed text', async () => {
    const all = [];
    for (const p of PATHS) all.push((await get(p).expect(200)).body.installation);
    assert.match(all[0], /^[0-9a-f]{64}$/);
    assert.deepEqual(all, Array(3).fill(all[0]));
    assert.equal(all[0], crypto.createHmac('sha256', secret()).update('gc-client-installation').digest('hex'));
  });

  it('comes into being once and stays', async () => {
    assert.equal(secret(), null);
    const first = await told();
    const kept = secret();
    assert.equal(await told(), first);
    require('../src/services/plugins/licensing').serverId('https://licence.example.com');
    assert.deepEqual([secret(), await told()], [kept, first]);
  });

  it('neither the secret nor the number for the licence server is in an answer', async () => {
    await told();
    const other = require('../src/services/plugins/licensing').serverId('https://licence.example.com');
    for (const p of PATHS) { const { text } = await get(p).expect(200); assert.ok(!text.includes(secret()) && !text.includes(other), p); }
  });

  it('only for a device that is signed in', async () => {
    for (const p of PATHS) for (const t of ['', 'gc_wrong']) { const r = await get(p, t); assert.ok(r.status >= 300 && !r.text.includes('installation'), p); }
    for (const p of PATHS.slice(0, 2)) { const r = await agent.get(p).expect(200); assert.ok(!('installation' in r.body), p); }
    assert.ok(!('installation' in (await agent.get('/api/v1/profile')).body));
    assert.equal(secret(), null);
  });
});

describe('with a backup', () => {
  it('in every backup, also when no app has asked yet, and there from the start of the server', async () => {
    assert.equal(secret(), null);
    const file = await copy();
    assert.match(secret(), /^[0-9a-f]{64}$/);
    assert.equal(file.data.settings.find((s) => s.key === KEY).value, secret());
    assert.match(require('node:fs').readFileSync(require.resolve('../src/server'), 'utf8'), /require\('\.\/services\/installation'\)\.clientId\(\);/);
  });

  it('the same on a server that was set up anew, and another one without the backup', async () => {
    const first = await told();
    const file = await copy();
    forget();
    const anew = await told();
    assert.notEqual(anew, first);
    await restore(file);
    assert.equal(await told(), first);
  });

  it('one from before it was there, or with a damaged one: this server stays what it is', async () => {
    const now = await told();
    const file = await copy();
    file.data.settings = file.data.settings.filter((s) => s.key !== KEY);
    await restore(file);
    assert.equal(await told(), now);
    for (const values of [['x'], ['a'.repeat(64), 'x']]) {
      await restore({ ...file, data: { ...file.data, settings: [...file.data.settings, ...values.map((value) => ({ key: KEY, value }))] } });
      assert.equal(await told(), now, String(values));
    }
  });
});

describe('when it cannot be told', () => {
  const real = {};
  beforeEach(() => { Object.assign(real, { get: settings.get, set: settings.set }); });
  afterEach(() => Object.assign(settings, real));
  for (const [what, name] of [['read', 'get'], ['stored', 'set']]) {
    it(`not ${what}: the answers are the same without it`, async () => {
      settings[name] = function (key, ...rest) { if (key === KEY) throw new Error('no'); return real[name].call(this, key, ...rest); };
      for (const p of PATHS) { const r = await get(p).expect(200); assert.ok(r.body.ok === true && !('installation' in r.body), p); }
    });
  }
});
