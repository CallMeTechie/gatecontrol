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
  w.db.prepare('UPDATE mcp_accesses SET enabled = 1, revoked_at = NULL, areas = ? WHERE id = ?').run(JSON.stringify(require('../src/services/mcp/stage').defaults()), access.id);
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
    const set = (sql, ...a) => w.db.prepare(sql).run(...a);
    const problem = () => w.mcp.overview(kim.id).accesses.find((a) => a.id === access.id).problem;
    assert.equal(problem(), null);
    for (const [off, on, why] of [
      ["UPDATE users SET enabled = 0 WHERE username = 'kim'", "UPDATE users SET enabled = 1 WHERE username = 'kim'", 'owner'],
      ["UPDATE users SET role = 'user' WHERE username = 'kim'", "UPDATE users SET role = 'admin' WHERE username = 'kim'", 'owner'],
      [`UPDATE peers SET enabled = 0 WHERE id = ${pc}`, `UPDATE peers SET enabled = 1 WHERE id = ${pc}`, 'computer'],
      [`UPDATE peers SET user_id = ${alex.id} WHERE id = ${pc}`, `UPDATE peers SET user_id = NULL WHERE id = ${pc}`, 'computer'],
      [`UPDATE api_tokens SET device_role = 'household' WHERE peer_id = ${pc}`, `UPDATE api_tokens SET device_role = 'personal' WHERE peer_id = ${pc}`, 'computer'],
    ]) {
      set(off);
      assert.equal(problem(), why, off);
      await assert.rejects(w.propose(access, [['set', 'a', 2]]), { code: 'no_access' });
      set(on);
    }
    const license = require('../src/services/license');
    license._overrideForTest({ api_tokens: false });
    assert.equal(problem(), 'license');
    license._overrideForTest({ api_tokens: true });
  });

  it('goes off when somebody else changes how its person signs in', async () => {
    const users = require('../src/services/users');
    const on = () => w.store.access(access.id).enabled === 1;
    const again = () => w.db.prepare('UPDATE mcp_accesses SET enabled = 1 WHERE id = ?').run(access.id);
    await users.setPassword(kim.id, 'NewPass1234!x', { actorId: kim.id });
    assert.ok(on(), 'her own change');
    await users.setPassword(kim.id, 'NewPass1234!y', { actorId: alex.id });
    assert.ok(!on(), 'password'); again();
    await users.update(kim.id, { email: 'neu@example.com' }, { actorId: alex.id });
    assert.ok(!on(), 'e-mail address'); again();
    await users.update(kim.id, { email: 'neu@example.com', displayName: 'Kim' }, { actorId: alex.id });
    assert.ok(on(), 'the same address again');
    require('../src/services/adminTwoFactor').resetByAdmin(kim.id, alex.id, null);
    assert.ok(!on(), '2FA'); again();
    await require('../src/utils/actor').run({ kind: 'claude', accessId: access.id, requestId: 'x', step: 1, approvedBy: 'Kim' }, () => users.setPassword(kim.id, 'NewPass1234!z', { actorId: kim.id }));
    assert.ok(!on(), 'Claude itself, in her name'); again();
    const other = await w.person('dritte');
    const key = w.db.prepare('SELECT id FROM admin_passkeys WHERE user_id = ?').get(other.id).id;
    const theirs = await w.access(other, w.peer('drei', '10.8.0.43'));
    require('../src/services/adminPasskeys').remove(other.id, key, null, { byAdmin: true });
    assert.equal(w.store.access(theirs.id).enabled, 0, 'passkey');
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
    const r = await w.propose(access, [['open', 'a', 2], ['set', 'b', 3]], { reason: 'Für den\u202e Kunden\n<b>' });
    assert.deepEqual([r.state, r.reason, w.done.length], ['open', 'Für den Kunden <b>', 0]);
    const seen = (await kim.get(`${B}/requests/${r.id}`).expect(200)).body.request;
    assert.deepEqual([seen.can.approve, seen.steps.length], [true, 2]);
    assert.equal((await w.approve(kim, seen)).status, 202);
    assert.deepEqual([(await w.rest(r.id)).state, w.done], ['done', [['open', 'a', 2], ['set', 'b', 3]]]);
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
    const r = await w.propose(access, [['set', 'a', 2]]);
    const at = `${B}/requests/${r.id}`;
    const c = (await kim.post(`${at}/confirm`, { digest: r.digest }).expect(200)).body;
    w.db.prepare("UPDATE admin_passkeys SET created_at = datetime('now') WHERE user_id = ?").run(kim.id);
    try {
      assert.deepEqual(code(await kim.post(`${at}/approve`, { digest: r.digest, confirmation: { password: PASSWORD, passkey: kim.key.get(c.passkeyOptions) } })), [409, 'confirm_unavailable']);
      assert.deepEqual(code(await kim.post(`${at}/confirm`, { digest: r.digest })), [409, 'confirm_unavailable']);
    } finally { w.db.prepare("UPDATE admin_passkeys SET created_at = datetime('now', '-2 days') WHERE user_id = ?").run(kim.id); }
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
    const r = await w.propose(access, [['vpn', 'a', 2], ['people', 'b', 2]]);
    await w.rest(r.id);
    assert.deepEqual([r.state, w.done.length], ['open', 0]);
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
    const everything = () => JSON.stringify([w.db.prepare('SELECT * FROM mcp_requests').all(), w.db.prepare('SELECT * FROM mcp_request_steps').all(), w.mcp.get(r.id, { userId: kim.id }), w.db.prepare('SELECT * FROM activity_log').all()]);
    assert.ok(!everything().includes('4711'));
    await w.approve(kim, r);
    assert.equal((await w.rest(r.id)).state, 'done');
    assert.equal(w.place.a, 'Geheim-4711');
    assert.equal(w.store.steps(r.id)[0].params, null);
    assert.ok(!everything().includes('4711'));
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
    await w.propose(access, [['set', 'a', 3]]);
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
      const r = await w.propose(access, [['set', at, to += 1], ['set', at, to += 1]]);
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
  it('goes only to the person, names nothing, has one button and that one rejects', async () => {
    const r = await w.propose(access, [['set', 'a', 2]], { reason: 'werkstatt.example.com' });
    const n = w.db.prepare("SELECT * FROM notifications WHERE event_type = 'mcp_request_waiting' ORDER BY id DESC LIMIT 1").get();
    assert.deepEqual(JSON.parse(n.target), { users: [kim.id] });
    assert.equal(n.collapse_key, `mcp-request:${r.id}`);
    for (const word of ['werkstatt', 'example', 'demo', 'kim']) assert.ok(!`${n.title} ${n.body}`.includes(word), word);
    assert.deepEqual(JSON.parse(n.data).actions.map((a) => [a.id, a.type]), [['mcp_request_reject', 'callback']]);
    const other = [{ user_id: alex.id, notification_id: n.id }];
    assert.equal(w.mcp.onAck(other, 'mcp_request_reject', kim.id), 0);
    assert.equal(w.mcp.onAck([{ user_id: kim.id, notification_id: n.id }], 'approve', kim.id), 0);
    assert.equal(w.mcp.onAck([{ user_id: kim.id, notification_id: n.id }], 'mcp_request_reject', kim.id), 1);
    assert.deepEqual([w.store.request(r.id).state, w.store.request(r.id).via], ['rejected', 'notification']);
    assert.ok(w.db.prepare('SELECT revoked_at FROM notifications WHERE id = ?').get(n.id).revoked_at);
  });
});
