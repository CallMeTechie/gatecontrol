'use strict';

// Somebody unblocked the internet on a PC by hand (docs/feature-client-policies.md "Notausgang am PC"): who may say so, what is
// written down, and when administrators are told.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown, getAgent, getCsrf } = require('./helpers/setup');

let app, db, tokens, clientPolicy, serviceKeys;
const PATH = '/api/v1/client/killswitch/freed';
let n = 0;

function device({ scopes = ['client'], bound = true } = {}) {
  n += 1;
  const peerId = Number(db.prepare('INSERT INTO peers (name, public_key, private_key_encrypted, allowed_ips, enabled) VALUES (?, ?, ?, ?, 1)')
    .run(`pc-${n}`, `PUB${n}=`, require('../src/utils/crypto').encrypt(`PRIV${n}=`), `10.8.0.${20 + n}/32`).lastInsertRowid);
  const t = tokens.create({ name: `pc-${n}`, scopes, ...(bound ? { peerId } : {}) }, '127.0.0.1');
  return { peerId, name: `pc-${n}`, tokenId: t.token.id, raw: t.rawToken };
}
const say = (d, at) => supertest(app).post(PATH).set('X-API-Token', d.raw).send({ at });
const logged = () => db.prepare("SELECT message, severity, source, details FROM activity_log WHERE event_type = 'killswitch_freed' ORDER BY id").all()
  .map((e) => ({ ...e, details: JSON.parse(e.details) }));
const told = () => db.prepare("SELECT count(*) AS n FROM notifications WHERE event_type = 'killswitch_freed'").get().n;
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
const require_ = (d) => clientPolicy.setPeerOverride(d.peerId, { kill_switch: 'required' });

before(async () => {
  app = (await setup()).app;
  db = require('../src/db/connection').getDb();
  tokens = require('../src/services/tokens');
  clientPolicy = require('../src/services/clientPolicy');
  serviceKeys = require('../src/services/serviceKeys');
});
after(() => teardown());
beforeEach(() => { db.prepare("DELETE FROM activity_log WHERE event_type = 'killswitch_freed'").run(); db.prepare("DELETE FROM notifications WHERE event_type = 'killswitch_freed'").run(); });

describe('the internet was unblocked by hand', () => {
  it('prescribed: in the log with its time, and administrators are told once for all of them', async () => {
    const d = device();
    require_(d);
    const at = [ago(5), ago(90)];
    assert.deepEqual((await say(d, at).expect(200)).body, { ok: true });
    const l = logged();
    assert.deepEqual(l.map((e) => [e.details, e.severity, e.source]), [at[1], at[0]].map((t) => [{ peerId: d.peerId, at: t, required: true }, 'warning', 'client']));
    assert.ok(l[1].message.includes(d.name) && l[1].message.includes(at[0].slice(0, 16).replace('T', ' ')));
    assert.equal(told(), 1);
    // no answer arrived: the app says it again
    await say(d, at).expect(200);
    assert.deepEqual([logged().length, told()], [2, 1]);
  });

  it('not prescribed: in the log, nobody is told', async () => {
    const d = device();
    await say(d, [ago(1)]).expect(200);
    assert.deepEqual(logged().map((e) => [e.details.required, e.severity]), [[false, 'info']]);
    assert.equal(told(), 0);
  });

  it('a PC whose clock is wrong: written down, without the time in the text', async () => {
    const d = device();
    const at = ['2001-01-01T00:00:00.000Z', new Date(Date.now() + 3600000).toISOString()];
    await say(d, at).expect(200);
    assert.deepEqual(logged().map((e) => e.details.clock), ['wrong', 'wrong']);
    assert.ok(logged().every((e) => !/UTC/.test(e.message)));
  });

  it('only for the own device: nothing in the request names another one', async () => {
    const [d, other] = [device(), device()];
    const at = ago(1);
    await supertest(app).post(`${PATH}?peerId=${other.peerId}`).set('X-API-Token', d.raw).set('X-Peer-Id', String(other.peerId)).send({ at: [at], peerId: other.peerId });
    assert.ok(logged().every((e) => e.details.peerId === d.peerId));
    // the same time from another device is its own
    await say(other, [at]).expect(200);
    assert.equal(logged().filter((e) => e.details.peerId === other.peerId).length, 1);
  });

  it('nobody else gets in: no device, no scope, the key of the VPN service, a session, nobody', async () => {
    const at = [ago(1)];
    await say(device({ bound: false }), at).expect(403);
    await say(device({ scopes: ['client:services'] }), at).expect(403);
    await supertest(app).post(PATH).set('X-API-Token', serviceKeys.issue(device().tokenId, '127.0.0.1')).send({ at }).expect(403);
    await getAgent().post(PATH).set('X-CSRF-Token', getCsrf()).send({ at }).expect(403);
    await supertest(app).post(PATH).send({ at }).expect(401);
    assert.deepEqual(logged(), []);
  });

  it('bound to its PC: not from another one', async () => {
    const [settings, license] = [require('../src/services/settings'), require('../src/services/license')];
    license._overrideForTest({ machine_binding: true, vpn_peers: -1, api_tokens: true });
    settings.set('machine_binding.mode', 'global');
    try {
      const d = device();
      await say(d, [ago(1)]).set('X-Machine-Fingerprint', 'a'.repeat(64)).expect(200);
      await say(d, [ago(2)]).set('X-Machine-Fingerprint', 'b'.repeat(64)).expect(403);
      await say(d, [ago(3)]).expect(403);
      assert.equal(logged().length, 1);
    } finally { settings.set('machine_binding.mode', 'off'); }
  });

  it('only times as the app sends them, at most ten', async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => ago(i + 1));
    for (const at of [undefined, 'x', [], [1], ['yesterday'], ['2027-13-45T00:00:00.000Z'], [`${ago(1)} <b>`], [ago(1), null], eleven]) {
      await say(device(), at).expect(400);
    }
    assert.deepEqual(logged(), []);
    await say(device(), eleven.slice(1)).expect(200);
    assert.equal(logged().length, 10);
  });

  it('at most six reports an hour', async () => {
    const d = device();
    for (let i = 0; i < 6; i++) await say(d, [ago(i + 1)]).expect(200);
    await say(d, [ago(30)]).expect(429);
    assert.equal(logged().length, 6);
  });

  it('has its texts in both languages', () => {
    const text = require('../src/services/notify/text');
    for (const l of ['de', 'en']) for (const k of ['type', 'named', 'body']) assert.ok(text.has(l, `push.${k}.killswitch_freed`), `${l} ${k}`);
  });
});
