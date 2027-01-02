'use strict';

// An access without a computer: Claude in the cloud (docs/feature-mcp-cloud.md). What it can never do, whatever is stored
// and wherever somebody calls from, and that only the one passkey its person chose confirms for it.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world } = require('./helpers/mcp');

let w, kim, lisa, accesses, stage, store, grants, pk;
const B = '/api/v1/mcp';
const ALL = { web: 'ask', outward: 'ask', devices: 'ask', home: 'ask' };
const SEES = ['state', 'addresses', 'devices', 'home', 'plugins'];
const row = (id) => w.db.prepare('SELECT * FROM mcp_accesses WHERE id = ?').get(id);
const connect = (areas = ALL, sees = SEES) => store.access(accesses.addCloud(kim.id, { passkeyId: pk, areas, sees }));
const code = (fn) => Promise.resolve().then(fn).then(() => null, (e) => e.code);

before(async () => {
  w = await world();
  kim = await w.person('kim');
  lisa = await w.person('lisa');
  [accesses, stage, store, grants] = ['accesses', 'stage', 'store', 'grants'].map((m) => require(`../src/services/mcp/${m}`));
  pk = w.db.prepare('SELECT id FROM admin_passkeys WHERE user_id = ?').get(kim.id).id;
});
after(() => w.teardown());
before(() => require('../src/services/mcp/cloud')._changesForTest(['set', 'vpn', 'open', 'people', 'mail', 'own_limits', 'fixed']));
beforeEach(() => { w.reset(); w.db.prepare('DELETE FROM mcp_grants').run(); w.db.prepare("DELETE FROM mcp_accesses WHERE kind = 'cloud'").run(); if (accesses.stopped()) accesses.setStopped(null); require('../src/services/reauth')._resetForTest(); });

describe('what it may be set to', () => {
  it('asks or is off; everything else does not exist for it', () => {
    const areas = accesses.areasOf(connect());
    assert.deepEqual(Object.entries(areas).filter(([, m]) => m !== 'off'), [['outward', 'ask'], ['devices', 'ask'], ['home', 'ask'], ['web', 'ask']]);
    for (const a of Object.keys(stage.AREAS)) for (const m of stage.AREAS[a][0]) {
      const fine = m === 'off' || (m === 'ask' && ['devices', 'home'].includes(a)); // `outward` needs `web`, see mcp_cloud_changes
      if (fine) connect({ [a]: m }); else assert.throws(() => connect({ [a]: m }), (e) => e.code === 'invalid' && e.extra.field === 'areas', `${a} ${m}`);
    }
  });

  it('whatever is written into the table', () => {
    const a = connect();
    w.db.prepare('UPDATE mcp_accesses SET areas = ?, alone = ?, web_domain = ? WHERE id = ?').run(JSON.stringify(Object.fromEntries(Object.keys(stage.AREAS).map((x) => [x, stage.AREAS[x][0][0]]))), '{"devices":["set@1"]}', 'x.example.com', a.id);
    const areas = accesses.areasOf(row(a.id));
    for (const e of stage.EFFECTS) for (const area of Object.keys(stage.AREAS)) for (const always of [true, false]) assert.notEqual(stage.stageOf({ effect: e, area, always }, areas), 'alone', `${e} ${area}`);
    for (const x of ['read', 'vpn_own', 'plugins', 'maintenance', 'people', 'personal', 'server']) assert.equal(areas[x], 'off', x);
  });

  it('no function runs without the person, none of what is closed is even looked at', async () => {
    const a = connect();
    const r = w.propose(a, [['set', 'a', 2]]);
    assert.deepEqual([(await r).state, (await r).stage, w.place.a], ['open', 'ask', 1]);
    let looked = 0;
    w.hooks.prepare = () => { looked += 1; };
    for (const f of ['vpn', 'people', 'mail', 'own_limits']) assert.equal(await code(() => w.propose(a, [[f, 'a', 2]])), 'refused', f);
    for (const [f, params] of [['routes.create', { address: 'x.example.com', port: 3000, visible: 'vpn' }], ['personal.look', { kind: 'home' }], ['network.dns', { servers: ['9.9.9.9'] }], ['system.update', {}], ['backups.start', {}]]) assert.ok(['refused', 'unknown_function'].includes(await code(() => w.mcp.propose(a.id, { steps: [{ function: f, params }], request_key: `closed-${f.replace('.', '-')}` }))), f);
    assert.equal(looked, 0);
    await w.requests._idle();
    assert.deepEqual(w.done, []);
  });

  it('nothing for a while: neither begun nor taken from the table', async () => {
    const a = connect();
    assert.equal((await kim.post(`${B}/accesses/${a.id}/full/confirm`, { minutes: 15 })).body.code, 'no_access');
    for (const kind of ['full', 'home']) {
      assert.equal(await code(() => grants.start(row(a.id), kind, 15)), 'no_access');
      w.db.prepare('INSERT INTO mcp_grants (access_id, user_id, kind, minutes, started_at, ends_at) VALUES (?, ?, ?, 15, ?, ?)').run(a.id, kim.id, kind, Date.now(), Date.now() + 900000);
      assert.equal(grants.live(a.id, kind), null);
    }
    assert.equal((await w.propose(a, [['set', 'a', 2]])).state, 'open');
  });
});

describe('confirming', () => {
  it('takes the chosen passkey, from every address, each time anew', async () => {
    const a = connect();
    for (const [i, from] of ['203.0.113.9', '10.8.0.77', '127.0.0.1', '160.79.104.7'].entries()) {
      const r = await w.propose(a, [['set', 'a', i + 2]]);
      const c = (await kim.post(`${B}/requests/${r.id}/confirm`, { digest: r.digest }, from).expect(200)).body;
      assert.deepEqual([c.methods.passkey, c.methods.totp, c.passkeyOptions.allowCredentials.length], [true, false, 1]);
      assert.equal((await kim.post(`${B}/requests/${r.id}/approve`, { digest: r.digest }, from)).body.code, 'confirm_required', from);
      await w.approve(kim, r, from);
      assert.equal((await w.rest(r.id)).state, 'done', from);
      assert.equal(w.place.a, i + 2);
    }
  });

  it('no other passkey of the person, no code, nobody else', async () => {
    const mine = w.db.prepare('SELECT * FROM admin_passkeys WHERE id = ?').get(pk);
    const other = Number(w.db.prepare('INSERT INTO admin_passkeys (user_id, credential_id, public_key, sign_count, transports, name, created_at) VALUES (?, ?, ?, 0, ?, ?, ?)').run(kim.id, 'AAAA', mine.public_key, mine.transports, 'PC', mine.created_at).lastInsertRowid);
    const b = connect();
    const r2 = await w.propose(b, [['set', 'a', 5]]);
    const reauth = require('../src/services/reauth');
    w.db.prepare('UPDATE mcp_accesses SET passkey_id = ? WHERE id = ?').run(other, b.id);
    const c = (await kim.post(`${B}/requests/${r2.id}/confirm`, { digest: r2.digest }).expect(200)).body;
    const said = await kim.post(`${B}/requests/${r2.id}/approve`, { digest: r2.digest, confirmation: { passkey: kim.key.get(c.passkeyOptions) } });
    assert.equal(said.body.code, 'confirm_failed', 'her other passkey does not do');
    await kim.post(`${B}/requests/${r2.id}/confirm`, { digest: r2.digest });
    assert.equal((await kim.post(`${B}/requests/${r2.id}/approve`, { digest: r2.digest, confirmation: { code: '123456' } })).body.code, 'confirm_failed');
    assert.equal((await lisa.post(`${B}/requests/${r2.id}/confirm`, { digest: r2.digest })).body.code, 'not_yours');
    w.db.prepare('UPDATE mcp_accesses SET passkey_id = 999999 WHERE id = ?').run(b.id);
    reauth._resetForTest();
    assert.equal((await kim.post(`${B}/requests/${r2.id}/confirm`, { digest: r2.digest })).body.code, 'other_passkey');
    w.db.prepare('DELETE FROM admin_passkeys WHERE id = ?').run(other);
    assert.equal(w.place.a, 1);
  });
});

describe('its end', () => {
  it('she herself can still take back what it did, also when it is off', async () => {
    const fn = w.functions.get('set');
    assert.ok(fn);
    const a = connect();
    w.functions._setForTest([{ ...fn, state: (p) => ({ is: w.place[p.at] }), prepare: async (p, ctx) => ({ ...await fn.prepare(p, ctx), undo: { function: 'set', params: { at: p.at, to: w.place[p.at] } } }) }]);
    for (const off of [{ areas: { devices: 'off' } }, { enabled: false }]) {
      const r = await w.propose(a, [['set', 'a', 7]]);
      await w.approve(kim, r);
      await w.rest(r.id);
      await kim.put(`${B}/accesses/${a.id}`, off).expect(200);
      const back = (await kim.post(`${B}/requests/${r.id}/undo`).expect(201)).body.request;
      assert.deepEqual([back.byPerson, back.access.cloud, back.can.approve], [true, true, true]);
      await w.approve(kim, back);
      assert.equal((await w.rest(back.id)).state, 'done', JSON.stringify(off));
      assert.equal(w.place.a, 1);
      w.db.prepare('UPDATE mcp_accesses SET areas = ? WHERE id = ?').run(a.areas, a.id);
    }
  });

  it('after 30 days, for good, and what it asked goes with it', async () => {
    const a = connect();
    assert.equal(a.expires_at - a.created_at, 30 * 86400000);
    const r = await w.propose(a, [['set', 'a', 2]]);
    w.db.prepare('UPDATE mcp_accesses SET expires_at = ? WHERE id = ?').run(Date.now() - 1, a.id);
    w.requests.tidy();
    assert.deepEqual([row(a.id).enabled, store.request(r.id).state], [0, 'canceled']);
    w.db.prepare('UPDATE mcp_accesses SET expires_at = NULL WHERE id = ?').run(a.id);
    assert.equal(accesses.problemOf({ ...row(a.id), enabled: 1 }), 'over', 'without an end it is over');
  });

  it('„Alles stoppen“, and allowing again does not bring it back; no switch does', async () => {
    const a = connect();
    await kim.post(`${B}/stop`).expect(200);
    await kim.confirmed('post', `${B}/resume`, `${B}/resume/confirm`, {});
    assert.equal(accesses.stopped(), null);
    assert.equal(accesses.problemOf(row(a.id)), 'off');
    assert.equal((await kim.post(`${B}/accesses/${a.id}/confirm`, { enabled: true })).body.code, 'invalid');
    assert.equal(await code(() => w.propose(a, [['set', 'a', 2]])), 'no_access');
  });

  it('a changed sign-in, a restored backup, a new one in its place', async () => {
    const a = connect();
    const settle = w.mcp.beforeRestore();
    settle();
    assert.equal(row(a.id).enabled, 0);
    w.db.prepare("DELETE FROM mcp_marks WHERE kind = 'user'").run();
    const b = connect();
    const c = connect({ devices: 'ask' });
    assert.ok(row(b.id).revoked_at && !row(c.id).revoked_at);
    w.db.prepare("UPDATE users SET email = 'neu@example.com' WHERE id = ?").run(kim.id);
    assert.equal(accesses.problemOf(row(c.id)), 'identity');
    const r = await w.propose(connect({ devices: 'ask' }), [['set', 'a', 4]]);
    connect();
    assert.equal(store.request(r.id).state, 'canceled', 'what the one before asked goes with it');
  });

  it('loosening it does not bring it back when what it stands on is gone', async () => {
    for (const broken of ["UPDATE users SET email = 'neu2@example.com' WHERE username = 'kim'", 'UPDATE mcp_accesses SET expires_at = 1', 'UPDATE mcp_accesses SET expires_at = 9e15', "UPDATE mcp_accesses SET expires_at = 'x'"]) {
      const a = connect({ devices: 'ask' }, ['devices']);
      w.db.prepare(broken).run();
      assert.ok(['identity', 'over'].includes(accesses.problemOf(row(a.id))), broken);
      await kim.get(B).expect(200);
      w.db.prepare('UPDATE mcp_accesses SET enabled = 1 WHERE id = ?').run(a.id);
      for (const body of [{ areas: { home: 'ask' } }, { sees: SEES }]) for (const [method, path] of [['post', `${B}/accesses/${a.id}/confirm`], ['put', `${B}/accesses/${a.id}`]]) assert.ok(['no_access', 'invalid'].includes((await kim[method](path, body)).body.code), broken);
      assert.ok(accesses.problemOf(row(a.id)), broken);
    }
  });

  it('none is made while everything is stopped', async () => {
    accesses.setStopped({ by: 'x', at: 1 });
    assert.equal(await code(() => connect()), 'stopped');
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM mcp_accesses WHERE kind = 'cloud'").get().n, 0);
  });

  it('stricter at once, looser only with its passkey', async () => {
    const a = connect({ devices: 'ask' });
    assert.equal((await kim.put(`${B}/accesses/${a.id}`, { areas: { home: 'ask' } })).body.code, 'confirm_required');
    for (const areas of [{ devices: 'alone' }, { personal: 'ask' }, { read: 'alone' }]) assert.equal((await kim.put(`${B}/accesses/${a.id}`, { areas })).body.code, 'invalid', JSON.stringify(areas));
    const r = await kim.confirmed('put', `${B}/accesses/${a.id}`, `${B}/accesses/${a.id}/confirm`, { areas: { home: 'ask' } });
    assert.equal(r.body.access.areas.home, 'ask');
    assert.equal((await kim.put(`${B}/accesses/${a.id}`, { areas: { home: 'off', devices: 'off' } }).expect(200)).body.access.areas.devices, 'off');
    assert.equal(r.body.access.kind, 'cloud');
    await kim.put(`${B}/accesses/${a.id}`, { enabled: false }).expect(200);
    assert.equal(row(a.id).enabled, 0);
  });
});

it('nobody can make one over the API yet, and no key of a computer leads to one', async () => {
  const a = connect();
  for (const body of [{ kind: 'cloud', areas: {} }, { kind: 'cloud', peerId: null, account: '', areas: {} }]) assert.equal((await kim.post(`${B}/accesses/confirm`, body)).status, 400);
  const crypto = require('node:crypto');
  const key = `gcm_${crypto.randomBytes(32).toString('hex')}`;
  w.db.prepare('INSERT INTO mcp_tokens (hash, access_id, expires_at) VALUES (?, ?, ?)').run(store.sha(key), a.id, Date.now() + 60000);
  for (const ip of ['10.8.0.5', '127.0.0.1', '', null, undefined, 'null']) assert.equal(require('../src/services/mcp/keys').accessOf(key, ip), null, String(ip));
});
