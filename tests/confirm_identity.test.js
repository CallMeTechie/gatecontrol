'use strict';

// A change of the sign-in needs a fresh confirmation (middleware/confirmIdentity.js, services/reauth.js): every way to
// set up, replace or switch off 2FA, to add or remove a passkey, to change the own e-mail address, and the user
// administration. A new factor counts in the confirmation only after a waiting time; nobody is locked out (new account,
// company account without a password, lost factor, reset by an administrator).

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const OTPAuth = require('otpauth');
const { setup, teardown } = require('./helpers/setup');
const { SoftAuthenticator } = require('./helpers/softWebauthn');

const PW = 'TestPass123!';
let app, agent, csrf, auth, reauth;
beforeEach(async () => {
  ({ app, agent, csrfToken: csrf } = await setup());
  auth = new SoftAuthenticator();
  reauth = require('../src/services/reauth');
  reauth._resetForTest();
});
afterEach(() => {
  require('../src/services/directory/adapters')._setFactory(null);
  return teardown();
});

const db = () => require('../src/db/connection').getDb();
const adminId = () => db().prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
const totp = (secret, off = 0) => new OTPAuth.TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret) }).generate({ timestamp: Date.now() + off * 1000 });
const forgetCodes = () => db().prepare('DELETE FROM admin_totp_used').run();

/** One browser: `who.post('/profile/…', body, { token })`. */
function browser(a, token) {
  const w = { a, token };
  for (const m of ['get', 'post', 'put', 'patch', 'delete']) {
    w[m] = (path, body = {}, o = {}) => {
      const r = a[m]('/api/v1' + path).set('X-CSRF-Token', token);
      if (o.token) r.set('X-GC-Confirm', o.token);
      return m === 'get' ? r : r.send(body);
    };
  }
  return w;
}
const me = () => browser(agent, csrf);

async function signIn(username, password) {
  const a = supertest.agent(app);
  const page = await a.get('/login').expect(200);
  const c = page.text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
  await a.post('/login').type('form').send({ username, password, _csrf: c }).expect(302);
  const prof = await a.get('/profile').expect(200);
  return browser(a, prof.text.match(/csrfToken:\s*'([^']+)'/)[1]);
}

async function enable2fa(w, body = { password: PW }) {
  const s = (await w.post('/profile/2fa/setup', body).expect(200)).body.data.secret;
  const codes = (await w.post('/profile/2fa/confirm', { code: totp(s) }).expect(200)).body.data.recovery_codes;
  forgetCodes();
  return { secret: s, codes };
}
async function addPasskey(w, body = { password: PW }, by = auth) {
  const o = (await w.post('/profile/passkeys/register/options', body).expect(200)).body.data;
  const { response, credential } = by.create(o);
  const p = (await w.post('/profile/passkeys/register', { name: 'Key', response }).expect(200)).body.data;
  return { id: p.id, credential };
}
const ageTotp = (uid, h = 25) => db().prepare("UPDATE users SET totp_confirmed_at = datetime('now', ?) WHERE id = ?").run(`-${h} hours`, uid);
const agePasskey = (id, h = 25) => db().prepare("UPDATE admin_passkeys SET created_at = datetime('now', ?) WHERE id = ?").run(`-${h} hours`, id);

async function confirmWith(w, make, path = '/profile/2fa/setup', { method = 'POST', level } = {}) {
  const b = (await w.post('/profile/confirm/begin', { for: { method, path: '/api/v1' + path }, level }).expect(200)).body.data;
  return w.post('/profile/confirm/finish', { id: b.id, ...(await make(b)) });
}
const events = (type) => db().prepare('SELECT * FROM activity_log WHERE event_type = ?').all(type);

// ─── Every way asks ─────────────────────────────────────────────────────

test('an open session alone changes nothing about the own sign-in', async () => {
  const w = me();
  const need = async (r) => { const x = await r; assert.equal(x.status, 403, x.req.path); assert.equal(x.body.code, 'REAUTH_REQUIRED', x.req.path); assert.equal(x.body.methods.password, true); };
  await need(w.post('/profile/2fa/setup'));
  assert.equal(db().prepare('SELECT totp_secret_enc FROM users WHERE id = ?').get(adminId()).totp_secret_enc, null);
  await need(w.post('/profile/passkeys/register/options'));
  await need(w.put('/settings/profile', { email: 'new@example.com' }));
  await need(w.patch('/me/profile', { email: 'new@example.com' }));
  await need(w.patch(`/users/${adminId()}`, { email: 'new@example.com' }));
  assert.notEqual(db().prepare('SELECT email FROM users WHERE id = ?').get(adminId()).email, 'new@example.com');
  // what does not touch the sign-in goes on as before
  await w.put('/settings/profile', { display_name: 'Chef' }).expect(200);
  await w.patch('/me/profile', { about: 'Hallo' }).expect(200);

  const { id } = await addPasskey(w);
  await enable2fa(w);
  await need(w.post(`/profile/passkeys/${id}/delete`));
  await need(w.post('/profile/2fa/recovery-codes'));
  assert.equal((await w.post('/profile/2fa/disable', { code: '123456' }).expect(400)).body.code, 'PASSWORD_INVALID');
  await w.put('/settings/password', { current_password: 'nope', new_password: 'Other!Pass123' }).expect(400);
});

test('user administration: whatever gives or changes a sign-in asks, for every such endpoint', async () => {
  const w = me();
  const c = { confirm: { password: PW } };
  const need = async (r) => { const x = await r; assert.equal(x.body.code, 'REAUTH_REQUIRED', x.req.path); assert.equal(x.status, 403); };
  const admin = { username: 'zweite', role: 'admin', password: 'Zweite!Pass123' };
  await need(w.post('/users', admin));
  await need(w.post('/users', { ...admin, role: undefined }));
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM users WHERE username = 'zweite'").get().n, 0);
  const other = (await w.post('/users', { ...admin, ...c }).expect(201)).body.user.id;
  // a member has no password: created as before
  const member = (await w.post('/users', { username: 'lena', role: 'user' }).expect(201)).body.user.id;
  await need(w.post(`/users/${member}/invite`));
  await need(w.post(`/users/${member}/role`, { role: 'admin', password: 'Lena!Pass1234' }));
  await need(w.patch(`/users/${member}`, { role: 'admin', password: 'Lena!Pass1234' }));
  await need(w.patch(`/users/${member}`, { email: 'lena@example.com' }));
  await w.patch(`/users/${member}`, { displayName: 'Lena', email: null }).expect(200);
  await need(w.post(`/users/${other}/password`, { password: 'Neues!Pass123' }));
  const o = await signIn('zweite', admin.password);
  await enable2fa(o, { password: admin.password });
  const pk = await addPasskey(o, { password: admin.password });
  await need(w.delete(`/users/${other}/2fa`));
  await need(w.delete(`/users/${other}/passkeys/${pk.id}`));
  assert.equal(db().prepare('SELECT totp_enabled FROM users WHERE id = ?').get(other).totp_enabled, 1);
  // a password the policy refuses is said before the confirmation is used up
  assert.equal((await w.post(`/users/${other}/password`, { password: 'x' }).expect(400)).body.code, 'PASSWORD_POLICY');
  await w.delete(`/users/${other}/2fa`, c).expect(200);
  await w.delete(`/users/${other}/passkeys/${pk.id}`, c).expect(200);
  await w.post(`/users/${other}/password`, { password: 'Neues!Pass123', ...c }).expect(200);
  await w.post(`/users/${member}/invite`, c).expect(201);
});

// ─── The confirmation itself ────────────────────────────────────────────

test('password, 2FA code and passkey confirm; the token is for one request of this session', async () => {
  const w = me();
  const uid = adminId();
  assert.equal((await confirmWith(w, () => ({ password: 'wrong' })).then((r) => r)).body.code, 'REAUTH_FAILED');
  const t1 = (await confirmWith(w, () => ({ password: PW }))).body.data.token;
  // another browser of the same account cannot use it
  const other = await signIn('admin', PW);
  await other.post('/profile/2fa/setup', {}, { token: t1 }).expect(403);
  await w.post('/profile/2fa/setup', {}, { token: t1 }).expect(403); // spent by that try
  // … nor for another request, whatever was asked for
  const wrong = (await confirmWith(w, () => ({ password: PW }))).body.data.token;
  await w.post('/users', { username: 'neu', role: 'admin', password: 'Neues!Pass123' }, { token: wrong }).expect(403);
  await w.post('/profile/confirm/begin', { for: { method: 'POST', path: '//x' } }).expect(400);
  await w.post('/profile/confirm/begin').expect(400);
  // the ticket of one session is nothing in another
  const tk = (await w.post('/profile/confirm/begin', { for: { method: 'POST', path: '/api/v1/profile/2fa/setup' } }).expect(200)).body.data;
  assert.equal((await other.post('/profile/confirm/finish', { id: tk.id, password: PW }).expect(400)).body.code, 'REAUTH_EXPIRED');
  const t2 = (await confirmWith(w, () => ({ password: PW }))).body.data.token;
  const secret = (await w.post('/profile/2fa/setup', {}, { token: t2 }).expect(200)).body.data.secret;
  await w.post('/profile/passkeys/register/options', {}, { token: t2 }).expect(403);
  await w.post('/profile/2fa/confirm', { code: totp(secret) }).expect(200);
  forgetCodes();
  ageTotp(uid);

  const t3 = (await confirmWith(w, () => ({ code: totp(secret) }), '/profile/passkeys/register/options')).body.data.token;
  const o = (await w.post('/profile/passkeys/register/options', {}, { token: t3 }).expect(200)).body.data;
  const { response, credential } = auth.create(o);
  const pk = (await w.post('/profile/passkeys/register', { name: 'A', response }).expect(200)).body.data;
  agePasskey(pk.id);

  const r4 = await confirmWith(w, (b) => ({ passkey: auth.get(b.passkeyOptions, credential) }), `/profile/passkeys/${pk.id}/delete`);
  assert.equal(r4.status, 200);
  await w.post(`/profile/passkeys/${pk.id}/delete`, {}, { token: r4.body.data.token }).expect(200);
});

test('five wrong confirmations lock this session, over all ways together — not the person elsewhere', async () => {
  const w = me();
  const own = await signIn('admin', PW);
  await w.post('/profile/2fa/setup', { password: 'a' }).expect(400);
  await w.put('/settings/password', { current_password: 'b', new_password: 'Other!Pass123' }).expect(400);
  await w.put('/settings/profile', { email: 'x@example.com', confirm: { password: 'c' } }).expect(400);
  await confirmWith(w, () => ({ password: 'd' }));
  await w.post('/profile/passkeys/register/options', { password: 'e' }).expect(400);
  assert.equal((await w.post('/profile/2fa/setup', { password: PW }).expect(429)).body.code, 'REAUTH_LOCKED');
  assert.ok(events('security_confirm_failed').length >= 4);
  assert.ok(!JSON.stringify(events('security_confirm_failed')).includes(PW));
  // the person changes the password in the own session — and the other one is signed out
  await own.put('/settings/password', { current_password: PW, new_password: 'Other!Pass123' }).expect(200);
  await w.get('/ping').expect(401);
});

test('over all sessions together an account takes 20 wrong ones', () => {
  const id = adminId();
  for (let s = 0; s < 4; s++) for (let i = 0; i < 5; i++) { assert.equal(reauth.mayTry(id, 's' + s), true); reauth.failed(id, 's' + s); }
  assert.equal(reauth.mayTry(id, 'neu'), false);
});

test('password change: the current one is checked first; a weak new one or an empty field is no failed try', async () => {
  const w = me();
  const change = (current_password, new_password) => w.put('/settings/password', { current_password, new_password });
  for (let i = 0; i < 6; i++) { await change(PW, 'x').expect(400); await change('', 'Other!Pass123').expect(400); await change(PW).expect(400); }
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM activity_log WHERE event_type = 'security_confirm_failed'").get().n, 0);
  // with a weak new one a wrong password counts all the same, also several at once
  const r = await Promise.all(Array.from({ length: 7 }, () => change('wrong', 'x')));
  assert.deepEqual(r.map((x) => x.status).sort(), [400, 400, 400, 400, 400, 429, 429]);
  await change(PW, 'Other!Pass123').expect(429);
  reauth._resetForTest();
  await change(PW, 'Other!Pass123').expect(200);
  await signIn('admin', 'Other!Pass123');
});

test('2FA: only the session that began (and confirmed) the setup finishes it', async () => {
  const w = me();
  const other = await signIn('admin', PW);
  const s = (await w.post('/profile/2fa/setup', { password: PW }).expect(200)).body.data.secret;
  assert.equal((await other.post('/profile/2fa/confirm', { code: totp(s) }).expect(400)).body.code, 'NO_SETUP');
  await w.post('/profile/2fa/confirm', { code: totp(s) }).expect(200);
});

// ─── The waiting time ───────────────────────────────────────────────────

test('a new factor counts only after the waiting time; until then the password or the older one', async () => {
  const w = me();
  const uid = adminId();
  const m = () => reauth.methodsFor(uid);
  assert.deepEqual(m(), { passkey: false, totp: false, password: true });

  const { secret } = await enable2fa(w);
  assert.deepEqual([m().totp, m().password], [false, true]);
  assert.ok(Math.abs(Date.parse(m().waiting) - Date.now() - reauth.FACTOR_WAIT_MS) < 60000);
  assert.equal((await reauth.check({ id: uid }, null, { code: totp(secret) })).method, undefined);
  assert.equal((await reauth.check({ id: uid }, null, { password: PW })).method, 'password');
  assert.equal((await confirmWith(w, () => ({ code: totp(secret) }))).body.code, 'FACTOR_WAITING');

  ageTotp(uid, 23);
  assert.equal(m().totp, false);
  ageTotp(uid);
  assert.deepEqual(m(), { passkey: false, totp: true, password: false });
  forgetCodes();
  assert.equal((await reauth.check({ id: uid }, null, { password: PW })).method, undefined);

  // a new passkey: the older 2FA goes on counting
  const a = await addPasskey(w);
  assert.deepEqual([m().passkey, m().totp, m().password], [false, true, false]);
  assert.equal((await reauth.check({ id: uid }, null, { code: totp(secret) })).method, 'totp');
  agePasskey(a.id);
  assert.equal(m().passkey, true);

  // a second, new passkey: only the older one confirms
  const mine = new SoftAuthenticator();
  const b = await addPasskey(w, { password: PW }, mine);
  const pk = require('../src/services/adminPasskeys');
  let c = await pk.beginAuthentication();
  const r = await reauth.check({ id: uid }, c.challenge, { passkey: mine.get(c.options, b.credential) });
  assert.deepEqual([r.code, r.reason], ['failed', 'waiting']);
  c = await pk.beginAuthentication();
  assert.equal((await reauth.check({ id: uid }, c.challenge, { passkey: auth.get(c.options, a.credential) })).method, 'passkey');

  // removed by another administrator and replaced: the waiting time of the new one starts again
  await w.post('/profile/2fa/disable', { password: PW, code: (forgetCodes(), totp(secret)) }).expect(200);
  await enable2fa(w);
  require('../src/services/adminPasskeys').remove(uid, a.id, null, { byAdmin: true });
  assert.deepEqual([m().passkey, m().totp, m().password], [false, false, true]);
});

test('signing in with a new factor works at once; only the confirmation waits', async () => {
  const w = me();
  const { secret } = await enable2fa(w);
  const a = supertest.agent(app);
  const page = await a.get('/login').expect(200);
  const c = page.text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
  assert.equal((await a.post('/login').type('form').send({ username: 'admin', password: PW, _csrf: c }).expect(302)).headers.location, '/login/2fa');
  assert.equal((await a.post('/login/2fa').type('form').send({ code: totp(secret), _csrf: c }).expect(302)).headers.location, '/dashboard');
});

// ─── Nobody is locked out ───────────────────────────────────────────────

test('lost phone: a recovery code instead of the app code switches 2FA off, then the password counts', async () => {
  const w = me();
  const { codes } = await enable2fa(w);
  ageTotp(adminId());
  await w.post('/profile/2fa/disable', { password: 'wrong', code: codes[0] }).expect(400);
  assert.equal((await w.post('/profile/2fa/disable', { password: PW, code: 'AAAAA-AAAAA' }).expect(400)).body.code, 'CODE_INVALID');
  await w.post('/profile/2fa/disable', { password: PW, code: codes[0] }).expect(200);
  // the own account goes on with the password at once …
  assert.equal(reauth.accountMethods(adminId()).password, true);
  await signIn('admin', PW);
  await w.put('/settings/profile', { email: 'ich@example.com', confirm: { password: PW } }).expect(200);
  // … strong actions only after the waiting time
  const m = reauth.methodsFor(adminId());
  assert.deepEqual([m.password, m.held, m.none], [false, true, true]);
  assert.equal((await reauth.check({ id: adminId() }, null, { password: PW })).reason, 'held');
  db().prepare("UPDATE users SET factor_removed_at = datetime('now', '-25 hours') WHERE id = ?").run(adminId());
  assert.deepEqual(reauth.methodsFor(adminId()), { passkey: false, totp: false, password: true });
});

// ─── The stronger factor cannot be stripped off with the password ───────

test('with a factor that counts the password alone makes no recovery codes and hands out no administrator', async () => {
  const w = me();
  const uid = adminId();
  const { secret, codes } = await enable2fa(w);
  // not yet counting: the password does
  await w.post('/profile/2fa/recovery-codes', { password: PW }).expect(200);
  ageTotp(uid);
  const no = await w.post('/profile/2fa/recovery-codes', { password: PW }).expect(400);
  assert.equal(no.body.code, 'FACTOR_NEEDED');
  const asked = await w.post('/profile/2fa/recovery-codes').expect(403);
  assert.deepEqual([asked.body.level, asked.body.methods.password, asked.body.methods.totp], ['strong', false, true]);
  assert.equal((await w.post('/profile/2fa/disable', { password: PW, code: codes[0] }).expect(400)).body.code, 'CODE_INVALID', 'replaced above');
  reauth._resetForTest();
  const admin = { username: 'neu', role: 'admin', password: 'Neues!Pass123' };
  assert.equal((await w.post('/users', { ...admin, confirm: { password: PW } }).expect(400)).body.code, 'FACTOR_NEEDED');
  // a token of the weaker question (level left out) does not do either
  const weak = (await confirmWith(w, () => ({ password: PW }), '/users')).body.data.token;
  assert.equal((await w.post('/users', admin, { token: weak }).expect(403)).body.code, 'REAUTH_REQUIRED');
  forgetCodes();
  await w.post('/users', { ...admin, confirm: { code: totp(secret) } }).expect(201);
  forgetCodes();
  await w.post('/profile/2fa/recovery-codes', { confirm: { code: totp(secret) } }).expect(200);
});

test('the own last factor removed: the password alone neither opens strong actions nor makes an administrator', async () => {
  const w = me();
  const uid = adminId();
  const a = await addPasskey(w);
  agePasskey(a.id);
  const b = await addPasskey(w, { password: PW }, new SoftAuthenticator());
  agePasskey(b.id);
  await w.post(`/profile/passkeys/${b.id}/delete`, { password: PW }).expect(200);
  assert.equal(reauth.methodsFor(uid).passkey, true, 'one is left: nothing changes');
  await w.post(`/profile/passkeys/${a.id}/delete`, { password: PW }).expect(200);
  assert.equal(reauth.methodsFor(uid).held, true);
  const r = await w.post('/users', { username: 'neu', role: 'admin', password: 'Neues!Pass123', confirm: { password: PW } }).expect(403);
  assert.equal(r.body.code, 'FACTOR_REMOVED');
  // a new factor right away does not shorten it
  await enable2fa(w);
  assert.equal(reauth.methodsFor(uid).held, true);
  // the user list says nothing of it
  assert.ok(!('factor_removed_at' in (await w.get('/users').expect(200)).body.users[0]));
  // removing a factor that never counted starts nothing
  db().prepare('UPDATE users SET factor_removed_at = NULL WHERE id = ?').run(uid);
  const c = await addPasskey(w);
  await w.post(`/profile/passkeys/${c.id}/delete`, { password: PW }).expect(200);
  assert.equal(reauth.methodsFor(uid).password, true);
});

// ─── More ways to an administrator ──────────────────────────────────────

test('restoring a backup: administrator session and confirmation, no API token', async () => {
  const w = me();
  const file = Buffer.from('{}');
  const send = (h = {}) => { const r = agent.post('/api/v1/settings/restore').set('X-CSRF-Token', csrf); for (const [k, v] of Object.entries(h)) r.set(k, v); return r.attach('backup', file, 'b.json'); };
  assert.equal((await send().expect(403)).body.code, 'REAUTH_REQUIRED');
  const other = (await confirmWith(w, () => ({ password: PW }), '/settings/restore/preview')).body.data.token;
  await send({ 'X-GC-Confirm': other }).expect(403);
  const t = (await confirmWith(w, () => ({ password: PW }), '/settings/restore', { level: 'admin' })).body.data.token;
  assert.ok([400, 500].includes((await send({ 'X-GC-Confirm': t })).status), 'confirmed: now the file itself is refused');
  const api = require('../src/services/tokens').create({ name: 'voll', scopes: ['full-access'], userId: adminId() }, '127.0.0.1').rawToken;
  for (const p of ['/settings/restore', '/settings/RESTORE/', '/settings/restore/preview', '/settings/backup']) {
    const r = await supertest(app)[p.endsWith('backup') ? 'get' : 'post']('/api/v1' + p).set('Authorization', 'Bearer ' + api);
    assert.equal(r.status, 403, p);
  }
});

test('downloading a backup, every way: administrator session, confirmation for this file, never by the address', async () => {
  const w = me();
  const auto = require('../src/services/autobackup');
  const file = await auto.runBackup();
  const paths = ['/settings/backup', `/settings/autobackup/download/${file}`, '/settings/backup/pre-migration/gatecontrol-v1-v2-20200103-000000.db'];
  const api = require('../src/services/tokens').create({ name: 'voll', scopes: ['full-access'], userId: adminId() }, '127.0.0.1').rawToken;
  for (const p of paths) {
    const r = await w.get(p).expect(403);
    assert.deepEqual([r.body.code, r.body.level], ['REAUTH_REQUIRED', 'strong'], p);
    assert.equal((await supertest(app).get('/api/v1' + p).set('Authorization', 'Bearer ' + api)).status, 403, p);
  }
  const ask = (p) => confirmWith(w, () => ({ password: PW }), p, { method: 'GET', level: 'strong' }).then((r) => r.body.data.token);
  // a token in the address does nothing, one of another file neither
  const t = await ask(paths[1]);
  await w.get(`${paths[1]}?confirm=${t}&X-GC-Confirm=${t}`).expect(403);
  await w.get(paths[0], {}, { token: t }).expect(403);
  const ok = await ask(paths[1]);
  const got = await w.get(paths[1], {}, { token: ok }).expect(200);
  assert.equal(got.headers['cache-control'], 'no-store');
  assert.match(got.headers['content-disposition'], /^attachment/);
  await w.get(paths[1], {}, { token: ok }).expect(403);
  assert.equal(events('backup_downloaded').length, 1);
  await w.get(paths[0], {}, { token: await ask(paths[0]) }).expect(200);
  // the passphrase of the archives on external targets
  await w.put('/settings/backup/offsite', { passphrase: 'eine neue Passphrase 1' }).expect(403);
  await w.put('/settings/backup/offsite', { passphrase: 'eine neue Passphrase 1', confirm: { password: PW } }).expect(200);
  // a member never
  const argon2 = require('argon2');
  member('mia', await argon2.hash('Mia!Pass12345', require('../src/utils/argon2Options')));
  const m = await signIn('mia', 'Mia!Pass12345');
  for (const p of paths) assert.equal((await m.get(p)).status, 403, p);
});

test('downloading a backup: a factor that counts is needed; right after removing the last one the password does', async () => {
  const w = me();
  const uid = adminId();
  const { id } = await addPasskey(w);
  const p = '/settings/backup';
  agePasskey(id);
  const weak = (await confirmWith(w, () => ({ password: PW }), p, { method: 'GET' })).body.data.token;
  const r = await w.get(p, {}, { token: weak }).expect(403);
  assert.deepEqual([r.body.methods.passkey, r.body.methods.password], [true, false]);
  await w.post(`/profile/passkeys/${id}/delete`, { password: PW }).expect(200);
  assert.equal(reauth.methodsFor(uid).held, true);
  const t = (await confirmWith(w, () => ({ password: PW }), p, { method: 'GET', level: 'strong' })).body.data.token;
  await w.get(p, {}, { token: t }).expect(200);
});

test('directory connection, switching an administrator on, full access: each asks', async () => {
  const w = me();
  const c = { confirm: { password: PW } };
  const need = async (r) => { const x = await r; assert.equal(x.status, 403, x.req.path); assert.equal(x.body.code, 'REAUTH_REQUIRED', x.req.path); };
  await need(w.post('/directories', { kind: 'ldap', name: 'x' }));
  await need(w.patch('/directories/1', { enabled: true }));
  await need(w.post('/directories/1/conflicts/1/merge'));

  const id = (await w.post('/users', { username: 'aus', role: 'admin', password: 'Aus!Pass12345', ...c }).expect(201)).body.user.id;
  await w.put(`/users/${id}/toggle`).expect(200);
  await need(w.put(`/users/${id}/toggle`));
  assert.equal(db().prepare('SELECT enabled FROM users WHERE id = ?').get(id).enabled, 0);
  await w.put(`/users/${id}/toggle`, c).expect(200);

  const full = { name: 'voll', scopes: ['full-access'] };
  await need(w.post('/tokens', full));
  await need(w.post(`/users/${adminId()}/tokens`, full));
  await need(w.post('/enrollment', { ...full, kind: 'token', userId: adminId() }));
  const small = (await w.post('/tokens', { name: 'klein', scopes: ['read-only'] }).expect(201)).body.details.id;
  await need(w.patch(`/tokens/${small}`, { scopes: ['full-access'] }));
  await w.patch(`/tokens/${small}`, { scopes: ['full-access'], expires_at: new Date(Date.now() + 86400000).toISOString(), ...c }).expect(200);
  await w.patch(`/tokens/${small}`, { name: 'umbenannt', scopes: ['full-access'] }).expect(200);
  await need(w.patch(`/tokens/${small}`, { expires_at: null }));
  await w.post('/tokens', { ...full, ...c }).expect(201);
});

test('forced 2FA: the confirmation is reachable before the setup', async () => {
  const w = me();
  require('../src/services/settings').set('security.require_2fa', 'true');
  try {
    await w.get('/peers').expect(403);
    const token = (await confirmWith(w, () => ({ password: PW }))).body.data.token;
    const s = (await w.post('/profile/2fa/setup', {}, { token }).expect(200)).body.data.secret;
    await w.post('/profile/2fa/confirm', { code: totp(s) }).expect(200);
    await w.get('/peers').expect(200);
  } finally { require('../src/services/settings').set('security.require_2fa', 'false'); }
});

function member(name, hash) {
  return Number(db().prepare("INSERT INTO users (username, password_hash, role, enabled, self_service_enabled) VALUES (?, ?, 'user', 1, 1)").run(name, hash).lastInsertRowid);
}
function linkTo(uid, kind) {
  const store = require('../src/services/directory/store');
  const cols = db().prepare('PRAGMA table_info(directories)').all().map((c) => c.name);
  const vals = { kind, name: 'Firma ' + kind, enabled: 1, login_enabled: 1 };
  if (cols.includes('config')) vals.config = '{}';
  const need = db().prepare('PRAGMA table_info(directories)').all().filter((c) => c.notnull && c.dflt_value === null && !c.pk && !(c.name in vals));
  for (const c of need) vals[c.name] = /INT/i.test(c.type) ? 0 : '';
  const keys = Object.keys(vals);
  const did = Number(db().prepare(`INSERT INTO directories (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map((k) => vals[k])).lastInsertRowid);
  const l = { user_id: uid, directory_id: did, external_id: 'x-' + uid, login_name: 'u' + uid };
  for (const c of db().prepare('PRAGMA table_info(directory_links)').all().filter((x) => x.notnull && x.dflt_value === null && !x.pk && !(x.name in l))) l[c.name] = /INT/i.test(c.type) ? 0 : '';
  const lk = Object.keys(l).filter((k) => db().prepare('PRAGMA table_info(directory_links)').all().some((c) => c.name === k));
  db().prepare(`INSERT INTO directory_links (${lk.join(',')}) VALUES (${lk.map(() => '?').join(',')})`).run(...lk.map((k) => l[k]));
  assert.ok(store.load(did), 'directory');
  return did;
}
/** A session as the sign-in with the company account leaves it (routes/oidc.js), signed in `minutes` ago. */
async function companySession(uid, minutes = 0) {
  const argon2 = require('argon2');
  const before = db().prepare('SELECT password_hash FROM users WHERE id = ?').get(uid).password_hash;
  const link = db().prepare('SELECT directory_id FROM directory_links WHERE user_id = ?').get(uid);
  if (link) db().prepare('UPDATE directories SET login_enabled = 0 WHERE id = ?').run(link.directory_id);
  db().prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await argon2.hash('Tmp!Pass1234', require('../src/utils/argon2Options')), uid);
  const w = await signIn(db().prepare('SELECT username FROM users WHERE id = ?').get(uid).username, 'Tmp!Pass1234');
  db().prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(before, uid);
  if (link) db().prepare('UPDATE directories SET login_enabled = 1 WHERE id = ?').run(link.directory_id);
  const row = db().prepare('SELECT sid, data FROM sessions').all().find((r) => JSON.parse(r.data).userId === uid);
  const sess = JSON.parse(row.data);
  sess.authMethod = 'oidc';
  sess.authAt = Date.now() - minutes * 60000;
  db().prepare('UPDATE sessions SET data = ? WHERE sid = ?').run(JSON.stringify(sess), row.sid);
  return w;
}

test('company account without a password: a fresh sign-in is the confirmation, an old one is not', async () => {
  const uid = member('firma', '!');
  linkTo(uid, 'entra');
  assert.equal(reauth.accountMethods(uid).none, true);
  assert.equal(reauth.methodsFor(uid).none, true);
  const old = await companySession(uid, 6);
  assert.equal((await old.post('/profile/2fa/setup').expect(403)).body.code, 'SIGNIN_REQUIRED');
  db().prepare('DELETE FROM sessions WHERE json_extract(data, \'$.userId\') = ?').run(uid);

  const w = await companySession(uid);
  const { secret } = await enable2fa(w, {});
  // the new factor waits; with nothing else the person signs in again and goes on
  assert.equal(reauth.accountMethods(uid).none, true);
  assert.equal((await reauth.check({ id: uid }, null, { code: totp(secret) })).reason, 'no_method');
  await w.post('/profile/passkeys/register/options').expect(200);
  // once it counts it is asked for, also right after the sign-in
  ageTotp(uid);
  assert.equal((await w.post('/profile/passkeys/register/options').expect(403)).body.code, 'REAUTH_REQUIRED');
  // and it can be switched off without a password that does not exist
  forgetCodes();
  await w.post('/profile/2fa/disable', { code: totp(secret) }).expect(200);
});

test('directory account (LDAP): its Windows password confirms; an unreachable directory is said', async () => {
  const uid = member('ldap', '!');
  linkTo(uid, 'ad');
  const adapters = require('../src/services/directory/adapters');
  let down = false;
  adapters._setFactory(() => ({ async authenticate(l, pw) { if (down) throw new Error('down'); return pw === 'Winter2026!' ? { ok: true } : { ok: false, reason: 'invalid' }; } }));
  assert.deepEqual(reauth.accountMethods(uid), { passkey: false, totp: false, password: true });
  const w = await companySession(uid);
  await w.post('/profile/2fa/setup').expect(403);
  await w.post('/profile/2fa/setup', { password: 'falsch' }).expect(400);
  down = true;
  assert.equal((await w.post('/profile/2fa/setup', { password: 'Winter2026!' }).expect(400)).body.code, 'DIRECTORY_UNAVAILABLE');
  down = false;
  await w.post('/profile/2fa/setup', { password: 'Winter2026!' }).expect(200);
});

test('reset by an administrator: the password counts at once again', async () => {
  const w = me();
  const c = { confirm: { password: PW } };
  const id = (await w.post('/users', { username: 'kollege', role: 'admin', password: 'Kollege!Pass1', ...c }).expect(201)).body.user.id;
  const k = await signIn('kollege', 'Kollege!Pass1');
  await enable2fa(k, { password: 'Kollege!Pass1' });
  const pk = await addPasskey(k, { password: 'Kollege!Pass1' });
  ageTotp(id); agePasskey(pk.id);
  assert.equal(reauth.methodsFor(id).password, false);
  await w.delete(`/users/${id}/2fa`, c).expect(200);
  await w.delete(`/users/${id}/passkeys/${pk.id}`, c).expect(200);
  assert.deepEqual(reauth.methodsFor(id), { passkey: false, totp: false, password: true });
});

// ─── The apps, notifications ────────────────────────────────────────────

test('the apps: the profile of a device token changes the e-mail address as before', async () => {
  const uid = adminId();
  const t = require('../src/services/tokens').create({ name: 'Handy', scopes: ['client'], userId: uid }, '127.0.0.1');
  const r = await supertest(app).patch('/api/v1/client/me/profile').set('Authorization', 'Bearer ' + t.rawToken).send({ email: 'app@example.com' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test('a changed factor: notification row for administrators, an own message for a member', async () => {
  const rules = require('../src/services/notify/rules');
  for (const type of ['user_2fa_enabled', 'user_2fa_disabled', 'user_2fa_reset', 'user_2fa_recovery_regenerated', 'passkey_added', 'passkey_removed']) {
    assert.equal(rules.eventForType(type).eventId, 'login_factor', type);
  }
  const argon2 = require('argon2');
  const uid = member('mia', await argon2.hash('Mia!Pass12345', require('../src/utils/argon2Options')));
  const w = await signIn('mia', 'Mia!Pass12345');
  await enable2fa(w, { password: 'Mia!Pass12345' });
  const rows = db().prepare('SELECT event_id, event_type, title, body FROM notifications ORDER BY id').all();
  assert.deepEqual(rows.map((r) => [r.event_id, r.event_type]).sort(), [['login_factor', 'user_2fa_enabled'], ['login_factor_owner', 'user_2fa_enabled']]);
  assert.ok(rows.every((r) => !r.title.startsWith('push.') && !r.body.startsWith('push.')));
  assert.ok(uid);
});
