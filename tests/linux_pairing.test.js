'use strict';

// „Rechner verbinden“ (services/linuxPairing.js, routes/api/client/linuxPair.js, routes/api/linuxPairing.js): a Linux computer shows
// a code, an administrator looks, confirms freshly or declines; the computer gets one setup code and exactly what was approved.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown } = require('./helpers/setup');

let app; let agent; let csrf; let P;
const PASSWORD = 'TestPass123!';
const db = () => require('../src/db/connection').getDb();
const real = {};
let calls;
before(async () => {
  ({ app, agent, csrfToken: csrf } = await setup());
  P = require('../src/services/linuxPairing');
  Object.assign(real, P.svc);
});
after(() => teardown());
beforeEach(() => {
  P._resetForTest();
  calls = [];
  Object.assign(P.svc, real, { offered: () => [{ id: 'gatecontrol-remote.linux_device' }], call: async (x) => { calls.push(x); return { ok: true }; } });
});

const ORDER = { name: 'debian-werkstatt', account: 'demo', tmux: true, desktop: false, system: 'Debian 13', admin: true, newAccount: false };
const start = (b = {}) => supertest(app).post('/api/v1/client/linux-pair/start').send({ ...ORDER, ...b });
const poll = async (s) => { const r = P._requests.get(s.pairingId); if (r) r.lastPollAt = 0; return supertest(app).post('/api/v1/client/linux-pair/poll').send({ pairingId: s.pairingId, pollSecret: s.pollSecret }); };
const at = (what, id) => (what === 'look' ? '/api/v1/linux-pairing/look' : `/api/v1/linux-pairing/${id}/${what}`);
const admin = (what, { id, ...b }, a = agent, t = csrf) => a.post(at(what, id)).set('X-CSRF-Token', t).send(b);
const yes = (id, code, more = {}) => admin('approve', { id, code, confirm: { password: PASSWORD }, ...more });
const events = (type) => db().prepare('SELECT message, details FROM activity_log WHERE event_type = ? ORDER BY id').all(type);

describe('the whole way', () => {
  it('code → look → confirmed → one setup code with exactly what was shown, and an access of this administrator', async () => {
    const s = (await start().expect(201)).body;
    assert.match(s.code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    assert.ok(s.link.endsWith('/login?returnTo=%2Frechner-verbinden'), s.link); // nothing of the request in the link
    const kept = JSON.stringify([...P._requests.values()]);
    assert.ok(!kept.includes(s.pollSecret) && !kept.includes(s.code.replace('-', '')), 'only hashes are kept');
    assert.equal((await poll(s)).body.status, 'pending');

    const seen = (await admin('look', { code: s.code.toLowerCase().replace('-', ' ') }).expect(200)).body.request;
    assert.deepEqual([seen.name, seen.account, seen.desktop, seen.admin, seen.system, seen.canOpen], ['debian-werkstatt', 'demo', false, true, 'Debian 13', true]);
    assert.equal(seen.id, s.pairingId);
    await yes(seen.id, s.code, { open: true }).expect(200);

    const r = (await poll(s)).body;
    assert.equal(r.status, 'approved');
    assert.deepEqual(r.order, { name: 'debian-werkstatt', account: 'demo', tmux: true, desktop: false });
    assert.equal(r.open, true);
    assert.match(r.code, /^([0-9A-F]{4}-){3}[0-9A-F]{4}$/);
    assert.equal((await poll(s)).body.error, 'invalid_or_expired', 'exactly once');
    const row = db().prepare('SELECT user_id, ticket_plugin, consumed_at FROM client_enrollment_codes ORDER BY rowid DESC LIMIT 1').get();
    assert.deepEqual([row.user_id, row.ticket_plugin, row.consumed_at], [1, 'gatecontrol-remote', null]);
    // the plugin gets the ticket, never the code
    assert.equal(calls.length, 1);
    assert.deepEqual([calls[0].call, calls[0].params.open, calls[0].user.id, calls[0].user.ownerId], ['begin', true, 1, 1]);
    assert.ok(/^ce_/.test(calls[0].ticket) && !JSON.stringify(calls[0]).includes(r.code));
    const logged = JSON.stringify(db().prepare('SELECT * FROM activity_log').all());
    assert.ok(!logged.includes(s.code) && !logged.includes(r.code) && !logged.includes(s.pollSecret));
    assert.equal(events('linux_pair_approved').length, 1);
  });

  it('„with a code“, a plugin that is away or fails: the computer is connected all the same, but not open', async () => {
    for (const [open, change] of [[false, {}], [true, { offered: () => [] }], [true, { call: async () => { throw new Error('x'); } }], [true, { call: async () => ({ ok: false }) }]]) {
      Object.assign(P.svc, change);
      const s = (await start()).body;
      await yes(s.pairingId, s.code, { open }).expect(200);
      const r = (await poll(s)).body;
      assert.equal(r.status, 'approved');
      assert.equal(r.open, false);
    }
  });

  it('declined: the computer hears it once, there is no code', async () => {
    const s = (await start()).body;
    const n = db().prepare('SELECT COUNT(*) c FROM client_enrollment_codes').get().c;
    await admin('decline', { id: s.pairingId, code: s.code }).expect(200);
    assert.deepEqual((await poll(s)).body, { ok: true, status: 'declined' });
    assert.equal((await poll(s)).status, 400);
    assert.equal(db().prepare('SELECT COUNT(*) c FROM client_enrollment_codes').get().c, n);
    assert.equal(events('linux_pair_declined').length, 1);
    await yes(s.pairingId, s.code).expect(400);
  });
});

describe('who may', () => {
  it('always freshly confirmed, also for an account without administrator rights; nothing happens before', async () => {
    const s = (await start({ admin: false })).body;
    const r = await admin('approve', { id: s.pairingId, code: s.code }).expect(403);
    assert.equal(r.body.code, 'REAUTH_REQUIRED');
    assert.equal(r.body.level, 'strong');
    assert.ok(/VPN/.test(r.body.text), 'the dialog says what it is about');
    await admin('approve', { id: s.pairingId, code: s.code, confirm: { password: 'falsch' } }).expect(400);
    assert.equal((await poll(s)).body.status, 'pending');
    // a wrong code is said before anybody is asked who they are
    assert.equal((await admin('approve', { id: s.pairingId, code: 'AAAA-AAAA' }).expect(400)).body.error, 'invalid_code');
  });

  it('no member, no token, nobody without a CSRF token', async () => {
    const s = (await start()).body;
    for (const what of ['look', 'approve', 'decline']) {
      const b = { id: s.pairingId, code: s.code };
      assert.ok([401, 403].includes((await supertest(app).post(at(what, s.pairingId)).send(b)).status), what);
      assert.equal((await agent.post(at(what, s.pairingId)).send(b)).status, 403, `${what} without CSRF`);
      for (const scopes of [['full-access'], ['client']]) {
        const t = require('../src/services/tokens').create({ name: `t${what}${scopes[0]}`, scopes, userId: 1 }, '127.0.0.1').rawToken;
        assert.equal((await supertest(app).post(at(what, s.pairingId)).set('Authorization', `Bearer ${t}`).send(b)).status, 403, `${what} ${scopes}`);
      }
    }
    const id = Number(db().prepare("INSERT INTO users (username, password_hash, role, enabled) VALUES ('kim', '!', 'user', 1)").run().lastInsertRowid);
    assert.throws(() => P.look(id, { code: s.code }), { code: 'forbidden' });
    assert.equal((await poll(s)).body.status, 'pending');
  });

  it('an administrator who is none any more when the computer asks: no code', async () => {
    const id = Number(db().prepare("INSERT INTO users (username, password_hash, role, enabled) VALUES ('zweite', '!', 'admin', 1)").run().lastInsertRowid);
    const s = P.start(ORDER, '192.0.2.1');
    P.approve(id, { id: s.pairingId, code: s.code }, '192.0.2.1');
    db().prepare("UPDATE users SET role = 'user' WHERE id = ?").run(id);
    await assert.rejects(P.poll(s), { code: 'forbidden' });
    await assert.rejects(P.poll(s), { code: 'invalid_or_expired' });
  });

  it('the page is for administrators; the login leads back to exactly this address', async () => {
    const page = await agent.get('/rechner-verbinden').expect(200);
    assert.match(page.text, /id="lp-ask"/);
    const { safeApprovalsLink } = require('../src/middleware/auth');
    assert.equal(safeApprovalsLink('/rechner-verbinden'), '/rechner-verbinden');
    for (const v of ['/rechner-verbinden?code=AAAAAAAA', '/rechner-verbinden/', '//rechner-verbinden', '/rechner-verbinden#x', 'https://x/rechner-verbinden']) assert.equal(safeApprovalsLink(v), null, v);
    assert.equal((await agent.get('/login?returnTo=%2Frechner-verbinden')).headers.location, '/rechner-verbinden');
    assert.equal((await supertest(app).get('/rechner-verbinden')).status, 302);
  });
});

describe('the licence', () => {
  it('no place for another device: said before anybody is asked who they are, and the request stays', async () => {
    const license = require('../src/services/license');
    const s = (await start()).body;
    const was = license.isWithinLimit;
    license.isWithinLimit = () => false;
    try {
      const r = await admin('approve', { id: s.pairingId, code: s.code }).expect(403);
      assert.equal(r.body.error, 'limit_reached');
    } finally { license.isWithinLimit = was; }
    assert.equal((await poll(s)).body.status, 'pending');
    await yes(s.pairingId, s.code).expect(200);
  });
});

describe('the confirmation', () => {
  it('counts for the computer that was asked about and for no other', async () => {
    const a = (await start()).body;
    const b = (await start({ name: 'fremd' })).body;
    const post = (path, body) => agent.post(path).set('X-CSRF-Token', csrf).send(body);
    const r = await post(at('approve', a.pairingId), { code: a.code }).expect(403);
    assert.match(r.body.text, /debian-werkstatt/, 'the dialog names the computer');
    const proof = async (id) => {
      const t = await post('/api/v1/profile/confirm/begin', { for: { method: 'POST', path: at('approve', id) }, level: 'strong' }).expect(200);
      const f = await post('/api/v1/profile/confirm/finish', { id: t.body.data.id, password: PASSWORD }).expect(200);
      return f.body.data.token;
    };
    const token = await proof(a.pairingId);
    const other = await agent.post(at('approve', b.pairingId)).set('X-CSRF-Token', csrf).set('X-GC-Confirm', token).send({ code: b.code });
    assert.equal(other.status, 403);
    assert.equal((await poll(b)).body.status, 'pending');
    await agent.post(at('approve', a.pairingId)).set('X-CSRF-Token', csrf).set('X-GC-Confirm', await proof(a.pairingId)).send({ code: a.code }).expect(200);
    assert.equal((await poll(a)).body.status, 'approved');
  });

  it('approved in the last second: there is still time to fetch it; the licence full in between: it can ask again', async () => {
    const now = Date.now();
    const s = P.start(ORDER, '198.51.100.7', now);
    const late = now + P.TTL_MS - 500;
    P.approve(1, { id: s.pairingId, code: s.code }, '198.51.100.7', late);
    const license = require('../src/services/license');
    const was = license.isWithinLimit;
    license.isWithinLimit = () => false;
    try { await assert.rejects(P.poll(s, null, late + 60000), { code: 'limit_reached' }); } finally { license.isWithinLimit = was; }
    assert.equal((await P.poll(s, null, late + 120000)).status, 'approved');
    await assert.rejects(P.poll(s, null, late + 180000), { code: 'invalid_or_expired' });
    const t = P.start(ORDER, '198.51.100.7', now);
    P.approve(1, { id: t.pairingId, code: t.code }, '198.51.100.7', late);
    await assert.rejects(P.poll(t, null, late + P.APPROVED_MS + 1), { code: 'invalid_or_expired' });
  });

  it('the code is bound to a computer and carries the name that was confirmed', async () => {
    const s = (await start({ name: 'Büro 1' })).body;
    await yes(s.pairingId, s.code).expect(200);
    const r = (await poll(s)).body;
    const row = db().prepare('SELECT machine_binding, token_name FROM client_enrollment_codes ORDER BY rowid DESC LIMIT 1').get();
    assert.deepEqual([row.machine_binding, row.token_name], [1, 'Büro 1']);
    const e = await require('../src/services/clientEnrollment').redeemCode(r.code, { hostname: 'anders', platform: 'linux', clientVersion: '1.3.0', fingerprint: 'a'.repeat(64) });
    assert.equal(e.peerName, 'Buero_1');
    const peer = db().prepare('SELECT description FROM peers WHERE id = ?').get(e.peerId);
    assert.equal(peer.description, 'Linux Agent (linux, v1.3.0) · Büro 1');
    assert.equal(db().prepare('SELECT name FROM api_tokens WHERE peer_id = ?').get(e.peerId).name, 'Büro 1');
  });

  // [confirmed, what the computer calls itself, in the VPN]
  const NAMES = [
    ['Ölkeller', 'x', 'Oelkeller'], ['(alt) Server', 'x', 'alt_Server'], ['сервер', 'werkstatt-pi', 'werkstatt-pi'], ['.x', 'y', 'x'], ['Jörgs Büro-PC', 'x', 'Joergs_Buero-PC'],
    ['Straße é', 'x', 'Strasse_e'], ['сервер 2', 'keller', 'keller'], ['сервер', '-büro', 'buero'], ['сервер', 'сервер', 'device'], ['сервер', undefined, 'device'], ['42', 'x', '42'],
  ];
  const redeem = (code, hostname) => require('../src/services/clientEnrollment').redeemCode(code, { hostname, platform: 'linux', clientVersion: '1.3.0', fingerprint: 'b'.repeat(64) });

  it('every name that can be confirmed can be redeemed', async () => {
    for (const [name, host, want] of NAMES) {
      const s = P.start({ ...ORDER, name }, '198.51.100.7');
      P.approve(1, { id: s.pairingId, code: s.code });
      const r = await P.poll(s);
      assert.equal(r.order.name, name);
      const e = await redeem(r.code, host);
      assert.equal(e.peerName, want, name);
      assert.equal(db().prepare('SELECT name FROM api_tokens WHERE peer_id = ?').get(e.peerId).name, name);
      await require('../src/services/peers').remove(e.peerId);
      P._resetForTest();
    }
  });

  it('and so can the codes of „Fernzugriff“', async () => {
    for (const [name, host, want] of NAMES.slice(0, 9)) {
      const e = await redeem(require('../src/services/remote/enrollment').issue('gatecontrol-remote', { userId: 1, name, actorId: 1 }).code, host);
      assert.equal(e.peerName, want, name);
      await require('../src/services/peers').remove(e.peerId);
    }
  });
});

describe('guessing and flooding', () => {
  it('five wrong codes end a request, ten lock the account; expired ones never come back', () => {
    const s = P.start(ORDER, '192.0.2.1');
    for (let i = 0; i < 5; i++) assert.throws(() => P.approve(1, { id: s.pairingId, code: 'AAAA-AAAA' }), { code: 'invalid_code' });
    assert.throws(() => P.approve(1, { id: s.pairingId, code: s.code }), { code: 'invalid_code' });
    for (let i = 0; i < 4; i++) assert.throws(() => P.look(1, { code: 'AAAA-AAAA' }), { code: /invalid_code|locked/ });
    const t = P.start(ORDER, '192.0.2.1');
    assert.throws(() => P.look(1, { code: t.code }), (e) => e.code === 'locked' && e.retryAfter > 0);

    P._resetForTest();
    const now = Date.now();
    const old = P.start(ORDER, '192.0.2.1', now - P.TTL_MS);
    assert.throws(() => P.look(1, { code: old.code }, null, now), { code: 'invalid_code' });
  });

  it('one address fills nothing up, the computer does not hammer', async () => {
    for (let i = 0; i < P.PER_ADDRESS; i++) P.start(ORDER, '192.0.2.1');
    assert.throws(() => P.start(ORDER, '192.0.2.1'), { code: 'busy' });
    const s = P.start(ORDER, '192.0.2.2');
    await P.poll(s);
    await assert.rejects(P.poll(s), { code: 'slow_down' });
    await assert.rejects(P.poll({ ...s, pollSecret: 'A'.repeat(43) }), { code: 'invalid_or_expired' });
  });

  it('IPv6 counts by connection, and a full table locks nobody out', () => {
    for (let i = 0; i < P.PER_ADDRESS; i++) P.start(ORDER, `2001:db8:1:1::${i + 1}`);
    assert.throws(() => P.start(ORDER, '2001:db8:1:1:ffff::1'), { code: 'busy' }, 'the same /64');
    for (let i = P.PER_ADDRESS; i < P.PER_SITE; i++) P.start(ORDER, `2001:db8:1:${i + 100}::1`);
    assert.throws(() => P.start(ORDER, '2001:db8:1:9999::1'), { code: 'busy' }, 'the same /48');
    P._resetForTest();
    const mine = P.start(ORDER, '198.51.100.7');
    const ok = P.start(ORDER, '198.51.100.8');
    P.approve(1, { id: ok.pairingId, code: ok.code });
    for (let i = 0; P._requests.size < P.MAX_PENDING; i++) for (let k = 0; k < P.PER_ADDRESS && P._requests.size < P.MAX_PENDING; k++) P.start(ORDER, `203.0.${113 + (i >> 8)}.${i & 255}`);
    const late = P.start(ORDER, '198.51.100.9');
    assert.equal(P._requests.size, P.MAX_PENDING);
    for (const s of [mine, ok, late]) assert.ok(P._requests.has(s.pairingId), 'theirs went, not these');
  });

  it('two at the same time: one code', async () => {
    const s = (await start()).body;
    P.approve(1, { id: s.pairingId, code: s.code });
    P._requests.get(s.pairingId).lastPollAt = 0;
    const all = await Promise.allSettled([P.poll(s), P.poll(s), P.poll(s)]);
    assert.equal(all.filter((r) => r.status === 'fulfilled' && r.value.status === 'approved').length, 1);
  });
});

describe('answers of a failed step', () => {
  it('only words of the list and whole numbers, nothing of the error', () => {
    const { failed } = require('../src/routes/api/client/linuxPair');
    const ask = (err) => { const o = { head: {} }; const res = { status(n) { o.status = n; return this; }, set(k, v) { o.head[k] = v; return this; }, json(b) { o.body = b; return o; } }; return failed(res, err); };
    assert.deepEqual(ask({ code: 'locked', retryAfter: 61, stack: 'x', field: 'name' }), { head: { 'Retry-After': '61' }, status: 429, body: { ok: false, error: 'locked', retryAfter: 61 } });
    assert.deepEqual(ask({ code: 'invalid', field: 'account' }).body, { ok: false, error: 'invalid', field: 'account' });
    assert.deepEqual(ask({ code: 'invalid', field: '/etc/passwd' }).body, { ok: false, error: 'invalid' });
    assert.deepEqual(ask({ code: 'slow_down', interval: 'at x.js:1' }).body, { ok: false, error: 'slow_down' });
    for (const e of [new Error('secret'), { code: 'SQLITE_ERROR', message: 'secret' }, { code: '__proto__' }, null]) assert.deepEqual(ask(e), { head: {}, status: 500, body: { ok: false, error: 'failed' } });
  });
});

describe('what the computer says', () => {
  it('is checked: no root, no odd accounts, no text that pretends', async () => {
    for (const b of [{ account: 'root' }, { account: 'gatecontrol' }, { account: 'a b' }, { account: '../x' }, { account: null }, { name: '' }, { name: 'x'.repeat(61) }, { name: { a: 1 } }, { tmux: 'yes' }, { desktop: undefined }]) {
      const r = await start(b);
      assert.equal(r.status, 400, JSON.stringify(b));
      assert.equal(r.body.error, 'invalid');
    }
    for (const name of ['a\u202Eb', 'a\nb', 'a\u200Bb', '\u3164', 'x\u3164', '\u2800', '"" declined the Linux computer "x', '<b>x</b>', '...', 'e\u0301\u0301\u0301\u0301', '\u0301x', 'x\u{E0041}']) {
      const r = await start({ name });
      assert.deepEqual([r.status, r.body.field], [400, 'name'], JSON.stringify(name));
    }
    for (const name of ['Büro & Werkstatt (2)', 'Kim’s PC', 'pi-garten.local', 'Сервер 1', '倉庫']) assert.equal((await start({ name })).status, 201, name);
    P._resetForTest();
    const s = (await start({ system: '<b>x</b>\u0007' })).body;
    assert.equal((await admin('look', { code: s.code })).body.request.system, null, 'what does not fit is left out');
  });

  it('the network: only two public addresses say something', () => {
    const n = P.network;
    for (const [a, b, want] of [
      ['198.51.100.7', '198.51.100.7', 'same'], ['::ffff:198.51.100.7', '198.51.100.7', 'same'], ['198.51.100.7', '203.0.113.9', 'other'],
      ['2001:db8:1:2:aaaa::1', '2001:db8:1:2:bbbb::9', 'same'], ['2001:db8:1:2::1', '2001:db8:1:3::1', 'other'], ['2001:db8::1', '2001:db8:0:0:1::2', 'same'],
      // everybody through one proxy, the same home network, the server itself, a provider's shared range, one side private
      ['10.0.0.2', '10.0.0.2', 'unknown'], ['127.0.0.1', '127.0.0.1', 'unknown'], ['::1', '::1', 'unknown'], ['192.168.1.5', '192.168.1.6', 'unknown'], ['172.20.0.1', '172.20.0.1', 'unknown'],
      ['100.64.3.4', '100.64.3.4', 'unknown'], ['169.254.1.1', '169.254.1.1', 'unknown'], ['fe80::1%eth0', 'fe80::1', 'unknown'], ['fd00:1::1', 'fd00:1::1', 'unknown'],
      ['198.51.100.7', '192.168.1.6', 'unknown'], ['::ffff:10.0.0.2', '198.51.100.7', 'unknown'],
      // IPv4 written as IPv6, and through a translator
      ['::ffff:cb00:7107', '::ffff:c633:6407', 'unknown'], ['::ffff:cb00:7107', '::ffff:cb00:7107', 'unknown'], ['64:ff9b::cb00:7107', '64:ff9b::c633:6407', 'unknown'], ['64:ff9b:1::1', '64:ff9b:1::1', 'unknown'],
      ['198.51.100.7', '2001:db8::1', 'unknown'], ['198.51.100.7', '10.8.0.5', 'unknown'], [null, '198.51.100.7', 'unknown'], ['x', 'x', 'unknown'],
    ]) assert.equal(n(a, b), want, `${a} ${b}`);
  });
});

describe('the page', () => {
  const read = (f) => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', f), 'utf8');
  it('a plugin can only open it: one fixed address, admin frames with permissions.remote', () => {
    const bridge = read('public/js/plugin-bridge.js');
    const part = bridge.slice(bridge.indexOf("m.type === 'gc-linux-pairing'"), bridge.indexOf("m.type === 'gc-nav'"));
    assert.match(part, /remoteOn && !base\.includes\('\/portal\/'\)/);
    assert.match(part, /location\.assign\('\/rechner-verbinden'\)/);
    assert.ok(!/\bm\.(?!type)/.test(part), 'nothing of the message is used');
    assert.match(read('src/services/plugins/frame.js'), /openLinuxPairing: function \(\) \{ post\(\{ type: 'gc-linux-pairing' \}\); \}/);
  });
  it('text only; every string is there in both languages', () => {
    const js = read('public/js/linux-pair.js');
    assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(js));
    const de = require('../src/i18n/de.json'); const en = require('../src/i18n/en.json');
    const used = [...js.matchAll(/'(lp\.[\w.]+)'/g)].map((m) => m[1]).concat([...read('templates/aurora/pages/linux-pair.njk').matchAll(/t\('(lp\.[\w.]+)'\)/g)].map((m) => m[1]),
      ['same', 'other', 'unknown'].map((x) => `lp.network.${x}`), ['now', 'one', 'min'].map((x) => `lp.started.${x}`), 'lp.unknown', 'lp.confirm', ['yes', 'no'].flatMap((x) => [`lp.end.${x}.title`, `lp.end.${x}.text`]), ['invalid_code', 'rate_limited', 'limit_reached'].map((x) => `lp.err.${x}`));
    for (const k of used) assert.ok(de[k] && en[k], k);
  });
});
