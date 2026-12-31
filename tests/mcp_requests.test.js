'use strict';

// Access for Claude Code, part B (docs/feature-mcp.md): accesses, requests, confirmation, emergency stop. Above all: who
// may decide, with what, from where — and that nothing runs twice or differently from what was shown.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world, PASSWORD } = require('./helpers/mcp');

const HOME = '10.8.0.40';
const B = '/api/v1/mcp';
let w, kim, alex, pc, access;
const setAreas = (a) => w.store.setAccess(access.id, { enabled: true, areas: { ...require('../src/services/mcp/stage').defaults(), ...a } });
const code = (r) => [r.status, r.body.code];

before(async () => {
  w = await world();
  kim = await w.person('kim');
  alex = await w.person('alex');
  pc = w.peer('werkstatt', HOME);
  access = await w.access(kim, pc);
});
after(() => w.teardown());
beforeEach(() => {
  w.reset();
  w.db.prepare('UPDATE mcp_accesses SET enabled = 1, revoked_at = NULL WHERE id = ?').run(access.id);
  setAreas({});
  require('../src/services/settings').set('mcp.stopped', '');
  require('../src/services/reauth')._resetForTest();
});

describe('who gets to the endpoints', () => {
  it('no token, no member, nobody', async () => {
    const raw = require('../src/services/tokens').create({ name: 'all', scopes: ['full-access'] }).rawToken;
    const member = await w.person('mitglied', { role: 'user', passkey: false });
    for (const [m, p] of [['get', ''], ['get', '/requests'], ['post', '/stop'], ['post', '/resume'], ['post', '/accesses'], ['put', `/accesses/${access.id}`], ['post', '/requests/x/approve']]) {
      assert.equal((await supertest(w.app)[m](B + p).set('Authorization', `Bearer ${raw}`)).status, 403, `token ${m} ${p}`);
      assert.equal((await supertest(w.app)[m](B + p)).status, 401, `nobody ${m} ${p}`);
      assert.equal((await member[m](B + p)).status, 403, `member ${m} ${p}`);
    }
  });
});

describe('an access', () => {
  it('needs a passkey or a code, never the password, and the same content as confirmed', async () => {
    const plain = await w.person('ohne', { passkey: false });
    const body = { peerId: w.peer('zwei', '10.8.0.41'), account: 'demo' };
    const r = await plain.post(`${B}/accesses/confirm`, body);
    assert.deepEqual(code(r), [409, 'confirm_unavailable']);
    assert.equal(r.body.methods.password, false);
    assert.deepEqual(code(await kim.post(`${B}/accesses`, body)), [403, 'confirm_required']);
    await kim.post(`${B}/accesses/confirm`, body).expect(200);
    assert.deepEqual(code(await kim.post(`${B}/accesses`, { ...body, confirmation: { password: PASSWORD } })), [403, 'confirm_failed']);
    const c = (await kim.post(`${B}/accesses/confirm`, body).expect(200)).body;
    assert.deepEqual(code(await kim.post(`${B}/accesses`, { ...body, areas: { home: 'alone' }, confirmation: { passkey: kim.key.get(c.passkeyOptions) } })), [409, 'confirm_expired']);
    const ok = await kim.confirmed('post', `${B}/accesses`, `${B}/accesses/confirm`, body);
    assert.equal(ok.status, 201);
    assert.equal(ok.body.access.areas.personal, 'off');
    assert.deepEqual(code(await kim.post(`${B}/accesses/confirm`, body)), [409, 'exists']);
  });

  it('not for a computer of somebody else, without the agent, root or a made-up area', async () => {
    const bare = Number(w.db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled) VALUES ('leer', 'pk-leer', '10.8.0.50/32', 1)").run().lastInsertRowid);
    for (const [body, field] of [[{ peerId: w.peer('fremd', '10.8.0.42', alex.id), account: 'demo' }, 'peerId'], [{ peerId: bare, account: 'demo' }, 'peerId'], [{ peerId: 99999, account: 'demo' }, 'peerId'],
      [{ peerId: pc, account: 'root' }, 'account'], [{ peerId: pc, account: 'De mo' }, 'account'], [{ peerId: pc, account: 'x', areas: { people: 'alone' } }, 'areas'], [{ peerId: pc, account: 'x', owner: 1 }, 'owner']]) {
      const r = await kim.post(`${B}/accesses/confirm`, body);
      assert.deepEqual([...code(r), r.body.field], [400, 'invalid', field]);
    }
  });

  it('stricter needs nothing and may anybody; looser needs the person, a passkey and another device', async () => {
    const at = `${B}/accesses/${access.id}`;
    assert.equal((await alex.put(at, { areas: { home: 'off' } })).status, 200);
    assert.deepEqual(code(await alex.put(at, { areas: { home: 'ask' } })), [403, 'not_yours']);
    assert.deepEqual(code(await kim.put(at, { areas: { home: 'ask' } })), [403, 'confirm_required']);
    assert.deepEqual(code(await kim.post(`${at}/confirm`, { areas: { home: 'ask' } }, HOME)), [403, 'same_computer']);
    assert.equal((await kim.confirmed('put', at, `${at}/confirm`, { areas: { home: 'ask' } })).status, 200);
    assert.equal((await kim.put(at, { enabled: false }, HOME)).status, 200);
    assert.deepEqual(code(await kim.put(at, { enabled: true })), [403, 'confirm_required']);
  });

  it('a confirmation does not fit once somebody changed the access in between', async () => {
    const at = `${B}/accesses/${access.id}`;
    const c = (await kim.post(`${at}/confirm`, { areas: { home: 'alone' } }).expect(200)).body;
    await alex.put(at, { areas: { devices: 'off' } }).expect(200);
    assert.deepEqual(code(await kim.put(at, { areas: { home: 'alone' }, confirmation: { passkey: kim.key.get(c.passkeyOptions) } })), [409, 'confirm_expired']);
  });

  it('does nothing once anything it stands on is gone', async () => {
    const nina = await w.person('nina');
    const box = w.peer('truhe', '10.8.0.47');
    const set = (sql) => w.db.prepare(sql).run();
    for (const [off, on, why] of [
      ["UPDATE users SET enabled = 0 WHERE username = 'nina'", "UPDATE users SET enabled = 1 WHERE username = 'nina'", 'owner'],
      ["UPDATE users SET role = 'user' WHERE username = 'nina'", "UPDATE users SET role = 'admin' WHERE username = 'nina'", 'owner'],
      [`UPDATE peers SET enabled = 0 WHERE id = ${box}`, `UPDATE peers SET enabled = 1 WHERE id = ${box}`, 'computer'],
      [`UPDATE peers SET user_id = ${alex.id} WHERE id = ${box}`, `UPDATE peers SET user_id = NULL WHERE id = ${box}`, 'computer'],
      [`UPDATE api_tokens SET device_role = 'household' WHERE peer_id = ${box}`, `UPDATE api_tokens SET device_role = 'personal' WHERE peer_id = ${box}`, 'computer'],
    ]) {
      const a = await w.access(nina, box, 'nina');
      const problem = () => w.mcp.overview(nina.id).accesses.find((x) => x.id === a.id).problem;
      assert.equal(problem(), null, off);
      set(off);
      assert.equal(problem(), why, off);
      await assert.rejects(w.propose(a, [['set', 'a', 2]]), { code: 'no_access' });
      set(on);
      w.mcp.removeAccess(a.id, { userId: alex.id });
    }
    const license = require('../src/services/license');
    license._overrideForTest({ api_tokens: false });
    assert.equal(w.mcp.overview(kim.id).accesses.find((x) => x.id === access.id).problem, 'license');
    license._overrideForTest({ api_tokens: true });
  });

  it('goes off for good when the sign-in of its person or the place of its computer changes, whoever did it', async () => {
    const users = require('../src/services/users');
    const { getDb } = require('../src/db/connection');
    const lena = await w.person('lena');
    const box = w.peer('kiste', '10.8.0.44');
    const mine = await w.access(lena, box, 'lena');
    const at = `${B}/accesses/${mine.id}`;
    const state = () => { w.requests.tidy(); return w.store.access(mine.id).enabled; };
    const again = async () => { assert.equal((await lena.confirmed('put', at, `${at}/confirm`, { enabled: true })).status, 200); assert.equal(state(), 1); };
    const key = () => getDb().prepare('SELECT MAX(id) AS id FROM admin_passkeys WHERE user_id = ?').get(lena.id).id;
    assert.equal(state(), 1);
    await users.update(lena.id, { displayName: 'Lena' }, { actorId: alex.id });
    assert.equal(state(), 1, 'her name is no sign-in');
    for (const [what, change] of [
      ['password by another', () => users.setPassword(lena.id, 'NewPass1234!x', { actorId: alex.id })],
      ['password by herself', () => users.setPassword(lena.id, 'NewPass1234!y', { actorId: lena.id })],
      ['e-mail address', () => users.update(lena.id, { email: 'neu@example.com' }, { actorId: lena.id })],
      ['a new passkey', () => getDb().prepare("INSERT INTO admin_passkeys (user_id, credential_id, public_key, name, created_at) SELECT user_id, 'neu', public_key, 'Neu', datetime('now') FROM admin_passkeys WHERE id = ?").run(key())],
      ['a passkey less', () => getDb().prepare("DELETE FROM admin_passkeys WHERE credential_id = 'neu'").run()],
      ['2FA', () => getDb().prepare("UPDATE users SET totp_enabled = 1, totp_confirmed_at = datetime('now') WHERE id = ?").run(lena.id)],
      ['address in the VPN', () => getDb().prepare("UPDATE peers SET allowed_ips = '10.8.0.45/32' WHERE id = ?").run(box)],
      ['key of the computer', () => getDb().prepare("UPDATE peers SET public_key = 'pk-anders' WHERE id = ?").run(box)],
      ['another device token', () => require('../src/services/tokens').create({ name: 'neu angemeldet', scopes: ['client'], peerId: box })],
      ['e-mail address, and back again', () => { for (const m of ['weg@example.com', 'neu@example.com']) getDb().prepare('UPDATE users SET email = ? WHERE id = ?').run(m, lena.id); }],
      ['role, and back again', () => { for (const m of ['user', 'admin']) getDb().prepare('UPDATE users SET role = ? WHERE id = ?').run(m, lena.id); }],
      ['owner of the computer', () => getDb().prepare('UPDATE peers SET user_id = ? WHERE id = ?').run(lena.id, box)],
    ]) {
      const r = await w.propose(mine, [['set', 'a', 2]]);
      assert.equal(r.state, 'open', what);
      await change();
      await assert.rejects(w.propose(mine, [['vpn', 'a', 2]]), { code: 'no_access' }, what);
      assert.equal(w.store.access(mine.id).enabled, 0, what);
      assert.equal(w.store.request(r.id).state, 'canceled', what);
      w.reset();
      await again();
    }
    // back as it was is not on again
    getDb().prepare("UPDATE peers SET allowed_ips = '10.8.0.46/32' WHERE id = ?").run(box);
    assert.equal(state(), 0);
    getDb().prepare("UPDATE peers SET allowed_ips = '10.8.0.45/32' WHERE id = ?").run(box);
    assert.equal(state(), 0);
    w.mcp.removeAccess(mine.id, { userId: alex.id });
  });
});

describe('a request', () => {
  it('runs at once what the access may do alone', async () => {
    const r = await w.propose(access, [['vpn', 'a', 2]]);
    assert.deepEqual([(await w.rest(r.id)).state, w.place.a, r.stage], ['done', 2, 'alone']);
    const log = w.db.prepare("SELECT message, source FROM activity_log WHERE event_type = 'mcp_request_done' ORDER BY id DESC LIMIT 1").get();
    assert.equal(log.source, 'claude');
  });

  it('waits for the person, tells only them, and then runs exactly once', async () => {
    const r = await w.propose(access, [['set', 'a', 2], ['fixed', 'b', 3]], { reason: 'Für den\u202e Kunden\n<b>' });
    assert.deepEqual([r.state, r.reason, w.done.length], ['open', 'Für den Kunden <b>', 0]);
    const seen = (await kim.get(`${B}/requests/${r.id}`).expect(200)).body.request;
    assert.deepEqual([seen.can.approve, seen.steps.length], [true, 2]);
    assert.equal((await w.approve(kim, seen)).status, 202);
    assert.deepEqual([(await w.rest(r.id)).state, w.done], ['done', [['set', 'a', 2], ['fixed', 'b', 3]]]);
    assert.deepEqual(code(await kim.post(`${B}/requests/${r.id}/confirm`, { digest: r.digest })), [409, 'closed']);
  });

  it('cannot be confirmed by another administrator, from that computer, without a passkey or for another content', async () => {
    const r = await w.propose(access, [['set', 'a', 2]]);
    const at = `${B}/requests/${r.id}`;
    const seen = (await alex.get(at).expect(200)).body.request;
    assert.deepEqual([seen.can.approve, seen.whyNot], [false, 'not_yours']);
    assert.deepEqual(code(await alex.post(`${at}/confirm`, { digest: r.digest })), [403, 'not_yours']);
    for (const from of [HOME, `::ffff:${HOME}`]) assert.deepEqual(code(await kim.post(`${at}/confirm`, { digest: r.digest }, from)), [403, 'same_computer']);
    assert.deepEqual(code(await kim.post(`${at}/confirm`, { digest: 'x'.repeat(64) })), [409, 'digest']);
    assert.deepEqual(code(await kim.post(`${at}/approve`, { digest: r.digest })), [403, 'confirm_required']);
    // begun elsewhere, finished on that computer
    const c = (await kim.post(`${at}/confirm`, { digest: r.digest }).expect(200)).body;
    assert.deepEqual(code(await kim.post(`${at}/approve`, { digest: r.digest, confirmation: { passkey: kim.key.get(c.passkeyOptions) } }, HOME)), [403, 'same_computer']);
    // the passkey of somebody else, and one for another request
    await kim.post(`${at}/confirm`, { digest: r.digest }).expect(200);
    assert.deepEqual(code(await kim.post(`${at}/approve`, { digest: r.digest, confirmation: { password: PASSWORD } })), [403, 'confirm_failed']);
    const other = await w.propose(access, [['set', 'b', 9]]);
    const d = (await kim.post(`${B}/requests/${other.id}/confirm`, { digest: other.digest }).expect(200)).body;
    assert.deepEqual(code(await kim.post(`${at}/approve`, { digest: r.digest, confirmation: { passkey: kim.key.get(d.passkeyOptions) } })), [409, 'confirm_expired']);
    await w.rest(r.id);
    assert.equal(w.done.length, 0);
  });

  it('a factor set up a moment ago does not count, and the password never steps in for one that is gone', async () => {
    const reauth = require('../src/services/reauth');
    const was = w.db.prepare('SELECT id, created_at FROM admin_passkeys WHERE user_id = ?').get(kim.id);
    const t = await reauth.begin(kim.id, 'x', { factor: true });
    assert.equal(t.methods.passkey, true);
    w.db.prepare("UPDATE admin_passkeys SET created_at = datetime('now') WHERE id = ?").run(was.id);
    try {
      assert.equal(reauth.methodsFor(kim.id).password, true, 'elsewhere the password would do now');
      const r = await reauth.finish(t.id, kim.id, 'x', { password: PASSWORD, passkey: kim.key.get(t.passkeyOptions) });
      assert.deepEqual([r.method, r.reason], [undefined, 'no_method']);
      const n = await reauth.begin(kim.id, 'x', { factor: true });
      assert.deepEqual([n.methods.none, n.methods.password], [true, false]);
    } finally { w.db.prepare('UPDATE admin_passkeys SET created_at = ? WHERE id = ?').run(was.created_at, was.id); }
  });

  it('a factor somebody slipped in decides nothing for a week, also when the old one is gone', async () => {
    const accesses = require('../src/services/mcp/accesses');
    const { SoftAuthenticator } = require('./helpers/softWebauthn');
    const DAY = 86400000;
    const olga = await w.person('olga');
    const body = { peerId: w.peer('laube', '10.8.0.48'), account: 'olga' };
    // password and open session: another passkey, and two days of patience
    const thief = new SoftAuthenticator();
    const o = (await olga.post('/api/v1/profile/passkeys/register/options', { confirm: { password: PASSWORD } }).expect(200)).body.data;
    await olga.post('/api/v1/profile/passkeys/register', { name: 'Neu', response: thief.create(o).response }).expect(200);
    const age = (d) => w.db.prepare("UPDATE admin_passkeys SET created_at = datetime('now', ?) WHERE user_id = ? AND name = 'Neu'").run(`-${d} days`, olga.id);
    const tryIt = async (key) => {
      const c = (await olga.post(`${B}/accesses/confirm`, body).expect(200)).body;
      return olga.post(`${B}/accesses`, { ...body, confirmation: { passkey: key.get(c.passkeyOptions) } });
    };
    age(2);
    const r = await tryIt(thief);
    assert.deepEqual(code(r), [403, 'factor_new']);
    assert.ok(Date.parse(r.body.from) > Date.now() + 4 * DAY);
    const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long' }).format(new Date(r.body.from));
    assert.ok(r.body.older && r.body.error.includes(day) && /older one/.test(r.body.error), r.body.error);
    const f = (await olga.get(B).expect(200)).body.factor;
    assert.deepEqual([f.ready, f.none, f.young.map((x) => [x.kind, x.name, x.from])], [true, false, [['passkey', 'Neu', r.body.from]]]);
    // removing the old one does not help either
    const old = w.db.prepare("SELECT id FROM admin_passkeys WHERE user_id = ? AND name = 'Handy'").get(olga.id).id;
    await olga.post(`/api/v1/profile/passkeys/${old}/delete`, { confirm: { password: PASSWORD } }).expect(200);
    const none = await olga.post(`${B}/accesses/confirm`, body);
    assert.deepEqual([...code(none), none.body.older], [403, 'factor_new', false]);
    assert.ok(/nothing can be confirmed/.test(none.body.error), none.body.error);
    assert.equal((await olga.get(B).expect(200)).body.factor.ready, false);
    age(8);
    assert.equal((await tryIt(thief)).status, 201);
    // a person who has just begun: the first factor does after its 24 hours
    const neu = await w.person('neuling');
    w.db.prepare("UPDATE admin_passkeys SET created_at = datetime('now', '-2 days') WHERE user_id = ?").run(neu.id);
    assert.equal(accesses.tooNew(neu.id, require('../src/services/reauth').factorTimes(neu.id)[0]), null);
  });

  it('two at once: one wins, it runs once', async () => {
    const r = await w.propose(access, [['set', 'a', 2]]);
    const c = (await kim.post(`${B}/requests/${r.id}/confirm`, { digest: r.digest }).expect(200)).body;
    const passkey = kim.key.get(c.passkeyOptions);
    const [x, y, z] = await Promise.all([
      kim.post(`${B}/requests/${r.id}/approve`, { digest: r.digest, confirmation: { passkey } }),
      kim.post(`${B}/requests/${r.id}/approve`, { digest: r.digest, confirmation: { passkey } }),
      alex.post(`${B}/requests/${r.id}/reject`),
    ]);
    assert.equal([x, y, z].filter((q) => q.status < 300).length, 1);
    const end = await w.rest(r.id);
    assert.deepEqual([end.state, w.done.length], z.status === 200 ? ['rejected', 0] : ['done', 1]);
  });

  it('does nothing when the place is not as shown any more', async () => {
    const r = await w.propose(access, [['set', 'a', 2]]);
    w.place.a = 7;
    await w.approve(kim, r).then((q) => assert.equal(q.status, 202));
    assert.deepEqual([(await w.rest(r.id)).state, w.place.a], ['changed', 7]);
  });

  it('stored content that was touched is not carried out', async () => {
    const r = await w.propose(access, [['set', 'a', 2]]);
    w.db.prepare("UPDATE mcp_request_steps SET params = ? WHERE request_id = ?").run(JSON.stringify({ at: 'a', to: 666 }), r.id);
    assert.deepEqual(code(await kim.post(`${B}/requests/${r.id}/confirm`, { digest: r.digest })), [409, 'digest']);
  });

  it('refuses locked and unknown functions and areas that are off, also hidden among harmless steps', async () => {
    await assert.rejects(w.propose(access, [['vpn', 'a', 2], ['own_limits', 'a', 2]]), { code: 'refused' });
    await assert.rejects(w.propose(access, [['mail', 'a', 2]]), { code: 'refused' });
    for (const id of ['nope', '__proto__', 'POST /mcp/resume', 'SET']) await assert.rejects(w.propose(access, [['vpn', 'a', 2], [id, 'a', 2]]), { code: 'unknown_function' });
    await assert.rejects(w.mcp.propose(access.id, { steps: [{ function: 'set', params: { at: 'a', to: 1, more: 1 } }], request_key: 'k'.repeat(10) }), { code: 'params' });
    await assert.rejects(w.mcp.propose(access.id, { steps: [{ function: 'set', params: { at: 'a' }, stage: 'alone' }], request_key: 'k'.repeat(10) }), { code: 'invalid' });
    assert.equal(w.store.list({}).length, 0);
  });

  it('one question makes the whole request wait', async () => {
    const r = await w.propose(access, [['vpn', 'a', 2], ['fixed', 'b', 2]]);
    await w.rest(r.id);
    assert.deepEqual([r.state, w.done.length], ['open', 0]);
  });

  it('what is about people or everybody never hides beside something else', async () => {
    for (const id of ['people', 'open']) {
      await assert.rejects(w.propose(access, [['vpn', 'a', 2], [id, 'b', 2]]), { code: 'apart' });
      assert.equal((await w.propose(access, [[id, 'a', 2], [id, 'b', 2]])).state, 'open');
    }
    const r = await w.propose(access, [['vpn', 'a', 5], ['set', 'b', 5]]);
    assert.deepEqual((await w.mcp.get(r.id, { userId: kim.id })).first, [2, 1]);
  });

  it('let through alone and stricter since: it does not run', async () => {
    setAreas({ devices: 'alone' });
    let open;
    const gate = new Promise((ok) => { open = ok; });
    w.hooks.apply = () => gate;
    const first = await w.propose(access, [['vpn', 'b', 9]]);
    const r = await w.propose(access, [['set', 'a', 2]]);
    assert.equal(r.stage, 'alone');
    w.db.prepare("UPDATE mcp_accesses SET areas = json_set(areas, '$.devices', 'ask') WHERE id = ?").run(access.id);
    open();
    assert.deepEqual([(await w.rest(first.id)).state, (await w.rest(r.id)).state, w.store.request(r.id).code, w.place.a], ['done', 'changed', 'stricter', 1]);
  });

  it('an area made stricter after the confirmation still counts', async () => {
    let open;
    w.hooks.apply = async () => { open(); delete w.hooks.apply; };
    const gate = new Promise((ok) => { open = ok; });
    const r = await w.propose(access, [['set', 'a', 2], ['set', 'b', 2]]);
    const going = w.approve(kim, r);
    await gate;
    w.db.prepare("UPDATE mcp_accesses SET areas = json_set(areas, '$.devices', 'off') WHERE id = ?").run(access.id);
    assert.equal((await going).status, 202);
    const end = await w.rest(r.id);
    assert.deepEqual([end.state, end.code, w.store.steps(r.id).map((s) => s.state)], ['canceled', 'refused', ['done', 'skipped']]);
  });

  it('a failure leaves a word about what is certain', async () => {
    w.hooks.apply = () => { throw new Error('geheim 123'); };
    const r = await w.propose(access, [['vpn', 'a', 2], ['vpn', 'b', 2]]);
    assert.deepEqual([(await w.rest(r.id)).state, w.store.steps(r.id).map((s) => [s.state, s.code])], ['failed', [['failed', 'failed'], ['skipped', null]]]);
    w.hooks.apply = () => { w.place.a = 5; throw new Error('halb'); };
    const q = await w.propose(access, [['vpn', 'a', 3]]);
    assert.deepEqual([(await w.rest(q.id)).state, w.store.steps(q.id)[0].state], ['needs_attention', 'attention']);
  });

  it('a secret is stored encrypted, shown nowhere and gone afterwards', async () => {
    const r = await w.propose(access, [['secret', 'a', 'Geheim-4711']]);
    const everything = async () => JSON.stringify([w.db.prepare('SELECT * FROM mcp_requests').all(), w.db.prepare('SELECT * FROM mcp_request_steps').all(), await w.mcp.get(r.id, { userId: kim.id }), w.db.prepare('SELECT * FROM activity_log').all()]);
    assert.ok(!(await everything()).includes('Geheim'));
    await w.approve(kim, r);
    assert.equal((await w.rest(r.id)).state, 'done');
    assert.equal(w.place.a, 'Geheim-4711');
    assert.equal(w.store.steps(r.id)[0].params, null);
    assert.ok(!(await everything()).includes('Geheim'));
  });
});

describe('the same again, too much, too late', () => {
  it('the same key or the same content gives the request there is', async () => {
    const key = 'gleicher-schluessel';
    const r = await w.propose(access, [['set', 'a', 2]], { request_key: key });
    assert.equal((await w.propose(access, [['set', 'a', 2]], { request_key: key })).id, r.id);
    assert.equal((await w.propose(access, [['set', 'a', 2]])).id, r.id);
    await assert.rejects(w.propose(access, [['set', 'a', 3]], { request_key: key }), { code: 'key_reused' });
    const done = await w.propose(access, [['vpn', 'b', 2]], { request_key: 'einmal-genuegt' });
    await w.rest(done.id);
    await w.propose(access, [['vpn', 'b', 2]], { request_key: 'einmal-genuegt' });
    await w.rest(done.id);
    assert.equal(w.done.length, 1, 'a repeated call does nothing again');
  });

  it('two calls with one key at the same time make one request', async () => {
    const [x, y] = await Promise.all([1, 2].map(() => w.propose(access, [['vpn', 'a', 2]], { request_key: 'zugleich-1' })));
    await w.rest(x.id);
    assert.deepEqual([x.id === y.id, w.done.length], [true, 1]);
  });

  it('five open ones, three rejections of the same', async () => {
    for (let i = 0; i < 5; i++) await w.propose(access, [['set', 'a', 10 + i]]);
    await assert.rejects(w.propose(access, [['set', 'a', 99]]), { code: 'too_many' });
    w.reset();
    for (let i = 0; i < 3; i++) await alex.post(`${B}/requests/${(await w.propose(access, [['set', 'a', 2]])).id}/reject`).expect(200);
    await assert.rejects(w.propose(access, [['set', 'a', 2]]), { code: 'paused' });
    // another content does not help, another target does
    await assert.rejects(w.propose(access, [['set', 'a', 3]]), { code: 'paused' });
    for (let i = 0; i < 2; i++) await alex.post(`${B}/requests/${(await w.propose(access, [['set', 'b', 20 + i]])).id}/reject`).expect(200);
    await assert.rejects(w.propose(access, [['fixed', 'b', 4]]), { code: 'paused' }, 'five in all');
    await w.propose(access, [['vpn', 'b', 4]]);
  });

  it('one notice at a time: the next when the first is decided', async () => {
    const waiting = () => w.db.prepare("SELECT collapse_key FROM notifications WHERE event_type = 'mcp_request_waiting' AND revoked_at IS NULL").all().map((n) => n.collapse_key);
    w.db.prepare('DELETE FROM notifications').run();
    const [x, y] = [await w.propose(access, [['set', 'a', 2]]), await w.propose(access, [['set', 'b', 2]])];
    assert.deepEqual(waiting(), [`mcp-request:${x.id}`]);
    await alex.post(`${B}/requests/${x.id}/reject`).expect(200);
    assert.deepEqual(waiting(), [`mcp-request:${y.id}`]);
  });

  it('is laid out anew after an update of the server', async () => {
    const r = await w.propose(access, [['set', 'a', 2]]);
    w.db.prepare("UPDATE mcp_requests SET catalog_version = '0.0.1/0' WHERE id = ?").run(r.id);
    await w.requests.settle();
    assert.deepEqual([w.store.request(r.id).state, w.store.request(r.id).code], ['canceled', 'updated']);
  });

  it('is over after 15 minutes', async () => {
    const r = await w.propose(access, [['set', 'a', 2]]);
    assert.equal(r.expires_at - r.created_at, 15 * 60000);
    const late = r.expires_at;
    w.requests.tidy(late - 1);
    assert.equal(w.store.request(r.id).state, 'open');
    w.requests.tidy(late);
    assert.equal(w.store.request(r.id).state, 'expired');
    assert.deepEqual(code(await kim.post(`${B}/requests/${r.id}/confirm`, { digest: r.digest })), [409, 'expired']);
  });
});

describe('emergency stop, restart, backup', () => {
  it('stops from anywhere, lifts only with a passkey and not from that computer', async () => {
    const r = await w.propose(access, [['set', 'a', 2]]);
    const o = (await alex.post(`${B}/stop`, {}, HOME).expect(200)).body;
    assert.equal(o.stopped.by, 'Name alex');
    assert.deepEqual([w.store.request(r.id).state, w.store.request(r.id).code], ['canceled', 'stopped']);
    await assert.rejects(w.propose(access, [['vpn', 'a', 2]]), { code: 'stopped' });
    assert.deepEqual(code(await kim.post(`${B}/resume`)), [403, 'confirm_required']);
    assert.deepEqual(code(await kim.post(`${B}/resume/confirm`, {}, HOME)), [403, 'same_computer']);
    assert.equal((await kim.confirmed('post', `${B}/resume`, `${B}/resume/confirm`, {})).body.stopped, null);
    assert.deepEqual(code(await kim.post(`${B}/resume/confirm`)), [409, 'not_stopped']);
  });

  it('a stop while a step runs lets it finish and nothing after it', async () => {
    w.hooks.apply = () => { delete w.hooks.apply; w.mcp.stopAll({ userId: alex.id }); };
    const r = await w.propose(access, [['vpn', 'a', 2], ['vpn', 'b', 2]]);
    assert.deepEqual([(await w.rest(r.id)).code, w.store.steps(r.id).map((s) => s.state)], ['stopped', ['done', 'skipped']]);
  });

  it('a damaged stop still stops', async () => {
    require('../src/services/settings').set('mcp.stopped', '{');
    await assert.rejects(w.propose(access, [['vpn', 'a', 2]]), { code: 'stopped' });
  });

  it('after a restart nothing runs again: it looks at what is', async () => {
    let to = 10;
    const make = async (at, state, step) => {
      const r = await w.propose(access, [['set', at, to += 1], ['set', at === 'a' ? 'b' : 'a', to += 1]]);
      w.db.prepare('UPDATE mcp_requests SET state = ? WHERE id = ?').run(state, r.id);
      if (step) w.db.prepare("UPDATE mcp_request_steps SET state = 'running' WHERE request_id = ? AND n = 1").run(r.id);
      return r.id;
    };
    const begun = await make('a', 'approved');
    const untouched = await make('a', 'running', true);
    const half = await make('b', 'running', true);
    w.place.b = 2;
    await w.requests.settle();
    const s = (id) => [w.store.request(id).state, w.store.request(id).code];
    assert.deepEqual([s(begun), s(untouched), s(half), w.done.length], [['canceled', 'restart'], ['failed', 'restart'], ['needs_attention', 'restart'], 0]);
  });

  it('a restored backup leaves every access off and nothing open; the stop stays', async () => {
    const r = await w.propose(access, [['set', 'a', 2]]);
    w.mcp.stopAll({ userId: alex.id });
    w.db.prepare("UPDATE mcp_requests SET state = 'open' WHERE id = ?").run(r.id);
    const done = w.mcp.beforeRestore();
    require('../src/services/settings').set('mcp.stopped', '');
    done();
    assert.equal(w.store.access(access.id).enabled, 0);
    assert.equal(w.store.request(r.id).state, 'canceled');
    assert.ok(w.mcp.overview(kim.id).stopped);
  });
});

describe('the notice', () => {
  // the backup above changed what the access stands on
  before(async () => { w.mcp.removeAccess(access.id, { userId: alex.id }); access = await w.access(kim, pc); });

  it('arrives whatever is switched off; in quiet hours without a sound', async () => {
    const phone = require('../src/services/tokens').create({ name: 'Handy', scopes: ['client'], userId: kim.id }).token.id;
    const theirs = require('../src/services/tokens').create({ name: 'Handy 2', scopes: ['client'], userId: alex.id }).token.id;
    for (const id of [phone, theirs]) w.db.prepare("INSERT INTO notify_device_prefs (token_id, enabled, topics) VALUES (?, 1, '[]')").run(id);
    const to = async () => {
      w.db.prepare('DELETE FROM notifications').run(); w.db.prepare('DELETE FROM mcp_requests').run();
      await w.propose(access, [['set', 'a', 2]]);
      return w.db.prepare('SELECT token_id, silent FROM notification_deliveries').all().map((d) => [d.token_id, d.silent]);
    };
    assert.deepEqual(await to(), [[phone, 0]]);
    w.db.prepare("UPDATE notify_device_prefs SET enabled = 0, topics = ? WHERE token_id = ?").run(JSON.stringify(['admin_notice', 'system', 'security']), phone);
    for (const topic of ['admin_notice', 'system']) w.db.prepare('INSERT INTO notify_subscriptions (user_id, topic, enabled) VALUES (?, ?, 0)').run(kim.id, topic);
    require('../src/services/notify/rules').list();
    w.db.prepare('UPDATE notify_rules SET enabled = 0, ch_app = 0').run();
    const set = (v) => require('../src/services/notify/config').set({ enabled: v });
    set(false);
    try { assert.deepEqual(await to(), [[phone, 0]]); } finally { set(true); }
    w.db.prepare("INSERT INTO notify_user_prefs (user_id, quiet_from, quiet_to, tz) VALUES (?, ?, ?, 'UTC')").run(kim.id, ...[-1, 1].map((h) => new Date(Date.now() + h * 3600000).toISOString().slice(11, 16)));
    assert.deepEqual(await to(), [[phone, 1]]);
    // nobody can set a rule for it, because there is none
    assert.ok(!require('../src/services/notify/rules').list().some((r) => /mcp/.test(r.event_id)));
  });

  it('tells the person when an access is switched on or goes off by itself, beside an open request', async () => {
    const seen = () => w.db.prepare("SELECT event_type, target FROM notifications WHERE event_type LIKE 'mcp_%' ORDER BY id").all().map((n) => [n.event_type, JSON.parse(n.target).users[0]]);
    const ida = await w.person('ida');
    const box = w.peer('regal', '10.8.0.49');
    w.db.prepare('DELETE FROM notifications').run();
    const a = await w.access(ida, box, 'ida');
    await w.propose(a, [['set', 'a', 2]]);
    w.db.prepare("UPDATE peers SET allowed_ips = '10.8.0.59/32' WHERE id = ?").run(box);
    w.requests.tidy();
    assert.deepEqual(seen(), [['mcp_access_on', ida.id], ['mcp_request_waiting', ida.id], ['mcp_access_off', ida.id]]);
  });

  it('a new passkey: says from when on it counts for Claude; „that was not me“ takes it away again', async () => {
    const { SoftAuthenticator } = require('./helpers/softWebauthn');
    const add = async (who) => {
      const o = (await who.post('/api/v1/profile/passkeys/register/options', { confirm: { password: PASSWORD } }).expect(200)).body.data;
      return (await who.post('/api/v1/profile/passkeys/register', { name: 'Fremd', response: new SoftAuthenticator().create(o).response }).expect(200)).body.data;
    };
    const last = (id) => w.db.prepare("SELECT * FROM notifications WHERE event_type LIKE 'mcp_factor_%' AND target LIKE ? ORDER BY id DESC LIMIT 1").get(`%[${id}]%`);
    const mia = await w.person('mia');
    await add(mia);
    assert.equal(last(mia.id), undefined, 'without an access it means nothing for Claude');
    const vera = await w.person('vera');
    await w.access(vera, w.peer('truhe2', '10.8.0.51'), 'vera');
    const key = await add(vera);
    const n = last(vera.id);
    assert.equal(n.event_type, 'mcp_factor_new_passkey');
    const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long' }).format(new Date(Date.now() + 7 * 86400000));
    assert.ok(n.body.includes(day), n.body);
    for (const word of ['vera', 'Fremd', 'truhe']) assert.ok(!`${n.title} ${n.body}`.includes(word));
    assert.deepEqual(JSON.parse(n.data).actions.map((a) => [a.id, a.type]), [['mcp_factor_not_me', 'callback'], ['mcp_factor_look', 'open_portal']]);
    // nobody else, no other button, no other notice
    assert.equal(w.mcp.onAck([{ user_id: alex.id, notification_id: n.id }], 'mcp_factor_not_me', vera.id), 0);
    assert.equal(w.mcp.onAck([{ user_id: vera.id, notification_id: n.id }], 'mcp_request_reject', vera.id), 0);
    const fake = Number(w.db.prepare("INSERT INTO notifications (source, event_id, event_type, collapse_key, title, body, topic, priority, created_at) SELECT 'plugin:x', event_id, event_type, collapse_key, title, body, topic, priority, created_at FROM notifications WHERE id = ?").run(n.id).lastInsertRowid);
    assert.equal(w.mcp.onAck([{ user_id: vera.id, notification_id: fake }], 'mcp_factor_not_me', vera.id), 0);
    assert.equal(w.mcp.overview(vera.id).stopped, null);
    assert.equal(w.mcp.onAck([{ user_id: vera.id, notification_id: n.id }], 'mcp_factor_not_me', vera.id), 1);
    assert.deepEqual(w.db.prepare('SELECT name FROM admin_passkeys WHERE user_id = ?').all(vera.id).map((p) => p.name), ['Handy'], 'only the new one');
    assert.ok(w.mcp.overview(vera.id).stopped);
    assert.equal((await vera.get(B)).status, 401, 'signed out');
    assert.equal((await kim.get(B)).status, 200, 'only she');
    assert.ok(key.id);
  });

  it('… but never what nobody was told about, nor something of another person', async () => {
    const factors = require('../src/services/mcp/factors');
    const ella = await w.person('ella');
    const count = (id) => w.db.prepare('SELECT COUNT(*) AS n FROM admin_passkeys WHERE user_id = ?').get(id).n;
    const own = w.db.prepare('SELECT id FROM admin_passkeys WHERE user_id = ?').get(ella.id).id;
    const kims = w.db.prepare('SELECT id FROM admin_passkeys WHERE user_id = ?').get(kim.id).id;
    for (const bad of [`mcp-factor:passkey:${own}`, `mcp-factor:passkey:${kims}`, null, '', 'mcp-factor:', 'mcp-factor:passkey:1 OR 1', `x mcp-factor:passkey:${own}`]) assert.equal(factors.notMe(ella.id, bad), false);
    assert.deepEqual([count(ella.id), count(kim.id)], [1, 1]);
    assert.equal(w.mcp.overview(ella.id).stopped, null);
  });

  it('goes only to the person, names nothing; it can be looked at and rejected, never approved', async () => {
    const r = await w.propose(access, [['set', 'a', 2]], { reason: 'werkstatt.example.com' });
    const n = w.db.prepare("SELECT * FROM notifications WHERE event_type = 'mcp_request_waiting' ORDER BY id DESC LIMIT 1").get();
    assert.deepEqual(JSON.parse(n.target), { users: [kim.id] });
    assert.equal(n.collapse_key, `mcp-request:${r.id}`);
    for (const word of ['werkstatt', 'example', 'demo', 'kim']) assert.ok(!`${n.title} ${n.body}`.includes(word), word);
    assert.deepEqual(JSON.parse(n.data).actions.map((a) => [a.id, a.type, a.target]), [['mcp_request_view', 'open_portal', `/portal/claude/${r.id}`], ['mcp_request_reject', 'callback', undefined]]);
    const other = [{ user_id: alex.id, notification_id: n.id }];
    assert.equal(w.mcp.onAck(other, 'mcp_request_reject', kim.id), 0);
    assert.equal(w.mcp.onAck([{ user_id: kim.id, notification_id: n.id }], 'approve', kim.id), 0);
    assert.equal(w.mcp.onAck([{ user_id: kim.id, notification_id: n.id }], 'mcp_request_reject', kim.id), 1);
    assert.deepEqual([w.store.request(r.id).state, w.store.request(r.id).via], ['rejected', 'notification']);
    assert.ok(w.db.prepare('SELECT revoked_at FROM notifications WHERE id = ?').get(n.id).revoked_at);
  });
});

// the last one: the accounts are others afterwards
describe('a whole backup put in', () => {
  it('holds nothing of the access and leaves it off, also when everybody and every computer is back', async () => {
    const backup = require('../src/services/backup');
    const nora = await w.person('nora');
    const box = w.peer('regal2', '10.8.0.52');
    const a = await w.access(nora, box, 'nora');
    const r = await w.propose(a, [['set', 'a', 2]]);
    const file = await backup.createBackup();
    assert.ok(!/mcp_|"nora","enabled"|req_[0-9a-f]{24}/.test(JSON.stringify(file)));
    await backup.restoreBackup(file);
    assert.equal(w.store.access(a.id).enabled, 0);
    assert.deepEqual([w.store.request(r.id).state, w.store.request(r.id).code], ['canceled', 'restored']);
    await assert.rejects(w.propose(a, [['vpn', 'a', 2]]), { code: 'no_access' });
    assert.equal(w.place.a, 1);
  });
});
