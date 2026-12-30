'use strict';

// A new passkey or 2FA app of a person with an access for Claude Code (docs/feature-mcp.md „Welcher Faktor zählt“): the
// person hears of it whatever an open session does in between, what counts is offered, and „Das war ich nicht“ only takes
// away. Also: what an access stands on, and that a request runs exactly as it was shown.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world, PASSWORD } = require('./helpers/mcp');
const { SoftAuthenticator } = require('./helpers/softWebauthn');

const B = '/api/v1/mcp';
const HOUR = 3600000;
const DAY = 24 * HOUR;
let w, factors, reauth, tokens, email, mails, no = 60;
before(async () => {
  w = await world();
  factors = require('../src/services/mcp/factors');
  reauth = require('../src/services/reauth');
  tokens = require('../src/services/tokens');
  email = require('../src/services/email');
});
after(() => w.teardown());
beforeEach((t) => {
  require('../src/services/settings').set('mcp.stopped', '');
  reauth._resetForTest();
  mails = [];
  t.mock.method(email, 'isSmtpConfigured', () => true);
  t.mock.method(email, 'sendMail', async (m) => { mails.push(m); return {}; });
});

/** A person with an access, an old passkey, a phone and an address. */
async function someone(name) {
  const p = await w.person(name);
  w.db.prepare('UPDATE users SET email = ? WHERE id = ?').run(`${name}@example.com`, p.id);
  w.db.prepare("UPDATE mcp_marks SET old_email = NULL, email_changed_at = NULL WHERE kind = 'user' AND ref = ?").run(p.id);
  p.phone = tokens.create({ name: `phone ${name}`, scopes: ['client'], userId: p.id }).token.id;
  w.db.prepare("INSERT INTO notify_device_prefs (token_id, enabled, topics) VALUES (?, 1, '[]')").run(p.phone);
  no += 1;
  p.access = await w.access(p, w.peer(`box-${name}`, `10.8.0.${no}`), 'demo');
  w.db.prepare('DELETE FROM notifications').run();
  p.add = async () => {
    const key = new SoftAuthenticator();
    const o = (await p.post('/api/v1/profile/passkeys/register/options', { confirm: { password: PASSWORD } }).expect(200)).body.data;
    await p.post('/api/v1/profile/passkeys/register', { name: 'Neu', response: key.create(o).response }).expect(200);
    p.neu = w.db.prepare("SELECT id, created_at FROM admin_passkeys WHERE user_id = ? AND name = 'Neu' ORDER BY id DESC").get(p.id);
    return key;
  };
  p.notes = () => w.db.prepare("SELECT * FROM notifications WHERE event_type LIKE 'mcp_factor_%' AND target LIKE ? ORDER BY id").all(`%[${p.id}]%`);
  p.press = (n) => w.mcp.onAck([{ user_id: p.id, notification_id: n.id }], 'mcp_factor_not_me', p.id);
  return p;
}
/** The mails to addresses that begin so. */
const sent = async (name) => { await new Promise((r) => setImmediate(r)); return mails.splice(0).filter((m) => m.to.startsWith(name)); };
const totpOf = (id, ago) => w.db.prepare("UPDATE users SET totp_enabled = 1, totp_confirmed_at = datetime('now', ?) WHERE id = ?").run(ago, id);

describe('the word about a new factor', () => {
  it('is not read before the device itself has read it, whatever the open session or another device says', async () => {
    const store = require('../src/services/notify/store');
    const hub = require('../src/services/notify/hub');
    const p = await someone('ada');
    const second = tokens.create({ name: 'tablet', scopes: ['client'], userId: p.id }).token.id;
    w.db.prepare("INSERT INTO notify_device_prefs (token_id, enabled, topics) VALUES (?, 1, '[]')").run(second);
    await p.add();
    const [n] = p.notes();
    const state = (t) => w.db.prepare('SELECT state FROM notification_deliveries WHERE notification_id = ? AND token_id = ?').get(n.id, t).state;
    for (const body of [{ all: true }, { ids: [n.id] }]) await p.post('/api/v1/me/notify/read', body).expect(200);
    assert.deepEqual([state(p.phone), state(second)], ['queued', 'queued']);
    assert.ok(store.pendingForToken(p.phone).some((d) => d.notification_id === n.id));
    const told = [];
    const stream = require('../src/services/notify/stream');
    const { list, writeEvent } = stream;
    stream.list = () => [{ userId: p.id, tokenId: p.phone }];
    stream.writeEvent = (c, ev, d) => { told.push([ev, d]); return true; };
    try {
      const seq = w.db.prepare('SELECT seq FROM notification_deliveries WHERE notification_id = ? AND token_id = ?').get(n.id, second).seq;
      hub.onAck(second, p.id, store.ack(second, [seq], 'read', null), 'read');
    } finally { Object.assign(stream, { list, writeEvent }); }
    assert.deepEqual([state(p.phone), state(second), told], ['queued', 'read', []]);
    // every other notice goes on as before
    const other = hub.sendTest({ userId: p.id });
    await p.post('/api/v1/me/notify/read', { all: true }).expect(200);
    assert.equal(w.db.prepare('SELECT state FROM notification_deliveries WHERE notification_id = ? AND token_id = ?').get(other.id, p.phone).state, 'read');
  });

  it('comes again after a day and on the day before it counts, also by mail', async () => {
    const p = await someone('bea');
    await p.add();
    const t0 = Date.now();
    const m = await sent('bea');
    assert.deepEqual(m.map((x) => x.to), ['bea@example.com']);
    assert.ok(!/bea|box-|Neu\b|https?:/.test(`${m[0].subject} ${m[0].text}`), 'names nothing');
    const at = async (ms) => { factors.watch(t0 + ms); return [p.notes().length, (await sent('bea')).length]; };
    assert.deepEqual(await at(HOUR), [1, 0]);
    assert.deepEqual(await at(25 * HOUR), [2, 1]);
    assert.deepEqual(await at(3 * DAY), [2, 0]);
    assert.deepEqual(await at(6 * DAY + HOUR), [3, 1]);
    assert.deepEqual(await at(6 * DAY + 5 * HOUR), [3, 0]);
    assert.deepEqual(await at(8 * DAY), [3, 0]);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM mcp_factors WHERE user_id = ?').get(p.id).n, 1, 'a late press still finds it');
    factors.watch(t0 + 38 * DAY);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM mcp_factors WHERE user_id = ?').get(p.id).n, 0, 'over');
  });

  it('comes at once when a device of the person disappears meanwhile', async () => {
    const p = await someone('cora');
    await p.add();
    await sent('');
    tokens.revoke(p.phone, null);
    factors.watch();
    assert.deepEqual([(await sent('cora')).length, p.notes().length], [1, 2]);
    factors.watch();
    assert.equal((await sent('cora')).length, 0);
  });

  it('goes to the address of before as well, changed before or after', async () => {
    const p = await someone('dora');
    const move = (to) => w.db.prepare('UPDATE users SET email = ? WHERE id = ?').run(to, p.id);
    move('thief1@example.com');
    move('thief2@example.com');
    await p.add();
    assert.deepEqual((await sent('')).map((m) => m.to).sort(), ['dora@example.com', 'thief2@example.com']);
    const q = await someone('emma');
    await q.add();
    await sent('');
    w.db.prepare('UPDATE users SET email = NULL WHERE id = ?').run(q.id);
    factors.watch(Date.now() + 25 * HOUR);
    assert.deepEqual((await sent('emma')).map((m) => m.to), ['emma@example.com']);
    // not kept longer than needed
    w.store.prune(Date.now() + 15 * DAY);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM mcp_marks WHERE old_email IS NOT NULL').get().n, 0);
  });

  it('also when the factor was there before the access, or came past the profile', async () => {
    const p = await someone('fina');
    w.db.prepare("INSERT INTO admin_passkeys (user_id, credential_id, public_key, name, created_at) VALUES (?, 'x', 'y', 'Neu', datetime('now', '-2 days'))").run(p.id);
    factors.watch();
    assert.deepEqual([p.notes().length, (await sent('fina')).length], [1, 1]);
    factors.watch();
    assert.equal(p.notes().length, 1);
  });

  it('has a limit, but never for the first word', async () => {
    const p = await someone('pia');
    await p.add();
    assert.equal((await sent('pia')).length, 1);
    let phone = p.phone;
    let n = 0;
    for (let i = 0; i < 8; i++) {
      tokens.revoke(phone, null);
      phone = tokens.create({ name: `phone ${i}`, scopes: ['client'], userId: p.id }).token.id;
      w.db.prepare("INSERT INTO notify_device_prefs (token_id, enabled, topics) VALUES (?, 1, '[]')").run(phone);
      factors.watch();
      n += (await sent('pia')).length;
    }
    assert.equal(n, 3, 'three times for a device that is gone');
    for (let i = 0; i < 4; i++) { await p.add(); assert.equal((await sent('pia')).length, 1, 'the first word'); }
    // the reminders of all of them on one day
    factors.watch(Date.now() + 25 * HOUR);
    assert.equal((await sent('pia')).length, 5);
    factors._mailsForTest(p.id, 6);
    factors.watch(Date.now() + 6 * DAY + HOUR);
    assert.equal((await sent('pia')).length, 0);
    assert.ok(p.notes().length > 10, 'the devices hear of it all the same');
  });

  it('a mail server that does not answer changes nothing', async (t) => {
    const p = await someone('gela');
    t.mock.method(email, 'sendMail', async () => { throw new Error('no'); });
    await p.add();
    await sent('');
    assert.equal(p.notes().length, 1);
  });
});

describe('what counts is offered', () => {
  it('an old 2FA app goes on while the new passkey is too young, and the page says so', async () => {
    const p = await someone('hanna');
    w.db.prepare('DELETE FROM admin_passkeys WHERE user_id = ?').run(p.id);
    totpOf(p.id, '-30 days');
    const key = await p.add();
    const ok = (k, s) => factors.counts(p.id, k, s);
    for (const [days, methods, method] of [[0.5, [false, true], 'totp'], [2, [false, true], 'totp'], [6, [false, true], 'totp'], [8, [true, false], 'passkey']]) {
      w.db.prepare('UPDATE admin_passkeys SET created_at = ? WHERE id = ?').run(new Date(Date.now() - days * DAY).toISOString(), p.neu.id);
      const v = (await p.get(B).expect(200)).body.factor;
      assert.deepEqual([v.ready, v.method, v.young.length], [true, method, days < 7 ? 1 : 0], `${days} days`);
      const c = (await p.post(`${B}/accesses/confirm`, { peerId: p.access.peerId, account: 'other' }).expect(200)).body;
      assert.deepEqual([c.methods.passkey, c.methods.totp, !!c.passkeyOptions], [...methods, methods[0]], `${days} days`);
      const b = await reauth.begin(p.id, 'x', { factor: ok });
      const two = require('../src/services/adminTwoFactor');
      const { verifyCode } = two;
      two.verifyCode = (id, given) => given === '123456';
      let r;
      try { r = await reauth.finish(b.id, p.id, 'x', method === 'totp' ? { code: '123456' } : { passkey: key.get(b.passkeyOptions) }); } finally { two.verifyCode = verifyCode; }
      assert.equal(r.method, method, `${days} days`);
    }
  });
});

describe('„Das war ich nicht“', () => {
  it('works once, and only while the notice is about something', async () => {
    const p = await someone('ina');
    await p.add();
    const [n] = p.notes();
    assert.equal(p.press(n), 1);
    assert.deepEqual(w.db.prepare('SELECT name FROM admin_passkeys WHERE user_id = ?').all(p.id).map((x) => x.name), ['Handy']);
    require('../src/services/settings').set('mcp.stopped', '');
    assert.equal(p.press(n), 0);
    assert.equal(w.mcp.overview(p.id).stopped, null);
    factors.watch(Date.now() + 25 * HOUR);
    assert.equal(p.notes().length, 1, 'no reminder after it');
  });

  it('too late to take the factor away it still stops and signs out, once, and says what is left to do', async () => {
    const q = await someone('jana');
    await q.add();
    const [late] = q.notes();
    assert.ok(Date.parse(late.expires_at) > Date.now() + 30 * DAY, 'somebody away for a week still gets it');
    w.db.prepare("UPDATE admin_passkeys SET created_at = datetime('now', '-8 days') WHERE id = ?").run(q.neu.id);
    w.db.prepare('UPDATE mcp_factors SET counts_at = ?, since = ? WHERE user_id = ?').run(Date.now() - DAY, factors.list(q.id).find((f) => f.ref === q.neu.id).since, q.id);
    factors.watch();
    assert.equal(q.press(late), 1);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM admin_passkeys WHERE user_id = ?').get(q.id).n, 2, 'it stays');
    assert.ok(w.mcp.overview(q.id).stopped);
    assert.equal((await q.get(B)).status, 401);
    const n = q.notes().pop();
    assert.deepEqual([n.event_type, JSON.parse(n.data).actions.map((a) => a.id)], ['mcp_factor_stays', ['mcp_factor_look']]);
    require('../src/services/settings').set('mcp.stopped', '');
    assert.equal(q.press(late), 0);
    assert.equal(q.press(n), 0);
    // a month later there is nothing left to press
    const r = await someone('ruth');
    await r.add();
    w.db.prepare('UPDATE mcp_factors SET counts_at = ? WHERE user_id = ?').run(Date.now() - 31 * DAY, r.id);
    assert.equal(r.press(r.notes()[0]), 0);
  });

  it('never takes the only factor: it stays for signing in and never counts for Claude', async () => {
    const p = await someone('karla');
    const key = await p.add();
    w.db.prepare("DELETE FROM admin_passkeys WHERE user_id = ? AND name = 'Handy'").run(p.id);
    assert.equal(p.press(p.notes()[0]), 1);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM admin_passkeys WHERE user_id = ?').get(p.id).n, 1);
    assert.ok(w.mcp.overview(p.id).stopped);
    assert.equal((await p.get(B)).status, 401, 'signed out');
    w.db.prepare("UPDATE admin_passkeys SET created_at = datetime(created_at) WHERE user_id = ?").run(p.id);
    const later = Date.now() + 30 * DAY;
    assert.deepEqual(factors.list(p.id, later).map((f) => [f.blocked, f.from]), [[true, null]]);
    const v = factors.view(p.id, later);
    assert.deepEqual([v.ready, v.method, v.young, v.blocked.map((f) => f.name)], [false, null, [], ['Neu']]);
    assert.equal(factors.counts(p.id, 'passkey', factors.list(p.id)[0].since, later), false);
    factors.watch(later);
    assert.equal(factors.list(p.id, later)[0].blocked, true, 'stays');
    // a ticket from before does not help
    const t = await reauth.begin(p.id, 'x', { factor: true });
    assert.ok(t.id && key);
  });

  it('with a blocked factor alone nothing is confirmed, and the text says why', async () => {
    const p = await someone('lena');
    const key = await p.add();
    const id = w.db.prepare("SELECT id FROM admin_passkeys WHERE user_id = ? AND name = 'Handy'").get(p.id).id;
    w.db.prepare("UPDATE admin_passkeys SET created_at = datetime('now', '-9 days') WHERE id = ?").run(p.neu.id);
    const since = factors.list(p.id).find((f) => f.ref === p.neu.id).since;
    w.db.prepare('UPDATE mcp_factors SET blocked = 1, since = ? WHERE user_id = ?').run(since, p.id);
    const body = { peerId: p.access.peerId, account: 'other' };
    const c = (await p.post(`${B}/accesses/confirm`, body).expect(200)).body;
    const r = await p.post(`${B}/accesses`, { ...body, confirmation: { passkey: key.get(c.passkeyOptions) } });
    assert.deepEqual([r.status, r.body.code], [403, 'factor_blocked']);
    w.db.prepare('DELETE FROM admin_passkeys WHERE id = ?').run(id);
    const s = await p.post(`${B}/accesses/confirm`, body);
    assert.deepEqual([s.status, s.body.code], [403, 'factor_blocked']);
    assert.ok(s.body.error.length > 20 && !/mcp\.err/.test(s.body.error));
    // it stays blocked when a backup is put in
    const done = w.mcp.beforeRestore();
    w.db.prepare('DELETE FROM mcp_factors').run();
    done();
    assert.equal(factors.list(p.id).find((f) => f.ref === p.neu.id).blocked, true);
    // … also when the person has another name in it, and the passkey another number and another day
    const again = w.mcp.beforeRestore();
    w.db.prepare('DELETE FROM mcp_factors').run();
    w.db.prepare("UPDATE users SET username = 'lena2' WHERE id = ?").run(p.id);
    w.db.prepare("UPDATE admin_passkeys SET id = 9000, created_at = datetime('now', '-20 days') WHERE id = ?").run(p.neu.id);
    again();
    assert.equal(factors.list(p.id).find((f) => f.ref === 9000).blocked, true);
  });
});

describe('what an access stands on', () => {
  it('every trigger is there after all migrations', () => {
    const there = w.db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'mcp_mark_%' ORDER BY name").all().map((t) => `${t.tbl_name}: ${t.name}`);
    // a migration that builds one of these tables anew has to put them back (migration 185)
    assert.deepEqual(there, ['admin_passkeys: mcp_mark_passkey_gone', 'admin_passkeys: mcp_mark_passkey_new', 'peers: mcp_mark_peer', 'api_tokens: mcp_mark_token_from', 'api_tokens: mcp_mark_token_gone', 'api_tokens: mcp_mark_token_new', 'api_tokens: mcp_mark_token_to', 'users: mcp_mark_user']);
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'mcp_mark_%' AND sql LIKE '%mcp_marks%'").get().n, there.length);
  });

  it('a device binding that is lifted or replaced switches it off, a first one does not', async () => {
    const p = await someone('mona');
    const on = () => { w.requests.tidy(); return w.store.access(p.access.id).enabled === 1; };
    const token = w.db.prepare('SELECT id FROM api_tokens WHERE peer_id = ?').get(p.access.peerId).id;
    const set = (sql, ...a) => w.db.prepare(`UPDATE api_tokens SET ${sql} WHERE id = ?`).run(...a, token);
    const again = () => p.confirmed('put', `${B}/accesses/${p.access.id}`, `${B}/accesses/${p.access.id}/confirm`, { enabled: true });
    set('machine_fingerprint = ?', 'a'.repeat(64));
    set('machine_binding_enabled = 1');
    assert.equal(on(), true, 'stricter');
    for (const [sql, ...a] of [['machine_fingerprint = NULL'], ['machine_binding_enabled = 0']]) {
      set(sql, ...a);
      assert.equal(on(), false, sql);
      assert.equal((await again()).status, 200);
      assert.equal(on(), true);
    }
    set('machine_fingerprint = ?', 'b'.repeat(64));
    assert.equal(on(), true);
    set('machine_fingerprint = ?', 'c'.repeat(64));
    assert.equal(on(), false);
  });
});

describe('it runs as it was shown', () => {
  it('another text or another target is another thing', async () => {
    const p = await someone('nele');
    const real = w.functions.get('set').prepare;
    const fake = (over) => w.functions._setForTest([{ ...w.functions.get('set'), prepare: async (...a) => ({ ...(await real(...a)), ...over }) }]);
    const all = ['set', 'vpn', 'open', 'people', 'mail', 'own_limits', 'secret', 'fixed'].map((id) => w.functions.get(id));
    try {
      for (const over of [{ texts: { title: { key: 'x', params: { at: 'front door' } }, lines: [], warnings: [] } }, { target: 'place:other' }]) {
        w.functions._setForTest(all);
        const r = await w.propose(p.access, [['set', 'a', 9]]);
        const c = (await p.post(`${B}/requests/${r.id}/confirm`, { digest: r.digest }).expect(200)).body;
        fake(over);
        await p.post(`${B}/requests/${r.id}/approve`, { digest: r.digest, confirmation: { passkey: p.key.get(c.passkeyOptions) } }).expect(202);
        assert.deepEqual([(await w.rest(r.id)).state, w.place.a], ['changed', 1], Object.keys(over)[0]);
      }
      // what cannot be compared does not run either, and does not hang
      w.functions._setForTest(all);
      const r = await w.propose(p.access, [['set', 'a', 9]]);
      const c = (await p.post(`${B}/requests/${r.id}/confirm`, { digest: r.digest }).expect(200)).body;
      fake({ before: { is: new Date() } });
      await p.post(`${B}/requests/${r.id}/approve`, { digest: r.digest, confirmation: { passkey: p.key.get(c.passkeyOptions) } }).expect(202);
      assert.deepEqual([(await w.rest(r.id)).state, w.place.a], ['changed', 1]);
    } finally { w.functions._setForTest(all); }
  });

  it('what cannot be compared is refused when it is proposed, not after somebody confirmed it', async () => {
    const p = await someone('petra');
    const fn = w.functions.get('set');
    const all = ['set', 'vpn', 'open', 'people', 'mail', 'own_limits', 'secret', 'fixed'].map((id) => w.functions.get(id));
    try {
      for (const over of [{ texts: { title: new Date() } }, { params: { at: new Map() } }, { before: [undefined] }]) {
        w.functions._setForTest([{ ...fn, prepare: async (...a) => ({ ...(await fn.prepare(...a)), ...over }) }]);
        await assert.rejects(w.propose(p.access, [['set', 'a', 2]]), { name: 'McpError', code: 'failed' });
      }
      assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM mcp_requests WHERE access_id = ?').get(p.access.id).n, 0);
    } finally { w.functions._setForTest(all); }
  });

  it('the sum takes only what it can tell apart', () => {
    const { canonical } = w.store;
    assert.equal(canonical({ b: [1, 'x', null, true], a: undefined, c: Object.assign(Object.create(null), { d: -0.5 }) }), '{"b":[1,"x",null,true],"c":{"d":-0.5}}');
    assert.throws(() => canonical({ a: [undefined] }), TypeError);
    for (const v of [new Date(), new Map(), new Set(), NaN, Infinity, 1n, () => 1, Symbol('x'), Buffer.from('x'), /x/, new (class A {})()]) {
      assert.throws(() => canonical(v), TypeError);
      assert.throws(() => canonical({ a: [v] }), TypeError);
    }
  });

  it('half a character in the reason does not make a request nobody can confirm', async () => {
    const p = await someone('olivia');
    const r = await w.propose(p.access, [['set', 'a', 3]], { reason: 'Drucker \ud83d weg' });
    assert.equal(w.store.request(r.id).reason, 'Drucker \ufffd weg');
    assert.ok(w.store.intact(w.store.request(r.id), w.store.steps(r.id)));
    await p.post(`${B}/requests/${r.id}/confirm`, { digest: r.digest }).expect(200);
  });
});
